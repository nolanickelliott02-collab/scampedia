// VerifyGuard / Scampedia website JS

const API_BASE = './api';
const REPORT_API_BASE = 'https://clever-bravery-production-2d5f.up.railway.app';

function slugify(str) {
  return str.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

// Report data includes AI-researched content and user-submitted search
// queries — never trust it in an innerHTML sink without escaping first.
function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

async function fetchReports() {
  try {
    const res = await fetch(`${API_BASE}/reports.json`);
    const data = await res.json();
    const reports = (data.reports || []).map(r => ({ ...r, slug: r.slug || slugify(r.title) }));
    // Attached to the array itself (arrays are objects in JS) rather than
    // changing the return shape — every existing caller still gets a plain
    // array back, but callers that need it (the sidebar's real timestamp)
    // can read reports.lastUpdated without a second fetch of the same file.
    reports.lastUpdated = data.lastUpdated || null;
    return reports;
  } catch {
    const reports = FALLBACK_REPORTS.map(r => ({ ...r, slug: r.slug || slugify(r.title) }));
    reports.lastUpdated = null;
    return reports;
  }
}

// ---- Home page: live entry count stat ----
async function renderEntryCountStat() {
  const el = document.getElementById('entry-count-stat');
  if (!el) return;
  const reports = await fetchReports();
  el.textContent = `${reports.length}+`;
}

// ---- Home page: scam preview cards (link straight into Scampedia articles) ----
async function renderHomePreview() {
  const el = document.getElementById('scam-preview');
  if (!el) return;
  const reports = await fetchReports();
  // Badged "Latest Entries" on the page — must actually be the latest ones.
  // See js/lib/report-sort.js for why this can't be a plain .slice(0, 3).
  const preview = sortReportsByNewest(reports).slice(0, 3);
  el.innerHTML = preview.map(r => `
    <a class="scam-card" href="scams/${encodeURIComponent(r.slug)}.html">
      <div class="scam-cat">${escapeHtml(r.category)}</div>
      <h3>${escapeHtml(r.title)}</h3>
      <p>${escapeHtml(r.summary.slice(0, 110))}…</p>
    </a>
  `).join('');
}

// ===========================
// SCAMPEDIA — wiki app (hash router)
// ===========================
let allReports = [];

async function initScampedia() {
  const main = document.getElementById('wiki-main');
  if (!main) return;

  allReports = await fetchReports();

  const countEl = document.getElementById('report-count');
  if (countEl) countEl.textContent = `${allReports.length} documented scams`;

  // Was a hardcoded "Synced just now" that never changed regardless of
  // actual data age — a real timestamp or nothing, never a claimed one.
  const lastUpdatedEl = document.getElementById('last-updated');
  if (lastUpdatedEl) {
    const formatted = formatDate(allReports.lastUpdated);
    lastUpdatedEl.textContent = formatted ? `Last updated ${formatted}` : '';
  }

  renderSidebarCategories();
  bindSidebarSearch();
  bindRandomLink();
  bindReportForm();
  bindSidebarToggle();

  window.addEventListener('hashchange', route);
  route();
}

function bindRandomLink() {
  const link = document.getElementById('random-link');
  if (!link) return;
  link.addEventListener('click', e => {
    e.preventDefault();
    const pick = allReports[Math.floor(Math.random() * allReports.length)];
    if (pick) location.href = `scams/${pick.slug}.html`;
  });
}

function bindReportForm() {
  const btn = document.getElementById('report-scam-btn');
  const form = document.getElementById('report-scam-form');
  if (!btn || !form) return;

  btn.addEventListener('click', () => {
    form.classList.toggle('hidden');
    btn.setAttribute('aria-expanded', form.classList.contains('hidden') ? 'false' : 'true');
    if (!form.classList.contains('hidden')) {
      document.getElementById('report-scam-details')?.focus();
    }
  });

  form.addEventListener('submit', async e => {
    e.preventDefault();
    const details = document.getElementById('report-scam-details').value.trim();
    const email = document.getElementById('report-scam-email').value.trim();
    if (!details) return;

    const submitBtn = form.querySelector('button[type="submit"]');
    const originalLabel = submitBtn.textContent;
    submitBtn.disabled = true;
    submitBtn.textContent = 'Sending…';
    setReportStatus(form, null);

    try {
      const res = await fetch(`${REPORT_API_BASE}/api/scam-report`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ details, email: email || undefined }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error || `Request failed (${res.status})`);

      form.reset();
      setReportStatus(form, { ok: true, message: '✅ Thanks — we\'ll review your report.' });
      setTimeout(() => { form.classList.add('hidden'); btn.setAttribute('aria-expanded', 'false'); }, 2500);
    } catch (err) {
      setReportStatus(form, { ok: false, message: '⚠️ Could not send your report. Please try again.' });
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = originalLabel;
    }
  });
}

// Phones: the Browse/Categories lists sit behind one button so scams come first.
function setSidebarOpen(open) {
  const btn = document.getElementById('sidebar-toggle');
  const panel = document.getElementById('sidebar-browse');
  if (!btn || !panel) return;
  panel.classList.toggle('open', open);
  btn.setAttribute('aria-expanded', String(open));
}

function bindSidebarToggle() {
  const btn = document.getElementById('sidebar-toggle');
  if (!btn) return;
  btn.addEventListener('click', () => setSidebarOpen(btn.getAttribute('aria-expanded') !== 'true'));
  // Also covers tapping the category that's already showing, which fires no hashchange.
  document.getElementById('sidebar-browse')?.addEventListener('click', e => {
    if (e.target.closest('a')) setSidebarOpen(false);
  });
}

// ---- Home page: search box, opens the database's own search ----
function bindHeroSearch() {
  const form = document.getElementById('hero-search');
  if (!form) return;
  form.addEventListener('submit', e => {
    e.preventDefault();
    const q = document.getElementById('hero-search-input').value.trim();
    location.href = q ? `scampedia.html#/search/${encodeURIComponent(q)}` : 'scampedia.html';
  });
}

function setReportStatus(form, result) {
  let el = form.querySelector('.report-status');
  if (!result) {
    el?.remove();
    return;
  }
  if (!el) {
    el = document.createElement('div');
    el.className = 'report-status';
    form.appendChild(el);
  }
  el.textContent = result.message;
  // Screen readers announce the result through the form's polite live region.
  const live = form.querySelector('.report-status-live');
  if (live) live.textContent = result.message;
  el.classList.toggle('report-status-ok', result.ok);
  el.classList.toggle('report-status-error', !result.ok);
}

function bindSidebarSearch() {
  const input = document.getElementById('search');
  if (!input) return;
  input.addEventListener('input', () => {
    const q = input.value.trim();
    if (q) {
      location.hash = `#/search/${encodeURIComponent(q)}`;
    } else if (location.hash.startsWith('#/search')) {
      location.hash = '#/';
    }
  });
}

function renderSidebarCategories() {
  const el = document.getElementById('sidebar-cats');
  if (!el) return;
  const counts = {};
  allReports.forEach(r => { counts[r.category] = (counts[r.category] || 0) + 1; });
  const icons = {
    'Phone Scam': '📞', 'AI Scam': '🤖', 'Government Scam': '🏛️',
    'Tech Scam': '💻', 'Romance Scam': '💔', 'Investment Scam': '💰',
    'Shopping Scam': '🛍️', 'Employment Scam': '💼', 'Delivery Scam': '📦',
    'Charity Scam': '❤️', 'Rental Scam': '🏠'
  };
  el.innerHTML = Object.keys(counts).sort().map(cat => `
    <a href="#/category/${slugify(cat)}" class="sidebar-cat-link" data-cat="${escapeHtml(cat)}">
      <span>${icons[cat] || '⚠️'} ${escapeHtml(cat)}</span>
      <span class="sidebar-cat-count">${counts[cat]}</span>
    </a>
  `).join('');
}

function setActiveSidebar(navKey, catSlug) {
  document.querySelectorAll('.sidebar-link, .sidebar-cat-link').forEach(el => el.classList.remove('active'));
  if (navKey) document.querySelector(`.sidebar-link[data-nav="${CSS.escape(navKey)}"]`)?.classList.add('active');
  if (catSlug) document.querySelector(`.sidebar-cat-link[href="#/category/${CSS.escape(catSlug)}"]`)?.classList.add('active');
}

// ---- Router ----
function route() {
  const hash = location.hash.replace(/^#\/?/, '');
  const [seg, ...rest] = hash.split('/');
  const param = rest.join('/');

  // Legacy hash-routed article view — now a real static page at /scams/<slug>.html
  // (crawlable, shareable, works with zero JS). Redirect old #/wiki/ links there.
  if (seg === 'wiki' && param) { location.replace(`scams/${param}.html`); return; }
  if (seg === 'category' && param) return renderBrowse({ categorySlug: param });
  if (seg === 'search' && param) return renderBrowse({ query: decodeURIComponent(param) });
  if (seg === 'az') return renderAZIndex();
  return renderBrowse({});
}

// A zero-results page shouldn't be a dead end — real category names from
// the live database (never invented examples), plus a link back to
// browsing everything. js/lib/search.js's suggestedCategories() picks
// these from allReports, so they're always real and always current.
function noResultsHtml(query) {
  const suggestions = suggestedCategories(allReports);
  const suggestionLinks = suggestions
    .map(cat => `<a href="#/category/${slugify(cat)}" class="no-results-suggestion">${escapeHtml(cat)}</a>`)
    .join('');
  return `
    <div class="no-results">
      <div class="no-results-icon">🔍</div>
      <p>${query ? `No results for "${escapeHtml(query)}".` : 'No scams found.'}</p>
      ${suggestions.length ? `
        <p class="no-results-try">Try a category instead:</p>
        <div class="no-results-suggestions">${suggestionLinks}</div>
      ` : ''}
      <a href="#/" class="no-results-browse-all">Browse all scams →</a>
    </div>
  `;
}

// How many cards the grid shows before "Show more". The count is kept in
// history.state, so Back from an article returns to the same place.
const CARDS_PER_PAGE = 24;

function bindShowMore(reports) {
  const btn = document.getElementById('show-more');
  if (!btn) return;
  btn.addEventListener('click', () => {
    const grid = document.querySelector('#wiki-main .scam-grid');
    const from = grid.children.length;
    const to = Math.min(from + CARDS_PER_PAGE, reports.length);
    grid.insertAdjacentHTML('beforeend', reports.slice(from, to).map(cardHtml).join(''));
    history.replaceState({ ...history.state, shown: to }, '');
    grid.children[from]?.focus({ preventScroll: true });
    if (to >= reports.length) btn.parentElement.remove();
    else btn.textContent = showMoreLabel(reports.length - to);
  });
}

function showMoreLabel(left) {
  return `Show more (${left} left)`;
}

// ---- Browse view (grid, optionally filtered) ----
function renderBrowse({ categorySlug, query }) {
  const main = document.getElementById('wiki-main');
  let reports = allReports;
  let heading = 'Latest Scam Reports';
  let sub = `The Scampedia database — the same entries the VerifyGuard app syncs, newest first.`;
  let isFeed = true;

  if (categorySlug) {
    reports = reports.filter(r => slugify(r.category) === categorySlug);
    heading = reports[0]?.category || 'Category';
    sub = `${reports.length} scam${reports.length === 1 ? '' : 's'} in this category.`;
    setActiveSidebar(null, categorySlug);
    isFeed = false;
  } else if (query) {
    const q = query.toLowerCase();
    const exactMatches = reports.filter(r =>
      r.title.toLowerCase().includes(q) ||
      r.summary.toLowerCase().includes(q) ||
      r.category.toLowerCase().includes(q) ||
      r.safetyTips.some(t => t.toLowerCase().includes(q))
    );
    // Forgiving, not just fast: a real typo (one wrong/missing letter)
    // shouldn't return nothing when the pattern it's typo'd from is
    // right there in the database. Only tried as a fallback — exact
    // substring match is always preferred when it finds anything.
    const usedFuzzy = exactMatches.length === 0;
    reports = usedFuzzy ? fuzzyMatchReports(reports, query) : exactMatches;
    heading = `Search: "${query}"`;
    sub = usedFuzzy && reports.length > 0
      ? `${reports.length} close match${reports.length === 1 ? '' : 'es'} for "${query}" — showing similar results.`
      : `${reports.length} result${reports.length === 1 ? '' : 's'} found.`;
    setActiveSidebar(null, null);
    isFeed = false;
    const input = document.getElementById('search');
    if (input && input.value !== query) input.value = query;
  } else {
    setActiveSidebar('all', null);
  }

  if (isFeed) {
    reports = sortReportsByNewest(reports);
  }

  const shown = Math.min(Math.max(Number(history.state?.shown) || 0, CARDS_PER_PAGE), reports.length);
  const left = reports.length - shown;
  const gridHtml = reports.length
    ? `<div class="scam-grid">${reports.slice(0, shown).map(cardHtml).join('')}</div>
       ${left > 0 ? `<div class="center-btn"><button type="button" class="btn btn-secondary btn-lg" id="show-more">${showMoreLabel(left)}</button></div>` : ''}`
    : noResultsHtml(query);

  main.innerHTML = `
    <div class="wiki-browse-header">
      <h1>${escapeHtml(heading)}</h1>
      <p>${escapeHtml(sub)}</p>
    </div>
    ${isFeed ? `<div class="wiki-feed-note"><span class="live-dot"></span> Synced live with the VerifyGuard app</div>` : ''}
    ${gridHtml}
  `;
  bindShowMore(reports);
}

function formatDate(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (isNaN(d)) return null;
  // Pinned to UTC so every visitor sees the same date regardless of their
  // local timezone — date-only ISO strings parse as UTC midnight, which
  // otherwise rolls back a day for anyone west of UTC.
  return d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function cardHtml(r) {
  const date = formatDate(r.datePublished || r.firstReported);
  return `
    <a class="scam-card" href="scams/${encodeURIComponent(r.slug)}.html">
      <div class="scam-card-meta">
        <span class="scam-cat">${escapeHtml(r.category)}</span>
        ${date ? `<span>·</span><span class="scam-card-date">${escapeHtml(date)}</span>` : ''}
        ${r.isAIDiscovered ? `<span class="ai-pill">🤖 AI-researched</span>` : ''}
        ${r.isGovSourced ? `<span class="gov-pill">🏛️ Gov-Verified</span>` : ''}
      </div>
      <h2>${escapeHtml(r.title)}</h2>
      <p>${escapeHtml(r.summary.slice(0, 120))}…</p>
    </a>
  `;
}

// ---- A-Z index ----
function renderAZIndex() {
  const main = document.getElementById('wiki-main');
  setActiveSidebar('az', null);

  const sorted = sortReportsAlphabetically(allReports);
  const groups = {};
  sorted.forEach(r => {
    const letter = r.title[0].toUpperCase();
    (groups[letter] = groups[letter] || []).push(r);
  });

  const groupsHtml = Object.keys(groups).sort().map(letter => `
    <div>
      <div class="az-group-letter">${escapeHtml(letter)}</div>
      <div class="az-group-items">
        ${groups[letter].map(r => `
          <a class="az-item" href="scams/${encodeURIComponent(r.slug)}.html">
            <span>${escapeHtml(r.title)}</span>
            <span class="az-item-cat">${escapeHtml(r.category)}</span>
          </a>
        `).join('')}
      </div>
    </div>
  `).join('');

  main.innerHTML = `
    <div class="wiki-browse-header">
      <h1>A–Z Index</h1>
      <p>Every documented scam, alphabetically.</p>
    </div>
    <div class="az-list">${groupsHtml}</div>
  `;
}

// ---- Init ----
document.addEventListener('DOMContentLoaded', () => {
  bindHeroSearch();
  renderHomePreview();
  renderEntryCountStat();
  initScampedia();
});

// ---- Fallback data (if API unreachable) ----
const FALLBACK_REPORTS = [
  {
    id: "1", title: "Grandparent Emergency Scam",
    summary: "Scammers call pretending to be your grandchild in trouble needing urgent money via gift cards.",
    category: "Phone Scam", firstReported: "2020-01-01T00:00:00Z", relatedScams: ["AI Voice Clone Scam"],
    safetyTips: ["Never send money without calling back on a known number.", "Create a secret family code word."]
  },
  {
    id: "2", title: "AI Voice Clone Scam",
    summary: "Deepfake voice calls impersonating family members in manufactured emergency situations.",
    category: "AI Scam", firstReported: "2023-03-15T00:00:00Z", relatedScams: [],
    safetyTips: ["Establish a family safe word.", "Hang up and call back on a saved number."]
  },
  {
    id: "3", title: "Fake IRS Tax Refund Scam",
    summary: "Calls claiming you owe back taxes or are due a refund if you pay a fee via gift cards.",
    category: "Government Scam", firstReported: "2015-06-01T00:00:00Z", relatedScams: [],
    safetyTips: ["The IRS never demands gift card payments.", "Verify at IRS.gov."]
  }
];
