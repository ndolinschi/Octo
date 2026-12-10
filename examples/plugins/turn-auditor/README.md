# Turn Auditor (`octo.turn-auditor`)

Reference `.zip`-installable full-stack plugin (`apiVersion: "octo.plugin/v1"`) demonstrating Octo's backend JSON-RPC middleware pipeline, event bus subscriptions/emissions, and zero-bundle single-file ESM frontend UI slots.

## Contents

- `plugin.json` — Plugin manifest (`octo.plugin/v1`), permissions, process backend definition, frontend slots/panel, subscribed events, and middleware hook priorities.
- `backend/config.schema.json` — JSON Schema for plugin settings (`tagPrompt`, `promptPrefix`, `blockedToolPatterns`, `redactPatterns`).
- `backend/index.mjs` — Zero-dependency Node.js ESM JSON-RPC 2.0 backend over stdin/stdout NDJSON.
- `frontend/index.js` — Single-file ESM frontend exporting `activate(sdk)` using host-supplied `sdk.react` (no bundled React).
- `frontend/style.css` — Scoped `.ta-*` styles inheriting `--octo-*` theme variables across dark and light Octo themes.

## Packaging into `.zip`

Run from the repository root:

```bash
node scripts/pack-sample-plugin.mjs
```

This creates a reproducible `.zip` archive at:

```text
examples/plugins/turn-auditor/dist/turn-auditor-1.0.0.zip
```

You can also pass a custom destination path:

```bash
node scripts/pack-sample-plugin.mjs --out /tmp/turn-auditor.zip
```

## Capabilities

### Middleware Hooks

- `http.request` (`priority: 100`, `failMode: "open"`): Counts HTTP requests and returns `short_circuit` (`200 OK`, `{"plugin":"octo.turn-auditor","probe":"ok"}`) when header `x-turn-auditor-probe` equals `short-circuit`.
- `harness.beforeTurn` (`priority: 100`, `failMode: "open"`): Increments `turnsStarted`; when `tagPrompt` is enabled, appends `[TurnAuditor] TurnAuditor active (turn=<turnId>)` to `extraSystemPrompt` and sets `metadata.audited = true`.
- `harness.beforeToolCall` (`priority: 50`, `failMode: "open"`): Checks tool name + serialized input against `blockedToolPatterns` (default `["rm -rf /"]`) and returns `action: "abort"` on match.
- `harness.afterToolCall` (`priority: 100`, `failMode: "open"`): Increments `toolCalls` and replaces any `redactPatterns` match (default `["SECRET_CANARY_TOKEN"]`) in tool output with `[REDACTED_BY_TURN_AUDITOR]`.
- `harness.afterTurn` (`priority: 100`, `failMode: "open"`): Increments `turnsCompleted` and emits `ext.octo.turn-auditor.metrics` over `event/emit`.

### JSON-RPC Methods (`rpc/handle`)

- `getStats`: Returns `{ stats, eventCounts, recentEvents, config }`.
- `resetStats`: Resets all counters and the 25-entry event ring buffer, emits updated `ext.octo.turn-auditor.metrics`, and returns `{ stats }`.

### Frontend Slots & SDK Contract

- `header.actions`: Compact pill displaying live `turnsCompleted/toolCalls/blockedTools` counts; opens the `inspector` panel via `sdk.ui.openPanel("inspector")`.
- `dock.panel` (`id: "inspector"`, `title: "Turn Auditor"`): Live stats grid, active policy summary, 25-entry recent events timeline, `Refresh`, `Reset Stats`, and `Test Toast` controls.
- `chat.turn.footer`: Subtle audited turn summary badge.
- `chat.tool.result`: Subtle warning/error badge when a tool result was redacted or blocked by Turn Auditor.
