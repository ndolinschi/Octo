# `@octo/mcp`

Production TypeScript MCP server exposing Octo's **3-layer ML routing**, **2D escalation ladder**, **hybrid context management**, and **session economics** over MCP (stdio and Streamable HTTP / SSE).

## Install

From the monorepo root:

```bash
pnpm install
pnpm --filter @octo/mcp run build
```

## CLI

From the monorepo root, after `pnpm install` and `pnpm --filter @octo/mcp build`:

```bash
node packages/mcp/dist/cli.js --transport stdio
node packages/mcp/dist/cli.js --transport sse --host 127.0.0.1 --port 8792
```

Equivalent via package script: `pnpm --filter @octo/mcp start -- --transport stdio`

| Flag | Default | Description |
| --- | --- | --- |
| `--transport` | `stdio` | `stdio` or `sse` (Streamable HTTP on `/mcp`) |
| `--host` | `127.0.0.1` | Bind host for SSE/HTTP |
| `--port` | `8792` | Bind port for SSE/HTTP |
| `--router-url` | (none) | Octo router base URL (see below) |

### Run with real router v7 ONNX (Layer 1)

Download verified assets into a directory (see [scripts/download-router-assets.mjs](./scripts/download-router-assets.mjs)), then start the server:

**stdio (Cursor / Claude Desktop):**

```bash
OCTO_ML_MODELS_DIR=/path/to/v7 OCTO_ML_TOKENIZER_PATH=/path/to/v7/tokenizer.json node packages/mcp/dist/cli.js --transport stdio
```

**HTTP / SSE:**

```bash
OCTO_ML_MODELS_DIR=/path/to/v7 OCTO_ML_TOKENIZER_PATH=/path/to/v7/tokenizer.json node packages/mcp/dist/cli.js --transport sse --host 127.0.0.1 --port 8792
```

`octo_route_request` responses include `model_used`: `onnx:v7` when int8 ONNX inference ran, or `fallback` for the explicit heuristic path (never labeled as ONNX). Fallback responses also include `fallback_reason` (`tokenizer_missing`, `sha_mismatch`, `non_english_no_v8`, etc.). **v8 multilingual ONNX is not wired in MCP** — non-English prompts use fallback unless you add a separate integration; with `OCTO_ML_REQUIRE_ONNX=1` they return an error instead of fallback.

ONNX Runtime uses **single-threaded sequential** execution by default (`intraOpNumThreads` / `interOpNumThreads` = 1) so logits match the Python parity harness. Override only with `OCTO_ML_ORT_THREADS` (parity is not guaranteed when set).

## Environment

| Variable | Purpose |
| --- | --- |
| `OCTO_ROUTER_URL` | When set, proxy compose/route calls to the Octo router HTTP API (`/autoroute/v1/compose/*`, `/autoroute/v1/route`), with in-process fallback on 404/5xx |
| `OCTO_ML_MODELS_DIR` | Handoff directory: int8 ONNX + `config_patch.json` (merged over bundled v7 defaults) or `production_config.json`; flat or `v7/` layout |
| `OCTO_ML_TOKENIZER_PATH` | Path to Hugging Face `tokenizer.json` (optional if `<models-dir>/tokenizer/tokenizer.json` exists) |
| `OCTO_ML_REQUIRE_ONNX` | When `1`, English routes fail if v7 ONNX cannot load; **non-English prompts error** (v8 not in MCP) |
| `OCTO_ML_ORT_THREADS` | Optional ORT thread override (default single-threaded for deterministic parity) |
| `OCTO_ML_PARITY_JSONL` | Path to `val_parity_200.jsonl` for the gated parity integration test |
| `OCTO_ML_PARITY_EXPECTED_ROWS` | Parity row count (default `200`) |
| `OCTO_ML_PARITY_REPEATS` | Per-row sequential + concurrent inference repeats in parity test (default `3`) |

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

## Model assets

- **Download:** `node packages/mcp/scripts/download-router-assets.mjs --out ./models/v7` with `OCTO_ML_ONNX_URL` / `OCTO_ML_TOKENIZER_URL` or local `OCTO_ML_ONNX_SRC` / `OCTO_ML_TOKENIZER_SRC`. SHA-256 checks use `production_config_v7.json` merged with optional `config_patch.json` from Octo ML Bot.
- **Parity reference dump (Python):** `pip install -r packages/mcp/scripts/requirements-parity.txt` then `packages/mcp/scripts/dump-val-parity-reference.py` (supports `tokenizers` 0.23.x and 1.x) writes `val_parity_200.jsonl` for the TypeScript parity test.

Bundled `production_config_v7.json` lists expected `onnx_sha256`, `tokenizer_sha256`, and `temperatures` for v7. Parity max-abs-diff numbers are recorded when ML Bot publishes `val_parity_200.jsonl`.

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
        "OCTO_ROUTER_URL": "http://127.0.0.1:8790",
        "OCTO_ML_MODELS_DIR": "/path/to/v7",
        "OCTO_ML_TOKENIZER_PATH": "/path/to/v7/tokenizer.json"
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

Tests cover config normalization, language detection, escalation ladder, context cliff guard, KV economics, synthetic ONNX inference, env-gated val parity, and full MCP `tools/list`, `tools/call`, and `resources/read` over `InMemoryTransport`.