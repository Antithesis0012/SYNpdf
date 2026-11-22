# worker

Processes uploaded PDFs. Runs as **2 replicas** in one Redis Streams consumer
group (`pdf-workers` on stream `pdf-jobs`, in the `redis-queue` instance), so
each job is handled by exactly one worker.

For each job it:
1. downloads the PDF from GridFS to a temp file,
2. `pdfinfo` gives the page count,
3. `pdftoppm` renders page 1 to a PNG thumbnail (longer side 400 px),
4. `pdftotext` extracts a text preview of pages 1–3 (≤ 1000 characters),
5. saves the thumbnail to GridFS and sets the PDF `ready`,
6. invalidates pdf-service's caches (Redis `DEL` plus pub/sub), then `XACK`s and `XDEL`s the message.

## Reliability
| Mechanism | What it handles |
|---|---|
| ACK after processing | worker crashes mid-job: the message stays pending, not lost |
| `XAUTOCLAIM` every 15 s (idle > 2 min) | takes over jobs from dead workers |
| Retry: up to **3** retries with exponential backoff and jitter | transient errors (timeouts, DB hiccups) |
| Delayed set + atomic Lua mover | waiting retries don't occupy a worker |
| Permanent-error detection | corrupt or encrypted PDFs fail at once (no pointless retries) |
| `jobs.attempts` in MongoDB | crash loops are counted too, then failed |
| Status-guarded writes | duplicate deliveries or deletes mid-job are harmless |
| Sweeper (one worker at a time, `SET NX` lock) | jobs whose `XADD` failed at upload time |
| Heartbeat file + Docker healthcheck | a hung consume loop turns the container unhealthy |

The image installs `poppler-utils` plus `font-liberation`. Alpine ships no
fonts, and without them text in non-embedded fonts renders blank in
thumbnails.

**Test:** `npm test` (18 tests). The processor runs with fakes; the poppler tests
need `pdfinfo` on the host; the stream consumer tests need Redis on
`localhost:6399`. Each group is skipped if its dependency is missing.
Configuration: [.env.example](.env.example).
