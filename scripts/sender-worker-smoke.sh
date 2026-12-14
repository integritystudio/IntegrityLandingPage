#!/bin/bash
# Smoke test of sender-worker's own request validation, against `wrangler dev` on this machine.
#
# It covers only what the sender refuses before forwarding: /health, malformed or unknown
# /send bodies, and unknown routes. It never reaches the receiver, Auth0 or Supabase, so it
# says nothing about provisioning itself; for that run the receiver's e2e suite in
# observability-toolkit (services/e2e, `provision-key.e2e.ts`).
set -euo pipefail

SENDER_PORT="${SENDER_PORT:-8787}"
SENDER_URL="http://localhost:${SENDER_PORT}"
PROJECT_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SENDER_DIR="${PROJECT_ROOT}/workers/sender-worker"
DEV_VARS="${SENDER_DIR}/.dev.vars"
READY_ATTEMPTS=30
EXPECTED_SERVICE="api-provisioning-sender"

GREEN='\033[0;32m'
RED='\033[0;31m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

say() { printf '%b\n' "$*"; }

WORK_DIR="$(mktemp -d)"
DEV_VARS_CREATED=0
SENDER_PID=""

# shellcheck disable=SC2329 # invoked by the EXIT trap
cleanup() {
  say "\n${YELLOW}Stopping sender-worker...${NC}"
  # Only the wrangler started here, and the workerd it spawned: never another `wrangler dev`.
  if [ -n "$SENDER_PID" ]; then
    pkill -P "$SENDER_PID" 2>/dev/null || true
    kill "$SENDER_PID" 2>/dev/null || true
    wait "$SENDER_PID" 2>/dev/null || true
  fi
  if [ "$DEV_VARS_CREATED" = "1" ]; then rm -f "$DEV_VARS"; fi
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

if curl -fsS "${SENDER_URL}/health" > /dev/null 2>&1; then
  say "${RED}✗ something already answers on port ${SENDER_PORT}; set SENDER_PORT to a free one${NC}"
  exit 1
fi

FAILURES=0

# check <name> <expected status> <method> <path> [body]
check() {
  local name=$1 expected=$2 method=$3 path=$4 body=${5:-}
  local out="${WORK_DIR}/response.json" status
  say "\n${BLUE}${name}${NC}"
  if [ -n "$body" ]; then
    status=$(curl -s -o "$out" -w '%{http_code}' -X "$method" "${SENDER_URL}${path}" -H 'Content-Type: application/json' -d "$body")
  else
    status=$(curl -s -o "$out" -w '%{http_code}' -X "$method" "${SENDER_URL}${path}")
  fi
  say "Response: $(cat "$out")"
  if [ "$status" = "$expected" ]; then
    say "${GREEN}✓ HTTP ${status}${NC}"
  else
    say "${RED}✗ HTTP ${status} (expected ${expected})${NC}"
    FAILURES=$((FAILURES + 1))
  fi
}

# No signing credential is needed: every case is refused before a forward. They are set to
# mirror a working config, since the sender fails closed without them on a forward.
if [ ! -f "$DEV_VARS" ]; then
  say "${YELLOW}Creating a temporary ${DEV_VARS}...${NC}"
  printf 'SIGNING_KEYS={"local":"local-smoke-test-key"}\nACTIVE_KEY_ID=local\n' > "$DEV_VARS"
  DEV_VARS_CREATED=1
fi

say "${YELLOW}Starting sender-worker (wrangler dev --port ${SENDER_PORT})...${NC}"
(cd "$SENDER_DIR" && exec wrangler dev --port "${SENDER_PORT}") > "${WORK_DIR}/wrangler.log" 2>&1 &
SENDER_PID=$!

READY=0
for _ in $(seq 1 "$READY_ATTEMPTS"); do
  if curl -fsS "${SENDER_URL}/health" > /dev/null 2>&1; then READY=1; break; fi
  if ! kill -0 "$SENDER_PID" 2>/dev/null; then break; fi
  sleep 1
done
if [ "$READY" != "1" ]; then
  say "${RED}✗ sender-worker did not become ready${NC}"
  cat "${WORK_DIR}/wrangler.log"
  exit 1
fi
say "${GREEN}✓ sender-worker is up${NC}"

check "GET /health → 200" 200 GET /health
if jq -e --arg s "$EXPECTED_SERVICE" '.service == $s' "${WORK_DIR}/response.json" > /dev/null; then
  say "${GREEN}✓ service == ${EXPECTED_SERVICE}${NC}"
else
  say "${RED}✗ unexpected service identifier${NC}"
  FAILURES=$((FAILURES + 1))
fi
check "POST /send, invalid JSON → 400" 400 POST /send '{invalid json}'
check "POST /send, unknown action → 400" 400 POST /send '{"action":"bogus"}'
check "POST /send, removed sign_in action → 400" 400 POST /send '{"action":"sign_in","email":"user@example.com"}'
check "POST /signup, retired route → 404" 404 POST /signup '{}'
check "POST /nope, unknown route → 404" 404 POST /nope '{}'

if [ "$FAILURES" = "0" ]; then
  say "\n${GREEN}=== All sender-worker smoke checks passed ===${NC}"
else
  say "\n${RED}=== ${FAILURES} check(s) failed ===${NC}"
fi
exit "$FAILURES"
