'use strict';
const { randomUUID } = require('node:crypto');

// Only accept client-supplied IDs that are safe to log and forward.
const VALID_ID = /^[A-Za-z0-9._-]{8,128}$/;

/**
 * Give every request an X-Request-Id. A well-formed incoming ID is kept (so a
 * client can correlate its own logs); otherwise a UUID is generated. The ID is
 * returned to the client and forwarded to every downstream service.
 */
function requestId() {
  return (req, res, next) => {
    const incoming = req.get('x-request-id');
    req.requestId = incoming && VALID_ID.test(incoming) ? incoming : randomUUID();
    res.setHeader('X-Request-Id', req.requestId);
    next();
  };
}

module.exports = { requestId };
