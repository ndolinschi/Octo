# `@octo/mcp`

Production TypeScript MCP server exposing Octo's **3-layer ML routing**, **2D escalation ladder**, **hybrid context management**, and **session economics** over MCP (stdio and Streamable HTTP / SSE).

## Install

From the monorepo root:

```bash
pnpm install
pnpm --filter @octo/mcp run build
```

## CLI

```bash
pnpm --filter @octo/mcp exec octo-mcp -- --transport stdio
pnpm --filter @octo/mcp exec octo-mcp -- --transport sse --host 127.0.0.1 --port 8792
```

| Flag | Default | Description |
| --- | --- | --- |
| `--transport` | `stdio` | `stdio` or `sse` (Streamable HTTP on `/mcp`) |
| `--host` | `127.0.0.1` | Bind host for SSE/HTTP |
| `--port` | `8792` | Bind port for SSE/HTTP |
| `--router-url` | (none) | Octo router base URL (see below) |

## Environment

| Variable | Purpose |
| --- | --- |
| `OCTO_ROUTER_URL` | When set, proxy compose/route calls to the Octo router HTTP API (`/autoroute/v1/compose/*`, `/autoroute/v1/route`), with in-process fallback on 404/5xx |
| `OCTO_ML_MODELS_DIR` | Optional directory with `v7/`, `v8/`, `v9a/` model folders for `onnxruntime-node` inference (optional; deterministic fallback runs without models) |

## MCP tools

| Tool | Layer | Description |
| --- | --- | --- |
| `octo_route_request` | L1 | Tier, reasoning effort, execution mode, probabilities, provider strategy |
| `octo_escalate_step` | L2 | 2D escalation / subagent / swarm recommendation for a step |
| `octo_manage_context` | L3 | Context action, cliff guard, KV-cache cost delta, compaction plan |
| `octo_compose_step` | L1→L3→L2 | End-to-end step decision + session economics update |
| `octo_session_telemetry` | (telemetry) | Cumulative cost, baseline, net savings %, cache stats, rung distribution |

## MCP resources

| URI | Content |
| --- | --- |
| `octo://config/presets` | v7/v8/v9a preset thresholds and pricing profile names |
| `octo://sessions/{sessionId}` | Live JSON telemetry snapshot for a session |

## Cursor / Claude Desktop config (stdio)

```json
{
  "mcpServers": {
    "octo": {
      "command": "node",
      "args": [
        "--import",
        "tsx",
        "/path/to/Octo/packages/mcp/src/cli.ts",
        "--transport",
        "stdio"
      ],
      "env": {
        "OCTO_ROUTER_URL": "http://127.0.0.1:8790"
      }
    }
  }
}
```

After `pnpm --filter @octo/mcp run build`, point `args` at `packages/mcp/dist/cli.js` instead of `tsx`.

## Development

```bash
pnpm --filter @octo/mcp run build
pnpm --filter @octo/mcp test
pnpm --filter @octo/mcp lint
```

Tests cover config normalization, language detection, escalation ladder, context cliff guard, KV economics, and full MCP `tools/list`, `tools/call`, and `resources/read` over `InMemoryTransport`.