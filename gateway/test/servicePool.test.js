'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ServicePool } = require('../src/lb/servicePool');

test('round-robin spreads picks evenly across resolved instances', async () => {
  const pool = new ServicePool({ name: 's', url: 'http://svc:4001', resolve: async () => ['10.0.0.3', '10.0.0.1', '10.0.0.2'] });
  await pool.refresh();
  const counts = {};
  for (let i = 0; i < 300; i++) {
    const { id } = pool.pick();
    counts[id] = (counts[id] || 0) + 1;
  }
  assert.deepEqual(counts, { '10.0.0.1': 100, '10.0.0.2': 100, '10.0.0.3': 100 });
  assert.equal(pool.pick().baseUrl, 'http://10.0.0.1:4001'); // keeps port, sorted order
});

test('picks up scaled-up and scaled-down replicas on refresh', async () => {
  let addrs = ['10.0.0.1'];
  const pool = new ServicePool({ name: 's', url: 'http://svc:80', resolve: async () => addrs });
  await pool.refresh();
  assert.equal(pool.list().length, 1);
  addrs = ['10.0.0.1', '10.0.0.2'];
  await pool.refresh();
  assert.deepEqual(pool.list().map((i) => i.id), ['10.0.0.1', '10.0.0.2']);
  addrs = ['10.0.0.2'];
  await pool.refresh();
  assert.deepEqual(pool.list().map((i) => i.id), ['10.0.0.2']);
  assert.equal(pool.pick().id, '10.0.0.2');
});

test('keeps the last known instances when DNS fails or is empty', async () => {
  let fail = false; let addrs = ['10.0.0.1', '10.0.0.2'];
  const pool = new ServicePool({
    name: 's', url: 'http://svc:80',
    resolve: async () => { if (fail) throw new Error('ENOTFOUND'); return addrs; },
  });
  await pool.refresh();
  fail = true;
  await pool.refresh();
  assert.equal(pool.list().length, 2);
  fail = false; addrs = [];
  await pool.refresh();
  assert.equal(pool.list().length, 2);
});

test('before the first refresh it falls back to the hostname', () => {
  const pool = new ServicePool({ name: 's', url: 'http://svc:80', resolve: async () => [] });
  assert.equal(pool.pick().baseUrl, 'http://svc');
});

test('a literal IP URL is used as-is and never resolved', async () => {
  let called = false;
  const pool = new ServicePool({ name: 's', url: 'http://127.0.0.1:9999', resolve: async () => { called = true; return []; } });
  await pool.start();
  assert.equal(called, false);
  assert.equal(pool.pick().baseUrl, 'http://127.0.0.1:9999');
  pool.stop();
});

// Phase 3: strategies and health

const three = () => async () => ['10.0.0.1', '10.0.0.2', '10.0.0.3'];

test('least-connections picks the replica with the fewest requests in flight', async () => {
  const pool = new ServicePool({ name: 's', url: 'http://svc:80', strategy: 'least-connections', resolve: three() });
  await pool.refresh();
  const [a, b, c] = pool.list().map((i) => pool.instances.get(i.id));
  pool.begin(a); pool.begin(a); pool.begin(b); // a:2, b:1, c:0
  assert.equal(pool.pick().id, c.id);
  pool.begin(c); pool.begin(c); // a:2, b:1, c:2
  assert.equal(pool.pick().id, b.id);
  pool.end(a); pool.end(a); // a:0
  assert.equal(pool.pick().id, a.id);
});

test('least-connections rotates between replicas when they are tied', async () => {
  const pool = new ServicePool({ name: 's', url: 'http://svc:80', strategy: 'least-connections', resolve: three() });
  await pool.refresh();
  const counts = {};
  for (let i = 0; i < 30; i++) counts[pool.pick().id] = (counts[pool.pick().id] || 0) + 1;
  assert.equal(Object.keys(counts).length, 3);
});

test('sticky: the same user always lands on the same replica; users spread out', async () => {
  const pool = new ServicePool({ name: 's', url: 'http://svc:80', strategy: 'sticky', resolve: three() });
  await pool.refresh();
  const first = pool.pick({ userId: 'user-42' }).id;
  for (let i = 0; i < 20; i++) assert.equal(pool.pick({ userId: 'user-42' }).id, first);
  const perReplica = {};
  for (let u = 0; u < 3000; u++) {
    const id = pool.pick({ userId: `user-${u}` }).id;
    perReplica[id] = (perReplica[id] || 0) + 1;
  }
  for (const n of Object.values(perReplica)) assert.ok(n > 800 && n < 1200, JSON.stringify(perReplica));
});

test('sticky: removing a replica only moves that replica\'s users (rendezvous hashing)', async () => {
  let addrs = ['10.0.0.1', '10.0.0.2', '10.0.0.3'];
  const pool = new ServicePool({ name: 's', url: 'http://svc:80', strategy: 'sticky', resolve: async () => addrs });
  await pool.refresh();
  const before = new Map();
  for (let u = 0; u < 1000; u++) before.set(u, pool.pick({ userId: `u${u}` }).id);
  addrs = ['10.0.0.1', '10.0.0.3'];
  await pool.refresh();
  for (let u = 0; u < 1000; u++) {
    const now = pool.pick({ userId: `u${u}` }).id;
    if (before.get(u) !== '10.0.0.2') assert.equal(now, before.get(u), `user ${u} moved unnecessarily`);
  }
});

test('sticky falls back to round-robin for anonymous requests', async () => {
  const pool = new ServicePool({ name: 's', url: 'http://svc:80', strategy: 'sticky', resolve: three() });
  await pool.refresh();
  assert.equal(new Set([pool.pick().id, pool.pick().id, pool.pick().id]).size, 3);
});

test('active health checks remove a replica after N failures and restore it after one success', async () => {
  const down = new Set();
  const pool = new ServicePool({
    name: 's', url: 'http://svc:80', resolve: three(), unhealthyAfter: 2,
    probe: async (url) => !down.has(new URL(url).hostname),
  });
  await pool.refresh();
  down.add('10.0.0.2');
  await pool.checkHealth();
  assert.equal(pool.list().find((i) => i.id === '10.0.0.2').healthy, true, 'one failure is tolerated');
  await pool.checkHealth();
  assert.equal(pool.list().find((i) => i.id === '10.0.0.2').healthy, false);
  for (let i = 0; i < 30; i++) assert.notEqual(pool.pick().id, '10.0.0.2');
  down.clear();
  await pool.checkHealth();
  assert.equal(pool.list().find((i) => i.id === '10.0.0.2').healthy, true);
});

test('a proxy connection failure removes the replica immediately', async () => {
  const pool = new ServicePool({ name: 's', url: 'http://svc:80', resolve: three() });
  await pool.refresh();
  pool.reportFailure(pool.instances.get('10.0.0.1'));
  const picked = new Set(Array.from({ length: 10 }, () => pool.pick().id));
  assert.deepEqual([...picked].sort(), ['10.0.0.2', '10.0.0.3']);
});

test('pick returns null when no replica is healthy; exclude avoids already-tried replicas', async () => {
  const pool = new ServicePool({ name: 's', url: 'http://svc:80', resolve: three() });
  await pool.refresh();
  const exclude = new Set(['10.0.0.1', '10.0.0.2']);
  assert.equal(pool.pick({ exclude }).id, '10.0.0.3');
  exclude.add('10.0.0.3');
  assert.ok(pool.pick({ exclude }), 'all tried: a repeat is allowed rather than failing');
  for (const inst of pool.instances.values()) pool.reportFailure(inst);
  assert.equal(pool.pick(), null);
});

test('health and counters survive a DNS refresh', async () => {
  const pool = new ServicePool({ name: 's', url: 'http://svc:80', resolve: three() });
  await pool.refresh();
  const inst = pool.instances.get('10.0.0.1');
  pool.begin(inst); pool.reportFailure(inst);
  await pool.refresh();
  const after = pool.list().find((i) => i.id === '10.0.0.1');
  assert.equal(after.requests, 1);
  assert.equal(after.healthy, false);
});

test('unknown strategy is rejected', () => {
  assert.throws(() => new ServicePool({ name: 's', url: 'http://svc:80', strategy: 'random' }));
});
