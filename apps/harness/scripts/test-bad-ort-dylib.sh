#!/usr/bin/env bash
# Start router with invalid ORT_DYLIB_PATH; must not panic and must return L1 fallback on compose/step.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
TMP=$(mktemp -d)
PID=""
cleanup() { [[ -n "${PID:-}" ]] && kill "$PID" 2>/dev/null || true; rm -rf "$TMP"; }
trap cleanup EXIT

: "${OCTO_ML_MODELS_DIR:?set OCTO_ML_MODELS_DIR}"

source "$ROOT/scripts/lib-ports.sh"
pick_port E2E_ROUTER_PORT 8821
RP=$E2E_ROUTER_PORT
WAIT=${E2E_WAIT_SECS:-60}

cargo build -p octo --features ml-onnx --manifest-path "$ROOT/Cargo.toml" >/dev/null

cp -r "$ROOT/apps/router/config" "$TMP/config"
sed -i "s|^bind_addr = .*|bind_addr = \"127.0.0.1:$RP\"|" "$TMP/config/server.toml"
sed -i "s|^v7_model_dir = .*|v7_model_dir = \"$OCTO_ML_MODELS_DIR\"|" "$TMP/config/autoroute.toml"

BOGUS="$TMP/libonnxruntime.so.bogus"
echo 'not-a-dylib' >"$BOGUS"
export ORT_DYLIB_PATH="$BOGUS"

OCTO_CONFIG="$TMP/config" "$ROOT/target/debug/octo" >"$TMP/router.log" 2>&1 & PID=$!
wait_http "http://127.0.0.1:$RP/health" "$WAIT"

BODY=$(curl -sfS -X POST "http://127.0.0.1:$RP/autoroute/v1/compose/step" \
  -H 'content-type: application/json' \
  -d '{"prompt":"Fix unit tests","telemetry":{"step_idx":1,"tokens_in":800,"tokens_out":120}}')
echo "$BODY" | grep -q '"l1_model_used":"fallback"'
echo "$BODY" | grep -Eq '"l1_fallback_reason":"ort_dylib_(missing|load_failed)"'
echo "bad ORT_DYLIB_PATH: router healthy, compose returned ort_dylib fallback (see router.log if needed)"