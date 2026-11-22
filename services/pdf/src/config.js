'use strict';

function int(name, def) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`Env ${name} must be a non-negative integer, got "${raw}"`);
  return n;
}

const MB = 1024 * 1024;

function loadConfig() {
  return {
    port: int('PORT', 4002),
    mongoUrl: process.env.MONGO_URL || 'mongodb://localhost:27017',
    mongoDb: process.env.MONGO_DB || 'synpdf',
    // Cache Redis (allkeys-lru): L2 cache + invalidation pub/sub.
    redisCacheUrl: process.env.REDIS_CACHE_URL || 'redis://localhost:6379',
    // Queue Redis (noeviction + AOF): the job stream. Separate so cache
    // pressure can never evict queued jobs.
    redisQueueUrl: process.env.REDIS_QUEUE_URL || 'redis://localhost:6380',

    queue: {
      stream: process.env.QUEUE_STREAM || 'pdf-jobs',
      group: process.env.QUEUE_GROUP || 'pdf-workers',
      // Safety cap only; workers XDEL entries once processed, so the stream
      // normally holds just the backlog.
      maxLen: int('QUEUE_MAXLEN', 100000),
    },

    cache: {
      maxBytes: int('CACHE_MAX_BYTES', 100 * MB),
      // Larger items (big PDFs) are streamed from GridFS instead of cached.
      maxItemBytes: int('CACHE_MAX_ITEM_BYTES', 20 * MB),
      // Lists and metadata change (progress, worker results). The TTL limits
      // how stale an entry can get if an invalidation message is missed.
      l1TtlMs: int('CACHE_L1_TTL_MS', 30000),
      l2TtlSec: int('CACHE_L2_TTL_SEC', 60),
    },

    maxUploadBytes: int('MAX_UPLOAD_BYTES', 50 * MB),
    listLimit: int('LIST_LIMIT', 500),
    logLevel: process.env.LOG_LEVEL || 'info',
  };
}

module.exports = { loadConfig, MB };
