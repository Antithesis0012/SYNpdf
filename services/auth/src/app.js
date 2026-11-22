'use strict';
const express = require('express');
const os = require('node:os');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { HttpError, sendError } = require('./errors');
const { validateRegister, validateLogin } = require('./validation');
const { publicUser } = require('./users');
const { Metrics } = require('./metrics');

/**
 * Build the auth-service app.
 * @param {{config, logger, users, checkDb: () => Promise<boolean>, requestLog?}} deps
 */
function createApp({ config, logger, users, checkDb, requestLog }) {
  const app = express();
  app.disable('x-powered-by');
  // Which replica answered: in Docker the hostname is the container id. Used to
  // show load balancing (the gateway spreads requests across replicas).
  const servedBy = `auth-service@${os.hostname()}`;

  // Request id comes from the gateway; every log line carries it.
  app.use((req, res, next) => {
    req.requestId = req.get('x-request-id') || 'none';
    res.setHeader('X-Served-By', servedBy);
    req.log = logger.child({ requestId: req.requestId });
    const start = process.hrtime.bigint();
    res.on('finish', () => {
      const latencyMs = Math.round(Number(process.hrtime.bigint() - start) / 1e4) / 100;
      req.log.info({
        event: 'http.request', method: req.method, path: req.originalUrl, status: res.statusCode, latencyMs,
      }, 'request handled');
      if (requestLog && req.path !== '/health') {
        requestLog.add({ requestId: req.requestId, method: req.method, path: req.originalUrl, status: res.statusCode, latencyMs });
      }
    });
    next();
  });

  const metrics = new Metrics('auth-service');
  app.use(metrics.middleware());
  app.get('/metrics', (_req, res) => res.json(metrics.snapshot()));

  app.use(express.json({ limit: '10kb' }));

  const signToken = (user) => jwt.sign(
    { sub: user._id.toString(), email: user.email, name: user.name },
    config.jwtSecret,
    { algorithm: 'HS256', expiresIn: config.jwtExpiresIn },
  );

  // A real hash, compared against when the email is unknown, so "no such user"
  // and "wrong password" take the same time (no account enumeration by timing).
  const dummyHash = bcrypt.hashSync('timing-equaliser', config.bcryptRounds);

  app.post('/auth/register', async (req, res) => {
    const { email, password, name } = validateRegister(req.body);
    const passwordHash = await bcrypt.hash(password, config.bcryptRounds);
    const user = await users.create({ email, passwordHash, name });
    metrics.inc('registrations');
    req.log.info({ event: 'db.write', collection: 'users', op: 'insert', userId: user._id.toString() }, 'user registered');
    res.status(201).json({ token: signToken(user), user: publicUser(user) });
  });

  app.post('/auth/login', async (req, res) => {
    const { email, password } = validateLogin(req.body);
    const user = await users.findByEmail(email);
    const ok = await bcrypt.compare(password, user ? user.passwordHash : dummyHash);
    if (!user || !ok) {
      metrics.inc('logins_failed');
      req.log.info({ event: 'auth.login_failed' }, 'login failed');
      throw new HttpError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
    }
    metrics.inc('logins_ok');
    req.log.info({ event: 'auth.login', userId: user._id.toString() }, 'login ok');
    res.json({ token: signToken(user), user: publicUser(user) });
  });

  app.get('/health', async (_req, res) => {
    const mongoUp = await checkDb().catch(() => false);
    res.status(mongoUp ? 200 : 503).json({ status: mongoUp ? 'up' : 'down', mongo: mongoUp ? 'up' : 'down' });
  });

  app.use((req, res) => sendError(res, 404, 'NOT_FOUND', `No route for ${req.method} ${req.path}`));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    if (err instanceof HttpError) return sendError(res, err.status, err.code, err.message);
    if (err.type === 'entity.parse.failed') return sendError(res, 400, 'INVALID_JSON', 'Request body is not valid JSON');
    if (err.type === 'entity.too.large') return sendError(res, 413, 'PAYLOAD_TOO_LARGE', 'Request body too large');
    req.log.error({ event: 'auth.error', err: err.message, stack: err.stack }, 'unhandled error');
    return sendError(res, 500, 'INTERNAL', 'Internal server error');
  });

  return app;
}

module.exports = { createApp };
