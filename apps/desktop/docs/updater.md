# Desktop updater

Octo uses the official [Tauri v2 updater plugin](https://v2.tauri.app/plugin/updater/) with a static `latest.json` on GitHub Releases (`…/releases/latest/download/latest.json`).

## In the app

- Background check on startup (Tauri shell only, not the browser dev server).
- **Settings → About → Check for updates** for a manual check.
- When an update exists, the user sees the version and notes and must choose **Install and restart** (never silent).
- Unsigned local builds set `VITE_TAURI_UPDATER=0`; the UI links to GitHub instead.

## CI / releases

[`.github/workflows/desktop-macos-main-release.yml`](../../../.github/workflows/desktop-macos-main-release.yml) runs on every push to `main`:

- Version `MAJOR.MINOR.<workflow-run>` from `apps/desktop/src-tauri/tauri.conf.json` plus `github.run_number`.
- Tag `vMAJOR.MINOR.<workflow-run>+<7-char-sha>` (the `+` is percent-encoded in `latest.json` download URLs).
- Assets: `.dmg`, `.sha256`, and when signing is configured, `latest.json`, `.app.tar.gz`, `.sig`.

See [install.md](../../../docs/user-guide/install.md#automatic-updates-macos) for the one-time signing key setup.

## Coexistence with tagged releases (`release.yml`)

Manual `v*` tags from [`.github/workflows/release.yml`](../../../.github/workflows/release.yml) use the semver in `tauri.conf.json` (for example `0.2.0` at tag `v0.2.0`). Main-branch builds use patch `github.run_number` instead of the committed patch (`0.2.0` → app version `0.2.<run>`). Numeric semver comparison treats `0.2.150` as newer than `0.2.0`, so a manual `v0.2.0` release does not downgrade users who already run a continuous main build. Tags never collide: `v0.2.0` versus `v0.2.42+abc1234`. Only main releases are marked GitHub `latest`, which is what the updater static URL follows.