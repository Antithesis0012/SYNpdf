'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { backoffDelay } = require('../src/backoff');

const opts = { baseMs: 1000, maxMs: 30000 };

test('grows exponentially: delays fall in [exp/2, exp] for exp = 1s, 2s, 4s', () => {
  for (const [attempt, exp] of [[1, 1000], [2, 2000], [3, 4000], [4, 8000]]) {
    assert.equal(backoffDelay(attempt, opts, () => 0), exp / 2);
    assert.equal(backoffDelay(attempt, opts, () => 1), exp);
    const d = backoffDelay(attempt, opts);
    assert.ok(d >= exp / 2 && d <= exp, `attempt ${attempt}: ${d}`);
  }
});

test('is capped at maxMs', () => {
  assert.equal(backoffDelay(20, opts, () => 1), 30000);
  assert.ok(backoffDelay(20, opts) <= 30000);
});

test('jitter spreads retries of simultaneous failures apart', () => {
  const delays = new Set(Array.from({ length: 50 }, () => backoffDelay(3, opts)));
  assert.ok(delays.size > 30, `only ${delays.size} distinct delays`);
});
