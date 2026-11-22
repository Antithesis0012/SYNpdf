'use strict';

function int(name, def) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n)) throw new Error(`Env ${name} must be an integer, got "${raw}"`);
  return n;
}

function loadConfig() {
  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret) throw new Error('JWT_SECRET is required (see .env.example)');
  return {
    port: int('PORT', 4001),
    mongoUrl: process.env.MONGO_URL || 'mongodb://localhost:27017',
    mongoDb: process.env.MONGO_DB || 'synpdf',
    jwtSecret,
    jwtExpiresIn: process.env.JWT_EXPIRES_IN || '1d',
    // Cost factor 10 is about 50-100 ms per hash: slow for attackers, fine for logins.
    bcryptRounds: int('BCRYPT_ROUNDS', 10),
    logLevel: process.env.LOG_LEVEL || 'info',
  };
}

module.exports = { loadConfig };
