#!/usr/bin/env bash
# C5: harness -> router main chain (step_classifier=local_model) -> mock upstream; // pragma: allowlist secret
# Assert a call whose tier was decided by local ONNX (trigger classify, classifier.applied).
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
TMP=$(mktemp -d)
PIDS=()
cleanup() { for p in "${PIDS[@]:-}"; do kill "$p" 2>/dev/null || true; done; rm -rf "$TMP"; }
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

if [[ -z "${ORT_DYLIB_PATH:-}" ]]; then
  for cand in \
    "${HOME}/.local/lib/python3.12/site-packages/onnxruntime/capi/libonnxruntime.so.1.32.0" \
    /usr/lib/libonnxruntime.so \
    /usr/lib/x86_64-linux-gnu/libonnxruntime.so; do
    if [[ -f "$cand" ]]; then
      export ORT_DYLIB_PATH="$cand"
      break
    fi
  done
fi
if [[ -z "${OCTO_ML_MODELS_DIR:-}" ]]; then
  echo "SKIP: OCTO_ML_MODELS_DIR not set" >&2
  exit 0
fi
if [[ ! -f "$OCTO_ML_MODELS_DIR/octo_router_v7_int8.onnx" ]]; then
  echo "FAIL: ONNX weights missing under OCTO_ML_MODELS_DIR=$OCTO_ML_MODELS_DIR" >&2
  exit 1
fi

source "$ROOT/scripts/lib-ports.sh"
pick_port E2E_ROUTER_PORT 8811
pick_port E2E_MOCK_PORT 8812
pick_port E2E_HARNESS_PORT 8815
RP=$E2E_ROUTER_PORT MP=$E2E_MOCK_PORT HP=$E2E_HARNESS_PORT
WAIT=${E2E_WAIT_SECS:-60}

export HARNESS_API_TOKEN="e2e-ml-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
curl_h() {
  case "$*" in
    *127.0.0.1:$RP*|*127.0.0.1:$MP*) command curl --max-time 60 "$@" ;;
    *) command curl --max-time 60 -H "Authorization: Bearer $HARNESS_API_TOKEN" "$@" ;;
  esac
}
jget() { python3 -c "import json,sys; d=json.load(sys.stdin); print($1)"; }

(cd "$ROOT/apps/harness" && go build -o "$TMP/harness" ./cmd/harness && go build -o "$TMP/mockllm" ./examples/mockllm)
cargo build -p octo --features ml-onnx --manifest-path "$ROOT/Cargo.toml"

cp -r "$ROOT/apps/router/config" "$TMP/config"
sed -i "s|^bind_addr = .*|bind_addr = \"127.0.0.1:$RP\"|" "$TMP/config/server.toml"
sed -i "s|^messages_url = .*|messages_url = \"http://127.0.0.1:$MP/v1/messages\"|" "$TMP/config/openrouter.toml"
sed -i "s|^database_path = .*|database_path = \"$TMP/history.sqlite\"|" "$TMP/config/history.toml"
sed -i "s|^v7_model_dir = .*|v7_model_dir = \"$OCTO_ML_MODELS_DIR\"|" "$TMP/config/autoroute.toml"
sed -i "s|^step_classifier = .*|step_classifier = \"local_model\"|" "$TMP/config/autoroute.toml"

"$TMP/mockllm" --addr "127.0.0.1:$MP" --delay 1ms >"$TMP/mock.log" 2>&1 & PIDS+=($!)
OCTO_CONFIG="$TMP/config" "$ROOT/target/debug/octo" >"$TMP/router.log" 2>&1 & PIDS+=($!)
wait_http "http://127.0.0.1:$RP/health" "$WAIT"
curl -fsS "http://127.0.0.1:$RP/health" | grep -q '"service":"octo"' || fail "router not up"

HARNESS_DEFAULT_ACCESS=full HARNESS_NO_BUILTIN_PLUGINS=1 ANTHROPIC_API_KEY=mock \
  "$TMP/harness" serve --addr "127.0.0.1:$HP" --data-dir "$TMP/h1" --base-url "http://127.0.0.1:$RP/autoroute" >"$TMP/h1.log" 2>&1 & PIDS+=($!)
wait_http "http://127.0.0.1:$HP/health" "$WAIT"

mkdir -p "$TMP/ws"
PROJ=$(curl_h -fsS -X POST "http://127.0.0.1:$HP/v1/projects" -H 'content-type: application/json' \
  -d "{\"name\":\"ml-e2e\",\"max_depth\":1,\"folders\":[{\"path\":\"$TMP/ws\"}]}" | jget 'd["id"]')
# [auto] spawns a sub-agent; ONNX classifies the task and can beat the orchestrator tier hint (trigger classify).
curl_h -fsS -X POST "http://127.0.0.1:$HP/v1/projects/$PROJ/messages" -H 'content-type: application/json' \
  -d '{"text":"[auto] Fix unit tests in src/main.rs"}' >/dev/null
end=$((SECONDS + WAIT * 2))
st=""
while [[ $SECONDS -lt $end ]]; do
  sleep 0.3
  st=$(curl_h -fsS "http://127.0.0.1:$HP/v1/projects/$PROJ" | jget 'd["status"]')
  [[ "$st" == idle ]] && break
done
[[ "$st" == idle ]] || fail "project did not go idle (status=$st)"

python3 - "$TMP/history.sqlite" <<'PY'
import json, sqlite3, sys

db = sys.argv[1]
conn = sqlite3.connect(db)
rows = conn.execute(
    "SELECT request_id, record FROM autoroute_calls ORDER BY seq ASC"
).fetchall()

print("call_records_summary:")
for rid, raw in rows:
    rec = json.loads(raw)
    clf = rec.get("classifier") or {}
    print(
        f"  {rid}: tier={rec.get('tier')} trigger={rec.get('trigger')} "
        f"decided_by={rec.get('decided_by')} classifier="
        f"{clf.get('source')} applied={clf.get('applied')} model={clf.get('model')}"
    )
    db = rec.get("decided_by")
    if not db or db == "none":
        print(f"decided_by missing on {rid}: {rec}", file=sys.stderr)
        sys.exit(1)
    applied = clf.get("applied") is True
    clf_won = db in ("classify", "reclassify")
    if clf_won != applied:
        print(
            f"applied/decided_by mismatch on {rid}: decided_by={db} applied={clf.get('applied')}",
            file=sys.stderr,
        )
        sys.exit(1)

hit = None
for rid, raw in rows:
    rec = json.loads(raw)
    clf = rec.get("classifier") or {}
    if clf.get("source") != "local_model":
        continue
    if rec.get("trigger") != "classify":
        continue
    if clf.get("applied") is not True:
        continue
    hit = (rid, rec, clf)
    break

if not hit:
    print("no local_model classify+applied call in autoroute_calls", file=sys.stderr)
    sys.exit(1)

rid, rec, clf = hit
assert clf.get("model", "").startswith("onnx:"), rec
assert not clf.get("fallback_reason"), rec
assert rec.get("decided_by") == "classify", rec
print("request_id:", rid)
print("call_record_classifier:", json.dumps(clf, ensure_ascii=False))
print("call_row:", json.dumps(rec, ensure_ascii=False))
PY

echo "e2e-router-ml OK"