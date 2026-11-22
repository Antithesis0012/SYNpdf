'use strict';
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const Redis = require('ioredis');
const { takeToken, TokenBucketLimiter } = require('../src/ratelimit/tokenBucket');

const opts = { capacity: 5, refillPerSec: 2 }; // burst 5, then 1 token per 500 ms

describe('token bucket algorithm (pure)', () => {
  test('a new bucket starts full and allows a burst of `capacity`', () => {
    let state = null;
    for (let i = 0; i < 5; i++) {
      const r = takeToken(state, 1000, opts);
      assert.equal(r.allowed, true, `request ${i + 1} should pass`);
      assert.equal(r.remaining, 4 - i);
      state = r.state;
    }
    const denied = takeToken(state, 1000, opts);
    assert.equal(denied.allowed, false);
    assert.equal(denied.remaining, 0);
  });

  test('retryAfterMs is the time until one token is back', () => {
    let state = { tokens: 0, ts: 1000 };
    const r = takeToken(state, 1000, opts);
    assert.equal(r.allowed, false);
    assert.equal(r.retryAfterMs, 500); // 1 token / 2 per sec

    state = { tokens: 0.5, ts: 1000 };
    assert.equal(takeToken(state, 1000, opts).retryAfterMs, 250);
  });

  test('tokens refill in proportion to elapsed time', () => {
    const empty = { tokens: 0, ts: 0 };
    assert.equal(takeToken(empty, 499, opts).allowed, false); // 0.998 tokens
    const r = takeToken(empty, 500, opts); // exactly 1 token
    assert.equal(r.allowed, true);
    assert.equal(r.remaining, 0);
  });

  test('refill never exceeds capacity', () => {
    const r = takeToken({ tokens: 0, ts: 0 }, 60_000, opts); // a minute idle
    assert.equal(r.allowed, true);
    assert.equal(r.remaining, 4); // capped at 5, then took 1
  });

  test('a denied request does not consume tokens', () => {
    const state = { tokens: 0.9, ts: 1000 };
    const r = takeToken(state, 1000, opts);
    assert.equal(r.allowed, false);
    assert.equal(r.state.tokens, 0.9);
  });

  test('a clock that goes backwards does not add or remove tokens', () => {
    const r = takeToken({ tokens: 2, ts: 5000 }, 4000, opts);
    assert.equal(r.allowed, true);
    assert.equal(r.state.tokens, 1);
  });

  test('cost > 1 takes several tokens at once', () => {
    const r = takeToken(null, 0, { ...opts, cost: 3 });
    assert.equal(r.allowed, true);
    assert.equal(r.remaining, 2);
    const r2 = takeToken(r.state, 0, { ...opts, cost: 3 });
    assert.equal(r2.allowed, false);
    assert.equal(r2.retryAfterMs, 500); // needs 1 more token
  });

  test('constructor rejects non-positive settings', () => {
    const fakeRedis = { defineCommand() {} };
    assert.throws(() => new TokenBucketLimiter(fakeRedis, { capacity: 0, refillPerSec: 1 }));
    assert.throws(() => new TokenBucketLimiter(fakeRedis, { capacity: 1, refillPerSec: 0 }));
  });
});

/*
 * Integration: run the real Lua script in Redis and check that it agrees with
 * the pure implementation step by step. Skipped when no Redis is reachable
 * (start one with: docker compose up -d redis, or set REDIS_URL).
 */
describe('token bucket Lua script in Redis', () => {
  let redis;
  let available = false;

  before(async () => {
    redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379', {
      lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null,
    });
    redis.on('error', () => {});
    try {
      await redis.connect();
      await redis.ping();
      available = true;
    } catch {
      available = false;
    }
  });
  after(() => redis?.disconnect());

  test('Lua and JS implementations agree on a sequence of requests', async (t) => {
    if (!available) return t.skip('Redis not reachable');
    const prefix = `rl-test:${process.pid}:${Date.now()}:`;
    const limiter = new TokenBucketLimiter(redis, { ...opts, keyPrefix: prefix });

    // Bursts, waits, partial refills and a long idle period.
    const times = [0, 0, 0, 0, 0, 0, 0, 100, 250, 500, 750, 1000, 1001, 1002, 4000, 4000, 4000, 30_000];
    let state = null;
    for (const now of times) {
      const expected = takeToken(state, now, opts);
      state = expected.state;
      const actual = await limiter.take('k', { nowMs: now });
      assert.deepEqual(
        { allowed: actual.allowed, remaining: actual.remaining, retryAfterMs: actual.retryAfterMs },
        { allowed: expected.allowed, remaining: expected.remaining, retryAfterMs: expected.retryAfterMs },
        `mismatch at t=${now}`,
      );
    }
    await redis.del(`${prefix}k`);
  });

  test('concurrent requests never overspend the bucket (atomicity)', async (t) => {
    if (!available) return t.skip('Redis not reachable');
    const prefix = `rl-test:${process.pid}:${Date.now()}:`;
    const limiter = new TokenBucketLimiter(redis, { capacity: 10, refillPerSec: 1, keyPrefix: prefix });
    const results = await Promise.all(Array.from({ length: 50 }, () => limiter.take('c', { nowMs: 1 })));
    assert.equal(results.filter((r) => r.allowed).length, 10);
    await redis.del(`${prefix}c`);
  });

  test('bucket keys get a TTL so idle clients do not leak memory', async (t) => {
    if (!available) return t.skip('Redis not reachable');
    const prefix = `rl-test:${process.pid}:${Date.now()}:`;
    const limiter = new TokenBucketLimiter(redis, { ...opts, keyPrefix: prefix });
    await limiter.take('ttl');
    const ttl = await redis.pttl(`${prefix}ttl`);
    assert.ok(ttl > 0 && ttl <= 3500, `ttl was ${ttl}`); // 5/2 s + 1 s slack
    await redis.del(`${prefix}ttl`);
  });
});
