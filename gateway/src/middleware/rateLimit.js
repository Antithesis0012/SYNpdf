'use strict';
const { sendError } = require('../errors');

/**
 * Apply the token bucket to every request. Logged-in users get a bucket per
 * user ID (so one user cannot dodge the limit by switching networks); anonymous
 * requests (login/register) get a bucket per client IP.
 *
 * @param {{take: Function}} limiter   TokenBucketLimiter (or a test double)
 * @param {{failOpen: boolean, metrics?: import('../metrics').Metrics}} opts
 */
function rateLimit(limiter, { failOpen, metrics }) {
  return async (req, res, next) => {
    const key = req.user ? `user:${req.user.id}` : `ip:${req.ip}`;
    let result;
    try {
      result = await limiter.take(key);
    } catch (err) {
      metrics?.inc('ratelimit_errors');
      req.log.error({ event: 'ratelimit.error', err: err.message }, 'rate limiter unavailable');
      if (failOpen) return next();
      return sendError(res, 503, 'RATE_LIMITER_UNAVAILABLE', 'Service temporarily unavailable');
    }

    res.setHeader('X-RateLimit-Limit', String(result.limit));
    res.setHeader('X-RateLimit-Remaining', String(result.remaining));

    if (!result.allowed) {
      const retryAfterSec = Math.max(1, Math.ceil(result.retryAfterMs / 1000));
      metrics?.inc('ratelimit_rejected');
      req.log.warn({ event: 'ratelimit.reject', key, retryAfterSec }, 'rate limit exceeded');
      return sendError(res, 429, 'RATE_LIMITED', `Too many requests, retry in ${retryAfterSec}s`, {
        'Retry-After': String(retryAfterSec),
      });
    }
    next();
  };
}

module.exports = { rateLimit };
