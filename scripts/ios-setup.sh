#!/usr/bin/env bash
# First-time setup and build helper for the native iPadOS / iOS wrapper (apps/ios).
# Must be run on macOS with Xcode (iOS SDK) installed.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
IOS_DIR="$ROOT/apps/ios"
TAURI_DIR="$IOS_DIR/src-tauri"
PLIST_SRC="$TAURI_DIR/Info.ios.plist"
PLIST_DST="$TAURI_DIR/gen/apple/octo-ios_iOS/Info.plist"

if [ "$(uname -s)" != "Darwin" ]; then
  echo "error: Xcode and iOS builds require macOS (current OS: $(uname -s))." >&2
  exit 1
fi

if ! command -v xcodebuild >/dev/null 2>&1; then
  echo "error: Xcode is required (xcodebuild not found on PATH)." >&2
  exit 1
fi

if ! command -v rustup >/dev/null 2>&1; then
  echo "error: rustup is required to add Apple iOS Rust targets." >&2
  exit 1
fi

echo "== Ensuring Rust iOS targets are installed"
rustup target add aarch64-apple-ios aarch64-apple-ios-sim x86_64-apple-ios

echo "== Installing JS dependencies and building @octo/ios dist"
cd "$ROOT"
pnpm install
pnpm --filter @octo/ios build

if [ ! -d "$TAURI_DIR/gen/apple" ]; then
  echo "== Generating Xcode project (tauri ios init)"
  pnpm --filter @octo/ios tauri ios init
fi

if [ -f "$PLIST_SRC" ] && [ -f "$PLIST_DST" ]; then
  echo "== Merging Info.ios.plist entries into generated Xcode Info.plist"
  if command -v /usr/libexec/PlistBuddy >/dev/null 2>&1; then
    TMP_MERGED=$(mktemp)
    python3 - "$PLIST_DST" "$PLIST_SRC" "$TMP_MERGED" <<'PY'
import plistlib, sys
base_path, overlay_path, out_path = sys.argv[1], sys.argv[2], sys.argv[3]
with open(base_path, "rb") as f:
    base = plistlib.load(f)
with open(overlay_path, "rb") as f:
    overlay = plistlib.load(f)
base.update(overlay)
with open(out_path, "wb") as f:
    plistlib.dump(base, f)
PY
    mv "$TMP_MERGED" "$PLIST_DST"
  fi
fi

echo ""
echo "Setup complete."
echo "Next steps:"
echo "  1. Open gen/apple in Xcode (pnpm --filter @octo/ios tauri ios dev --open) and"
echo "     select your Apple Developer Team under Signing & Capabilities"
echo "     (native Swift plugin 'octo-ios-native' auto-links during Cargo/Tauri build)."
echo "  2. Run on iPad Simulator:"
echo "       pnpm --filter @octo/ios tauri ios dev 'iPad Pro 13-inch (M4)'"
echo "  3. Build signed IPA for iPad device:"
echo "       pnpm --filter @octo/ios tauri ios build"
