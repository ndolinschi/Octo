#!/usr/bin/env bash
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
TMP=$(mktemp -d)
PIDS=()
cleanup() { for p in "${PIDS[@]:-}"; do kill "$p" 2>/dev/null || true; done; rm -rf "$TMP"; }
trap cleanup EXIT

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
source "$ROOT/scripts/lib-ports.sh"
wait_http "http://127.0.0.1:$RP/health" "$WAIT"

HARNESS_DEFAULT_ACCESS=full HARNESS_NO_BUILTIN_PLUGINS=1 ANTHROPIC_API_KEY=mock \
  "$TMP/harness" serve --addr "127.0.0.1:$HP" --data-dir "$TMP/h1" --base-url "http://127.0.0.1:$RP/autoroute" >"$TMP/h1.log" 2>&1 & PIDS+=($!)
wait_http "http://127.0.0.1:$HP/health" "$WAIT"

curl -fsS -X POST "http://127.0.0.1:$RP/autoroute/v1/compose/step" \
  -H 'content-type: application/json' \
  -d '{"prompt":"Fix unit tests in src/main.rs","telemetry":{"step_idx":1,"tokens_in":800,"tokens_out":120}}' \
  | tee "$TMP/compose.json"
python3 - "$TMP/compose.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
dec = d["decision"]
assert dec["l1_model_used"].startswith("onnx:"), dec
print("ok l1_model_used=", dec["l1_model_used"])
PY

echo "e2e-router-ml OK"