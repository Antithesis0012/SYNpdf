'use strict';
const fs = require('node:fs');
const { MongoClient } = require('mongodb');
const Redis = require('ioredis');
const { loadConfig } = require('./config');
const { createLogger } = require('./logger');
const { createStore } = require('./store');
const { createPdfTools } = require('./pdfTools');
const { processJob } = require('./processor');
const { StreamConsumer } = require('./consumer');
const keys = require('./cacheKeys');

const config = loadConfig();
const logger = createLogger(config.logLevel).child({ consumer: config.queue.consumer });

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
  const store = createStore(mongo.db(config.mongoDb));
  logger.info({ event: 'mongo.ready' }, 'connected to mongo');

  const retryStrategy = (n) => Math.min(n * 200, 2000);
  const redisQueue = new Redis(config.redisQueueUrl, { retryStrategy });
  const redisBlocking = new Redis(config.redisQueueUrl, { retryStrategy });
  const redisCache = new Redis(config.redisCacheUrl, { retryStrategy, enableOfflineQueue: false, maxRetriesPerRequest: 1, commandTimeout: 500 });
  for (const [name, r] of [['queue', redisQueue], ['blocking', redisBlocking], ['cache', redisCache]]) {
    r.on('error', (err) => logger.warn({ event: 'redis.error', redis: name, err: err.message }, 'redis error'));
  }

  /** Drop the cached "processing" list/metadata on every pdf-service replica (same channel pdf-service uses). */
  const invalidate = async (ownerId, pdfId) => {
    const ks = [keys.listKey(ownerId), keys.metaKey(ownerId, pdfId), keys.thumbKey(ownerId, pdfId)];
    try {
      await redisCache.multi()
        .del(...ks.map((k) => `cache:${k}`))
        .publish('cache:invalidate', JSON.stringify({ keys: ks, from: config.queue.consumer }))
        .exec();
    } catch (err) {
      logger.warn({ event: 'cache.invalidate_error', err: err.message }, 'could not invalidate cache (TTL will expire it)');
    }
  };

  const tools = createPdfTools(config.tools);
  const deps = { store, tools, invalidate, logger, retry: config.retry, tmpDir: config.tmpDir };

  /** Re-send jobs that pdf-service stored but could not put on the stream. */
  const sweep = async () => {
    for (const job of await store.findUnqueued(30000)) {
      const streamId = await redisQueue.xadd(
        config.queue.stream, 'MAXLEN', '~', String(config.queue.maxLen), '*',
        'type', job.type, 'pdfId', job.pdfId.toString(), 'ownerId', job.ownerId,
        'requestId', job.requestId || '', 'enqueuedAt', String(Date.now()),
      );
      await store.markQueued(job._id, streamId);
      logger.info({ event: 'queue.push', source: 'sweeper', pdfId: job.pdfId.toString(), requestId: job.requestId, streamId }, 'swept unqueued job onto the stream');
    }
  };

  const consumer = new StreamConsumer({
    blocking: redisBlocking, redis: redisQueue, queue: config.queue,
    handle: (msg) => processJob(msg, deps), sweep, logger,
  });

  // Docker healthcheck reads this file's mtime. It is only touched while the
  // main loop is making progress, so a hung worker turns unhealthy.
  const maxStallMs = config.queue.blockMs + 3 * config.tools.timeoutMs + 30000;
  const heartbeat = setInterval(() => {
    if (Date.now() - consumer.lastLoopAt < maxStallMs) {
      fs.writeFile(config.heartbeatFile, String(Date.now()), () => {});
    }
  }, 5000);
  heartbeat.unref();
  fs.writeFileSync(config.heartbeatFile, String(Date.now()));

  const shutdown = async (signal) => {
    logger.info({ event: 'shutdown', signal, stats: consumer.stats }, 'shutting down after current job');
    clearInterval(heartbeat);
    await consumer.stop();
    redisQueue.disconnect(); redisCache.disconnect();
    await mongo.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  await consumer.run();
}

main().catch((err) => {
  logger.fatal({ event: 'startup_failed', err: err.message, stack: err.stack }, 'worker failed to start');
  process.exit(1);
});
