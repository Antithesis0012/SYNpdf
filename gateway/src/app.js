'use strict';
const express = require('express');
const { requestId } = require('./middleware/requestId');
const { accessLog } = require('./middleware/accessLog');
const { corsMiddleware } = require('./middleware/cors');
const { parseJwt, requireAuth } = require('./middleware/auth');
const { rateLimit } = require('./middleware/rateLimit');
const { proxyTo } = require('./proxy');
const { healthHandler } = require('./health');
const { ROUTES } = require('./routes');
const { sendError } = require('./errors');
const { ServicePool } = require('./lb/servicePool');
const { CircuitBreaker } = require('./resilience/circuitBreaker');
const { Metrics } = require('./metrics');

const DEFAULT_BREAKER = { failureThreshold: 5, windowMs: 10000, cooldownMs: 10000, halfOpenMaxCalls: 1 };
const DEFAULT_RETRY = { maxRetries: 2, baseMs: 50 };

/** GET <baseUrl>/metrics with a timeout; never throws. */
async function scrape(baseUrl, timeoutMs) {
  try {
    const r = await fetch(`${baseUrl}/metrics`, { signal: AbortSignal.timeout(timeoutMs) });
    return await r.json();
  } catch (err) {
    return { error: err.name === 'TimeoutError' ? 'timeout' : err.message };
  }
}

/**
 * Build the gateway Express app. Dependencies are injected so tests can
 * substitute a fake limiter / Redis and point services at local test servers.
 *
 * Request pipeline:
 *   requestId → CORS → access log → metrics → [/health, /metrics]
 *   → parse JWT → rate limit → route (requireAuth if needed)
 *   → circuit breaker → load balancer → proxy (with retries)
 *
 * @param {object} deps
 * @param {object} deps.config
 * @param {Record<string, ServicePool>} [deps.pools]         routed services (default: built from config)
 * @param {Record<string, ServicePool>} [deps.metricsPools]  scraped only (workers)
 */
function createApp({ config, logger, redis, limiter, pools, metricsPools = {} }) {
  pools = pools || Object.fromEntries(
    Object.entries(config.services).map(([name, url]) => [name, new ServicePool({ name, url, logger })]),
  );
  const metrics = new Metrics('gateway');
  const breakers = Object.fromEntries(Object.keys(pools).map((name) => [name, new CircuitBreaker({
    name,
    ...DEFAULT_BREAKER,
    ...config.breaker,
    onStateChange: (from, to) => {
      metrics.inc(`breaker_${name}_${to.toLowerCase()}`);
      logger[to === 'CLOSED' ? 'info' : 'warn']({ event: 'breaker.state_change', upstream: name, from, to }, `circuit ${name}: ${from} → ${to}`);
    },
  })]));
  const retry = { ...DEFAULT_RETRY, ...config.retry };

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);

  app.use(requestId());
  app.use(corsMiddleware(config.corsOrigins));
  app.use(accessLog(logger));
  app.use(metrics.middleware());

  // Liveness: is the gateway process itself up? (Used by the Docker healthcheck,
  // so the gateway is not marked unhealthy just because a downstream is down.)
  app.get('/health/live', (_req, res) => res.json({ status: 'up' }));
  // Readiness/aggregate: status of every dependency. Not rate limited.
  app.get('/health', healthHandler({ pools, breakers, redis, timeoutMs: config.healthTimeoutMs }));

  const gatewayMetrics = () => metrics.snapshot({
    upstreams: Object.fromEntries(Object.entries(pools).map(([name, pool]) => [name, {
      lbStrategy: pool.strategy,
      breaker: breakers[name].snapshot(),
      instances: pool.list(),
    }])),
  });
  // This gateway's own numbers.
  app.get('/metrics', (_req, res) => res.json(gatewayMetrics()));
  // Everything: gateway + every replica of every service (incl. workers).
  app.get('/metrics/all', async (_req, res) => {
    const all = { ...pools, ...metricsPools };
    const entries = await Promise.all(Object.entries(all).map(async ([name, pool]) => [
      name, await Promise.all(pool.list().map((i) => scrape(i.baseUrl, config.healthTimeoutMs))),
    ]));
    res.json({ timestamp: new Date().toISOString(), gateway: gatewayMetrics(), ...Object.fromEntries(entries) });
  });

  app.use(parseJwt(config.jwtSecret));
  app.use(rateLimit(limiter, { failOpen: config.rateLimit.failOpen, metrics }));

  for (const route of ROUTES) {
    const pool = pools[route.service];
    if (!pool) throw new Error(`No URL configured for ${route.service}`);
    const handlers = [];
    if (route.auth) handlers.push(requireAuth());
    handlers.push(proxyTo(route.service, pool, {
      timeoutMs: config.proxyTimeoutMs, breaker: breakers[route.service], retry, metrics,
    }));
    if (route.prefix) app.use(route.prefix, ...handlers);
    else app[route.method.toLowerCase()](route.path, ...handlers);
  }

  app.use((req, res) => sendError(res, 404, 'NOT_FOUND', `No route for ${req.method} ${req.path}`));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    (req.log || logger).error({ event: 'gateway.error', err: err.message, stack: err.stack }, 'unhandled error');
    sendError(res, 500, 'INTERNAL', 'Internal server error');
  });

  app.locals.pools = pools;
  app.locals.breakers = breakers;
  app.locals.metrics = metrics;
  return app;
}

module.exports = { createApp };
