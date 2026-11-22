'use strict';
const os = require('node:os');
const { MongoClient } = require('mongodb');
const Redis = require('ioredis');
const { loadConfig } = require('./config');
const { createLogger } = require('./logger');
const { createApp } = require('./app');
const { createStore } = require('./store');
const { createQueue } = require('./queue');
const { LRUCache } = require('./cache/lruCache');
const { TieredCache } = require('./cache/tieredCache');
const { RequestLogWriter } = require('./requestLog');

const config = loadConfig();
const logger = createLogger(config.logLevel);

/** Ping with a hard timeout; never throws. */
async function probe(fn, timeoutMs = 1000) {
  let timer;
  try {
    await Promise.race([fn(), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), timeoutMs); })]);
    return 'up';
  } catch {
    return 'down';
  } finally {
    clearTimeout(timer);
  }
}

async function connectMongo() {
  const client = new MongoClient(config.mongoUrl, { serverSelectionTimeoutMS: 5000 });
  for (let attempt = 1; ; attempt++) {
    try {
      await client.connect();
      return client;
    } catch (err) {
      const delay = Math.min(1000 * 2 ** (attempt - 1), 10000);
      logger.warn({ event: 'mongo.connect_retry', attempt, delay, err: err.message }, 'mongo not ready, retrying');
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

async function main() {
  const mongo = await connectMongo();
  const db = mongo.db(config.mongoDb);
  const store = createStore(db);
  logger.info({ event: 'mongo.ready', db: config.mongoDb }, 'connected to mongo');

  // Fail fast rather than queue commands while Redis is down: the cache and
  // the queue both have a fallback, so a quick error beats a slow request.
  const fastFail = { enableOfflineQueue: false, maxRetriesPerRequest: 1, retryStrategy: (n) => Math.min(n * 200, 2000) };
  const redisCache = new Redis(config.redisCacheUrl, { ...fastFail, commandTimeout: 300 });
  const redisSub = new Redis(config.redisCacheUrl, { retryStrategy: (n) => Math.min(n * 200, 2000) });
  const redisQueue = new Redis(config.redisQueueUrl, { ...fastFail, commandTimeout: 1000 });
  for (const [name, r] of [['cache', redisCache], ['sub', redisSub], ['queue', redisQueue]]) {
    r.on('error', (err) => logger.warn({ event: 'redis.error', redis: name, err: err.message }, 'redis error'));
    r.on('ready', () => logger.info({ event: 'redis.ready', redis: name }, 'redis connected'));
  }

  const queue = createQueue(redisQueue, config.queue);
  // The group must exist before the first upload. Retry until the queue Redis answers.
  (async function ensureGroup(attempt = 1) {
    try {
      await queue.ensureGroup();
      logger.info({ event: 'queue.ready', ...config.queue }, 'job stream ready');
    } catch (err) {
      logger.warn({ event: 'queue.not_ready', attempt, err: err.message }, 'queue not ready, retrying');
      setTimeout(() => ensureGroup(attempt + 1), Math.min(500 * attempt, 5000)).unref();
    }
  }());

  const lru = new LRUCache({
    maxBytes: config.cache.maxBytes,
    maxItemBytes: config.cache.maxItemBytes,
    onRemove: (key, reason) => { if (reason === 'evict') logger.debug({ event: 'cache.evict', key }, 'evicted'); },
  });
  const cache = new TieredCache({
    lru, redis: redisCache, sub: redisSub, logger, ttl: config.cache, instanceId: os.hostname(),
  });
  cache.start().catch((err) => logger.warn({ event: 'cache.subscribe_error', err: err.message }, 'invalidation channel not subscribed yet'));

  const requestLog = new RequestLogWriter(db.collection('request_logs'), { service: 'pdf-service', logger });
  requestLog.start();

  const checkDeps = async () => {
    const [mongoS, cacheS, queueS] = await Promise.all([
      probe(() => store.ping()), probe(() => redisCache.ping()), probe(() => redisQueue.ping()),
    ]);
    let queueInfo = null;
    if (queueS === 'up') queueInfo = await queue.info().catch((err) => ({ error: err.message }));
    return { mongo: mongoS, redisCache: cacheS, redisQueue: queueS, queue: queueInfo };
  };

  const app = createApp({ config, logger, store, cache, queue, requestLog, checkDeps });
  const server = app.listen(config.port, () => {
    logger.info({ event: 'startup', port: config.port, cache: config.cache, maxUploadBytes: config.maxUploadBytes }, 'pdf-service listening');
  });
  server.requestTimeout = 10 * 60 * 1000; // slow 50 MB uploads

  const shutdown = (signal) => {
    logger.info({ event: 'shutdown', signal }, 'shutting down');
    server.close(async () => {
      await requestLog.stop().catch(() => {});
      redisCache.disconnect(); redisSub.disconnect(); redisQueue.disconnect();
      await mongo.close().catch(() => {});
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  logger.fatal({ event: 'startup_failed', err: err.message, stack: err.stack }, 'pdf-service failed to start');
  process.exit(1);
});
