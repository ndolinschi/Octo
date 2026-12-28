# Code Mode

Code Mode is an opt-in per-project setting (`code_mode: true`, **off by default**) that replaces individual tool schemas with a single `run_code` tool in both the built-in agent loop and the MCP server exposed to ACP orchestrators.

Instead of spending one LLM turn per tool call, the agent writes a short TypeScript or JavaScript snippet that calls enabled Octo tools (`octo.*`) and enabled plugin tools (`plugins.<camelId>.*`) programmatically inside a loop, filters/aggregates intermediate results in memory, and returns only the distilled answer.

## Enabling Code Mode

Toggle **Code Mode** in Settings → Models with the project chosen (or in the New project dialog; `PATCH /v1/projects/{id}` with `{ "code_mode": true }`). The setting is stored per project in `project_settings` (`code_mode`) and defaults to `false`.

## Generated TypeScript API (`.d.ts`)

At turn start, Octo dynamically generates TypeScript declarations from only the tools enabled for that agent plus all active runtime plugins that declare `tools[]`:

- **Built-in namespaces (`octo.*`)**
  - `octo.fs`: `read(path, opts?)`, `write(path, content, opts?)`, `edit(input)`, `list(path?, opts?)`, `glob(pattern, opts?)`, `search(pattern, opts?)`
  - `octo.shell`: `run(command, opts?)`
  - `octo.web`: `fetch(url)` *(only when project `network == "on"`)*
  - `octo.notes`: `read(id)`, `search(query, opts?)`, `write(input)`, `save(title, content)`, `delete(title)`
  - `octo.memory`: `command(input)`, `search(input)`, `recall(input)`, `updateTask(input)`, `remember(input)`
  - `octo.agents`: `spawn(input)`
  - `octo.input`: `request(input)`
  - `octo.tools.<camelName>(input?)`: fallback namespace for session-extension or remote tools
- **Plugin namespaces (`plugins.<camelId>.*`)**
  - Each active plugin declaring `tools[]` in `plugin.json` is exposed under `plugins.<camelId>.<toolName>` where `<camelId>` is the lowerCamelCase form of the plugin `id` (for example `turn-meter` -> `plugins.turnMeter.stats()`). Collisions are disambiguated deterministically (`_2`, `_3`, ...).
  - Input and output TypeScript types are synthesized from each tool's JSON Schema `inputSchema` and `outputSchema`.

## Sandbox & Security Model

Snippets run in an isolated pure-Go QuickJS VM (`modernc.org/quickjs`, zero CGO, single-binary Tauri sidecar compatible) after in-process TypeScript transpilation (`github.com/evanw/esbuild/pkg/api`):

- **Capability isolation**: No `fs`, `os`, `std`, `net`, `fetch`, `require`, `import`, `process`, `XMLHttpRequest`, `WebSocket`, `setTimeout`, or module loader is registered. Static `import`/`export` statements fail compilation, dynamic `import()` fails at runtime, `Atomics.wait` is disabled, and `octo`, `plugins`, and `console` are deeply frozen non-configurable globals.
- **Resource limits**:
  - Memory cap: **32 MiB** hard VM allocator limit (`SetMemoryLimit`).
  - Stack cap: **1024** call frames (`SetMaxStackSize`).
  - Execution timeout: **30 s** default (optional `timeout_ms`, capped at **2 min**), enforced via QuickJS eval timeout + context-driven `vm.Interrupt()`.
  - Source cap: **64 KiB** max snippet size.
  - Tool-call cap: **50** binding calls per snippet.
  - Output cap: captured `console.*` logs and return value are capped to the harness tool-result limit (default **48 KiB**).
- **Normalized tool-call pipeline**: Every `octo.*` and `plugins.*` call inside `run_code` passes through the harness normalized tool-call pipeline (`source: "codemode"`, `enforcement: "full"`). Mode/mod `toolPolicy` rules, user approvals, file change tracking, `harness.beforeToolCall` guards (abort/mutate/short-circuit), secret redaction, `harness.afterToolCall` transforms, and `harness.tool.executed` events all apply identically inside snippets.

## Exposing Code Mode Tools from a Plugin (`octo.plugin/v1`)

A runtime plugin with a `backend` and the `"tools:provide"` permission can declare optional `tools[]` in `plugin.json`:

```json
{
  "apiVersion": "octo.plugin/v1",
  "id": "turn-meter",
  "name": "Turn Meter",
  "version": "1.0.0",
  "permissions": ["events:subscribe", "tools:provide"],
  "backend": {
    "runtime": "process",
    "command": "node",
    "args": ["backend/index.mjs"]
  },
  "tools": [
    {
      "name": "stats",
      "description": "Return turn and tool execution counters.",
      "inputSchema": {
        "type": "object",
        "properties": { "includeRecent": { "type": "boolean" } }
      },
      "outputSchema": {
        "type": "object",
        "properties": { "toolCalls": { "type": "integer" } },
        "required": ["toolCalls"]
      },
      "readOnly": true,
      "timeoutMs": 3000
    }
  ]
}
```

When a snippet calls `await plugins.turnMeter.stats({ includeRecent: true })`, the harness sends a `tool/call` JSON-RPC 2.0 request to the plugin backend:

```json
{
  "jsonrpc": "2.0",
  "id": 7,
  "method": "tool/call",
  "params": {
    "name": "stats",
    "input": { "includeRecent": true },
    "context": { "projectId": "...", "sessionId": "...", "agentId": "...", "turnId": "...", "toolUseId": "..." }
  }
}
```

The backend responds with `{ "output": <any JSON value>, "isError": false }` (or a JSON-RPC error object on failure).

See [`examples/plugins/turn-meter/`](../../../examples/plugins/turn-meter/) for a complete runnable Code Mode plugin and [`examples/plugins/mods-pack/`](../../../examples/plugins/mods-pack/) for a declarative Mods plugin.
