<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/brand/octo-mark-dark.svg">
    <img alt="" src="./docs/brand/octo-mark-light.svg" width="72" height="72">
  </picture>
</p>

<h1 align="center">Octo</h1>

<p align="center"><b>Your coding agents, in one window. Octo tells you when one needs you.</b></p>

<p align="center">
  <a href="#quickstart">Quickstart</a> · <a href="./docs/user-guide/README.md">User guide</a> · <a href="./docs/user-guide/privacy-and-data.md">Privacy</a> · <a href="#status">Status</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/images/octo-home-dark.png">
  <img alt="Octo's Home: three things that need an answer at the top, five sessions at work below" src="./docs/images/octo-home-light.png">
</picture>

Claude Code in one terminal, Copilot in another, and one of them has been waiting for a yes since lunch. Octo runs the agents and
subscriptions you already have side by side, in your own folders, and puts the one that is waiting at the top.

- **One board.** Every session of every project: what needs you, what is working, what is ready to review.
- **Nothing runs behind your back.** New projects ask before edits and commands. You answer on a card, once or for good.
- **See what changed.** Every file an agent touched, as a diff you keep or revert, one by one or all at once.
- **From your phone.** Pair it with a code and answer from the sofa. The work stays on your computer.
- **Local, open source, no telemetry.** Your code and history stay on your machine; only the models and agents you choose see your requests.

![An agent asks to run a command, one click allows it, its changes are read as a diff, and Home shows one less thing waiting](./docs/images/octo-demo.gif)

<table>
<tr>
<td width="74%"><picture><source media="(prefers-color-scheme: dark)" srcset="./docs/images/octo-changes-dark.png"><img alt="The Changes tab: files changed per request beside the diff, with Keep and Revert" src="./docs/images/octo-changes-light.png"></picture></td>
<td width="26%"><picture><source media="(prefers-color-scheme: dark)" srcset="./docs/images/octo-phone-dark.png"><img alt="The same approval on a phone" src="./docs/images/octo-phone-light.png"></picture></td>
</tr>
</table>

The pictures show the built-in demo: `pnpm install && pnpm --filter @octo/desktop dev`, then open `http://localhost:1420/?demo=tour#/`. No key, no account.

## What works in the default UI

Some experimental panels are behind feature flags and off by default.

- **Local projects** and conversation history (harness SQLite).
- **`@` mentions** for files and paths in the composer.
- **Model picker** wired to `GET /v1/providers`.
- **Command palette** (`Ctrl/Cmd+K`).
- **Add to chat** (`Ctrl/Cmd+L`) and **inline edit** (`Ctrl/Cmd+I`) from the code editor.
- **Side questions** (Side tab) that stay out of the main agent thread.
- **Changes** and **review** tabs for diffs and pull-request review.
- **Ask before edits** as the default permission mode for new projects on `harness serve` (`supervised`; see [`apps/harness/docs/v7.md`](./apps/harness/docs/v7.md)).
- **Provider and API settings** in the app.

## Models and agents

The harness exposes providers documented in [`apps/harness/docs/providers.md`](./apps/harness/docs/providers.md):

| Kind | Id | Role |
| --- | --- | --- |
| Built-in loop | `api` | Anthropic Messages API (or a compatible base URL / key you configure) |
| Optional proxy | `router` | Appears when an Octo router answers its health check |
| Local server | `ollama` | When `HARNESS_OLLAMA_BASE_URL` points at a reachable Ollama |
| ACP agents | see below | One entry per agent in the built-in plugin manifest |

**Built-in ACP agent entries** (from [`apps/harness/plugins-examples/subscription-agents/plugin.json`](./apps/harness/plugins-examples/subscription-agents/plugin.json)): `claude-code`, `copilot`, `grok`, `codex`, `cursor`, `opencode`, `gemini`, `antigravity`, `devin`, `droid`, `omp`, `pi` (12 entries). In that manifest, **`verified: true` only for `claude-code`, `copilot`, and `grok`**; the others (including experimental `gemini`) are documented launch lines that are not marked verified and are not claimed to work live. You can add or override agents with local plugin manifests ([`apps/harness/docs/providers.md`](./apps/harness/docs/providers.md)).

The optional **router** (`apps/router`, Rust crate `octo`) is an HTTP proxy for OpenAI / Anthropic / OpenRouter with budgets and routing; the desktop app can start it as a sidecar. See [`apps/router/README.md`](./apps/router/README.md).

## Architecture

Monorepo layout:

| Part | Path | Stack |
| --- | --- | --- |
| Harness | [`apps/harness/`](./apps/harness/) | Go — project server, orchestrator, ACP agents, SQLite |
| Desktop | [`apps/desktop/`](./apps/desktop/) | Tauri 2 + React — hosts the UI, starts harness (and optional router) |
| Web client | [`apps/web/`](./apps/web/) | Same UI for mobile remote access through the harness |
| UI | [`packages/ui/`](./packages/ui/) | Shared React shell (`@octo/ui`) |
| Bridge client | [`packages/agent-client/`](./packages/agent-client/) | HTTP + SSE client (`@octo/agent-client`) |
| Router | [`apps/router/`](./apps/router/) | Optional Rust proxy (`octo`) |

Processes, data locations, env vars and diagrams: [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md). Runtime behavior: [`docs/SYSTEM.md`](./docs/SYSTEM.md).

## Quickstart

### Download

Pre-built release archives and SHA-256 checksums (`SHA256SUMS.txt` and per-file `.sha256`) are built by [`.github/workflows/release.yml`](./.github/workflows/release.yml) on `v*` tags and attached to draft [GitHub Releases](https://github.com/ndolinschi/Octo/releases) (`v0.2.0` once tagged and published by the maintainer):

- **Linux (`x86_64`):** `Octo-<version>-linux-x86_64.AppImage` — **unsigned** (verify with `sha256sum -c`, `chmod +x`, needs FUSE2 or `APPIMAGE_EXTRACT_AND_RUN=1`).
- **macOS (Apple Silicon):** `Octo-<version>-macos-aarch64.tar.gz` — **ad-hoc signed only** (not notarized; extract `Octo.app` to `/Applications` and clear Gatekeeper with `xattr -dr com.apple.quarantine /Applications/Octo.app` or right-click → Open; **not verified on a real Mac**).
- **Windows:** No pre-built binary yet.

GitHub Actions release builds are **not verified** yet. See [`docs/user-guide/install.md`](./docs/user-guide/install.md) for full download, checksum, Gatekeeper, and build-from-source (`pnpm install:app`) instructions.

### Prerequisites

| Tool | Where defined |
| --- | --- |
| Node.js 22+ | Used by `package.json` / workspace |
| pnpm 10+ (`pnpm@10.33.4` pinned) | [`package.json`](./package.json) `packageManager` |
| Go 1.26+ | [`apps/harness/go.mod`](./apps/harness/go.mod) — `bash scripts/install-go-toolchain.sh` installs the pinned toolchain on Linux |
| Rust 1.94.0 | [`rust-toolchain.toml`](./rust-toolchain.toml) |
| Linux / macOS | WebKitGTK dev packages on Linux for the Tauri shell (see [`docs/user-guide/install.md`](./docs/user-guide/install.md)) |

### Try the UI without a real API key

```bash
pnpm install
pnpm dev:all -- --mock
```

Opens the Vite dev server (default `http://localhost:1420` when ports are free) plus a harness with the mock model. `?demo=tour#/` shows the demo above with no backend (`?demo=1` is the larger one the UI checks use).

Other root scripts from [`package.json`](./package.json): `pnpm dev:all`, `pnpm dev:all -- --router --mock`, `pnpm install:app`, `pnpm lint`.

### Build the router

```bash
cargo build -p octo
```

### Run tests

```bash
pnpm test
cargo test -p octo
cd apps/harness && go test ./...
```

More commands: [`AGENTS.md`](./AGENTS.md).

## Status

Early and rough. Draft release binaries on `v*` tags come from [`.github/workflows/release.yml`](./.github/workflows/release.yml) (Linux `x86_64` AppImage, macOS Apple Silicon `.app` tarball; no Windows binary yet). Release CI and macOS bundles are **not verified** here; build from source per [`docs/user-guide/install.md`](./docs/user-guide/install.md). CI on Linux uses a mock model and scripted agents. See [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md#status) for verification detail.

## Privacy

Data stays on your machine unless you call a model, agent, optional router upstream, Remote access, or other features you turn on. [`docs/user-guide/privacy-and-data.md`](./docs/user-guide/privacy-and-data.md) lists paths, retention and what can leave the host.

**No Octo telemetry:** [`docs/user-guide/privacy-and-data.md`](./docs/user-guide/privacy-and-data.md) says the codebase has no built-in analytics, crash reporting or update checks. You still choose what leaves your machine: providers, agents, the optional router, `gh` for review, Remote access, and other options you turn on.

## Documentation

| Guide | Contents |
| --- | --- |
| [docs/user-guide/](./docs/user-guide/README.md) | Install, shortcuts, privacy, troubleshooting |
| [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) | System overview and status |
| [docs/SYSTEM.md](./docs/SYSTEM.md) | Runtime API and diagnostics |
| [docs/models/](./docs/models/README.md) | ML models: how they work, training, evaluation |
| [packages/ui/COMPONENTS.md](./packages/ui/COMPONENTS.md) | UI components and tokens |
| [apps/harness/docs/](./apps/harness/docs/README.md) | Harness reference |
| [apps/router/README.md](./apps/router/README.md) | Router guide |
| [AGENTS.md](./AGENTS.md) | Monorepo map for contributors and coding agents |

## Community and license

- [Contributing](./CONTRIBUTING.md)
- [Code of Conduct](./CODE_OF_CONDUCT.md)
- [Security](./SECURITY.md) — report vulnerabilities privately
- [MIT](./LICENSE)