'use strict';
const http = require('node:http');
const { sendError } = require('./errors');

// Hop-by-hop headers describe a single TCP connection and must not be forwarded
// (RFC 9110 §7.6.1). Node sets its own framing headers on each leg.
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

function stripHopByHop(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!HOP_BY_HOP.has(k.toLowerCase())) out[k] = v;
  }
  return out;
}

// Reuse TCP connections to downstream services.
const agent = new http.Agent({ keepAlive: true, maxSockets: 256 });

/**
 * Stream one request to a downstream service and stream the response back.
 * Bodies are piped, never buffered, so 50 MB uploads and PDF downloads with
 * Range requests pass through with constant memory.
 *
 * Identity is passed downstream in trusted headers (X-User-Id, X-User-Email)
 * that the gateway always overwrites, so a client cannot spoof them. The raw
 * Authorization header is not forwarded: services trust the gateway, not the
 * client. Services are only reachable on the internal Docker network.
 *
 * Resolves with the upstream status code once the response has started, or
 * rejects with err.code = 'UPSTREAM_UNAVAILABLE' | 'UPSTREAM_TIMEOUT' if no
 * response arrived. (The Phase 3 circuit breaker counts these outcomes.)
 */
function forward(req, res, { serviceName, baseUrl, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const target = new URL(req.originalUrl, baseUrl);

    const headers = stripHopByHop(req.headers);
    delete headers.authorization;
    delete headers['x-user-id'];
    delete headers['x-user-email'];
    headers['x-request-id'] = req.requestId;
    headers['x-forwarded-for'] = req.ip;
    if (req.user) {
      headers['x-user-id'] = req.user.id;
      if (req.user.email) headers['x-user-email'] = req.user.email;
    }

    const upstream = http.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port,
        path: target.pathname + target.search,
        method: req.method,
        headers,
        agent,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode, stripHopByHop(upRes.headers));
        upRes.pipe(res);
        resolve(upRes.statusCode);
      },
    );

    // Idle-socket timeout: fires if the service goes silent for timeoutMs.
    upstream.setTimeout(timeoutMs, () => {
      const err = new Error(`${serviceName} timed out after ${timeoutMs}ms`);
      err.code = 'UPSTREAM_TIMEOUT';
      upstream.destroy(err);
    });

    upstream.on('error', (err) => {
      // Response already fully delivered (e.g. a service answered an error
      // before reading the whole upload): nothing more to do.
      if (res.writableFinished) return;
      if (res.headersSent) {
        // Failure mid-stream: the status line has already gone out, so the
        // only honest signal left is to cut the connection.
        res.destroy(err);
        return;
      }
      const wrapped = new Error(err.message);
      wrapped.code = err.code === 'UPSTREAM_TIMEOUT' ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNAVAILABLE';
      reject(wrapped);
    });

    // If the client disconnects, stop the downstream work too.
    res.on('close', () => {
      if (!res.writableFinished) upstream.destroy();
    });

    req.pipe(upstream);
  });
}

/**
 * Express handler that proxies to one service and turns failures into JSON
 * errors. Each request goes to the next instance chosen by the pool.
 * @param {string} serviceName
 * @param {import('./lb/servicePool').ServicePool} pool
 */
function proxyTo(serviceName, pool, { timeoutMs }) {
  return async (req, res) => {
    const instance = pool.pick();
    req.upstream = `${serviceName}@${instance.id}`;
    try {
      await forward(req, res, { serviceName, baseUrl: instance.baseUrl, timeoutMs });
    } catch (err) {
      req.log.error({ event: 'proxy.error', upstream: req.upstream, code: err.code, err: err.message }, 'upstream request failed');
      if (err.code === 'UPSTREAM_TIMEOUT') {
        return sendError(res, 504, 'UPSTREAM_TIMEOUT', `${serviceName} did not respond in time`);
      }
      return sendError(res, 502, 'UPSTREAM_UNAVAILABLE', `${serviceName} is unavailable`);
    }
  };
}

module.exports = { proxyTo, forward, stripHopByHop };
