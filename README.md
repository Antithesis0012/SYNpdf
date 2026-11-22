# SYNpdf: Cloud Sync PDF Viewer

Upload your PDFs once, read them on any device, and continue where you left off.
A university group project on **distributed backend systems**: microservices
behind an API gateway, with a hand-written rate limiter, load balancer, LRU
cache and circuit breaker, an async worker queue on Redis Streams, and a
Flutter client.

> **Current status: Phases 1–4 complete.** The backend (gateway, auth,
> pdf-service, worker queue, migrations, circuit breaker, load balancer,
> metrics, k6 load tests) runs with `docker compose`. The Flutter app is
> verified on **Web (Chrome)**. See [Roadmap](#roadmap).

## Architecture

```mermaid
flowchart LR
    app[Flutter app] -- HTTP + JWT --> gw[API Gateway :8080]
    gw -- token bucket --> redis[(redis<br/>cache · rate limits)]
    gw -- "breaker · round-robin" --> auth[auth-service ×3]
    gw -- "breaker · sticky" --> pdf[pdf-service ×3<br/>in-memory LRU]
    auth --> mongo[(MongoDB + GridFS)]
    pdf --> mongo
    pdf -- L2 cache · pub/sub --> redis
    pdf -- XADD --> rq[(redis-queue<br/>pdf-jobs stream)]
    rq -- XREADGROUP --> worker[worker ×2<br/>poppler]
    worker --> mongo
```

Details, sequence diagrams and design trade-offs: **[docs/architecture.md](docs/architecture.md)**.

| Service | Port | Replicas | Responsibility |
|---|---|---|---|
| [gateway](gateway/) | **8080 (only public port)** | 1 | Request IDs, JWT, token-bucket rate limiter, circuit breakers, health-checked load balancer, retries, health and metrics |
| [auth-service](services/auth/) | 4001 (internal) | 3 | Register and login, bcrypt, JWT |
| [pdf-service](services/pdf/) | 4002 (internal) | 3 | Upload to GridFS, list, Range streaming, thumbnails, progress, delete; LRU + Redis cache |
| [worker](worker/) | 4003 (internal: health and metrics only) | 2 | Page count, page-1 thumbnail, text preview from the `pdf-jobs` stream |
| [migrate](db/) | none | one-off | Applies MongoDB schema and indexes, then exits |
| mongo | 27017 (internal) | 1 | Data and GridFS files |
| redis | 6379 (internal) | 1 | Rate-limit buckets, L2 cache, cache invalidation (`allkeys-lru`) |
| redis-queue | 6379 (internal) | 1 | Job stream and delayed retries (`noeviction`, persisted) |

## Run it

Requirements: **Docker with the Compose plugin**. Nothing else; Node, MongoDB,
Redis and poppler all run in containers.

```bash
cp .env.example .env                                                  # once
sed -i "s/^JWT_SECRET=.*/JWT_SECRET=$(openssl rand -hex 32)/" .env    # set a real secret
docker compose up --build
```

The API is at **http://localhost:8080**. Check it:

```bash
curl -s localhost:8080/health          # every replica, MongoDB, both Redis, workers, circuit breakers
curl -s localhost:8080/metrics/all     # counters and latency of every replica
./scripts/smoke.sh                     # 64 end-to-end checks
FAILOVER=1 ./scripts/smoke.sh          # + kills/stops replicas: worker queue, LB failover, circuit breaker (77 checks)
```

Stop with `docker compose down`. To also delete all users, PDFs and queued jobs,
use `docker compose down -v`.

### Try it by hand
```bash
# register (returns a token) and keep the token
TOKEN=$(curl -s localhost:8080/auth/register -H 'content-type: application/json' \
  -d '{"email":"me@example.com","password":"supersecret","name":"Me"}' | sed 's/.*"token":"\([^"]*\)".*/\1/')
# (already registered? use /auth/login with the same body minus "name")

# upload a PDF → 202 {id, status: "processing"}
curl -s localhost:8080/pdfs -H "authorization: Bearer $TOKEN" -F "file=@scripts/fixtures/sample.pdf"

# list: status turns "ready" about a second later, with pageCount and textPreview
curl -s localhost:8080/pdfs -H "authorization: Bearer $TOKEN"

ID=<id from the upload>
curl -s localhost:8080/pdfs/$ID/thumbnail -H "authorization: Bearer $TOKEN" -o thumb.png
curl -si localhost:8080/pdfs/$ID/file -H "authorization: Bearer $TOKEN" -H 'range: bytes=0-99' | head -12
#   → 206 Partial Content, Content-Range, X-Cache: MISS / HIT-L1 / HIT-L2, X-Served-By

curl -s -X PUT localhost:8080/pdfs/$ID/progress -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"lastPage":2}'

# load balancing: each response names the replica that served it
for i in 1 2 3 4 5 6; do curl -si localhost:8080/pdfs -H "authorization: Bearer $TOKEN" | grep -i x-served-by; done

# rate limiting: a burst of 40 parallel requests, roughly 20 get 429
seq 40 | xargs -P 20 -I{} curl -s -o /dev/null -w '%{http_code}\n' localhost:8080/pdfs \
  -H "authorization: Bearer $TOKEN" | sort | uniq -c

# trace one request through gateway → pdf-service → worker
docker compose logs --no-log-prefix | grep <X-Request-Id from a response>

# look inside the database
docker compose exec mongo mongosh synpdf --eval 'db.pdfs.find({}, {originalName:1, status:1, pageCount:1})'
```

### The app (Flutter Web)
```bash
cd flutter_app && flutter pub get
flutter run -d chrome                     # talks to http://localhost:8080
```
Release build, other platforms, server address and tests: **[flutter_app/README.md](flutter_app/README.md)**.

### Load tests (k6, runs in a container)
```bash
./loadtest/run.sh login-spike        # or: cache-hit, upload-burst, rate-limit-flood, lb-distribution, breaker-demo, all
```
See [loadtest/README.md](loadtest/README.md), the [report template](docs/load-test-report-template.md),
and the [reference results](docs/load-test-reference-results.md) from a full run.

### Unit and integration tests
Each service runs its own tests with Node's built-in test runner (Node 22+).

| Suite | Tests | Covers |
|---|---|---|
| `gateway` | 59 | **token bucket** (pure + Lua in Redis), **circuit breaker** (12), **load balancer** (strategies, health, rendezvous hashing), retries, proxy, auth, CORS, health, metrics |
| `services/auth` | 8 | register/login, validation, timing-safe login, health |
| `services/pdf` | 31 | **LRU cache** (15), Range parsing, upload/list/download/progress/delete against real MongoDB + Redis with two replicas |
| `worker` | 18 | backoff, every job outcome, poppler tools, Redis Streams consumer (sharing, XAUTOCLAIM, delayed retry) |

```bash
# tests that need MongoDB/Redis use throwaway containers on non-standard ports
docker run --rm -d --name t-mongo -p 27099:27017 mongo:7
docker run --rm -d --name t-redis -p 6399:6379 redis:7-alpine

cd gateway       && npm ci && REDIS_URL=redis://localhost:6399 npm test
cd services/auth && npm ci && npm test
cd services/pdf  && npm ci && npm test
cd worker        && npm ci && npm test      # poppler tests need pdfinfo/pdftoppm on the host, else skipped

docker stop t-mongo t-redis
```
Without those containers, the database-dependent tests are skipped rather than failed.

## API (all through the gateway)

| Method | Path | Auth | Notes |
|---|---|---|---|
| POST | `/auth/register` | no | `{email, password, name}` → 201 `{token, user}` |
| POST | `/auth/login` | no | → 200 `{token, user}`, JWT valid 1 day |
| GET | `/pdfs` | yes | `{items: [...]}`, newest first (cached) |
| POST | `/pdfs` | yes | multipart field `file`, PDF only, ≤ 50 MB → **202** `{id, status:"processing"}` |
| GET | `/pdfs/:id` | yes | metadata: `status` (processing/ready/failed), `pageCount`, `textPreview`, `lastPage`, `error` |
| GET | `/pdfs/:id/file` | yes | the PDF; supports `Range` (206/416) and `If-None-Match` (304) |
| GET | `/pdfs/:id/thumbnail` | yes | PNG of page 1 (404 `THUMBNAIL_NOT_READY` while processing) |
| PUT | `/pdfs/:id/progress` | yes | `{lastPage}`: reading position, synced across devices |
| DELETE | `/pdfs/:id` | yes | → 204; removes file, thumbnail, metadata, job and cached copies |
| GET | `/health` | no | every replica, MongoDB, both Redis instances, workers and backlog, circuit breakers, load-balancer view |
| GET | `/metrics` | no | gateway counters: requests, 429s, retries, breaker, per-replica load, latency p50/p95/p99 |
| GET | `/metrics/all` | no | the same from every replica of every service, workers included |

Errors always look like `{"error": {"code", "message", "requestId"}}`. Other users'
PDFs return 404, so their existence is not revealed. When a service is down, the
gateway answers **503 `SERVICE_UNAVAILABLE` with `Retry-After`** (circuit open or
no healthy replica).

## Configuration

All settings are environment variables; see [.env.example](.env.example) and each
service's `.env.example`. The ones you're most likely to change:

| Variable | Default | Meaning |
|---|---|---|
| `JWT_SECRET` | *(required)* | Signing key shared by gateway and auth-service |
| `RATE_LIMIT_CAPACITY` | 20 | Token bucket size (max burst) per user/IP |
| `RATE_LIMIT_REFILL_PER_SEC` | 10 | Sustained requests per second |
| `LB_STRATEGY_AUTH` / `LB_STRATEGY_PDF` | round-robin / sticky | `round-robin`, `least-connections` or `sticky` |
| `BREAKER_FAILURE_THRESHOLD` | 5 | Failures within `BREAKER_WINDOW_MS` (10 s) that open the circuit |
| `BREAKER_COOLDOWN_MS` | 10000 | How long the circuit stays open before a trial request |
| `CACHE_MAX_BYTES` | 100 MB | In-memory LRU size per pdf-service replica |
| `CACHE_MAX_ITEM_BYTES` | 20 MB | Larger PDFs are streamed instead of cached |
| `CORS_ORIGINS` | `*` | Allowed browser origins (Flutter Web) |

## Repository layout

```
gateway/          API gateway
services/auth/    auth-service
services/pdf/     pdf-service
worker/           PDF processing worker
db/               migrate-mongo migrations (schema + indexes)
flutter_app/      Flutter client (Web verified; Android/iOS/desktop configured)
loadtest/         k6 scenarios and run.sh
docs/             architecture, load-test report template and reference results
scripts/          smoke test, sample PDF generator and fixtures
```

## Roadmap

- [x] **Phase 1**: gateway (request ID, JWT, Redis token bucket, round-robin load balancing, health, CORS), auth-service, Docker Compose, architecture docs
- [x] **Phase 2**: migrate-mongo schemas, GridFS uploads and Range streaming, hand-written LRU cache with Redis L2 and cross-replica invalidation, worker ×2 on Redis Streams (retries, XAUTOCLAIM, sweeper), pdf-service ×3, request logs
- [x] **Phase 3**: circuit breaker, health-checked load balancer (round-robin, least-connections, sticky), gateway retries with backoff and jitter, `/metrics` everywhere, k6 load tests, report template and reference results
- [x] **Phase 4**: Flutter app: login/register, library with thumbnails and live status, streamed upload, viewer that resumes and syncs the reading position, 401/429/503 handling; verified on Web

## Team responsibilities

| Member | Responsibilities |
|---|---|
| *name* | *e.g. gateway, rate limiter, load balancer* |
| *name* | *e.g. auth-service, MongoDB schema* |
| *name* | *e.g. pdf-service, LRU cache* |
| *name* | *e.g. worker and queue* |
| *name* | *e.g. Flutter app, load tests and report* |
