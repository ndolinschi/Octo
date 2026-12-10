# Runtime extensions (`octo.plugin/v1`)

Octo supports `.zip`-installable runtime plugins that extend the harness backend (middleware hooks, event-bus subscriptions/emissions, JSON-RPC handlers) and the `@octo/ui` frontend (header actions, turn/tool badges, dock panels, sidebar sections, plugin settings).

Legacy static plugin manifests (`{data-dir}/plugins/<name>/plugin.json` without an `apiVersion`) remain read-only on `GET /v1/plugins` for ACP agents, language servers, and remote tool servers. Runtime extensions live separately under `internal/extensions`, `internal/middleware`, and `internal/eventbus`, and are served under `/v1/extensions/*`.

## Archive & storage layout

A runtime extension `.zip` contains `plugin.json` (`"apiVersion": "octo.plugin/v1"`) at the archive root alongside optional `backend/` and `frontend/` assets:

- **Maximum limits** (`internal/extensions/zip.go`): 25 MiB archive size, 100 MiB total uncompressed size, 25 MiB per file, 500 entries, path depth 16, 100:1 decompression ratio cap past 1 MiB. Symlinks, special files, absolute paths, drive prefixes, and `..` segments are rejected.
- **Install layout** (under `{data-dir}`):
  - Extracted plugin tree: `{data-dir}/plugins/<id>/<version>/` (files `0600` / executable `0700` under `backend/`, dirs `0700`)
  - Lifecycle & config state: `{data-dir}/plugins/.extensions-state.json` (`0600`, atomic replace)
  - Per-plugin private data directory: `{data-dir}/plugins-data/<id>/` (`0700`, passed as `OCTO_PLUGIN_DATA_DIR`)
- **Legacy coexistence**:
  - `internal/plugins` (`GET /v1/plugins`) ignores `.extensions-state.json` and versioned `<id>/<version>/` subdirectories.
  - Installing an extension whose `id` already exists as `{data-dir}/plugins/<id>/plugin.json` fails with `409 extension_legacy_conflict`.

## Manifest (`plugin.json`)

```json
{
  "apiVersion": "octo.plugin/v1",
  "id": "octo.turn-auditor",
  "name": "Turn Auditor",
  "version": "1.0.0",
  "permissions": [
    "middleware:http.request",
    "middleware:harness.beforeTurn",
    "middleware:harness.afterTurn",
    "middleware:harness.beforeToolCall",
    "middleware:harness.afterToolCall",
    "events:subscribe",
    "events:emit",
    "ui:slots",
    "ui:toast",
    "ui:panel",
    "config:read",
    "rpc:handle"
  ],
  "backend": {
    "runtime": "process",
    "command": "node",
    "args": ["backend/index.mjs"],
    "timeoutMs": 3000,
    "configSchema": "backend/config.schema.json",
    "defaults": {}
  },
  "frontend": {
    "entry": "frontend/index.js",
    "styles": ["frontend/style.css"],
    "slots": ["header.actions", "chat.turn.footer", "chat.tool.result", "dock.panel"],
    "panels": [{ "id": "inspector", "title": "Turn Auditor" }]
  },
  "subscribedEvents": ["session.created", "harness.turn.started", "harness.tool.executed", "harness.turn.completed"],
  "middlewareHooks": [
    { "hook": "harness.beforeTurn", "priority": 100, "timeoutMs": 1500, "failMode": "open" }
  ]
}
```

- **IDs**: lowercase `^[a-z0-9][a-z0-9._-]{1,62}[a-z0-9]$`, no `..`, `._`, trailing `.`, or reserved IDs (`subscription-agents`, `system`, `core`).
- **Permissions**: every declared hook (`middleware:<hook>`), `failMode: "closed"` (`middleware:hardGate`), `subscribedEvents` (`events:subscribe`), event emission (`events:emit`), RPC (`rpc:handle`), config, and UI capabilities must be explicitly declared.

## Backend subprocess protocol (NDJSON JSON-RPC 2.0)

Each enabled extension with a `backend` runs as an isolated subprocess (`proctree` session group, `childenv` scrubbed environment plus `OCTO_PLUGIN_ID`, `OCTO_PLUGIN_VERSION`, `OCTO_PLUGIN_DATA_DIR`, `OCTO_PLUGIN_CONFIG`), speaking line-delimited JSON-RPC 2.0 on stdin/stdout (16 MiB line limit; logs go to stderr or `log` notifications):

- **Host -> Worker requests**:
  - `plugin/initialize` `{ pluginId, version, dataDir, config, permissions }`
  - `middleware/invoke` `{ hook, payload }` -> `{ action: "continue" | "short_circuit" | "abort", payload?, response?, reason? }`
  - `rpc/handle` `{ method, params }` -> arbitrary JSON result
  - `config/update` `{ config }`
  - `plugin/shutdown` `{}`
- **Host -> Worker notifications**: `event/deliver` `{ event }`
- **Worker -> Host notifications**: `event/emit` `{ type, projectId?, sessionId?, correlationId?, payload? }` (requires `events:emit` and topic `ext.<pluginId>.<suffix>`), `log` `{ level, message, fields? }`
- **Circuit breaker**: 3 crashes within 60 s transition the plugin to `status: "error"`, `enabled: false`, unregistering all hooks/subscriptions and emitting `plugin.error`.

## Middleware hooks (`internal/middleware`)

| Hook | Placement | Capabilities |
| --- | --- | --- |
| `http.request` | Inside `gzip`, wrapping `/v1` routes (bypasses `/health`, `/v1/extensions/**`, `/mcp/**`, `/v1/settings*`, `/v1/remote*`, `/v1/webhooks/*`, project `/secrets*` & `/inputs*`, upgrades, SSE) | Inspect method/path/query, mutate safe headers and text body (`<= 1 MiB`); `short_circuit` response or `abort` (`403`). Method, path, query, `remoteAddr`, and `isRemote` are immutable; sensitive headers (`Authorization`, `Cookie`, `Set-Cookie`, `X-Octo-Key`) and `?token=` are scrubbed |
| `http.response` | Captures non-streamed, non-binary responses up to `1 MiB` (same route bypasses as `http.request`) | Inspect/mutate status, safe headers, body, or `abort` (`502`); sensitive headers (`Authorization`, `Cookie`, `Set-Cookie`, `X-Octo-Key`) are scrubbed |
| `rpc.request` | Around `mcp.Server.dispatch` | Inspect/mutate MCP method/params; `short_circuit` or `abort` (`-32001`) (never sees MCP bearer token) |
| `rpc.response` | After `mcp.Server.dispatch` | Inspect/rewrite MCP result or error, or `abort` (JSON-RPC `-32001`) |
| `harness.beforeTurn` | Top of `Orchestrator.runTurn` (outside `o.qmu`/`o.mu`) | Observe redacted `Prompt`; mutate `Prompt`, `Mode`, `Model`, append `ExtraSystemPrompt` & `ExtraContextBlocks` (built-in and ACP), set `Metadata`, `short_circuit` (`SyntheticReply`), or `abort` |
| `harness.afterTurn` | Before `finishTurn` / `recordExchange` (with `context.WithoutCancel` so cancelled turns notify) | Observe redacted `ReplyText`, `Status`, `Usage` (`*TurnUsage`, explicitly `null` when an ACP agent reports no token/cost usage), `DurationMs`, `Metadata`; rewrite `ReplyText` (preserving non-text blocks and emitting `message.updated`) |
| `harness.beforeToolCall` | Normalized `middleware.ToolInvoker` pipeline wrapping built-in tools, MCP tools, Code Mode bindings, ACP `fs/read_text_file`, ACP `fs/write_text_file`, ACP `terminal/create`, and ACP `session/request_permission` (`policyOnly: true`) | Carries normalized `identity: {agentId, toolKind, path?, command?, rawName}`, `enforcement: "full" \| "display-only"`, and `mode`. Supports `continue` (optionally mutating `input` when `!policyOnly`), `abort` with `reason`, or `short_circuit` with synthetic `result: {output, isError}` |
| `harness.afterToolCall` | After tool execution + secret redaction on built-in, MCP, Code Mode, ACP `fs/*`, ACP `terminal/output`/`terminal/wait_for_exit` (`enforcement: "full"`), and BEFORE persisting/streaming native ACP `tool_call_update` results (`enforcement: "display-only"`) | Observe redacted `Input`/`Output`, `identity`, `enforcement`, `mode`; redact/replace `output` and `isError` (re-redacted against project secrets) |

Canonical `ToolKind` values (7): `read`, `write`, `edit`, `exec`, `fetch`, `search`, `other`.

Fail-open (`failMode: "open"`, default) logs and emits `plugin.error` on timeout/error while continuing; fail-closed (`failMode: "closed"`, requires `middleware:hardGate`) aborts the pipeline. Partial middleware hook payloads overlay onto the current payload while immutable identity fields (`projectId`, `sessionId`, `agentId`, `turnId`, `toolUseId`, `toolName`, `source`, `policyOnly`, `enforcement`, `identity`, `mode`) are pinned across chained plugins.

## Per-agent capability matrix (hooks & modes)

A single plugin written against `identity.toolKind`, `identity.path`, `identity.command`, and `enforcement` works across both the built-in agent loop and ACP agents. Where an external ACP CLI runs a tool internally without calling Octo's `fs/*` or `terminal/*` client RPCs, `beforeToolCall` fires on `session/request_permission` (`full`, `policyOnly: true`) and `afterToolCall` fires on `tool_call_update` (`display-only`) before transcript persistence.

| Agent | `beforeTurn` / `afterTurn` | Tool hooks (`fs/*`, `terminal/*`, MCP, built-in) | Tool hooks (CLI-internal tools) | Modes (native ACP vs Octo-enforced) |
| --- | --- | --- | --- | --- |
| **Built-in loop** | Full (`usage` populated) | **Full** (`abort`, `mutate`, `short_circuit`, `afterToolCall` redact/replace) | N/A (all tools mediated by Octo) | **Enforced by Octo** (`default`, `accept_edits`, `plan`, `bypass`, Mods) |
| **Claude Code** (ACP) | Full (`usage` populated when reported, else `null`) | **Full** on `fs/read_text_file`, `fs/write_text_file`, `terminal/*`, `octo-harness` MCP (`spawn_agent`, `run_code`, notes, memory) | `session/request_permission` (**full**, `policyOnly: true`); `tool_call_update` (**display-only** transcript/UI redaction) | **Native** (`default`, `acceptEdits`, `plan`, `bypassPermissions`) synced via `session/set_mode` & `current_mode_update`; **Octo-enforced** for Mods & defense-in-depth |
| **GitHub Copilot** (ACP) | Full (`usage` populated when reported, else `null`) | **Full** on `fs/*`, `terminal/*`, `octo-harness` MCP | `session/request_permission` (**full**, `policyOnly: true`); `tool_call_update` (**display-only**) | **Native** for any advertised `availableModes`; **Octo-enforced** fallback for unmapped built-ins & Mods |
| **Grok** (ACP) | Full (`usage` populated when reported, else `null`) | **Full** on `fs/*`, `terminal/*`, `octo-harness` MCP | `session/request_permission` (**full**, `policyOnly: true`); `tool_call_update` (**display-only**) | **Native** when advertised; **Octo-enforced** fallback for unmapped built-ins & Mods |
| **Codex** (ACP) | Full (`usage` populated when reported, else `null`) | **Full** on `fs/*`, `terminal/*`, `octo-harness` MCP | `session/request_permission` (**full**, `policyOnly: true`); `tool_call_update` (**display-only**) | **Native** when advertised; **Octo-enforced** fallback for unmapped built-ins & Mods |
| **OpenCode** (ACP) | Full (`usage` populated when reported, else `null`) | **Full** on `fs/*`, `terminal/*`, `octo-harness` MCP | `session/request_permission` (**full**, `policyOnly: true`); `tool_call_update` (**display-only**) | **Native** when advertised; **Octo-enforced** fallback for unmapped built-ins & Mods |

*Note: ACP CLI internal-vs-RPC tool routing depends on each external CLI version. Octo advertises `clientCapabilities.fs.{readTextFile, writeTextFile}: true` and `clientCapabilities.terminal: true` on `initialize`.*

## Optional manifest extensions (`modes[]` and `tools[]`)

Both fields are optional and 100% backwards-compatible with `octo.plugin/v1`:

- **`modes[]`**: Declares custom Mods (`id`, `name`, `icon?`, `description?`, `baseMode?: "default"|"accept_edits"|"plan"|"bypass"`, `systemPrompt?`, `toolPolicy?: {allow?, deny?, ask?}`, `model?`, `hooks?`, `acpMode?`). Each `toolPolicy` entry accepts `{ toolKind?: ToolKind | "*", paths?: string[], reason?: string }`. Precedence is specificity-first (`paths`-scoped > unscoped; specific `toolKind` > `*`), tie-broken `deny > ask > allow`, with unmatched calls falling back to `baseMode` (`default`). Globs without `/` match both full relative path and basename (`*.md`, `*_test.*`). See [`examples/plugins/mods-pack/`](../../../examples/plugins/mods-pack/).
- **`tools[]`**: Declares custom backend tools (`name`, `description`, `inputSchema?`, `outputSchema?`, `readOnly?`, `timeoutMs?`) exposed inside Code Mode as `plugins.<camelId>.<toolName>(...)`. Requires `"tools:provide"` in `permissions` and a `backend` process implementing JSON-RPC method `tool/call` (`{name, input, context}` -> `{output, isError?}`). See [`examples/plugins/turn-meter/`](../../../examples/plugins/turn-meter/) and [`code-mode.md`](./code-mode.md).

## Permission validation & Trust model

- **Strict install & activation validation**: `ParseAndValidate` and `Manager.Enable` run `ValidatePermissions`, verifying manifest capabilities (`frontend.slots` -> `ui:slots`, `frontend.panels` -> `ui:panel`, `subscribedEvents` -> `events:subscribe`, `middlewareHooks` -> `middleware:<hook>` + `middleware:hardGate`, `tools` -> `tools:provide`) AND statically scanning `frontend.entry` for undeclared `sdk.*` capability calls (`sdk.events.subscribe`, `sdk.events.emit`, `sdk.slots.register`, `sdk.slots.registerPanel`, `sdk.ui.toast`, `sdk.ui.openPanel`/`closePanel`, `sdk.api.callRpc`, `sdk.api.getConfig`/`setConfig`).
- Plugins missing required permissions are **never** marked `status: "active"` with silently disabled slots: install rejects them, activation transitions them to `status: "error"` with `validationErrors: string[]` and `lastError`, and dynamic frontend `activate(sdk)` errors reported via `POST /v1/extensions/{id}/error` also record `status: "error"` and `validationErrors`.
- **Trust model**:
  - **Plugin frontends** load as ES modules directly in the Octo webview/page context with **no sandbox isolation** (they share the page DOM and origin).
  - **Plugin backends** run as local subprocesses with the **OS user's permissions** (environment variables are scrubbed via `childenv` and processes are tracked/reaped via `proctree`, not OS-containerized).
  - Only install plugins from authors you trust.

## Event bus (`internal/eventbus`)

Topics delivered to subscribed plugins and `GET /v1/extensions/events` SSE (`event: bus.event`):

- Lifecycle: `plugin.installed`, `plugin.activated`, `plugin.deactivated`, `plugin.uninstalled`, `plugin.error`, `plugin.config.updated`
- Domain: `session.created`, `session.mode.changed`, `modes.updated`, `harness.turn.started`, `harness.stream.chunk` (emitted only when subscribed), `harness.tool.executed` (with `identity`, `enforcement`, `mode`), `harness.turn.completed`
- Custom plugin topics: `ext.<pluginId>.<suffix>`

## Bridge HTTP + SSE API (`/v1/extensions` & `/v1/modes`)

All `/v1/extensions` routes and mutating `/v1/modes` routes are **local-only** (`ClassDeny` in `internal/remoteaccess/rules.go`) and require the bridge API token (`?token=` allowed on `GET /v1/extensions/events`). Mutating endpoints enforce `loopbackGuard` (loopback bind, loopback peer, loopback `Host`, allowed `Origin`).

| Method & Path | Purpose |
| --- | --- |
| `GET /v1/extensions` | List installed extensions (`{ "extensions": [...] }`, each record may include `validationErrors`) |
| `POST /v1/extensions/install?enable=true\|false` | Upload `.zip` (raw `application/zip` or multipart `"file"`) -> `201 { "extension": ... }` |
| `GET /v1/extensions/{id}` | Get one extension record (`{ "extension": ... }`) |
| `POST /v1/extensions/{id}/enable` | Validate permissions, start worker, register hooks/subs -> `200 { "extension": ... }` |
| `POST /v1/extensions/{id}/disable` | Stop worker, unregister hooks/subs -> `200 { "extension": ... }` |
| `POST /v1/extensions/{id}/error` | Report frontend activation/permission error (`{ "error", "validationErrors"? }`) -> sets `status: "error"` |
| `DELETE /v1/extensions/{id}` | Stop, unregister, remove files & state -> `200 { "deleted": true, "id": ... }` |
| `GET /v1/extensions/{id}/config` | Current config and optional JSON schema (`{ "config": ..., "schema"?: ... }`) |
| `PUT /v1/extensions/{id}/config` | Update config (`{ "config": {...} }` or flat JSON object fallback), push live to active worker -> `200 { "extension": ..., "config": ... }` |
| `GET /v1/extensions/{id}/assets/{path...}` | Serve `frontend/*` asset with `X-Content-Type-Options: nosniff` and `Cache-Control: no-store` |
| `POST /v1/extensions/{id}/rpc/{method}` | Invoke `rpc/handle` (`{ "params"?: ... }`) -> `200 { "result": ... }` |
| `POST /v1/extensions/{id}/events` | Emit custom `ext.<id>.*` event (`202 { "event": ... }`) |
| `GET /v1/extensions/events` | SSE stream of `bus.event` envelopes + `heartbeat` pings |
| `GET /v1/modes` | List local Mods (`{dataDir}/mods.json`) and active plugin Mods (`{ "modes": [...], "pluginModes": [...] }`) |
| `POST /v1/modes` | Create local Mod (`ModeSpec`) -> `201 { "mode": ... }` |
| `PUT /v1/modes/{id}` | Update local Mod -> `200 { "mode": ... }` |
| `DELETE /v1/modes/{id}` | Delete local Mod -> `200 { "deleted": true, "id": ... }` |
| `GET /v1/modes/{id}/export` | Export local Mod as an installable `octo.plugin/v1` `.zip` (`application/zip`) |

See [`examples/plugins/turn-auditor/`](../../../examples/plugins/turn-auditor/), [`examples/plugins/turn-meter/`](../../../examples/plugins/turn-meter/), and [`examples/plugins/mods-pack/`](../../../examples/plugins/mods-pack/) for reference plugins.
