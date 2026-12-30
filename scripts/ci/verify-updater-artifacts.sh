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

if [[ -z "${PUBKEY_FILE:-}" || ! -f "$PUBKEY_FILE" ]]; then
  echo "need PUBKEY_FILE" >&2
  exit 1
fi

ROOT="$(pwd)"
TAR_ABS="$ROOT/$TAR"
SIG_ABS="$ROOT/$SIG"
PUBKEY_ABS="$(cd "$(dirname "$PUBKEY_FILE")" && pwd)/$(basename "$PUBKEY_FILE")"

echo "Verifying Tauri updater signature for $TAR_NAME"
(
  cd apps/desktop/src-tauri
  cargo run --quiet --bin verify-updater-sig --release -- \
    "$TAR_ABS" "$SIG_ABS" "$PUBKEY_ABS" "$VERSION"
)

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
trap 'rm -rf "$VERIFY_DIR"' EXIT
tar -xzf "$TAR" -C "$VERIFY_DIR"
APP_PATH="$(find "$VERIFY_DIR" -maxdepth 2 -name '*.app' -print -quit)"
test -d "$APP_PATH"
codesign --verify --deep --strict "$APP_PATH"
echo "codesign --verify --deep --strict OK for app inside tarball"