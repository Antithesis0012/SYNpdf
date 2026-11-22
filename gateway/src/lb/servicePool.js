'use strict';
const dns = require('node:dns').promises;
const net = require('node:net');

/**
 * The set of running instances (replicas) of one downstream service.
 *
 * With `deploy.replicas: N` in docker compose, every replica of a service is
 * reachable under the same hostname, and Docker's embedded DNS returns one A
 * record per replica. The pool re-resolves that hostname every `refreshMs`, so
 * replicas that are scaled up, scaled down or restarted (new IP) are picked up
 * automatically, then hands out instances round-robin.
 *
 * Why not just let Node connect to the hostname? Node resolves the name once
 * per new socket and keep-alive sockets are reused, so traffic sticks to
 * whichever replica a socket happened to reach. Picking the instance
 * explicitly gives an even, observable distribution.
 *
 * Phase 1: round-robin only. Phase 3 adds per-instance health checks plus
 * least-connections and sticky-by-user strategies.
 */
class ServicePool {
  /**
   * @param {object} opts
   * @param {string} opts.name        service name, e.g. "auth-service"
   * @param {string} opts.url         base URL, e.g. "http://auth-service:4001"
   * @param {number} [opts.refreshMs] how often to re-resolve DNS
   * @param {(host:string)=>Promise<string[]>} [opts.resolve] injectable for tests
   * @param {import('pino').Logger} [opts.logger]
   */
  constructor({ name, url, refreshMs = 5000, resolve = defaultResolve, logger }) {
    this.name = name;
    this.url = new URL(url);
    this.refreshMs = refreshMs;
    this.resolve = resolve;
    this.logger = logger;
    this.cursor = 0;
    this.timer = null;
    // Until the first DNS answer arrives, fall back to the hostname itself.
    this.instances = [this.instanceFor(this.url.hostname)];
    // A literal IP can never resolve to anything else, so never refresh it.
    this.static = net.isIP(this.url.hostname) !== 0;
  }

  instanceFor(host) {
    const u = new URL(this.url);
    u.hostname = host;
    return { id: host, baseUrl: u.origin };
  }

  /** Re-resolve the hostname. On failure keep the last known list (stale beats empty). */
  async refresh() {
    if (this.static) return;
    try {
      const addrs = [...new Set(await this.resolve(this.url.hostname))].sort();
      if (addrs.length === 0) return;
      const before = this.instances.map((i) => i.id).join(',');
      this.instances = addrs.map((a) => this.instanceFor(a));
      const after = this.instances.map((i) => i.id).join(',');
      if (before !== after) {
        this.logger?.info({ event: 'lb.instances', service: this.name, instances: addrs }, 'service instances changed');
      }
    } catch (err) {
      this.logger?.warn({ event: 'lb.resolve_error', service: this.name, err: err.message }, 'could not resolve service');
    }
  }

  /** Begin periodic refreshing (first refresh happens immediately). */
  async start() {
    await this.refresh();
    if (!this.static && !this.timer) {
      this.timer = setInterval(() => this.refresh(), this.refreshMs);
      this.timer.unref();
    }
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  /** Next instance, round-robin. */
  pick() {
    const list = this.instances;
    const inst = list[this.cursor % list.length];
    this.cursor = (this.cursor + 1) % list.length;
    return inst;
  }

  /** Snapshot for /health and logs. */
  list() {
    return this.instances.map((i) => ({ ...i }));
  }
}

/** getaddrinfo honours /etc/hosts (localhost) and returns every A record Docker DNS gives. */
async function defaultResolve(host) {
  const results = await dns.lookup(host, { all: true, family: 4 });
  return results.map((r) => r.address);
}

module.exports = { ServicePool };
