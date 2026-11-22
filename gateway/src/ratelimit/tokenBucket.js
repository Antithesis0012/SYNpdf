'use strict';
const fs = require('node:fs');
const path = require('node:path');

/** The Lua source that does the real work in Redis (see tokenBucket.lua). */
const LUA_SCRIPT = fs.readFileSync(path.join(__dirname, 'tokenBucket.lua'), 'utf8');

/**
 * Pure JavaScript copy of the algorithm in tokenBucket.lua.
 *
 * Production always goes through Redis. This function exists so the algorithm
 * can be unit tested deterministically without a Redis server, and the
 * integration test checks that the Lua script and this function agree on
 * every step.
 *
 * @param {{tokens:number, ts:number}|null} state  stored bucket, null if new
 * @param {number} nowMs
 * @param {{capacity:number, refillPerSec:number, cost?:number}} opts
 * @returns {{state:{tokens:number, ts:number}, allowed:boolean, remaining:number, retryAfterMs:number}}
 */
function takeToken(state, nowMs, { capacity, refillPerSec, cost = 1 }) {
  let tokens = state ? state.tokens : capacity;
  const ts = state ? state.ts : nowMs;

  const elapsed = Math.max(0, nowMs - ts);
  tokens = Math.min(capacity, tokens + (elapsed * refillPerSec) / 1000);

  let allowed = false;
  let retryAfterMs = 0;
  if (tokens >= cost) {
    tokens -= cost;
    allowed = true;
  } else {
    retryAfterMs = Math.ceil(((cost - tokens) * 1000) / refillPerSec);
  }

  return {
    state: { tokens, ts: nowMs },
    allowed,
    remaining: Math.floor(tokens),
    retryAfterMs,
  };
}

/**
 * Redis-backed token bucket limiter. Each client key gets its own bucket.
 */
class TokenBucketLimiter {
  /**
   * @param {import('ioredis').Redis} redis
   * @param {{capacity:number, refillPerSec:number, keyPrefix?:string}} opts
   */
  constructor(redis, { capacity, refillPerSec, keyPrefix = 'rl:' }) {
    if (!(capacity > 0) || !(refillPerSec > 0)) {
      throw new Error('Token bucket capacity and refillPerSec must be positive');
    }
    this.redis = redis;
    this.capacity = capacity;
    this.refillPerSec = refillPerSec;
    this.keyPrefix = keyPrefix;
    // defineCommand makes ioredis use EVALSHA and fall back to EVAL if the
    // script is not cached in Redis yet (e.g. after a Redis restart).
    if (typeof redis.tokenBucket !== 'function') {
      redis.defineCommand('tokenBucket', { numberOfKeys: 1, lua: LUA_SCRIPT });
    }
  }

  /**
   * Try to take `cost` tokens from the bucket identified by `key`.
   * @param {string} key   e.g. "user:abc" or "ip:1.2.3.4"
   * @param {{cost?:number, nowMs?:number}} [opts]  nowMs is only for tests
   * @returns {Promise<{allowed:boolean, remaining:number, retryAfterMs:number, limit:number}>}
   */
  async take(key, { cost = 1, nowMs } = {}) {
    const [allowed, remaining, retryAfterMs] = await this.redis.tokenBucket(
      this.keyPrefix + key,
      this.capacity,
      this.refillPerSec,
      cost,
      nowMs === undefined ? '' : String(nowMs),
    );
    return {
      allowed: allowed === 1,
      remaining: Number(remaining),
      retryAfterMs: Number(retryAfterMs),
      limit: this.capacity,
    };
  }
}

module.exports = { TokenBucketLimiter, takeToken, LUA_SCRIPT };
