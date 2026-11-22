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

// Responses worth retrying on another replica (idempotent requests only).
const RETRYABLE_STATUS = new Set([502, 503, 504]);
const IDEMPOTENT = new Set(['GET', 'HEAD']);

// Reuse TCP connections to downstream services.
const agent = new http.Agent({ keepAlive: true, maxSockets: 256 });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Exponential backoff with equal jitter: base·2^(n-1) · [0.5, 1]. */
function retryDelay(attempt, baseMs) {
  const exp = baseMs * 2 ** (attempt - 1);
  return Math.round(exp / 2 + Math.random() * (exp / 2));
}

function upstreamError(code, message, status) {
  const err = new Error(message);
  err.code = code;
  if (status) err.status = status;
  return err;
}

/**
 * Stream one request to one replica and stream the response back.
 * Bodies are piped, never buffered, so 50 MB uploads and Range downloads use
 * constant memory.
 *
 * Identity goes downstream in trusted headers (X-User-Id, X-User-Email) that
 * the gateway always overwrites, so a client cannot spoof them. The raw
 * Authorization header is not forwarded.
 *
 * Resolves with the status code once the response has been fully delivered
 * (499 if the client hung up). Rejects, before anything has been sent to
 * the client, with err.code:
 *   UPSTREAM_UNAVAILABLE   could not connect / connection dropped
 *   UPSTREAM_TIMEOUT       replica went silent for timeoutMs
 *   UPSTREAM_RETRYABLE     replica answered 502/503/504 and `canRetry` is set
 *                          (the response is discarded so another replica can try)
 *
 * @param {{serviceName:string, baseUrl:string, timeoutMs:number, attempt:number, canRetry:boolean}} opts
 */
function forward(req, res, { serviceName, baseUrl, timeoutMs, attempt, canRetry }) {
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

    let settled = false;
    let clientGone = false;
    const done = (fn, v) => { if (!settled) { settled = true; fn(v); } };

    const upstream = http.request(
      { hostname: target.hostname, port: target.port, path: target.pathname + target.search, method: req.method, headers, agent },
      (upRes) => {
        if (canRetry && RETRYABLE_STATUS.has(upRes.statusCode)) {
          upRes.resume(); // discard; another replica gets a chance
          done(reject, upstreamError('UPSTREAM_RETRYABLE', `${serviceName} answered ${upRes.statusCode}`, upRes.statusCode));
          return;
        }
        res.writeHead(upRes.statusCode, stripHopByHop(upRes.headers));
        upRes.pipe(res);
        res.once('finish', () => done(resolve, upRes.statusCode));
      },
    );

    // Idle-socket timeout: fires if the replica goes silent for timeoutMs.
    upstream.setTimeout(timeoutMs, () => {
      upstream.destroy(upstreamError('UPSTREAM_TIMEOUT', `${serviceName} timed out after ${timeoutMs}ms`));
    });

    upstream.on('error', (err) => {
      if (clientGone) return done(resolve, 499); // we aborted it because the client left
      if (res.writableFinished) return; // response already fully delivered
      if (res.headersSent) {
        // Failure mid-stream: the status line is out, so the only honest
        // signal left is to cut the connection.
        res.destroy(err);
        return done(reject, upstreamError('UPSTREAM_UNAVAILABLE', err.message));
      }
      done(reject, upstreamError(err.code === 'UPSTREAM_TIMEOUT' ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNAVAILABLE', err.message));
    });

    // Client disconnected: stop the downstream work too. Not the replica's fault.
    res.once('close', () => {
      if (!res.writableFinished) {
        clientGone = true;
        upstream.destroy();
        done(resolve, 499);
      }
    });

    // Retries only happen for GET/HEAD, whose (empty) body was consumed by
    // the first attempt, so later attempts just end the request.
    if (attempt === 0) req.pipe(upstream);
    else upstream.end();
  });
}

/**
 * Express handler: circuit breaker → pick replica → forward, retrying
 * idempotent requests on another replica with backoff.
 *
 * The breaker sees ONE outcome per client request (after retries), so a
 * single dead replica that retries route around does not open the circuit.
 * Only the whole service failing does.
 *
 * @param {string} serviceName
 * @param {import('./lb/servicePool').ServicePool} pool
 * @param {object} opts
 * @param {number} opts.timeoutMs
 * @param {import('./resilience/circuitBreaker').CircuitBreaker} opts.breaker
 * @param {{maxRetries:number, baseMs:number}} opts.retry
 * @param {import('./metrics').Metrics} opts.metrics
 */
function proxyTo(serviceName, pool, { timeoutMs, breaker, retry, metrics }) {
  return async (req, res) => {
    const permit = breaker.tryAcquire();
    if (!permit.allowed) {
      metrics.inc('breaker_rejected');
      metrics.inc(`breaker_rejected_${serviceName}`);
      req.log.warn({ event: 'breaker.reject', upstream: serviceName, state: permit.state }, 'circuit open, failing fast');
      return sendError(res, 503, 'SERVICE_UNAVAILABLE', `${serviceName} is temporarily unavailable, please retry shortly`, {
        'Retry-After': String(Math.max(1, Math.ceil(permit.retryAfterMs / 1000))),
      });
    }

    const maxAttempts = IDEMPOTENT.has(req.method) ? retry.maxRetries + 1 : 1;
    const tried = new Set();
    let lastErr = null;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) {
        const delay = retryDelay(attempt, retry.baseMs);
        metrics.inc('upstream_retries');
        req.log.warn({ event: 'proxy.retry', upstream: serviceName, attempt, delayMs: delay, reason: lastErr.code }, 'retrying on another replica');
        await sleep(delay);
      }
      const inst = pool.pick({ userId: req.user?.id, exclude: tried });
      if (!inst) {
        lastErr = upstreamError('NO_HEALTHY_INSTANCE', `no healthy ${serviceName} replica`);
        break;
      }
      tried.add(inst.id);
      req.upstream = `${serviceName}@${inst.id}`;
      pool.begin(inst);
      try {
        const status = await forward(req, res, {
          serviceName, baseUrl: inst.baseUrl, timeoutMs, attempt, canRetry: attempt < maxAttempts - 1,
        });
        if (status >= 500) inst.failures++;
        breaker.record(status < 500);
        return;
      } catch (err) {
        lastErr = err;
        if (err.code === 'UPSTREAM_UNAVAILABLE') pool.reportFailure(inst);
        else inst.failures++;
        if (res.headersSent) { // failed mid-stream: nothing left to retry
          breaker.record(false);
          return;
        }
      } finally {
        pool.end(inst);
      }
    }

    breaker.record(false);
    req.log.error({ event: 'proxy.error', upstream: req.upstream || serviceName, code: lastErr.code, err: lastErr.message }, 'upstream request failed');
    if (lastErr.code === 'NO_HEALTHY_INSTANCE') {
      return sendError(res, 503, 'SERVICE_UNAVAILABLE', `${serviceName} is temporarily unavailable, please retry shortly`, { 'Retry-After': '2' });
    }
    if (lastErr.code === 'UPSTREAM_TIMEOUT') {
      return sendError(res, 504, 'UPSTREAM_TIMEOUT', `${serviceName} did not respond in time`);
    }
    return sendError(res, 502, 'UPSTREAM_UNAVAILABLE', `${serviceName} is unavailable`);
  };
}

module.exports = { proxyTo, forward, stripHopByHop, retryDelay };
