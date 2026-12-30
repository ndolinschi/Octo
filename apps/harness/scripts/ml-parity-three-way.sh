#!/usr/bin/env bash
# C3: three-way parity (Python JSONL vs router compose/step vs @octo/mcp routeRequest).
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
TMP=$(mktemp -d)
PIDS=()
cleanup() { for p in "${PIDS[@]:-}"; do kill "$p" 2>/dev/null || true; done; rm -rf "$TMP"; }
trap cleanup EXIT

: "${OCTO_ML_MODELS_DIR:?set OCTO_ML_MODELS_DIR}"
: "${OCTO_ML_PARITY_JSONL:?set OCTO_ML_PARITY_JSONL}"
OUT_LOG="${OCTO_ML_PARITY_THREE_WAY_LOG:-$TMP/three-way.log}"
PARITY_REPO_ROOT="$ROOT"
parity_log_header() {
  {
    echo "=== ml-parity-three-way ==="
    echo "command: OCTO_ML_PARITY_THREE_WAY_LOG=$OUT_LOG bash $PARITY_REPO_ROOT/apps/harness/scripts/ml-parity-three-way.sh"
    if git -C "$PARITY_REPO_ROOT" rev-parse HEAD >/dev/null 2>&1; then
      echo "sha: $(git -C "$PARITY_REPO_ROOT" rev-parse HEAD)"
    fi
    echo "started: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  } >"$OUT_LOG"
}
parity_log_header

if [[ -z "${ORT_DYLIB_PATH:-}" ]]; then
  for cand in \
    "${HOME}/.local/lib/python3.12/site-packages/onnxruntime/capi/libonnxruntime.so.1.32.0" \
    /usr/lib/libonnxruntime.so; do
    [[ -f "$cand" ]] && export ORT_DYLIB_PATH="$cand" && break
  done
fi

source "$ROOT/scripts/lib-ports.sh"
pick_port E2E_ROUTER_PORT 8813
RP=$E2E_ROUTER_PORT
WAIT=${E2E_WAIT_SECS:-60}

cargo build -p octo --features ml-onnx --manifest-path "$ROOT/Cargo.toml"
COREPACK_HOME="${COREPACK_HOME:-/tmp/corepack}" pnpm --filter @octo/mcp build

cp -r "$ROOT/apps/router/config" "$TMP/config"
sed -i "s|^bind_addr = .*|bind_addr = \"127.0.0.1:$RP\"|" "$TMP/config/server.toml"
sed -i "s|^v7_model_dir = .*|v7_model_dir = \"$OCTO_ML_MODELS_DIR\"|" "$TMP/config/autoroute.toml"
sed -i 's|^cascade_mode = .*|cascade_mode = "eval_lift"|' "$TMP/config/autoroute.toml"

start_router() {
  OCTO_CONFIG="$TMP/config" "$@" "$ROOT/target/debug/octo" >"$TMP/router.log" 2>&1 &
  PIDS+=($!)
  wait_http "http://127.0.0.1:$RP/health" "$WAIT"
}

export OCTO_ROUTER_URL="http://127.0.0.1:$RP"
export OCTO_ML_PARITY_EXPECTED_ROWS="${OCTO_ML_PARITY_EXPECTED_ROWS:-200}"

start_router env
export OCTO_ML_PARITY_PHASE=language
export OCTO_ML_PARITY_SUMMARY_OUT="${OCTO_ML_PARITY_SUMMARY_OUT:-$TMP/three-way-summary-language.json}"
node "$ROOT/packages/mcp/scripts/parity-three-way.mjs" 2>&1 | tee -a "$OUT_LOG"

for p in "${PIDS[@]:-}"; do kill "$p" 2>/dev/null || true; done
PIDS=()
start_router env OCTO_ML_PARITY_IGNORE_LANGUAGE=1
export OCTO_ML_PARITY_PHASE=onnx200
export OCTO_ML_PARITY_SUMMARY_OUT="${OCTO_ML_PARITY_SUMMARY_ONNX_OUT:-$TMP/three-way-summary-onnx200.json}"
node "$ROOT/packages/mcp/scripts/parity-three-way.mjs" 2>&1 | tee -a "$OUT_LOG"

echo "ml-parity-three-way OK (log: $OUT_LOG)"