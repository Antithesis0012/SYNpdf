'use strict';
/**
 * Circuit breaker, retries, sticky routing and /metrics through the real
 * gateway, with fake replicas whose behaviour each test controls.
 */
const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const pino = require('pino');
const { createApp } = require('../src/app');
const { ServicePool } = require('../src/lb/servicePool');

const SECRET = 's';
const token = (sub) => `Bearer ${jwt.sign({ sub }, SECRET)}`;
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));

/** A fake replica: `mode` decides how it answers; `hits` counts requests. */
function replica(name) {
  const r = { name, mode: 'ok', hits: 0 };
  r.server = http.createServer((req, res) => {
    req.resume();
    if (req.url === '/health' || req.url === '/metrics') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ status: 'up', service: name }));
    }
    r.hits++;
    if (r.mode === 'error') { res.writeHead(503); return res.end(); }
    if (r.mode === 'hang') return; // never answers → proxy timeout
    res.writeHead(200, { 'content-type': 'application/json', 'x-served-by': name });
    res.end(JSON.stringify({ name }));
  });
  return r;
}

describe('gateway resilience', () => {
  let replicas; let gateway; let url; let app; let pdfPool;

  before(async () => {
    replicas = ['a', 'b', 'c'].map(replica);
    const ports = await Promise.all(replicas.map((r) => listen(r.server)));
    const portOf = Object.fromEntries(replicas.map((r, i) => [r.name, ports[i]]));
    pdfPool = new ServicePool({ name: 'pdf-service', url: 'http://pdf:1', strategy: 'round-robin', resolve: async () => ['a', 'b', 'c'] });
    pdfPool.instanceFor = (id) => ({ id, baseUrl: `http://127.0.0.1:${portOf[id] ?? 1}` });
    await pdfPool.refresh();
    const authPool = new ServicePool({ name: 'auth-service', url: `http://127.0.0.1:${ports[0]}` });

    app = createApp({
      config: {
        jwtSecret: SECRET, services: {}, proxyTimeoutMs: 300, healthTimeoutMs: 300,
        rateLimit: { failOpen: true }, corsOrigins: ['*'], trustProxy: false,
        breaker: { failureThreshold: 3, windowMs: 5000, cooldownMs: 400, halfOpenMaxCalls: 1 },
        retry: { maxRetries: 2, baseMs: 5 },
      },
      logger: pino({ level: 'silent' }),
      redis: { ping: async () => 'PONG' },
      limiter: { take: async () => ({ allowed: true, remaining: 1, retryAfterMs: 0, limit: 1 }) },
      pools: { 'auth-service': authPool, 'pdf-service': pdfPool },
      metricsPools: { worker: new ServicePool({ name: 'worker', url: `http://127.0.0.1:${ports[2]}`, healthIntervalMs: 0 }) },
    });
    gateway = http.createServer(app);
    url = `http://127.0.0.1:${await listen(gateway)}`;
  });

  after(() => {
    gateway.closeAllConnections?.(); gateway.close();
    for (const r of replicas) { r.server.closeAllConnections?.(); r.server.close(); }
  });

  beforeEach(() => {
    for (const r of replicas) { r.mode = 'ok'; r.hits = 0; }
    for (const inst of pdfPool.instances.values()) inst.healthy = true;
  });

  const get = (path = '/pdfs', user = 'u1') => fetch(url + path, { headers: { authorization: token(user) } });

  test('a GET that gets 503 from one replica is retried on another (client sees 200)', async () => {
    replicas[0].mode = 'error';
    for (let i = 0; i < 6; i++) {
      const r = await get();
      assert.equal(r.status, 200);
      assert.notEqual(r.headers.get('x-served-by'), 'a');
    }
    assert.ok(replicas[0].hits > 0, 'the failing replica was tried');
    assert.equal(app.locals.breakers['pdf-service'].state, 'CLOSED', 'retries hid the failure from the breaker');
    assert.ok(app.locals.metrics.get('upstream_retries') > 0);
  });

  test('a POST is never retried (not idempotent)', async () => {
    replicas.forEach((r) => { r.mode = 'error'; });
    const r = await fetch(`${url}/pdfs`, { method: 'POST', headers: { authorization: token('u1') }, body: 'x' });
    assert.equal(r.status, 503);
    assert.equal(replicas.reduce((n, x) => n + x.hits, 0), 1);
  });

  test('a hanging replica times out and the GET is retried elsewhere', async () => {
    replicas[0].mode = 'hang'; replicas[1].mode = 'hang';
    const r = await get();
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-served-by'), 'c');
  });

  test('breaker: opens after repeated failures, fails fast, half-opens, then closes on recovery', async () => {
    const breaker = app.locals.breakers['pdf-service'];
    replicas.forEach((r) => { r.mode = 'error'; });

    // Each client request (after its retries) is one breaker failure.
    for (let i = 0; i < 3; i++) assert.equal((await get()).status, 503);
    assert.equal(breaker.state, 'OPEN');

    // While open: instant 503 with Retry-After, and replicas are not contacted.
    const hitsBefore = replicas.reduce((n, x) => n + x.hits, 0);
    const t0 = Date.now();
    const fast = await get();
    assert.equal(fast.status, 503);
    assert.ok(fast.headers.get('retry-after'));
    assert.equal((await fast.json()).error.code, 'SERVICE_UNAVAILABLE');
    assert.ok(Date.now() - t0 < 50, 'failed fast');
    assert.equal(replicas.reduce((n, x) => n + x.hits, 0), hitsBefore, 'no replica contacted');

    // Service recovers; after the cooldown one trial request closes the circuit.
    replicas.forEach((r) => { r.mode = 'ok'; });
    await new Promise((r) => setTimeout(r, 450));
    assert.equal((await get()).status, 200);
    assert.equal(breaker.state, 'CLOSED');

    const health = await (await fetch(`${url}/health`)).json();
    assert.equal(health.circuitBreakers['pdf-service'].state, 'CLOSED');
    assert.equal(health.circuitBreakers['pdf-service'].opened, 1);
    assert.ok(app.locals.metrics.get('breaker_rejected') >= 1);
  });

  test('sticky routing through the gateway: each user keeps one replica', async () => {
    pdfPool.strategy = 'sticky';
    try {
      for (const user of ['alice', 'bob', 'carol', 'dave']) {
        const seen = new Set();
        for (let i = 0; i < 5; i++) seen.add((await get('/pdfs', user)).headers.get('x-served-by'));
        assert.equal(seen.size, 1, `${user} moved between replicas`);
      }
    } finally {
      pdfPool.strategy = 'round-robin';
    }
  });

  test('/metrics reports requests, latency, breaker and per-replica counts; /metrics/all scrapes replicas', async () => {
    await get();
    const m = await (await fetch(`${url}/metrics`)).json();
    assert.equal(m.service, 'gateway');
    assert.ok(m.requests.total > 0);
    assert.ok(m.requests.byStatus['200'] > 0);
    assert.ok(m.latencyMs.p95 >= m.latencyMs.p50);
    assert.equal(m.upstreams['pdf-service'].lbStrategy, 'round-robin');
    assert.equal(m.upstreams['pdf-service'].instances.length, 3);
    assert.ok(m.upstreams['pdf-service'].instances.every((i) => typeof i.requests === 'number'));
    assert.ok('state' in m.upstreams['pdf-service'].breaker);

    const all = await (await fetch(`${url}/metrics/all`)).json();
    assert.equal(all['pdf-service'].length, 3);
    assert.equal(all.worker.length, 1);
    assert.equal(all.gateway.service, 'gateway');
  });
});
