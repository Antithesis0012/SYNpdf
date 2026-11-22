'use strict';

/** GET a service's /health with a hard timeout. Never throws. */
async function checkService(baseUrl, timeoutMs, requestId) {
  const start = Date.now();
  try {
    const r = await fetch(new URL('/health', baseUrl), {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'x-request-id': requestId },
    });
    const body = await r.json().catch(() => ({}));
    return { status: r.ok ? 'up' : 'down', latencyMs: Date.now() - start, httpStatus: r.status, details: body };
  } catch (err) {
    return {
      status: 'down',
      latencyMs: Date.now() - start,
      error: err.name === 'TimeoutError' ? `timeout after ${timeoutMs}ms` : err.message,
    };
  }
}

/** PING Redis, bounded by the same timeout. */
async function checkRedis(redis, timeoutMs) {
  const start = Date.now();
  let timer;
  try {
    await Promise.race([
      redis.ping(),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs); }),
    ]);
    return { status: 'up', latencyMs: Date.now() - start };
  } catch (err) {
    return { status: 'down', latencyMs: Date.now() - start, error: err.message };
  } finally {
    clearTimeout(timer);
  }
}

/** Combine per-instance results: all up = up, some up = degraded, none = down. */
function summarise(instances) {
  const up = instances.filter((i) => i.status === 'up').length;
  const status = up === instances.length ? 'up' : up > 0 ? 'degraded' : 'down';
  return { status, instancesUp: up, instancesTotal: instances.length, instances };
}

/**
 * GET /health: checks every dependency in parallel and returns one report.
 * Every replica of every service is checked individually, so a single dead
 * replica shows up as "degraded" rather than being hidden by the others.
 * HTTP 200 only if everything is fully up, 503 otherwise (body lists each part).
 * MongoDB is reported via the services that use it (their /health has `mongo`).
 *
 * @param {{pools: Record<string, import('./lb/servicePool').ServicePool>, breakers: Record<string, import('./resilience/circuitBreaker').CircuitBreaker>, redis, timeoutMs:number}} deps
 */
function healthHandler({ pools, breakers = {}, redis, timeoutMs }) {
  return async (req, res) => {
    const names = Object.keys(pools);
    const [redisStatus, ...perService] = await Promise.all([
      checkRedis(redis, timeoutMs),
      ...names.map((n) => Promise.all(pools[n].list().map(async (inst) => ({
        id: inst.id, ...(await checkService(inst.baseUrl, timeoutMs, req.requestId)),
      })))),
    ]);

    const checks = { gateway: { status: 'up', uptimeSec: Math.round(process.uptime()) } };
    names.forEach((n, i) => { checks[n] = { ...summarise(perService[i]), lbStrategy: pools[n].strategy }; });
    checks.redis = redisStatus;

    // Dependencies only the services can see (the gateway has no connection
    // to them) are taken from the services' own /health reports.
    const reports = perService.flat().map((s) => s.details).filter(Boolean);
    const reported = (field) => {
      const values = reports.map((d) => d[field]).filter(Boolean);
      if (!values.length) return { status: 'unknown', error: 'no service reported it' };
      return { status: values.includes('up') ? 'up' : 'down' };
    };
    checks.mongo = reported('mongo');
    checks['redis-queue'] = reported('redisQueue');

    // Workers have no HTTP port; pdf-service reports their liveness from the
    // consumer group (XINFO CONSUMERS) together with the queue backlog.
    const queue = reports.map((d) => d.queue).find((q) => q && typeof q.consumersActive === 'number');
    checks.worker = queue
      ? { status: queue.consumersActive > 0 ? 'up' : 'down', active: queue.consumersActive, backlog: queue.length, pending: queue.pending }
      : { status: 'unknown', error: 'queue status not reported' };

    const allUp = Object.values(checks).every((c) => c.status === 'up');
    res.status(allUp ? 200 : 503).json({
      status: allUp ? 'ok' : 'degraded',
      timestamp: new Date().toISOString(),
      requestId: req.requestId,
      checks,
      circuitBreakers: Object.fromEntries(Object.entries(breakers).map(([n, b]) => [n, b.snapshot()])),
      // The load balancer's own view (active health checks + passive failures).
      loadBalancer: Object.fromEntries(names.map((n) => [n, pools[n].list().map(({ id, healthy, active, requests }) => ({ id, healthy, active, requests }))])),
    });
  };
}

module.exports = { healthHandler, checkService, checkRedis };
