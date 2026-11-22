'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { LRUCache, ENTRY_OVERHEAD_BYTES } = require('../src/cache/lruCache');

// Entry size = value bytes + key bytes + overhead. With 1-char keys, a
// Buffer of n bytes costs n + 1 + 64.
const cost = (n) => n + 1 + ENTRY_OVERHEAD_BYTES;
const buf = (n) => Buffer.alloc(n);

describe('LRUCache', () => {
  test('get returns stored values and undefined for missing keys', () => {
    const c = new LRUCache({ maxBytes: 10_000 });
    c.set('a', { x: 1 });
    assert.deepEqual(c.get('a'), { x: 1 });
    assert.equal(c.get('nope'), undefined);
  });

  test('evicts the least recently used entry when over the byte limit', () => {
    const c = new LRUCache({ maxBytes: cost(100) * 3 });
    c.set('a', buf(100)); c.set('b', buf(100)); c.set('c', buf(100));
    c.set('d', buf(100)); // over by one entry → oldest ("a") goes
    assert.deepEqual(c.keys(), ['d', 'c', 'b']);
    assert.equal(c.stats().evictions, 1);
  });

  test('get() refreshes recency, so the touched entry survives eviction', () => {
    const c = new LRUCache({ maxBytes: cost(100) * 3 });
    c.set('a', buf(100)); c.set('b', buf(100)); c.set('c', buf(100));
    c.get('a'); // order now a, c, b → b is least recently used
    c.set('d', buf(100));
    assert.equal(c.has('a'), true);
    assert.equal(c.has('b'), false);
    assert.deepEqual(c.keys(), ['d', 'a', 'c']);
  });

  test('one large entry can evict several small ones', () => {
    const c = new LRUCache({ maxBytes: cost(100) * 4 });
    for (const k of ['a', 'b', 'c', 'd']) c.set(k, buf(100));
    c.set('e', buf(400)); // 465 bytes: three 165-byte entries must go to fit in 660
    assert.deepEqual(c.keys(), ['e', 'd']);
    assert.equal(c.stats().evictions, 3);
    assert.ok(c.stats().bytes <= c.maxBytes);
  });

  test('refuses items larger than maxItemBytes, and drops any old value for that key', () => {
    const c = new LRUCache({ maxBytes: 10_000, maxItemBytes: cost(500) });
    assert.equal(c.set('a', buf(500)), true);
    assert.equal(c.set('a', buf(501)), false);
    assert.equal(c.has('a'), false); // no stale value left behind
    assert.equal(c.stats().rejected, 1);
    assert.equal(c.stats().bytes, 0);
  });

  test('updating a key replaces the value and adjusts the byte total', () => {
    const c = new LRUCache({ maxBytes: 10_000 });
    c.set('a', buf(100));
    c.set('a', buf(300));
    assert.equal(c.size, 1);
    assert.equal(c.stats().bytes, cost(300));
    assert.equal(c.get('a').length, 300);
  });

  test('delete and clear keep the byte total correct', () => {
    const c = new LRUCache({ maxBytes: 10_000 });
    c.set('a', buf(10)); c.set('b', buf(20));
    assert.equal(c.delete('a'), true);
    assert.equal(c.delete('a'), false);
    assert.equal(c.stats().bytes, cost(20));
    c.clear();
    assert.equal(c.size, 0);
    assert.equal(c.stats().bytes, 0);
    assert.deepEqual(c.keys(), []);
    c.set('z', buf(1)); // still usable after clear
    assert.deepEqual(c.keys(), ['z']);
  });

  test('explicit size overrides the computed size', () => {
    const c = new LRUCache({ maxBytes: 10_000 });
    c.set('a', 'x', { size: 1000 });
    assert.equal(c.stats().bytes, 1000 + 1 + ENTRY_OVERHEAD_BYTES);
  });

  test('entries expire after their TTL (lazy, counted as a miss)', () => {
    let now = 1000;
    const c = new LRUCache({ maxBytes: 10_000, now: () => now });
    c.set('a', 'v', { ttlMs: 500 });
    c.set('b', 'v'); // no TTL
    now = 1499;
    assert.equal(c.get('a'), 'v');
    now = 1500;
    assert.equal(c.get('a'), undefined);
    assert.equal(c.get('b'), 'v');
    const s = c.stats();
    assert.equal(s.expirations, 1);
    assert.equal(s.items, 1);
  });

  test('counts hits and misses and computes the hit rate', () => {
    const c = new LRUCache({ maxBytes: 10_000 });
    c.set('a', 1);
    c.get('a'); c.get('a'); c.get('a'); c.get('x');
    const s = c.stats();
    assert.equal(s.hits, 3);
    assert.equal(s.misses, 1);
    assert.equal(s.hitRate, 0.75);
  });

  test('peek does not change recency or counters', () => {
    const c = new LRUCache({ maxBytes: cost(10) * 2 });
    c.set('a', buf(10)); c.set('b', buf(10));
    c.peek('a');
    c.set('c', buf(10)); // a is still the oldest
    assert.equal(c.has('a'), false);
    assert.equal(c.stats().hits, 0);
  });

  test('onRemove reports why each entry left', () => {
    const removed = [];
    const c = new LRUCache({ maxBytes: cost(10) * 2, onRemove: (k, why) => removed.push(`${k}:${why}`) });
    c.set('a', buf(10)); c.set('b', buf(10)); c.set('c', buf(10));
    c.delete('b');
    assert.deepEqual(removed, ['a:evict', 'b:delete']);
  });

  test('stays consistent under many random operations', () => {
    const c = new LRUCache({ maxBytes: 50_000, maxItemBytes: 5_000 });
    const shadow = new Map(); // key -> size, to cross-check
    let seed = 42;
    const rand = (n) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed % n; };
    for (let i = 0; i < 20_000; i++) {
      const key = `k${rand(300)}`;
      const op = rand(10);
      if (op < 5) c.set(key, buf(rand(6000)));
      else if (op < 9) c.get(key);
      else c.delete(key);
    }
    // Walk the list both ways and compare with the Map and the byte total.
    let total = 0; let n = 0;
    for (let node = c.head.next; node !== c.tail; node = node.next) {
      assert.equal(node.next.prev, node);
      assert.equal(c.map.get(node.key), node);
      total += node.size; n++;
      shadow.set(node.key, node.size);
    }
    assert.equal(n, c.map.size);
    assert.equal(total, c.stats().bytes);
    assert.ok(total <= c.maxBytes);
  });

  test('get/set are O(1): 200k operations on a 50k-entry cache stay fast', () => {
    const c = new LRUCache({ maxBytes: 50_000 * 100 });
    const start = process.hrtime.bigint();
    for (let i = 0; i < 100_000; i++) c.set(`key${i}`, 'v');
    for (let i = 0; i < 100_000; i++) c.get(`key${i % 60_000}`);
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    // A linear-time implementation would take minutes here; allow plenty of slack for slow CI.
    assert.ok(ms < 2000, `took ${ms}ms`);
  });

  test('rejects an invalid configuration', () => {
    assert.throws(() => new LRUCache({ maxBytes: 0 }));
  });
});
