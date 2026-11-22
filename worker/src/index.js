'use strict';
const http = require('node:http');
const { MongoClient } = require('mongodb');
const Redis = require('ioredis');
const { loadConfig } = require('./config');
const { createLogger } = require('./logger');
const { createStore } = require('./store');
const { createPdfTools } = require('./pdfTools');
const { processJob } = require('./processor');
const { StreamConsumer } = require('./consumer');
const keys = require('./cacheKeys');
const { Metrics } = require('./metrics');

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

  const metrics = new Metrics('worker');
  const consumer = new StreamConsumer({
    blocking: redisBlocking, redis: redisQueue, queue: config.queue, sweep, logger,
    handle: async (msg) => {
      const started = Date.now();
      const outcome = await processJob(msg, deps);
      metrics.inc(`jobs_${outcome.action}`);
      if (outcome.action === 'done') metrics.latency.add(Date.now() - started);
      // Time from upload (XADD) to finished: includes waiting in the queue.
      if (msg.enqueuedAt && outcome.action !== 'retry') metrics.inc('queue_wait_ms_total', started - Number(msg.enqueuedAt));
      return outcome;
    },
  });

  // Small internal HTTP server (not routed by the gateway):
  //   /health   200 while the consume loop is making progress (Docker healthcheck)
  //   /metrics  job counters and processing latency (scraped by gateway /metrics/all)
  const maxStallMs = config.queue.blockMs + 3 * config.tools.timeoutMs + 30000;
  const server = http.createServer((req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.url === '/health') {
      const stalledMs = Date.now() - consumer.lastLoopAt;
      const ok = stalledMs < maxStallMs;
      return send(ok ? 200 : 503, { status: ok ? 'up' : 'stalled', consumer: config.queue.consumer, busy: consumer.busy });
    }
    if (req.url === '/metrics') {
      // latencyMs here = processing time per successful job (download + poppler + save).
      return send(200, metrics.snapshot({ consumer: config.queue.consumer, busy: consumer.busy, queueStats: consumer.stats }));
    }
    return send(404, { error: { code: 'NOT_FOUND', message: 'Not found' } });
  });
  server.listen(config.port, () => logger.info({ event: 'startup', port: config.port }, 'worker health/metrics listening'));

  const shutdown = async (signal) => {
    logger.info({ event: 'shutdown', signal, stats: consumer.stats }, 'shutting down after current job');
    server.close();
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
