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
