'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const pino = require('pino');
const { createApp } = require('../src/app');
const { ServicePool } = require('../src/lb/servicePool');

/**
 * Three fake auth-service replicas on different ports behind one pool. The
 * pool's DNS lookup is replaced by a list of "host" ids, each mapped to its
 * own port, which is what Docker DNS does with one IP per replica.
 */
let replicas = []; let gateway; let gatewayUrl;

function replica(name) {
  return http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json', 'x-served-by': name });
      res.end(JSON.stringify(req.url === '/health'
        ? { status: 'up', mongo: 'up', redisQueue: 'up', queue: { consumersActive: 1, length: 0, pending: 0 } }
        : { name }));
    });
  });
}

before(async () => {
  replicas = ['a', 'b', 'c'].map(replica);
  const ports = await Promise.all(replicas.map((s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)))));

  const authPool = new ServicePool({ name: 'auth-service', url: 'http://auth:1', resolve: async () => ['a', 'b', 'c'] });
  // Map each resolved id to its own local port (stand-in for one IP per container).
  authPool.instanceFor = (id) => ({ id, baseUrl: `http://127.0.0.1:${ports['abc'.indexOf(id)] ?? 1}` });
  await authPool.refresh();
  const pdfPool = new ServicePool({ name: 'pdf-service', url: `http://127.0.0.1:${ports[0]}` });

  const app = createApp({
    config: {
      jwtSecret: 'x', services: {}, proxyTimeoutMs: 2000, healthTimeoutMs: 500,
      rateLimit: { failOpen: true }, corsOrigins: ['*'], trustProxy: false,
    },
    logger: pino({ level: 'silent' }),
    redis: { ping: async () => 'PONG' },
    limiter: { take: async () => ({ allowed: true, remaining: 1, retryAfterMs: 0, limit: 1 }) },
    pools: { 'auth-service': authPool, 'pdf-service': pdfPool },
  });
  gateway = http.createServer(app);
  await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
  gatewayUrl = `http://127.0.0.1:${gateway.address().port}`;
});

after(() => {
  gateway.closeAllConnections?.(); gateway.close();
  for (const s of replicas) { s.closeAllConnections?.(); s.close(); }
});

test('requests are spread evenly over all replicas (X-Served-By)', async () => {
  const counts = { a: 0, b: 0, c: 0 };
  for (let i = 0; i < 30; i++) {
    const r = await fetch(`${gatewayUrl}/auth/login`, { method: 'POST' });
    assert.equal(r.status, 200);
    counts[r.headers.get('x-served-by')]++;
  }
  assert.deepEqual(counts, { a: 10, b: 10, c: 10 });
});

test('/health checks every replica individually and flags a dead one', async () => {
  let body = await (await fetch(`${gatewayUrl}/health`)).json();
  assert.equal(body.checks['auth-service'].status, 'up');
  assert.equal(body.checks['auth-service'].instancesTotal, 3);

  replicas[1].closeAllConnections?.();
  await new Promise((r) => replicas[1].close(r));
  const res = await fetch(`${gatewayUrl}/health`);
  body = await res.json();
  assert.equal(res.status, 503);
  assert.equal(body.checks['auth-service'].status, 'degraded');
  assert.equal(body.checks['auth-service'].instancesUp, 2);
});
