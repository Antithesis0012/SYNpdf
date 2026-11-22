# db: MongoDB migrations

The schema lives here, applied with [migrate-mongo](https://github.com/seppevs/migrate-mongo).
In Docker, the one-off `migrate` service runs `migrate-mongo up` and exits.
auth-service, pdf-service and worker only start after it succeeds, so they
always run against the current schema.

| Collection | Validator highlights | Indexes |
|---|---|---|
| `users` | email pattern, bcrypt hash, name 1–100 | `email_unique` |
| `pdfs` | `ownerId`, status ∈ processing/ready/failed, size ≤ 50 MB, lastPage ≥ 1 | `owner_created` (list), `status_updated` |
| `jobs` | status ∈ pending_enqueue/queued/processing/retry_scheduled/done/failed, attempts | `pdf_type_unique`, `status_updated` (sweeper) |
| `request_logs` | requestId, method, path, status, latencyMs, cacheHit | `ttl_7d` (**auto-deleted after 7 days**), `request_id` |

Every collection uses `additionalProperties: false`, so MongoDB itself rejects unknown fields.
File bytes are stored in two GridFS buckets: `pdf_files` (collections `pdf_files.files` and
`pdf_files.chunks`) and `thumbnails`.

```bash
docker compose run --rm migrate                                   # apply (also runs on every `up`)
docker compose run --rm migrate npx migrate-mongo status
docker compose run --rm migrate npx migrate-mongo down            # removes validators/indexes, keeps data
```

To add a change: create `migrations/<YYYYMMDDHHMMSS>-<name>.js` exporting `up(db)` and `down(db)`.
Never edit a migration that has already been applied; add a new one.
