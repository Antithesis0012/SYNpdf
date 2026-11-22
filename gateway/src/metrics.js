'use strict';
const os = require('node:os');

/**
 * Minimal in-process metrics for the /metrics JSON endpoint.
 * (The same file is copied into every service so each stays self-contained.)
 *
 *  - counters: monotonically increasing numbers (requests, 429s, retries, ...)
 *  - latency:  a ring buffer of the last N request durations; percentiles are
 *              computed on read. That is a "recent" view (about the last few
 *              seconds under load), which is what you want on a live dashboard.
 *              k6 gives the exact full-run percentiles for the report.
 */
class LatencyTracker {
  constructor(size = 4096) {
    this.samples = new Float64Array(size);
    this.size = size;
    this.next = 0;
    this.count = 0; // total ever observed
  }

  add(ms) {
    this.samples[this.next] = ms;
    this.next = (this.next + 1) % this.size;
    this.count++;
  }

  summary() {
    const n = Math.min(this.count, this.size);
    if (n === 0) return { count: 0, window: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 };
    const sorted = Array.from(this.samples.subarray(0, n)).sort((a, b) => a - b);
    const pct = (p) => sorted[Math.min(n - 1, Math.ceil((p / 100) * n) - 1)];
    const r = (x) => Math.round(x * 100) / 100;
    return {
      count: this.count, window: n,
      p50: r(pct(50)), p95: r(pct(95)), p99: r(pct(99)), max: r(sorted[n - 1]),
      mean: r(sorted.reduce((a, b) => a + b, 0) / n),
    };
  }
}

class Metrics {
  constructor(service) {
    this.service = service;
    this.instance = os.hostname();
    this.startedAt = Date.now();
    this.counters = Object.create(null);
    this.latency = new LatencyTracker();
  }

  inc(name, n = 1) {
    this.counters[name] = (this.counters[name] || 0) + n;
  }

  get(name) {
    return this.counters[name] || 0;
  }

  /** Express middleware: count every request by status and record its latency. */
  middleware({ skip = ['/health', '/metrics', '/health/live', '/metrics/all'] } = {}) {
    return (req, res, next) => {
      if (skip.includes(req.path)) return next();
      const start = process.hrtime.bigint();
      res.on('finish', () => {
        this.inc('requests_total');
        this.inc(`status_${res.statusCode}`);
        this.latency.add(Number(process.hrtime.bigint() - start) / 1e6);
      });
      next();
    };
  }

  snapshot(extra = {}) {
    const byStatus = {};
    for (const [k, v] of Object.entries(this.counters)) if (k.startsWith('status_')) byStatus[k.slice(7)] = v;
    const counters = Object.fromEntries(Object.entries(this.counters).filter(([k]) => !k.startsWith('status_')));
    return {
      service: this.service,
      instance: this.instance,
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
      requests: { total: this.get('requests_total'), byStatus },
      latencyMs: this.latency.summary(),
      counters,
      ...extra,
    };
  }
}

module.exports = { Metrics, LatencyTracker };
