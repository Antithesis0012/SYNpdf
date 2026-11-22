'use strict';
const cors = require('cors');

/**
 * CORS for Flutter Web. Browsers only let JS read the response headers listed
 * in `exposedHeaders`, so the rate-limit, request-id and range headers the app
 * needs must be listed here.
 */
function corsMiddleware(origins) {
  return cors({
    origin: origins.includes('*') ? true : origins,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type', 'Range', 'X-Request-Id'],
    exposedHeaders: [
      'X-Request-Id',
      'Retry-After',
      'X-RateLimit-Limit',
      'X-RateLimit-Remaining',
      'Content-Range',
      'Accept-Ranges',
      'Content-Length',
      'Content-Disposition',
      'X-Served-By',
      'X-Cache',
    ],
    maxAge: 600,
  });
}

module.exports = { corsMiddleware };
