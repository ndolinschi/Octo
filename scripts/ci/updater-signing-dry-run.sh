#!/usr/bin/env bash
# Non-main CI: generate a throwaway updater keypair and exercise overlay → build → stage → verify.
set -euo pipefail

: "${VERSION:?}"
: "${TAG:?}"
: "${REPO:?}"

KEY_DIR="$(mktemp -d)"
trap 'rm -rf "$KEY_DIR"' EXIT
KEY_PATH="$KEY_DIR/ci-updater.key"

pnpm --filter @octo/desktop exec tauri signer generate --ci -w "$KEY_PATH" -p ""
PUBKEY="$(cat "${KEY_PATH}.pub")"
export TAURI_SIGNING_PRIVATE_KEY="$(cat "$KEY_PATH")"
export TAURI_UPDATER_PUBKEY="$PUBKEY"

node scripts/ci/tauri-release-config.mjs --version "$VERSION" > tauri-dryrun-config.json
cat tauri-dryrun-config.json

export VITE_APP_VERSION="$VERSION"
export VITE_TAURI_UPDATER=1
export APPLE_SIGNING_IDENTITY='-'

pnpm --filter @octo/desktop tauri build \
  --bundles app \
  --config "$(cat tauri-dryrun-config.json)"

NOTES_FILE="$(mktemp)"
echo "CI updater dry-run for ${VERSION}" >"$NOTES_FILE"
export UPDATER=true
export RELEASE_NOTES_FILE="$NOTES_FILE"
export SKIP_DMG=true
# Do not re-sign the loose .app before copying the tarball (updater ships the tarball Tauri built).
export APPLE_SIGNING_IDENTITY=skip-adhoc
bash scripts/ci/stage-macos-release.sh

export PUBKEY_FILE="${KEY_PATH}.pub"
bash scripts/ci/verify-updater-artifacts.sh
echo "Updater signing dry-run succeeded"