const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
const dates = JSON.parse(read('data/entry-dates.json'));
const { reports } = JSON.parse(read('api/reports.json'));
const SITE_LAUNCH = '2026-05-27';

test('every slug in entry-dates.json is a live entry', () => {
  const live = new Set(reports.map(r => r.slug));
  for (const s of [...dates.hideFirstReported, ...Object.keys(dates.added)]) assert.ok(live.has(s), s);
});

test('no page claims it was added before the site launched', () => {
  for (const r of reports) {
    const added = dates.added[r.slug] || r.datePublished;
    assert.ok(added >= SITE_LAUNCH, `${r.slug}: ${added}`);
    const page = read(`scams/${r.slug}.html`);
    const shown = page.match(/<span>Added ([^<]+)<\/span>/);
    assert.ok(shown && new Date(shown[1] + ' UTC') >= new Date(SITE_LAUNCH), `${r.slug}: ${shown && shown[1]}`);
  }
});

test('pages with an unsourced first-reported year do not show one', () => {
  for (const s of dates.hideFirstReported) assert.doesNotMatch(read(`scams/${s}.html`), /First Reported/i, s);
});

test('pages with a sourced year still show it', () => {
  assert.match(read('scams/jury-duty-scam.html'), /First Reported<\/span>\s*<span class="wiki-infobox-value">2005/);
});
