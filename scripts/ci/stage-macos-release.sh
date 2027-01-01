#!/usr/bin/env bash
# Stage macOS desktop release artifacts (DMG, checksum, optional updater bundle).
set -euo pipefail

: "${VERSION:?}"
: "${TAG:?}"
: "${REPO:?}"

UPDATER="${UPDATER:-false}"
RELEASE_NOTES_FILE="${RELEASE_NOTES_FILE:-}"

APP_PATH="$(find apps/desktop/src-tauri/target/release/bundle/macos -maxdepth 1 -name '*.app' -print -quit)"
test -d "$APP_PATH"

APPLE_SIGNING_IDENTITY="${APPLE_SIGNING_IDENTITY:-}"
if [[ -z "$APPLE_SIGNING_IDENTITY" ]]; then
  codesign --force --deep -s - "$APP_PATH"
  codesign --verify --deep --strict "$APP_PATH"
elif [[ "$APPLE_SIGNING_IDENTITY" != "skip-adhoc" ]]; then
  : # Developer ID signing was done during `tauri build`
fi

mkdir -p release-artifacts
SKIP_DMG="${SKIP_DMG:-false}"
if [[ "$SKIP_DMG" != "true" ]]; then
  DMG_PATH="$(find apps/desktop/src-tauri/target/release/bundle/dmg -maxdepth 1 -name '*.dmg' -print -quit)"
  test -f "$DMG_PATH"
  DMG_NAME="Octo-${VERSION}-macos-aarch64.dmg"
  cp -f "$DMG_PATH" "release-artifacts/$DMG_NAME"
  (
    cd release-artifacts
    sha256sum "$DMG_NAME" | awk '{print $1 "  " $2}' > "${DMG_NAME}.sha256"
  )
fi

if [[ "$UPDATER" == "true" ]]; then
  TAR_PATH="$(find apps/desktop/src-tauri/target/release/bundle/macos -maxdepth 1 -name '*.app.tar.gz' -print -quit)"
  SIG_PATH="${TAR_PATH}.sig"
  test -f "$TAR_PATH" && test -f "$SIG_PATH"
  TAR_NAME="Octo-${VERSION}-macos-aarch64.app.tar.gz"
  cp -f "$TAR_PATH" "release-artifacts/$TAR_NAME"
  cp -f "$SIG_PATH" "release-artifacts/${TAR_NAME}.sig"
  ASSET_URL="https://github.com/${REPO}/releases/download/${TAG}/${TAR_NAME}"
  NOTES_ARGS=()
  if [[ -n "$RELEASE_NOTES_FILE" && -f "$RELEASE_NOTES_FILE" ]]; then
    NOTES_ARGS=(--notes-file "$RELEASE_NOTES_FILE")
  fi
  node scripts/ci/write-latest-json.mjs \
    --version "$VERSION" \
    --sig "release-artifacts/${TAR_NAME}.sig" \
    --url "$ASSET_URL" \
    "${NOTES_ARGS[@]}" \
    --out release-artifacts/latest.json
fi

ls -lh release-artifacts