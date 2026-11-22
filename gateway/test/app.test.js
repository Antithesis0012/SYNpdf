'use strict';
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const pino = require('pino');
const { createApp } = require('../src/app');

const SECRET = 'test-secret';

/** Start an HTTP server on a random port; resolves with its base URL. */
function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
}

/** A fake downstream service that echoes what it received. */
function echoService(name) {
  return http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        status: 'up', mongo: 'up', redisQueue: 'up', queue: { consumersActive: 2, length: 0, pending: 0 },
      }));
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json', 'x-from': name });
      res.end(JSON.stringify({
        service: name, method: req.method, url: req.url, headers: req.headers,
        body: Buffer.concat(chunks).toString(),
      }));
    });
  });
}

describe('gateway', () => {
  let gatewayUrl; let gatewayServer; let auth; let pdf;
  let limiterResult = { allowed: true, remaining: 9, retryAfterMs: 0, limit: 10 };
  let limiterError = null;
  const limiterKeys = [];

  before(async () => {
    auth = echoService('auth-service');
    pdf = echoService('pdf-service');
    const [authUrl, pdfUrl] = await Promise.all([listen(auth), listen(pdf)]);

    const config = {
      jwtSecret: SECRET,
      services: { 'auth-service': authUrl, 'pdf-service': pdfUrl },
      proxyTimeoutMs: 2000,
      healthTimeoutMs: 500,
      rateLimit: { failOpen: true },
      corsOrigins: ['*'],
      trustProxy: false,
    };
    const limiter = {
      async take(key) {
        limiterKeys.push(key);
        if (limiterError) throw limiterError;
        return limiterResult;
      },
    };
    const redis = { ping: async () => 'PONG' };
    const app = createApp({ config, logger: pino({ level: 'silent' }), redis, limiter });
    gatewayServer = http.createServer(app);
    gatewayUrl = await listen(gatewayServer);
  });

  after(() => {
    gatewayServer.closeAllConnections?.();
    gatewayServer.close(); auth.close(); pdf.close();
  });

  const token = (sub = 'user-1', opts = {}) => jwt.sign({ sub, email: 'a@b.c' }, SECRET, { expiresIn: '1h', ...opts });

  test('generates an X-Request-Id and forwards it downstream', async () => {
    const r = await fetch(`${gatewayUrl}/auth/login`, { method: 'POST', body: '{}' });
    const id = r.headers.get('x-request-id');
    assert.match(id, /^[0-9a-f-]{36}$/);
    const body = await r.json();
    assert.equal(body.headers['x-request-id'], id);
  });

  test('keeps a valid client-supplied X-Request-Id', async () => {
    const r = await fetch(`${gatewayUrl}/auth/login`, { method: 'POST', headers: { 'x-request-id': 'client-abc-123' } });
    assert.equal(r.headers.get('x-request-id'), 'client-abc-123');
  });

  test('routes public auth endpoints without a token, body intact', async () => {
    const r = await fetch(`${gatewayUrl}/auth/register`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"email":"x@y.z"}',
    });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.service, 'auth-service');
    assert.equal(body.url, '/auth/register');
    assert.equal(body.body, '{"email":"x@y.z"}');
  });

  test('rejects protected routes without a token (401, standard error shape)', async () => {
    const r = await fetch(`${gatewayUrl}/pdfs`);
    assert.equal(r.status, 401);
    const body = await r.json();
    assert.equal(body.error.code, 'UNAUTHORIZED');
    assert.equal(body.error.requestId, r.headers.get('x-request-id'));
  });

  test('distinguishes expired and invalid tokens', async () => {
    const expired = token('u', { expiresIn: -10 });
    let r = await fetch(`${gatewayUrl}/pdfs`, { headers: { authorization: `Bearer ${expired}` } });
    assert.equal((await r.json()).error.code, 'TOKEN_EXPIRED');
    const forged = jwt.sign({ sub: 'u' }, 'wrong-secret');
    r = await fetch(`${gatewayUrl}/pdfs`, { headers: { authorization: `Bearer ${forged}` } });
    assert.equal((await r.json()).error.code, 'INVALID_TOKEN');
  });

  test('forwards the verified user id and drops spoofed identity headers', async () => {
    const r = await fetch(`${gatewayUrl}/pdfs/abc/progress?x=1`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${token('real-user')}`, 'x-user-id': 'attacker' },
    });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.service, 'pdf-service');
    assert.equal(body.url, '/pdfs/abc/progress?x=1');
    assert.equal(body.headers['x-user-id'], 'real-user');
    assert.equal(body.headers.authorization, undefined);
  });

  test('rate limits by user when logged in and by IP otherwise', async () => {
    limiterKeys.length = 0;
    await fetch(`${gatewayUrl}/pdfs`, { headers: { authorization: `Bearer ${token('u42')}` } });
    await fetch(`${gatewayUrl}/auth/login`, { method: 'POST' });
    assert.equal(limiterKeys[0], 'user:u42');
    assert.match(limiterKeys[1], /^ip:/);
  });

  test('returns 429 with Retry-After and X-RateLimit-Remaining when the bucket is empty', async () => {
    limiterResult = { allowed: false, remaining: 0, retryAfterMs: 1200, limit: 10 };
    try {
      const r = await fetch(`${gatewayUrl}/pdfs`, { headers: { authorization: `Bearer ${token()}` } });
      assert.equal(r.status, 429);
      assert.equal(r.headers.get('retry-after'), '2');
      assert.equal(r.headers.get('x-ratelimit-remaining'), '0');
      assert.equal((await r.json()).error.code, 'RATE_LIMITED');
    } finally {
      limiterResult = { allowed: true, remaining: 9, retryAfterMs: 0, limit: 10 };
    }
  });

  test('fails open when the rate limiter (Redis) is down', async () => {
    limiterError = new Error('redis down');
    try {
      const r = await fetch(`${gatewayUrl}/auth/login`, { method: 'POST' });
      assert.equal(r.status, 200);
    } finally {
      limiterError = null;
    }
  });

  test('answers CORS preflight and exposes rate-limit headers', async () => {
    const r = await fetch(`${gatewayUrl}/pdfs`, {
      method: 'OPTIONS',
      headers: { origin: 'http://localhost:5000', 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization' },
    });
    assert.equal(r.status, 204);
    assert.equal(r.headers.get('access-control-allow-origin'), 'http://localhost:5000');
    const get = await fetch(`${gatewayUrl}/auth/login`, { method: 'POST', headers: { origin: 'http://localhost:5000' } });
    assert.match(get.headers.get('access-control-expose-headers'), /Retry-After/);
  });

  test('unknown paths return 404 JSON', async () => {
    const r = await fetch(`${gatewayUrl}/nope`);
    assert.equal(r.status, 404);
    assert.equal((await r.json()).error.code, 'NOT_FOUND');
  });

  test('/health aggregates services, redis and mongo', async () => {
    const r = await fetch(`${gatewayUrl}/health`);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.status, 'ok');
    assert.equal(body.checks['auth-service'].status, 'up');
    assert.equal(body.checks['pdf-service'].status, 'up');
    assert.equal(body.checks.redis.status, 'up');
    assert.equal(body.checks.mongo.status, 'up');
    assert.equal(body.checks['redis-queue'].status, 'up');
    assert.deepEqual(body.checks.worker, { status: 'up', active: 2, backlog: 0, pending: 0 });
  });

  test('returns 503 and degraded health when a service is down', async () => {
    await new Promise((r) => pdf.close(r));
    pdf.closeAllConnections?.();
    // POST is not retried: the connection error comes straight back as 502.
    const post = await fetch(`${gatewayUrl}/pdfs`, { method: 'POST', headers: { authorization: `Bearer ${token()}` } });
    assert.equal(post.status, 502);
    assert.equal((await post.json()).error.code, 'UPSTREAM_UNAVAILABLE');
    // The failed connection took the only replica out of rotation: 503.
    const r = await fetch(`${gatewayUrl}/pdfs`, { headers: { authorization: `Bearer ${token()}` } });
    assert.equal(r.status, 503);
    assert.equal((await r.json()).error.code, 'SERVICE_UNAVAILABLE');
    const h = await fetch(`${gatewayUrl}/health`);
    assert.equal(h.status, 503);
    assert.equal((await h.json()).checks['pdf-service'].status, 'down');
  });
});
