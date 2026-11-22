'use strict';
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const pino = require('pino');
const { createApp } = require('../src/app');
const { memoryUserRepo } = require('../src/users');
const { validateRegister } = require('../src/validation');

const config = { jwtSecret: 'test', jwtExpiresIn: '1d', bcryptRounds: 4 };

describe('validation', () => {
  test('normalises email and trims name', () => {
    const v = validateRegister({ email: '  Alice@Example.COM ', password: 'password1', name: ' Alice ' });
    assert.deepEqual(v, { email: 'alice@example.com', password: 'password1', name: 'Alice' });
  });
  test('rejects bad input', () => {
    const ok = { email: 'a@b.co', password: 'password1', name: 'A' };
    for (const bad of [
      { ...ok, email: 'not-an-email' },
      { ...ok, password: 'short' },
      { ...ok, password: 'x'.repeat(73) },
      { ...ok, name: '   ' },
      { ...ok, email: 42 },
      {},
    ]) {
      assert.throws(() => validateRegister(bad), (e) => e.status === 400, JSON.stringify(bad));
    }
  });
});

describe('auth-service HTTP', () => {
  let server; let base; let dbUp = true;

  before(async () => {
    const app = createApp({ config, logger: pino({ level: 'silent' }), users: memoryUserRepo(), checkDb: async () => dbUp });
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => server.close());

  const post = (path, body, raw) => fetch(base + path, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-request-id': 'req-test-1' },
    body: raw ?? JSON.stringify(body),
  });

  test('register returns 201, a 1-day JWT and the user without the hash', async () => {
    const r = await post('/auth/register', { email: 'bob@example.com', password: 'hunter2hunter2', name: 'Bob' });
    assert.equal(r.status, 201);
    const { token, user } = await r.json();
    assert.equal(user.email, 'bob@example.com');
    assert.equal(user.passwordHash, undefined);
    const payload = jwt.verify(token, 'test');
    assert.equal(payload.sub, user.id);
    assert.equal(payload.exp - payload.iat, 86400);
  });

  test('duplicate email (any case) gives 409 EMAIL_TAKEN', async () => {
    const r = await post('/auth/register', { email: 'BOB@example.com', password: 'hunter2hunter2', name: 'Bob 2' });
    assert.equal(r.status, 409);
    const body = await r.json();
    assert.equal(body.error.code, 'EMAIL_TAKEN');
    assert.equal(body.error.requestId, 'req-test-1');
  });

  test('login works with the right password', async () => {
    const r = await post('/auth/login', { email: 'Bob@Example.com', password: 'hunter2hunter2' });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.ok(body.token);
    assert.equal(body.user.name, 'Bob');
  });

  test('wrong password and unknown user both give the same 401', async () => {
    const a = await post('/auth/login', { email: 'bob@example.com', password: 'wrong-password' });
    const b = await post('/auth/login', { email: 'nobody@example.com', password: 'whatever1' });
    assert.equal(a.status, 401);
    assert.equal(b.status, 401);
    assert.deepEqual((await a.json()).error.message, (await b.json()).error.message);
  });

  test('malformed JSON gives 400 INVALID_JSON', async () => {
    const r = await post('/auth/login', null, '{not json');
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error.code, 'INVALID_JSON');
  });

  test('/health reflects mongo status', async () => {
    let r = await fetch(`${base}/health`);
    assert.deepEqual(await r.json(), { status: 'up', mongo: 'up' });
    dbUp = false;
    r = await fetch(`${base}/health`);
    assert.equal(r.status, 503);
    dbUp = true;
  });
});
