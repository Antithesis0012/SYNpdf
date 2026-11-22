# gateway

The single public entry point (port 8080). Pipeline per request:

`X-Request-Id` → CORS → access log → JWT parse → **token-bucket rate limit** →
route table → **load balancer** (pick a replica) → streaming proxy.

| File | What it does |
|---|---|
| `src/routes.js` | The routing table: path → service, and whether auth is needed |
| `src/ratelimit/tokenBucket.lua` | The token bucket, run atomically inside Redis |
| `src/ratelimit/tokenBucket.js` | Limiter class, plus a pure-JS copy of the algorithm for tests |
| `src/lb/servicePool.js` | Finds all replicas via Docker DNS and rotates between them (round-robin) |
| `src/proxy.js` | Streams requests and responses with `node:http`, sets trusted `X-User-Id` |
| `src/middleware/*` | request ID, access log, CORS, JWT, rate limit |
| `src/health.js` | `/health`: every replica and Redis, plus MongoDB, redis-queue and workers as reported by the services, with timeouts |

Responses carry `X-Request-Id`, `X-RateLimit-Limit` and `X-RateLimit-Remaining`,
plus `Retry-After` on 429. Services add `X-Served-By`.

**Run locally** (needs Redis and the services running): `cp .env.example .env`,
export the variables, then `npm ci && npm start`.
**Test:** `npm test` (31 tests; the 3 Lua tests need Redis on `REDIS_URL`, or they are skipped).
Configuration: see [.env.example](.env.example).
