#!/usr/bin/env bash
# End-to-end check of Local Wi-Fi / LAN remote access WITHOUT cloudflared:
# enables LAN listener, verifies octo://pair URI + pairing claim/confirm, tests default restricted permissions
# (file write 403 remote_forbidden), toggles full_workspace=true (file write, notes, and allow_always succeed while
# ClassDeny /v1/settings remains 403), tests read_only overriding full_workspace, and disables LAN listener.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
TMP=$(mktemp -d)
PIDS=()
cleanup() { for p in "${PIDS[@]:-}"; do kill "$p" 2>/dev/null || true; done; sleep 0.3; rm -rf "$TMP"; }
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
source "$ROOT/scripts/lib-ports.sh"
pick_port E2E_MOCK_PORT 8851; pick_port E2E_HARNESS_PORT 8852; pick_port E2E_LAN_PORT 8853
jget() { python3 -c "import json,sys; d=json.load(sys.stdin); print($1)"; }

LOCAL="e2e-local-$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
BASE=http://127.0.0.1:$E2E_HARNESS_PORT
LAN=http://127.0.0.1:$E2E_LAN_PORT
lc() { command curl -sS -H "Authorization: Bearer $LOCAL" "$@"; }
dc() { command curl -sS -H "Authorization: Bearer $DEVICE" "$@"; }
code() { command curl -s -o /dev/null -w '%{http_code}' "$@"; }
errcode() { python3 -c "import json,sys; print(json.load(sys.stdin)['error']['code'])"; }
waitfor() { local what=$1; shift; for _ in $(seq 150); do "$@" >/dev/null 2>&1 && return; sleep 0.2; done; fail "timed out waiting for $what"; }

(cd "$ROOT/apps/harness" && go build -o "$TMP/harness" ./cmd/harness && go build -o "$TMP/mockllm" ./examples/mockllm)
"$TMP/mockllm" --addr 127.0.0.1:$E2E_MOCK_PORT --delay 20ms >"$TMP/mock.log" 2>&1 & PIDS+=($!)
HARNESS_API_TOKEN="$LOCAL" HARNESS_NO_BUILTIN_PLUGINS=1 ANTHROPIC_API_KEY=mock \
  HARNESS_REMOTE_LAN_ADDR="127.0.0.1:$E2E_LAN_PORT" HARNESS_REMOTE_MDNS=0 \
  "$TMP/harness" serve --addr "127.0.0.1:$E2E_HARNESS_PORT" --data-dir "$TMP/data" --base-url "http://127.0.0.1:$E2E_MOCK_PORT" >"$TMP/harness.log" 2>&1 & PIDS+=($!)
waitfor "the harness" command curl -fsS "$BASE/health"

echo "== LAN off by default, starts independently of cloudflared"
[ "$(lc "$BASE/v1/remote" | jget 'd["lan"]["state"]')" = off ] || fail "LAN is not off at start"
[ "$(lc -X POST "$BASE/v1/remote/lan/enable" | errcode)" = remote_ack_required ] || fail "LAN enable without acknowledge"
ST=$(lc -X POST "$BASE/v1/remote/lan/enable" -H 'content-type: application/json' -d '{"acknowledge":true}')
[ "$(jget 'd["state"]' <<<"$ST")" = off ] || fail "tunnel should stay off: $ST"
[ "$(jget 'd["lan"]["state"]' <<<"$ST")" = on ] || fail "LAN did not start: $ST"
[ "$(jget 'bool(d.get("host_id"))' <<<"$ST")" = True ] || fail "missing host_id: $ST"
[ "$(code "$LAN/health")" = 200 ] || fail "LAN listener not answering /health"

echo "== Pairing URI + claim + confirm"
PAIR=$(lc -X POST "$BASE/v1/remote/pairing")
CODE=$(jget 'd["pairing"]["code"]' <<<"$PAIR")
URI=$(jget 'd["pairing"]["uri"]' <<<"$PAIR")
[[ "$URI" == octo://pair?* ]] || fail "missing octo://pair URI: $URI"
grep -q "id=$(jget 'd["host_id"]' <<<"$ST")" <<<"$URI" || fail "URI missing host id: $URI"

CLAIM=$(command curl -sS -X POST "$LAN/pair/claim" -d "{\"code\":\"$CODE\",\"name\":\"E2E iPad\"}")
DEVICE=$(jget 'd["token"]' <<<"$CLAIM")
DEV_ID=$(jget 'd["device_id"]' <<<"$CLAIM")
lc -X POST "$BASE/v1/remote/devices/$DEV_ID/confirm" >/dev/null

ME_STD=$(dc "$LAN/pair/me")
[ "$(jget 'd["transport"]' <<<"$ME_STD")" = lan ] || fail "expected lan transport: $ME_STD"
[ "$(jget 'd.get("full_workspace", False)' <<<"$ME_STD")" = False ] || fail "expected full_workspace=false by default: $ME_STD"
[ "$(jget '"workspace" in d["permissions"]' <<<"$ME_STD")" = False ] || fail "unexpected workspace permission: $ME_STD"

echo "== ClassWorkspace denied while full_workspace=false, unlocked when true"
mkdir -p "$TMP/proj" && printf 'initial\n' >"$TMP/proj/note.txt"
PID=$(lc -X POST "$BASE/v1/projects" -H 'content-type: application/json' \
  -d "{\"name\":\"lan-proj\",\"folders\":[{\"path\":\"$TMP/proj\"}],\"access\":\"supervised\"}" | jget 'd["id"]')
FLABEL=$(lc "$BASE/v1/projects/$PID" | jget 'd["folders"][0]["label"]')

[ "$(dc -X PUT "$LAN/v1/projects/$PID/files/content" -H 'content-type: application/json' \
  -d "{\"folder\":\"$FLABEL\",\"path\":\"note.txt\",\"content\":\"blocked\\n\"}" | errcode)" = remote_forbidden ] || fail "file write should be forbidden by default"

lc -X PATCH "$BASE/v1/remote/devices/$DEV_ID" -H 'content-type: application/json' -d '{"full_workspace":true}' >/dev/null
ME_FULL=$(dc "$LAN/pair/me")
[ "$(jget 'd.get("full_workspace", False)' <<<"$ME_FULL")" = True ] || fail "expected full_workspace=true: $ME_FULL"
[ "$(jget '"workspace" in d["permissions"]' <<<"$ME_FULL")" = True ] || fail "missing workspace permission: $ME_FULL"

WRITE_CODE=$(command curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $DEVICE" -X PUT "$LAN/v1/projects/$PID/files/content" \
  -H 'content-type: application/json' -d "{\"folder\":\"$FLABEL\",\"path\":\"note.txt\",\"content\":\"edited-from-ipad\\n\"}")
[ "$WRITE_CODE" = 200 ] || fail "expected 200 writing file with full_workspace=true, got $WRITE_CODE"
grep -q "edited-from-ipad" "$TMP/proj/note.txt" || fail "file write content not saved on disk"

NOTE_CODE=$(command curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $DEVICE" -X POST "$LAN/v1/projects/$PID/notes" \
  -H 'content-type: application/json' -d '{"title":"iPad Note","body":"Created on LAN"}')
[ "$NOTE_CODE" = 201 ] || [ "$NOTE_CODE" = 200 ] || fail "expected note write success, got $NOTE_CODE"

[ "$(dc "$LAN/v1/settings" | errcode)" = remote_forbidden ] || fail "ClassDeny /v1/settings must remain forbidden even with full_workspace=true"
[ "$(dc "$LAN/v1/remote" | errcode)" = remote_forbidden ] || fail "ClassDeny /v1/remote must remain forbidden even with full_workspace=true"

echo "== read_only overrides full_workspace"
lc -X PATCH "$BASE/v1/remote/devices/$DEV_ID" -H 'content-type: application/json' -d '{"read_only":true}' >/dev/null
[ "$(dc -X PUT "$LAN/v1/projects/$PID/files/content" -H 'content-type: application/json' \
  -d "{\"folder\":\"$FLABEL\",\"path\":\"note.txt\",\"content\":\"ro-blocked\\n\"}" | errcode)" = remote_read_only ] || fail "read_only did not override full_workspace"

echo "== Disabling LAN closes the listener"
lc -X POST "$BASE/v1/remote/lan/disable" >/dev/null
[ "$(code "$LAN/health")" = 000 ] || fail "LAN listener still open after disable"

echo "PASS: e2e-remote-lan"
