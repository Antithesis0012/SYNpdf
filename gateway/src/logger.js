'use strict';
const pino = require('pino');

/** Structured JSON logger. Every line carries `service` so logs from all containers can be merged. */
function createLogger(level = 'info') {
  return pino({
    level,
    base: { service: 'gateway' },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label }) },
  });
}

module.exports = { createLogger };
