'use strict';
const os = require('node:os');

function int(name, def) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`Env ${name} must be a non-negative integer, got "${raw}"`);
  return n;
}

function loadConfig() {
  return {
    mongoUrl: process.env.MONGO_URL || 'mongodb://localhost:27017',
    mongoDb: process.env.MONGO_DB || 'synpdf',
    redisQueueUrl: process.env.REDIS_QUEUE_URL || 'redis://localhost:6380',
    redisCacheUrl: process.env.REDIS_CACHE_URL || 'redis://localhost:6379',
    queue: {
      stream: process.env.QUEUE_STREAM || 'pdf-jobs',
      group: process.env.QUEUE_GROUP || 'pdf-workers',
      maxLen: int('QUEUE_MAXLEN', 100000),
      // Unique per container, so each replica is its own consumer in the group.
      consumer: process.env.WORKER_NAME || `worker-${os.hostname()}`,
      blockMs: int('QUEUE_BLOCK_MS', 5000),
      // A message unacknowledged for this long belongs to a dead worker and is reclaimed.
      claimIdleMs: int('CLAIM_IDLE_MS', 120000),
      claimEveryMs: int('CLAIM_EVERY_MS', 15000),
    },
    retry: {
      // Retries after the first attempt (spec: max 3), then the PDF is marked failed.
      maxRetries: int('MAX_RETRIES', 3),
      baseMs: int('RETRY_BASE_MS', 1000),
      maxMs: int('RETRY_MAX_MS', 30000),
    },
    tools: {
      timeoutMs: int('TOOL_TIMEOUT_MS', 30000),
      thumbnailSize: int('THUMBNAIL_SIZE', 400),
      textPreviewChars: int('TEXT_PREVIEW_CHARS', 1000),
    },
    tmpDir: process.env.WORKER_TMP_DIR || os.tmpdir(),
    // Internal port for /health and /metrics.
    port: int('PORT', 4003),
    logLevel: process.env.LOG_LEVEL || 'info',
  };
}

module.exports = { loadConfig };
