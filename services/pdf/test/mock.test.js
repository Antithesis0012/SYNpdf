'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const pino = require('pino');
const { createApp } = require('../src/app');

let server; let base;
before(async () => {
  server = http.createServer(createApp({ logger: pino({ level: 'silent' }) }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const as = (user, path, init = {}) => fetch(base + path, { ...init, headers: { 'x-user-id': user, ...init.headers } });

test('upload, list, progress, delete, with per-user isolation', async () => {
  const form = new FormData();
  form.append('file', new Blob(['%PDF-1.4 mock'], { type: 'application/pdf' }), 'a.pdf');
  const up = await as('alice', '/pdfs', { method: 'POST', body: form });
  assert.equal(up.status, 202);
  const { id, status } = await up.json();
  assert.equal(status, 'processing');

  assert.equal((await (await as('alice', '/pdfs')).json()).items.length, 1);
  assert.equal((await (await as('bob', '/pdfs')).json()).items.length, 0);
  assert.equal((await as('bob', `/pdfs/${id}`)).status, 404); // cannot see Alice's PDF

  const prog = await as('alice', `/pdfs/${id}/progress`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ lastPage: 7 }),
  });
  assert.equal(prog.status, 200);
  assert.equal((await (await as('alice', `/pdfs/${id}`)).json()).lastPage, 7);

  const bad = await as('alice', `/pdfs/${id}/progress`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ lastPage: 0 }),
  });
  assert.equal(bad.status, 400);

  assert.equal((await as('bob', `/pdfs/${id}`, { method: 'DELETE' })).status, 404);
  assert.equal((await as('alice', `/pdfs/${id}`, { method: 'DELETE' })).status, 204);
  assert.equal((await as('alice', `/pdfs/${id}`)).status, 404);
});

test('requests without X-User-Id are rejected', async () => {
  const r = await fetch(`${base}/pdfs`);
  assert.equal(r.status, 401);
});
