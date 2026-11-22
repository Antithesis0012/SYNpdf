'use strict';

/**
 * Exponential backoff with "equal jitter".
 *
 *   exp   = min(maxMs, baseMs * 2^(attempt-1))     1 s, 2 s, 4 s, ... capped
 *   delay = exp/2 + random(0, exp/2)
 *
 * The exponential part gives a struggling dependency more and more room. The
 * jitter spreads the retries of many failed jobs over time, so they don't all
 * hit the dependency again at the same instant (a "thundering herd").
 *
 * @param {number} attempt  1 for the first retry
 * @param {{baseMs:number, maxMs:number}} opts
 * @param {() => number} [random]  injectable for tests
 */
function backoffDelay(attempt, { baseMs, maxMs }, random = Math.random) {
  const exp = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(exp / 2 + random() * (exp / 2));
}

module.exports = { backoffDelay };
