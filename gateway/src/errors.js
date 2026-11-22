'use strict';

/**
 * Send the project-wide error shape: { error: { code, message, requestId } }.
 * All services use the same format so the Flutter client can handle errors uniformly.
 */
function sendError(res, status, code, message, extraHeaders = {}) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
  res.status(status).json({
    error: { code, message, requestId: res.req?.requestId },
  });
}

module.exports = { sendError };
