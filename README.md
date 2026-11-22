# SYNpdf: Cloud Sync PDF Viewer

Upload your PDFs once, read them on any device, and continue where you left off.
A university group project on **distributed backend systems**: microservices
behind an API gateway, with a hand-written rate limiter, load balancer, LRU
cache and circuit breaker, an async worker queue on Redis Streams, and a
Flutter client.

> **Current status: Phase 1.** Gateway, auth-service and a mock pdf-service are
> done and verified with `docker compose`. See [Roadmap](#roadmap).

## Architecture

```mermaid
flowchart LR
    app[Flutter app] -- HTTP + JWT --> gw[API Gateway :8080]
    gw -- token bucket --> redis[(Redis)]
    gw -- round-robin --> auth[auth-service ×3]
    gw --> pdf[pdf-service]
    auth --> mongo[(MongoDB)]
    pdf --> mongo
    pdf -. "XADD (Phase 2)" .-> redis
    redis -. "XREADGROUP (Phase 2)" .-> worker[worker ×2]
    worker -.-> mongo
```

Details, sequence diagrams and design trade-offs: **[docs/architecture.md](docs/architecture.md)**.

| Service | Port | Responsibility |
|---|---|---|
| [gateway](gateway/) | **8080 (only public port)** | Request IDs, JWT verification, token-bucket rate limiting, load balancing, routing, health |
| [auth-service](services/auth/) | 4001 (internal) | Register and login, bcrypt, JWT. 3 replicas. |
| [pdf-service](services/pdf/) | 4002 (internal) | PDFs and reading progress. *Mock in Phase 1.* |
| worker | none | *(Phase 2)* PDF processing from the job queue |
| mongo | 27017 (internal) | Data and GridFS |
| redis | 6379 (internal) | Rate-limit buckets, L2 cache, job stream |

## Run it

Requirements: **Docker with the Compose plugin**. Nothing else; Node, Mongo and
Redis all run in containers.

```bash
cp .env.example .env                                   # once
sed -i "s/^JWT_SECRET=.*/JWT_SECRET=$(openssl rand -hex 32)/" .env   # set a real secret
docker compose up --build
```

The API is at **http://localhost:8080**. Check it:

```bash
curl -s localhost:8080/health            # every service, replica, Mongo and Redis
./scripts/smoke.sh                       # 31 end-to-end checks
FAILOVER=1 ./scripts/smoke.sh            # + stops/starts pdf-service (34 checks)
```

Stop with `docker compose down`, or `docker compose down -v` to also delete the database.

### Try it by hand
```bash
# register (returns a token)
curl -s localhost:8080/auth/register -H 'content-type: application/json' \
  -d '{"email":"me@example.com","password":"supersecret","name":"Me"}'

TOKEN=$(curl -s localhost:8080/auth/login -H 'content-type: application/json' \
  -d '{"email":"me@example.com","password":"supersecret"}' | sed 's/.*"token":"\([^"]*\)".*/\1/')

curl -si localhost:8080/pdfs -H "authorization: Bearer $TOKEN"   # note X-Served-By, X-RateLimit-Remaining

# see load balancing: each line comes from a different replica
for i in 1 2 3 4 5 6; do curl -si -X POST localhost:8080/auth/login -d '{}' | grep -i x-served-by; done

# see rate limiting: a burst of 40 parallel requests, roughly 20 get 429
seq 40 | xargs -P 20 -I{} curl -s -o /dev/null -w '%{http_code}\n' localhost:8080/pdfs \
  -H "authorization: Bearer $TOKEN" | sort | uniq -c

# trace one request through every service
docker compose logs --no-log-prefix | grep <X-Request-Id from a response>
```

### Unit tests
Each service runs its own tests with Node's built-in test runner (Node 22+):

```bash
cd gateway && npm ci && npm test        # token bucket, load balancer, proxy/auth/CORS/health
cd services/auth && npm ci && npm test
cd services/pdf && npm ci && npm test
```

The gateway's token-bucket tests also run the real Lua script against Redis
when one is reachable (`docker compose up -d redis` publishes nothing, so use
`docker run --rm -d -p 6379:6379 redis:7-alpine`). Otherwise those three tests
are skipped.

## API (all through the gateway)

| Method | Path | Auth | Status | Notes |
|---|---|---|---|---|
| POST | `/auth/register` | no | ✅ | `{email, password, name}` → 201 `{token, user}` |
| POST | `/auth/login` | no | ✅ | → 200 `{token, user}`, JWT valid 1 day |
| GET | `/pdfs` | yes | ✅ mock | `{items: [...]}` |
| POST | `/pdfs` | yes | ✅ mock | multipart, PDF only, ≤50 MB → **202** `{id, status:"processing"}` |
| GET | `/pdfs/:id` | yes | ✅ mock | metadata and status |
| GET | `/pdfs/:id/file` | yes | Phase 2 | PDF stream with `Range` support |
| GET | `/pdfs/:id/thumbnail` | yes | Phase 2 | PNG of page 1 |
| PUT | `/pdfs/:id/progress` | yes | ✅ mock | `{lastPage}` |
| DELETE | `/pdfs/:id` | yes | ✅ mock | → 204 |
| GET | `/health` | no | ✅ | every service, replica, Mongo and Redis (circuit breakers in Phase 3) |

Errors always look like `{"error": {"code", "message", "requestId"}}`.

## Configuration

All settings are environment variables; see [.env.example](.env.example) and each
service's `.env.example`. The ones you're most likely to change:

| Variable | Default | Meaning |
|---|---|---|
| `JWT_SECRET` | *(required)* | Signing key shared by gateway and auth-service |
| `RATE_LIMIT_CAPACITY` | 20 | Token bucket size (max burst) per user/IP |
| `RATE_LIMIT_REFILL_PER_SEC` | 10 | Sustained requests per second |
| `CORS_ORIGINS` | `*` | Allowed browser origins (Flutter Web) |

## Repository layout

```
gateway/          API gateway
services/auth/    auth-service
services/pdf/     pdf-service
worker/           PDF processing worker (Phase 2)
flutter_app/      Flutter client (Phase 4)
loadtest/         k6 scripts (Phase 3)
docs/             architecture and report templates
scripts/          smoke test
```

## Roadmap

- [x] **Phase 1**: gateway (request ID, JWT, Redis token bucket, round-robin load balancing, health, CORS), auth-service, mock pdf-service, Docker Compose, architecture docs
- [ ] **Phase 2**: migrate-mongo schemas, GridFS uploads and Range streaming, hand-written LRU cache with Redis L2, worker ×2 on Redis Streams, pdf-service ×3
- [ ] **Phase 3**: circuit breaker, health-checked load balancer (least-connections, sticky), retries with backoff, `/metrics`, k6 load tests and report
- [ ] **Phase 4**: Flutter app (Android, iOS, Web, Desktop)

## Team responsibilities

| Member | Responsibilities |
|---|---|
| *name* | *e.g. gateway, rate limiter, load balancer* |
| *name* | *e.g. auth-service, MongoDB schema* |
| *name* | *e.g. pdf-service, LRU cache, worker* |
| *name* | *e.g. Flutter app* |
| *name* | *e.g. load tests and report* |
