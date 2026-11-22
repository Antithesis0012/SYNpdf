'use strict';

/**
 * Two cache layers in front of MongoDB:
 *
 *   L1  the hand-written LRU in this process: fastest, but private to one replica
 *   L2  Redis: shared by all pdf-service replicas, survives restarts, has a TTL
 *
 * Lookup order L1 → L2 → loader (MongoDB/GridFS); each miss fills the layers above it.
 * JSON values (lists, metadata) use both layers. Binary values (PDF bytes,
 * thumbnails) use only L1, so Redis stays small.
 *
 * Invalidation must reach EVERY replica's L1, not just the one that handled
 * the write, so invalidate() deletes locally, deletes from Redis and
 * PUBLISHes the keys. Every replica (and the worker, which only publishes)
 * shares the channel; subscribers delete those keys from their own L1.
 *
 * Remaining staleness window: a replica that read MongoDB just before an
 * update can write the old value into the cache just after the invalidation.
 * L1/L2 TTLs (30 s / 60 s) cap how long that can last. Metadata is
 * read-mostly, so this is the usual trade-off.
 *
 * Redis is optional at runtime: if it is slow or down, the cache degrades to
 * L1 + MongoDB and logs a warning, so requests never fail because of the cache.
 */
class TieredCache {
  /**
   * @param {object} deps
   * @param {import('./lruCache').LRUCache} deps.lru
   * @param {import('ioredis').Redis|null} deps.redis   commands (GET/SET/DEL/PUBLISH)
   * @param {import('ioredis').Redis|null} deps.sub     dedicated subscriber connection
   * @param {import('pino').Logger} deps.logger
   * @param {{l1TtlMs:number, l2TtlSec:number}} deps.ttl
   * @param {string} [deps.channel]
   * @param {string} [deps.instanceId]
   */
  constructor({ lru, redis, sub, logger, ttl, channel = 'cache:invalidate', instanceId = 'local' }) {
    this.lru = lru;
    this.redis = redis;
    this.sub = sub;
    this.logger = logger;
    this.ttl = ttl;
    this.channel = channel;
    this.instanceId = instanceId;
    this.prefix = 'cache:';
    // Single-flight: concurrent misses for the same key share one load.
    this.inflight = new Map();
    this.counters = { l2Hits: 0, l2Misses: 0, l2Errors: 0, invalidationsReceived: 0 };
  }

  async start() {
    if (!this.sub) return;
    this.sub.on('message', (channel, message) => {
      if (channel !== this.channel) return;
      try {
        const { keys } = JSON.parse(message);
        for (const k of keys) this.lru.delete(k);
        this.counters.invalidationsReceived++;
      } catch (err) {
        this.logger.warn({ event: 'cache.bad_invalidation', err: err.message }, 'ignoring malformed invalidation');
      }
    });
    await this.sub.subscribe(this.channel);
  }

  /** Run `fn` once per key at a time; parallel callers await the same promise. */
  singleFlight(key, fn) {
    let p = this.inflight.get(key);
    if (!p) {
      p = Promise.resolve().then(fn).finally(() => this.inflight.delete(key));
      this.inflight.set(key, p);
    }
    return p;
  }

  /**
   * JSON value through L1 → L2 → loader.
   * @returns {Promise<{value:any, source:'l1'|'l2'|'db'}>} value null = not found (not cached)
   */
  async getJson(key, loader) {
    const l1 = this.lru.get(key);
    if (l1 !== undefined) return { value: l1, source: 'l1' };

    return this.singleFlight(key, async () => {
      if (this.redis) {
        try {
          const raw = await this.redis.get(this.prefix + key);
          if (raw !== null) {
            const value = JSON.parse(raw);
            this.counters.l2Hits++;
            this.lru.set(key, value, { size: Buffer.byteLength(raw), ttlMs: this.ttl.l1TtlMs });
            return { value, source: 'l2' };
          }
          this.counters.l2Misses++;
        } catch (err) {
          this.counters.l2Errors++;
          this.logger.warn({ event: 'cache.l2_error', op: 'get', err: err.message }, 'L2 cache unavailable');
        }
      }

      const value = await loader();
      if (value === null || value === undefined) return { value: null, source: 'db' };

      const raw = JSON.stringify(value);
      this.lru.set(key, value, { size: Buffer.byteLength(raw), ttlMs: this.ttl.l1TtlMs });
      if (this.redis) {
        this.redis.set(this.prefix + key, raw, 'EX', this.ttl.l2TtlSec).catch((err) => {
          this.counters.l2Errors++;
          this.logger.warn({ event: 'cache.l2_error', op: 'set', err: err.message }, 'L2 cache unavailable');
        });
      }
      return { value, source: 'db' };
    });
  }

  /**
   * Binary value through L1 → loader (no L2). Values above the LRU's
   * per-item limit are returned but not cached.
   * @returns {Promise<{value:Buffer|null, source:'l1'|'db'}>}
   */
  async getBuffer(key, loader) {
    const l1 = this.lru.get(key);
    if (l1 !== undefined) return { value: l1, source: 'l1' };
    return this.singleFlight(key, async () => {
      const value = await loader();
      if (value) this.lru.set(key, value, { size: value.length }); // immutable: no TTL
      return { value: value || null, source: 'db' };
    });
  }

  /** Remove keys from this replica, from Redis, and (via pub/sub) from every other replica. */
  async invalidate(keys) {
    for (const k of keys) this.lru.delete(k);
    if (!this.redis) return;
    try {
      await this.redis
        .multi()
        .del(...keys.map((k) => this.prefix + k))
        .publish(this.channel, JSON.stringify({ keys, from: this.instanceId }))
        .exec();
    } catch (err) {
      this.counters.l2Errors++;
      this.logger.warn({ event: 'cache.invalidate_error', err: err.message, keys }, 'could not broadcast invalidation (TTL will expire it)');
    }
  }

  stats() {
    const l2Lookups = this.counters.l2Hits + this.counters.l2Misses;
    return {
      l1: this.lru.stats(),
      l2: { ...this.counters, hitRate: l2Lookups ? Math.round((this.counters.l2Hits / l2Lookups) * 10000) / 10000 : 0 },
    };
  }
}

module.exports = { TieredCache };
