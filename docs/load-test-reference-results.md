# Load Test: Reference Results

A complete run of every scenario on a development laptop, as an example of
filling in the [report template](load-test-report-template.md) and as a
baseline to compare against. Your numbers will differ with hardware; the
**shapes** (who wins, where it breaks) should not.

## Setup
| | |
|---|---|
| Date | 2026-11-22, branch `phase-3` |
| Machine | AMD Ryzen 5 3450U (4 cores / 8 threads), 13 GB RAM, Fedora 43, Linux 6.19 |
| Docker / k6 | Docker 29.10.0, k6 2.4.0 (container) |
| Topology | gateway ×1, auth ×3, pdf ×3, worker ×2, MongoDB, Redis cache, Redis queue: **all on the same laptop, sharing its 8 threads with k6** |
| Settings | defaults from the template (rate limit raised to 10⁶ except for the flood) |

## Summary
| Scenario | Requests | Throughput | p50 / p95 / p99 (ms) | Result |
|---|---|---|---|---|
| login-spike (peak 60/s) | 1,644 | 31.9 req/s avg | 177 / 632 / 773 | 100% logins OK; even split 548/548/548 |
| cache-hit (sticky) | 17,380 | 510 req/s | 31 / 53 / 71 | hit rate 99.5% cold → 100% warm |
| cache **pressure**, sticky | 14,584 | **348 req/s** | 59 / **87** / 104 | **99.8% hits, 0 evictions** |
| cache **pressure**, round-robin | 8,888 | 210 req/s | 97 / 159 / 222 | 50.8% hits, 8,880 evictions |
| upload-burst (150) | 1,976 | 48 req/s | 32 / 138 / 551 | backlog max 49; all 150 ready, p50 3.6 s |
| rate-limit-flood | 2,044 | 101 req/s | 2.2 / 4.3 / 6.0 | 10.84 req/s allowed (theory 11); neighbour 0×429 |
| lb-distribution + kill | 10,037 | 237 req/s | 12 / 131 / 194 | **0 errors** with a replica killed mid-run (2 retries) |
| breaker-demo | 1,256 | 20 req/s | 3.4 / 9.7 / 82 | OPEN ~1 s after stop; 599 fast 503s; CLOSED after restart |

## Findings

### 1. Login capacity and an overload cascade we fixed
Logins are CPU-bound: bcrypt cost 10 takes about 75 ms of CPU per login. A
closed-loop test (60 concurrent users) measured the ceiling at **about 68
logins/s** on this laptop.

The first spike test, at **150 logins/s with the pure-JavaScript `bcryptjs`**, collapsed:
- Hashing ran on Node's event loop, so busy auth replicas could not answer
  `/health` within 1 s.
- The load balancer took them out of rotation, which pushed the remaining
  traffic onto the survivors (split 348/223/161 instead of even).
- Timeouts (504) then opened the auth circuit breaker, which shed 2,728
  requests. **Only 20% of logins succeeded.**

After switching to native **`bcrypt`**, which hashes on libuv's thread pool
and leaves the event loop free:
- At 150/s: **100% of logins succeed** and the split is exactly 628/628/628.
  Latency is high (p50 6.5 s) because demand is about 2× capacity, but
  nothing cascades.
- At 60/s (default): p95 637 ms, 100% success.

Lesson: CPU-heavy work on the event loop turns overload into health-check
failures, and health-based load balancing then amplifies them.

### 2. Rate limiting matches the token-bucket maths
Capacity 20, refill 10/s, over 20 s gives (20 + 10·20) / 20 = **11 req/s
allowed**. Measured: **10.84 req/s** (219 allowed, 1,782 rejected). All 429s
carried `Retry-After`. A second user at 2 req/s got **0** 429s: the buckets
are per user, and the Lua script keeps each bucket atomic.

### 3. Cache: sticky routing matters once the cache is under pressure
- **Small working set** (10 PDFs of 1.2 KB): sticky and round-robin both reach
  about 99.8%. Round-robin only shows 3× the misses (31 vs 10), because each
  replica warms its own LRU separately.
- **Working set larger than one replica's LRU** (30 users × 300 KB = 9 MB vs
  4 MB per replica):

| | sticky | round-robin |
|---|---|---|
| hit rate (client view) | **99.8%** | 50.8% |
| L1 hit rate (server view) | **99.5%** | 41.7% |
| evictions | **0** | 8,880 |
| throughput | **348 req/s** | 210 req/s |
| p95 | **87 ms** | 159 ms |

With sticky routing each replica only holds its own third of the users (about
3 MB, which fits). Round-robin makes every replica try to hold all 9 MB, so
the LRU evicts constantly. Redis (L2) then serves 98.7% of the L1 misses,
which keeps round-robin working but slower: an L2 read and JSON
deserialisation instead of a memory hit.

### 4. Queueing absorbs an upload burst
150 uploads from 50 users at once: every upload was **accepted in p50 83 ms**
(202, the file is stored and the job queued). The Redis Stream backlog peaked
at **49 jobs**. Two workers drained it at about 10 jobs/s (74 + 76, ~200 ms
each), and every PDF reached `ready` within **4.5 s**. Users never wait for
processing; it just finishes a few seconds later.

### 5. Load balancing and failover
- auth (round-robin): exactly even (318/317/317).
- pdf (sticky, 30 users): uneven by design. A user stays on one replica, and
  30 users is too few for an even hash spread.
- Killing a pdf replica mid-run: **0 of 10,037 requests failed**. The 2
  requests that hit the dead replica were retried on another one; passive
  health removed it at once, and it rejoined after restart.

### 6. Circuit breaker
Timeline (pdf-service stopped at 15 s, started at 35 s):
- **CLOSED**: 200s, p50 4.2 ms.
- About **1 s** after the stop: 5 failures → **OPEN**. **599 requests** were
  answered 503 in **p50 2.4 ms** without contacting pdf-service.
- Each 10 s cooldown → HALF_OPEN trial → still down → OPEN again (3 opens in
  total).
- After the restart the next trial succeeded → **CLOSED** at about 46 s.

Without the breaker, each of those requests would have gone through retries
and DNS/connection errors to a dead service, tying up gateway sockets.

## Raw files
`./loadtest/run.sh all` regenerates everything into `loadtest/results/`
(git-ignored): `<scenario>-summary.json` (k6) and `<scenario>-server.json`
(per-replica counters).
