'use strict';
const { createLogger } = require('./logger');
const { createApp } = require('./app');

const port = Number(process.env.PORT || 4002);
const logger = createLogger(process.env.LOG_LEVEL || 'info');
const server = createApp({ logger }).listen(port, () => {
  logger.info({ event: 'startup', port, mode: 'mock' }, 'pdf-service (mock) listening');
});
server.requestTimeout = 10 * 60 * 1000;

const shutdown = (signal) => {
  logger.info({ event: 'shutdown', signal }, 'shutting down');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
