'use strict';
/**
 * StreamConsumer against a real Redis (skipped if unreachable):
 *   docker run --rm -d -p 6399:6379 redis:7-alpine
 */
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const Redis = require('ioredis');
const pino = require('pino');
const { StreamConsumer } = require('../src/consumer');

const REDIS_URL = process.env.TEST_REDIS_URL || 'redis://localhost:6399';
let available = false; const clients = [];
const client = () => { const r = new Redis(REDIS_URL, { maxRetriesPerRequest: 1 }); clients.push(r); return r; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { if (await fn()) return true; await wait(50); }
  return false;
}

function makeConsumer(stream, name, handle) {
  return new StreamConsumer({
    blocking: client(), redis: client(), handle, logger: pino({ level: 'silent' }),
    queue: { stream, group: 'g', consumer: name, maxLen: 1000, blockMs: 200, claimIdleMs: 300, claimEveryMs: 200 },
  });
}

describe('StreamConsumer (Redis Streams)', () => {
  before(async () => {
    const r = new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null });
    r.on('error', () => {});
    try { await r.connect(); await r.ping(); available = true; } catch { available = false; } finally { r.disconnect(); }
  });
  after(() => { for (const c of clients) c.disconnect(); });

  test('each message goes to exactly one of two consumers, and is ACKed + deleted', async (t) => {
    if (!available) return t.skip('Redis not reachable');
    const stream = `test:${Date.now()}:share`;
    const seen = [];
    const handler = (name) => async (m) => { seen.push(`${name}:${m.pdfId}`); await wait(20); return { action: 'done' }; };
    const a = makeConsumer(stream, 'a', handler('a'));
    const b = makeConsumer(stream, 'b', handler('b'));
    a.run(); b.run();
    await wait(100);
    const r = client();
    for (let i = 0; i < 20; i++) await r.xadd(stream, '*', 'pdfId', `p${i}`, 'ownerId', 'o');
    assert.ok(await until(() => seen.length === 20), `processed ${seen.length}`);
    await a.stop(); await b.stop();
    const ids = seen.map((s) => s.split(':')[1]);
    assert.equal(new Set(ids).size, 20, 'no message processed twice');
    assert.ok(seen.some((s) => s.startsWith('a:')) && seen.some((s) => s.startsWith('b:')), 'work was shared');
    assert.equal(await r.xlen(stream), 0, 'processed entries deleted');
    assert.equal(Number((await r.xpending(stream, 'g'))[0]), 0, 'nothing left pending');
  });

  test('a message left unACKed by a crashed worker is reclaimed by another (XAUTOCLAIM)', async (t) => {
    if (!available) return t.skip('Redis not reachable');
    const stream = `test:${Date.now()}:claim`;
    const r = client();
    await r.xgroup('CREATE', stream, 'g', '0', 'MKSTREAM');
    await r.xadd(stream, '*', 'pdfId', 'orphan', 'ownerId', 'o');
    // "dead" consumer reads it and never ACKs
    await r.xreadgroup('GROUP', 'g', 'dead', 'COUNT', 1, 'STREAMS', stream, '>');

    const handled = [];
    const live = makeConsumer(stream, 'live', async (m) => { handled.push(m.pdfId); return { action: 'done' }; });
    live.run();
    assert.ok(await until(() => handled.includes('orphan')), 'orphan reclaimed');
    await live.stop();
    assert.equal(live.stats.reclaimed, 1);
    assert.equal(Number((await r.xpending(stream, 'g'))[0]), 0);
  });

  test('a retry is ACKed, parked in the delayed set, and comes back after its delay', async (t) => {
    if (!available) return t.skip('Redis not reachable');
    const stream = `test:${Date.now()}:retry`;
    const times = [];
    const c = makeConsumer(stream, 'c', async () => {
      times.push(Date.now());
      return times.length === 1 ? { action: 'retry', delayMs: 700 } : { action: 'done' };
    });
    c.run();
    await wait(100);
    const r = client();
    await r.xadd(stream, '*', 'pdfId', 'p', 'ownerId', 'o', 'requestId', 'req-1');
    assert.ok(await until(() => times.length === 1));
    await wait(100);
    assert.equal(await r.zcard(`${stream}:delayed`), 1, 'parked while waiting');
    assert.equal(Number((await r.xpending(stream, 'g'))[0]), 0, 'original was ACKed');
    assert.ok(await until(() => times.length === 2, 3000), 'retried');
    await c.stop();
    assert.ok(times[1] - times[0] >= 650, `retried after ${times[1] - times[0]}ms`);
    assert.equal(await r.zcard(`${stream}:delayed`), 0);
    assert.equal(c.stats.retried, 1);
    assert.equal(c.stats.processed, 1);
  });

  test('an unexpected handler error leaves the message pending (not lost)', async (t) => {
    if (!available) return t.skip('Redis not reachable');
    const stream = `test:${Date.now()}:err`;
    let calls = 0;
    const c = makeConsumer(stream, 'c', async () => { calls++; throw new Error('mongo down'); });
    c.q.claimIdleMs = 60000; // don't reclaim during this test
    c.run();
    await wait(100);
    const r = client();
    await r.xadd(stream, '*', 'pdfId', 'p', 'ownerId', 'o');
    assert.ok(await until(() => calls === 1));
    await c.stop();
    assert.equal(Number((await r.xpending(stream, 'g'))[0]), 1);
  });
});
