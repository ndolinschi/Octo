#!/usr/bin/env bash
# Fetch and/or verify Octo Real v7 Router ONNX int8 + tokenizer weights.
# Selected attempt: attempt_03 (bge-small-en-v1.5-v7-real-attempt03)
#
# Weights are NOT stored in git. They live in the maintainer's private Google Drive.
# Default mode verifies an existing local directory (passed as $1 or
# $OCTO_ML_MODELS_DIR) against SHA-256 hashes from config_patch.json.
# Pass --from-drive to download; Drive file IDs are supplied via env vars
# (OCTO_ROUTER_DRIVE_ID_ONNX, OCTO_ROUTER_DRIVE_ID_TOK_JSON,
# OCTO_ROUTER_DRIVE_ID_TOK_CFG, OCTO_ROUTER_DRIVE_ID_CFG_PATCH) and access needs
# GDRIVE_ACCESS_TOKEN (or files shared with you). IDs are not published here.
set -euo pipefail

ATTEMPT="attempt_03"
DRIVE_ID_ONNX="${OCTO_ROUTER_DRIVE_ID_ONNX:-}"
DRIVE_ID_TOK_JSON="${OCTO_ROUTER_DRIVE_ID_TOK_JSON:-}"
DRIVE_ID_TOK_CFG="${OCTO_ROUTER_DRIVE_ID_TOK_CFG:-}"
DRIVE_ID_CFG_PATCH="${OCTO_ROUTER_DRIVE_ID_CFG_PATCH:-}"

EXPECTED_ONNX_SHA256="ee1b7cfcb637810a5299998e51c1ed96bced7fae6deffbe525de952878fcd1cf"
EXPECTED_TOK_SHA256="d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66"
EXPECTED_TOK_CFG_SHA256="649e41f8cf1cb1b67acc193795ccaef07bcaa3c4e0fc7d286ba8255fab79cffa"

FROM_DRIVE=0
DEST_DIR=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --from-drive) FROM_DRIVE=1; shift ;;
    -h|--help)
      echo "Usage: $0 [--from-drive] [MODELS_DIR]"
      echo "  MODELS_DIR defaults to \$OCTO_ML_MODELS_DIR"
      exit 0
      ;;
    *) DEST_DIR="$1"; shift ;;
  esac
done

if [[ -z "$DEST_DIR" ]]; then
  DEST_DIR="${OCTO_ML_MODELS_DIR:-}"
  if [[ -z "$DEST_DIR" ]]; then
    echo "ERROR: pass MODELS_DIR or set OCTO_ML_MODELS_DIR" >&2
    exit 1
  fi
fi

download_drive_file() {
  local file_id="$1"
  local out_path="$2"
  mkdir -p "$(dirname "$out_path")"
  if [[ -n "${GDRIVE_ACCESS_TOKEN:-}" ]]; then
    curl -fsSL -H "Authorization: Bearer ${GDRIVE_ACCESS_TOKEN}"       "https://www.googleapis.com/drive/v3/files/${file_id}?alt=media"       -o "$out_path"
  elif command -v gdown >/dev/null 2>&1; then
    gdown --id "$file_id" -O "$out_path"
  else
    curl -fsSL "https://drive.usercontent.google.com/download?id=${file_id}&export=download&confirm=t"       -o "$out_path"
  fi
}

if [[ "$FROM_DRIVE" -eq 1 ]]; then
  for v in DRIVE_ID_ONNX DRIVE_ID_TOK_JSON DRIVE_ID_TOK_CFG DRIVE_ID_CFG_PATCH; do
    if [[ -z "${!v}" ]]; then echo "ERROR: --from-drive needs OCTO_ROUTER_${v} set" >&2; exit 1; fi
  done
  echo "[fetch] Downloading ${ATTEMPT} artifacts into ${DEST_DIR}..."
  download_drive_file "$DRIVE_ID_ONNX" "${DEST_DIR}/octo_router_v7_int8.onnx"
  download_drive_file "$DRIVE_ID_TOK_JSON" "${DEST_DIR}/tokenizer/tokenizer.json"
  download_drive_file "$DRIVE_ID_TOK_CFG" "${DEST_DIR}/tokenizer/tokenizer_config.json"
  download_drive_file "$DRIVE_ID_CFG_PATCH" "${DEST_DIR}/config_patch.json"
fi

if [[ ! -d "$DEST_DIR" ]]; then
  echo "ERROR: Models directory not found: ${DEST_DIR}" >&2
  exit 1
fi

# Read expected SHA-256 from config_patch.json when present
CFG_PATCH="${DEST_DIR}/config_patch.json"
if [[ -f "$CFG_PATCH" ]] && command -v python3 >/dev/null 2>&1; then
  CFG_ONNX_SHA="$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d.get("onnx_sha256",""))' "$CFG_PATCH")"
  CFG_TOK_SHA="$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d.get("tokenizer_sha256",""))' "$CFG_PATCH")"
  [[ -n "$CFG_ONNX_SHA" ]] && EXPECTED_ONNX_SHA256="$CFG_ONNX_SHA"
  [[ -n "$CFG_TOK_SHA" ]] && EXPECTED_TOK_SHA256="$CFG_TOK_SHA"
fi

verify_sha256() {
  local path="$1"
  local expected="$2"
  if [[ ! -f "$path" ]]; then
    echo "ERROR: Missing file: $path" >&2
    exit 1
  fi
  local actual
  actual="$(sha256sum "$path" | awk '{print $1}')"
  if [[ "$actual" != "$expected" ]]; then
    echo "ERROR: SHA-256 mismatch for $path" >&2
    echo "  expected: $expected" >&2
    echo "  actual:   $actual" >&2
    exit 1
  fi
  echo "OK  $path  sha256=$actual"
}

verify_sha256 "${DEST_DIR}/octo_router_v7_int8.onnx" "$EXPECTED_ONNX_SHA256"
verify_sha256 "${DEST_DIR}/tokenizer/tokenizer.json" "$EXPECTED_TOK_SHA256"
if [[ -f "${DEST_DIR}/tokenizer/tokenizer_config.json" ]]; then
  verify_sha256 "${DEST_DIR}/tokenizer/tokenizer_config.json" "$EXPECTED_TOK_CFG_SHA256"
fi
echo "ALL CHECKS PASSED (${ATTEMPT} @ ${DEST_DIR})"