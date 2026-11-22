# pdf-service

> **Phase 1: mock.** It has the final API (paths, status codes, JSON fields) so the
> gateway and Flutter app can be built against it, but it keeps metadata in memory
> and throws away uploaded bytes. `/file` and `/thumbnail` return 501.
> Phase 2 replaces it with GridFS, the LRU cache and the worker queue.

Identity comes from the `X-User-Id` header set by the gateway. Every route
checks `ownerId`, and another user's PDF returns 404, not 403.

Because state is in memory, this mock must run as **1 replica**. Phase 2 scales it to 3.

**Test:** `npm test`. Configuration: [.env.example](.env.example).
