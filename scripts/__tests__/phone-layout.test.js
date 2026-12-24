'use strict';

// Until 2026-12-24 every page but the learn pages hid its menu links on
// phones, and "Download Free" went to the home page, not the App Store.

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', '..', f), 'utf8');

test('the stylesheet never hides the whole menu', () => {
  assert.doesNotMatch(read('css/styles.css'), /\.nav-links a:not\(\.btn\)\s*\{\s*display:\s*none/);
});

test('header app buttons go to the App Store', () => {
  for (const f of ['scampedia.html', 'scripts/build-scam-pages.js', 'scripts/build-learn-pages.js']) {
    assert.doesNotMatch(read(f), /index\.html#get-app/, f);
  }
});

test('the home page offers search and the crisis page', () => {
  const html = read('index.html');
  assert.match(html, /id="hero-search"/);
  assert.match(html, /href="learn\/i-think-ive-been-scammed\.html"/);
});
