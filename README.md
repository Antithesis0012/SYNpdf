# SYNpdf: Cloud Sync PDF Viewer

Upload your PDFs once, read them on any device, and continue where you left off.
A university group project on **distributed backend systems**: microservices
behind an API gateway, with a hand-written rate limiter, load balancer, LRU
cache and circuit breaker, an async worker queue on Redis Streams, and a
Flutter client.

> **Current status: Phase 2.** Gateway, auth, the real pdf-service (GridFS,
> two-level cache), the worker queue and MongoDB migrations are done and
> verified with `docker compose`. See [Roadmap](#roadmap).

## Architecture

```mermaid
flowchart LR
    app[Flutter app] -- HTTP + JWT --> gw[API Gateway :8080]
    gw -- token bucket --> redis[(redis<br/>cache · rate limits)]
    gw -- round-robin --> auth[auth-service ×3]
    gw -- round-robin --> pdf[pdf-service ×3<br/>in-memory LRU]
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
| [gateway](gateway/) | **8080 (only public port)** | 1 | Request IDs, JWT verification, token-bucket rate limiting, load balancing, routing, health |
| [auth-service](services/auth/) | 4001 (internal) | 3 | Register and login, bcrypt, JWT |
| [pdf-service](services/pdf/) | 4002 (internal) | 3 | Upload to GridFS, list, Range streaming, thumbnails, progress, delete; LRU + Redis cache |
| [worker](worker/) | none | 2 | Page count, page-1 thumbnail, text preview from the `pdf-jobs` stream |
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
curl -s localhost:8080/health          # every replica, MongoDB, both Redis instances, workers
./scripts/smoke.sh                     # 59 end-to-end checks
FAILOVER=1 ./scripts/smoke.sh          # + stops/starts the workers and pdf-service (66 checks)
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

### Unit and integration tests
Each service runs its own tests with Node's built-in test runner (Node 22+).

| Suite | Tests | Covers |
|---|---|---|
| `gateway` | 31 | token bucket (pure + Lua in Redis), load balancer, proxy, auth, CORS, health |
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
| GET | `/health` | no | every replica, MongoDB, both Redis instances, workers and backlog (circuit breakers in Phase 3) |

Errors always look like `{"error": {"code", "message", "requestId"}}`. Other users'
PDFs return 404, so their existence is not revealed.

## Configuration

All settings are environment variables; see [.env.example](.env.example) and each
service's `.env.example`. The ones you're most likely to change:

| Variable | Default | Meaning |
|---|---|---|
| `JWT_SECRET` | *(required)* | Signing key shared by gateway and auth-service |
| `RATE_LIMIT_CAPACITY` | 20 | Token bucket size (max burst) per user/IP |
| `RATE_LIMIT_REFILL_PER_SEC` | 10 | Sustained requests per second |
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
flutter_app/      Flutter client (Phase 4)
loadtest/         k6 scripts (Phase 3)
docs/             architecture and report templates
scripts/          smoke test, sample PDF generator and fixtures
```

## Roadmap

- [x] **Phase 1**: gateway (request ID, JWT, Redis token bucket, round-robin load balancing, health, CORS), auth-service, Docker Compose, architecture docs
- [x] **Phase 2**: migrate-mongo schemas, GridFS uploads and Range streaming, hand-written LRU cache with Redis L2 and cross-replica invalidation, worker ×2 on Redis Streams (retries, XAUTOCLAIM, sweeper), pdf-service ×3, request logs
- [ ] **Phase 3**: circuit breaker, health-checked load balancer (least-connections, sticky), gateway retries with backoff, `/metrics`, k6 load tests and report
- [ ] **Phase 4**: Flutter app (Android, iOS, Web, Desktop)

## Team responsibilities

| Member | Responsibilities |
|---|---|
| *name* | *e.g. gateway, rate limiter, load balancer* |
| *name* | *e.g. auth-service, MongoDB schema* |
| *name* | *e.g. pdf-service, LRU cache* |
| *name* | *e.g. worker and queue* |
| *name* | *e.g. Flutter app, load tests and report* |
