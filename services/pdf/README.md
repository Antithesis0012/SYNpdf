# pdf-service

Upload, list, view and sync reading progress. Runs as **3 replicas**. All state
lives in MongoDB, GridFS and Redis, except each replica's in-memory cache.

Identity comes from `X-User-Id`, which only the gateway sets (after verifying
the JWT). Every query is scoped by `ownerId`, and another user's PDF returns
404, not 403.

| Route | Notes |
|---|---|
| `GET /pdfs` | the caller's PDFs, newest first (cached) |
| `POST /pdfs` | multipart field `file`. Streamed into GridFS, first bytes must be `%PDF-`, ≤ 50 MB. Returns **202** and enqueues a job. |
| `GET /pdfs/:id` | metadata and status (cached) |
| `GET /pdfs/:id/file` | the bytes. `Range` gives 206 (416 if unsatisfiable); `ETag`/`If-None-Match` gives 304. Files ≤ 20 MB come from the LRU, larger ones are streamed from GridFS. |
| `GET /pdfs/:id/thumbnail` | PNG of page 1; 404 `THUMBNAIL_NOT_READY` until the worker is done |
| `PUT /pdfs/:id/progress` | `{lastPage}`, 1..pageCount |
| `DELETE /pdfs/:id` | metadata, GridFS file, thumbnail, job, and every cached copy |
| `GET /health` | MongoDB, both Redis instances, queue backlog, active workers, cache stats |

## Code map
| File | What it does |
|---|---|
| `src/cache/lruCache.js` | **Hand-written LRU**: `Map` + doubly linked list, bounded by total bytes and per-item size, optional TTL, hit/miss/eviction counters |
| `src/cache/tieredCache.js` | L1 (LRU) → L2 (Redis) → loader; single-flight; invalidation via Redis pub/sub so every replica drops stale entries |
| `src/cache/keys.js` | Cache keys, always prefixed with the user ID |
| `src/upload.js` | Streaming multipart → GridFS with magic-byte check, size limit and cleanup |
| `src/range.js` | HTTP `Range` header parser |
| `src/store.js` | MongoDB/GridFS access, always scoped by owner |
| `src/queue.js` | `XADD` to the `pdf-jobs` stream; backlog and worker liveness for `/health` |
| `src/requestLog.js` | Batched writes to `request_logs` (7-day TTL) |

Responses include `X-Cache: HIT-L1 | HIT-L2 | MISS` and `X-Served-By`.

**Test:** `npm test`. The 15 LRU and 5 Range tests always run. The 11
integration tests run against real MongoDB and Redis if they're reachable (see
the comment at the top of `test/integration.test.js`), and start **two app
replicas** to test cache invalidation between them.
Configuration: [.env.example](.env.example).
