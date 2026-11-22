#!/usr/bin/env bash
# End-to-end smoke test against the running stack, through the gateway only.
#
#   docker compose up --build -d --wait
#   ./scripts/smoke.sh                      # default http://localhost:8080
#   BASE_URL=http://host:8080 ./scripts/smoke.sh
#   FAILOVER=1 ./scripts/smoke.sh           # also stop/start pdf-service (needs docker)
#
# Needs only bash + curl. Exits non-zero if any check fails.
set -uo pipefail

BASE_URL="${BASE_URL:-http://localhost:8080}"
PASS=0; FAIL=0
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT

green() { printf '\033[32m%s\033[0m\n' "$*"; }
red()   { printf '\033[31m%s\033[0m\n' "$*"; }
ok()    { PASS=$((PASS+1)); green "  PASS  $*"; }
bad()   { FAIL=$((FAIL+1)); red   "  FAIL  $*"; }
check() { local desc="$1"; shift; if "$@"; then ok "$desc"; else bad "$desc"; fi; }
section() { printf '\n== %s\n' "$*"; }

# req METHOD PATH [curl args...] -> sets $STATUS, body in $TMP/body, headers in $TMP/headers
req() {
  local method="$1" path="$2"; shift 2
  STATUS=$(curl -s -o "$TMP/body" -D "$TMP/headers" -w '%{http_code}' -X "$method" "$BASE_URL$path" "$@")
}
body()   { cat "$TMP/body"; }
header() { grep -i "^$1:" "$TMP/headers" | head -1 | cut -d' ' -f2- | tr -d '\r'; }
json()   { grep -o "\"$1\":\"[^\"]*\"" "$TMP/body" | head -1 | cut -d'"' -f4; }  # first string field
has()    { grep -q -- "$1" "$TMP/body"; }

echo "Smoke test against $BASE_URL"

section "Health"
req GET /health
check "/health returns 200 (got $STATUS)" [ "$STATUS" = 200 ]
check "/health status is ok" has '"status":"ok"'
check "/health reports 3/3 auth-service replicas up" has '"instancesUp":3,"instancesTotal":3'
check "/health reports mongo and redis" bash -c "grep -q '\"mongo\":{\"status\":\"up\"' '$TMP/body' && grep -q '\"redis\":{\"status\":\"up\"' '$TMP/body'"

section "Auth"
EMAIL="smoke-$(date +%s)-$RANDOM@example.com"
PASSWORD="correct-horse-battery"
req POST /auth/register -H 'content-type: application/json' \
  --data "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\",\"name\":\"Smoke Test\"}"
check "register returns 201 (got $STATUS)" [ "$STATUS" = 201 ]
TOKEN="$(json token)"
check "register returns a JWT" [ -n "$TOKEN" ]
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

RID="smoke-trace-$RANDOM$RANDOM"
req GET /pdfs "${AUTH[@]}" -H "x-request-id: $RID"
check "GET /pdfs with token returns 200 (got $STATUS)" [ "$STATUS" = 200 ]
check "X-Request-Id is echoed back" [ "$(header x-request-id)" = "$RID" ]
check "response came from pdf-service (X-Served-By: $(header x-served-by))" bash -c "[[ '$(header x-served-by)' == pdf-service@* ]]"
check "X-RateLimit-Remaining header present" [ -n "$(header x-ratelimit-remaining)" ]

req GET /nope
check "unknown route returns 404 JSON" bash -c "[ $STATUS = 404 ] && grep -q NOT_FOUND '$TMP/body'"

req OPTIONS /pdfs -H 'origin: http://localhost:3000' -H 'access-control-request-method: GET' -H 'access-control-request-headers: authorization'
check "CORS preflight returns 204 with allow-origin (got $STATUS)" bash -c "[ $STATUS = 204 ] && [ -n '$(header access-control-allow-origin)' ]"

section "PDF mock API"
printf '%%PDF-1.4\nsmoke\n%%%%EOF\n' > "$TMP/test.pdf"
req POST /pdfs "${AUTH[@]}" -F "file=@$TMP/test.pdf;type=application/pdf"
check "upload returns 202 processing (got $STATUS)" bash -c "[ $STATUS = 202 ] && grep -q '\"status\":\"processing\"' '$TMP/body'"
PDF_ID="$(json id)"
req PUT "/pdfs/$PDF_ID/progress" "${AUTH[@]}" -H 'content-type: application/json' --data '{"lastPage":5}'
check "save reading progress returns 200 (got $STATUS)" [ "$STATUS" = 200 ]
req GET "/pdfs/$PDF_ID" "${AUTH[@]}"
check "metadata shows lastPage 5" has '"lastPage":5'

# A second user must not see the first user's PDF.
req POST /auth/register -H 'content-type: application/json' \
  --data "{\"email\":\"other-$EMAIL\",\"password\":\"$PASSWORD\",\"name\":\"Other\"}"
OTHER=(-H "authorization: Bearer $(json token)")
req GET "/pdfs/$PDF_ID" "${OTHER[@]}"
check "another user gets 404 for that PDF (got $STATUS)" [ "$STATUS" = 404 ]
req DELETE "/pdfs/$PDF_ID" "${AUTH[@]}"
check "owner can delete it (204, got $STATUS)" [ "$STATUS" = 204 ]

section "Load balancing (auth-service replicas)"
sleep 2.5  # let this IP's token bucket refill
: > "$TMP/servedby"
for _ in $(seq 1 15); do
  curl -s -o /dev/null -D - -X POST "$BASE_URL/auth/login" -H 'content-type: application/json' --data '{}' \
    | grep -i '^x-served-by:' | cut -d' ' -f2 | tr -d '\r' >> "$TMP/servedby"
done
echo "  requests per replica:"; sort "$TMP/servedby" | uniq -c | sed 's/^/    /'
check "15 requests reached 3 different auth-service replicas" [ "$(sort -u "$TMP/servedby" | wc -l)" -eq 3 ]
check "round-robin: each replica got exactly 5" bash -c "[ \"\$(sort '$TMP/servedby' | uniq -c | awk '{print \$1}' | sort -u)\" = 5 ]"

section "Rate limiting (token bucket)"
sleep 2.5  # full bucket again for this user
seq 1 60 | xargs -P 20 -I{} curl -s -o /dev/null -w '%{http_code}\n' "$BASE_URL/pdfs" "${AUTH[@]}" > "$TMP/codes"
N200=$(grep -c '^200$' "$TMP/codes"); N429=$(grep -c '^429$' "$TMP/codes")
echo "  60 parallel requests from one user: $N200 x 200, $N429 x 429"
check "burst beyond capacity is rejected with 429" [ "$N429" -gt 0 ]
check "about one bucket's worth (20 + refill) got through" bash -c "[ $N200 -ge 18 ] && [ $N200 -le 35 ]"
req GET /pdfs "${AUTH[@]}"
if [ "$STATUS" = 429 ]; then
  check "429 carries Retry-After ($(header retry-after)s) and X-RateLimit-Remaining: 0" \
    bash -c "[ -n '$(header retry-after)' ] && [ '$(header x-ratelimit-remaining)' = 0 ]"
fi
req GET /pdfs "${OTHER[@]}"
check "a different user is not affected by the first user's flood (got $STATUS)" [ "$STATUS" = 200 ]
sleep 1.5
req GET /pdfs "${AUTH[@]}"
check "after waiting, the user is allowed again (got $STATUS)" [ "$STATUS" = 200 ]

if [ "${FAILOVER:-0}" = 1 ]; then
  section "Failover (stopping pdf-service)"
  docker compose stop pdf-service >/dev/null 2>&1
  req GET /pdfs "${AUTH[@]}"
  check "with pdf-service stopped, /pdfs returns 502 UPSTREAM_UNAVAILABLE (got $STATUS)" bash -c "[ $STATUS = 502 ] && grep -q UPSTREAM_UNAVAILABLE '$TMP/body'"
  req GET /health
  check "/health returns 503 and shows pdf-service down" bash -c "[ $STATUS = 503 ] && grep -q '\"pdf-service\":{\"status\":\"down\"' '$TMP/body'"
  docker compose start pdf-service >/dev/null 2>&1
  for _ in $(seq 1 30); do req GET /health; [ "$STATUS" = 200 ] && break; sleep 1; done
  check "after restarting pdf-service, /health is back to 200" [ "$STATUS" = 200 ]
fi

printf '\n'
if [ "$FAIL" -eq 0 ]; then green "ALL $PASS CHECKS PASSED"; else red "$FAIL FAILED, $PASS passed"; fi
echo "Trace one request through every service:  docker compose logs | grep $RID"
[ "$FAIL" -eq 0 ]
