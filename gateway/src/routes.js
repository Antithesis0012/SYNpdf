'use strict';

/**
 * Routing table: the single place that says which public path goes to which
 * service and whether it needs a logged-in user. Paths are forwarded unchanged
 * (the services serve /auth/... and /pdfs/... themselves).
 *
 *  - `method` + `path`: exact match (one endpoint)
 *  - `prefix`: the prefix and everything under it, any method
 */
const ROUTES = [
  { method: 'POST', path: '/auth/register', service: 'auth-service', auth: false },
  { method: 'POST', path: '/auth/login', service: 'auth-service', auth: false },
  { prefix: '/pdfs', service: 'pdf-service', auth: true },
];

module.exports = { ROUTES };
