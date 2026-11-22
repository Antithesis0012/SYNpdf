'use strict';
const dns = require('node:dns').promises;
const net = require('node:net');

/**
 * Hand-written load balancer for one downstream service.
 *
 * DISCOVERY. With `deploy.replicas: N` in docker compose, every replica is
 * reachable under the service name and Docker's embedded DNS returns one A
 * record per replica. The pool re-resolves the name every `refreshMs`, so
 * scaling, restarts (new IPs) and removed containers are picked up.
 *
 * HEALTH. Each replica is checked with GET /health every
 * `healthIntervalMs`. After `unhealthyAfter` failed checks in a row it
 * leaves the rotation; one good check brings it back. A connection error
 * while proxying (reportFailure) removes it at once, so a crashed replica
 * stops receiving traffic within one request rather than one check interval.
 *
 * STRATEGIES (per service, env LB_STRATEGY_*):
 *   round-robin        next healthy replica in turn. Simple, even.
 *   least-connections  the healthy replica with the fewest requests in
 *                      progress. Adapts to slow replicas and long requests
 *                      (uploads, big downloads).
 *   sticky             the same user always goes to the same replica
 *                      (rendezvous hashing on the user id), so that
 *                      replica's in-memory LRU cache stays warm for them.
 *                      When a replica leaves, only its users move; everyone
 *                      else keeps their replica. Anonymous requests use
 *                      round-robin.
 *
 * Why not let Node connect to the hostname? Node resolves it once per new
 * socket and keep-alive sockets are reused, so traffic would stick to
 * whichever replica a socket happened to reach.
 */

const STRATEGIES = ['round-robin', 'least-connections', 'sticky'];

/**
 * 32-bit FNV-1a followed by the MurmurHash3 finalizer (fmix32).
 *
 * Plain FNV-1a mixes the LAST characters of its input poorly, and replica ids
 * like 172.18.0.11 / .12 / .13 differ only at the end. In a test that skewed
 * rendezvous hashing to 50/25/25 instead of 33/33/33. The finalizer spreads
 * every input bit over the whole output.
 */
function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

class ServicePool {
  /**
   * @param {object} opts
   * @param {string} opts.name                 e.g. "pdf-service"
   * @param {string} opts.url                  e.g. "http://pdf-service:4002"
   * @param {string} [opts.strategy]           round-robin | least-connections | sticky
   * @param {number} [opts.refreshMs]          DNS re-resolution interval
   * @param {number} [opts.healthIntervalMs]   active health check interval (0 = off)
   * @param {number} [opts.healthTimeoutMs]
   * @param {number} [opts.unhealthyAfter]     consecutive failed checks before removal
   * @param {(host:string)=>Promise<string[]>} [opts.resolve]   injectable for tests
   * @param {(url:string, timeoutMs:number)=>Promise<boolean>} [opts.probe]  injectable for tests
   * @param {import('pino').Logger} [opts.logger]
   */
  constructor({
    name, url, strategy = 'round-robin', refreshMs = 5000, healthIntervalMs = 2000, healthTimeoutMs = 1000,
    unhealthyAfter = 2, resolve = defaultResolve, probe = defaultProbe, logger,
  }) {
    if (!STRATEGIES.includes(strategy)) throw new Error(`Unknown LB strategy "${strategy}" for ${name}`);
    Object.assign(this, { name, strategy, refreshMs, healthIntervalMs, healthTimeoutMs, unhealthyAfter, resolve, probe, logger });
    this.url = new URL(url);
    this.cursor = 0;
    this.timers = [];
    /** id -> instance state. Map keeps insertion order. */
    this.instances = new Map();
    // Until the first DNS answer arrives, use the hostname itself.
    this.setInstances([this.url.hostname]);
    // A literal IP can never resolve to anything else.
    this.static = net.isIP(this.url.hostname) !== 0;
  }

  /** Base URL for a resolved address (overridable in tests). */
  instanceFor(host) {
    const u = new URL(this.url);
    u.hostname = host;
    return { id: host, baseUrl: u.origin };
  }

  /** Replace the instance list, keeping counters and health of replicas that remain. */
  setInstances(ids) {
    const next = new Map();
    for (const id of [...new Set(ids)].sort()) {
      next.set(id, this.instances.get(id) || {
        ...this.instanceFor(id), healthy: true, failedChecks: 0, active: 0, requests: 0, failures: 0,
      });
    }
    this.instances = next;
  }

  async refresh() {
    if (this.static) return;
    try {
      const addrs = await this.resolve(this.url.hostname);
      if (!addrs.length) return; // keep the last known list: stale beats empty
      const before = [...this.instances.keys()].join(',');
      this.setInstances(addrs);
      const after = [...this.instances.keys()].join(',');
      if (before !== after) this.logger?.info({ event: 'lb.instances', service: this.name, instances: [...this.instances.keys()] }, 'service instances changed');
    } catch (err) {
      this.logger?.warn({ event: 'lb.resolve_error', service: this.name, err: err.message }, 'could not resolve service');
    }
  }

  setHealthy(inst, healthy, reason) {
    if (inst.healthy === healthy) return;
    inst.healthy = healthy;
    this.logger?.[healthy ? 'info' : 'warn'](
      { event: healthy ? 'lb.instance_up' : 'lb.instance_down', service: this.name, instance: inst.id, reason },
      `${this.name} replica ${inst.id} ${healthy ? 'back in' : 'out of'} rotation`,
    );
  }

  /** One round of active health checks. */
  async checkHealth() {
    await Promise.all([...this.instances.values()].map(async (inst) => {
      const ok = await this.probe(`${inst.baseUrl}/health`, this.healthTimeoutMs);
      if (ok) {
        inst.failedChecks = 0;
        this.setHealthy(inst, true, 'health check passed');
      } else if (++inst.failedChecks >= this.unhealthyAfter) {
        this.setHealthy(inst, false, `${inst.failedChecks} failed health checks`);
      }
    }));
  }

  /** Passive health: the proxy could not reach this replica at all. */
  reportFailure(inst) {
    inst.failures++;
    this.setHealthy(inst, false, 'connection failed while proxying');
  }

  async start() {
    await this.refresh();
    const every = (ms, fn) => {
      const t = setInterval(() => fn().catch(() => {}), ms);
      t.unref();
      this.timers.push(t);
    };
    if (!this.static) every(this.refreshMs, () => this.refresh());
    if (this.healthIntervalMs > 0) every(this.healthIntervalMs, () => this.checkHealth());
  }

  stop() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  /**
   * Choose a replica for a request.
   * @param {{userId?: string, exclude?: Set<string>}} [ctx]  exclude: replicas already tried (retries)
   * @returns {object|null}  null if no healthy replica is available
   */
  pick({ userId, exclude } = {}) {
    let candidates = [...this.instances.values()].filter((i) => i.healthy && !exclude?.has(i.id));
    if (!candidates.length && exclude?.size) {
      // Every healthy replica was tried already: allow a repeat rather than fail.
      candidates = [...this.instances.values()].filter((i) => i.healthy);
    }
    if (!candidates.length) return null;

    if (this.strategy === 'sticky' && userId) {
      // Rendezvous (highest-random-weight) hashing: score every replica for
      // this user and take the best. Removing a replica only moves its users.
      let best = null; let bestScore = -1;
      for (const inst of candidates) {
        const score = fnv1a(`${userId}|${inst.id}`);
        if (score > bestScore) { best = inst; bestScore = score; }
      }
      return best;
    }

    if (this.strategy === 'least-connections') {
      // Start the scan at the cursor so ties rotate instead of always hitting the first replica.
      const n = candidates.length;
      const start = this.cursor++ % n;
      let best = candidates[start];
      for (let k = 1; k < n; k++) {
        const inst = candidates[(start + k) % n];
        if (inst.active < best.active) best = inst;
      }
      return best;
    }

    return candidates[this.cursor++ % candidates.length];
  }

  /** Bookkeeping around one proxied request (active count drives least-connections). */
  begin(inst) {
    inst.active++;
    inst.requests++;
  }

  end(inst) {
    inst.active = Math.max(0, inst.active - 1);
  }

  /** Snapshot for /health and /metrics. */
  list() {
    return [...this.instances.values()].map(({ id, baseUrl, healthy, active, requests, failures }) => ({
      id, baseUrl, healthy, active, requests, failures,
    }));
  }
}

/** getaddrinfo honours /etc/hosts (localhost) and returns every A record Docker DNS gives. */
async function defaultResolve(host) {
  const results = await dns.lookup(host, { all: true, family: 4 });
  return results.map((r) => r.address);
}

async function defaultProbe(url, timeoutMs) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    await r.arrayBuffer().catch(() => {});
    return r.ok;
  } catch {
    return false;
  }
}

module.exports = { ServicePool, STRATEGIES, fnv1a };
