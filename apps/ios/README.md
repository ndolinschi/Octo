# Octo for iPadOS & iOS (`@octo/ios`)

Native Tauri 2 companion app hosting Octo's shared `@octo/ui` and `@octo/agent-client` stack for iPad and iPhone, connecting directly to your running laptop harness (`apps/harness`).

## Connectivity Modes

1. **Local Wi-Fi / LAN (recommended at home/office)**
   - In Octo on your laptop, open **Settings → Remote access** and turn on **Local Wi-Fi access** (`POST /v1/remote/lan/enable`).
   - Needs no `cloudflared` binary or Cloudflare account.
   - Publishes `_octo._tcp` over Bonjour/mDNS (`dns-sd` on macOS, `avahi-publish-service` on Linux) so the iPad discovers nearby laptops automatically.
   - Carries streaming Server-Sent Events (SSE) for real-time turns, terminal output, and LSP updates, all proxied through the native Rust core (`octo-ios-core`) so WKWebView origin/CORS and `?token=` query limits never block requests.
   - Optionally enable per-device **Full workspace (LAN)** in Settings on your laptop to unlock file editing, interactive PTY terminals, process control, LSP completions, note/memory/review writes, and saved approval rules while connected over private/LAN IPs.

2. **Away from home via Cloudflare Tunnel**
   - Turn on **Remote access** (`POST /v1/remote/enable`) on your laptop alongside or instead of Local Wi-Fi access.
   - The iPad automatically probes LAN URLs first (with a `host_id` verification check and 1.5 s timeout) and transparently falls back to the laptop's Cloudflare tunnel URL (`GET .../events/poll` long-polling).
   - Over Cloudflare tunnels, `ClassWorkspace` endpoints and saved approval rules stay locked (`403 remote_forbidden`), even if **Full workspace (LAN)** is toggled on for that device.

## Durable On-Device States & Local Items

Everything stored in `$APP_DATA` on iPad survives WKWebView cache eviction:

- `hosts.json`: Saved laptop profiles (`host_id`, display name, optional `nickname`, LAN URLs, tunnel URL, permissions metadata) plus `connectedHostIds` / `activeHostId` for restoring parallel connections on launch.
- **iOS Keychain** (`com.ndolinschi.octo.ios`): Device tokens (`octo_dev_...`), never saved in plaintext inside `hosts.json`.
- `prefs.json`: Durable mirror of `@octo/ui` `octo.*` preferences and composer drafts (`PREFS.drafts`), hydrated before Workspace mounts and flushed when backgrounded.
- `cache.sqlite` (SQLite WAL, 50 MB LRU): Offline read-through snapshots of projects, sessions, transcripts, file trees, file contents, notes, and changes (`Offline cache` / stale banner when the laptop sleeps).
- `local-items.json`: **On this iPad** scratchpad notes and **Offline prompt queue** (`LocalDrawer`), accessible both from the start screen offline and from the status bar inside a workspace; queued prompts automatically flush when connectivity resumes.

## Parallel Computers

Connect two or more computers at the same time from **Computers** in the sidebar (`Connect all`, `Add to workspace`, or pairing another computer while already connected):

- **Grouped sidebar sections**: The sidebar renders collapsible per-computer sections (`Sessions · Mac`, `Sessions · Mac 2` in tree view, or `Projects · Mac`, `Projects · Mac 2` in project view) with per-computer connection dots, project creation (`+`), refresh, and a `⋯` menu (Reconnect, Open Computers, Disconnect). Duplicate machine names are disambiguated automatically (`Mac`, `Mac 2`), or you can set a custom nickname via **Rename** in **Computers**.
- **Independent streams & isolation**: Federated routing (`@octo/agent-client/multiHost`) keeps each computer's project IDs scoped, SSE event streams live across workspace switches, and per-host read-only/LAN permissions, offline caches (`cache.sqlite`), and queued prompts isolated per computer.
- **Interactive demo**: Launch `http://127.0.0.1:1440/?demo=parallel` to preview two parallel computers (`Mac` & `Mac 2`) with independent project lists and toggleable connections in **Computers**.

## Native iPadOS Features

- Multitasking (`UIRequiresFullScreen = false`): Full desktop workspace layout in full screen / 2:3 Split View, automatic compact phone layout in 1:3 Slide Over.
- Keyboard-aware viewport (`TouchViewport` + `:root[data-ios]` safe-area & visual viewport rules) keeps the composer clear of the software keyboard.
- Camera QR scanner (`@tauri-apps/plugin-barcode-scanner`) and `octo://pair?...` deep-link URL launch handling via `RunEvent::Opened`.
- Native image attachment picker (`<input type="file" accept="image/*" />` / PHPicker Photos + Files).
- Native Share Sheet (`UIActivityViewController` popover-anchored for iPadOS), notifications, app icon badge count, haptics, and brief background SSE grace task.

## Development & Xcode Build (macOS)

1. Check Linux/CI-portable parts (any OS):
   ```bash
   cd apps/ios/src-tauri && cargo test -p octo-ios-core
   pnpm --filter @octo/ios lint
   pnpm --filter @octo/ios test
   pnpm --filter @octo/ios build
   ```
2. Browser preview against demo fixtures (`http://127.0.0.1:1440/?demo=1` or multi-computer `http://127.0.0.1:1440/?demo=parallel`):
   ```bash
   pnpm --filter @octo/ios dev
   ```
3. Initialize & build the native iOS/iPadOS Xcode project (macOS with Xcode 16+ & iOS SDK):
   ```bash
   bash scripts/ios-setup.sh
   pnpm --filter @octo/ios tauri ios dev 'iPad Pro 13-inch (M4)'
   ```
   When `xcodegen`/Tauri first creates `apps/ios/src-tauri/gen/apple`, select your signing team in Xcode; the local Tauri plugin crate `apps/ios/src-tauri/octo-ios-native` compiles with Tauri/Xcode on macOS (or Linux with WebKitGTK dev headers) and auto-links native `NWBrowser` Bonjour discovery, iPad Share Sheet, badge count, and background grace support.
