'use strict';

// Defects found reviewing PR #64 (2026-12-28). ftc.gov answers the bots with
// HTTP 404 for every page, so real FTC alerts were logged as "not a real page"
// and thrown away; and rejected alert emails left the run green. No real
// network, model or notification call is made here.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { verifyCitationUrls, factCheckClaims, reviseToSupportedClaims, runPipeline } = require('../lib/scam-pipeline');

const FTC = 'https://consumer.ftc.gov/consumer-alerts/2026/12/an-alert';
const INDEX = 'https://consumer.ftc.gov/consumer-alerts';

async function withFetch(statusFor, fn) {
  const real = global.fetch;
  const seen = [];
  global.fetch = async (url) => { seen.push(String(url)); return new Response('x', { status: statusFor(String(url)) }); };
  try { return await fn(seen); } finally { global.fetch = real; }
}

test('a 404 from an FTC site that also 404s its own index is blocked, not dead, and never passes', async () => {
  await withFetch(() => 404, async () => {
    const r = await verifyCitationUrls(`FTC, ${FTC}`);
    assert.equal(r.ok, false);
    assert.deepEqual(r.liveUrls, []);
    assert.deepEqual(r.blockedUrls, [FTC]);
    assert.match(r.issues[0], /refused our checker/);
  });
});

test('a 404 from an FTC site whose index opens is an ordinary dead link', async () => {
  await withFetch(u => (u === INDEX ? 200 : 404), async () => {
    const r = await verifyCitationUrls(`FTC, ${FTC}`);
    assert.deepEqual(r.blockedUrls, []);
    assert.match(r.issues[0], /not a real page/);
  });
});

test('a 404 anywhere else is dead: no probe, no archive rescue', async () => {
  await withFetch(() => 404, async (seen) => {
    const r = await verifyCitationUrls('News, https://news.example.com/story');
    assert.deepEqual(r.blockedUrls, []);
    assert.ok(seen.every(u => u.startsWith('https://news.example.com/')), seen.join(' '));
  });
});

test('a lookalike of ftc.gov gets no special treatment', async () => {
  await withFetch(() => 404, async () => {
    for (const u of ['https://notftc.gov/a', 'https://ftc.gov.example.com/a']) {
      assert.deepEqual((await verifyCitationUrls(`X, ${u}`)).blockedUrls, []);
    }
  });
});

test('an entry whose only source blocks us is held for a person and never written', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blocked-'));
  const reportsPath = path.join(dir, 'reports.json');
  const before = JSON.stringify({ version: 1, lastUpdated: '2026-01-01T00:00:00Z', reports: [] });
  fs.writeFileSync(reportsPath, before);
  const slug = 'blocked-source-unit-test-scam';
  const reviewDir = path.join(__dirname, '..', '..', 'review');
  const mine = () => fs.readdirSync(reviewDir).filter(f => f.endsWith(`-${slug}.json`));
  let calls = 0;
  const client = { messages: { async create() {
    calls++;
    return { stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'submit_scam_entry', id: '1', input: {
      title: 'Blocked Source Unit Test Scam', category: 'Phone Scam',
      summary: 'Callers pretend to be a federal official and ask people to mail cash for safekeeping.',
      howItWorks: 'A caller claims to be a federal official and says the person\'s savings are at risk. They tell the person to put cash in a box and mail it for safekeeping, then keep the money and stop answering.',
      redFlags: ['A call about savings at risk', 'A request to mail cash', 'Pressure to keep it secret'],
      safetyTips: ['Hang up', 'Call the agency on its official number', 'Talk to someone you trust first'],
      realExamples: ['The agency described callers asking people to mail cash in a box.'],
      relatedScams: [], spreadPlatforms: ['Phone Calls'], scamPhrases: [], firstReported: '2026-12-17', source: `FTC, ${FTC}`,
    } }] };
  } } };
  const out = process.env.GITHUB_OUTPUT;
  process.env.GITHUB_OUTPUT = path.join(dir, 'out');
  try {
    await withFetch(() => 404, () => runPipeline({ buildSystemPrompt: () => 'x', client, reportsPath }));
    assert.match(fs.readFileSync(path.join(dir, 'out'), 'utf8'), /result=needs-review/);
    assert.equal(fs.readFileSync(reportsPath, 'utf8'), before);
    assert.equal(calls, 1, 'no paid triage or fact-check call for a page nobody could read');
    assert.equal(mine().length, 1);
    const held = JSON.parse(fs.readFileSync(path.join(reviewDir, mine()[0]), 'utf8'));
    assert.equal(held.triage.notFactChecked, true);
  } finally {
    for (const f of mine()) fs.unlinkSync(path.join(reviewDir, f));
    fs.rmSync(dir, { recursive: true, force: true });
    if (out === undefined) delete process.env.GITHUB_OUTPUT; else process.env.GITHUB_OUTPUT = out;
  }
});

const ENTRY = { title: 't', summary: 's', howItWorks: 'h', redFlags: ['r'], safetyTips: ['a'], realExamples: ['e'], spreadPlatforms: ['Email', 'Auction Websites'], firstReported: '2026-01-01' };

test('the fact-check sees where the scam spreads, and the repair pass can correct it', async () => {
  let prompt = '';
  await factCheckClaims({ messages: { async create(a) { prompt = a.messages[0].content; return { stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'submit_fact_check', input: { checkedClaims: [] } }] }; } } }, ENTRY, 'source');
  assert.match(prompt, /Spreads through: Email \| Auction Websites/);
  assert.match(prompt, /in the source but not in the entry is not a claim/);
  const answer = { ...ENTRY, spreadPlatforms: ['Auction Websites'] }; delete answer.title;
  const revised = await reviseToSupportedClaims({ messages: { async create() { return { stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'submit_revised_entry', input: answer }] }; } } }, ENTRY, 'Email', 'source');
  assert.deepEqual(revised.spreadPlatforms, ['Auction Websites']);
});

const wf = (f) => fs.readFileSync(path.join(__dirname, '..', '..', '.github', 'workflows', f), 'utf8');

test('every alert and push request fails loudly when the service refuses it', () => {
  for (const f of ['daily-scam-entry.yml', 'gov-scam-scan.yml', 'scampedia-staleness-check.yml', 'notify-new-entries.yml']) {
    const posts = wf(f).split('\n').filter(l => /curl .*-X POST/.test(l));
    assert.ok(posts.length > 0, f);
    for (const l of posts) assert.match(l, /--fail-with-body/, `${f}: ${l.trim()}`);
    assert.doesNotMatch(wf(f), /continuing anyway/, f);
  }
});

test('the review-list check does not listen for events a bot causes', () => {
  const on = wf('review-pr-entries.yml').split('\npermissions:')[0];
  assert.match(on, /push:\n\s+branches: \[scampedia\/pending-batch\]/);
  assert.match(on, /types: \[reopened, edited\]/);
});
