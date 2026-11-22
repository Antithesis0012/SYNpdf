'use strict';

/** An error that maps directly onto an HTTP response. */
class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Project-wide error shape: { error: { code, message, requestId } }. */
function sendError(res, status, code, message) {
  res.status(status).json({ error: { code, message, requestId: res.req?.requestId } });
}

module.exports = { HttpError, sendError };
