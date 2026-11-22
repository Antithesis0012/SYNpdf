'use strict';

/**
 * Writes one document per request into `request_logs` (deleted by MongoDB
 * after 7 days via a TTL index). Entries are buffered and written with one
 * insertMany per second. One insert per request would double the database
 * load during a load test. If MongoDB is unavailable the buffer is capped
 * and the oldest entries are dropped: logs must never take the service down.
 */
class RequestLogWriter {
  constructor(collection, { service, logger, flushMs = 1000, maxBatch = 500, maxBuffer = 10000 }) {
    this.collection = collection;
    this.service = service;
    this.logger = logger;
    this.flushMs = flushMs;
    this.maxBatch = maxBatch;
    this.maxBuffer = maxBuffer;
    this.buffer = [];
    this.dropped = 0;
    this.timer = null;
  }

  add({ requestId, userId, method, path, status, latencyMs, cacheHit }) {
    if (this.buffer.length >= this.maxBuffer) {
      this.buffer.shift();
      this.dropped++;
    }
    this.buffer.push({
      service: this.service, requestId, userId: userId ?? null, method, path: path.slice(0, 2048),
      status, latencyMs, cacheHit: cacheHit ?? null, timestamp: new Date(),
    });
  }

  async flush() {
    while (this.buffer.length) {
      const batch = this.buffer.splice(0, this.maxBatch);
      try {
        await this.collection.insertMany(batch, { ordered: false });
        this.logger.debug({ event: 'db.write', collection: 'request_logs', count: batch.length }, 'request logs written');
      } catch (err) {
        this.logger.warn({ event: 'request_log.error', err: err.message, count: batch.length }, 'could not write request logs');
        return;
      }
    }
  }

  start() {
    this.timer = setInterval(() => this.flush(), this.flushMs);
    this.timer.unref();
  }

  async stop() {
    clearInterval(this.timer);
    await this.flush();
  }
}

module.exports = { RequestLogWriter };
