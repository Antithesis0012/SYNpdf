# Load tests (k6)

Six scenarios, each demonstrating one distributed-systems mechanism. k6 runs
**in a container** on the compose network, so nothing needs installing beyond
Docker.

```bash
docker compose up --build -d --wait       # the stack must be running
./loadtest/run.sh <scenario>              # one scenario
./loadtest/run.sh all                     # all six, ~6 minutes
```

| Scenario | Shows | Default load | Runtime |
|---|---|---|---|
| `login-spike` | auth replicas sharing a CPU-heavy spike (round-robin); where latency climbs | 5 → **60 logins/s** → 5 | 50 s |
| `cache-hit` | LRU hit rate cold → warm, per cache layer | 20 VUs re-opening 10 PDFs | 35 s |
| `upload-burst` | async queueing: 202 at once, backlog builds, 2 workers drain it | **150 uploads** from 50 VUs | ~40 s |
| `rate-limit-flood` | token bucket: one user at 100 req/s → 429s; a neighbour is unaffected | 100 + 2 req/s, **real limits** | 20 s |
| `lb-distribution` | per-replica split (auth round-robin, pdf sticky) | 30 users browsing | 40 s |
| `breaker-demo` | circuit breaker CLOSED → OPEN → CLOSED as pdf-service dies and returns | 20 req/s | 60 s |

## What run.sh does
For every scenario:
1. **Prepares** the stack:
   - Raises the gateway rate limit for every scenario except `rate-limit-flood`. All k6 traffic comes from one container IP, so the limiter would otherwise turn every test into a 429 test.
   - For `cache-hit`, recreates pdf-service and flushes the cache Redis, so the test starts cold.
2. Saves `GET /metrics/all` → `results/<scenario>-metrics-before.json`.
3. Runs k6 → prints a summary and writes `results/<scenario>-summary.json`.
4. Saves `/metrics/all` again and prints the **server-side view**: requests per replica, 429s, retries, breaker activity, cache hit rate per layer, jobs per worker. It is saved as `results/<scenario>-server.json`.
5. Restores the normal gateway (and pdf-service) settings, even if you press Ctrl-C.

`results/` is git-ignored. Copy the numbers you need into the report.

## Variations worth running for the report

```bash
# Overload: ~2x login capacity, so latency climbs and requests queue
PEAK=150 ./loadtest/run.sh login-spike

# Cache under pressure: 30 users × 300 KB PDFs = 9 MB vs a 4 MB LRU per replica.
# Sticky routing gives each replica a third of the users; round-robin makes
# every replica cache everything.
PDF=large USERS=30 VUS=30 CACHE_MAX_BYTES=4194304 LB_STRATEGY_PDF=sticky      ./loadtest/run.sh cache-hit
PDF=large USERS=30 VUS=30 CACHE_MAX_BYTES=4194304 LB_STRATEGY_PDF=round-robin ./loadtest/run.sh cache-hit

# Kill a pdf-service replica mid-run (at 10 s, restarted at 25 s): errors should stay ~0
KILL=1 ./loadtest/run.sh lb-distribution

# Fewer workers → a longer queue
docker compose up -d --scale worker=1 && ./loadtest/run.sh upload-burst && docker compose up -d --scale worker=2
```

Other knobs: `USERS`, `VUS`, `DURATION` (e.g. `60s`), `UPLOADS`, `RATE` (flood req/s).

## Manual demos (for a live presentation)

**Circuit breaker.** `breaker-demo` does this automatically. To do it by hand
while it runs, use two terminals:
```bash
# terminal 1: steady traffic for 60 s
./loadtest/run.sh breaker-demo
# terminal 2: watch the breaker
watch -n1 "curl -s localhost:8080/health | grep -o '\"pdf-service\":{\"state\":\"[A-Z_]*\"'"
```
At 15 s `run.sh` runs `docker compose stop pdf-service`. Within about 1 s
(5 failures) the breaker shows **OPEN**, and the gateway answers 503 in about
2 ms with `Retry-After`. At 35 s it runs `docker compose start pdf-service`.
After the 10 s cooldown, one **HALF_OPEN** trial succeeds and the breaker
returns to **CLOSED**.

**Load-balancer failover**
```bash
KILL=1 ./loadtest/run.sh lb-distribution
docker compose logs -f gateway | grep -E 'lb.instance_(down|up)|proxy.retry'
```

**Live numbers during any test**
```bash
watch -n1 'curl -s localhost:8080/metrics | head -c 600'
curl -s localhost:8080/metrics/all | less     # every replica, incl. workers
```

## Files
```
run.sh                 orchestration (see above)
lib/common.js          shared k6 helpers and the summary format
lib/server-delta.js    before/after /metrics/all comparison
*.js                   one file per scenario; each header explains it
results/               output (git-ignored)
```
Fill in [docs/load-test-report-template.md](../docs/load-test-report-template.md).
Numbers from a reference run are in [docs/load-test-reference-results.md](../docs/load-test-reference-results.md).
