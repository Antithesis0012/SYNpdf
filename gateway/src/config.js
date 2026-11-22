'use strict';
/**
 * Gateway configuration, read once from environment variables.
 * Every value has a sensible default except JWT_SECRET, which must be provided.
 */

function int(name, def) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`Env ${name} must be a number, got "${raw}"`);
  return n;
}

function bool(name, def) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return def;
  return raw === 'true' || raw === '1';
}

function loadConfig() {
  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret) throw new Error('JWT_SECRET is required (see .env.example)');

  return {
    port: int('PORT', 8080),
    jwtSecret,
    redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',

    // Downstream services. Keys are the service names used in logs / health output.
    services: {
      'auth-service': process.env.AUTH_SERVICE_URL || 'http://localhost:4001',
      'pdf-service': process.env.PDF_SERVICE_URL || 'http://localhost:4002',
    },

    // Not routed, only scraped for /metrics/all (workers have no public API).
    metricsTargets: {
      worker: process.env.WORKER_URL || 'http://localhost:4003',
    },

    // Load-balancing strategy per service: round-robin | least-connections | sticky
    lbStrategies: {
      'auth-service': process.env.LB_STRATEGY_AUTH || 'round-robin',
      'pdf-service': process.env.LB_STRATEGY_PDF || 'sticky',
    },
    lbHealthIntervalMs: int('LB_HEALTH_INTERVAL_MS', 2000),

    breaker: {
      failureThreshold: int('BREAKER_FAILURE_THRESHOLD', 5),
      windowMs: int('BREAKER_WINDOW_MS', 10000),
      cooldownMs: int('BREAKER_COOLDOWN_MS', 10000),
      halfOpenMaxCalls: int('BREAKER_HALF_OPEN_MAX_CALLS', 1),
    },

    // Retries of idempotent (GET/HEAD) requests on another replica.
    retry: {
      maxRetries: int('PROXY_MAX_RETRIES', 2),
      baseMs: int('PROXY_RETRY_BASE_MS', 50),
    },

    proxyTimeoutMs: int('PROXY_TIMEOUT_MS', 30000),
    healthTimeoutMs: int('HEALTH_TIMEOUT_MS', 1500),
    // How often to re-read the list of replicas from Docker DNS.
    lbRefreshMs: int('LB_REFRESH_MS', 5000),

    rateLimit: {
      // Bucket size = maximum burst a single client can send.
      capacity: int('RATE_LIMIT_CAPACITY', 20),
      // Tokens added back per second = sustained request rate.
      refillPerSec: int('RATE_LIMIT_REFILL_PER_SEC', 10),
      // If Redis is unreachable: true = let traffic through (availability), false = reject with 503.
      failOpen: bool('RATE_LIMIT_FAIL_OPEN', true),
    },

    // Comma-separated list of allowed browser origins, or "*" for any (dev default).
    corsOrigins: (process.env.CORS_ORIGINS || '*').split(',').map((s) => s.trim()).filter(Boolean),
    // Set when the gateway sits behind another proxy/load balancer so req.ip uses X-Forwarded-For.
    trustProxy: bool('TRUST_PROXY', false),
    logLevel: process.env.LOG_LEVEL || 'info',
  };
}

module.exports = { loadConfig };
