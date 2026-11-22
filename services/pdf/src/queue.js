'use strict';

/**
 * Producer side of the job queue (Redis Streams). The worker is the consumer.
 *
 * Each upload appends one entry to the stream; the consumer group gives each
 * entry to exactly one worker replica. The entry only carries ids. The
 * worker reads everything else from MongoDB, so a stale message can never
 * overwrite newer data.
 */
function createQueue(redis, { stream, group, maxLen }) {
  return {
    /** Create the stream and consumer group if missing. Group starts at "0" so no entry is ever skipped. */
    async ensureGroup() {
      try {
        await redis.xgroup('CREATE', stream, group, '0', 'MKSTREAM');
      } catch (err) {
        if (!String(err.message).includes('BUSYGROUP')) throw err;
      }
    },

    /** @returns the stream entry id */
    async enqueue({ pdfId, ownerId, requestId }) {
      return redis.xadd(
        stream, 'MAXLEN', '~', String(maxLen), '*',
        'type', 'process-pdf', 'pdfId', pdfId, 'ownerId', ownerId,
        'requestId', requestId, 'enqueuedAt', String(Date.now()),
      );
    },

    /** Backlog and worker liveness, for /health. */
    async info() {
      const length = await redis.xlen(stream);
      let pending = 0; let consumers = [];
      try {
        const summary = await redis.xpending(stream, group);
        pending = Number(summary[0]) || 0;
        const raw = await redis.xinfo('CONSUMERS', stream, group);
        consumers = raw.map((fields) => {
          const o = {};
          for (let i = 0; i < fields.length; i += 2) o[fields[i]] = fields[i + 1];
          return { name: o.name, pending: Number(o.pending), idleMs: Number(o.idle) };
        });
      } catch (err) {
        if (!String(err.message).includes('NOGROUP')) throw err;
      }
      // Workers block on XREADGROUP for 5 s at a time, so a live one is never idle for long.
      const active = consumers.filter((c) => c.idleMs < 15000).length;
      return { stream, length, pending, consumersActive: active, consumers };
    },
  };
}

module.exports = { createQueue };
