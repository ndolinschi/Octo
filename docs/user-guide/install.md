# Install

Pre-built release binaries are **unsigned** on Linux and **ad-hoc signed only** on macOS unless Apple signing secrets are configured in CI. The desktop app can install **signed** updates from GitHub when repository signing is set up (see [Automatic updates](#automatic-updates-macOS)); otherwise download a newer release manually or rebuild from source.

Every merge to `main` also publishes a macOS Apple Silicon `.dmg` via [`.github/workflows/desktop-macos-main-release.yml`](../../.github/workflows/desktop-macos-main-release.yml) (Git tag `v<major>.<minor>.<workflow-run>+<git-sha>`, app version `<major>.<minor>.<workflow-run>` baked in at build time). Tagged `v*` releases from [`.github/workflows/release.yml`](../../.github/workflows/release.yml) still publish Linux AppImage and macOS tarball assets for manual installs.

## Download a pre-built release (unsigned / ad-hoc)

The release workflow ([`.github/workflows/release.yml`](../../.github/workflows/release.yml)) runs on `v*` tags and uploads assets to a draft GitHub Release (`v0.2.0` once tagged and published by the maintainer on [GitHub Releases](https://github.com/ndolinschi/Octo/releases)):

- `Octo-<version>-linux-x86_64.AppImage` and `Octo-<version>-linux-x86_64.AppImage.sha256` (unsigned Linux `x86_64` AppImage)
- `Octo-<version>-macos-aarch64.tar.gz` and `Octo-<version>-macos-aarch64.tar.gz.sha256` (ad-hoc signed macOS Apple Silicon `.app` tarball)
- `SHA256SUMS.txt` (SHA-256 checksums for both archives)

**Verification status:** Both the GitHub Actions release builds in `.github/workflows/release.yml` and the macOS binaries are **not verified** yet.

### Linux (`x86_64` AppImage, unsigned)

The AppImage is **unsigned**. After downloading the AppImage and its checksum file from [GitHub Releases](https://github.com/ndolinschi/Octo/releases):

```bash
sha256sum -c Octo-<version>-linux-x86_64.AppImage.sha256
# Or, if you downloaded SHA256SUMS.txt alongside the AppImage:
# sha256sum -c --ignore-missing SHA256SUMS.txt

chmod +x Octo-<version>-linux-x86_64.AppImage
./Octo-<version>-linux-x86_64.AppImage
```

AppImages require FUSE2 (`libfuse2t64` on Ubuntu 24.04+ or `libfuse2` on older Debian/Ubuntu). If FUSE2 is unavailable, run in extraction mode:

```bash
APPIMAGE_EXTRACT_AND_RUN=1 ./Octo-<version>-linux-x86_64.AppImage
```

### macOS (Apple Silicon, ad-hoc signed: not verified on a real Mac)

**Not verified on a real Mac.** The bundle is **ad-hoc signed only** (no Apple Developer ID certificate or notarization; Intel Macs are not built by `.github/workflows/release.yml`). After downloading `Octo-<version>-macos-aarch64.tar.gz` and its checksum file:

```bash
shasum -a 256 -c Octo-<version>-macos-aarch64.tar.gz.sha256
tar -xzf Octo-<version>-macos-aarch64.tar.gz
mv Octo.app /Applications/
```

Because the bundle is ad-hoc signed, Gatekeeper may block the first launch. Clear the quarantine attribute:

```bash
xattr -dr com.apple.quarantine /Applications/Octo.app
```

or right-click `Octo.app` in Finder and choose **Open**.

### Windows

There is no pre-built Windows binary yet, and `scripts/install.sh` does not support Windows.

### Automatic updates (macOS)

When signing is configured, the desktop app checks GitHub on startup (in the background) and through **Settings → About → Check for updates**. Installing an update always asks for confirmation, shows release notes, reports download progress, then restarts Octo.

The updater reads `https://github.com/ndolinschi/Octo/releases/latest/download/latest.json` (GitHub’s `latest` release must not be a prerelease).

**One-time maintainer setup** (never commit the private key):

1. On a trusted machine, generate a Tauri updater keypair: `pnpm --filter @octo/desktop tauri signer generate -w ~/.tauri/octo-updater.key` (choose a strong password).
2. Add GitHub **secrets**: `TAURI_SIGNING_PRIVATE_KEY` (paste the **contents** of `~/.tauri/octo-updater.key` or the path on the CI runner), `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` (if used).
3. Add GitHub **repository variable** `TAURI_UPDATER_PUBKEY` with the **contents** of `~/.tauri/octo-updater.key.pub` (not a file path).
4. Optional Apple distribution secrets (`APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID`) enable Developer ID signing and notarization when already available in the repo; without them CI ad-hoc signs the `.app` before packaging the `.dmg`.

Without those secrets, CI still publishes the `.dmg`, but updater artifacts are omitted and the app offers **Open GitHub release** instead.

## Build from source

You can also build Octo from its source code with one command (`pnpm install:app`). A build is ad-hoc signed on macOS, unsigned on Linux, and has no auto-update: to update, pull the new source and run the command again.

### What you need first

The installer checks these and lists everything that is missing in one message.

| Tool | Version | Notes |
| --- | --- | --- |
| Node.js | 22 or newer | |
| pnpm | 10 or newer | `corepack enable`, or `npm install -g pnpm` |
| Go | 1.26 or newer | Linux: `bash scripts/install-go-toolchain.sh`; macOS: `brew install go` |
| Rust | `1.94.0` (pinned in [`rust-toolchain.toml`](../../rust-toolchain.toml)) | install from <https://rustup.rs> |
| macOS | Xcode command-line tools | `xcode-select --install` |
| Linux | the WebKitGTK development packages | the installer prints one install command per distribution (Debian and Ubuntu, Fedora, Arch) |

You also need the agents or keys you want to use; see [First run](first-run.md). Octo does not install agent programs.

### Build and install

From a clone of the repository:

```bash
pnpm install:app
```

`pnpm install:app` runs [`scripts/install.sh`](../../scripts/install.sh). It installs the JavaScript dependencies, builds the harness, the Octo router and the phone web client
for your machine (all three are bundled inside the app), builds the Tauri app, and installs it. The first build takes a while,
mostly the Rust build of the router.

| System | What you get | Where |
| --- | --- | --- |
| macOS | `Octo.app`, ad-hoc signed, with the download quarantine flag cleared | `/Applications/Octo.app`; `pnpm install:app -- --user` installs to `~/Applications`; `-- --sudo` uses `sudo` for a folder you cannot write |
| Linux | an AppImage | `~/.local/bin/octo`, plus a menu entry (`~/.local/share/applications/octo.desktop`) and an icon |

`pnpm install:app -- --no-install` only builds, and prints where the bundle is. An installed Octo that is running is replaced
(macOS quits it first).

**Verification.** The install on Linux was run by the owner. On macOS it was never run. The builds depend on the Tauri toolchain;
the app was not compiled in the environment where this guide was checked, so expect to fix a missing system library the first time.

## Starting and stopping

Open Octo from the menu or Launchpad, or run `octo` on Linux. Octo starts its local service itself. Closing the last window
quits the app on every platform, including macOS, and stops the service with it. If the app is killed, the service notices and
exits by itself.

## Your data survives a reinstall

Projects and settings live outside the app, so reinstalling or updating keeps them
([where](privacy-and-data.md#where-your-data-lives)). A newer Octo migrates an older project database forward, and keeps a backup
next to it for the migrations that change data in place (`project.sqlite.pre-v15`, `project.sqlite.pre-m6`). An older Octo refuses a database made by a newer one and leaves it untouched, so do not go back to an older build
after upgrading.

## Trying Octo without installing

To try the interface with no backend at all, run `pnpm dev:all -- --mock` from the clone and open the address it prints; that
is a development mode, described in the [repository README](../../README.md#try-the-ui-without-a-real-api-key).
