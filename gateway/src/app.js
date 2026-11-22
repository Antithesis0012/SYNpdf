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
const { ServicePool } = require('./lb/servicePool');
const { sendError } = require('./errors');

/**
 * Build the gateway Express app. Dependencies are injected so tests can
 * substitute a fake limiter / Redis and point services at local test servers.
 * `pools` maps service name -> ServicePool; if omitted, a pool is created per
 * configured service URL (the caller is responsible for calling start()).
 *
 * Request pipeline:
 *   requestId → CORS → access log → [/health] → parse JWT → rate limit
 *   → route (requireAuth if needed) → proxy
 */
function createApp({ config, logger, redis, limiter, pools }) {
  pools = pools || Object.fromEntries(
    Object.entries(config.services).map(([name, url]) => [name, new ServicePool({ name, url, logger })]),
  );
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);

  app.use(requestId());
  app.use(corsMiddleware(config.corsOrigins));
  app.use(accessLog(logger));

  // Liveness: is the gateway process itself up? (Used by the Docker healthcheck,
  // so the gateway is not marked unhealthy just because a downstream is down.)
  app.get('/health/live', (_req, res) => res.json({ status: 'up' }));
  // Readiness/aggregate: status of every dependency. Not rate limited.
  app.get('/health', healthHandler({ pools, redis, timeoutMs: config.healthTimeoutMs }));

  app.use(parseJwt(config.jwtSecret));
  app.use(rateLimit(limiter, { failOpen: config.rateLimit.failOpen }));

  for (const route of ROUTES) {
    const pool = pools[route.service];
    if (!pool) throw new Error(`No URL configured for ${route.service}`);
    const handlers = [];
    if (route.auth) handlers.push(requireAuth());
    handlers.push(proxyTo(route.service, pool, { timeoutMs: config.proxyTimeoutMs }));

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
  return app;
}

module.exports = { createApp };
