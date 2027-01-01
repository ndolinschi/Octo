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

`octo_route_request` responses include `model_used`: `onnx:v7` when int8 ONNX inference ran, or `fallback` for the explicit heuristic path (never labeled as ONNX). Fallback responses also include `fallback_reason` (`tokenizer_missing`, `sha_mismatch`, `non_english_no_v8`, etc.). **Non-English prompts are not served by v7** — MCP does not load v8 multilingual ONNX today; they use heuristic fallback, or error when `OCTO_ML_REQUIRE_ONNX=1`.

### ONNX Runtime and logit parity

ONNX Runtime defaults to **single-threaded sequential** execution (`intraOpNumThreads` / `interOpNumThreads` = 1). The session also sets `session.x64quantprecision=1` (`extra.session` on Node) because on some x64 CPUs (including AVX-512 VNNI / AMX) the int8 matmul kernels can return logits that drift by >1e-3 across sequential runs without it; tier labels can still match. Per-session mutexes serialize `session.run` and tokenizer encode but **did not remove that drift** in root-cause experiments — `x64quantprecision` did.

| Setting | Role |
| --- | --- |
| `session.x64quantprecision=1` | Required for ≤1e-3 logit parity vs the Python reference on tested hardware |
| `enableCpuMemArena: true` | Used with `x64quantprecision` |
| `enableMemPattern: false` | Unchanged default |

**`x64quantprecision` micro-benchmark (not MCP end-to-end):** On one machine (AVX-512 VNNI + AMX, attempt_02 v7 int8, `onnxruntime-node` 1.31.x), `createOnnxRunner().infer()` — tokenization + mutex + `session.run`, batch=1 — over 200 mixed-length val rows while other heavy jobs ran on the same box: mean **~68 ms** / p95 **~245 ms** with `x64quantprecision` on vs **~35 ms** / p95 **~138 ms** with it off (~2× slower). Noisy, not a clean bench.

**Latency (attempt_03, one machine — see `cpu_latency` in bundled `production_config_v7.json`):**

| What it measures | p50 | p95 |
| --- | ---: | ---: |
| Offline Python ORT int8 `session.run`, short prompt | 2.58 ms | 2.71 ms |
| Offline Python ORT int8 `session.run`, 512-token step, batch=1 | 39.2 ms | 46.58 ms |
| MCP `octo_route_request` end-to-end (stdio), short request | 5.06 ms | 6.95 ms |
| MCP `octo_route_request` end-to-end (stdio), ~512-token step | 75.64 ms | 107.67 ms |

Set `OCTO_ML_ORT_X64QUANTPRECISION=0` to disable the extra session entry; **logit parity vs `val_parity_200.jsonl` is not guaranteed** when it is off. Override thread count only with `OCTO_ML_ORT_THREADS` (parity not guaranteed when set).

**Parity reference JSONL** must be produced with **batch size 1** — use [`scripts/dump-val-parity-reference.py`](./scripts/dump-val-parity-reference.py), which runs one row per `session.run`. Batching with padding changes dynamic int8 activation scales and will not match MCP inference.

## Environment

| Variable | Purpose |
| --- | --- |
| `OCTO_ROUTER_URL` | When set, proxy compose/route calls to the Octo router HTTP API (`/autoroute/v1/compose/*`, `/autoroute/v1/route`), with in-process fallback on 404/5xx |
| `OCTO_ML_MODELS_DIR` | Handoff directory: int8 ONNX + `config_patch.json` (merged over bundled v7 defaults) or `production_config.json`; flat or `v7/` layout |
| `OCTO_ML_TOKENIZER_PATH` | Path to Hugging Face `tokenizer.json` (optional if `<models-dir>/tokenizer/tokenizer.json` exists) |
| `OCTO_ML_REQUIRE_ONNX` | When `1`, English routes fail if v7 ONNX cannot load; **non-English prompts error** (v8 not in MCP) |
| `OCTO_ML_ORT_THREADS` | Optional ORT thread override (default single-threaded sequential; parity not guaranteed when set) |
| `OCTO_ML_ORT_X64QUANTPRECISION` | Default on (`session.x64quantprecision=1`). Set `0` to disable (faster, voids parity guarantee) |
| `OCTO_ML_PARITY_JSONL` | Path to `val_parity_200.jsonl` for the gated parity integration test |
| `OCTO_ML_PARITY_EXPECTED_ROWS` | Parity row count (default `200`) |
| `OCTO_ML_PARITY_REPEATS` | Per-row sequential + concurrent inference repeats in parity test (default `3`) |
| `OCTO_MCP_EVAL_MODES` | Set to `1` to allow **evaluation-only** `octo_compose_step` options (`l1_override`, `l2_mode`, `cache_switch_policy`, `cache_ttl_steps`, `ladder_no_model_keep_l1_exec_mode`). Disabled by default so production deployments cannot be fed synthetic L1 signals. When `OCTO_ROUTER_URL` is set, these options are **rejected** (not proxied). |

## Stage D evaluation modes (`octo_compose_step`)

Requires `OCTO_MCP_EVAL_MODES=1` when any eval-only field is present. Use a **fresh `session_id` per configuration**.

**Session-level (first step only, fixed for the life of the session):** `enable_layer2`, `enable_layer3`, `l2_mode`, `cache_switch_policy`, `cache_ttl_steps`, `ladder_no_model_keep_l1_exec_mode`. Sending different values on later steps is rejected.

**Per-step:** `l1_override` (when used, send on **every** step of that session), plus normal step fields (`telemetry`, `prompt`, L3 knobs, short-session fields).

`enable_layer2=false` cannot be combined with a non-default `l2_mode` (rejected).

### Eval-only parameters

| Parameter | Schema | Default | Purpose |
| --- | --- | --- | --- |
| `l1_override` | `{ tier: 0\|1\|2, effort?: 0\|1\|2, exec_mode?: 0\|1\|2, p_low?, p_mid?, p_high? }` | (omit) | Replace ONNX/heuristic L1 with a fixed signal. Response `l1_model_used` is `"override"` (never `onnx`). If `p_*` are omitted, defaults depend on `tier` (monotone cumulative success, above ladder `p_mid` gates): tier **0** → `0.95 / 0.97 / 0.99`; tier **1** → `0.3 / 0.95 / 0.99`; tier **2** → `0.1 / 0.3 / 0.95`. |
| `l2_mode` | `"ladder"` \| `"passthrough"` \| `"passthrough_pure"` \| `"ladder_no_model"` | `"ladder"` | `passthrough`: L1 maps to tier/rung with **short-session stickiness** (can hold a high tier across L1 downgrades), optional subagent offload, and L3 may rewrite `exec_mode` before L2. `passthrough_pure`: **strict L1 mirror** — no stickiness, no ladder/CB escalation, no L3→L2 subagent rewrite, no subagent offload; `tier`/`effort` equal L1; `use_subagent` always false; `recommend_swarm` reflects L1 `exec_mode===2` only. `ladder_no_model`: fixed low ladder signal; only difficulty telemetry raises the rung. `enable_layer2=false` is unchanged. |
| `cache_switch_policy` | `"lose_on_switch"` \| `"keep_previous_within_ttl"` | `"lose_on_switch"` | Cache invalidation when the main tier changes. |
| `cache_ttl_steps` | positive integer | `50` | For `keep_previous_within_ttl`: max **step index gap** between two steps on the same main tier while the prior tier’s KV prefix remains billable. TTL is measured in **simulated steps** (not wall-clock); each benchmark step advances `telemetry.step_idx` by 1. |
| `ladder_no_model_keep_l1_exec_mode` | boolean | `false` | When `l2_mode` is `ladder_no_model`, preserve L1 `exec_mode` (subagent/swarm) instead of forcing direct. Record the choice in `PLAN.md`. |

### Response fields (always present)

| Field | Description |
| --- | --- |
| `l1_probabilities` | `{ low, mid, high }` from the L1 signal (model or override). |
| `main_step_cost_usd` | Main model call (0 when `use_subagent`). |
| `l2_compaction_cost_usd` | L2 handoff summarization cost. |
| `subagent_step_cost_usd` | Subagent path cost (`main_step_cost_usd` is 0). |
| `l3_compaction_cost_usd` | L3 compaction cost (6-decimal USD). |
| `cache_source_tier` | Main tier index whose KV prefix was charged when `keep_previous_within_ttl` applies; `null` when fully cold. |

`main_step_cost_usd + l2_compaction_cost_usd + subagent_step_cost_usd + l3_compaction_cost_usd === step_cost_usd` (each component and `step_cost_usd` are rounded to 6 decimal places; `step_cost_usd` is the sum of the rounded parts). Session `total_cost_usd` still accumulates unrounded internal economics.

### Eight stage D configurations (× two cache assumptions)

Use one new `session_id` per row. Set session-level fields on the **first** step; repeat `l1_override` on every step when that row uses it. Add `cache_switch_policy` per cache column.

| # | Configuration | Arguments |
| --- | --- | --- |
| 1 | Always high | **Session (step 1):** `l1_override: { tier: 2, effort: 2 }`, `l2_mode: "passthrough"`, `enable_layer3: false`. **Every step:** same `l1_override`. |
| 2 | L1 only (no ladder) | **Session:** `l2_mode: "passthrough_pure"`, `enable_layer3: false`. (Use `passthrough` instead only when you want short-session stickiness and L3/L2 subagent paths unchanged.) |
| 3 | Context rules only (fixed tier) | **Session:** `l1_override: { tier: 2, effort: 2 }`, `l2_mode: "passthrough"`, `enable_layer3: true`. **Every step:** same `l1_override`. |
| 4 | Model + ladder | **Session:** `enable_layer3: false`, `enable_layer2: true` (omit eval fields). |
| 5 | All three layers | **Session:** defaults (omit eval fields). |
| 6 | Ladder without model | **Session:** `l2_mode: "ladder_no_model"`, `enable_layer2: true`. L3 on by default — set `enable_layer3` explicitly in `PLAN.md` if you need it off. |
| 7 | Ladder with difficulty labels (upper bound) | **Every step:** `l1_override` from `true_difficulty` (easy→`{tier:0}`, mid→`{tier:1}`, hard→`{tier:2}`; optional `effort` / custom `p_*` per `PLAN.md`). Omitting `p_*` uses tier defaults above. |
| 8 | Always mid + ladder | **Every step:** `l1_override: { tier: 1, effort: 1 }`. L3 on by default — set `enable_layer3` explicitly in `PLAN.md` if needed. |

| Cache assumption | `cache_switch_policy` (session, step 1) |
| --- | --- |
| Cache lost on any main-tier change | `"lose_on_switch"` (default) |
| Prior tier cache kept within TTL | `"keep_previous_within_ttl"` (+ optional `cache_ttl_steps`) |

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

### Getting the weights

Weights (ONNX int8, tokenizer, optional `config_patch.json`) are **not** in git. After you have a local copy of the **attempt_03** handoff tree:

```bash
packages/mcp/scripts/fetch_router_weights.sh /path/to/handoff
# or: OCTO_ML_MODELS_DIR=/path/to/handoff packages/mcp/scripts/fetch_router_weights.sh
```

Default mode **verifies** SHA-256 of `octo_router_v7_int8.onnx`, `tokenizer/tokenizer.json`, and optional `tokenizer_config.json` against bundled `production_config_v7.json` (or hashes in `config_patch.json` when present). Use `--from-drive` to download into the same layout when maintainer-provided `OCTO_ROUTER_DRIVE_ID_*` env vars and `GDRIVE_ACCESS_TOKEN` (or shared Drive access via `gdown`) are set; Drive file IDs are not published in the repo.

**`download-router-assets.mjs`** is for CI or public HTTP/local path installs: pass `OCTO_ML_ONNX_URL` / `OCTO_ML_TOKENIZER_URL` or `OCTO_ML_ONNX_SRC` / `OCTO_ML_TOKENIZER_SRC`, write `production_config.json` into `--out`, and verify against `production_config_v7.json`. Use the shell script when you already have the private handoff directory or Drive credentials; use the Node script when you have direct URLs or file copies.

- **Download (HTTP/local):** `node packages/mcp/scripts/download-router-assets.mjs --out ./models/v7` with the env vars above.
- **Parity reference dump (Python):** `pip install -r packages/mcp/scripts/requirements-parity.txt` then `packages/mcp/scripts/dump-val-parity-reference.py` (supports `tokenizers` 0.23.x and 1.x) writes `val_parity_200.jsonl` for the TypeScript parity test.

Bundled `production_config_v7.json` pins **attempt_03** production values (`onnx_sha256` `ee1b7cfc…fcd1cf`, 34 217 214 bytes, calibrated `temperatures` / `presets`). Optional handoff `config_patch.json` still deep-merges on top. Parity reference rows ship as `val_parity_200.jsonl` beside the weights (not in git).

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