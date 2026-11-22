#!/usr/bin/env bash
# Run a k6 load-test scenario against the running docker compose stack.
#
#   ./loadtest/run.sh <scenario>      login-spike | cache-hit | upload-burst |
#                                     rate-limit-flood | lb-distribution | breaker-demo | all
#
# k6 runs in the grafana/k6 container on the compose network, so nothing needs
# installing. For each scenario this script:
#   1. prepares the stack (see below),
#   2. saves GET /metrics/all          → results/<scenario>-metrics-before.json
#   3. runs k6                         → results/<scenario>-summary.json
#   4. saves GET /metrics/all again    → results/<scenario>-metrics-after.json
#   5. prints the server-side delta    → results/<scenario>-server.json
#   6. restores the normal gateway settings.
#
# All k6 traffic comes from one container IP, and most scenarios use few
# users, so the rate limiter would turn them into 429 tests. Every scenario
# except rate-limit-flood therefore runs with the limit raised (stated in
# the results). rate-limit-flood runs with the real limits.
#
# Optional env: PEAK USERS VUS DURATION UPLOADS RATE KILL=1 PDF=large CACHE_MAX_BYTES=<bytes>
#               LB_STRATEGY_PDF=round-robin|sticky|least-connections
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
K6_IMAGE="grafana/k6:2.4.0"
NETWORK="synpdf_default"
RESULTS="$ROOT/loadtest/results"
mkdir -p "$RESULTS"

log() { printf '\033[36m[run.sh]\033[0m %s\n' "$*"; }

wait_for_gateway() {
  for _ in $(seq 1 90); do
    curl -sf -o /dev/null localhost:8080/health && return 0
    sleep 1
  done
  echo "stack is not healthy (curl localhost:8080/health)"; exit 1
}

# Recreate only the gateway with the given rate limits (other env, e.g.
# LB_STRATEGY_PDF, is passed through from this shell by docker compose).
gateway_limits() {
  if [ "$1" = high ]; then
    export RATE_LIMIT_CAPACITY=1000000 RATE_LIMIT_REFILL_PER_SEC=1000000
  else
    unset RATE_LIMIT_CAPACITY RATE_LIMIT_REFILL_PER_SEC
  fi
  docker compose up -d --no-deps --wait gateway >/dev/null 2>&1
  wait_for_gateway
}

restore() {
  unset RATE_LIMIT_CAPACITY RATE_LIMIT_REFILL_PER_SEC LB_STRATEGY_PDF
  docker compose up -d --no-deps --wait gateway >/dev/null 2>&1 || true
  if [ -n "${RESTORE_PDF_SERVICE:-}" ]; then
    unset CACHE_MAX_BYTES
    docker compose up -d --no-deps --wait pdf-service >/dev/null 2>&1 || true
  fi
}
trap restore EXIT

run_k6() {
  local name="$1"
  curl -s localhost:8080/metrics/all > "$RESULTS/$name-metrics-before.json"
  docker run --rm -i --network "$NETWORK" --user "$(id -u):$(id -g)" \
    -v "$ROOT":/work -w /work/loadtest \
    -e BASE_URL=http://gateway:8080 -e RUN_ID="$(date +%s)" \
    -e PEAK -e USERS -e VUS -e DURATION -e UPLOADS -e RATE -e KILL -e MONITOR -e LB_STRATEGY_PDF -e PDF -e CACHE_MAX_BYTES \
    "$K6_IMAGE" run --quiet "$name.js" || log "k6 reported failed thresholds (see above); continuing"
  sleep 1
  curl -s localhost:8080/metrics/all > "$RESULTS/$name-metrics-after.json"
  docker run --rm -v "$ROOT":/work node:22-alpine node /work/loadtest/lib/server-delta.js "$name"
}

scenario() {
  local name="$1"
  log "=== $name ==="
  wait_for_gateway
  case "$name" in
    rate-limit-flood)
      gateway_limits default
      run_k6 "$name" ;;

    cache-hit)
      gateway_limits high
      log "cold start: recreating pdf-service (empties every in-memory LRU) and flushing the cache Redis"
      [ -n "${CACHE_MAX_BYTES:-}" ] && { export CACHE_MAX_BYTES; RESTORE_PDF_SERVICE=1; log "LRU size per replica: $CACHE_MAX_BYTES bytes"; }
      docker compose up -d --no-deps --wait --force-recreate pdf-service >/dev/null 2>&1
      docker compose exec -T redis redis-cli FLUSHALL >/dev/null
      wait_for_gateway; sleep 3
      log "pdf-service load balancing: ${LB_STRATEGY_PDF:-sticky}"
      run_k6 "$name" ;;

    breaker-demo)
      gateway_limits high
      ( sleep 15; log "stopping pdf-service (all replicas)"; docker compose stop pdf-service >/dev/null 2>&1
        sleep 20; log "starting pdf-service again"; docker compose start pdf-service >/dev/null 2>&1 ) &
      run_k6 "$name"
      wait ;;

    lb-distribution)
      gateway_limits high
      if [ "${KILL:-0}" = 1 ]; then
        ( sleep 10; log "killing synpdf-pdf-service-2"; docker kill synpdf-pdf-service-2 >/dev/null 2>&1
          sleep 15; log "restarting synpdf-pdf-service-2"; docker start synpdf-pdf-service-2 >/dev/null 2>&1 ) &
      fi
      run_k6 "$name"
      wait ;;

    login-spike|upload-burst)
      gateway_limits high
      run_k6 "$name" ;;

    *) echo "unknown scenario: $name"; exit 1 ;;
  esac
}

case "${1:-}" in
  all) for s in login-spike cache-hit upload-burst rate-limit-flood lb-distribution breaker-demo; do scenario "$s"; done ;;
  "") sed -n '2,22p' "$0"; exit 1 ;;
  *) scenario "$1" ;;
esac
