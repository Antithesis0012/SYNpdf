'use strict';
const { MongoClient } = require('mongodb');
const { loadConfig } = require('./config');
const { createLogger } = require('./logger');
const { createApp } = require('./app');
const { mongoUserRepo } = require('./users');
const { RequestLogWriter } = require('./requestLog');

const config = loadConfig();
const logger = createLogger(config.logLevel);

async function main() {
  const client = new MongoClient(config.mongoUrl, { serverSelectionTimeoutMS: 5000 });

  // Mongo may still be starting; retry with backoff instead of crashing.
  for (let attempt = 1; ; attempt++) {
    try {
      await client.connect();
      break;
    } catch (err) {
      const delay = Math.min(1000 * 2 ** (attempt - 1), 10000);
      logger.warn({ event: 'mongo.connect_retry', attempt, delay, err: err.message }, 'mongo not ready, retrying');
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  const db = client.db(config.mongoDb);
  const users = mongoUserRepo(db);
  const requestLog = new RequestLogWriter(db.collection('request_logs'), { service: 'auth-service', logger });
  requestLog.start();
  logger.info({ event: 'mongo.ready', db: config.mongoDb }, 'connected to mongo');

  const checkDb = async () => (await db.command({ ping: 1 })).ok === 1;
  const app = createApp({ config, logger, users, checkDb, requestLog });
  const server = app.listen(config.port, () => logger.info({ event: 'startup', port: config.port }, 'auth-service listening'));

  const shutdown = (signal) => {
    logger.info({ event: 'shutdown', signal }, 'shutting down');
    server.close(() => requestLog.stop().finally(() => client.close().finally(() => process.exit(0))));
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  logger.fatal({ event: 'startup_failed', err: err.message }, 'auth-service failed to start');
  process.exit(1);
});
