'use strict';
const pino = require('pino');

function createLogger(level = 'info') {
  return pino({
    level,
    base: { service: 'pdf-service' },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label }) },
  });
}

module.exports = { createLogger };
