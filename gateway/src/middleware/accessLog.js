'use strict';

/**
 * Attach a per-request child logger (req.log) carrying the requestId, and log
 * `gateway.in` when a request arrives and `gateway.out` with latency when the
 * response finishes. Grepping a requestId shows the request's whole journey.
 */
function accessLog(logger) {
  return (req, res, next) => {
    const start = process.hrtime.bigint();
    req.log = logger.child({ requestId: req.requestId });
    req.log.info({ event: 'gateway.in', method: req.method, path: req.originalUrl, ip: req.ip }, 'request in');

    res.on('finish', () => {
      const latencyMs = Number(process.hrtime.bigint() - start) / 1e6;
      req.log.info(
        {
          event: 'gateway.out',
          method: req.method,
          path: req.originalUrl,
          status: res.statusCode,
          userId: req.user?.id,
          upstream: req.upstream,
          latencyMs: Math.round(latencyMs * 100) / 100,
        },
        'request out',
      );
    });
    next();
  };
}

module.exports = { accessLog };
