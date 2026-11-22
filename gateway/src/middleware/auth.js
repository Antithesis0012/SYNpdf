'use strict';
const jwt = require('jsonwebtoken');
const { sendError } = require('../errors');

/**
 * Parse the bearer token if one is present and valid, setting req.user.
 * This never rejects on its own: the rate limiter runs next and needs to know
 * whether to key by user or by IP, and requireAuth() decides afterwards
 * whether a route actually needs a user.
 */
function parseJwt(secret) {
  return (req, _res, next) => {
    const header = req.get('authorization') || '';
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match) return next();
    try {
      const payload = jwt.verify(match[1], secret, { algorithms: ['HS256'] });
      if (typeof payload.sub === 'string' && payload.sub) {
        req.user = { id: payload.sub, email: payload.email };
      }
    } catch (err) {
      // Remember why, so requireAuth can give a precise error code.
      req.authError = err.name === 'TokenExpiredError' ? 'TOKEN_EXPIRED' : 'INVALID_TOKEN';
    }
    next();
  };
}

/** Reject with 401 unless parseJwt() found a valid user. */
function requireAuth() {
  return (req, res, next) => {
    if (req.user) return next();
    const code = req.authError || 'UNAUTHORIZED';
    const message =
      code === 'TOKEN_EXPIRED' ? 'Session expired, please log in again'
        : code === 'INVALID_TOKEN' ? 'Invalid authentication token'
          : 'Authentication required';
    return sendError(res, 401, code, message, { 'WWW-Authenticate': 'Bearer' });
  };
}

module.exports = { parseJwt, requireAuth };
