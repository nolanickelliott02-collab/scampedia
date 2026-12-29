'use strict';

// Shared verification pipeline used by every scam-entry bot (the general
// daily researcher in generate-daily-scam.js, the government-source scanner
// in generate-gov-scam.js, and any future one). Extracted so every bot gets
// the same proven gates instead of each reimplementing (and potentially
// diverging on) citation/relevance/fact-check safety — this is a public,
// unreviewed, auto-publishing database, so these checks are the only thing
// standing between a model's mistake and a real user reading it as fact.

const fs = require('fs');
const path = require('path');
const Anthropic = require('@anthropic-ai/sdk');

const REPORTS_PATH = path.join(__dirname, '..', '..', 'api', 'reports.json');
// Phrase list the VerifyGuard app's on-device AI Brain matches scans against
// (synced via SyncEngine.fetchAndCachePatterns). Frozen 2026-11-05: the bots
// never write it. Phrases they find go to PHRASE_QUEUE_PATH for Nick to
// review; see queueScamPhrases below.
const PATTERNS_PATH = path.join(__dirname, '..', '..', 'api', 'patterns.json');
const PHRASE_QUEUE_PATH = path.join(__dirname, '..', '..', 'review', 'phrase-queue.json');
const MODEL = 'claude-sonnet-5';

const CATEGORIES = [
  'AI Scam', 'Charity Scam', 'Delivery Scam', 'Employment Scam', 'Government Scam',
  'Investment Scam', 'Phone Scam', 'Rental Scam', 'Romance Scam', 'Shopping Scam', 'Tech Scam',
];

function slugify(str) {
  return str.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

// Defense in depth: even with a strict tool schema, models occasionally
// collapse an array field into a single string (seen in testing: a
// "<item>...</item><item>...</item>" blob instead of a real array). Normalize
// rather than trust the shape blindly, since a stray string here would crash
// the frontend's .map() over these fields.
function toArray(value) {
  if (Array.isArray(value)) return value.map(v => String(v).trim()).filter(Boolean);
  if (typeof value !== 'string') return [];
  const items = [...value.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(m => m[1].trim());
  if (items.length > 0) return items;
  return value.split('\n').map(s => s.trim()).filter(Boolean);
}

// Never trust a single heuristic (like stop_reason) alone for something that
// publishes straight to a live, public scam database with no human review.
// Seen in testing: a truncated response still produced a syntactically-valid
// tool call with literal "Placeholder" strings and an unclosed <cite> tag
// stuffed into the required fields just to satisfy the schema.
const REVIEW_DIR = path.join(__dirname, '..', '..', 'review');

const DEGENERATE_PATTERNS = [/\bplaceholder\b/i, /<cite\b/i, /<item\b/i, /\btodo\b/i, /\blorem ipsum\b/i];

// Idempotency/dedup: the only defense against a duplicate entry today is
// the model's own judgment (the existingTitles list in the prompt, "case-
// insensitive, near-duplicates count as matches too") — a soft instruction,
// not a code-enforced gate. A model can still submit a real near-duplicate
// (different title wording, same underlying scam and same source), and
// nothing here would catch it before publish. Dedupes on a stable key
// (normalized title, and separately the normalized primary source URL) so
// a rename or a re-submission of the same source can't slip through string
// equality on the raw title alone.
function normalizeTitleForDedup(title) {
  return String(title || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

// hostname + path only: ignores protocol, "www.", trailing slash, and
// query/fragment, so http://www.ftc.gov/foo/ and https://ftc.gov/foo both
// key the same. Returns null when there's no URL to compare (the org-name-
// only legacy pattern) — those entries dedupe on title only.
function primarySourceKey(source) {
  const urls = extractCitationUrls(source);
  if (urls.length === 0) return null;
  try {
    const u = new URL(urls[0]);
    return `${u.hostname.replace(/^www\./, '')}${u.pathname.replace(/\/+$/, '')}`.toLowerCase();
  } catch {
    return urls[0].toLowerCase();
  }
}

function checkNotDuplicate(newReport, existingReports) {
  const newTitleKey = normalizeTitleForDedup(newReport.title);
  const newSourceKey = primarySourceKey(newReport.source);

  for (const existing of existingReports) {
    if (normalizeTitleForDedup(existing.title) === newTitleKey) {
      return { ok: false, issues: [`duplicate of existing entry "${existing.title}" (id ${existing.id}) — normalized title matches`] };
    }
    if (newSourceKey && primarySourceKey(existing.source) === newSourceKey) {
      return { ok: false, issues: [`same primary source as existing entry "${existing.title}" (id ${existing.id}): ${newSourceKey}`] };
    }
  }
  return { ok: true, issues: [] };
}

// Candidates the triage step held for review (review/*.json) aren't in
// reports.json, so until 2026-11-06 the bots kept re-researching them: the
// SSA fake-badge alert was proposed and held at least 7 times between Oct 17
// and Nov 6. Treat held candidates like existing entries, both in the
// prompt's do-not-propose list and in checkNotDuplicate.
function loadHeldCandidates(reviewDir = REVIEW_DIR) {
  if (!fs.existsSync(reviewDir)) return [];
  const held = [];
  for (const name of fs.readdirSync(reviewDir)) {
    if (!name.endsWith('.json') || name === 'phrase-queue.json') continue;
    try {
      const { candidate } = JSON.parse(fs.readFileSync(path.join(reviewDir, name), 'utf8'));
      if (candidate && candidate.title) held.push({ id: `held:${name}`, title: candidate.title, source: candidate.source });
    } catch {
      // A malformed review file shouldn't stop the run.
    }
  }
  return held;
}

function stripCiteMarkup(value) {
  if (typeof value === 'string') return value.replace(/<\/?cite\b[^>]*>/gi, '').replace(/[ \t]{2,}/g, ' ');
  if (Array.isArray(value)) return value.map(stripCiteMarkup);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, stripCiteMarkup(v)]));
  }
  return value;
}

// Scampedia's readers are in the US (2026-11-09, Nick: prefer US sources and
// terms). The prompt already asks for that; this makes it a gate. An entry
// fails if every cited link is a non-US country site, or if its text uses
// another country's money or reporting channels instead of US ones.
// A country-code domain (.uk, .au, .ca, ...) other than .us. Two-letter
// domains used generically by international sites don't count as foreign.
const GENERIC_CC_TLDS = new Set(['us', 'io', 'co', 'ai', 'me', 'tv', 'fm', 'ly', 'gg', 'to', 'cc', 'ws']);
const NON_US_CITATION = { test: (host) => { const tld = host.split('.').pop().toLowerCase(); return tld.length === 2 && !GENERIC_CC_TLDS.has(tld); } };
const NON_US_TERMS = [
  { re: /£\s?\d|\b\d+\s?(?:pounds|quid)\b/i, why: 'UK money (£)' },
  { re: /€\s?\d|\b\d+\s?euros?\b/i, why: 'euros' },
  { re: /\bA\$\s?\d|\bAUD\b|\bC\$\s?\d|\bCAD\b/, why: 'Australian/Canadian dollars' },
  { re: /\bHMRC\b|\bAction Fraud\b|\bRoyal Mail\b|\bNHS\b|\bDVLA\b|\bOfcom\b|\bpostcode\b/i, why: 'UK agencies or terms' },
  { re: /\bScamwatch\b|\bAustralian Taxation Office\b|\bmyGov\b|\bCanada Revenue Agency\b|\bCRA\b|\bCanada Post\b/, why: 'Australian or Canadian agencies' },
];

function usFocusIssues(report) {
  const issues = [];
  const urls = extractCitationUrls(report.source);
  const hosts = urls.map(u => { try { return new URL(u).hostname; } catch { return ''; } }).filter(Boolean);
  if (hosts.length && hosts.every(h => NON_US_CITATION.test(h))) {
    issues.push(`not US-focused: every citation is a non-US site (${hosts.join(', ')})`);
  }
  const text = [report.title, report.summary, report.howItWorks, ...(report.redFlags || []), ...(report.safetyTips || []), ...(report.realExamples || [])].join(' ');
  for (const { re, why } of NON_US_TERMS) {
    if (re.test(text)) issues.push(`not US-focused: uses ${why}`);
  }
  return issues;
}

function findQualityIssues(report) {
  const issues = [...usFocusIssues(report)];
  const allStrings = [report.summary, report.howItWorks, report.source, ...report.safetyTips, ...report.redFlags, ...report.realExamples];
  for (const s of allStrings) {
    for (const pattern of DEGENERATE_PATTERNS) {
      if (pattern.test(s)) issues.push(`degenerate content matched ${pattern}: "${String(s).slice(0, 60)}"`);
    }
  }
  if (report.safetyTips.length < 2) issues.push('safetyTips has fewer than 2 items');
  if (report.redFlags.length < 2) issues.push('redFlags has fewer than 2 items');
  if (report.realExamples.length < 1) issues.push('realExamples is empty');
  if (!report.howItWorks || report.howItWorks.length < 150) issues.push('howItWorks is suspiciously short or missing');
  if (!report.source || report.source.length < 10) issues.push('source citation is missing or too short');
  return issues;
}

// Structural completeness (above) says nothing about whether a citation is
// real. A model can produce a well-formed, plausible-looking source string
// that doesn't resolve, or resolves to something else entirely — this
// actually happened in this database's own launch data (40 legacy entries
// shipped with generic labels like "FTC Consumer Alerts" and no link at
// all). Every entry from this point on must cite at least one URL, and
// every URL cited must actually resolve, checked for real over the network,
// not assumed from the string looking right.
const URL_PATTERN = /https?:\/\/[^\s;,)"'<>]+/g;
// Fallback for citations that name a bare domain with no scheme, e.g.
// "bbb.org/article/..." instead of "https://bbb.org/article/..." — the
// model does this often enough in practice that treating it as "no URL"
// silently gate-rejected every single entry for ~13 days (2026-08-13 to
// 2026-08-25) before anyone noticed. Only used when the strict pattern
// finds nothing, and a bad match still has to actually resolve below —
// this doesn't relax the "must be a real, checkable source" requirement.
const BARE_DOMAIN_PATTERN = /\b(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s;,)"'<>]*)?/gi;

function extractCitationUrls(source) {
  const str = String(source || '');
  const urls = [...str.matchAll(URL_PATTERN)].map(m => m[0].replace(/[.,;]+$/, ''));
  if (urls.length > 0) return urls;
  return [...str.matchAll(BARE_DOMAIN_PATTERN)]
    .map(m => m[0].replace(/[.,;]+$/, ''))
    .map(u => `https://${u}`);
}

// Real-world finding (2026-08-30): legitimate, live sources (Washington
// Times, McAfee's blog) returned HTTP 403 to these checks — not because the
// page doesn't exist, but because their WAF blocks the generic User-Agent
// Node's fetch sends by default. Presenting as a normal browser (same
// pattern already used server-side in VerifyGuard's webTools.js) fixes the
// false negative without weakening what's actually being verified — the
// page still has to really resolve and really contain the claimed content.
const FETCH_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
// Some news sites (cbsnews.com) answer HTTP 406 Not Acceptable to a request
// with no Accept header — found 2026-10-02 on a real, live article.
const FETCH_HEADERS = {
  'User-Agent': FETCH_UA,
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Phase 2 hardening: every network call already had a per-attempt timeout
// (AbortSignal), but a single momentary blip — a DNS hiccup, a real, live
// source's server returning one transient 502/503/504 — used to cost a
// genuinely good, well-cited candidate its one shot at publishing that day,
// indistinguishable in the logs from a candidate that was actually bad.
// Retries with exponential backoff (bounded, no infinite loop) before
// giving up for real. Retries a 5xx (plausibly transient, server-side) but
// not a 4xx (the resource genuinely isn't there — retrying won't help) or
// a plain network failure past the retry budget.
async function fetchWithRetry(url, options = {}, { retries = 2, baseDelayMs = 500, timeoutMs = 10_000 } = {}) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
      if (res.status >= 500 && res.status < 600 && attempt < retries) {
        lastError = new Error(`HTTP ${res.status}`);
        await sleep(baseDelayMs * 2 ** attempt);
        continue;
      }
      return res;
    } catch (err) {
      lastError = err;
      if (attempt < retries) {
        await sleep(baseDelayMs * 2 ** attempt);
        continue;
      }
    }
  }
  throw lastError;
}

// Government sites (fbi.gov, transportation.gov, dos.ny.gov, ...) block this
// fetcher with HTTP 403 even for real, live pages — 8 of the 11 citation
// rejections 2026-09-17..10-01. When that happens, ask the Internet
// Archive for its copy: a real page it has archived comes back 200 (and its
// text feeds the relevance/fact-check gates below), while a URL that never
// existed comes back 404, so this can't rescue an invented link.
// The archive answers HTTP 429 to the browser-style FETCH_UA (checked
// 2026-10-02) but serves an honest bot identity normally.
const ARCHIVE_UA = 'ScampediaBot/1.0 (+https://scampedia.net/about.html)';

function archiveUrlFor(url) {
  return `https://web.archive.org/web/${new Date().getUTCFullYear()}id_/${url}`;
}

async function fetchArchivedCopy(url) {
  try {
    const res = await fetchWithRetry(archiveUrlFor(url), { redirect: 'follow', headers: { 'User-Agent': ARCHIVE_UA } }, { retries: 1, timeoutMs: 30_000 });
    return res.ok ? res : null;
  } catch {
    return null;
  }
}

// ftc.gov answers this fetcher with HTTP 404, not 403, for every page: all 117
// FTC citation checks from 2026-11-13 to 2026-12-28 came back 404, including
// the FTC's own alerts index, while the pages open normally in a browser. So
// a 404 from these hosts says nothing about the page. The index is fetched to
// tell the two apart: if it 404s too, the site is blocking us.
const BLOCK_PROBES = [
  { host: /(^|\.)(ftc|militaryconsumer)\.gov$/i, probe: 'https://consumer.ftc.gov/consumer-alerts' },
];
const REFUSED_STATUSES = new Set([401, 403, 406, 429, 451]);

async function siteIsBlockingUs(url) {
  let host;
  try { host = new URL(url).hostname; } catch { return false; }
  const entry = BLOCK_PROBES.find(b => b.host.test(host));
  if (!entry) return false;
  try {
    const res = await fetchWithRetry(entry.probe, { method: 'GET', redirect: 'follow', headers: FETCH_HEADERS });
    return !res.ok;
  } catch {
    return false;
  }
}

// Returns { ok, issues, liveUrls, deadUrls, blockedUrls, archived }. ok is true
// only when every cited URL is live (directly or via the archive). blockedUrls
// is the part of deadUrls where the site refused us, so the page couldn't be
// checked either way; those never count as live. archived maps each
// URL that was only reachable through the archive to its archive URL.
async function verifyCitationUrls(source) {
  const urls = extractCitationUrls(source);
  if (urls.length === 0) {
    return { ok: false, issues: ['source citation contains no URL at all — a citation must be checkable, not just a claimed organization name'], liveUrls: [], deadUrls: [], blockedUrls: [], archived: {} };
  }

  const issues = [];
  const liveUrls = [];
  const deadUrls = [];
  const blockedUrls = [];
  const archived = {};
  for (const url of urls) {
    try {
      let res = await fetchWithRetry(url, { method: 'HEAD', redirect: 'follow', headers: FETCH_HEADERS });
      // Some servers reject HEAD outright even though the real page is fine — retry with GET before concluding the URL is dead.
      if (res.status === 405 || res.status === 403 || res.status === 406) {
        res = await fetchWithRetry(url, { method: 'GET', redirect: 'follow', headers: FETCH_HEADERS });
      }
      if (res.ok) { liveUrls.push(url); continue; }
      const blocked = REFUSED_STATUSES.has(res.status) || (res.status === 404 && await siteIsBlockingUs(url));
      if (blocked && await fetchArchivedCopy(url)) {
        archived[url] = archiveUrlFor(url);
        liveUrls.push(url);
        continue;
      }
      deadUrls.push(url);
      if (blocked) {
        blockedUrls.push(url);
        issues.push(`the site refused our checker (HTTP ${res.status}), so this page couldn't be checked: ${url}`);
      } else {
        issues.push(`citation URL returned HTTP ${res.status}, not a real page: ${url}`);
      }
    } catch (err) {
      deadUrls.push(url);
      issues.push(`citation URL failed to resolve (${err.message}): ${url}`);
    }
  }
  return { ok: issues.length === 0, issues, liveUrls, deadUrls, blockedUrls, archived };
}

// Drops dead URLs from a citation string when others still work — one dead
// link used to sink an entry whose other cited sources were fine. Removes
// whole ";"-separated segments whose URL is dead. Claims that only the dead
// source supported still get caught: relevance and fact-check only ever see
// the live sources' text.
function pruneDeadCitations(source, deadUrls) {
  if (deadUrls.length === 0) return source;
  return String(source).split(';')
    .map(seg => seg.trim())
    .filter(seg => seg && !deadUrls.some(u => seg.includes(u)))
    .join('; ');
}

// A URL returning 200 only proves a page exists — it doesn't prove the page
// is actually about this scam. The likelier fabrication pattern isn't a
// dead link, it's a real, live citation pointing at a news site's homepage
// or an unrelated article instead of the specific piece that supposedly
// backs this entry. This fetches the cited page's real text and checks
// whether it actually mentions what the entry claims it's a source for.
const STOPWORDS = new Set([
  'the', 'a', 'an', 'of', 'to', 'in', 'is', 'are', 'and', 'or', 'for', 'with',
  'this', 'that', 'it', 'its', 'on', 'at', 'from', 'by', 'as', 'be', 'been',
  'was', 'were', 'has', 'have', 'had', 'new', 'scam',
]);

// "scam" is excluded on purpose — it's in nearly every title in this
// database by construction, so it would pass against almost any page about
// any topic and add nothing to the check.
function significantWords(text) {
  return [...new Set(
    String(text || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter(w => w.length > 2 && !STOPWORDS.has(w))
  )];
}

// Found 2026-09-18: this used to strip tags from the WHOLE document with no
// attempt to isolate the real article from surrounding site chrome — for a
// page like consumer.ftc.gov with heavy nav/header/footer markup, the
// resulting "source text" handed to checkContentRelevance/triageCandidate/
// factCheckClaims was mostly cookie-banner and menu boilerplate
// ("skip to main content", "here's how you know", ...) with the real
// article content buried or absent. Confirmed live: a real, correctly-cited
// FTC pet-scam article's relevance check technically passed (title words
// matched *somewhere* in the noise) but the sourceText itself was garbage —
// which then starves the fact-check pass of real content to verify claims
// against, very plausibly behind a meaningful share of this week's
// "source doesn't actually contain the claimed content" false rejections
// on otherwise-real, well-cited candidates.
//
// Prefer a real content container (<main>, then <article>) if the page has
// one — most modern sites, including consumer.ftc.gov, do. Falling back to
// stripping <nav>/<header>/<footer>/<aside> out of the whole document before
// flattening if neither container is found, rather than assuming the whole
// body is safe to flatten as before.
function extractMainContent(html) {
  const main = html.match(/<main[^>]*>([\s\S]*?)<\/main>/i);
  if (main && main[1].trim().length > 200) return main[1];
  const article = html.match(/<article[^>]*>([\s\S]*?)<\/article>/i);
  if (article && article[1].trim().length > 200) return article[1];
  return html
    .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<header[\s\S]*?<\/header>/gi, ' ')
    .replace(/<footer[\s\S]*?<\/footer>/gi, ' ')
    .replace(/<aside[\s\S]*?<\/aside>/gi, ' ');
}

function stripHtmlToText(html) {
  return extractMainContent(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z]+;|&#\d+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

// At least half of the title's significant words must appear in the page.
// Titles here are required to be "short, specific" by the tool schema, so
// even a modest 50% overlap is a real signal — a citation pointing at an
// unrelated page matching half the words of a specific multi-word scam
// title by chance is very unlikely, while 50% (not 100%) still tolerates
// one term being paraphrased by the source article's own wording.
const RELEVANCE_THRESHOLD = 0.5;

async function checkContentRelevance(report, archived = {}) {
  const words = significantWords(report.title);
  if (words.length === 0) {
    return { ok: false, issues: ['title produced no significant words to check relevance against — title itself may be malformed'] };
  }

  const urls = extractCitationUrls(report.source);
  const attempts = [];

  for (const url of urls) {
    try {
      const res = await fetchWithRetry(archived[url] || url, { redirect: 'follow', headers: archived[url] ? { 'User-Agent': ARCHIVE_UA } : FETCH_HEADERS }, archived[url] ? { retries: 1, timeoutMs: 30_000 } : undefined);
      if (!res.ok) { attempts.push({ url, matched: 0, of: words.length, error: `HTTP ${res.status}` }); continue; }
      const html = await res.text();
      const pageText = stripHtmlToText(html);
      const matched = words.filter(w => pageText.includes(w));
      attempts.push({ url, matched: matched.length, of: words.length, ratio: matched.length / words.length, pageText });
    } catch (err) {
      attempts.push({ url, matched: 0, of: words.length, error: err.message });
    }
  }

  const best = attempts.find(a => a.ratio >= RELEVANCE_THRESHOLD);
  if (best) {
    console.log(`Relevance check passed: ${best.url} matched ${best.matched}/${best.of} title words (${words.join(', ')}).`);
    // Returned so factCheckClaims can verify against the exact text this
    // check already fetched, instead of re-fetching the same page again.
    // Every successfully fetched cited page is included (best match first),
    // not just the best one — found 2026-09-30: entries citing two real
    // sources were being fact-check-rejected for claims that came from the
    // second cited page, because only the first was ever shown to the checker.
    const fetched = [best, ...attempts.filter(a => a !== best && a.pageText)];
    const sourceText = fetched.length === 1
      ? best.pageText
      : fetched.map(a => `[source: ${a.url}]\n${a.pageText.slice(0, 30000)}`).join('\n\n');
    return { ok: true, issues: [], sourceText };
  }

  return {
    ok: false,
    issues: [
      `no cited URL's page content matched enough of the title's significant words (need ${Math.ceil(words.length * RELEVANCE_THRESHOLD)}/${words.length}: ${words.join(', ')}) — ` +
      attempts.map(a => `${a.url} matched ${a.matched}/${a.of}${a.error ? ` (${a.error})` : ''}`).join('; '),
    ],
  };
}

// The gates above establish that a citation exists, resolves, and is
// topically about the same subject — none of them confirm the *specific*
// facts in the entry (how the scam works, red flags, real examples) are
// actually supported by that source rather than embellished or invented.
// This is what replaces the "a human has to read this before it publishes"
// step: a second, independent Claude pass, given only the generated claims
// and the real fetched source text, asked to flag anything not actually
// supported. No web_search here on purpose — the point is scoring the
// claims against the exact text already verified as relevant, not giving
// the model a chance to rationalize a claim by finding some other page
// that happens to agree with it.
// Enough for two or three long cited pages, so a claim isn't judged against half an article.
const FACT_CHECK_SOURCE_CHARS = 60_000;

async function factCheckClaims(client, newReport, sourceText) {
  const claims = [
    `Title: ${newReport.title}`,
    `Summary: ${newReport.summary}`,
    `How it works: ${newReport.howItWorks}`,
    `Red flags: ${newReport.redFlags.join(' | ')}`,
    `Safety tips: ${(newReport.safetyTips || []).join(' | ')}`,
    `Real examples: ${newReport.realExamples.join(' | ')}`,
    `Spreads through: ${(newReport.spreadPlatforms || []).join(' | ')}`,
    `First reported: ${newReport.firstReported}`,
  ].join('\n');

  const prompt = `You are fact-checking a scam-database entry against its cited source before it
publishes with no human review. Below are the entry's claims, then the full text of the page it
cites as its source.

Flag ONLY claims not actually supported by the source text — not stylistic paraphrasing, not a
claim that's plausible-but-unconfirmed, but a specific fact (a date, a named method, a named
institution, a statistic, a quote) asserted in the entry that the source text does not contain or
contradicts. A "real example" describing a pattern that generalizes beyond the source's exact
wording is fine; a fabricated specific (a made-up dollar figure, a named victim not in the
source, a statistic not present in the source) is not fine.

Go through every name, date, number, dollar amount, quote, place, legal outcome and named case one at
a time, and list each one in checkedClaims. Also mark as unsupported any wording stronger than the
source: "often" when it reports one case, a full ban when it is partial, money "lost" when a payment
was stopped. A claim that sounds true but isn't in the text below is unsupported. General safety
advice needs no source, but a phone number, address or named agency in it does.

Judge only what the entry says. A detail that is in the source but not in the entry is not a claim:
don't list it. In "Spreads through", flag a channel the source gives no sign of.

"First reported" is shown to readers as a year only. Accept it if its year matches a date the
source text itself states (e.g. the alert's own publication date, or the earliest dated incident
it describes); flag it only if the source states no date at all for that year or contradicts it.

--- ENTRY CLAIMS ---
${claims}

--- SOURCE TEXT (truncated) ---
${sourceText.slice(0, FACT_CHECK_SOURCE_CHARS)}`;

  const response = await client.messages.create({
    model: MODEL,
    // Room to list every claim: at 1024 a long entry's answer could be cut off.
    max_tokens: 8000,
    system: 'You are a strict fact-checker. Call submit_fact_check exactly once.',
    tools: [{
      name: 'submit_fact_check',
      description: 'Submit your fact-check verdict.',
      input_schema: {
        type: 'object',
        properties: {
          checkedClaims: {
            type: 'array',
            description: 'Every specific claim you looked at closely. Use an empty array if nothing needed a closer look.',
            items: {
              type: 'object',
              properties: {
                claim: { type: 'string' },
                supported: { type: 'boolean', description: 'true if the source text supports it (paraphrase is fine); false only if the source lacks or contradicts it' },
                reason: { type: 'string' },
              },
              required: ['claim', 'supported', 'reason'],
              additionalProperties: false,
            },
          },
        },
        required: ['checkedClaims'],
        additionalProperties: false,
      },
      strict: true,
    }],
    tool_choice: { type: 'tool', name: 'submit_fact_check' },
    messages: [{ role: 'user', content: prompt }],
  });

  const call = response.content.find(b => b.type === 'tool_use' && b.name === 'submit_fact_check');
  // A cut-off or malformed answer must never count as a pass. Until 2026-12-24 a missing list was
  // read as "no unsupported claims", so a truncated check published the entry.
  if (!call || response.stop_reason === 'max_tokens' || !Array.isArray(call.input?.checkedClaims)) {
    return { ok: false, incomplete: true, issues: [`fact-check pass did not return a complete verdict (${response.stop_reason || 'no stop reason'})`] };
  }
  // Decided per claim in code, not by one overall yes/no from the model.
  // Found 2026-10-02: the old schema's single `verified: false` sometimes
  // came back alongside a list where every item said "matches source" /
  // "fine" — a good, fully-supported entry rejected by the model's own
  // inconsistency. Now an entry fails only if some claim is marked
  // unsupported.
  const unsupported = call.input.checkedClaims.filter(c => c.supported !== true);
  if (unsupported.length > 0) {
    return { ok: false, issues: [`Fact-check found unsupported claims: ${unsupported.map(c => `${c.claim} (${c.reason})`).join('; ')}`] };
  }
  return { ok: true, issues: [] };
}

// Phase 3b triage layer: a distinct question from fact-checking (above).
// Fact-checking asks "is each specific claim actually supported by the
// source." Triage asks the editorial questions a human reviewer would ask
// before that: is this really a distinct pattern (or a near-duplicate/
// variant of something already in the database, beyond what the cheap
// title/URL dedup gate can catch), how novel and how urgent is it based
// only on what the source itself says, how credible is the source class,
// and what category/aliases best fit it. Given only the candidate's own
// claims and the real fetched source text — same discipline as
// factCheckClaims, no web_search — so it can't invent information not
// present in the source to answer these questions.
async function triageCandidate(client, newReport, existingReports, sourceText) {
  const existingSummary = existingReports
    .map(r => `- ${r.title} (${r.category})`)
    .join('\n');

  const prompt = `You are the editorial triage step for Scampedia, a public scam-database encyclopedia,
reviewing ONE candidate entry before it goes through further automated verification. Answer only
from the candidate's own claims and the real source text below — never from general knowledge or
anything not present in that text.

--- CANDIDATE ---
Title: ${newReport.title}
Category: ${newReport.category}
Summary: ${newReport.summary}
How it works: ${newReport.howItWorks}

--- EXISTING DATABASE TITLES (for duplicate/variant judgment only) ---
${existingSummary}

--- SOURCE TEXT (truncated, the candidate's own cited source) ---
${sourceText.slice(0, 12000)}`;

  const response = await client.messages.create({
    model: MODEL,
    max_tokens: 1024,
    system: 'You are a careful, conservative editorial triage reviewer. Call submit_triage exactly once. Never assert a fact not present in the source text given to you.',
    tools: [{
      name: 'submit_triage',
      description: 'Submit your triage assessment of this candidate entry.',
      input_schema: {
        type: 'object',
        properties: {
          isDistinctPattern: { type: 'boolean', description: 'false if this is a near-duplicate or minor variant of an existing database title, not a genuinely distinct scam pattern' },
          duplicateOf: { type: ['string', 'null'], description: 'The existing title this duplicates/variants, if isDistinctPattern is false; otherwise null' },
          novelty: { type: 'string', enum: ['new', 'known-variant', 'recurring'], description: 'new = not previously documented here; known-variant = a twist on an existing pattern; recurring = the same pattern resurfacing' },
          severity: { type: 'string', enum: ['low', 'medium', 'high'], description: 'Based only on what the source states about impact/loss, never guessed' },
          urgency: { type: 'string', enum: ['low', 'medium', 'high'], description: 'How time-sensitive this is for readers right now, based only on the source' },
          sourceCredibility: { type: 'string', enum: ['government-agency', 'established-outlet', 'other'], description: 'Classify the cited source itself, not the claim' },
          suggestedCategory: { type: 'string' },
          suggestedAliases: { type: 'array', items: { type: 'string' }, description: '0-3 alternate names for this scam pattern, only if the source text itself uses them' },
          focusesOnUS: { type: 'boolean', description: 'true if the source describes this scam targeting people in the United States (US agency, US victims, US companies or US terms). false if it only describes another country, e.g. a UK-only scam using UK terms and UK reporting channels' },
          confidence: { type: 'number', description: 'Your confidence (0.0-1.0) that this is a genuinely distinct, well-founded, publish-worthy pattern' },
          reasoning: { type: 'string', description: 'One or two sentences explaining the assessment' },
        },
        required: ['isDistinctPattern', 'duplicateOf', 'novelty', 'severity', 'urgency', 'sourceCredibility', 'suggestedCategory', 'suggestedAliases', 'focusesOnUS', 'confidence', 'reasoning'],
        additionalProperties: false,
      },
      strict: true,
    }],
    tool_choice: { type: 'tool', name: 'submit_triage' },
    messages: [{ role: 'user', content: prompt }],
  });

  const call = response.content.find(b => b.type === 'tool_use' && b.name === 'submit_triage');
  if (!call) return { ok: false, passed: false, issues: ['triage pass did not return an assessment'], assessment: null };

  const assessment = call.input;
  // Conservative by design: an obvious duplicate the cheap dedup gate
  // missed, or a low-confidence candidate, goes to the review queue
  // instead of publication — this is meant to catch what THAT gate
  // can't (semantic near-duplicates, thin/low-quality sourcing), not
  // duplicate its exact-key logic.
  const CONFIDENCE_THRESHOLD = 0.6;
  // Scampedia's readers and the app's users are in the US (Nick, 2026-11-06,
  // after a UK-only entry reached the weekly batch). Non-US scams are held.
  const passed = assessment.isDistinctPattern && assessment.focusesOnUS === true && assessment.confidence >= CONFIDENCE_THRESHOLD;

  if (!passed) {
    return {
      ok: true, // the triage step itself ran successfully — "didn't pass triage" is a routing decision, not a pipeline error
      passed: false,
      issues: [`confidence ${assessment.confidence} (threshold ${CONFIDENCE_THRESHOLD}), isDistinctPattern=${assessment.isDistinctPattern}, focusesOnUS=${assessment.focusesOnUS}${assessment.duplicateOf ? `, possible duplicate of "${assessment.duplicateOf}"` : ''}: ${assessment.reasoning}`],
      assessment,
    };
  }
  return { ok: true, passed: true, issues: [], assessment };
}

// Candidates below the triage confidence threshold don't get silently
// discarded, and they don't publish either — they land here for a human
// to actually look at, per Phase 3b: "candidates below a confidence
// threshold go to a review queue... not to publication." A plain directory
// of dated JSON files rather than a GitHub issue: no extra API call, no
// extra token/permission surface, and it's just as easy to `ls review/`.
function writeToReviewQueue(botName, newReport, assessment) {
  fs.mkdirSync(REVIEW_DIR, { recursive: true });
  const filename = `${new Date().toISOString().slice(0, 10)}-${newReport.slug}.json`;
  const filePath = path.join(REVIEW_DIR, filename);
  fs.writeFileSync(filePath, JSON.stringify({ botName, candidate: newReport, triage: assessment, queuedAt: new Date().toISOString() }, null, 2) + '\n');
  return filePath;
}

function writeGithubOutput(fields) {
  const file = process.env.GITHUB_OUTPUT;
  if (!file) return;
  const lines = Object.entries(fields).map(([k, v]) => `${k}=${String(v).replace(/\n/g, ' ')}`);
  fs.appendFileSync(file, lines.join('\n') + '\n');
}

// Phase 2 hardening: "each run produces a machine-readable summary...
// surfaced in the workflow summary." Every terminal outcome already called
// writeGithubOutput with a `result` plus whatever diagnostic fields it had
// (reason, title, citation, ...) — this wraps that exact call so every one
// of those paths also (a) logs a single-line JSON summary to stdout, so a
// run's outcome is grep-able across raw logs without reconstructing it from
// scattered console.log calls, and (b) appends a real Markdown block to
// $GITHUB_STEP_SUMMARY, which GitHub renders directly in the run's own
// Summary tab — so "what happened and why" is visible at a glance instead
// of requiring someone to open and read raw step logs.
// Proposes AI Brain phrases from each new entry. Until 2026-11-05 these were
// appended straight to api/patterns.json, which changed what the app flags
// with no person approving it. Now they're only queued in
// review/phrase-queue.json, and api/patterns.json changes only by hand.
// Each match in the app adds real weight to a scan's verdict, so a generic
// phrase would flag ordinary messages; every phrase must be 2-6 words, not
// generic, and appear word-for-word in the entry's own fact-checked text
// (so it can't be invented). At most 3 per entry. Returns what was queued.
const GENERIC_PHRASES = new Set([
  'click here', 'your account', 'call us', 'thank you', 'act now', 'contact us',
  'log in', 'sign in', 'phone number', 'text message', 'credit card', 'bank account',
  'social media', 'email address', 'personal information', 'customer service',
]);
const MAX_PHRASES_PER_ENTRY = 3;

// Ordinary messages a phrase must not appear in (scripts/lib/safe-messages.json,
// hand-written by Claude Code, not real messages; Phase 4 replaces them with
// the real verified safe set):
// bank alerts, pharmacy and doctor reminders, family texts, delivery notices
// and job messages. Added 2026-11-06 after "courier roles" was proposed; it
// would flag any normal delivery-job text.
const SAFE_MESSAGES_PATH = path.join(__dirname, 'safe-messages.json');
const { containsPhrase } = require('./phrase-match');

function loadSafeMessages(safePath = SAFE_MESSAGES_PATH) {
  if (!fs.existsSync(safePath)) return [];
  return JSON.parse(fs.readFileSync(safePath, 'utf8')).messages.map(m => ` ${normalizePhrase(m.text)} `);
}

function normalizePhrase(p) {
  return String(p || '').toLowerCase().replace(/[“”"'‘’]/g, '').replace(/[^a-z0-9$%&\- ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function acceptableScamPhrase(phrase, entryText, existing, safeMessages = []) {
  const words = phrase.split(' ');
  if (words.length < 2 || words.length > 6) return false;
  if (phrase.length < 8 || phrase.length > 60) return false;
  if (GENERIC_PHRASES.has(phrase)) return false;
  if (words.filter(w => !STOPWORDS.has(w) && w.length > 2).length < 2) return false;
  if (!entryText.includes(phrase)) return false;
  // The app's matching rule (whole words, common endings on the last word),
  // so a phrase is rejected whenever the app itself would match it.
  if (safeMessages.some(m => containsPhrase(m, phrase))) return false;
  // Whole-word overlap only — a plain substring check would reject "first
  // notice" for containing the existing pattern "irs". Overlapping phrases
  // are skipped because the app would count both matches.
  const padded = ` ${phrase} `;
  if (existing.some(e => e && (padded.includes(` ${e} `) || ` ${e} `.includes(padded)))) return false;
  return true;
}

function queueScamPhrases(candidates, report, patternsPath = PATTERNS_PATH, queuePath = PHRASE_QUEUE_PATH, safePath = SAFE_MESSAGES_PATH) {
  if (!fs.existsSync(patternsPath)) return [];
  const patterns = JSON.parse(fs.readFileSync(patternsPath, 'utf8'));
  const queue = fs.existsSync(queuePath) ? JSON.parse(fs.readFileSync(queuePath, 'utf8')) : { phrases: [] };
  const existing = [...(patterns.scamPatterns || []), ...queue.phrases.map(q => q.phrase)].map(normalizePhrase);
  const safeMessages = loadSafeMessages(safePath);
  const entryText = normalizePhrase([report.summary, report.howItWorks, ...(report.redFlags || []), ...(report.realExamples || [])].join(' '));

  const added = [];
  for (const raw of candidates) {
    if (added.length >= MAX_PHRASES_PER_ENTRY) break;
    const phrase = normalizePhrase(raw);
    if (!acceptableScamPhrase(phrase, entryText, [...existing, ...added], safeMessages)) continue;
    added.push(phrase);
  }
  if (added.length === 0) return [];

  const proposedAt = new Date().toISOString();
  for (const phrase of added) {
    queue.phrases.push({ phrase, entryId: report.id ?? null, entryTitle: report.title ?? null, proposedAt, status: 'pending' });
  }
  fs.mkdirSync(path.dirname(queuePath), { recursive: true });
  fs.writeFileSync(queuePath, JSON.stringify(queue, null, 2) + '\n');
  return added;
}

// Found 2026-09-30: 46 of ~70 candidates over the previous two weeks died
// at the fact-check gate, and nothing published for 11 days. Reading the
// rejections, almost none were invented scams — the generator researches
// across many web_search results and then writes in real details from pages
// it didn't cite (a second outlet's victim story, an older FTC alert's
// script, a guessed firstReported date). The gate was right to block those
// details, but throwing out the whole candidate meant one stray sentence
// sank an otherwise well-sourced entry. This is a single cut-only repair
// pass: given the exact claims the checker flagged and the same source text,
// remove or narrow them using only that text. It adds nothing new, and the
// revised entry still has to pass findQualityIssues and the full fact-check
// again from scratch — this never lets a flagged claim through, it only
// gives a candidate one chance to drop it.
async function reviseToSupportedClaims(client, newReport, unsupportedClaims, sourceText) {
  const prompt = `A scam-database entry failed fact-checking against its cited source. Revise it so
every claim is supported by the SOURCE TEXT below. Rules:
- Remove or narrow each flagged claim. Do not add any fact, name, number, date, or example that is
  not in the source text.
- Keep everything else as close to the original wording as possible.
- Keep at least 3 red flags, 3 safety tips, and 1 real example, all supported by the source text.
  A real example may describe the pattern exactly as the source describes it.
- howItWorks stays one plain-English paragraph of at least 150 characters.
- firstReported must be an ISO 8601 date taken from a date the source text actually states (its
  publication date or the earliest dated incident it describes).

--- FLAGGED CLAIMS ---
${unsupportedClaims}

--- ENTRY ---
${JSON.stringify({
    title: newReport.title,
    summary: newReport.summary,
    howItWorks: newReport.howItWorks,
    redFlags: newReport.redFlags,
    safetyTips: newReport.safetyTips,
    realExamples: newReport.realExamples,
    spreadPlatforms: newReport.spreadPlatforms,
    firstReported: newReport.firstReported,
  }, null, 2)}

--- SOURCE TEXT (truncated) ---
${sourceText.slice(0, FACT_CHECK_SOURCE_CHARS)}`;

  const response = await client.messages.create({
    model: MODEL,
    max_tokens: 4096,
    system: 'You are a careful editor. You only cut or narrow claims; you never add new information. Call submit_revised_entry exactly once.',
    tools: [{
      name: 'submit_revised_entry',
      description: 'Submit the revised entry fields.',
      input_schema: {
        type: 'object',
        properties: {
          summary: { type: 'string' },
          howItWorks: { type: 'string' },
          redFlags: { type: 'array', items: { type: 'string' } },
          safetyTips: { type: 'array', items: { type: 'string' } },
          realExamples: { type: 'array', items: { type: 'string' } },
          spreadPlatforms: { type: 'array', items: { type: 'string' } },
          firstReported: { type: 'string' },
        },
        required: ['summary', 'howItWorks', 'redFlags', 'safetyTips', 'realExamples', 'spreadPlatforms', 'firstReported'],
        additionalProperties: false,
      },
      strict: true,
    }],
    tool_choice: { type: 'tool', name: 'submit_revised_entry' },
    messages: [{ role: 'user', content: prompt }],
  });

  const call = response.content.find(b => b.type === 'tool_use' && b.name === 'submit_revised_entry');
  if (!call || response.stop_reason === 'max_tokens') return null;
  const r = call.input;
  if (Number.isNaN(Date.parse(r.firstReported))) return null;
  return {
    ...newReport,
    summary: r.summary,
    howItWorks: r.howItWorks,
    redFlags: toArray(r.redFlags),
    safetyTips: toArray(r.safetyTips),
    realExamples: toArray(r.realExamples),
    spreadPlatforms: toArray(r.spreadPlatforms).length > 0 ? toArray(r.spreadPlatforms) : newReport.spreadPlatforms,
    firstReported: r.firstReported,
  };
}

const RESULT_EMOJI = { written: '✅', skipped: '⏭️', 'gate-rejected': '🚫', error: '❌', 'already-ran': '☑️' };

function recordOutcome(botName, fields) {
  writeGithubOutput(fields);

  const summary = { bot: botName, timestamp: new Date().toISOString(), ...fields };
  console.log('RUN_SUMMARY_JSON: ' + JSON.stringify(summary));

  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryFile) return; // not running in Actions (e.g. local testing) — nothing to append to

  const lines = [
    `### ${botName} — ${RESULT_EMOJI[fields.result] || ''} ${fields.result}`,
    '',
    '| Field | Value |',
    '|---|---|',
    `| timestamp | ${summary.timestamp} |`,
  ];
  for (const [key, value] of Object.entries(fields)) {
    if (key === 'result') continue;
    lines.push(`| ${key} | ${String(value).slice(0, 300).replace(/\|/g, '\\|').replace(/\n/g, ' ')} |`);
  }
  fs.appendFileSync(summaryFile, lines.join('\n') + '\n\n');
}

// Every fact must trace back to a real source actually fetched today — not
// only "don't invent facts" but "don't attribute a real fact to a source you
// didn't fetch," which is a distinct failure mode the fact-check gate caught
// in production (2026-08-25): a draft cited a real Malwarebytes article, then
// separately attributed other claims to an uninvolved "CyberSecurityNews"
// that was never fetched or verified. Shared across bots since both generate
// from web_search and are equally capable of doing this.
const CITATION_DISCIPLINE = `Cite exactly the source(s) you actually fetched and read via web_search —
never attribute a claim to a publication, agency, or report you did not yourself fetch, even if it
sounds plausible. Every specific fact (a statistic, a named method, a dollar figure, what the
malware/scam can technically do) must come from the text of a source you fetched, not be added for
color. If your one cited source doesn't support a detail, cut the detail — don't reach for an
uncited second source to back it up. Our checker can't open ftc.gov, consumer.ftc.gov or
militaryconsumer.gov pages, so an entry citing only those is held instead of joining the review batch:
prefer a page from another official or established source that you also fetched and that supports the
entry on its own.`;

function buildScamEntryTool() {
  return {
    name: 'submit_scam_entry',
    description: 'Submit one genuinely current, real, cited scam trend to add to the database. Call this exactly once, only if you found solid, cited evidence for a trend not already in the existing titles list.',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short, specific title, e.g. "Fake Toll Road Text Scam"' },
        category: { type: 'string', enum: CATEGORIES },
        summary: { type: 'string', description: '1-2 sentences for a preview card' },
        howItWorks: { type: 'string', description: 'One paragraph, plain English, describing the mechanics of the scam' },
        redFlags: { type: 'array', items: { type: 'string' }, description: 'At least 3 items' },
        safetyTips: { type: 'array', items: { type: 'string' }, description: 'At least 3 items' },
        realExamples: {
          type: 'array',
          items: { type: 'string' },
          description: 'Describe real reported patterns/incidents from your sources without inventing named private individuals not mentioned in those sources',
        },
        relatedScams: {
          type: 'array',
          items: { type: 'string' },
          description: 'Titles of 1-3 related scams, chosen ONLY from the existing-titles list you were given',
        },
        spreadPlatforms: { type: 'array', items: { type: 'string' }, description: 'e.g. "Text Messages", "Email", "Social Media"' },
        scamPhrases: {
          type: 'array',
          items: { type: 'string' },
          description: '2-4 short, distinctive phrases (2-6 words, lowercase) that the scam messages or calls themselves use, copied word-for-word from your howItWorks/redFlags/realExamples text, e.g. "unpaid toll", "final notice of disconnection". Only phrases a legitimate message would rarely contain — never generic ones like "your account" or "click here".',
        },
        firstReported: { type: 'string', description: 'ISO 8601 date taken from a date your source text states: the earliest dated incident it describes, or its own publication date. Never an estimate.' },
        source: { type: 'string', description: 'Real, specific citation: publication/agency name plus the exact URL you found it at, always including the https:// scheme' },
      },
      required: ['title', 'category', 'summary', 'howItWorks', 'redFlags', 'safetyTips', 'realExamples', 'spreadPlatforms', 'firstReported', 'source', 'scamPhrases', 'relatedScams'],
      additionalProperties: false,
    },
    strict: true,
  };
}

const skipTool = {
  name: 'skip_no_confident_finding',
  description: 'Call this instead of submit_scam_entry if you did not find a genuinely current, distinct, well-cited scam trend today.',
  input_schema: {
    type: 'object',
    properties: {
      reason: { type: 'string' },
    },
    required: ['reason'],
    additionalProperties: false,
  },
  strict: true,
};

// Shared orchestration: run the search/generate loop, then the full gate
// sequence, then write. Bot-specific behavior is injected via options rather
// than duplicated, since the two bots (general daily researcher, government-
// source scanner) need identical safety gates and only differ in what they
// search for and how they decide "already ran today."
//
//   buildSystemPrompt(existingTitles, forceSkip) -> string
//   alreadyRanToday(data, todayISO) -> bool        (default: reports.json's own lastUpdated)
//   extraGates: [{ name, check: async (report) => {ok, issues} }]
//   extraReportFields(entry) -> object             (merged into the written report)
//   botName: string                                (labels the structured run summary; default below)
//   maxAttempts: number                            (default 1 — try to find/write up to this many
//                                                    distinct entries in one run, each independently
//                                                    gated exactly as before; see below)
//
// maxAttempts > 1 (added 2026-09-17, per Nick's request to publish more of
// what this pipeline can actually find — both bots were hard-capped at
// exactly one entry per run regardless of how many good, distinct,
// well-cited candidates existed) loops the same single-attempt search+gate
// sequence below, re-deriving existingTitles from the in-memory data.reports
// each time so an entry written earlier in the SAME run is correctly seen as
// "already exists" by the next attempt. Every gate still runs, unchanged,
// against every candidate — this only changes how many attempts happen
// before the run ends, not what counts as a passing entry. For the default
// maxAttempts=1, behavior is byte-for-byte identical to before this change:
// a real infra error (missing key, truncated response, no tool call, no
// convergence) still aborts the run immediately; a skip/gate-rejection/
// needs-review with no attempts left still produces the exact same single
// recordOutcome call the old code made. DRY_RUN still short-circuits after
// one successful candidate, exactly as before, regardless of maxAttempts.
async function runPipeline({ buildSystemPrompt, alreadyRanToday, extraGates = [], extraReportFields = () => ({}), botName = 'daily-scam-entry', maxAttempts = 1, client: injectedClient, reportsPath = REPORTS_PATH }) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!injectedClient && !apiKey) {
    console.error('ANTHROPIC_API_KEY not set.');
    recordOutcome(botName, { result: 'error', error: 'ANTHROPIC_API_KEY not set' });
    process.exitCode = 1;
    return;
  }

  const data = JSON.parse(fs.readFileSync(reportsPath, 'utf8'));
  const todayISO = new Date().toISOString().slice(0, 10);
  const defaultAlreadyRan = (d, today) => (d.lastUpdated || '').slice(0, 10) === today;
  const ranToday = (alreadyRanToday || defaultAlreadyRan)(data, todayISO);

  if (ranToday && !process.env.DRY_RUN) {
    console.log('Already ran today. Skipping without calling the API.');
    recordOutcome(botName, { result: 'already-ran' });
    return;
  }

  // injectedClient (test-only — real callers never pass this) lets a test
  // exercise the real multi-attempt loop/gates against a fake model instead
  // of the real Anthropic API, the same dependency-injection shape
  // triageCandidate/factCheckClaims already used for the same reason.
  const client = injectedClient || new Anthropic({ apiKey });
  const forceSkip = !!process.env.FORCE_SKIP_TEST;

  const toolDefinitions = [
    { type: 'web_search_20260209', name: 'web_search' },
    buildScamEntryTool(),
    skipTool,
  ];

  const writtenTitles = [];
  let lastWritten = null;
  let lastNonWrittenOutcome = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const existingTitles = data.reports.map(r => r.title);
    const heldCandidates = loadHeldCandidates();
    const doNotProposeTitles = [...existingTitles, ...heldCandidates.map(h => h.title)];
    const messages = [{ role: 'user', content: 'Find and submit (or skip) today\'s scam trend entry.' }];
    let outcome = null;

    for (let turn = 0; turn < 8 && !outcome; turn++) {
      const response = await client.messages.create({
        model: MODEL,
        max_tokens: 16000,
        system: buildSystemPrompt(doNotProposeTitles, forceSkip),
        tools: toolDefinitions,
        messages,
      });

      messages.push({ role: 'assistant', content: response.content });

      // A truncated response can still contain a syntactically-valid tool_use
      // block with the model's own stub/placeholder content stuffed into the
      // required fields to close out the JSON — never trust it if generation
      // didn't finish naturally.
      if (response.stop_reason === 'max_tokens') {
        console.error('Response was truncated (stop_reason=max_tokens) — refusing to trust its tool call.');
        recordOutcome(botName, { result: 'error', error: 'Response truncated at max_tokens' });
        process.exitCode = 1;
        return;
      }

      const toolCalls = response.content.filter(b => b.type === 'tool_use');
      if (toolCalls.length === 0) {
        console.error('Model stopped without calling a tool.');
        recordOutcome(botName, { result: 'error', error: 'Model stopped without calling a tool' });
        process.exitCode = 1;
        return;
      }

      const submit = toolCalls.find(c => c.name === 'submit_scam_entry');
      const skip = toolCalls.find(c => c.name === 'skip_no_confident_finding');

      if (submit) {
        outcome = { type: 'submit', input: submit.input };
        break;
      }
      if (skip) {
        outcome = { type: 'skip', input: skip.input };
        break;
      }

      // Only web_search calls left — the SDK/API executes these server-side
      // automatically as part of the same turn, so this loop mainly exists to
      // let the model take multiple search rounds before deciding.
      const toolResults = toolCalls.map(c => ({
        type: 'tool_result',
        tool_use_id: c.id,
        content: 'ok',
      }));
      messages.push({ role: 'user', content: toolResults });
    }

    if (!outcome) {
      console.error('Did not converge within the turn limit.');
      recordOutcome(botName, { result: 'error', error: 'Did not converge within the turn limit' });
      process.exitCode = 1;
      return;
    }

    if (outcome.type === 'skip') {
      console.log('Skipped:', outcome.input.reason);
      lastNonWrittenOutcome = { result: 'skipped', reason: outcome.input.reason };
      continue;
    }

    // web_search results carry <cite index="..."> markup that the model
    // sometimes copies into its fields — all 6 quality-gate rejections
    // 2026-09-17..10-01. Strip the tags (keeping the text inside) before
    // the quality gate sees them.
    const entry = stripCiteMarkup(outcome.input);
    const nextId = String(Math.max(0, ...data.reports.map(r => parseInt(r.id, 10) || 0)) + 1);
    let newReport = {
      id: nextId,
      slug: slugify(entry.title),
      title: entry.title,
      summary: entry.summary,
      category: entry.category,
      firstReported: entry.firstReported,
      // Required since 2026-10-02 — it was optional, so the model always
      // left it out and every bot entry had no related scams in the app.
      // Matched case-insensitively and mapped back to the exact title.
      relatedScams: [...new Set(toArray(entry.relatedScams)
        .map(t => existingTitles.find(e => e.toLowerCase().trim() === String(t).toLowerCase().trim()))
        .filter(Boolean))].slice(0, 3),
      safetyTips: toArray(entry.safetyTips),
      datePublished: new Date().toISOString(),
      howItWorks: entry.howItWorks,
      redFlags: toArray(entry.redFlags),
      realExamples: toArray(entry.realExamples),
      source: entry.source,
      spreadPlatforms: toArray(entry.spreadPlatforms),
      isAIDiscovered: true,
      ...extraReportFields(entry),
    };

    console.log('Would write entry:', JSON.stringify(newReport, null, 2));

    // A gate rejecting a candidate is the safety net working as designed, not
    // a pipeline failure — it must not fail the Action run (no red X, no
    // exitCode 1). That would make "the gate caught something" and "the
    // pipeline is broken" look identical in run history. Only genuine
    // infrastructure problems (missing key, truncated response, an actual
    // thrown error) should fail the job; a rejected candidate just means this
    // particular attempt doesn't publish, same as the model's own voluntary
    // skip above — the run still moves on to try another attempt, if any remain.
    const issues = findQualityIssues(newReport);
    if (issues.length > 0) {
      console.error('Quality gate failed, refusing to write:', issues);
      lastNonWrittenOutcome = { result: 'gate-rejected', reason: `Quality gate: ${issues.join('; ')}` };
      continue;
    }

    const dedupCheck = checkNotDuplicate(newReport, [...data.reports, ...heldCandidates]);
    if (!dedupCheck.ok) {
      console.error('Duplicate check failed, refusing to write:', dedupCheck.issues);
      lastNonWrittenOutcome = { result: 'gate-rejected', reason: `Duplicate check: ${dedupCheck.issues.join('; ')}` };
      continue;
    }

    console.log('Verifying citation URL(s) resolve...');
    const citationCheck = await verifyCitationUrls(newReport.source);
    if (!citationCheck.ok && citationCheck.liveUrls.length > 0) {
      console.log('Dropping dead citation URL(s), keeping the live ones:', citationCheck.issues);
      newReport.source = pruneDeadCitations(newReport.source, citationCheck.deadUrls);
      citationCheck.ok = extractCitationUrls(newReport.source).length > 0;
    }
    if (Object.keys(citationCheck.archived).length > 0) {
      console.log('Using Internet Archive copies for bot-blocked citation(s):', Object.keys(citationCheck.archived));
    }
    if (!citationCheck.ok && citationCheck.blockedUrls.length > 0) {
      // The page may be real; we just can't read it. Never publishable from
      // here (nothing was fact-checked), but don't throw it away either: hold
      // it for a person, which also stops the bots proposing it again daily.
      console.error('Cited site refused the checker, holding for a person instead of publishing:', citationCheck.issues);
      const reviewPath = writeToReviewQueue(botName, newReport, {
        notFactChecked: true,
        reasoning: `Not fact-checked: ${citationCheck.issues.join('; ')}. Open the source and check every claim by hand before using this.`,
      });
      lastNonWrittenOutcome = { result: 'needs-review', reason: `Source blocked our checker: ${citationCheck.issues.join('; ')}`, reviewPath };
      continue;
    }
    if (!citationCheck.ok) {
      console.error('Citation verification failed, refusing to write:', citationCheck.issues);
      lastNonWrittenOutcome = { result: 'gate-rejected', reason: `Citation verification: ${citationCheck.issues.join('; ')}` };
      continue;
    }

    console.log('Checking cited page content is actually relevant...');
    const relevanceCheck = await checkContentRelevance(newReport, citationCheck.archived);
    if (!relevanceCheck.ok) {
      console.error('Content relevance check failed, refusing to write:', relevanceCheck.issues);
      lastNonWrittenOutcome = { result: 'gate-rejected', reason: `Content relevance: ${relevanceCheck.issues.join('; ')}` };
      continue;
    }

    let extraGateFailed = false;
    for (const gate of extraGates) {
      console.log(`Running extra gate: ${gate.name}...`);
      const result = await gate.check(newReport);
      if (!result.ok) {
        console.error(`${gate.name} failed, refusing to write:`, result.issues);
        lastNonWrittenOutcome = { result: 'gate-rejected', reason: `${gate.name}: ${result.issues.join('; ')}` };
        extraGateFailed = true;
        break;
      }
    }
    if (extraGateFailed) continue;

    console.log('Running editorial triage...');
    const triage = await triageCandidate(client, newReport, data.reports, relevanceCheck.sourceText);
    console.log('Triage assessment:', JSON.stringify(triage.assessment));
    if (!triage.passed) {
      console.error('Triage did not clear the confidence threshold, sending to review queue instead of publishing:', triage.issues);
      const reviewPath = writeToReviewQueue(botName, newReport, triage.assessment);
      lastNonWrittenOutcome = { result: 'needs-review', reason: `Triage: ${triage.issues.join('; ')}`, reviewPath };
      continue;
    }

    console.log('Fact-checking claims against the cited source...');
    let factCheck = await factCheckClaims(client, newReport, relevanceCheck.sourceText);
    if (factCheck.incomplete) factCheck = await factCheckClaims(client, newReport, relevanceCheck.sourceText);
    // Nothing to repair if the check itself didn't finish: that's a rejection.
    if (!factCheck.ok && !factCheck.incomplete) {
      console.log('Fact-check flagged claims, attempting one cut-only repair pass:', factCheck.issues);
      const revised = await reviseToSupportedClaims(client, newReport, factCheck.issues.join('; '), relevanceCheck.sourceText);
      const revisedIssues = revised ? findQualityIssues(revised) : ['repair pass returned no usable revision'];
      if (revisedIssues.length === 0) {
        console.log('Re-running fact-check on the revised entry...');
        factCheck = await factCheckClaims(client, revised, relevanceCheck.sourceText);
        if (factCheck.ok) {
          console.log('Revised entry passed fact-check:', JSON.stringify(revised, null, 2));
          newReport = revised;
        }
      } else {
        factCheck = { ok: false, issues: [...factCheck.issues, `repair pass: ${revisedIssues.join('; ')}`] };
      }
    }
    if (!factCheck.ok) {
      console.error('Fact-check failed, refusing to write:', factCheck.issues);
      lastNonWrittenOutcome = { result: 'gate-rejected', reason: `Fact-check: ${factCheck.issues.join('; ')}` };
      continue;
    }

    if (process.env.DRY_RUN) {
      console.log('[DRY_RUN] Not writing to reports.json.');
      recordOutcome(botName, { result: 'written', title: entry.title, citation: entry.source, dryRun: 'true' });
      return;
    }

    data.reports.push(newReport);
    const queuedPhrases = queueScamPhrases(toArray(entry.scamPhrases), newReport);
    if (queuedPhrases.length > 0) console.log(`Queued ${queuedPhrases.length} AI Brain phrase(s) for review: ${queuedPhrases.join(' | ')}`);
    data.version = (data.version || 0) + 1;
    data.lastUpdated = new Date().toISOString();
    fs.writeFileSync(reportsPath, JSON.stringify(data, null, 2) + '\n');

    console.log(`Wrote new entry "${entry.title}" — version now ${data.version}.`);
    writtenTitles.push(entry.title);
    lastWritten = { title: entry.title, citation: entry.source, summary: newReport.summary, slug: newReport.slug };
    lastNonWrittenOutcome = null;
  }

  if (writtenTitles.length > 0) {
    // summary/slug/citation describe only the LAST entry written this run —
    // the workflow's notify step sends one push per run, not one per entry,
    // and its commit message wants a single citation to quote, so a multi-
    // entry run only carries those fields for the final one. count/titles
    // carry the full picture for the commit message/logs.
    recordOutcome(botName, {
      result: 'written',
      ...lastWritten,
      count: String(writtenTitles.length),
      titles: writtenTitles.join(' | '),
    });
    return;
  }

  recordOutcome(botName, lastNonWrittenOutcome || { result: 'skipped', reason: 'no candidate found' });
}

module.exports = {
  REPORTS_PATH,
  MODEL,
  CATEGORIES,
  CITATION_DISCIPLINE,
  extractCitationUrls,
  fetchWithRetry,
  verifyCitationUrls,
  checkContentRelevance,
  stripHtmlToText,
  triageCandidate,
  factCheckClaims,
  reviseToSupportedClaims,
  writeToReviewQueue,
  REVIEW_DIR,
  loadHeldCandidates,
  loadSafeMessages,
  usFocusIssues,
  findQualityIssues,
  checkNotDuplicate,
  writeGithubOutput,
  recordOutcome,
  runPipeline,
  stripCiteMarkup,
  pruneDeadCitations,
  queueScamPhrases,
  normalizePhrase,
};
