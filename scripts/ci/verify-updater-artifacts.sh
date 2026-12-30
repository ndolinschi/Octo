#!/usr/bin/env bash
# Verify Tauri updater outputs (signature, manifest, codesign of the .app inside the tarball).
set -euo pipefail

: "${VERSION:?}"
: "${REPO:?}"
: "${TAG:?}"

TAR_NAME="Octo-${VERSION}-macos-aarch64.app.tar.gz"
TAR="release-artifacts/$TAR_NAME"
SIG="release-artifacts/${TAR_NAME}.sig"
MANIFEST="release-artifacts/latest.json"

test -f "$TAR"
test -f "$SIG"
test -f "$MANIFEST"

PUB_FILE="$(mktemp)"
cleanup_pub() { rm -f "$PUB_FILE"; }
trap cleanup_pub EXIT
if [[ -n "${PUBKEY_FILE:-}" && -f "$PUBKEY_FILE" ]]; then
  cp -f "$PUBKEY_FILE" "$PUB_FILE"
elif [[ -n "${PUBKEY:-}" ]]; then
  if printf '%s' "$PUBKEY" | base64 -d >"$PUB_FILE" 2>/dev/null && grep -q '^untrusted comment:' "$PUB_FILE"; then
    :
  else
    printf '%s\n' "$PUBKEY" >"$PUB_FILE"
  fi
else
  echo "need PUBKEY_FILE or PUBKEY" >&2
  exit 1
fi

echo "Verifying minisign signature for $TAR_NAME"
if ! command -v minisign >/dev/null 2>&1; then
  brew install minisign
fi
minisign -Vm "$TAR" -P "$PUB_FILE" -x "$SIG"

node -e "
const fs = require('node:fs');
const m = JSON.parse(fs.readFileSync('${MANIFEST}', 'utf8'));
const sig = fs.readFileSync('${SIG}', 'utf8').trim();
const plat = m.platforms?.['darwin-aarch64'];
if (m.version !== '${VERSION}') throw new Error('latest.json version mismatch');
if (!plat?.url?.includes('${TAG}')) throw new Error('latest.json url missing tag');
if (plat.signature.trim() !== sig) throw new Error('latest.json signature mismatch');
if (!m.notes || !String(m.notes).trim()) throw new Error('latest.json notes empty');
console.log('latest.json fields OK');
"

VERIFY_DIR="$(mktemp -d)"
trap 'rm -rf "$VERIFY_DIR"; rm -f "$PUB_FILE"' EXIT
tar -xzf "$TAR" -C "$VERIFY_DIR"
APP_PATH="$(find "$VERIFY_DIR" -maxdepth 2 -name '*.app' -print -quit)"
test -d "$APP_PATH"
codesign --verify --deep --strict "$APP_PATH"
echo "codesign --verify --deep --strict OK for app inside tarball"