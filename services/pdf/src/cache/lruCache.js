'use strict';

/**
 * Least-Recently-Used cache bounded by TOTAL BYTES, written from scratch.
 *
 * Data structures:
 *   - a Map from key to node, for O(1) lookup
 *   - a doubly linked list of nodes ordered from most- to least-recently
 *     used, for O(1) "move to front" and "drop the oldest"
 *
 *       head (sentinel) <-> newest <-> ... <-> oldest <-> tail (sentinel)
 *
 * The sentinels mean insert and unlink never have to special-case an empty
 * list or the ends.
 *
 * get():  look up in the Map, unlink the node and relink it after head.  O(1)
 * set():  insert after head, then evict from the tail end until the total
 *         size fits in maxBytes.  O(1) amortised: each eviction removes an
 *         entry that an earlier set() added.
 *
 * Limits:
 *   maxBytes      total size of all values (plus a small per-entry overhead)
 *   maxItemBytes  anything larger is refused: one 90 MB PDF must not flush
 *                 the whole cache
 * Optional per-entry TTL: expired entries count as misses and are removed
 * lazily on access (no timers).
 */

// Rough per-entry bookkeeping cost (node object, Map slot), so a million tiny
// entries still count against the byte limit.
const ENTRY_OVERHEAD_BYTES = 64;

/** Best-effort size of a value in bytes. Buffers are exact; objects are measured as JSON. */
function sizeOf(value) {
  if (Buffer.isBuffer(value)) return value.length;
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8');
  if (value === undefined) return 0;
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

class LRUCache {
  /**
   * @param {object} opts
   * @param {number} opts.maxBytes
   * @param {number} [opts.maxItemBytes]  defaults to maxBytes
   * @param {number} [opts.defaultTtlMs]  0 = no expiry
   * @param {() => number} [opts.now]     injectable clock for tests
   * @param {(key:string, reason:'evict'|'expire'|'delete') => void} [opts.onRemove]
   */
  constructor({ maxBytes, maxItemBytes = maxBytes, defaultTtlMs = 0, now = Date.now, onRemove } = {}) {
    if (!(maxBytes > 0)) throw new Error('maxBytes must be > 0');
    this.maxBytes = maxBytes;
    this.maxItemBytes = Math.min(maxItemBytes, maxBytes);
    this.defaultTtlMs = defaultTtlMs;
    this.now = now;
    this.onRemove = onRemove;

    this.map = new Map();
    this.head = { prev: null, next: null }; // newest side
    this.tail = { prev: null, next: null }; // oldest side
    this.head.next = this.tail;
    this.tail.prev = this.head;
    this.bytes = 0;

    this.counters = { hits: 0, misses: 0, evictions: 0, expirations: 0, rejected: 0, sets: 0 };
  }

  // linked-list primitives

  /** Insert `node` right after head (= most recently used). */
  linkFront(node) {
    node.prev = this.head;
    node.next = this.head.next;
    this.head.next.prev = node;
    this.head.next = node;
  }

  unlink(node) {
    node.prev.next = node.next;
    node.next.prev = node.prev;
    node.prev = node.next = null;
  }

  /** Remove a node from both the list and the Map, and update the byte total. */
  removeNode(node, reason) {
    this.unlink(node);
    this.map.delete(node.key);
    this.bytes -= node.size;
    this.onRemove?.(node.key, reason);
  }

  // public API

  /** @returns the value, or undefined on miss / expiry. Marks the entry as most recently used. */
  get(key) {
    const node = this.map.get(key);
    if (!node) {
      this.counters.misses++;
      return undefined;
    }
    if (node.expiresAt && node.expiresAt <= this.now()) {
      this.removeNode(node, 'expire');
      this.counters.expirations++;
      this.counters.misses++;
      return undefined;
    }
    this.unlink(node);
    this.linkFront(node);
    this.counters.hits++;
    return node.value;
  }

  /** Like get() but does not change recency or counters. */
  peek(key) {
    const node = this.map.get(key);
    if (!node || (node.expiresAt && node.expiresAt <= this.now())) return undefined;
    return node.value;
  }

  has(key) {
    return this.peek(key) !== undefined;
  }

  /**
   * Store a value. Returns false (and stores nothing) if it is bigger than
   * maxItemBytes. Any existing entry for the key is replaced either way, so a
   * refused update never leaves a stale value behind.
   *
   * @param {string} key
   * @param {*} value
   * @param {{size?: number, ttlMs?: number}} [opts]  size in bytes (computed if omitted)
   */
  set(key, value, { size, ttlMs = this.defaultTtlMs } = {}) {
    const entrySize = (size ?? sizeOf(value)) + Buffer.byteLength(key) + ENTRY_OVERHEAD_BYTES;

    const existing = this.map.get(key);
    if (existing) this.removeNode(existing, 'delete');

    if (entrySize > this.maxItemBytes) {
      this.counters.rejected++;
      return false;
    }

    const node = { key, value, size: entrySize, expiresAt: ttlMs > 0 ? this.now() + ttlMs : 0, prev: null, next: null };
    this.linkFront(node);
    this.map.set(key, node);
    this.bytes += entrySize;
    this.counters.sets++;

    // Evict least recently used entries until we fit. The new node is at the
    // front and is no bigger than maxBytes, so it is never evicted here.
    while (this.bytes > this.maxBytes) {
      this.removeNode(this.tail.prev, 'evict');
      this.counters.evictions++;
    }
    return true;
  }

  /** @returns true if the key was present. */
  delete(key) {
    const node = this.map.get(key);
    if (!node) return false;
    this.removeNode(node, 'delete');
    return true;
  }

  clear() {
    this.map.clear();
    this.head.next = this.tail;
    this.tail.prev = this.head;
    this.bytes = 0;
  }

  get size() {
    return this.map.size;
  }

  /** Keys from most to least recently used (for tests and debugging; O(n)). */
  keys() {
    const out = [];
    for (let n = this.head.next; n !== this.tail; n = n.next) out.push(n.key);
    return out;
  }

  stats() {
    const lookups = this.counters.hits + this.counters.misses;
    return {
      ...this.counters,
      hitRate: lookups === 0 ? 0 : Math.round((this.counters.hits / lookups) * 10000) / 10000,
      items: this.map.size,
      bytes: this.bytes,
      maxBytes: this.maxBytes,
      maxItemBytes: this.maxItemBytes,
    };
  }
}

module.exports = { LRUCache, sizeOf, ENTRY_OVERHEAD_BYTES };
