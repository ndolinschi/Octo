#!/usr/bin/env bash
# End-to-end check of the Bots (Hub-and-Spoke) harness feature against a real `harness serve`, driven with curl:
# bootstrap Hub bot, hidden __bots__ project exclusion, Spoke CRUD, Skills CRUD, persistent thread messaging,
# cron validation + manual Test run, webhook constant-time auth + secret rotation, Library CRUD, Computer wake/reset,
# and full persistence across a harness restart.
# Mock model only; no network, no third-party agent CLI. Needs Go and python3.
# Ports: E2E_MOCK_PORT (8840) and E2E_HARNESS_PORT (8841).
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
TMP=$(mktemp -d)
PIDS=()
cleanup() { for p in "${PIDS[@]:-}"; do kill "$p" 2>/dev/null || true; done; sleep 0.3; rm -rf "$TMP"; }
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
source "$ROOT/scripts/lib-ports.sh"
pick_port E2E_MOCK_PORT 8840; pick_port E2E_HARNESS_PORT 8841
WAIT=${E2E_WAIT_SECS:-60}

export HARNESS_API_TOKEN="e2e-bots-token-$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
curl() {
  command curl --max-time 30 -H "Authorization: Bearer $HARNESS_API_TOKEN" "$@"
}
jget() { python3 -c "import json,sys; d=json.load(sys.stdin); print($1)"; }
post() { curl -fsS -X "$1" "$BASE$2" -H 'content-type: application/json' ${3:+-d "$3"}; }

(cd "$ROOT/apps/harness" && go build -o "$TMP/harness" ./cmd/harness && go build -o "$TMP/mockllm" ./examples/mockllm)
"$TMP/mockllm" --addr 127.0.0.1:$E2E_MOCK_PORT --delay 20ms >"$TMP/mock.log" 2>&1 & PIDS+=($!)

BASE=http://127.0.0.1:$E2E_HARNESS_PORT
start_harness() {
  HARNESS_NO_BUILTIN_PLUGINS=1 ANTHROPIC_API_KEY=mock "$TMP/harness" serve \
    --addr 127.0.0.1:$E2E_HARNESS_PORT --data-dir "$TMP/data" \
    --base-url http://127.0.0.1:$E2E_MOCK_PORT >"$TMP/harness.log" 2>&1 &
  HARNESS_PID=$!
  PIDS+=($HARNESS_PID)
  wait_http "$BASE/health" "$WAIT" "$HARNESS_PID" || fail "harness did not start: $(cat "$TMP/harness.log")"
}

wait_bot_idle() {
  local bid=$1 end=$((SECONDS + WAIT)) st=""
  while [ $SECONDS -lt $end ]; do
    st=$(curl -fsS "$BASE/v1/bots/$bid" | jget 'd["bot"]["state"]')
    if [ "$st" = failed ]; then
      fail "bot $bid entered failed state"
    fi
    if [ "$st" = idle ] || [ "$st" = stopped ]; then
      return 0
    fi
    sleep 0.2
  done
  fail "bot $bid did not settle within ${WAIT}s (state=$st)"
}

wait_routine_run() {
  local bid=$1 rid=$2 run_id=$3 end=$((SECONDS + WAIT)) st=""
  while [ $SECONDS -lt $end ]; do
    st=$(curl -fsS "$BASE/v1/bots/$bid/routines/$rid/runs" | python3 -c "import json,sys; runs=json.load(sys.stdin).get('runs',[]); m=[r['status'] for r in runs if r['id']==sys.argv[1]]; print(m[0] if m else '')" "$run_id")
    if [ "$st" = succeeded ]; then
      return 0
    fi
    if [ "$st" = failed ] || [ "$st" = skipped_rate_limit ]; then
      fail "routine $rid run $run_id ended with status=$st"
    fi
    sleep 0.2
  done
  fail "routine $rid run $run_id did not reach succeeded within ${WAIT}s (status=$st)"
}

start_harness

echo "== auth: /v1/bots requires bridge API token"
[ "$(command curl -s -o /dev/null -w '%{http_code}' "$BASE/v1/bots")" = 401 ] || fail "/v1/bots answered without API token"

echo "== bootstrap: creates Octo Hub and keeps __bots__ hidden from /v1/projects"
BOOT=$(post POST /v1/bots/bootstrap '{}')
HUB_ID=$(echo "$BOOT" | jget 'd["bots"][0]["id"]')
HUB_SID=$(echo "$BOOT" | jget 'd["bots"][0]["session_id"]')
[ "$(echo "$BOOT" | jget 'd["bots"][0]["role"]')" = hub ] || fail "expected hub role"
PROJS=$(curl -fsS "$BASE/v1/projects" | jget 'len(d["projects"])')
[ "$PROJS" = 0 ] || fail "__bots__ leaked into /v1/projects (count=$PROJS)"

echo "== spoke creation, skills, and settings update"
SPOKE=$(post POST /v1/bots '{"name":"Octo Bot","role":"spoke","charter":"Maintains QA passes.","avatar_icon":"code","avatar_color":"violet","pinned":true}')
SPOKE_ID=$(echo "$SPOKE" | jget 'd["bot"]["id"]')
SPOKE_SID=$(echo "$SPOKE" | jget 'd["bot"]["session_id"]')
post PATCH /v1/bots/settings '{"timezone":"UTC","max_concurrent":6}' | jget 'd["settings"]["max_concurrent"]' | grep -qx 6 || fail "settings update failed"
SKILL_ID=$(post POST /v1/bot-skills '{"name":"QA Pass","description":"Verify layout and tests","instructions_md":"Run checks and summarize.","requires_approval":true}' | jget 'd["skill"]["id"]')
[ -n "$SKILL_ID" ] || fail "skill creation failed"

echo "== host project __bots__ metadata and named bot sessions"
HOST_PROJ=$(curl -fsS "$BASE/v1/projects/__bots__")
[ "$(echo "$HOST_PROJ" | jget 'd["id"]')" = "__bots__" ] || fail "unexpected __bots__ project id"
[ "$(echo "$HOST_PROJ" | jget 'd["name"]')" = "Bots" ] || fail "expected __bots__ project name 'Bots', got $(echo "$HOST_PROJ" | jget 'd["name"]')"
[ "$(echo "$HOST_PROJ" | jget 'len(d["folders"])')" -ge 1 ] || fail "expected workspace folder on __bots__"
SESSIONS_JSON=$(curl -fsS "$BASE/v1/projects/__bots__/sessions")
HUB_TITLE=$(echo "$SESSIONS_JSON" | python3 -c "import json,sys; ss=json.load(sys.stdin).get('sessions',[]); m=[s['title'] for s in ss if s['id']==sys.argv[1]]; print(m[0] if m else '')" "$HUB_SID")
SPOKE_TITLE=$(echo "$SESSIONS_JSON" | python3 -c "import json,sys; ss=json.load(sys.stdin).get('sessions',[]); m=[s['title'] for s in ss if s['id']==sys.argv[1]]; print(m[0] if m else '')" "$SPOKE_SID")
[ "$HUB_TITLE" = "Chief of Staff" ] || fail "expected coordinator session title 'Chief of Staff', got '$HUB_TITLE'"
[ "$SPOKE_TITLE" = "Octo Bot" ] || fail "expected spoke session title 'Octo Bot', got '$SPOKE_TITLE'"

echo "== persistent thread messaging against mockllm"
post POST "/v1/bots/$SPOKE_ID/messages" '{"text":"Hello from E2E"}' >/dev/null
wait_bot_idle "$SPOKE_ID"
MSG_COUNT=$(curl -fsS "$BASE/v1/bots/$SPOKE_ID/thread" | jget 'len(d["messages"])')
[ "$MSG_COUNT" -ge 2 ] || fail "expected >=2 messages in thread, got $MSG_COUNT"

echo "== cron validation, manual test run, and run history"
BAD_CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/v1/bots/$SPOKE_ID/routines" \
  -H 'content-type: application/json' \
  -d '{"name":"Too fast","instruction":"Ping","trigger_kind":"cron","cron_expr":"* * * * *"}')
[ "$BAD_CODE" = 400 ] || fail "sub-5m cron returned $BAD_CODE instead of 400"

CRON_RTN=$(post POST "/v1/bots/$SPOKE_ID/routines" '{"name":"Weekday digest","instruction":"Summarize open items","trigger_kind":"cron","cron_expr":"0 10 * * 1-5","timezone":"UTC","notify_on":"changes_only"}')
CRON_ID=$(echo "$CRON_RTN" | jget 'd["routine"]["id"]')
TEST_RUN_ID=$(post POST "/v1/bots/$SPOKE_ID/routines/$CRON_ID/test" '{}' | jget 'd["run"]["id"]')
[ -n "$TEST_RUN_ID" ] || fail "missing manual test run id"
wait_routine_run "$SPOKE_ID" "$CRON_ID" "$TEST_RUN_ID"
wait_bot_idle "$SPOKE_ID"
RUNS=$(curl -fsS "$BASE/v1/bots/$SPOKE_ID/routines/$CRON_ID/runs" | jget 'len(d["runs"])')
[ "$RUNS" -ge 1 ] || fail "expected >=1 routine run, got $RUNS"

echo "== webhook auth (independent of bridge token) and secret rotation"
WH=$(post POST "/v1/bots/$SPOKE_ID/routines" '{"name":"Release hook","instruction":"Inspect release payload","trigger_kind":"webhook"}')
WH_ID=$(echo "$WH" | jget 'd["routine"]["id"]')
WH_SEC=$(echo "$WH" | jget 'd["webhook_secret"]')
[ -n "$WH_SEC" ] || fail "missing webhook_secret"

# Unauthorized without secret (even without bridge token)
[ "$(command curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/v1/webhooks/routines/$WH_ID" -d '{}')" = 401 ] || fail "webhook accepted missing secret"
# Authorized with valid secret (and NO bridge API token)
WH_OUT="$TMP/wh1.json"
WH_CODE=$(command curl -s -o "$WH_OUT" -w '%{http_code}' -X POST "$BASE/v1/webhooks/routines/$WH_ID" -H "Authorization: Bearer $WH_SEC" -H 'content-type: application/json' -d '{"tag":"v1.0.0"}')
[ "$WH_CODE" = 202 ] || fail "webhook rejected valid secret (code=$WH_CODE body=$(cat "$WH_OUT"))"
WH_RUN1_ID=$(jget 'd["run"]["id"]' <"$WH_OUT")
wait_routine_run "$SPOKE_ID" "$WH_ID" "$WH_RUN1_ID"
wait_bot_idle "$SPOKE_ID"

ROT=$(post POST "/v1/bots/$SPOKE_ID/routines/$WH_ID/rotate-webhook" '{}')
NEW_SEC=$(echo "$ROT" | jget 'd["webhook_secret"]')
[ "$(command curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/v1/webhooks/routines/$WH_ID" -H "Authorization: Bearer $WH_SEC" -d '{}')" = 401 ] || fail "old webhook secret still accepted after rotation"
WH_OUT2="$TMP/wh2.json"
WH_CODE2=$(command curl -s -o "$WH_OUT2" -w '%{http_code}' -X POST "$BASE/v1/webhooks/routines/$WH_ID" -H "Authorization: Bearer $NEW_SEC" -d '{"tag":"v1.0.1"}')
[ "$WH_CODE2" = 202 ] || fail "new webhook secret rejected (code=$WH_CODE2 body=$(cat "$WH_OUT2"))"
WH_RUN2_ID=$(jget 'd["run"]["id"]' <"$WH_OUT2")
wait_routine_run "$SPOKE_ID" "$WH_ID" "$WH_RUN2_ID"
wait_bot_idle "$SPOKE_ID"

echo "== prod-readiness guards: webhook probing, Bots off, disabled bot, event routines"
# Unknown routine answers exactly like a wrong secret (no routine-id probing).
UNK_OUT=$TMP/wh_unknown.json; BAD_OUT=$TMP/wh_bad.json
UNK_CODE=$(command curl -s -o "$UNK_OUT" -w '%{http_code}' -X POST "$BASE/v1/webhooks/routines/rtn_doesnotexist" -H "Authorization: Bearer $NEW_SEC" -d '{}')
BAD_CODE=$(command curl -s -o "$BAD_OUT" -w '%{http_code}' -X POST "$BASE/v1/webhooks/routines/$WH_ID" -H "Authorization: Bearer wrong" -d '{}')
[ "$UNK_CODE" = 401 ] && [ "$BAD_CODE" = 401 ] || fail "unknown routine=$UNK_CODE wrong secret=$BAD_CODE, want 401/401"
cmp -s "$UNK_OUT" "$BAD_OUT" || fail "unknown-routine and wrong-secret webhook bodies differ"
# Bots off: both the bots API and the plain session API (what the bot chat uses) refuse; webhooks report disabled.
post PATCH /v1/bots/settings '{"enabled":false}' | jget 'd["settings"]["enabled"]' | grep -qx False || fail "turning Bots off failed"
[ "$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/v1/bots/$SPOKE_ID/messages" -H 'content-type: application/json' -d '{"text":"hi"}')" = 409 ] || fail "bots API accepted a message with Bots off"
[ "$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/v1/projects/__bots__/sessions/$SPOKE_SID/messages" -H 'content-type: application/json' -d '{"text":"hi"}')" = 409 ] || fail "session API accepted a message with Bots off"
[ "$(command curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/v1/webhooks/routines/$WH_ID" -H "Authorization: Bearer $NEW_SEC" -d '{}')" = 409 ] || fail "webhook ran with Bots off"
post PATCH /v1/bots/settings '{"enabled":true}' >/dev/null
# A disabled bot refuses messages on the session API too.
post PATCH "/v1/bots/$SPOKE_ID" '{"enabled":false}' >/dev/null
[ "$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/v1/projects/__bots__/sessions/$SPOKE_SID/messages" -H 'content-type: application/json' -d '{"text":"hi"}')" = 409 ] || fail "session API accepted a message for a disabled bot"
post PATCH "/v1/bots/$SPOKE_ID" '{"enabled":true}' >/dev/null
# Event routines need a supported event_type.
[ "$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/v1/bots/$SPOKE_ID/routines" -H 'content-type: application/json' -d '{"name":"Dead","instruction":"x","trigger_kind":"event"}')" = 400 ] || fail "event routine without event_type accepted"
EV=$(post POST "/v1/bots/$SPOKE_ID/routines" '{"name":"After hub","instruction":"Review the hub turn","trigger_kind":"event","event_filter":{"event_type":"bot.turn_finished","bot":"chief-of-staff"},"enabled":false}')
[ "$(echo "$EV" | jget 'd["routine"]["event_filter"]["event_type"]')" = bot.turn_finished ] || fail "event routine not created: $EV"

echo "== library & computer controls"
LIB_ID=$(post POST "/v1/bots/$SPOKE_ID/library" '{"kind":"file","title":"QA_PASS6.md","path_or_url":"bots/octo-bot/QA_PASS6.md","mime_type":"text/markdown","size_bytes":1024}' | jget 'd["item"]["id"]')
post PATCH "/v1/bots/$SPOKE_ID/library/$LIB_ID" '{"pinned":true}' | jget 'd["item"]["pinned"]' | grep -qx True || fail "library pin failed"
post POST /v1/bots/computer/wake '{}' | jget 'd["computer"]["backend_kind"]' | grep -qx local_workspace || fail "computer wake failed"
post POST /v1/bots/computer/reset-temp '{}' >/dev/null

echo "== persistence across harness restart"
kill "$HARNESS_PID"
wait "$HARNESS_PID" 2>/dev/null || true
start_harness
BOT_COUNT=$(curl -fsS "$BASE/v1/bots" | jget 'len(d["bots"])')
[ "$BOT_COUNT" = 2 ] || fail "expected 2 bots after restart, got $BOT_COUNT"
LIB_COUNT=$(curl -fsS "$BASE/v1/bots/$SPOKE_ID/library?pinned=1" | jget 'len(d["items"])')
[ "$LIB_COUNT" = 1 ] || fail "expected 1 pinned library item after restart, got $LIB_COUNT"
SKILL_COUNT=$(curl -fsS "$BASE/v1/bot-skills" | jget 'len(d["skills"])')
[ "$SKILL_COUNT" = 1 ] || fail "expected 1 skill after restart, got $SKILL_COUNT"
[ "$(curl -fsS "$BASE/v1/projects" | jget 'len(d["projects"])')" = 0 ] || fail "__bots__ leaked after restart"

echo "PASS: e2e-bots.sh"
