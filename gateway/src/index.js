'use strict';
const Redis = require('ioredis');
const { loadConfig } = require('./config');
const { createLogger } = require('./logger');
const { createApp } = require('./app');
const { TokenBucketLimiter } = require('./ratelimit/tokenBucket');
const { ServicePool } = require('./lb/servicePool');

const config = loadConfig();
const logger = createLogger(config.logLevel);

const redis = new Redis(config.redisUrl, {
  // Fail fast instead of queueing commands while Redis is down, so a Redis
  // outage costs each request a few ms (fail-open) rather than hanging it.
  enableOfflineQueue: false,
  maxRetriesPerRequest: 1,
  commandTimeout: 500,
  retryStrategy: (times) => Math.min(times * 200, 2000),
});
redis.on('ready', () => logger.info({ event: 'redis.ready' }, 'connected to redis'));
redis.on('error', (err) => logger.warn({ event: 'redis.error', err: err.message }, 'redis error'));

const limiter = new TokenBucketLimiter(redis, config.rateLimit);
const pools = Object.fromEntries(
  Object.entries(config.services).map(([name, url]) => [
    name, new ServicePool({
      name, url, strategy: config.lbStrategies[name], refreshMs: config.lbRefreshMs,
      healthIntervalMs: config.lbHealthIntervalMs, logger,
    }),
  ]),
);
// Workers are not routed to; the pool only finds their replicas for /metrics/all.
const metricsPools = Object.fromEntries(
  Object.entries(config.metricsTargets).map(([name, url]) => [
    name, new ServicePool({ name, url, refreshMs: config.lbRefreshMs, healthIntervalMs: 0, logger }),
  ]),
);
for (const pool of [...Object.values(pools), ...Object.values(metricsPools)]) pool.start();

const app = createApp({ config, logger, redis, limiter, pools, metricsPools });

const server = app.listen(config.port, () => {
  logger.info({
    event: 'startup', port: config.port, services: config.services, lbStrategies: config.lbStrategies,
    rateLimit: config.rateLimit, breaker: config.breaker, retry: config.retry,
  }, 'gateway listening');
});
// Uploads of up to 50 MB on slow links must not be cut off by Node's default.
server.requestTimeout = 10 * 60 * 1000;

function shutdown(signal) {
  logger.info({ event: 'shutdown', signal }, 'shutting down');
  for (const pool of [...Object.values(pools), ...Object.values(metricsPools)]) pool.stop();
  server.close(() => {
    redis.quit().finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 10000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
