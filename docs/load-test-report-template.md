# Load Test Report: SYNpdf

> Template. Run the scenarios with `./loadtest/run.sh <scenario>` (see
> [loadtest/README.md](../loadtest/README.md)) and copy the numbers from the
> printed summaries or `loadtest/results/*.json`. Replace every `…`.
> [load-test-reference-results.md](load-test-reference-results.md) has a filled example.

## 1. Setup

| | |
|---|---|
| Date / commit | … / `git rev-parse --short HEAD` |
| Machine | … (CPU model, cores, RAM, OS) |
| Docker | `docker version --format '{{.Server.Version}}'` |
| k6 | 2.4.0 (container `grafana/k6:2.4.0` on the compose network) |
| Topology | gateway ×1, auth-service ×3, pdf-service ×3, worker ×2, MongoDB ×1, Redis (cache) ×1, Redis (queue) ×1 |
| Load balancing | auth: round-robin; pdf: sticky by user (unless stated) |
| Rate limit | 20 tokens, 10/s refill per user (raised to 10⁶ for every scenario except the flood; all k6 traffic shares one IP) |
| Circuit breaker | opens after 5 failures in 10 s, 10 s cooldown, 1 half-open trial |
| LRU cache | 100 MB per pdf-service replica, 20 MB per item (unless stated) |
| Retries | GET/HEAD: up to 2 retries on another replica, 50 ms base backoff with jitter |

Note anything else running on the machine; k6 and the system share the same CPUs.

## 2. Throughput

| Scenario | Requests | Duration | Throughput (req/s) | Errors |
|---|---|---|---|---|
| login-spike (peak …/s) | … | … | … | … |
| cache-hit | … | … | … | … |
| upload-burst (… uploads) | … | … | … | … |
| rate-limit-flood | … | … | … | (429s expected) |
| lb-distribution | … | … | … | … |
| breaker-demo | … | … | … | (503s expected) |

Maximum sustainable login rate (latency still < 1 s): **… logins/s**. How it was found: …

## 3. Latency (p50 / p95 / p99, ms)

| Scenario / endpoint | p50 | p95 | p99 | max |
|---|---|---|---|---|
| POST /auth/login at peak | … | … | … | … |
| POST /auth/login, overload (`PEAK=…`) | … | … | … | … |
| GET /pdfs/:id/file (cached) | … | … | … | … |
| POST /pdfs (upload accepted, 202) | … | … | … | … |
| Upload → `ready` (incl. queue wait) | … | … | … | … |
| 503 from the open breaker | … | … | … | … |

What dominates each latency: …

## 4. Rate limiting (429)

| | Value |
|---|---|
| Flooder: sent req/s | … |
| Flooder: allowed / rejected (429) | … / … |
| Flooder: allowed req/s (theory: (capacity + refill·t) / t = …) | … |
| 429s carrying `Retry-After` | …% |
| Neighbour user: allowed / rejected | … / … |

Explain: why the allowed rate matches the token-bucket maths, and why the
neighbour is unaffected (a bucket per user, atomic Lua script in Redis).

## 5. Cache hit rate before / after

| Run | Hit rate cold (first 5 s) | Hit rate warm | L1 hits | L2 hits | Misses | Evictions | Throughput | p95 |
|---|---|---|---|---|---|---|---|---|
| Default (10 small PDFs), sticky | … | … | … | … | … | … | … | … |
| Default, round-robin | … | … | … | … | … | … | … | … |
| **Pressure** (9 MB vs 4 MB LRU), sticky | … | … | … | … | … | … | … | … |
| **Pressure**, round-robin | … | … | … | … | … | … | … | … |

Discussion: why cold → warm; why every replica misses once with round-robin;
why sticky routing multiplies the effective cache size under pressure; what
L2 (Redis) contributes.

## 6. Queueing (upload burst)

| | Value |
|---|---|
| Uploads | … |
| Upload accepted (202) p50 / p95 | … / … ms |
| Max queue backlog | … |
| Time to `ready` p50 / p95 / max | … / … / … ms |
| Jobs per worker | … / … |
| With 1 worker instead of 2: max backlog / time to ready p95 | … / … |

## 7. Load balancing and failover

| | Replica 1 | Replica 2 | Replica 3 |
|---|---|---|---|
| auth-service requests (round-robin) | … | … | … |
| pdf-service requests (sticky) | … | … | … |

Killing one pdf-service replica mid-run (`KILL=1`): errors …, gateway retries …,
time until traffic left the dead replica …, rejoin after restart ….

## 8. Circuit breaker behaviour

Timeline from `breaker-demo` (k6 console + `docker compose logs gateway | grep breaker.state_change`):

| Time | Event | Breaker state | Client sees |
|---|---|---|---|
| 0 s | steady traffic | CLOSED | 200, p50 … ms |
| 15 s | `docker compose stop pdf-service` | → OPEN after … s | 503, p50 … ms |
| … | half-open trial while still down | OPEN again | 503 |
| 35 s | `docker compose start pdf-service` | | |
| … s | trial succeeds | → CLOSED | 200 |

Requests answered fast by the open breaker: …. Times opened: ….
What would have happened without the breaker: …

## 9. Conclusions

- Bottlenecks found and fixes made: …
- What scaled linearly with replicas, and what did not: …
- What we would change for production (separate machines, more workers, autoscaling on queue length, …): …
