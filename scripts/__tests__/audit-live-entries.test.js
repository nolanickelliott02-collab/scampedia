'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { auditEntry } = require('../audit-live-entries');

const page = `<main>${'Scammers stole $500 from a shopper in 2025. '.repeat(20)}</main>`;
const entry = { id: '1', slug: 'x', title: 'X', source: 'News, https://example.com/a', realExamples: [] };
const client = (stop_reason, input) => ({ messages: { create: async () => ({ stop_reason, usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'tool_use', input }] }) } });

test('audit: a cut-off answer is an error, never a pass', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(page, { headers: { 'content-type': 'text/html' } }));
  assert.equal((await auditEntry(client('max_tokens', {}), entry)).status, 'error');
  assert.equal((await auditEntry(client('tool_use', { problems: [] }), entry)).status, 'ok');
  assert.equal((await auditEntry(client('tool_use', { problems: [{ realProblem: true }] }), entry)).status, 'problems');
  assert.equal((await auditEntry(client('tool_use', { problems: [{ realProblem: false }] }), entry)).status, 'ok');
});

test('audit: an entry whose pages can\'t be read is not reported as fine', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('no', { status: 403 }));
  assert.equal((await auditEntry(client('tool_use', { problems: [] }), entry)).status, 'unreadable');
  assert.equal((await auditEntry(client('tool_use', { problems: [] }), { ...entry, source: 'FTC' })).status, 'no-link');
});
