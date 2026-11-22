# SYNpdf Architecture

SYNpdf is a cloud sync PDF viewer. Users log in, upload PDFs, read them on any
device and continue from the page where they stopped. The backend is a set of
small Node.js services behind a single API gateway.

> **Status:** Phase 1. The gateway, auth-service and a **mock** pdf-service are
> implemented. Parts marked *(Phase 2)* or *(Phase 3)* are designed here but
> not built yet.

## 1. Components

```mermaid
flowchart TB
    app["Flutter app<br/>(Android · iOS · Web · Desktop)"]

    subgraph public["Public: port 8080 only"]
        gw["<b>API Gateway</b><br/>request ID · CORS · JWT verify<br/>token-bucket rate limiter<br/>load balancer · circuit breaker (Phase 3)<br/>/health aggregation"]
    end

    subgraph internal["Internal Docker network"]
        subgraph authpool["auth-service × 3 replicas"]
            a1[auth-1]; a2[auth-2]; a3[auth-3]
        end
        subgraph pdfpool["pdf-service (× 3 from Phase 2)"]
            p1["pdf-1<br/>in-memory LRU (Phase 2)"]
        end
        worker["worker × 2 (Phase 2)<br/>pdfinfo · pdftoppm · pdftotext"]
        redis[("Redis<br/>rate-limit buckets<br/>L2 cache (Phase 2)<br/>stream pdf-jobs (Phase 2)")]
        mongo[("MongoDB<br/>users · pdfs · jobs · request_logs<br/>GridFS: files + thumbnails")]
    end

    app -- "HTTPS + JWT" --> gw
    gw -- "token bucket (Lua)" --> redis
    gw -- "round-robin" --> a1 & a2 & a3
    gw --> p1
    a1 & a2 & a3 --> mongo
    p1 --> mongo
    p1 -- "L2 cache" --> redis
    p1 -- "XADD pdf-jobs" --> redis
    redis -- "XREADGROUP" --> worker
    worker --> mongo
```

| Component | Responsibility |
|---|---|
| **gateway** | The only public entry point. Assigns `X-Request-Id`, verifies JWTs, rate limits, load balances across replicas, proxies to services, aggregates health. |
| **auth-service** | Register and login. Hashes passwords with bcrypt and issues JWTs (HS256, 1 day). Stateless, so it runs as 3 replicas. |
| **pdf-service** | Upload, list, stream (HTTP Range), thumbnail, reading progress, delete. *Phase 1: an in-memory mock with the final API.* |
| **worker** *(Phase 2)* | Consumes upload jobs from a Redis Stream and produces the page count, thumbnail and text preview. |
| **MongoDB** | Users, PDF metadata, jobs and request logs. File bytes live in GridFS. |
| **Redis** | Token-bucket state, L2 cache and the job stream. |

### Trust boundary
Only the gateway is published. Services sit on the internal Docker network and
trust two headers that **only the gateway sets**:

- `X-User-Id`: the `sub` of a verified JWT. Any client-supplied value is stripped.
- `X-Request-Id`: the correlation ID for logs.

The client's `Authorization` header is not forwarded. Services never see
tokens, so only the gateway and auth-service hold `JWT_SECRET`.

## 2. Request pipeline in the gateway

```mermaid
flowchart LR
    r([request]) --> id[Request ID] --> cors[CORS] --> log[access log<br/>gateway.in] --> h{"/health?"}
    h -- yes --> health[aggregate health]
    h -- no --> jwt["parse JWT<br/>(sets req.user if valid)"] --> rl{"token bucket<br/>user:id or ip:addr"}
    rl -- empty --> e429[429 + Retry-After]
    rl -- ok --> route{route table}
    route -- "protected & no user" --> e401[401]
    route -- ok --> lb[pick replica<br/>round-robin] --> proxy[stream to service]
    route -- no match --> e404[404]
```

The JWT is parsed **before** rate limiting but enforced **after** it. This way
logged-in users are limited per user ID, which survives changing networks,
while anonymous traffic (login and register floods, or requests with junk
tokens) is limited per IP and cannot skip the limiter by failing auth.

## 3. Rate limiting: token bucket

Each client has a bucket of `RATE_LIMIT_CAPACITY` tokens (the maximum burst),
refilled at `RATE_LIMIT_REFILL_PER_SEC` (the sustained rate). Each request
takes one token. An empty bucket gives **429** with `Retry-After`.

- **State** lives in Redis as a hash `rl:<key>` = `{tokens, ts}`, so every
  gateway replica shares the same limits.
- **Atomicity:** the read, refill, take and write steps run as one Lua script
  ([gateway/src/ratelimit/tokenBucket.lua](../gateway/src/ratelimit/tokenBucket.lua)).
  Redis runs scripts without interleaving, so concurrent requests cannot
  double-spend a token. A test fires 50 concurrent requests at a 10-token
  bucket and checks that exactly 10 are allowed.
- **Clock:** the script uses Redis `TIME`, not the gateway's clock, so replicas
  with skewed clocks still agree.
- **Memory:** keys get a TTL equal to the time to refill fully. An idle bucket
  is full by then, so deleting it loses nothing.
- **Failure policy:** if Redis is unreachable the gateway **fails open** (logs
  `ratelimit.error` and lets traffic through), favouring availability. Set
  `RATE_LIMIT_FAIL_OPEN=false` to reject with 503 instead.

## 4. Load balancing

`docker compose` runs `auth-service` with `deploy.replicas: 3`. Docker's
embedded DNS returns one A record per replica for the name `auth-service`. The
gateway's `ServicePool`
([gateway/src/lb/servicePool.js](../gateway/src/lb/servicePool.js)):

1. re-resolves the name every `LB_REFRESH_MS` (5 s), so it picks up scaling and restarts,
2. picks the next replica **round-robin** for each request,
3. keeps the last known list if DNS briefly fails.

Node's default behaviour is not enough here. Keep-alive sockets stick to
whichever replica they first reached, so traffic would pile onto one replica.

Every service response carries `X-Served-By: <service>@<container-id>`, and
`/health` checks **each replica individually**: `3/3` is `up`, `2/3` is
`degraded`, `0/3` is `down`.

*Phase 3* adds per-replica health checks with automatic removal and rejoin,
least-connections and sticky-by-user strategies, and per-replica counts in
`/metrics`.

## 5. Data flows

### Login
```mermaid
sequenceDiagram
    autonumber
    participant C as Flutter app
    participant G as Gateway
    participant R as Redis
    participant A as auth-service (1 of 3)
    participant M as MongoDB

    C->>G: POST /auth/login {email, password}
    G->>G: assign X-Request-Id
    G->>R: EVALSHA token_bucket(ip:addr)
    R-->>G: allowed, remaining
    G->>A: forward (round-robin replica)
    A->>M: users.findOne({email})
    M-->>A: user {passwordHash}
    A->>A: bcrypt.compare (dummy hash if user unknown)
    A-->>G: 200 {token (JWT, 1 day), user}
    G-->>C: 200 + X-Request-Id, X-RateLimit-Remaining
    Note over C: token stored in flutter_secure_storage
```

### Upload *(Phase 2 behaviour; the Phase 1 mock returns 202 without storing)*
```mermaid
sequenceDiagram
    autonumber
    participant C as Flutter app
    participant G as Gateway
    participant P as pdf-service
    participant M as MongoDB / GridFS
    participant R as Redis
    participant W as worker (1 of 2)

    C->>G: POST /pdfs multipart (Bearer JWT)
    G->>G: verify JWT → X-User-Id, rate limit
    G->>P: stream body
    P->>M: stream file into GridFS
    P->>M: insert pdfs {ownerId, status: processing}
    P->>R: XADD pdf-jobs {pdfId}
    P->>P: invalidate cache pdf:{userId}:list
    P-->>C: 202 {id, status: processing}
    R-->>W: XREADGROUP (consumer group)
    W->>M: read file
    W->>W: pdfinfo / pdftoppm page 1 / pdftotext
    W->>M: save thumbnail, set status ready
    W->>R: XACK, publish cache invalidation
    Note over C: list screen polls while any PDF is processing
```

### View and resume *(Phase 2)*
```mermaid
sequenceDiagram
    autonumber
    participant C as Flutter app
    participant G as Gateway
    participant P as pdf-service
    participant L as LRU (in-memory)
    participant M as MongoDB / GridFS

    C->>G: GET /pdfs/:id
    G->>P: forward
    P->>L: get pdf:{userId}:{id}
    alt cache hit
        L-->>P: metadata (cache.hit)
    else miss
        P->>M: findOne {_id, ownerId}
        P->>L: set (cache.miss)
    end
    P-->>C: {..., lastPage: 12}
    C->>G: GET /pdfs/:id/file  (Range: bytes=0-65535)
    G->>P: forward Range
    P-->>C: 206 Partial Content (streamed)
    Note over C: viewer opens at page 12
    C->>G: PUT /pdfs/:id/progress {lastPage: 13} (debounced)
    G->>P: forward
    P->>M: update lastPage, invalidate cache
```

## 6. Health

`GET /health` (not rate limited) checks Redis and **every replica** of every
service in parallel, each with a `HEALTH_TIMEOUT_MS` timeout (1.5 s). Mongo
status is reported by the services that use it. It returns 200 only when
everything is fully up and 503 otherwise, always with the full breakdown.
`GET /health/live` is the gateway's own liveness check. Docker uses it, so a
downstream outage doesn't make Docker restart the gateway.

## 7. Error format

Every service returns errors in one shape:

```json
{ "error": { "code": "RATE_LIMITED", "message": "Too many requests, retry in 1s", "requestId": "4f6c…" } }
```

| Status | Codes |
|---|---|
| 400 | `VALIDATION_ERROR`, `INVALID_JSON` |
| 401 | `UNAUTHORIZED`, `INVALID_TOKEN`, `TOKEN_EXPIRED`, `INVALID_CREDENTIALS` |
| 404 | `NOT_FOUND`, `PDF_NOT_FOUND` (also returned for other users' PDFs, so their existence is not revealed) |
| 409 | `EMAIL_TAKEN` |
| 429 | `RATE_LIMITED` (+ `Retry-After`) |
| 502 / 504 | `UPSTREAM_UNAVAILABLE` / `UPSTREAM_TIMEOUT` |
| 503 | `RATE_LIMITER_UNAVAILABLE` (fail-closed mode), circuit open *(Phase 3)* |

## 8. Logging and tracing

Every service writes one JSON line per event through pino, with `service`,
`requestId` and `event`. To follow a single request through every container:

```bash
docker compose logs --no-log-prefix | grep <requestId>
```

## 9. Design decisions and trade-offs

| Decision | Why | Trade-off |
|---|---|---|
| Redis `allkeys-lru` (required by the spec) | Right policy for the L2 cache: under memory pressure, old cache entries go first. | Redis may also evict rate-limit buckets (a client gets a fresh bucket, which is harmless) and, from Phase 2, **job stream entries** (a lost job). The mitigations are a generous `maxmemory` (256 MB), keeping the stream short with `MAXLEN`, and a worker sweep that re-queues PDFs stuck in `processing`. In production you would run a second Redis with `noeviction` for the queue. |
| Rate limiter fails open | A Redis blip shouldn't take the whole API down. | No rate limiting during a Redis outage. Configurable. |
| Gateway verifies JWTs, services trust `X-User-Id` | One place for auth logic; services stay simple and never see tokens. | Relies on services being unreachable except through the gateway (enforced by compose: only 8080 is published). |
| Streaming proxy on `node:http` | 50 MB uploads and Range downloads pass through in constant memory. | More code than a proxy library, but every line is readable and testable. |
| bcryptjs instead of native bcrypt | Same algorithm and hash format, and no native build in Alpine images. | About 30% slower hashing; irrelevant at cost factor 10. |
| Register returns a token | One step less for the app: sign up and you're in. | None significant. |
