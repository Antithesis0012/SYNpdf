#!/usr/bin/env bash
# End-to-end smoke test against the running stack, through the gateway only.
#
#   docker compose up --build -d --wait
#   ./scripts/smoke.sh                      # default http://localhost:8080
#   BASE_URL=http://host:8080 ./scripts/smoke.sh
#   FAILOVER=1 ./scripts/smoke.sh           # also kills/stops replicas: workers, LB failover, circuit breaker (needs docker)
#
# Needs bash + curl (+ cmp). Exits non-zero if any check fails.
set -uo pipefail

BASE_URL="${BASE_URL:-http://localhost:8080}"
HERE="$(cd "$(dirname "$0")" && pwd)"
SAMPLE="$HERE/fixtures/sample.pdf"     # valid, 3 pages
CORRUPT="$HERE/fixtures/corrupt.pdf"   # starts with %PDF- but is not readable
PASS=0; FAIL=0
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT

green() { printf '\033[32m%s\033[0m\n' "$*"; }
red()   { printf '\033[31m%s\033[0m\n' "$*"; }
ok()    { PASS=$((PASS+1)); green "  PASS  $*"; }
bad()   { FAIL=$((FAIL+1)); red   "  FAIL  $*"; }
check() { local desc="$1"; shift; if "$@"; then ok "$desc"; else bad "$desc"; fi; }
section() { printf '\n== %s\n' "$*"; }

# req METHOD PATH [curl args...] -> sets $STATUS, body in $TMP/body, headers in $TMP/headers.
# A 429 is waited out (Retry-After) and retried once, so normal checks are not
# disturbed by the rate limiter; the rate-limit section calls curl directly.
req() {
  local method="$1" path="$2"; shift 2
  STATUS=$(curl -s -o "$TMP/body" -D "$TMP/headers" -w '%{http_code}' -X "$method" "$BASE_URL$path" "$@")
  if [ "$STATUS" = 429 ]; then
    sleep "$(header retry-after)"
    STATUS=$(curl -s -o "$TMP/body" -D "$TMP/headers" -w '%{http_code}' -X "$method" "$BASE_URL$path" "$@")
  fi
}
body()   { cat "$TMP/body"; }
header() { grep -i "^$1:" "$TMP/headers" | head -1 | cut -d' ' -f2- | tr -d '\r'; }
json()   { grep -o "\"$1\":\"[^\"]*\"" "$TMP/body" | head -1 | cut -d'"' -f4; }  # first string field
jnum()   { grep -o "\"$1\":[0-9]*" "$TMP/body" | head -1 | cut -d: -f2; }      # first number field
has()    { grep -q -- "$1" "$TMP/body"; }
register() {  # register EMAIL -> prints token
  curl -s "$BASE_URL/auth/register" -H 'content-type: application/json' \
    --data "{\"email\":\"$1\",\"password\":\"correct-horse-battery\",\"name\":\"Smoke\"}" | grep -o '"token":"[^"]*"' | cut -d'"' -f4
}
# wait_status ID STATUS [seconds] -> polls GET /pdfs/ID until status matches
wait_status() {
  local id="$1" want="$2" secs="${3:-30}"
  for _ in $(seq 1 $((secs * 2))); do
    req GET "/pdfs/$id" "${AUTH[@]}"
    [ "$(json status)" = "$want" ] && return 0
    sleep 0.5
  done
  return 1
}

echo "Smoke test against $BASE_URL"

section "Health"
req GET /health
check "/health returns 200 (got $STATUS)" [ "$STATUS" = 200 ]
check "/health status is ok" has '"status":"ok"'
check "3/3 auth-service replicas up" bash -c "grep -q '\"auth-service\":{\"status\":\"up\",\"instancesUp\":3,\"instancesTotal\":3' '$TMP/body'"
check "3/3 pdf-service replicas up" bash -c "grep -q '\"pdf-service\":{\"status\":\"up\",\"instancesUp\":3,\"instancesTotal\":3' '$TMP/body'"
check "mongo, redis and redis-queue up" bash -c "grep -q '\"mongo\":{\"status\":\"up\"' '$TMP/body' && grep -q '\"redis\":{\"status\":\"up\"' '$TMP/body' && grep -q '\"redis-queue\":{\"status\":\"up\"' '$TMP/body'"
check "2 workers active on the queue" has '"worker":{"status":"up","active":2'

section "Auth"
EMAIL="smoke-$(date +%s)-$RANDOM@example.com"
PASSWORD="correct-horse-battery"
req POST /auth/register -H 'content-type: application/json' \
  --data "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\",\"name\":\"Smoke Test\"}"
check "register returns 201 (got $STATUS)" [ "$STATUS" = 201 ]
check "register returns a JWT" [ -n "$(json token)" ]
check "register response does not leak the password hash" bash -c "! grep -q passwordHash '$TMP/body'"
req POST /auth/register -H 'content-type: application/json' \
  --data "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\",\"name\":\"Again\"}"
check "duplicate email returns 409 EMAIL_TAKEN (got $STATUS)" bash -c "[ $STATUS = 409 ] && grep -q EMAIL_TAKEN '$TMP/body'"
req POST /auth/login -H 'content-type: application/json' --data "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\"}"
check "login returns 200 (got $STATUS)" [ "$STATUS" = 200 ]
TOKEN="$(json token)"
AUTH=(-H "authorization: Bearer $TOKEN")
req POST /auth/login -H 'content-type: application/json' --data "{\"email\":\"$EMAIL\",\"password\":\"wrong-password\"}"
check "wrong password returns 401 (got $STATUS)" [ "$STATUS" = 401 ]
check "errors use {error:{code,message,requestId}}" bash -c "grep -q '\"error\":{\"code\":\"INVALID_CREDENTIALS\"' '$TMP/body' && grep -q '\"requestId\"' '$TMP/body'"

section "Gateway auth + routing"
req GET /pdfs
check "GET /pdfs without token returns 401 (got $STATUS)" [ "$STATUS" = 401 ]
req GET /pdfs -H 'authorization: Bearer not.a.jwt'
check "GET /pdfs with a bad token returns 401 INVALID_TOKEN" bash -c "[ $STATUS = 401 ] && grep -q INVALID_TOKEN '$TMP/body'"
req GET /pdfs "${AUTH[@]}"
check "a new user's list is empty" has '"items":\[\]'
req GET /nope
check "unknown route returns 404 JSON" bash -c "[ $STATUS = 404 ] && grep -q NOT_FOUND '$TMP/body'"
req OPTIONS /pdfs -H 'origin: http://localhost:3000' -H 'access-control-request-method: GET' -H 'access-control-request-headers: authorization'
check "CORS preflight returns 204 with allow-origin (got $STATUS)" bash -c "[ $STATUS = 204 ] && [ -n '$(header access-control-allow-origin)' ]"

section "Upload + async processing (GridFS → Redis Stream → worker)"
UPLOAD_RID="smoke-upload-$RANDOM$RANDOM"
req POST /pdfs "${AUTH[@]}" -H "x-request-id: $UPLOAD_RID" -F "file=@$SAMPLE;type=application/pdf"
check "upload returns 202 {status: processing} (got $STATUS)" bash -c "[ $STATUS = 202 ] && grep -q '\"status\":\"processing\"' '$TMP/body'"
PDF_ID="$(json id)"
check "worker processed it: status becomes ready" wait_status "$PDF_ID" ready 30
check "page count is 3" [ "$(jnum pageCount)" = 3 ]
check "text preview extracted" has '"textPreview":"SYNpdf sample Page 1 of 3'
check "metadata does not expose storage ids" bash -c "! grep -qE 'gridFsId|ownerId' '$TMP/body'"
req GET /pdfs "${AUTH[@]}"
check "list shows it as ready (cache invalidated by the worker)" bash -c "grep -q '\"id\":\"$PDF_ID\"' '$TMP/body' && grep -q '\"status\":\"ready\"' '$TMP/body'"

STATUS=$(curl -s -o "$TMP/thumb.png" -w '%{http_code}' "$BASE_URL/pdfs/$PDF_ID/thumbnail" "${AUTH[@]}")
check "thumbnail returns 200 (got $STATUS)" [ "$STATUS" = 200 ]
check "thumbnail is a PNG" bash -c "head -c 8 '$TMP/thumb.png' | od -An -tx1 | tr -d ' \n' | grep -q '^89504e470d0a1a0a'"
check "thumbnail has rendered text, not a blank page ($(wc -c < "$TMP/thumb.png") bytes > 2000)" [ "$(wc -c < "$TMP/thumb.png")" -gt 2000 ]

STATUS=$(curl -s -o "$TMP/download.pdf" -w '%{http_code}' "$BASE_URL/pdfs/$PDF_ID/file" "${AUTH[@]}")
check "full download returns 200 (got $STATUS)" [ "$STATUS" = 200 ]
check "downloaded bytes are identical to the upload" cmp -s "$SAMPLE" "$TMP/download.pdf"
req GET "/pdfs/$PDF_ID/file" "${AUTH[@]}" -H 'range: bytes=0-7'
check "Range bytes=0-7 returns 206 (got $STATUS)" [ "$STATUS" = 206 ]
check "Content-Range is bytes 0-7/$(wc -c < "$SAMPLE")" [ "$(header content-range)" = "bytes 0-7/$(wc -c < "$SAMPLE")" ]
check "range body is '%PDF-1.4'" [ "$(body)" = "%PDF-1.4" ]
req GET "/pdfs/$PDF_ID/file" "${AUTH[@]}" -H 'range: bytes=999999-'
check "range past the end returns 416 (got $STATUS)" [ "$STATUS" = 416 ]

section "Caching (in-memory LRU per replica + Redis L2)"
: > "$TMP/xcache"
for _ in 1 2 3 4 5 6; do req GET "/pdfs/$PDF_ID/file" "${AUTH[@]}" -H 'range: bytes=0-99'; header x-cache >> "$TMP/xcache"; done
echo "  6 opens of the same PDF, X-Cache per request: $(tr '\n' ' ' < "$TMP/xcache")"
check "repeated opens are served from the in-memory LRU (HIT-L1)" grep -q HIT-L1 "$TMP/xcache"
: > "$TMP/xcache"
for _ in 1 2 3 4; do req GET "/pdfs/$PDF_ID" "${AUTH[@]}"; header x-cache >> "$TMP/xcache"; done
echo "  4 metadata reads: $(tr '\n' ' ' < "$TMP/xcache")"
check "metadata reads hit a cache layer (no MISS)" bash -c "! grep -q MISS '$TMP/xcache'"

section "Reading progress (cloud sync)"
req PUT "/pdfs/$PDF_ID/progress" "${AUTH[@]}" -H 'content-type: application/json' --data '{"lastPage":2}'
check "save lastPage=2 returns 200 (got $STATUS)" [ "$STATUS" = 200 ]
req GET "/pdfs/$PDF_ID" "${AUTH[@]}"
check "every replica now returns lastPage 2 (cache invalidated everywhere)" has '"lastPage":2'
req PUT "/pdfs/$PDF_ID/progress" "${AUTH[@]}" -H 'content-type: application/json' --data '{"lastPage":99}'
check "lastPage beyond the page count returns 400 (got $STATUS)" [ "$STATUS" = 400 ]

section "Upload validation and failure handling"
printf 'just some text\n' > "$TMP/notes.txt"
req POST /pdfs "${AUTH[@]}" -F "file=@$TMP/notes.txt;type=application/pdf"
check "a text file labelled as PDF is rejected: 415 NOT_A_PDF (got $STATUS)" bash -c "[ $STATUS = 415 ] && grep -q NOT_A_PDF '$TMP/body'"
req POST /pdfs "${AUTH[@]}" -H 'content-type: application/json' --data '{}'
check "a non-multipart upload is rejected: 415 (got $STATUS)" [ "$STATUS" = 415 ]
{ printf '%%PDF-1.4\n'; head -c $((50 * 1024 * 1024 + 100 * 1024)) /dev/zero; } > "$TMP/big.pdf"
req POST /pdfs "${AUTH[@]}" -F "file=@$TMP/big.pdf;type=application/pdf"
check "a 50.1 MB PDF is rejected while streaming: 413 FILE_TOO_LARGE (got $STATUS)" bash -c "[ $STATUS = 413 ] && grep -q FILE_TOO_LARGE '$TMP/body'"
req POST /pdfs "${AUTH[@]}" -F "file=@$CORRUPT;type=application/pdf"
check "a corrupt PDF is accepted for processing (202, got $STATUS)" [ "$STATUS" = 202 ]
BAD_ID="$(json id)"
check "the worker marks the corrupt PDF failed" wait_status "$BAD_ID" failed 30
check "the failure reason is recorded" has '"error":"Could not read PDF'

section "Isolation between users"
OTHER=(-H "authorization: Bearer $(register "other-$EMAIL")")
for path in "/pdfs/$PDF_ID" "/pdfs/$PDF_ID/file" "/pdfs/$PDF_ID/thumbnail"; do
  req GET "$path" "${OTHER[@]}"
  check "another user gets 404 for GET $path (got $STATUS)" [ "$STATUS" = 404 ]
done
req DELETE "/pdfs/$PDF_ID" "${OTHER[@]}"
check "another user cannot delete it (404, got $STATUS)" [ "$STATUS" = 404 ]

section "Delete"
req DELETE "/pdfs/$PDF_ID" "${AUTH[@]}"
check "owner deletes it (204, got $STATUS)" [ "$STATUS" = 204 ]
req GET "/pdfs/$PDF_ID/file" "${AUTH[@]}"
check "the file is gone from every replica's cache (404, got $STATUS)" [ "$STATUS" = 404 ]
req GET /pdfs "${AUTH[@]}"
check "the list no longer contains it" bash -c "! grep -q '$PDF_ID' '$TMP/body'"

section "Load balancing"
sleep 2.5  # refill this IP's token bucket
: > "$TMP/servedby"
for _ in $(seq 1 15); do
  curl -s -o /dev/null -D - -X POST "$BASE_URL/auth/login" -H 'content-type: application/json' --data '{}' \
    | grep -i '^x-served-by:' | cut -d' ' -f2 | tr -d '\r' >> "$TMP/servedby"
done
echo "  auth-service, requests per replica:"; sort "$TMP/servedby" | uniq -c | sed 's/^/    /'
check "15 logins spread 5/5/5 over 3 auth-service replicas" bash -c "[ \"\$(sort '$TMP/servedby' | uniq -c | awk '{print \$1}' | tr '\n' ' ')\" = '5 5 5 ' ]"
sleep 1.5
: > "$TMP/servedby"
for _ in $(seq 1 10); do
  curl -s -o /dev/null -D - "$BASE_URL/pdfs" "${AUTH[@]}" | grep -i '^x-served-by:' | cut -d' ' -f2 | tr -d '\r' >> "$TMP/servedby"
done
echo "  pdf-service (sticky), one user, 10 requests: $(sort "$TMP/servedby" | uniq -c | tr -s ' ' | tr '\n' ' ')"
check "sticky: all requests of one user go to the same pdf-service replica" [ "$(sort -u "$TMP/servedby" | wc -l)" -eq 1 ]
: > "$TMP/servedby"
for i in $(seq 1 9); do
  T=$(register "lb$i-$EMAIL")
  curl -s -o /dev/null -D - "$BASE_URL/pdfs" -H "authorization: Bearer $T" | grep -i '^x-served-by:' | cut -d' ' -f2 | tr -d '\r' >> "$TMP/servedby"
done
echo "  pdf-service (sticky), 9 different users: $(sort "$TMP/servedby" | uniq -c | tr -s ' ' | tr '\n' ' ')"
check "sticky: different users are spread over several replicas" [ "$(sort -u "$TMP/servedby" | wc -l)" -ge 2 ]

section "Rate limiting (token bucket)"
sleep 2.5  # full bucket again for this user
seq 1 60 | xargs -P 20 -I{} curl -s -o /dev/null -w '%{http_code}\n' "$BASE_URL/pdfs" "${AUTH[@]}" > "$TMP/codes"
N200=$(grep -c '^200$' "$TMP/codes"); N429=$(grep -c '^429$' "$TMP/codes")
echo "  60 parallel requests from one user: $N200 x 200, $N429 x 429"
check "burst beyond capacity is rejected with 429" [ "$N429" -gt 0 ]
check "about one bucket's worth (20 + refill) got through" bash -c "[ $N200 -ge 18 ] && [ $N200 -le 35 ]"
for _ in $(seq 1 40); do  # keep the bucket empty until we catch a 429 to inspect
  STATUS=$(curl -s -o "$TMP/body" -D "$TMP/headers" -w '%{http_code}' "$BASE_URL/pdfs" "${AUTH[@]}")
  [ "$STATUS" = 429 ] && break
done
check "429 carries Retry-After ($(header retry-after)s) and X-RateLimit-Remaining: 0" \
  bash -c "[ $STATUS = 429 ] && [ -n '$(header retry-after)' ] && [ '$(header x-ratelimit-remaining)' = 0 ]"
req GET /pdfs "${OTHER[@]}"
check "a different user is not affected by the first user's flood (got $STATUS)" [ "$STATUS" = 200 ]
sleep 1.5
req GET /pdfs "${AUTH[@]}"
check "after waiting, the user is allowed again (got $STATUS)" [ "$STATUS" = 200 ]

section "Metrics"
req GET /metrics
check "gateway /metrics counts requests and 429s" bash -c "grep -q '\"service\":\"gateway\"' '$TMP/body' && grep -q '\"ratelimit_rejected\":[1-9]' '$TMP/body'"
check "gateway /metrics shows latency percentiles and breaker state" bash -c "grep -q '\"p95\"' '$TMP/body' && grep -q '\"breaker\":{\"state\":\"CLOSED\"' '$TMP/body'"
req GET /metrics/all
check "/metrics/all scrapes 3 auth + 3 pdf + 2 worker replicas" bash -c "[ \$(grep -o '\"service\":\"auth-service\"' '$TMP/body' | wc -l) = 3 ] && [ \$(grep -o '\"service\":\"pdf-service\"' '$TMP/body' | wc -l) = 3 ] && [ \$(grep -o '\"service\":\"worker\"' '$TMP/body' | wc -l) = 2 ]"
check "pdf-service metrics include the LRU hit rate and queue length" bash -c "grep -q '\"hitRate\"' '$TMP/body' && grep -q '\"consumersActive\"' '$TMP/body'"

section "Tracing"
sleep 1
if command -v docker >/dev/null && docker compose ps >/dev/null 2>&1; then
  SERVICES=$(docker compose logs --no-log-prefix 2>/dev/null | grep "$UPLOAD_RID" | grep -o '"service":"[a-z-]*"' | sort -u | cut -d'"' -f4 | tr '\n' ' ')
  echo "  upload request $UPLOAD_RID appears in: $SERVICES"
  check "one upload is traceable through gateway, pdf-service and worker" \
    bash -c "[[ '$SERVICES' == *gateway* && '$SERVICES' == *pdf-service* && '$SERVICES' == *worker* ]]"
else
  echo "  (docker not available here; skipped)"
fi

if [ "${FAILOVER:-0}" = 1 ]; then
  section "Failover: all workers stopped (queue keeps the job)"
  docker compose stop worker >/dev/null 2>&1
  req POST /pdfs "${AUTH[@]}" -F "file=@$SAMPLE;type=application/pdf"
  check "uploads are still accepted with no worker running (202, got $STATUS)" [ "$STATUS" = 202 ]
  QUEUED_ID="$(json id)"
  sleep 3
  req GET "/pdfs/$QUEUED_ID" "${AUTH[@]}"
  check "the PDF waits in the queue as processing" has '"status":"processing"'
  for _ in $(seq 1 10); do req GET /health; grep -q '"worker":{"status":"down"' "$TMP/body" && break; sleep 2; done
  check "/health reports the workers down and a backlog of 1" bash -c "grep -q '\"worker\":{\"status\":\"down\",\"active\":0,\"backlog\":1' '$TMP/body'"
  docker compose start worker >/dev/null 2>&1
  check "after restarting the workers, the queued PDF is processed" wait_status "$QUEUED_ID" ready 60

  section "Failover: one pdf-service replica killed (load balancer + retries)"
  sleep 2
  req GET /pdfs "${AUTH[@]}"
  VICTIM="$(header x-served-by | cut -d@ -f2)"
  echo "  killing the replica that serves this user: $VICTIM"
  docker kill "$VICTIM" >/dev/null 2>&1
  : > "$TMP/codes"
  for _ in $(seq 1 10); do req GET /pdfs "${AUTH[@]}"; echo "$STATUS $(header x-served-by)" >> "$TMP/codes"; done
  check "all 10 requests still succeed after the kill (retried on a healthy replica)" [ "$(grep -c '^200 ' "$TMP/codes")" = 10 ]
  check "none of them was served by the killed replica" bash -c "! grep -q '$VICTIM' '$TMP/codes'"
  # The killed container shows as down (2/3) until Docker drops it from DNS,
  # after which the pool simply lists the 2 remaining replicas (2/2).
  for _ in $(seq 1 10); do req GET /health; grep -q '"pdf-service":{"status":"[a-z]*","instancesUp":2' "$TMP/body" && break; sleep 1; done
  check "/health shows only 2 pdf-service replicas up" bash -c "grep -q '\"pdf-service\":{\"status\":\"[a-z]*\",\"instancesUp\":2' '$TMP/body'"
  docker start "$VICTIM" >/dev/null 2>&1
  for _ in $(seq 1 40); do req GET /health; [ "$STATUS" = 200 ] && break; sleep 1; done
  check "the restarted replica rejoins (/health 200 again)" [ "$STATUS" = 200 ]

  section "Failover: whole pdf-service stopped (circuit breaker)"
  docker compose stop pdf-service >/dev/null 2>&1
  : > "$TMP/codes"
  for _ in $(seq 1 6); do req GET /pdfs "${AUTH[@]}"; echo "$STATUS" >> "$TMP/codes"; done
  check "requests fail with 503 while pdf-service is down: $(sort "$TMP/codes" | uniq -c | tr -s ' ' | tr '\n' ' ')" bash -c "! grep -qv '^503$' '$TMP/codes'"
  req GET /health
  check "/health shows the pdf-service circuit OPEN" bash -c "grep -q '\"pdf-service\":{\"state\":\"OPEN\"' '$TMP/body'"
  T0=$(date +%s%N)
  req GET /pdfs "${AUTH[@]}"
  MS=$(( ($(date +%s%N) - T0) / 1000000 ))
  check "open circuit fails fast: 503 SERVICE_UNAVAILABLE in ${MS}ms with Retry-After $(header retry-after)s" \
    bash -c "[ $STATUS = 503 ] && grep -q SERVICE_UNAVAILABLE '$TMP/body' && [ -n '$(header retry-after)' ] && [ $MS -lt 100 ]"
  docker compose start pdf-service >/dev/null 2>&1
  for _ in $(seq 1 60); do req GET /pdfs "${AUTH[@]}"; [ "$STATUS" = 200 ] && break; sleep 1; done
  check "after restarting pdf-service, requests succeed again (half-open trial passed)" [ "$STATUS" = 200 ]
  req GET /health
  check "the circuit is CLOSED again" bash -c "grep -q '\"pdf-service\":{\"state\":\"CLOSED\"' '$TMP/body'"
fi

printf '\n'
if [ "$FAIL" -eq 0 ]; then green "ALL $PASS CHECKS PASSED"; else red "$FAIL FAILED, $PASS passed"; fi
echo "Trace the upload through every service:  docker compose logs --no-log-prefix | grep $UPLOAD_RID"
[ "$FAIL" -eq 0 ]
