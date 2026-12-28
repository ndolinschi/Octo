# Octo architecture

The system overview: what runs, who starts whom, how a request travels, which module does what, and the rules every part
keeps. It describes the code in the working tree. It was rebuilt on 2026-11-22 from the code and from tools run against it
(`go list`, `cargo metadata`, an import graph of the TypeScript packages, line counts); the earlier passes of 2026-11-11 and
2026-11-19 are kept where they were still accurate. Where a design spec and the code disagree, the code is described (the
specs are not part of this repository). Anything not checked says **not verified**.

Companion documents:

- [`SYSTEM.md`](SYSTEM.md): the runtime view for someone operating or debugging Octo (start-up, shutdown, failure modes, the
  HTTP + SSE API by area, the data model, background work, limits, diagnostics, "where to look when").
- [`packages/ui/COMPONENTS.md`](../packages/ui/COMPONENTS.md): the UI component library, design tokens and the tool-tab anatomy.
- The [user guide](user-guide/README.md), for the person who uses Octo.

Contents: [At a glance](#at-a-glance) · [Parts](#the-parts) · [Data](#data-locations) · [Flows](#main-flows) ·
[Module map](#module-map) · [Cross-cutting rules](#cross-cutting-rules) · [Where to look](#where-to-look) ·
[Environment](#environment-variables-and-settings) · [Status](#status) · [Gates](#gates-and-scripts)

## At a glance

```mermaid
flowchart LR
  subgraph app["Desktop app: one OS process tree"]
    web["Webview: apps/desktop host with @octo/ui and @octo/agent-client"]
    shell["Tauri shell + octo-sidecar crate"]
  end
  phone["Phone browser: apps/web"]
  cf["cloudflared quick tunnel"]
  subgraph harness["harness serve: 127.0.0.1, free port; 8790 standalone"]
    bridge["bridge: /v1 HTTP + SSE, /health, /mcp"]
    core["project service, orchestrator, agent loop"]
    remote["remote listener: second loopback port"]
    stores[("registry.sqlite, projects/pid/project.sqlite, harness.env")]
  end
  router["Octo router, optional: 127.0.0.1, free port; 8080 standalone"]
  rstore[("router/history.sqlite, router/config")]
  agents["ACP agent CLIs: claude-code, copilot, codex, ..."]
  lsp["Language servers, PTY shells, Processes runs"]
  model["Model providers: Anthropic, OpenRouter, Ollama, a gateway"]

  shell -- "starts first when switched on, waits for /health" --> router
  shell -- "starts, waits for /health, holds stdin" --> harness
  web -- "Tauri invoke: bridge_url, bridge_restart, ..." --> shell
  web -- "HTTP + SSE, bearer token" --> bridge
  bridge --> core
  core --> stores
  core -- "Messages API, x-octo-* hints" --> router
  core -. "router off: Messages API" .-> model
  core -- "POST /autoroute/v1/route and /outcome" --> router
  router --> rstore
  router -- "caller's credential forwarded" --> model
  core -- "ACP: JSON-RPC over stdio" --> agents
  agents -- "MCP over HTTP or harness mcp-relay" --> bridge
  agents -- "vendor traffic, not through the router" --> model
  core -- "stdio" --> lsp
  phone -- "HTTPS" --> cf
  cf -- "loopback HTTP" --> remote
  remote -- "allow-listed /v1 calls" --> core
```

| Process | Started by | Listens on | Talks to (protocol) | Its data |
| --- | --- | --- | --- | --- |
| Desktop shell (Tauri 2, `apps/desktop/src-tauri`) | the person | nothing | webview (Tauri `invoke`), harness and router (spawn, `GET /health`, stdin) | `harness.log`, `router.log`, `harness.pid`, `router.pid` in the app's log and data folders |
| Webview (`apps/desktop/src` + `@octo/ui`) | the shell | nothing | harness bridge (HTTP + SSE with a bearer token) | `localStorage` (layout, theme, tab memory) |
| Harness (`harness serve`, Go) | the shell; or `pnpm dev:all`; or by hand | `127.0.0.1:<free port>` in the app, `127.0.0.1:8790` by default (`--addr`) | model providers or the router (Messages API over HTTPS/HTTP), ACP agents and language servers (stdio), `cloudflared` (child process) | `{data-dir}`: registry, one SQLite per project, `harness.env`, side files ([Data](#data-locations)) |
| Router (`octo`, Rust), optional | the shell when `OCTO_ROUTER_ENABLED=1` and an upstream key are set; `pnpm dev:all -- --router`; or by hand | `127.0.0.1:<free port>` in the app, `127.0.0.1:8080` by default (`[server] bind_addr`) | upstream providers (HTTPS, the caller's key forwarded) | `history.sqlite` (+ `.key`), config fragments |
| ACP agent CLIs | the harness, lazily, per session | nothing (stdio) | the harness (ACP over stdio, MCP back over HTTP or `harness mcp-relay`), their vendor (their own traffic) | their own (not Octo's) |
| Language servers, terminal shells, Processes runs | the harness | nothing (stdio, PTY) | the harness | none; pids in `children.json` |
| Remote listener + `cloudflared` + LAN Wi-Fi listener | the harness, after you turn Remote access or Local Wi-Fi access on in Settings | `127.0.0.1:<free port>` (`HARNESS_REMOTE_ADDR`) behind a `*.trycloudflare.com` URL and/or LAN `HARNESS_REMOTE_LAN_ADDR` (default `:0`, Bonjour `_octo._tcp`) | the phone/iPad (HTTPS via Cloudflare or direct LAN HTTP with SSE streaming), the harness's API through an allow-list (`ClassWorkspace` unlocked on LAN only) | `{data-dir}/remote/devices.json` (`host_id`, device hashes, `read_only`, `full_workspace`) |
| Phone / iPad clients (`apps/web`, `apps/ios`) | the phone's browser or native Tauri iOS app | nothing | the remote listener (`apps/web` polls; `apps/ios` uses Rust `octo-ios-core` proxy, streaming SSE on LAN, long poll on tunnel) | `apps/web`: `localStorage` key `octo.remote.device`; `apps/ios`: `$APP_DATA/{hosts.json,prefs.json,local-items.json,cache.sqlite}` + iOS Keychain |
| Browser-tab proxy | the harness, on demand | `127.0.0.1:0` | the site the person opens | none |

Where the desktop app keeps its data (Tauri's app data directory plus the identifier `com.ndolinschi.octo.desktop`; the path
logic is duplicated on purpose in `apps/harness/cmd/harness/doctor_datadir.go`). Only Linux was run.

| OS | Harness data | Router data | Verified |
| --- | --- | --- | --- |
| Linux | `$XDG_DATA_HOME` or `~/.local/share`, then `com.ndolinschi.octo.desktop/harness` | same base, `com.ndolinschi.octo.desktop/router` | yes (Linux install run) |
| macOS | `~/Library/Application Support/com.ndolinschi.octo.desktop/harness` | `.../router` | not verified |
| Windows | `%APPDATA%\com.ndolinschi.octo.desktop\harness` | `...\router` | not verified (no Windows build) |

Without the desktop app the harness uses `--data-dir` / `HARNESS_DATA_DIR`, default `./data/harness`, and the router uses
`OCTO_CONFIG` (default `./config/`) and `history.toml` `database_path` (default `data/history.sqlite`).

## The parts

| Part | Path | Stack | What it is for |
| --- | --- | --- | --- |
| **harness** | `apps/harness/` | Go 1.26 (toolchain go1.26.11), own `go.mod`, 72 packages | The local project server. It holds projects, runs one orchestrator per main session and its sub-agents, keeps each project's history in its own SQLite file, runs Hub-and-Spoke Bots (`internal/bots`, routines, Shared Computer), and serves the UI over HTTP + SSE. Also the CLI commands `doctor`, `mcp-relay`, `run`, `sessions`, `show`, `version` |
| **router** (crate `octo`) | `apps/router/` | Rust (Axum 0.8, Tokio, sqlx/SQLite) | An optional HTTP proxy in front of the model providers. It picks a cheaper model for easy requests (the ladder and the price rule), decides who should do a delegated task (`/autoroute/v1/route`), records every call and delegation, and enforces per-project budgets. It holds no provider key: it forwards the caller's |
| **agent-client** (`@octo/agent-client`) | `packages/agent-client/` | TypeScript, no DOM, no React | The `Bridge` interface and its HTTP + SSE implementation, the pure project-state reducer, Bots client (`botsClient.ts`), a message-port bridge for embedded hosts, language-server and terminal sessions. Types mirror the harness's JSON |
| **ui** (`@octo/ui`) | `packages/ui/` | React 19, Tailwind 4, Monaco, xterm | Everything on screen: sidebar, tab workspace, Bots workspace, conversation, tool tabs, editor with comments and LSP, settings. Talks only through `Bridge`. Has an in-memory demo bridge (`@octo/ui/demo`) |
| **desktop** (`@octo/desktop`) | `apps/desktop/` | Vite + React host, Tauri 2 shell, crate `octo-sidecar` | Hosts the UI in a window. The shell starts, watches and stops the harness and the router as sidecars. `octo-sidecar` has no Tauri dependency, so it is tested anywhere |
| **web** (`@octo/web`) | `apps/web/` | Vite + React | The same UI for a paired phone: a pairing screen, then `OctoApp` against the tunnel; events by long poll |
| **ios** (`@octo/ios`) | `apps/ios/` | Vite + React host, Tauri 2 iOS shell, crate `octo-ios-core`, `OctoIosPlugin` Swift Package | Native iPadOS / iOS wrapper: Bonjour `_octo._tcp` discovery + Cloudflare fallback, streaming LAN SSE & tunnel poll via `octo-ios-core` proxy, Keychain device tokens, durable prefs/scratchpad/queue, SQLite WAL offline cache |

Also present: `scripts/` (dev stack, installer, sidecar build, repository checks), `.github/workflows/` (three CI files plus `release.yml`),
`.cursor/rules/` and `.claude/rules/` (coding rules), `docs/` (this file, the user guide, specs, research, plans).

Dependency direction: `desktop`/`web`/`ios` → `ui` → `agent-client` → (HTTP) → `harness` → (HTTP, optional) → `router` → upstream.
`packages/ui` never imports Tauri. Harness, router and desktop shell share no SQLite file and no config file.

## Data locations

Nothing below is shared between harness, router and shell.

| What | Where | Owner | Notes |
| --- | --- | --- | --- |
| Harness data dir | `--data-dir` / `HARNESS_DATA_DIR`, default `./data/harness`; in the desktop app see [At a glance](#at-a-glance) | harness | Private: directories `0700`, files `0600`. At every start `projectstore.Open` removes group/other bits from the data dir and up to three levels below it (a no-op on Windows). `HARNESS_DATA_DIR` cannot come from `harness.env` |
| `harness.env` | `{data-dir}/harness.env`, mode `0600` (a group-readable file is refused) | harness (the settings API writes it atomically); the shell reads the three `OCTO_ROUTER_*` keys | `KEY=VALUE` lines. Precedence: flags > process environment > file |
| `harness.lock`, `api-token`, `children.json` | `{data-dir}` | harness | One harness per data dir (`internal/datalock`); the generated bridge token; terminals and runs now running (stopped at the next start if the harness was killed) |
| `registry.sqlite` | `{data-dir}/registry.sqlite` | harness | The project list (`projects`). Stamped with `user_version`; a newer database is refused untouched; a registry that cannot open stops the start (`registry_unavailable`) |
| `project.sqlite` | `{data-dir}/projects/{pid}/project.sqlite` | harness | One per project: messages, agents, usage, sessions, memory, changes, approvals, queue, reviews, ... (39 tables, three of them FTS5 indexes; [SYSTEM.md](SYSTEM.md#data-model)). Schema **17** (`projectstore.SchemaVersion`). Migrations leave `project.sqlite.pre-m6` and `.pre-v15` beside it, **kept for good**. A project whose database cannot be opened is listed as unavailable |
| Project side files | `{data-dir}/projects/{pid}/shadow/` (change pre-images, 256 MiB cap), `secrets.json` (`0600`, never in SQLite), attachments, worktrees | harness | |
| ACP wire traces | `{data-dir}/traces/` | harness | Only with `HARNESS_ACP_TRACE`; 5 MB per file, 20 files, redacted |
| Agent accounts | `{data-dir}/agent-accounts.json` (file `0600`); each account's folder where the user put it (suggested `~/.claude-work`; created `0700` when missing) | harness (the CLI writes its own login into the folders) | Names, short ids and folders of extra accounts of agents; no secret. The folders hold each CLI's own login files, which Octo never reads ([SYSTEM.md](SYSTEM.md#harness-agent-accounts-2026-11-26)) |
| Plugins, remote-tool cache, price table | `{data-dir}/plugins/`, `{data-dir}/cache/`, `{data-dir}/prices.toml` | harness | All optional |
| Remote devices | `{data-dir}/remote/devices.json` (folder `0700`, file `0600`) | harness | SHA-256 of each device token, never the token |
| Bots store & workspace | `{data-dir}/bots.sqlite` (`0600`), `{data-dir}/bots/workspace/` (`0700`, `shared/` + `bots/<slug>/`), hidden host project `__bots__` | harness | Bots, skills, routines, run history (last 20/routine), handoffs, Library index, global settings (`apps/harness/docs/bots.md`) |
| Legacy CLI sessions | `{data-dir}/harness.sqlite` | harness | Only `harness run / sessions / show` |
| Router config | `OCTO_CONFIG`; standalone `./config/`; in the app `<app data>/router/config/` (`server.toml` `0600`, `limits.toml`, `history.toml`, rewritten at every start; `openrouter.toml`, `autoroute.toml`, `prices.toml` are embedded in the binary when absent) | router (the shell writes it) | `[server]` and `[limits]` are required |
| Router store | `history.toml` `database_path`; standalone `data/history.sqlite`; in the app `<app data>/router/history.sqlite` (+ `.key` for the token HMAC unless `OCTO_HISTORY_TOKEN_KEY`) | router | `calls`, `decisions`, `session_outcomes`, `autoroute_calls`, `budget_spend`, `delegations`, `delegation_outcomes` (14 migrations). Soft-fail: if it cannot open, the proxy runs without history |
| Logs | Tauri app log dir: `harness.log`, `router.log` (2 MiB cap, one `.1` kept) | desktop shell | `harness doctor` and `GET /v1/diagnostics` also carry the last 200 harness log records, scrubbed |
| UI preferences | `localStorage` (prefix `octo.`, through `packages/ui/src/lib/storage.ts`) | ui | Per webview, not shared |

## Main flows

Each flow names the modules that do the work. Statements about real vendor CLIs are **not verified** unless the
[Status](#status) table says otherwise.

### 1. A turn with the built-in loop

1. The UI calls `Bridge.sendMessage` / `sendSessionMessage` (`packages/agent-client/src/client.ts`):
   `POST /v1/projects/{pid}/messages` or `.../sessions/{sid}/messages`.
2. `internal/bridge` → `internal/project` (`Service`) → `internal/orchestrator`. If the session already runs a turn, or the
   running caps are reached (`session_settings.max_running`, default 3 per project; `HARNESS_MAX_RUNNING_SESSIONS`, default 6),
   the message waits in the session's queue (`202`, at most 20, persisted in `queue`). Otherwise the turn slot is claimed and
   the message is stored.
3. The orchestrator assembles the request (`orchestrator/window.go` in memory mode `window`, else the transcript after the
   latest compaction; old tool results are replaced by stubs past 60% of the window, `agent/clear.go`).
4. The budget gate runs (`orchestrator/route.go`, `internal/budget`; [flow 7](#7-budget)). `internal/agent` (`Loop`) sends the
   request through `internal/anthropicclient`: up to three `cache_control` breakpoints, and with a detected router the
   `x-octo-*` hint headers (`internal/router`).
5. Tool calls of one answer run concurrently. The orchestrator has `spawn_agent`, `list_dir`, `read_file`, notes, memory
   tools and `request_input`; sub-agents also have `write_file`, `edit`, `bash` (`internal/tools/local`). Under "Ask before edits"
   (`supervised`) a write or a command waits for an approval ([flow 4](#4-an-approval)).
6. Everything is published on the project's event hub (`internal/events`, one `seq` per project) and streamed as SSE
   (`message.delta`, `tool.started`, `agent.created`, `usage`, `change.recorded`, ...). The UI folds the events with the pure
   reducer of `@octo/agent-client` (`state.ts`).
7. The turn ends: the slot is released, `turn.finished` is published, the queue advances (a failed or cancelled turn pauses
   it). When auto memory allows it, a side-model call digests the turn into its task record (`internal/memory`). Without an
   API key, Octo key or custom base URL the built-in loop is unavailable and such a turn fails at once with one message.

### 2. A turn with an ACP agent as orchestrator

1. The project's `models.orchestrator` is `acp:<agent>[/<model>]` (with no key the default is the first available,
   logged-in ACP agent).
2. The first message starts the agent process lazily (`orchestrator/acp_host.go`, `internal/acp`), a child of the harness
   with the allow-listed environment (`internal/childenv`) plus the manifest's `env`, never the harness's provider keys. A
   stored session is resumed with `session/load` when the agent offers it; else a new session gets a recap (8000
   characters at most).
3. The harness's tools reach the agent as an MCP server inside the harness (`internal/mcp`, `POST /mcp/v1/projects/{pid}`,
   loopback only, a per-session bearer token): an HTTP entry when the agent supports it, else `harness mcp-relay`
   (`internal/mcprelay`).
4. `session/prompt` goes out; `session/update` chunks become `message.delta`, thinking, plan and tool rows; `usage_update`
   becomes a usage row (`source: acp`). Permission requests and `fs/*` go through `internal/permission`: auto-approved in a
   `full` project, an approval card otherwise; file access is confined to the project folders. The agent process itself is
   not sandboxed.
5. Failures end the turn with a catalogue message (`internal/usererr`): missing command, not logged in, refused MCP
   servers, crash, refusal, empty reply. An idle session is shut down after `HARNESS_ACP_IDLE` (30 min).

### 3. Delegation to a sub-agent: the route decision, the outcome report and escalation

1. The orchestrator calls `spawn_agent` (`orchestrator/spawn.go`). With no explicit `tier` or `agent`, and a router that
   announced `route_api` on `GET /health`, the tier is `auto`; otherwise the balanced tier.
2. `orchestrator/auto.go` builds the candidates: each API tier (when the built-in loop is available) and each available
   ACP agent (`acp:<id>`; manifest `flatRate` and `strengths`), filtered by `models.auto_candidates`.
3. `internal/router` posts `{budget_key, session_id, task: {title, brief, tools, depth, parent_tier}, candidates}` to
   `POST /autoroute/v1/route` and waits at most `HARNESS_ROUTE_TIMEOUT` (2500 ms).
4. The router (`src/proxy/autoroute/route.rs` → `src/auto/delegate/`) classifies the task once (`[autoroute.delegation]
   classifier`: `jev` by default, a Decisions call with a 2 s budget; `heuristic`; `learned` is declared and falls back to the
   heuristic), ranks the able candidates (logged-in flat-rate agents first, then API tiers by price, then others) and answers
   with the choice, band and reason. It writes a `delegations` row (`src/history/delegations.rs`) and a call record; the
   classifier's cost counts against the budget key.
5. The harness records `route_choice`, `route_band`, `route_reason`, `route_request_id` on the agent row and a usage row
   with role `route`, then starts the sub-agent: an API tier through `agent.Loop`, or the chosen ACP agent.
6. When the sub-agent ends, `orchestrator/delegation.go` reports a `finished` outcome
   (`POST /autoroute/v1/route/{request_id}/outcome`, `internal/router/outcome.go`: at most 3 tries, never blocks the turn).
   Later signals are reported too: `redelegated` (similar work delegated again under the same parent), `rewound`,
   `reverted`, `escalated`. The router derives a `solved` label from the reports (`src/auto/delegate/outcome.rs`; eleven
   ordered rules, [router history](../apps/router/docs/history.md#the-solved-label)).
7. **Escalation** (setting `HARNESS_DELEGATION_ESCALATE_ON_FAILURE`, default **off**): when a router-chosen sub-agent fails
   (agent error, timeout, a non-budget failure, its own "Could not do it", or tests that failed by the router's label), the
   harness asks the router once more with `exclude` = the first choice and `min_tier` = the next stronger tier, and runs a
   fresh sub-agent with the same brief, within the budget.
8. Any routing failure falls back and never fails the turn: no router, timeout, 5xx, 422 or an unknown choice → the balanced
   tier (or the first logged-in agent when there is no key); a 402 is the budget failure. An explicit tier or agent is never
   routed. A tier whose model is `acp:<id>` starts that agent.

### 4. An approval

1. **Access** is a project field: `supervised` ("Ask before edits", the default for new projects, `HARNESS_DEFAULT_ACCESS`),
   `accept_edits`, or `full`.
2. In `supervised`, `write_file`, `edit`, `bash` (any depth), `web_fetch` to a new host, ACP `session/request_permission` (not
   read/search) and ACP `fs/write_text_file` create an approval (`internal/approval`, `orchestrator/approvals.go`); under
   `accept_edits` file edits pass and commands still ask. Only the agent that asked waits.
3. The UI shows a request card (`packages/ui/src/components/v7/ApprovalCard.tsx` in the transcript slot); the answer is
   `POST /v1/projects/{pid}/approvals/{id}` with `allow`, `allow_for_turn` (same kind, same agent; for a command only the same
   program and only a simple command), `allow_all_for_turn`, `allow_always` (a stored `approval_rules` row) or `deny`.
4. Cancelling the turn denies what is pending; an unanswered request is denied after `HARNESS_APPROVAL_TIMEOUT` (30 min).
   Events: `approval.requested`, `approval.resolved`, `project.attention`. Pending approvals survive a UI reload, not a
   harness restart. A paired phone may allow or deny one request at a time (`remote_decision_forbidden` otherwise).

### 5. A file edit and its revert

1. An agent writes through `write_file` / `edit` (`internal/tools/local`, confined to the project folders; a path in `.git`
   is refused), or ACP `fs/write_text_file` (`orchestrator/acp_*.go`), or a `bash` command or an agent's own tool changes
   files.
2. `internal/changes` records every change per turn: the explicit writes directly, the rest by before/after snapshots of
   the folders; pre-images go to `shadow/`, diffs to `blobs` and `changes` in `project.sqlite` (`internal/diff` counts
   lines). Event `change.recorded`; `file.changed` for the editor.
3. The Changes tab (`packages/ui/src/components/v7/ChangesView.tsx`) lists turns and files
   (`GET /v1/projects/{pid}/changes`, `.../changes/{cid}`).
4. `POST .../changes/{cid}/revert` restores the pre-image (refused when the file changed since, and never into `.git`). A
   revert of a router-chosen sub-agent's change is reported to the router as a `reverted` outcome. Diffs older than 30 days
   are pruned when the harness opens the project at start (`project.ChangeRetention`).
5. A person's own edit in the editor is `PUT /v1/projects/{pid}/files/content` with `expected_mtime` (`409 file_changed` on a
   conflict); `file.changed` with `source: user`.

### 6. Remote access pairing

1. The owner turns **Remote access** (Cloudflare quick tunnel, `POST /v1/remote/enable`) and/or **Local Wi-Fi access** (`POST /v1/remote/lan/enable`, no `cloudflared` needed; optional Bonjour `_octo._tcp`) on in Settings. Both are off after every start.
2. `POST /v1/remote/pairing` issues an 8-character code (5 min, single use) and returns `<url>/#pair=<code>` plus `octo://pair?code=...&id=...&name=...&lan=...&tunnel=...`.
3. A mobile browser opens the tunnel link (`apps/web`, polling `GET .../events/poll`), or the native iPadOS/iOS app (`apps/ios`) scans the QR code or connects via Bonjour, claims the code (`POST /pair/claim`, rate-limited per source), and waits until the computer confirms (`POST /v1/remote/devices/{id}/confirm`).
4. Paired devices call `/v1` (`internal/remoteaccess/rules.go`) with their token (`octo_dev_...`; SHA-256 stored with `host_id` in `devices.json`). On public tunnels only `read|send|answer|stop` (and single-request approvals) are allowed; when a device is toggled to **Full workspace (LAN)** and connects on private/LAN IP over `TransportLAN`, interactive workspace routes and saved approval rules unlock. Detail: [`apps/harness/docs/remote-access.md`](../apps/harness/docs/remote-access.md).

### 7. Budget

1. A project has an optional `budget_usd` (`PATCH /v1/projects/{pid}`; `null` removes it).
2. Spend is one number (`internal/budget`). With a router that announced `budget_key`: the router's last reported spend for
   the project (`x-octo-spent-usd`, or `spent_after_usd` of the call record); the harness sends `x-octo-budget-key` (the
   project id) and `x-octo-budget-usd` on every request. Without a router: the sum of usage rows (reported costs plus
   `prices.toml` estimates). A flat-rate agent's figure is `subscription_equivalent_usd`, never spend.
3. Before every orchestrator request and every `spawn_agent` the gate compares spend with the budget; reached means the
   turn ends `failed` with "Project budget reached ...". The built-in loop also caps `max_tokens` so one request cannot run
   far past the budget. The router's 402 is the backstop; its `budget_spend` table survives a restart.

### 8. Memory

Every message stays verbatim in `project.sqlite`. Task records, dated facts and memory files are written only when the
project's `memory.auto_memory` allows it (default `off`; with `HARNESS_FEATURE_AUTO_MEMORY` a model's attempt raises a
`memory` approval card). Tools: `task_update`, `memory`, `memory_search`, `recall_message`. Search is three FTS5 indexes
(`search_u`, `search_t`, `search_s`). Mode `window` builds the request from capped blocks and stores a context receipt.
Code: `internal/memory`, `projectstore/{tasks,search,receipts}.go`, `orchestrator/{memory_tools,window}.go`. Detail:
[`apps/harness/docs/memory.md`](../apps/harness/docs/memory.md).

### 9. Settings, diagnostics and first start

`GET/PUT /v1/settings` (`internal/settings`) read and write `{data-dir}/harness.env` for a fixed list (provider key, tier
models, default orchestrator, router switch/key/base URL, child-env allow list, ACP trace, feature flags). Secrets are
write-only. Models, the allow list, the trace and the feature flags apply at once; keys and router settings answer
`restart_required`, and the shell restarts the sidecars through `bridge_restart`. The first-run screen is the connect screen
(UI decision 53). `harness doctor` and `GET /v1/diagnostics` (`internal/diag`) report versions, the data dir, the `PATH`
children get, each agent's command and login probe, the router state and the last 200 scrubbed log lines; see
[SYSTEM.md](SYSTEM.md#diagnostics).

### 10. Autopilot

Autopilot is a fourth turn mode beside Agent, Ask and Plan (`projectstore.ModeAutopilot`, chosen per message in the
composer's mode chip). The turn itself runs like an Agent turn (read-write, its prompt says to finish the requirements end
to end). What differs is what happens around it:

- **After the turn.** When an Autopilot turn completes (not cancelled, not aborted by a mode rule, no human message queued),
  a tool-less **judge** reads the project brief, the approved plan, the recent conversation (at most 40 entries, 24,000
  characters) and the latest reply, and answers JSON: `continue` with the next message, `done`, or `escalate`. `continue`
  starts the next turn with the judge's message as a user message marked `command: "autopilot"` (the UI badges it).
  `escalate`, a judge error or an unreadable answer ends with the `autopilot_escalated` notice; after 10 consecutive
  judge turns (`Options.AutopilotMaxSteps`) the chain stops with `autopilot_paused`. A human message resets the count and
  takes precedence over the next judge turn; cancel, `/clear` and rewind stop the chain.
- **Forms.** A `request_input` form in an Autopilot turn goes to the judge first. It may answer at most 5 forms per turn,
  never one with a password field, and only with values that pass `inputs.CheckAnswer`; anything else goes to the human.
- **The judge's model.** `models.judge` picks it (an API model, a tier name, or `acp:<agent>`); empty or `auto` uses the
  project's built-in model when there is one, else a tool-less prompt on the active ACP agent. An ACP judge runs in a new
  session with no MCP servers, switched to an ask/read-only mode when the agent offers one; it is not run at all if it would
  stay in a self-approving mode (`secureJudgeMode`), and its handler refuses every permission request and file access.
  Each judge call is bounded by 60 s.

The judge never answers approval cards (`orchestrator/autopilot.go` has no approval path): in a supervised project they
still wait for the human, and an unanswered one is denied after its timeout as in any other mode. Code: `orchestrator/autopilot.go`, `orchestrator/orchestrator.go`
(`runTurn`), `config.Models.Judge`; tests: `orchestrator/autopilot_test.go`, `autopilot_internal_test.go`,
`autopilot_judge_internal_test.go`. Bots can run unattended with the `autopilot` policy (`bots/types.go`), which is a
different setting.

## Module map

One table per part. "Tests" counts the test files beside the code; the gates that run them are under
[Gates](#gates-and-scripts). Sizes are tracked source lines on 2026-11-22 (the harness table and agent-client: 2026-12-01).

### Router (`apps/router`, crate `octo`, 91 source files, 16,405 lines; 29 test files, 13,181 lines)

| Module | Purpose | Depends on | Tests |
| --- | --- | --- | --- |
| `main.rs`, `cli.rs`, `export.rs` | Entry: `--version`, `--help`, `export-delegations --out f.jsonl [--redact]` (delegation JSONL export), else start the proxy | `proxy`, `history` | `cli.rs` unit test; `tests/delegations.rs` |
| `config.rs` (988 lines) | TOML fragments of `OCTO_CONFIG` into `Config`; `openrouter.toml`, `autoroute.toml`, `prices.toml` embedded as defaults | `serde`, `toml` | `tests/embedded_defaults.rs`, `autoroute_defaults_regression.rs` |
| `state.rs`, `routes.rs` | `AppState` (config, HTTP client, providers, history, `Auto`); the top router with tracing | all | (through the HTTP tests) |
| `proxy/` (14 files, 2,287 lines) | Axum routes, `x-octo-key` auth, body limits, provider selection, passthrough handlers, error JSON, stdin watch; `proxy/autoroute/`: `/autoroute/v1/messages`, `chat/completions`, `status`, `calls/{id}`, `route`, `route/{id}/outcome`, compaction and retry glue | `auto`, `providers`, `history` | `proxy_post.rs`, `select_provider.rs`, `chat_provider_select.rs`, `stdin_exit.rs`, `stream_cut.rs`, `autoroute*.rs`, `route_api.rs`, `route_integration.rs` |
| `auto/` (33 files, 7,146 lines) | Routing policy without Axum types. `decide/`: the per-request ladder decision (classify, gate, sticky session tier, budget caps). `delegate/`: the route endpoint's ranking (band, policy, classifier seam, `solved` derivation). `jev/`: the Decisions classifier questions and parsing. `ladder.rs` (config warnings), `stall.rs` (error/tool stalls), `hints.rs` (harness headers), `ledger.rs` (spend per budget key), `calls.rs` (call records), `body.rs` (shaping, housekeeping), `catalog.rs` (tiers, windows), `text_tool_call.rs` | `providers` (Decisions), `prices` | `price_rule.rs`, `cost_fixes.rs`, `review_fixes.rs`, `harness_integration.rs`, `route_api.rs`, `delegations.rs` |
| `history/` (17 files, 2,865 lines) | SQLite pool and migrations (`migrations/`, 14 files), HMAC caller identity, bounded async inserts, cost precedence, call payloads, session outcomes, call records and budget spend, delegation records and outcomes, pruning | `sqlx` | `history_store.rs`, `history_payload.rs`, `history_session_cost.rs`, `session_outcomes.rs`, `call_persistence.rs`, `delegations.rs` |
| `prices/` (5 files, 1,007 lines) | `prices.toml` plus the OpenRouter catalogue refresh (every 6 h when upstream is openrouter.ai) | `reqwest` | `price_catalogue.rs` |
| `providers/` (15 files, 1,600 lines) | Upstream wire formats: OpenAI chat, OpenRouter chat and Messages, Anthropic Messages, Decisions; attribution headers; stream tee for history | `history` | `provider_wire.rs`, `openai_headers.rs`, `openrouter_headers.rs`, `openrouter_models.rs` |
| `config/` | The shipped TOML fragments (13 files, 271 lines) | | |
| `scripts/` | Claude Code helpers (`claude-code-env.sh`, `claude-code-experiment.sh`, `statusline.sh`), `smoke-openrouter.sh`, `reconcile_costs.py`, `calibrate.py` | | none |
| `experiments/` | Empty (`.gitkeep`); the working directory `scripts/claude-code-env.sh` creates and fills | | |

Product docs: [`apps/router/docs/README.md`](../apps/router/docs/README.md) (architecture, proxy, autoroute, history, prices,
configuration, status).

### Harness (`apps/harness`, Go; 469 source files, 92,610 lines; 347 test files, 62,455 lines)

Generated from `go list -json ./...` (imports and test files) with a hand-written purpose per package. "Depends on" and
"Used by" list internal packages only; a `+N` means N more.

| Package | Purpose | Depends on (internal) | Used by | Files / lines | Test files |
| --- | --- | --- | --- | --- | --- |
| `cmd/harness` | The binary: `serve` (wires every package below), `doctor`, `mcp-relay`, `run` / `sessions` / `show` (legacy one-shot CLI), `version` | `acptrace`, `agent`, `anthropicclient`, `apitoken`, `bridge` +31 | - | 7 / 1112 | 16 |
| `acp` | Agent Client Protocol client: JSON-RPC over a child's stdio, session/new, load, prompt, auth, model selection | `acptrace`, `childenv` | `orchestrator`, `permission`, `providers` | 12 / 2240 | 9 |
| `accounts` | Extra logins (accounts) of ACP agents: the store `{data-dir}/agent-accounts.json`, add, rename, remove (with the folder Octo created, on request), read by the plugin registry on every call | `plugins` | `bridge`, `cmd/harness` | 5 / 594 | 3 |
| `acptrace` | Opt-in wire trace of ACP sessions under `{data-dir}/traces/` (redacted, 5 MB x 20 files) | - | `acp`, `cmd/harness`, `diag` | 2 / 350 | 1 |
| `activity` | The one-line "what the agent is doing now" label (Reading x, Running `cmd`) | - | `agent`, `orchestrator` | 1 / 159 | 1 |
| `agent` | The built-in tool loop (`agent.Loop` over `ModelClient`): streaming, thinking deltas, concurrent tools, caching breakpoints, compaction, tool-result clearing; `Runner` for the legacy CLI | `activity`, `router`, `store`, `tools` | `cmd/harness`, `orchestrator` | 8 / 1110 | 7 |
| `agentlogin` | Runs an agent's own login command in a PTY and rechecks the login while it runs (`/v1/providers/{id}/login`) | `plugins`, `terminal` | `bridge`, `cmd/harness` | 3 / 362 | 2 |
| `anthropicclient` | The Anthropic SDK client implementing `agent.ModelClient` with base URL, `WithXAPIKey`, key source and response observer | - | `cmd/harness`, `orchestrator` | 1 / 185 | 2 |
| `openaiclient` | Zero-dep `net/http` + SSE OpenAI client implementing `agent.ModelClient` for `/chat/completions` and `/responses` with `KeySource` and `ResponseObserver` | - | `cmd/harness`, `orchestrator` | 4 / 820 | 1 |
| `apitoken` | The bridge's bearer token: from `HARNESS_API_TOKEN` or generated into `{data-dir}/api-token` | - | `bridge`, `cmd/harness` | 1 / 119 | 1 |
| `approval` | Pending approval requests and turn grants; one waiting request blocks only its agent | `globx`, `projectstore` | `orchestrator`, `project` | 2 / 761 | 5 |
| `attachments` | Images attached to a message: sniffed type, size, hash name | - | `bridge`, `orchestrator`, `project`, `projectstore` | 1 / 131 | 1 |
| `bots` | Bots (hub-and-spoke): bot CRUD and settings, per-bot sessions, routines (schedule, webhook, event), handoffs between bots, skills and library, the bot tools, its own SQLite store | `approval`, `bots/computer`, `bots/scheduler`, `events`, `inputs` +5 | `bridge`, `cmd/harness` | 22 / 6199 | 3 |
| `bots/computer` | The pluggable shared-computer workspace backend a bot works in (v1: `LocalWorkspaceBackend`; Docker/VM later) | - | `bots` | 2 / 613 | 1 |
| `bots/scheduler` | Routine triggers: 5-field cron schedules (minimum interval), the polling tick, webhook tokens, rate limits | - | `bots` | 3 / 1170 | 1 |
| `bridge` | HTTP + SSE server: every `/v1` route, `/health`, `/mcp/...`, CORS, token check, loopback rules | `apitoken`, `attachments`, `browserproxy`, `buildinfo`, `childenv` +17 | `cmd/harness` | 39 / 5216 | 63 |
| `browserproxy` | Loopback reverse proxy for the Browser tab: header stripping, rewriting, inspector injection | - | `bridge`, `cmd/harness` | 3 / 921 | 1 |
| `budget` | A project's spend: the router's last report, else usage rows plus price estimates | `prices`, `projectstore`, `router` | `orchestrator`, `project` | 1 / 78 | - |
| `buildinfo` | The version and commit stamped at build time (`harness --version`, `/health`) | - | `bridge`, `cmd/harness` | 1 / 57 | 1 |
| `cache` | On-disk cache of remote tool manifests | - | `tools/remote` | 1 / 66 | 1 |
| `changes` | Change tracker: explicit writes plus before/after snapshots of the folders, pre-images, revert | `diff`, `gitx`, `projectstore` | `orchestrator`, `project` | 5 / 777 | 1 |
| `childenv` | Allow-list environment for every child process (bash, agents, language servers, probes) | - | `acp`, `bridge`, `cmd/harness`, `codehost` +9 | 1 / 239 | 2 |
| `codehost` | Code-host adapter for PR review (GitHub through the user's `gh`) | `childenv`, `gitx` | `cmd/harness`, `review` | 3 / 1237 | 2 |
| `commands` | A project's named commands and ad-hoc runs (Processes tab): start, stream, stop, restart | `childenv`, `events`, `proctree`, `projcfg`, `projectstore` +1 | `bridge`, `cmd/harness` | 5 / 1070 | 4 |
| `completion` | Pure part of inline completion: validation, fill-in-the-middle prompt, post-processing | - | `bridge`, `orchestrator`, `project` | 1 / 264 | 1 |
| `config` | Environment, flags and `harness.env` into `Config`; model tiers; context windows | `tools` | `cmd/harness`, `orchestrator`, `project`, `providers` +1 | 4 / 780 | 5 |
| `datalock` | One harness per data directory (OS lock on `harness.lock`) | - | `cmd/harness` | 4 / 118 | 2 |
| `diag` | The diagnostics report (`harness doctor`, `GET /v1/diagnostics`), scrubbed log ring of 200 lines | `acptrace`, `childenv`, `plugins` | `cmd/harness` | 2 / 613 | 1 |
| `diff` | Line counts added/removed between two texts (Myers, bounded) | - | `changes`, `orchestrator` | 2 / 159 | 2 |
| `eventbus` | Typed pub/sub domain and plugin event bus with wildcards and sequence numbers | - | `bridge`, `cmd/harness`, `extensions`, `orchestrator`, `project` | 4 / 431 | 1 |
| `events` | Per-project event hub with a monotonic `seq` | - | `cmd/harness`, `commands`, `orchestrator`, `project` +2 | 1 / 197 | 1 |
| `extensions` | Runtime `.zip` plugins (`octo.plugin/v1`): zip hardening, manifest validation, state, `ProcessWorker`, lifecycle manager | `childenv`, `eventbus`, `middleware`, `proctree` | `bridge`, `cmd/harness` | 15 / 2757 | 4 |
| `fakeacp` | Scripted ACP agent for tests and demos (`examples/fakeacp`) | - | `examples/fakeacp` | 13 / 2724 | 1 |
| `fakelsp` | Scripted language server for tests | `lsp` | - | 1 / 137 | - |
| `fakerouter` | Stand-in Octo router for tests (health, result headers, call records, route, outcomes) | - | - | 5 / 632 | - |
| `features` | Process-wide feature flags (`HARNESS_FEATURE_AUTO_MEMORY`, `HARNESS_DELEGATION_ESCALATE_ON_FAILURE`) | - | `bridge`, `cmd/harness`, `orchestrator`, `settings` | 1 / 121 | 1 |
| `files` | Confined list/read/write of files under a folder root; refuses writes into `.git` | `tools/local` | `orchestrator`, `project` | 3 / 674 | 3 |
| `gitx` | Hardened `git` runner (argv only, no hooks, no fsmonitor): refs, worktrees, branches, diffs | `childenv` | `changes`, `codehost`, `project`, `review` +2 | 4 / 1187 | 3 |
| `globx` | Doublestar glob matching (approval rules) | - | `approval`, `tools/local` | 1 / 130 | 1 |
| `inputs` | Forms agents open with `request_input`, incl. JSON-schema forms | `projectstore`, `secrets` | `bridge`, `orchestrator`, `project` | 7 / 1519 | 3 |
| `instructions` | Reads AGENTS.md / CLAUDE.md of the project folders for the built-in loop | `tools/local` | `orchestrator`, `project` | 1 / 321 | 1 |
| `limits` | Latest rate-limit headers per provider and model (memory only) | - | `bridge`, `cmd/harness` | 1 / 141 | 1 |
| `lsp` | Language-server processes and the stdio relay (frames, never interprets LSP) | `childenv` | `bridge`, `cmd/harness`, `fakelsp` | 7 / 791 | 5 |
| `mcp` | Small MCP server (Streamable HTTP) that gives an ACP orchestrator the harness's tools | `middleware` | `bridge`, `orchestrator` | 2 / 317 | 1 |
| `mcprelay` | `harness mcp-relay`: stdio-to-HTTP bridge for agents that only speak stdio MCP | - | `cmd/harness` | 1 / 191 | 1 |
| `memory` | Orchestrator memory: task records, memory files, search shaping, digest merge, redaction | `projectstore` | `orchestrator`, `project` | 9 / 2069 | 5 |
| `middleware` | Ordered HTTP, MCP RPC, turn, and tool middleware pipeline with open/closed fail modes | - | `bridge`, `cmd/harness`, `extensions`, `mcp`, `orchestrator` | 3 / 616 | 1 |
| `mockllm` | Scripted Anthropic-compatible Messages server (`examples/mockllm`) | - | `examples/mockllm` | 13 / 1507 | 4 |
| `notemd` | Markdown form of a note (front matter + body) and the description index | - | `orchestrator`, `project`, `projectstore` | 1 / 500 | 1 |
| `orchestrator` | Turns per main session, sub-agents, `spawn_agent` incl. `tier: auto`, outcomes and escalation, ACP host and orchestrator, approvals glue, queue, compaction, memory window, side question, modes, recovery | `acp`, `activity`, `agent`, `approval`, `attachments` +23 | `bridge`, `cmd/harness`, `project` | 66 / 17627 | 82 |
| `permission` | The one place that answers an ACP agent's permission request | `acp` | `orchestrator` | 1 / 87 | 1 |
| `prices` | Optional `prices.toml` of the harness (never the router's) | - | `budget`, `cmd/harness`, `orchestrator`, `project` | 1 / 194 | 1 |
| `proctree` | Stops a child with everything it started; `children.json` ledger for leftovers | - | `cmd/harness`, `commands`, `extensions`, `terminal` | 5 / 337 | 1 |
| `projcfg` | Shapes of per-project settings kept outside the project row (commands, review config) | - | `commands`, `project`, `review` | 2 / 301 | 2 |
| `project` | Service layer between bridge and orchestrator/store: validation, defaults, files, notes, sessions, branches, workspaces, usage, imports | `approval`, `attachments`, `budget`, `changes`, `completion` +19 | `bridge`, `cmd/harness` | 27 / 5501 | 1 |
| `projectstore` | SQLite: `registry.sqlite` and one `project.sqlite` per project, migrations (schema 17), backups | `attachments`, `notemd`, `usererr` | `approval`, `bridge`, `budget`, `changes` +7 | 48 / 9470 | 26 |
| `providers` | "What can run a model now": built-in loop, router, every ACP agent, with states and models; Ollama and loopback probes | `acp`, `config`, `plugins`, `usererr` | `bridge`, `cmd/harness`, `project` | 7 / 1961 | 5 |
| `remoteaccess` | Remote access: `cloudflared` quick tunnel, second listener, pairing, device tokens, allow-list, long-poll | `childenv`, `events`, `usererr` | `cmd/harness` | 16 / 2537 | 13 |
| `review` | Pull-request review (RV1): sources, worktrees, viewed marks, findings, comments, submit | `codehost`, `events`, `gitx`, `projcfg`, `projectstore` +1 | `bridge`, `cmd/harness` | 13 / 3769 | 8 |
| `review/reviewtest` | Fixtures for review tests (throw-away repo, fake `gh`) | `gitx` | - | 1 / 643 | - |
| `router` | Harness side of the router: detection, hint headers, result headers, call records, spend, route call, outcome reports | - | `agent`, `bridge`, `budget`, `cmd/harness` +2 | 6 / 877 | 4 |
| `secrets` | Per-project secret store (`secrets.json`, 0600) and its redactor | - | `inputs`, `orchestrator`, `project` | 2 / 372 | 1 |
| `sessionimport` | Imports other tools' sessions (`~/.claude/projects`, `~/.codex/sessions`, ...) | - | `project` | 5 / 1133 | 1 |
| `settings` | Backend of the settings screen: the fixed list, `harness.env` writes, apply-now hooks | `childenv`, `config`, `features` | `bridge`, `cmd/harness` | 2 / 663 | 2 |
| `store` | Legacy CLI session store (`harness.sqlite`) | - | `agent`, `cmd/harness` | 1 / 149 | 1 |
| `terminal` | PTY shells per project (Terminal tab) | `childenv`, `proctree` | `bridge`, `cmd/harness` | 7 / 960 | 2 |
| `tools` | Tool registry, result caps, `ToolUseID` | - | `agent`, `cmd/harness`, `config`, `orchestrator` +3 | 3 / 218 | 2 |
| `tools/local` | `bash`, `read_file`, `write_file`, `edit`, `list_dir`, `search_files` over labelled, confined roots | `childenv`, `gitx`, `globx`, `tools` | `cmd/harness`, `files`, `instructions`, `orchestrator` +1 | 8 / 1109 | 4 |
| `tools/remote` | Remote HTTP tool discovery and invocation (`--remote`) | `cache`, `tools` | `cmd/harness` | 1 / 135 | 1 |
| `tools/webfetch` | `web_fetch`: one GET, no private addresses unless allowed | `tools` | `orchestrator` | 1 / 387 | 1 |
| `usererr` | The error catalogue: message, hint, command, action, details for everything said to a person | - | `bridge`, `cmd/harness`, `commands`, `orchestrator` +5 | 14 / 1648 | 4 |
| `examples/fakeacp` | `main` around `internal/fakeacp` | `fakeacp` | - | 1 / 11 | - |
| `examples/mockllm` | `main` around `internal/mockllm` | `mockllm` | - | 1 / 45 | - |
| `examples/remotetool` | Minimal remote tool server (manual demo of `--remote`) | - | - | 1 / 51 | - |
| `plugins` | Plugin manifests (language servers, ACP agents, tool servers), login and version probes | `childenv` | `bridge`, `cmd/harness`, `diag`, `orchestrator` +2 | 16 / 2673 | 14 |
| `plugins-examples/subscription-agents` | Embeds the built-in `subscription-agents` manifest (12 ACP agents) | - | `cmd/harness` | 1 / 14 | - |

Other directories: `examples/` (three `main` packages), `plugins-examples/` (manifests: `subscription-agents` is embedded in
the binary; `acp-agents`, `fake-acp`, `go-tools`, `typescript-tools` are examples, loaded only when copied into a plugins
directory), `scripts/` (eight e2e and live scripts, [Gates](#gates-and-scripts)). Product docs:
[`apps/harness/docs/README.md`](../apps/harness/docs/README.md); package detail:
[`apps/harness/docs/architecture.md`](../apps/harness/docs/architecture.md).

### agent-client (`packages/agent-client`, 30 source files, 7,495 lines; 32 test files, 5,936 lines; 2026-12-01)

| Module | Purpose | Depends on | Tests |
| --- | --- | --- | --- |
| `types.ts` (1,156 lines) and `typesChanges`, `typesParity`, `typesForms`, `typesMemory`, `typesSessions`, `typesContext` (749 lines), re-exported by `types.ts` | Wire types of every route and event; type-only imports among themselves, `commands` and `review` | – | (through the others) |
| `client.ts` | The `Bridge` interface and `createHttpBridge`: fetch, `EventSource`, reconnect watchdog, error mapping | `types`, `commands`, `review`, `remoteAccess`, `lspSession`, `terminalSession`, `rare` (lazy) | `client*.test.ts` |
| `rare.ts`, `rareNames.ts` | The less-used `Bridge` methods in a lazy chunk; `rareNames` is the list `createHttpBridge` forwards | `client` types | yes |
| `state.ts` | The pure, total reducer over bridge events: `applyEvent`, `withAgents`, `withMessages`, per-session slices, `scopeState` | `types` | `state*.test.ts` |
| `sessionBridge.ts` | A `Bridge` addressed to one main session | `client` | yes |
| `review.ts`, `commands.ts`, `remoteAccess.ts`, `fileBytes.ts` | Pull-request review, project commands, the `/v1/remote` control routes, base64 file reads | `types` | yes |
| `lspChannel.ts`, `lspSession.ts`, `terminalSession.ts` | Language-server and terminal sessions over POST + SSE | `client` | yes |
| `messageProtocol.ts`, `messageClient.ts`, `messageServer.ts`, `messageBridge.ts` | The same `Bridge` over a `MessagePort`, with a method allow-list | `client` | yes |
| `bridge.ts`, `readDeadline.ts`, `index.ts` | Bridge URL and token from the environment; read deadlines; the public API | – | yes |

Rules: [`packages/agent-client/AGENTS.md`](../packages/agent-client/AGENTS.md).

### UI (`packages/ui`, 723 source files, about 85,000 lines)

| Folder | Purpose | May import | Files / lines (source) | Test files |
| --- | --- | --- | --- | --- |
| `src/app/` | `OctoApp` (the public component), `AppShell`, `ProjectWorkspace`, the phone layout, project switching, warm-up | everything below | 13 / 1,250 | 0 |
| `src/state/` | One React provider per concern (app, nav, requests, activity, project, session, workspace, file view, code, comments), the dock layout (`state/workspace/layout.ts`, pure) | `lib`, `lsp`, agent-client | 47 / 5,225 | 12 |
| `src/lib/` | Pure helpers and small hooks: formats, models, routes, storage, tab flags, `readyLazy`, `warm`, review, memory, schema forms, ... | agent-client types | 212 / 15,999 | 129 |
| `src/lsp/` | Language-server client; `hub.ts` stays in the entry, the rest loads with Monaco | `lib` | 6 / 877 | 4 |
| `src/components/primitives/` | The component library (decision 90): 65 files | `lib` | 65 / 5,141 | 6 |
| `src/components/shared/` | Pieces several features use that read app state (Markdown, model picker, request card, schema form, ...) | `lib`, `state`, `primitives` | 27 / 3,597 | 2 |
| `src/components/<feature>/` | 21 feature folders (chat, files, review, v7, settings, memory, sessions, browser, terminal, processes, ...) | `lib`, `lsp`, `state`, `primitives`, `shared`, itself | 294 / 40,023 | 25 |
| `src/components/dock/` | Tab groups, strips, drag, `TabView` (the one place features meet) | features and below | 19 / 2,721 | 2 |
| `src/demo/` | In-memory demo `Bridge` and seeded projects (`@octo/ui/demo`, loaded with `import()` for `?demo=`) | `lib`, `lsp`, agent-client | 40 / 10,437 | 2 |
| `src/styles.css` | Design tokens, base rules, Monaco overrides | – | 1 / 2,746 | – |
| `scripts/` | 23 Playwright and audit scripts (not in CI) | – | 23 / 8,070 | – |

Layering, providers and the lazy boundary: [`packages/ui/ARCHITECTURE.md`](../packages/ui/ARCHITECTURE.md). Components,
tokens and the tool-tab anatomy: [`packages/ui/COMPONENTS.md`](../packages/ui/COMPONENTS.md).

### Desktop (`apps/desktop`)

| Module | Purpose | Depends on | Tests |
| --- | --- | --- | --- |
| `src/` (Vite host, 23 files, 1,799 lines) | `App` → `bridgeChoice` (Tauri, demo or URL) → `HostedApp` / `BridgeShell` → `OctoApp`; host capabilities (folder picker, window chrome, traffic lights), host status and notices | `@octo/ui`, `@octo/agent-client`, `@tauri-apps/api` (lazy) | 9 `*.test.ts` (`pnpm --filter @octo/desktop test`) |
| `src-tauri/src/` (glue, 160 lines) | Five Tauri commands (`bridge_url`, `bridge_restart`, `bridge_log_tail`, `bridge_notices`, `chrome_debug`) and the exit hook that stops the sidecars | `octo-sidecar`, `tauri` | none; compiled in CI only |
| `src-tauri/sidecar/` (crate `octo-sidecar`, 11 files, 3,370 lines) | `port`, `shellenv` (login-shell PATH and allow-listed variables), `process` (process group, SIGTERM, 3 s, SIGKILL, pid files), `logfile` (2 MiB cap), `health`, `settings` (`OCTO_ROUTER_*` of `harness.env`), `router` (config fragments, client key), `web` (bundled phone client), `bridge` (the start sequence, API token per run) | std, no Tauri | `cargo test -p octo-sidecar` (router tests need `python3`) |
| `scripts/traffic-lights.mjs` | Playwright check of the macOS title-bar geometry on `?demo=1&titlebar=mac` | | manual |

### Web (`apps/web`, 9 source files, 650 lines)

`src/App.tsx` (pairing screen, then `OctoApp` with `shell="web"`), `pairing.ts`, `device.ts`, `guardedFetch.ts`,
`pollingEventSource.ts` (events by long poll). Tests: 3 files (`pnpm --filter @octo/web test`). `scripts/phone-flow.sh` and
`.mjs` drive a running harness through pairing (manual). [`apps/web/README.md`](../apps/web/README.md).

### Repository level

| Path | Purpose |
| --- | --- |
| `scripts/dev.sh`, `lib-ports.sh`, `test-dev-sh.sh` | `pnpm dev:all`: harness (+ mock model, + router) and the UI dev server on free ports; its own end-to-end test |
| `scripts/build-sidecar.sh`, `install.sh`, `install-go-toolchain.sh` | Build the harness and router sidecars and the phone client; build and install the app; install the pinned Go |
| `scripts/check-bundle-size.mjs`, `check-cycles.mjs`, `workflows-pinned.test.mjs`, `eslint/` | The entry-bundle budget, the import-cycle check, pinned GitHub actions, the ESLint rules `layer-imports` and `no-native-controls` |
| `.github/workflows/ci.yml` | Router: `cargo fmt --check`, clippy, `cargo test -p octo` |
| `.github/workflows/harness.yml` | Go: gofmt, vet, `go test -race -timeout 30m`, build; job `e2e`: eight e2e scripts and `pnpm test:dev-sh` (also `--router --mock`) |
| `.github/workflows/audit.yml` | job `audit`: govulncheck, `cargo audit` (router + desktop shell), `pnpm audit --prod`; daily schedule, `workflow_dispatch`, and push/PR only when lockfiles or this workflow change |
| `.github/workflows/desktop.yml` | Frontend: lint, format, all package tests, `test:scripts`, builds, bundle budget; shell: `cargo check`, fmt, clippy, `cargo test -p octo-sidecar` |
| `.github/workflows/release.yml` | Tagged desktop releases (`v*`): unsigned Linux `x86_64` AppImage, ad-hoc signed macOS `aarch64` `.app` tarball, SHA-256 checksums, draft GitHub Release |
| `docs/` | This file, [SYSTEM.md](SYSTEM.md), the [user guide](user-guide/README.md) |

## Cross-cutting rules

**Error catalogue.** Everything the harness says to a person is a `usererr.Error` (`internal/usererr`): a one-sentence
`message`, a `hint` (the next step), an optional `command` to copy, an `action` code the UI turns into a button, and
`details`. HTTP error bodies carry the same fields. Catalogue: [`apps/harness/docs/errors.md`](../apps/harness/docs/errors.md).
The UI shows them through `components/shared/ErrorNotice.tsx`.

**Approvals and scopes.** Three access levels (`supervised` = "Ask before edits", `accept_edits`, `full`); five answers (`allow`,
`allow_for_turn`, `allow_all_for_turn`, `allow_always`, `deny`); a compound command is never remembered; only the asking
agent waits; unanswered requests are denied after 30 min. [Flow 4](#4-an-approval) and
[`apps/harness/docs/v7.md`](../apps/harness/docs/v7.md).

**Secrets.** Provider keys live in `harness.env` (written by the settings API, write-only to the UI) or the process
environment. Child processes get an allow-listed environment (`internal/childenv`): names with KEY, TOKEN, SECRET,
PASSWORD, CREDENTIAL and `*_BASE_URL` are dropped unless named in `HARNESS_CHILD_ENV_ALLOW` or a manifest's `env`. Form
secrets go to `secrets.json` (0600) and reach a child only as `secret:<name>`. Everything stored, traced or logged passes
a redactor (`internal/secrets`, `internal/acptrace`, `internal/diag`). The router stores only an HMAC of the caller's key.

**Security hardening.**

| Measure | Where | Verified |
| --- | --- | --- |
| Bearer token on every `/v1` route (`HARNESS_API_TOKEN`, else generated per start); `/health`, CORS preflight and MCP outside it; SSE also takes `?token=` | `internal/apitoken`, `internal/bridge/auth.go`; the shell makes a new 256-bit token per run | Go and sidecar tests; e2e scripts |
| CORS answers only the UI's origins (`tauri://localhost`, `http://tauri.localhost`, `localhost:1420`, `127.0.0.1:1420`, plus `HARNESS_UI_ORIGINS`); settings and the folder dialog refuse non-loopback peers and foreign origins | `internal/bridge` | Go tests |
| CSP of the Tauri webview; CSP header on the phone client's HTML; remote Markdown images load only after "Load image" | `apps/desktop/src-tauri/tauri.conf.json`, `internal/remoteaccess` | `tauriCsp.test.ts`, `TestWebBuildCSPIsTheHeader`; **not verified** in the Tauri runtime or WebKit |
| No write into `.git` (any case, also through symlinks and worktree `.git` files) by the file API, `write_file`, `edit`, ACP `fs/write_text_file`, revert, rewind | `tools/local/confine.go` (`ErrGitPath`) | Go tests |
| Hardened `git`: argv only, `core.hooksPath` = null device, `core.fsmonitor=false` | `internal/gitx` | Go tests with real temporary repositories |
| Private file modes: data dir `0700`, files `0600`, tightened at every start | `internal/projectstore`, sidecar `logfile` | Go and Rust tests; Windows not verified |
| Remote access: a separate listener, device tokens (hash only), deny-by-default allow-list, no `?token=`, no MCP, one decision at a time | `internal/remoteaccess` | Go tests, a fake `cloudflared`; a real tunnel **not verified** |
| Router: non-loopback bind refused without `allow_remote` and `client_auth_key`; `x-octo-key` on every route but `/health` | `apps/router/src/proxy/auth.rs` | `cargo test -p octo` |

Not stopped: a shell command or an ACP agent running as the same OS user can read what that user can read.

**Persistence boundaries.** The harness, the router and the desktop shell never share a store or a config file. The shell
reads three keys of `harness.env` and writes the router's config fragments; the harness never reads the router's database
(it reads call records over HTTP); the router never reads the harness's. The UI keeps only view preferences in
`localStorage`.

## Where to look

| Feature | Package / directory | Docs | Verification (all scripted, no real CLI) |
| --- | --- | --- | --- |
| Project server, bridge API, SSE | `apps/harness/internal/{bridge,project,projectstore,events}` | `apps/harness/docs/architecture.md` | `go test ./...`; `apps/harness/scripts/e2e-acp-orchestrator.sh` drives it with curl |
| Orchestrator, sub-agents, tiers | `internal/{orchestrator,agent,anthropicclient}` | `apps/harness/docs/architecture.md` | `apps/harness/scripts/e2e-router.sh` (three sub-agents on one budget key) |
| Orchestrator on an ACP agent, MCP | `internal/{acp,permission,mcp,mcprelay}`, `internal/orchestrator/acp_*.go`; `apps/harness/docs/acp-orchestrator.md` | `apps/harness/docs/acp-orchestrator.md` | `apps/harness/scripts/e2e-acp-orchestrator.sh` |
| Plugins, agent manifests, login probes | `internal/plugins`, `apps/harness/plugins-examples/` | `apps/harness/docs/providers.md`, `plugins-examples/` | `apps/harness/scripts/test-subscriptions.sh` (live, needs the CLIs and accounts) |
| Runtime extensions (`.zip` plugins, middleware, event bus, ESM UI) | `internal/{extensions,middleware,eventbus}`, `internal/bridge/extensions*.go`; client `packages/agent-client/src/{extensionsClient,typesExtensions}.ts`; UI `packages/ui/src/components/plugins/`, `packages/ui/src/components/shared/`, `packages/ui/src/components/settings/PluginsSection.tsx`; sample `examples/plugins/turn-auditor/` | `apps/harness/docs/extensions.md` | `go test ./internal/{extensions,middleware,eventbus,bridge,orchestrator}` (`TestExtensionsFullStackE2EWithTurnAuditor`) |
| Agent accounts (several logins of one agent), login button, usage limits, opt-in limit fallback | `internal/{accounts,agentlogin}`, `internal/plugins/{accounts,accounts_types,manifest_accounts,limits}.go`, `internal/bridge/{accounts,agent_login}.go`, `internal/orchestrator/{acp_accounts,acp_limits,limit_fallback}.go`; UI `packages/ui/src/components/settings/{AgentAccountsPane,LimitFallbackGroup}.tsx`, `settings/accounts` (rows, Log in, login sheet), `components/chat/LimitChooser.tsx`, `lib/providers/{accounts,limitFallback}.ts` | `apps/harness/docs/providers.md` (primary), `acp-orchestrator.md`, `errors.md` | `go test ./internal/{accounts,agentlogin,plugins,orchestrator}`; `e2e-accounts.sh` (scripted agent only) |
| Child process environment | `internal/childenv` | `apps/harness/docs/providers.md` (allow-list) | `go test ./internal/childenv` |
| Language servers | `internal/{lsp,fakelsp}`; UI `packages/ui/src/lsp` | `apps/harness/docs/README.md` | `go test` (real `gopls` test when installed) |
| Files and code pane | `internal/files`, `packages/ui/src/components/files` | `apps/harness/docs/architecture.md` | `go test`; UI scripts |
| Usage, cost, limits, prices | `internal/{prices,limits}`, usage rows in `projectstore` | `apps/harness/docs/settings.md` | `go test` |
| Router integration (hints, headers, budget, compaction) | harness `internal/{router,budget,fakerouter}`; router `src/auto/{hints,ledger,calls}.rs`, `src/proxy/autoroute/` | `apps/router/docs/autoroute.md` | `apps/harness/scripts/e2e-router.sh`; `cargo test -p octo` (`tests/harness_integration.rs`, `tests/call_persistence.rs`) |
| Delegation routing (`tier: auto`), outcomes, escalation | harness `internal/orchestrator/{auto,spawn,delegation}.go`, `internal/router/{route,outcome}.go`; router `src/auto/delegate/`, `src/history/delegations.rs` | `apps/router/docs/history.md` | `e2e-router.sh`; `tests/route_api.rs`, `tests/delegations.rs` |
| Price rule, ladder, autoroute | `apps/router/src/auto/`, `apps/router/config/autoroute.toml`, `prices.toml` | `apps/router/docs/autoroute.md` | `tests/price_rule.rs`, `tests/cost_fixes.rs` |
| Changes, approvals, queue, forms, secrets (v7) | `internal/{changes,diff,approval,inputs,secrets}`, `orchestrator/{approvals,queue,secrets}.go`; `apps/harness/docs/v7.md` | `apps/harness/docs/v7.md` | `apps/harness/scripts/e2e-v7.sh` |
| Project and parallel sessions, worktrees, branches | `projectstore/{project_sessions,workspaces}.go`, `orchestrator/sessions.go`, `project/{sessions,workspaces,branches}.go`; `apps/harness/docs/sessions.md` | `apps/harness/docs/sessions.md` | `go test`; `e2e-sessions.sh`, `e2e-parity.sh` (not in CI) |
| Memory | `internal/memory`, `projectstore/{tasks,search,receipts}.go`, `orchestrator/{memory_tools,window}.go`; `apps/harness/docs/memory.md` | `apps/harness/docs/memory.md` | `go test`; `e2e-v7.sh` |
| Settings and `harness.env` | `internal/{settings,config,features}`; `apps/harness/docs/settings.md` | `docs/user-guide/install.md` | `go test ./cmd/harness ./internal/settings` |
| Diagnostics, wire trace, schema versions | `internal/{diag,acptrace}`, `cmd/harness/doctor.go`, `projectstore/migrate.go` | `apps/harness/cmd/harness/doctor.go` | `go test ./cmd/harness ./internal/diag ./internal/projectstore` |
| Remote access and the phone client | `internal/remoteaccess`, `cmd/harness/remote.go`, `apps/web`; `apps/harness/docs/remote-access.md` | `apps/harness/docs/remote-access.md` | `go test ./internal/remoteaccess`; `e2e-remote.sh` (not in CI) |
| Pull-request review | `internal/{review,codehost,gitx}`; UI `components/review`; `apps/harness/docs/review.md` | `apps/harness/docs/review.md` | `go test` with a fake `gh` |
| Sidecars, ports, PATH, stop order | `apps/desktop/src-tauri/sidecar/`, `apps/desktop/src-tauri/src/lib.rs` | `apps/desktop/AGENTS.md` | `cd apps/desktop/src-tauri && cargo test -p octo-sidecar` |
| Dev stack and installer | `scripts/{dev,build-sidecar,install}.sh` | `scripts/install.sh` | `pnpm test:dev-sh` |
| Client, reducer, message bridge | `packages/agent-client/src` | `apps/harness/docs/architecture.md` and the specs that extend it | `pnpm --filter @octo/agent-client test` |
| UI (layers, tabs, chat, usage, demo) | `packages/ui/src`, `packages/ui/ARCHITECTURE.md`, `packages/ui/COMPONENTS.md` | `packages/ui/COMPONENTS.md` | `pnpm --filter @octo/ui test`, `packages/ui/scripts/*.mjs` |
| Router proxy and history | `apps/router/src`, `apps/router/docs/` | (product docs) | `cargo test -p octo` |
| Inline completion | `internal/completion`, `POST /v1/projects/{id}/complete`; editor provider in `packages/ui/src/components/files/editor/completion` | `apps/harness/docs/architecture.md` | `e2e-v7.sh` case, `go test ./internal/completion` |
| Bots (Hub-and-Spoke teammates, routines, Library, Shared Computer) | `internal/bots/{,computer,scheduler}`, `internal/bridge/bots.go`; client `packages/agent-client/src/bots*.ts`; UI `packages/ui/src/components/bots/`, `components/settings/BotsSection.tsx`, `state/bots.tsx` | `apps/harness/docs/bots.md`, `docs/user-guide/bots.md` | `go test ./internal/bots/...`, `@octo/agent-client` & `@octo/ui` tests, `ui-tour.mjs --only bots` |

## Environment variables and settings

Rebuilt on 2026-11-19 and checked again on 2026-11-22 from the code: `os.Getenv` / `os.LookupEnv` and the setting ids in `apps/harness`, `env::var` in
`apps/router` and `apps/desktop/src-tauri`, `import.meta.env` and `process.env` in the TypeScript packages, and the
variables the scripts in `scripts/` and `apps/*/scripts/` read. A name no code reads is not listed. "Settings" =
editable through `GET/PUT /v1/settings` (stored in `harness.env`; `apps/harness/docs/settings.md`). Process environment
beats the file; flags beat both. Test-only variables (`OCTO_FAKEACP_*`, `OCTO_FAKELSP_CHILD`, `OCTO_TEST_VAR`,
`OCTO_STUB_APP_DIR`) are left out.

**Desktop shell (`octo-sidecar`)** forwards, from the user's login shell to the harness, `PATH` and these names when the shell has them: `LANG`, `LC_*`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME`, `SSH_AUTH_SOCK`, `NVM_DIR`, `BUN_INSTALL`, `PNPM_HOME`, `VOLTA_HOME`, `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` (both cases), `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`, `TMPDIR`, `SHELL`, `USER`, `LOGNAME`, `TERM`. Never a name containing KEY, TOKEN, SECRET, PASSWORD, PASSWD or CREDENTIAL; never a name set in `harness.env`. Not verified on macOS. `harness doctor` lists the names child processes get (`shell_env_set`).

### Harness (`apps/harness`)

| Name | Default | Read in | What it does |
| --- | --- | --- | --- |
| `ANTHROPIC_API_KEY` (setting; applies at once through the settings API) | empty | `internal/config` | Bearer / key the Messages client sends. Empty with no Octo key and no custom base URL: the built-in loop is unavailable (ACP agents still work) |
| `OPENCODE_API_KEY` (setting; applies at once through the settings API) | empty | `internal/config`, `internal/orchestrator` | API key for direct `opencode:<model>` requests (`opencode-api`); live-swapped via `KeySource`, never passed to children |
| `OPENCODE_BASE_URL` (setting; applies at once) | `https://opencode.ai/zen/v1` | `internal/config`, `internal/providers`, `internal/orchestrator` | Base URL of the OpenCode API gateway (Go preset `https://opencode.ai/zen/go/v1`) |
| `OPENCODE_SDK` (setting; applies at once) | `auto` | `internal/config`, `internal/orchestrator` | Transport mode for `opencode:<model>`: `auto` (Claude -> Anthropic `/messages`, GPT/Codex -> OpenAI `/responses`, others -> OpenAI `/chat/completions`), `anthropic`, or `openai` |
| `ANTHROPIC_BASE_URL` (flag `--base-url`) | the Anthropic API host | `internal/config` | A router must be given as `.../autoroute`; hints and result headers exist only there. A loopback URL is probed for reachability (`apps/harness/docs/providers.md`) |
| `HARNESS_OCTO_KEY` (flag `--octo-key`) | empty | `internal/config` | Sent as `x-octo-key` |
| `HARNESS_DATA_DIR` (flag `--data-dir`) | `./data/harness` | `internal/config`, `cmd/harness/doctor_datadir.go` | The data directory. Not settable from `harness.env`. `harness doctor` prefers the desktop app's directory when it exists and neither is given |
| `--addr` (flag only) | `127.0.0.1:8790` | `cmd/harness/serve.go` | Listen address of `harness serve` |
| `HARNESS_API_TOKEN` | generated per start into `{data-dir}/api-token` (`0600`) | `internal/apitoken` | Bearer token required on `/v1/**` (16+ printable ASCII characters); env only, never passed to children. The Tauri shell, `scripts/dev.sh` and the e2e scripts set it |
| `HARNESS_NO_API_TOKEN` (flag `--no-api-token`) | off | `internal/apitoken`, `internal/config` | `1` turns the token check off (tests and scripts only; logs a warning) |
| `HARNESS_UI_ORIGINS` | none | `cmd/harness/serve.go`, `internal/bridge` | Extra browser origins of the UI, comma-separated, beside `tauri://localhost`, `http://tauri.localhost`, `http://localhost:1420`, `http://127.0.0.1:1420` (`bridge.DefaultUIOrigins`). Only these get CORS answers and reach the settings routes. `scripts/dev.sh` sets it to the dev server's port |
| `HARNESS_EXIT_ON_STDIN_CLOSE` (flag `--exit-on-stdin-close`) | off | `cmd/harness/serve.go` | Exit on EOF of stdin. The shell sets `1` |
| `HARNESS_MODEL_ORCHESTRATOR`, `_FAST`, `_BALANCED`, `_DEEP` (settings, apply at once) | `BuiltinModels` in `internal/config/config.go` | `internal/config`, `internal/settings` | A model id, or `acp:<agent>[/<model>]` |
| `HARNESS_MODEL_COMPLETION` (setting, at once) | empty = `qwen2.5-coder:1.5b` (`DefaultOllamaSmallModel`) | `internal/config` | The Ollama model tag of the small inline-completion tier |
| `HARNESS_OLLAMA_BASE_URL` (setting, at once) | `http://127.0.0.1:11434` | `internal/config` | The Ollama server of that tier; its reachability is probed (`apps/harness/docs/providers.md`) |
| `HARNESS_MAX_TURNS` (flag `--max-turns`) | `25` | `internal/config` | Loop iterations per agent |
| `HARNESS_STREAM` | `true` | `internal/config` | Stream model answers |
| `HARNESS_PROMPT_CACHING` (flag `--prompt-caching`) | `true` | `internal/config` | Turn off for a gateway that rejects `cache_control` |
| `HARNESS_MAX_TOOL_RESULT_BYTES`, `HARNESS_MAX_REPORT_BYTES`, `HARNESS_READ_FILE_LINES` | 48 KiB, 32 KiB, 2000 | `internal/config`, `internal/tools` | What goes back into model context |
| `HARNESS_CONTEXT_WINDOWS` | built-in table | `internal/config` | `model=tokens,...` |
| `HARNESS_PLUGINS_DIR` (flag `--plugins-dir`, repeatable) | none | `internal/config`, `cmd/harness/serve.go` | Extra plugin directories |
| `HARNESS_NO_BUILTIN_PLUGINS` (flag `--no-builtin-plugins`) | `false` | `internal/config` | **Every harness started by a test or script sets `1`** |
| `HARNESS_MAX_RUNNING_SESSIONS` | `6` | `internal/config`, `internal/orchestrator` | Sessions that may run a turn at once across all projects (1-32); a project's own cap is `session_settings.max_running` (default 3) |
| `HARNESS_ACP_IDLE` | `30m` | `internal/config` | Idle ACP orchestrator session shutdown |
| `HARNESS_ROUTE_TIMEOUT` | `2500ms` | `internal/config` | The route call of `tier: auto` |
| `HARNESS_DEFAULT_ACCESS` | `supervised` | `cmd/harness/serve.go` (`v7Env`) | Access of projects created without one: `supervised` ("Ask before edits"), `accept_edits`, `full` |
| `HARNESS_APPROVAL_TIMEOUT` | `30m` | `cmd/harness/serve.go` | An unanswered approval is denied after this; `0` or negative: wait for ever |
| `HARNESS_FEATURE_AUTO_MEMORY` (setting, at once) | `true` | `internal/features` | Feature flag behind automatic memory writes and the "Enable auto memory?" prompt (`GET /v1/config` `features.auto_memory`) |
| `HARNESS_DELEGATION_ESCALATE_ON_FAILURE` (setting, at once) | off | `internal/features`, `internal/orchestrator/delegation.go` | Policy `delegation.escalate_on_failure` (on = `once`): retry a failed router-chosen sub-agent once on the next stronger candidate (`apps/harness/docs/architecture.md`, "Delegation outcomes and escalation") |
| `[autoroute.delegation] classifier`, `model_path` (router `config/autoroute.toml`) | `jev`, `""` | `apps/router/src/auto/delegate/classifier.rs` | Who decides a delegation's band: `jev`, `heuristic` (no model call), `learned` (declared; falls back to the heuristic with the reason recorded) |
| `HARNESS_ACP_TRACE` (setting, at once) | off | `cmd/harness`, `internal/acptrace` | Wire trace under `{data-dir}/traces/` for sessions that start afterwards |
| `HARNESS_MODEL_DISCOVERY` | on | `cmd/harness/serve.go`, `internal/bridge/providers.go` | `0` turns off the discovery of agents' models (`apps/harness/docs/providers.md`) |
| `HARNESS_CHILD_ENV_ALLOW` (setting, at once) | empty | `internal/childenv` | Extra names or `PREFIX_*` passed to every child process. Without it children get only the allow-list of `internal/childenv`; names containing KEY, TOKEN, SECRET, PASSWORD, CREDENTIAL and `*_BASE_URL` are dropped unless named here or passed by a manifest's `env` |
| `HARNESS_IMPORT_HOME` | the user's home directory | `internal/sessionimport` | Where "Import sessions" looks for other tools' session stores (`~/.claude/projects`, `~/.codex/sessions`, ...); for tests and unusual homes |
| `HARNESS_REMOTE_CLOUDFLARED`, `HARNESS_REMOTE_ADDR`, `HARNESS_REMOTE_LAN_ADDR`, `HARNESS_REMOTE_MDNS`, `HARNESS_REMOTE_WEB_DIR` (flag `--remote-web-dir`), `HARNESS_REMOTE_WEB_PROXY`, `HARNESS_REMOTE_ALLOW`, `HARNESS_REMOTE_DEVICE_IDLE_DAYS`, `HARNESS_REMOTE_IDLE_OFF_HOURS` | `cloudflared` on PATH, `127.0.0.1:0`, `:0`, `1`, none, none, `send,answer,stop`, `30`, `8` | `internal/remoteaccess` | Remote access. Not settings; see `apps/harness/docs/remote-access.md` |
| `OCTO_CODEX_HOME`, `OCTO_OMP_DIR` | none | `plugins-examples/subscription-agents/plugin.json`, `internal/orchestrator/skills.go` | Become `CODEX_HOME` and `PI_CODING_AGENT_DIR` for those agents. Since 2026-11-26 `OCTO_CODEX_HOME` steers the default Codex account only |
| `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GEMINI_CLI_HOME`, `GEMINI_FORCE_FILE_STORAGE`, `XDG_DATA_HOME` (account isolation) | none | `plugins-examples/subscription-agents/plugin.json` (`accounts.env`, `accounts.extraEnv`), `internal/plugins/accounts.go` | **Set by the harness for the child process of an extra account of an agent**, to that account's folder (`XDG_DATA_HOME` for Devin; `GEMINI_FORCE_FILE_STORAGE=true` through `extraEnv`); never read from the harness's own environment. The one exception is the existing `OCTO_CODEX_HOME` above. `CODEX_HOME` and `XDG_*` stay in the child allow-list as before; `GEMINI_*` is dropped from a child by the filter, but a manifest's `env` is applied after it, so the account's value reaches that child only |
| `OCTO_ROUTER_ENABLED`, `OCTO_ROUTER_UPSTREAM_KEY`, `OCTO_ROUTER_BASE_URL` | off, empty, empty | stored by the harness (settings, restart); **read by the desktop shell** | Never passed to child processes |
| `OCTO_MCP_TOKEN`, `OCTO_PICK_START` | internal | `internal/orchestrator`, `internal/bridge/pickfolder.go` | Set by the harness for its own children (the MCP relay; the Windows folder dialog). Not for users |
| `OCTO_PLUGIN_ID`, `OCTO_PLUGIN_VERSION`, `OCTO_PLUGIN_DATA_DIR`, `OCTO_PLUGIN_CONFIG` | set per extension worker | `internal/extensions/worker_proc.go` | Set by the harness for runtime extension backend subprocesses (plugin ID, version, `{data-dir}/plugins-data/<id>/`, JSON config) alongside the `childenv` allow-listed environment (`apps/harness/docs/extensions.md`) |

Read only to find a display, a shell or a home: `DISPLAY`, `WAYLAND_DISPLAY` (folder dialog), `SHELL`, `COMSPEC` (terminal), `XDG_DATA_HOME`, `APPDATA` (`doctor`).

**Agent manifests** (`plugins-examples/subscription-agents/plugin.json`): the harness forwards `COPILOT_GITHUB_TOKEN`,
`XAI_API_KEY`, `CURSOR_API_KEY`, `WINDSURF_API_KEY`, `FACTORY_API_KEY` from its own environment to the matching agent
only. A vendor key forwarded this way can switch an agent from the subscription to per-token billing.

### Router (`apps/router`)

| Name | Default | Read in | What it does |
| --- | --- | --- | --- |
| `OCTO_CONFIG` | `./config/` | `src/config.rs` | A config directory of TOML fragments, or one legacy `config.toml`. The only way the shell configures it |
| `OCTO_HISTORY_TOKEN_KEY` | `history.token_key`, else an auto-generated `.key` beside the database | `src/history/mod.rs` | HMAC key for caller identity |
| `OCTO_EXIT_ON_STDIN_CLOSE` | off | `src/proxy/stdin_watch.rs` | The shell sets `1` |
| `OCTO_PRICES_REFRESH` | unset | `src/prices/mod.rs` | `off` or `catalogue`; beats `[prices] refresh` in `prices.toml`. Unset: prices are refreshed from the OpenRouter catalogue only when the upstream URLs point at openrouter.ai (every 6 h, cache `prices-catalogue.json` beside the history database); `apps/router/docs/prices.md` |
| `RUST_LOG` | `info` | `src/main.rs` (`tracing`) | Log filter |
| `config/*.toml` | shipped files in `apps/router/config/` | router | Bind address, upstream URLs, ladder, `never_pay_more_for_less` (default true), budgets, `[autoroute.route]`, prices, history. Not environment variables |

The helper scripts in `apps/router/scripts/` (`claude-code-env.sh`, `claude-code-experiment.sh`, `statusline.sh`) read `OCTO_BIND`, `OCTO_ROOT`, `OCTO_EXPERIMENTS_DIR`, `OCTO_URL`, `OCTO_SESSION`, `OCTO_CLIENT_AUTH_KEY`, `OCTO_CC_REQUIRE_LOCAL`, `OCTO_CC_SKIP_PERMISSIONS`; see `apps/router/README.md`.

### Desktop shell and UI host

| Name | Default | Read in | What it does |
| --- | --- | --- | --- |
| `OCTO_BRIDGE_URL` | unset | `apps/desktop/src-tauri/src/lib.rs`, `sidecar/src/bridge.rs` | `http(s)://host:port`: start nothing, use that harness |
| `OCTO_BRIDGE_TOKEN` | none | same | The API token of the harness at `OCTO_BRIDGE_URL` |
| `OCTO_HARNESS_BIN`, `OCTO_ROUTER_BIN` | the `harness` / `octo` file next to the executable | same | For experiments |
| `OCTO_DEBUG_CHROME` | unset | `src-tauri/src/lib.rs` (`chrome_debug`); `apps/desktop/src/windowChrome.ts`, `useWindowChrome.ts` | Any value but empty or `0`: draw the traffic-light alignment guide and log the configured position (`octo chrome: trafficLightPosition ...` on stderr and the console). macOS title-bar alignment (`apps/desktop/README.md`), `apps/desktop/README.md` |
| `VITE_HARNESS_BRIDGE_URL` | `http://127.0.0.1:8790` | `apps/desktop/src/bridgeChoice.ts`, `packages/agent-client/src/bridge.ts` (fallback name `HARNESS_BRIDGE_URL`), build time | Bridge the browser UI connects to |
| `VITE_HARNESS_API_TOKEN` | none | same | The token a browser dev UI sends (`scripts/dev.sh` sets it); do not set it for a production build, Vite would bake it in |
| `OCTO_DEV_UI_PORT` | `1420` | `apps/desktop/vite.config.ts`, `scripts/dev.sh` | Dev server port. `tauri dev` always uses 1420 |
| `OCTO_WEB_PORT` | `1430` | `apps/web/vite.config.ts` | Dev server port of the web client |
| `TAURI_DEV_HOST` | unset | `apps/desktop/vite.config.ts`, `apps/ios/vite.config.ts` | Tauri mobile dev host (port `1440` / HMR `1441` on `apps/ios`) |
| `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`, `NODE_PATH` | unset | `packages/ui/scripts/browser.mjs` | The browser scripts: which Chromium to launch; where to find Playwright |

### Scripts

| Name | Default | Read in | What it does |
| --- | --- | --- | --- |
| `OCTO_DEV_PORT_BASE` | unset | `scripts/dev.sh`, `scripts/test-dev-sh.sh` | `N`: the four defaults move to N (bridge), N+1 (mock), N+2 (router), N+3 (UI); they stay defaults, so a busy one moves on |
| `OCTO_DEV_BRIDGE_PORT`, `OCTO_DEV_MOCK_PORT`, `OCTO_DEV_ROUTER_PORT` | `8790`, `8791`, `8792` | `scripts/dev.sh` | A busy default moves to the next free port; an explicit busy port is an error naming the process |
| `OCTO_DEV_ROUTER_DIR` | `~/.local/share/octo-dev/router` | `scripts/dev.sh` | Router history for `--router` |
| `OCTO_ROUTER_UPSTREAM_KEY`, `OPENROUTER_API_KEY` | none | `scripts/dev.sh --router` | Upstream key when not `--mock` |
| `OCTO_TEST_PORT_BASE` | unset | `scripts/test-dev-sh.sh` | `N`: the test uses N..N+3, which must be free |
| `GO_VERSION` | `1.26.11` | `scripts/install-go-toolchain.sh` | The Go release it installs |
| `OCTO_NO_ROUTER` | `0` | `scripts/build-sidecar.sh`, `scripts/install.sh` | `1`: placeholder instead of a router build |
| `OCTO_NO_WEB` | `0` | `scripts/build-sidecar.sh` | `1`: skip building the phone client (same as `--no-web`) |
| `E2E_MOCK_PORT`, `E2E_HARNESS_PORT`, `E2E_ROUTER_PORT`, `E2E_DIRECT_PORT`, `E2E_ESCALATE_PORT`, `E2E_PORT_STDIO`, `E2E_PORT_HTTP`, `E2E_PORT_NOKEY`, `E2E_PORT_AGY`, `E2E_WAIT_SECS` | 88xx (each script's header lists them); waits 60 s (v7: 120) | `apps/harness/scripts/e2e-acp-orchestrator.sh`, `e2e-router.sh`, `e2e-v7.sh`, `e2e-accounts.sh` (`E2E_MOCK_PORT` 8840, `E2E_HARNESS_PORT` 8841) | Ports and the bound of every wait. A busy default moves on; a busy port you set is an error. `e2e-parity.sh`, `e2e-remote.sh` and `e2e-sessions.sh` still use fixed ports (8840-8843, 18842) |
| `OCTO_TEST_<ID>` | unset | `go test -tags subscription` (`apps/harness/scripts/test-subscriptions.sh`) | Opt in to a live agent run |
| `BRIDGE`, `PHONE`, `LOCAL_TOKEN`, `PROJECT_DIR` | none | `apps/web/scripts/phone-flow.mjs` | The phone-flow check against a running harness |

## Status

Summary of what is implemented and what CI and local scripts exercise. **Verified in CI** means the automated
gates in [Gates](#gates-and-scripts). **Verified here** means this build environment: scripted agents, the mock model, the
fake router, a real router with a mock upstream, demo data and Playwright on Linux. Many paths are **not verified** with a
real vendor agent CLI, the Tauri shell on macOS, WebKit, or production installs. Run the suites yourself before relying on
a row that says "not verified".

| Area | State | Verified here | Not verified |
| --- | --- | --- | --- |
| Harness project server, bridge, orchestrator loop, sub-agents, files, plugins, LSP relay | Built | Go gates; `gopls` test when installed | Built-in loop with a real API key |
| Usage, cost, limits | Built | Go gates | Manual verification with real subscriptions; subscription limits (not read by design) |
| Router: ladder, price rule, hints, headers, route endpoint, call records, persisted spend, stdin exit | Built; verified live (run 2) | `cargo test -p octo` | Low-tier price against a billed call; compaction on a real upstream |
| Harness router integration (I1, I2): hints, one spend number, budget gate, `tier: auto` | Built; verified live (runs 1 and 2) | `e2e-router.sh` | Equal spend after the last call (checklist 1.2); compaction with `ceiling` or `fixed` on a real router |
| Delegation records, outcome reports, the `solved` label, `octo export-delegations`, escalation on failure (2026-11-20; setting off by default) | Built | `cargo test -p octo` (`tests/delegations.rs`); Go tests; `e2e-router.sh` cases 7 and 8 against the real router | A real model or agent; the label's noise rate (unknown) |
| Router decision quality | Verified live (run 1): classifier answered in 49–93 ms | | Bands beyond that run |
| ACP orchestrator (S2), MCP server, relay | Built; verified live with Claude Code (runs 1 and 2) | `e2e-acp-orchestrator.sh` | Copilot and Grok logged in; each CLI's handling of `mcpServers`, `session/load`, tool titles |
| Additions to several accounts per agent (2026-11-26): rename, remove with the folder, login button, usage limit and "use another account", one account only, Gemini and Devin, `harness doctor` per account | Built | Go tests, UI tests, `e2e-accounts.sh` and the demo bridge, all with the scripted agent and shell-script login commands only | **Any real CLI or real account; no live run is recorded:** that two Claude Code logins stay apart in the macOS Keychain per folder; each CLI's login inside Octo's terminal session; the real limit messages and where they arrive (a limit reported as plain answer text is not caught); the reset-time format; Gemini's forced file storage; Devin's folder move |
| Opt-in limit fallback (`models.limit_fallback`, F2): ordered project fallback list (max 4, up to 3 hops per orchestrator turn; `models.orchestrator` unchanged), `limit_fallback_used` turn notice, remote PATCH denial, settings editor, and demo `?fallback=` knob | Built | Go unit & integration tests (`internal/{config,project,orchestrator,remoteaccess,usererr}` with `fakeacp` and `mockllm`), `@octo/agent-client` & `@octo/ui` unit tests, Playwright Chromium dark/light at 1440/1024/390 + `spacing-audit` & `width-stability` on demo data | Real Claude Code, Copilot, and Grok plan-limit payloads ([`live-agents.md`](verification/live-agents.md) Case 10), real accounts, sub-agents (out of scope), real phone, WebKit, macOS, Windows, GitHub-side CI |
| ACP agent manifests (12) | Written from vendor docs and the ACP registry | Scripted agents; live CLIs need `test-subscriptions.sh` | codex, cursor, opencode, antigravity, gemini, devin, droid, omp, pi: no run recorded; run 1's silent Copilot turn not reproduced |
| Live activity (thinking, plan, tool rows, quiet notice) | Built | Scripted agent: timing; secrets never leave the harness | Whether real agents send chunks at all (the wire trace shows it) |
| Settings API (`harness.env`), no-key start | Built | Go gates; both e2e scripts | Harness and shell writing `harness.env` at the same moment |
| Providers endpoint (`GET /v1/providers`, `422`, `409`) | Built | Go tests with fake probe commands | Real CLI probes; "connected means selectable" and provider preferences (not built) |
| R1 harness: doctor, diagnostics, wire trace, schema versions | Built | Go gates; migration from an older schema; newer database refused | Any real CLI (checklist 1.3, 1.4) |
| v7 harness: changes, approvals, queue, forms, secrets | Built | Go gates; `e2e-v7.sh` | An ACP agent asking for permission in a supervised project (checklist 2.9) |
| Memory M1 (task records, facts, memory files, search, digest) | Built; partly verified live (run 2: some word forms) | Go gates | Whether models search when they should |
| Memory M2 (window context, receipts) | Built, opt-in; first version measured 15% dearer than `full` (run 2) | 300 scripted exchanges; receipts | The stepped window on a real caching provider |
| Memory M3 (UI view) | Built | Playwright on demo data | A real harness; embeddings (not built) |
| Inline completion (harness endpoint and UI) | Built | `e2e-v7.sh` case; Playwright on demo data | Latency and suggestion quality with a real model (checklist 2.11) |
| Pull-request review: RV1 harness, RV2 UI | Built; RV3 (AI pass) designed, not built | Fake `gh`; Playwright on demo data | Real `gh` and GitHub (checklist 2.13); very large pull requests |
| Bridge API token | Built | Go and sidecar tests; e2e scripts | Tauri shell not compiled here; browser `EventSource` with `?token=` |
| Desktop sidecars: ports, PATH, health, stop order, stdin exit, router sidecar | Built; verified live (run 2: sidecars exit with the app) | `cargo test -p octo-sidecar`; `pnpm test:dev-sh`, incl. `--router --mock` | The Tauri glue compiled in CI only; the installed app on macOS |
| Installer (`scripts/install.sh`) & release workflow (`.github/workflows/release.yml`) | `scripts/install.sh` verified live on Linux (run 2); `.github/workflows/release.yml` added (unsigned Linux `x86_64` AppImage, ad-hoc signed macOS `aarch64` `.app` tarball, SHA-256 checksums, draft GitHub Release on `v*` tags) | `scripts/install.sh`: prerequisite output with a stub `PATH` (P8b); `release.yml`: SHA-pinned, YAML and `pnpm test:scripts` verified | `scripts/install.sh` on macOS; `release.yml` GitHub Actions runner build, Linux AppImage workflow output, and macOS bundle (not verified on a real Mac) |
| Desktop title bar (decision 54); macOS traffic-light alignment (2026-11-19: `trafficLightPosition` `{24, 22}`, from desktop dev-server geometry scripts) | Built | Desktop unit tests; `apps/desktop/scripts/traffic-lights.mjs` on the dev server (`?demo=1&titlebar=mac`, drawn from the same constants) | **The real macOS window** (traffic lights, drag, zoom, full screen; `OCTO_DEBUG_CHROME=1` draws the guide); macOS 15 and older (lights 20 apart); the Rust is not compiled here |
| UI: workspace, tabs, files, comments, LSP, usage, palette, demo | Built (up to v6.3 part 1) | Frontend gates; Playwright on demo data; screenshots | Touch, screen readers, forced colours; WebKit |
| UI: shell pass, settings page, providers, connect screen (decisions 51–60) | Built | Playwright on demo data; UI unit tests | A live harness's `/v1/providers`; WebKit |
| UI: usability pass (2026-11-12) | Built | Playwright on demo data; unit tests | WebKit; light theme for the new controls |
| UI: v7 (changes, queue, approvals, forms) | Built (mounted in `cedc10c`) | status not recorded | Live use in a supervised project (checklist 2.9) |
| UI part 2 (decisions 24, 26–28, 30, 31, 37–40) | Partly built; per decision not recorded | status not recorded | The rest |
| UI decisions 64–78 | Built in batches 1 to 4 (frame, status bar, settings scopes, review workspace, provider list, skeletons); per decision "As built" notes in the UI spec | Playwright scripts on demo data | WebKit; a live harness |
| UI polish (layout, settings, providers, review workspace) | Built | UI unit tests; Playwright scripts on demo data | WebKit and macOS |
| UI: Sessions tab and session rows (off by default in stock UI) | Built | Unit tests; Playwright on demo data | Real agent session resume |
| Harness project sessions (schema 13) and error catalogue `internal/usererr` (structured `message`, `hint`, `command`, `action`, `details`) | Built | Go gates (catalogue and sweep tests) | Real agents' failures; an older UI against the new bodies |
| Memory M4 (sessions as exchanges), M5 (notes with descriptions), M6 (a task exists only when a turn did work; `project.sqlite.pre-m6`; the schema 14 migration) | Built | Go gates | A real project's migration on existing data |
| Slash commands and `/clear`, `remember`, images, side question on the project's agent, itemised context | Built | Go gates; Playwright on demo data | Real agents (does each accept images; which commands each advertises) |
| Component library (decision 90) | Primitives built; 15 `octo/no-native-controls` warnings left on 2026-11-22 (49 at the component audit of 2026-11-12); 198 ESLint warnings in `packages/ui` in all, 31 of them `no-deprecated` | `pnpm lint` (0 errors) | The remaining batches B3–B10 |
| Entry bundle | 160.39 kB gzip, budget 161.00 (2026-11-19; the budget has been raised by hand in `scripts/check-bundle-size.mjs` as features landed, the history is in that file's header) | `pnpm --filter @octo/desktop build && node scripts/check-bundle-size.mjs`; CI runs it | A cold start over a slow disk |
| Browser tab and Design Mode (`browserproxy` + `@octo/ui`, `apps/harness/docs/browser.md`) | Built | `go test -race ./internal/browserproxy/...`, `remoteaccess` rules test, `@octo/agent-client` and `@octo/ui` unit tests, `pnpm lint`, `check-bundle-size.mjs`, Chromium Playwright E2E + `spacing-audit` / `frame-colours` across dark/light + desktop/phone on demo data | Full `apps/harness` `go build` here (proxy 403 on `modernc.org/sqlite@v1.62.0`); live `harness serve` against real external sites / Vite HMR in Tauri/WebKit |
| Autopilot mode (#56): judge after each turn, judged `request_input` forms, step cap, `models.judge` | Built | Go tests with the mock model and the scripted ACP agent (`TestAutopilot*`, judge mode and deny paths) | A real model as judge; how often it continues, stops or escalates on real work |
| Parity backlog | B1–B7, B11–B13 built in batches 1 to 4 (slash commands, `/clear`, images, side question, always-allow, modes, plans, rewind, steer); B8–B10 not built | Go gates; Playwright on demo data | B8–B10; every item against a real agent |
| UI polish and performance pass, 2026-11-18/19 (decisions 98 and 99 and the "As built" sections of the UI spec from "work-surface polish" on): dock tool tabs share one anatomy (a 40 px bar with no title, one hairline), resizable sidebar (200-480) and file-tree column, compact folders (decision 98: `chain` on `GET /files`, Settings → Editor), "Add to chat" in the editor and tree menus, "Ask first" as the one name of the permission level, Processes say who started a process, instant first opens (`readyLazy`, warm-up), motion tokens, long conversations (send lands at the end, background tabs keep their place, cheaper scroll and drag), changing project without a blink (decision 99, `project-switch.mjs`) | Built | Playwright Chromium on demo data and, for the file tree, the branch chip and the Markdown images, against a real `harness serve` on the mock model; `spacing-audit`, `frame-colours`, `flicker`, `layout-shift`, `project-switch`, `scroll-*`, `file-open-stability`; UI unit tests | WebKit, macOS, the Tauri window, a real agent, a phone by eye; 4x CPU scroll is **not shown to meet its target** (43-45 frames over 50 ms of 60, before 49-51) |
| Branch chip and picker (decision 100, was a second "98"): `GET /v1/projects/{pid}/branches`, `POST .../branches/switch`, switch only when tracked files are clean and no session works in the checkout, else "Start in a worktree from <branch>"; `POST .../sessions/{sid}/worktree` | Built | Go tests with real temporary repositories; real `harness serve` + Chromium (switch, create, both refusals, move to a worktree) | Windows paths, submodules, a repository with thousands of branches, a real agent working in a worktree; no route applies a worktree's work back to the main checkout |
| Approval scopes (`allow`, `allow_for_turn`, `allow_all_for_turn`, `allow_always`, `deny`), the simple-command rule (a compound command is never remembered), a group of waiting requests answered at once | Built | Go tests; `e2e-v7.sh`; UI tests | An ACP agent asking for permission in a supervised project (checklist 2.9) |
| Provider reachability (`not_running` for Ollama and for a loopback base URL; `POST /v1/providers/{id}/recheck`) | Built | Go tests (fake probe, real HTTP probe against a closed port) | A real Ollama |
| Robustness: unavailable projects (`status: "unavailable"`, `project_unavailable`, `folder_missing`), a lock on the data directory (`data_dir_in_use`), `children.json` clean-up of terminals and runs left by a killed harness, `harness --version`, versions of the harness, router, desktop, UI and shell aligned to 0.2.0 (on 2026-11-22 every `package.json` says 0.2.0, `@octo/web` and `@octo/agent-client` included) | Built | Go and Rust tests; the clean-up on Linux | The macOS process clean-up (compiled for macOS, never run there) |
| Security pass, 2026-11-19: a CSP for the Tauri webview (`tauri.conf.json`), remote Markdown images load only after "Load image", writes into `.git` refused by the file API, hardened `git` (no hooks, no fsmonitor), a remote device may only allow or deny one request at a time (`remote_decision_forbidden`), private file modes (`0700` / `0600`), Cloudflare's signed apt repository in the Linux install line | Built | Go tests (`TestWebBuildCSPIsTheHeader`, the allow-list test), UI and desktop tests (`tauriCsp.test.ts`), the production build in Chromium with the policy as a header: 0 violations, 0 off-machine requests | The CSP in the Tauri runtime and in WebKit; "Load image" against a real remote host; a real tunnel and phone |
| CI additions (2026-11-18/19): `go test -race -timeout 30m ./...` and the `e2e` job of `harness.yml` (five e2e scripts and `pnpm test:dev-sh`, with and without `--router --mock`), the web client's test and build in `desktop.yml`, `pnpm test:scripts` (actions pinned to commit SHAs), `check-cycles`, clippy of the shell | Built | The same commands run here; `.github/workflows/harness.yml` runs `go test -race -timeout 30m ./...` in CI on Linux | `desktop.yml`'s `macos` job runs `go test -timeout 30m ./...` without `-race` (`continue-on-error: true`); run `go test -race -timeout 30m ./...` locally before touching concurrency code |
| Bots (Hub-and-Spoke teammates, cron/webhook/event routines, Library, Shared Computer `LocalWorkspaceBackend`, Settings → Bots, remote-access allow-list) | Built | Go tests (`internal/bots/...`, `internal/bridge`, `internal/remoteaccess`), `@octo/agent-client` & `@octo/ui` unit tests, Playwright Chromium UI tour (`--only bots`, dark/light, desktop/phone) & `spacing-audit` on demo data | Real vendor agent CLIs, live external webhooks, Docker/VM `ComputerBackend` (Phase 2), macOS Tauri runtime & WebKit |
| Subscription routing through the router (S3b) | Not built | | — |
| I3 savings view | Not built | | |
| Packaging for release: Developer ID / code-signed & notarized builds, auto-update, Windows | Out of scope for R1 | | |


## Gates and scripts

| Area | Gate (from the repo root unless stated) |
| --- | --- |
| Router | `cargo fmt --check`, `cargo clippy -p octo --all-targets -- -D warnings`, `cargo test -p octo` |
| Harness | `cd apps/harness && gofmt -l . && go vet ./... && go test -race ./...` (CI runs `gofmt`, `go vet`, `go test -race`, `go build`) |
| Dependency audit (`audit` job of `audit.yml`) | `cd apps/harness && go run golang.org/x/vuln/cmd/govulncheck@v1.10.0 ./...`; `cargo audit` and `cargo audit --file apps/desktop/src-tauri/Cargo.lock` (ignores with reasons in `.cargo/audit.toml`); `pnpm audit --prod`. Dependabot (`.github/dependabot.yml`) opens weekly grouped updates |
| agent-client | `pnpm --filter @octo/agent-client lint`, `... test`, `... format:check` |
| ui | `pnpm --filter @octo/ui lint`, `... test`, `... format:check`; `node packages/ui/scripts/spacing-audit.mjs --url http://localhost:1420` against a dev server must print `total=0` |
| desktop | `pnpm --filter @octo/desktop lint`, `... test`, `... build`; `node scripts/check-bundle-size.mjs` after the build |
| web | `pnpm --filter @octo/web test`, `... build` (CI runs both) |
| whole frontend | `pnpm lint` (tsc, eslint, `scripts/check-cycles.mjs`), `pnpm format:check`, `pnpm test:scripts` (also `scripts/workflows-pinned.test.mjs`: every action in `.github/workflows` is pinned to a commit SHA with its tag in a comment; `dtolnay/rust-toolchain` then names its `toolchain` explicitly) |
| Browser scripts (not in CI; need a dev server and Playwright) | `node packages/ui/scripts/<name>.mjs --url http://localhost:1420` for `spacing-audit`, `flicker`, `layout-shift`, `project-switch` (changing project), `scroll-on-send`, `file-open-stability`, `frame-colours`, ...; `node apps/desktop/scripts/traffic-lights.mjs` (the macOS title bar geometry, on `?demo=1&titlebar=mac`) |
| Shell | `cd apps/desktop/src-tauri && cargo test -p octo-sidecar`; `cargo check` needs the sidecar binaries and WebKitGTK |
| macOS (`macos` job of desktop.yml) | `pnpm --filter @octo/desktop build` and `test`, `cd apps/harness && go vet ./... && go test ./...`, `cargo check` and `cargo test -p octo-sidecar` in `apps/desktop/src-tauri` on `macos-latest` |
| End to end (`e2e` job of harness.yml) | `bash apps/harness/scripts/e2e-acp-orchestrator.sh`, `e2e-router.sh` (needs `cargo build -p octo` first), `e2e-v7.sh`, `e2e-accounts.sh` (accounts of the scripted agent; ports 8840 and 8841 move on when busy), `e2e-bots.sh` (Hub bot, spokes, skills, threads, cron and webhook routines, library, persistence across a restart; mock model); `pnpm test:dev-sh` |
| Not in CI (manual, scripted) | `bash apps/harness/scripts/e2e-parity.sh`, `e2e-remote.sh`, `e2e-sessions.sh` (fixed ports); `apps/web/scripts/phone-flow.sh` |
| Live (needs accounts) | `bash apps/harness/scripts/test-subscriptions.sh [agent ...]` (or `all`) |

Every harness started by a test or script sets `HARNESS_NO_BUILTIN_PLUGINS=1` so it never probes or starts a real
agent CLI.

