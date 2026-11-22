# SYNpdf Architecture

SYNpdf is a cloud sync PDF viewer. Users log in, upload PDFs, read them on any
device and continue from the page where they stopped. The backend is a set of
small Node.js services behind a single API gateway.

> **Status:** backend complete (Phases 1–3). Gateway with rate limiter, load
> balancer, circuit breaker and retries; auth-service; pdf-service with GridFS
> and a two-level cache; the worker queue; migrations; metrics; k6 load tests.
> Measured results: [load-test-reference-results.md](load-test-reference-results.md).

## 1. Components

```mermaid
flowchart TB
    app["Flutter app<br/>(Android · iOS · Web · Desktop)"]

    subgraph public["Public: port 8080 only"]
        gw["<b>API Gateway</b><br/>request ID · CORS · JWT verify<br/>token-bucket rate limiter<br/>circuit breaker · retries<br/>load balancer (health-checked)<br/>/health · /metrics"]
    end

    subgraph internal["Internal Docker network"]
        subgraph authpool["auth-service × 3"]
            a1[auth-1]; a2[auth-2]; a3[auth-3]
        end
        subgraph pdfpool["pdf-service × 3 (each with its own in-memory LRU)"]
            p1[pdf-1]; p2[pdf-2]; p3[pdf-3]
        end
        subgraph workers["worker × 2 (one consumer group)"]
            w1[worker-1]; w2[worker-2]
        end
        redis[("<b>redis</b> (allkeys-lru)<br/>rate-limit buckets<br/>L2 cache · invalidation pub/sub")]
        rq[("<b>redis-queue</b> (noeviction, AOF)<br/>stream pdf-jobs<br/>delayed retries")]
        mongo[("<b>MongoDB</b><br/>users · pdfs · jobs · request_logs<br/>GridFS: pdf_files · thumbnails")]
        migrate[/"migrate (one-off)<br/>migrate-mongo up"/]
    end

    app -- "HTTP + JWT" --> gw
    gw -- "token bucket (Lua)" --> redis
    gw -- "round-robin" --> a1 & a2 & a3
    gw -- "sticky by user" --> p1 & p2 & p3
    a1 & a2 & a3 --> mongo
    p1 & p2 & p3 -- "metadata · GridFS" --> mongo
    p1 & p2 & p3 -- "L2 get/set · PUBLISH/SUBSCRIBE" --> redis
    p1 & p2 & p3 -- "XADD" --> rq
    rq -- "XREADGROUP · XAUTOCLAIM" --> w1 & w2
    w1 & w2 -- "results · thumbnails" --> mongo
    w1 & w2 -- "invalidate" --> redis
    migrate -. "schema + indexes, before services start" .-> mongo
```

| Component | Responsibility |
|---|---|
| **gateway** | The only public entry point. Assigns `X-Request-Id`, verifies JWTs, rate limits, runs a circuit breaker per service, load balances across healthy replicas, retries idempotent requests, proxies, and aggregates health and metrics. |
| **auth-service** ×3 | Register and login. bcrypt password hashing, JWT issuing (HS256, 1 day). Stateless. |
| **pdf-service** ×3 | Upload (streamed into GridFS), list, metadata, file streaming with HTTP Range, thumbnail, reading progress, delete. Two-level cache. Enqueues processing jobs. Stateless apart from its cache. |
| **worker** ×2 | Consumes `pdf-jobs` and produces the page count (`pdfinfo`), the page-1 thumbnail (`pdftoppm`) and a text preview (`pdftotext`). Retries with backoff, reclaims stuck jobs. Internal port 4003 serves only `/health` and `/metrics`. |
| **migrate** | One-off container: applies `migrate-mongo` migrations (validators + indexes), then exits. Every service that uses MongoDB waits for it. |
| **MongoDB** | Users, PDF metadata, jobs and request logs. File bytes live in GridFS. |
| **redis** | Cache Redis: token-bucket state, L2 cache, invalidation pub/sub. `allkeys-lru`: everything here may be evicted safely. |
| **redis-queue** | Queue Redis: the job stream and delayed retries. `noeviction` + append-only file: jobs are never evicted and survive restarts. |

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
    route -- ok --> cb{"circuit breaker<br/>(per service)"}
    cb -- OPEN --> e503[503 + Retry-After<br/>in ~2 ms]
    cb -- "CLOSED / trial" --> lb["load balancer<br/>pick healthy replica"] --> proxy[stream to replica]
    proxy -- "GET failed: conn error,<br/>timeout, 502/503/504" --> retry["backoff + jitter,<br/>another replica (≤2×)"] --> lb
    proxy -- "response" --> out([client])
    route -- no match --> e404[404]
```

The breaker records **one outcome per client request**, after retries. One
dead replica that the retries route around therefore never opens the circuit;
only the whole service failing does.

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

`docker compose` runs `auth-service` and `pdf-service` with `deploy.replicas: 3`.
Docker's embedded DNS returns one A record per replica for each service name.
The gateway's hand-written `ServicePool`
([gateway/src/lb/servicePool.js](../gateway/src/lb/servicePool.js)):

- **Discovery:** re-resolves the name every 5 s, so it picks up scaling and
  restarts, and keeps the last known list if DNS briefly fails.
- **Active health checks:** `GET /health` on every replica every 2 s. Two
  failures in a row take a replica out of rotation; one success brings it
  back.
- **Passive health:** a connection error while proxying removes the replica
  **immediately**, so a crash costs one request, not a check interval, and
  that request is retried elsewhere.
- **Strategies** (configured per service with `LB_STRATEGY_AUTH` and `LB_STRATEGY_PDF`):

| Strategy | Picks | Used for |
|---|---|---|
| `round-robin` | next healthy replica in turn | **auth-service** (stateless, uniform CPU cost) |
| `least-connections` | healthy replica with the fewest requests in flight | an option for mixed long and short requests |
| `sticky` | the same replica for the same user, via **rendezvous hashing** (score each replica by `hash(userId \| replicaId)`, take the highest). Removing a replica moves only its own users. Anonymous requests use round-robin. | **pdf-service**, so each user's PDFs stay warm in one replica's LRU |

Node's default behaviour is not enough here. Keep-alive sockets stick to
whichever replica they first reached, so traffic would pile onto one replica.

The hash is FNV-1a followed by the MurmurHash3 finalizer. Plain FNV-1a mixes
the last characters of its input badly, and replica IPs differ only at the
end: a unit test caught a 50/25/25 split, which the finalizer fixed (33/33/33).

Every response carries `X-Served-By: <service>@<container-id>`. `/health`
checks each replica (`3/3` is up, `2/3` is degraded, `0/3` is down) and shows
the balancer's own view. `/metrics` counts requests per replica.

**Measured** ([reference results](load-test-reference-results.md)): killing a
replica mid-run caused 0 errors in 10,037 requests. Under cache pressure,
sticky routing gave a 99.8% hit rate against 50.8% for round-robin, and 66%
more throughput.

## 4a. Circuit breaker and retries

One breaker per downstream service
([gateway/src/resilience/circuitBreaker.js](../gateway/src/resilience/circuitBreaker.js)):

```mermaid
stateDiagram-v2
    [*] --> CLOSED
    CLOSED --> OPEN: 5 failures within 10 s
    OPEN --> HALF_OPEN: 10 s cooldown elapsed
    HALF_OPEN --> CLOSED: trial request succeeds
    HALF_OPEN --> OPEN: trial request fails
    note right of OPEN: every request → 503 + Retry-After at once,\nthe service is not contacted
```

- **Failure** means a connection error, timeout, no healthy replica, or a 5xx
  response.
- The failure count uses a **sliding window** (timestamps older than 10 s are
  dropped), so occasional errors spread over time never open the circuit.
- **HALF_OPEN** lets exactly one trial request through; other requests are
  still rejected until the trial's result is known.
- State changes are logged (`breaker.state_change`), and the current state
  and counters appear in `/health` and `/metrics`.
- **Retries** apply only to `GET` and `HEAD`, which are idempotent; uploads
  and other writes are never replayed. A retry happens on a connection error,
  a timeout, or a 502/503/504, goes to **a different replica**, and waits
  `50 ms · 2^(n-1)` with equal jitter. There are at most 2 retries.
- All settings are configurable: `BREAKER_*`, `PROXY_MAX_RETRIES` and
  `PROXY_RETRY_BASE_MS`.

**Measured**: with pdf-service stopped under 20 req/s, the breaker opened
about 1 s later and answered 599 requests in p50 **2.4 ms**. It closed again
on the first successful trial after the restart.

## 5. Storage and caching (pdf-service)

### Where data lives
| What | Where |
|---|---|
| PDF bytes | GridFS bucket `pdf_files` (255 KB chunks in `pdf_files.chunks`) |
| Thumbnails | GridFS bucket `thumbnails` |
| Metadata, status, `lastPage` | `pdfs` collection |
| Processing state, attempts | `jobs` collection |
| One row per request (7-day TTL) | `request_logs` |

All of it is in the `mongo-data` Docker volume. The schema is defined by
migrations in [`db/`](../db/): `$jsonSchema` validators with
`additionalProperties: false`, so MongoDB itself rejects malformed documents.

### Upload
The multipart body is streamed straight into GridFS and never buffered.
pdf-service checks the first bytes for `%PDF-`, so the client's Content-Type is
not trusted. It enforces 50 MB while the bytes arrive and deletes the partial
file on any error. On error it still reads the rest of the request before
answering, so the client sees the 413/415 instead of a connection reset.

### Two-level cache
```
request → L1: hand-written LRU (this replica's memory) → L2: Redis (shared) → MongoDB / GridFS
```
- **L1 LRU** ([lruCache.js](../services/pdf/src/cache/lruCache.js)): a `Map`
  plus a doubly linked list, with O(1) get and set. It is bounded by **total
  bytes** (`CACHE_MAX_BYTES`, 100 MB) and by a per-item maximum
  (`CACHE_MAX_ITEM_BYTES`, 20 MB). It counts hits, misses, evictions and
  rejections.
- **What is cached:** each user's list and PDF metadata (L1 for 30 s, L2 for
  60 s), thumbnails, and the bytes of recently opened PDFs (L1 only; these
  never change, so no TTL). A PDF larger than the per-item limit is streamed
  from GridFS, reading only the requested byte range.
- **Keys always start with the user ID** (`pdf:{userId}:{pdfId}:meta`), so one
  user can never be served another user's cache entry.
- **Single-flight:** concurrent misses on one replica for the same key share
  one database read.
- **Invalidation across replicas:** on upload, progress, delete and worker
  completion, the writer deletes the keys locally and in Redis, then
  `PUBLISH`es them on `cache:invalidate`. Every replica subscribes and drops
  those keys from its own LRU. The TTLs limit how stale an entry can get if a
  message is missed.
- Responses carry `X-Cache: HIT-L1 | HIT-L2 | MISS`, and `request_logs.cacheHit`
  records the same, so the hit rate can be measured.
- If Redis is down, the cache falls back to L1 plus MongoDB. Requests never
  fail because of the cache.

## 6. Async processing (worker)

```mermaid
stateDiagram-v2
    [*] --> pending_enqueue: upload saved (pdfs + jobs docs)
    pending_enqueue --> queued: XADD pdf-jobs
    pending_enqueue --> queued: sweeper re-sends (queue was down)
    queued --> processing: XREADGROUP (one worker)
    processing --> done: pdf ready → XACK + XDEL
    processing --> retry_scheduled: transient error (attempt < 4)
    retry_scheduled --> queued: due time reached (Lua: ZSET → stream)
    processing --> failed: permanent error (corrupt / encrypted)
    processing --> failed: 4th attempt failed
    processing --> processing: worker crashed → XAUTOCLAIM by another worker
    done --> [*]
    failed --> [*]
```

- **Consumer group:** both workers read from group `pdf-workers`, and Redis
  delivers each message to exactly one of them. A message stays in that
  worker's pending list until it is **ACKed after** processing, so a crash
  never loses it.
- **Crash recovery:** every 15 s each worker runs `XAUTOCLAIM` and takes over
  messages that have been unacknowledged for 2 minutes.
- **Retries:** transient errors (timeouts, a database hiccup) are retried up to
  **3 times** with exponential backoff and jitter (about 1 s, 2 s, 4 s, each
  multiplied by a random 0.5–1). The waiting job is parked in a sorted set
  scored by its due time, and a Lua script atomically moves due jobs back onto
  the stream. A waiting retry therefore never occupies a worker.
- **Permanent errors** (corrupt or password-protected PDFs) fail immediately;
  retrying cannot fix them.
- **Attempts are counted in MongoDB** (`jobs.attempts`), not in the message,
  so crashes count too: a PDF that crashes the worker every time is failed
  after the limit.
- **Idempotent:** results are written with
  `updateOne({_id, status: "processing"})`. A duplicate delivery, or a PDF
  deleted mid-processing, changes nothing, and any orphaned thumbnail is
  deleted.
- **Sweeper:** if pdf-service saved a PDF but could not `XADD` (queue Redis
  down), the job stays `pending_enqueue`. One worker at a time (`SET NX`
  lock) re-sends those every 30 s.
- **Liveness:** workers have no HTTP port. pdf-service reads the consumer
  group (`XINFO CONSUMERS`) and reports the number of active workers and the
  backlog. The gateway's `/health` shows them as `worker`.

## 7. Data flows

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

### Upload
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
    P->>M: stream file into GridFS (checks %PDF-, ≤ 50 MB)
    P->>M: insert pdfs {status: processing} + jobs {pending_enqueue}
    P->>R: XADD pdf-jobs {pdfId, ownerId, requestId}
    P->>M: jobs → queued
    P->>P: invalidate pdf:{userId}:list (all replicas)
    P-->>C: 202 {id, status: processing}
    R-->>W: XREADGROUP (consumer group: one worker gets it)
    W->>M: jobs.attempts += 1, download file
    W->>W: pdfinfo / pdftoppm page 1 / pdftotext
    W->>M: thumbnail → GridFS, pdfs → ready
    W->>R: XACK + XDEL, PUBLISH invalidation
    Note over C: list screen polls while any PDF is processing
```

### View and resume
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
    P->>L: get pdf:{userId}:{id}:meta
    alt L1 hit
        L-->>P: metadata
    else L1 miss
        P->>P: try Redis L2, then MongoDB findOne {_id, ownerId}
        P->>L: fill L1 (and L2)
    end
    P-->>C: {..., lastPage: 12}
    C->>G: GET /pdfs/:id/file  (Range: bytes=0-65535)
    G->>P: forward Range
    P->>L: get pdf:{userId}:{id}:file (bytes, if ≤ 20 MB)
    P-->>C: 206 Partial Content, X-Cache: HIT-L1
    Note over C: viewer opens at page 12
    C->>G: PUT /pdfs/:id/progress {lastPage: 13} (debounced)
    G->>P: forward
    P->>M: update lastPage
    P->>P: invalidate meta + list on every replica
```

## 8. Health and metrics

`GET /health` (not rate limited) checks Redis and **every replica** of every
service in parallel, each with a `HEALTH_TIMEOUT_MS` timeout (1.5 s). MongoDB,
redis-queue and worker status (active consumers, backlog) are reported by the
services that can see them. It returns 200 only when
everything is fully up and 503 otherwise, always with the full breakdown, plus
`circuitBreakers` (state and counters per service) and `loadBalancer` (the
balancer's view of each replica).

**`GET /metrics`** (every service, JSON) reports request counts by status,
latency p50/p95/p99 over the last ~4,000 requests, and service counters:
- gateway: 429s, retries, breaker rejections, per-replica requests and
  failures, breaker state
- auth: logins and registrations
- pdf: uploads, cache hits per layer, LRU stats (hit rate, bytes, evictions),
  queue backlog
- worker: jobs done, failed, retried and reclaimed, and processing time

The gateway's **`GET /metrics/all`** scrapes every replica of every service,
workers included (they expose an internal port 4003), into one document. The
load tests save it before and after each run.
`GET /health/live` is the gateway's own liveness check. Docker uses it, so a
downstream outage doesn't make Docker restart the gateway.

## 9. Error format

Every service returns errors in one shape:

```json
{ "error": { "code": "RATE_LIMITED", "message": "Too many requests, retry in 1s", "requestId": "4f6c…" } }
```

| Status | Codes |
|---|---|
| 400 | `VALIDATION_ERROR`, `INVALID_JSON`, `NO_FILE`, `MALFORMED_UPLOAD` |
| 401 | `UNAUTHORIZED`, `INVALID_TOKEN`, `TOKEN_EXPIRED`, `INVALID_CREDENTIALS` |
| 404 | `NOT_FOUND`, `PDF_NOT_FOUND` (also returned for other users' PDFs, so their existence is not revealed) |
| 404 | `THUMBNAIL_NOT_READY` (still processing, or processing failed) |
| 409 | `EMAIL_TAKEN` |
| 413 | `FILE_TOO_LARGE` |
| 415 | `NOT_A_PDF`, `UNSUPPORTED_MEDIA_TYPE` |
| 416 | `RANGE_NOT_SATISFIABLE` |
| 429 | `RATE_LIMITED` (+ `Retry-After`) |
| 502 / 504 | `UPSTREAM_UNAVAILABLE` / `UPSTREAM_TIMEOUT` |
| 503 | `SERVICE_UNAVAILABLE` (circuit open, or no healthy replica; with `Retry-After`), `RATE_LIMITER_UNAVAILABLE` (fail-closed mode) |

## 10. Logging and tracing

Every service writes one JSON line per event through pino, with `service`,
`requestId` and `event`. The upload's `requestId` travels inside the job
message, so worker logs carry it too. Events include `gateway.in/out`,
`ratelimit.reject`, `breaker.reject`, `breaker.state_change`, `proxy.retry`,
`lb.instance_up/down`, `cache.hit/miss`, `db.write`, `queue.push`,
`worker.start/done/retry/failed` and `queue.reclaim`. Each pdf-service and
auth-service request is also stored in `request_logs` (written in batches,
deleted after 7 days). To follow a single request through every container:

```bash
docker compose logs --no-log-prefix | grep <requestId>
```

## 11. Design decisions and trade-offs

| Decision | Why | Trade-off |
|---|---|---|
| **Two Redis instances**: `redis` (allkeys-lru) and `redis-queue` (noeviction + AOF) | The spec asks for `allkeys-lru`, which is right for a cache but would let Redis evict *queued jobs* under memory pressure. Splitting them gives each workload the policy it needs. | One more container (~40 MB). Rate-limit buckets stay on the evictable Redis; losing one only gives a client a fresh bucket. |
| Job state in MongoDB *and* Redis | The stream decides who processes what; `jobs` records attempts and history, and lets the sweeper recover enqueues that failed. | Two places to update, kept consistent by status-guarded updates. |
| ACK after processing (at-least-once) | A crash never loses a job. | A job can run twice, so processing is idempotent. |
| In-memory LRU per replica + Redis L2 | L1 is fastest and holds bytes; L2 lets a cold replica reuse another replica's work. | Each replica warms separately (visible as a MISS on the first hit per replica); invalidation needs pub/sub. |
| Cache invalidation by pub/sub + TTL | Simple, fast, no coordination. | A replica that misses a message serves stale metadata for at most 30 s (L1 TTL). |
| Sticky routing for pdf-service | Each replica caches only its own users' PDFs, which multiplies effective cache size by the replica count (measured 99.8% vs 50.8% hit rate under pressure). | Uneven load with few users; a replica's users all move when it dies (their caches start cold). |
| Breaker after retries, not per attempt | The breaker sees real service failure, not one bad replica. | Up to 3 attempts before a failure counts; mitigated by short retry backoff. |
| Retry only GET/HEAD | Never replays a write (no double uploads). | A failed upload must be retried by the client. |
| Rate limiter fails open | A Redis blip shouldn't take the whole API down. | No rate limiting during a Redis outage. Configurable. |
| Gateway verifies JWTs, services trust `X-User-Id` | One place for auth logic; services stay simple and never see tokens. | Relies on services being unreachable except through the gateway (enforced by compose: only 8080 is published). |
| Streaming proxy on `node:http` | 50 MB uploads and Range downloads pass through in constant memory. | More code than a proxy library, but every line is readable and testable. |
| Native `bcrypt` (was `bcryptjs` until the Phase 3 load test) | Hashes on libuv's thread pool: ~51 logins/s per replica vs ~10, and the event loop stays free for health checks. bcrypt 6 ships prebuilt Linux binaries, so the Alpine image needs no compiler. | The login-spike test showed that `bcryptjs`, which hashes on the event loop, made busy replicas fail health checks and cascade. Existing hashes are compatible. |
| Register returns a token | One step less for the app: sign up and you're in. | None significant. |
