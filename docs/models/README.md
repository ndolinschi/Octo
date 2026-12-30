# Octo ML models

Octo has four families of small models that help a coding agent spend less and stay safe: a **router**, a **context manager**, a **tool selector** and an experimental **hallucination guard**. All of them run on a CPU. None of them generates text.

These pages describe how each trained version works, what it was trained on, how it was tested, and why it was kept or rejected.

> **All cost figures in these pages are offline simulations.** They come from recorded or constructed token counts and fixed price tables. No money was spent and no provider invoice was measured. See [How costs are simulated](./data-and-evaluation.md#how-costs-are-simulated).

## Recommended versions

| Family                            | Use                                         | Status                                                                   |
| --------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------ |
| Router, English and agent traffic | **v7** (`quality_q97` preset)               | Recommended default                                                      |
| Router, other languages           | **v8** (`quality_q97` preset, OOD gate off) | Recommended specialist                                                   |
| Context manager                   | **v2**                                      | Recommended learned policy. Evaluated in simulation only                 |
| Tool selector                     | **v1**                                      | Best trained version, still a prototype: it misses its own recall target |
| Hallucination guard               | none                                        | Experimental. No version is ready for production                         |

Newer is not better here. Router v9a to v11, context manager v3 and tool selector v2 were all trained later and all failed to replace the versions above.

## Integration status

| Component                                                        | Status on branch `feat/router-real-mcp`                                                                                                                                                                                                  |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Router v7 in [`@octo/mcp`](../../packages/mcp/README.md)         | **Real ONNX inference** with **attempt_03** weights (`octo_router_v7_int8.onnx`, SHA-256 `ee1b7cfcb637810a5299998e51c1ed96bced7fae6deffbe525de952878fcd1cf`) verified against bundled `production_config_v7.json` (+ optional `config_patch.json`). English: `model_used: onnx:v7` or explicit `fallback`. Eval report: [router_real/REPORT.md](./router_real/REPORT.md) |
| Router v8 in `@octo/mcp`                                         | **Not wired** — v7-only in MCP today; non-English requests use heuristic fallback (or error when MCP is configured to require ONNX). A future v8 directory does not change this until integration lands |
| Router v7 in [`apps/router`](../../apps/router/README.md) (`feat/router-stage2`) | <!-- pragma: allowlist secret --> **ONNX inference** (`--features ml-onnx`, dynamic ORT via `ORT_DYLIB_PATH`): `eval_lift` cascade (v7-specific tau path in `cascade_eval_lift`), SHA-checked attempt_03 layout, backend parity test `ml_parity`, **three-way** harness [`apps/harness/scripts/ml-parity-three-way.sh`](../../apps/harness/scripts/ml-parity-three-way.sh) (JSONL ↔ `POST /autoroute/v1/compose/step` ↔ `@octo/mcp` `octo_route_request`; MCP probs are **round4**). Compose records `l1_model_used` / `l1_fallback_reason`. **`step_classifier = local_model`** runs the same ONNX model on the messages main chain; `/autoroute/v1/calls/{id}` stores `classifier` (`jev` / `local_model` / `fallback`). E2E: [`e2e-router-ml.sh`](../../apps/harness/scripts/e2e-router-ml.sh) (harness → router → mock). Fallback tests: `ml_fallback`. |
| Router v8 in `apps/router`                                       | Config loader present; v8 ONNX not enabled by default on stage 2                                                                                                                                                                       |
| Context manager v1 to v3                                         | Not integrated. Layer 3 uses an earlier hybrid rule policy with a small embedded classifier                                                                                                                                              |
| Tool selector, hallucination guard                               | Not integrated                                                                                                                                                                                                                           |

### v7 parity (MCP ↔ Python reference)

- **Reference file:** `val_parity_200.jsonl` from [`packages/mcp/scripts/dump-val-parity-reference.py`](../../packages/mcp/scripts/dump-val-parity-reference.py) — **batch size 1 only** (one `session.run` per row). Batched Python inference with padding uses different dynamic int8 activation scales and will not match MCP logits.
- **ORT session:** Node and the dump script use single-thread sequential CPU execution, `enable_cpu_mem_arena=true`, `enable_mem_pattern=false`, and `session.x64quantprecision=1`. On x64 CPUs with fast int8 paths (e.g. AVX-512 VNNI / AMX), without `x64quantprecision` logits can drift >1e-3 across sequential runs even though tier agreement may stay at 100%; per-session mutexes alone did not fix that drift in local root-cause runs.
- **`x64quantprecision` cost:** On one noisy box (attempt_02), `createOnnxRunner().infer()` (tokenize + mutex + `session.run`, batch=1) over 200 val rows with concurrent load: mean ~68 ms / p95 ~245 ms with the flag on vs ~35 ms / p95 ~138 ms off (~2×) — not MCP end-to-end, not a clean benchmark.
- **attempt_03 latency (one machine, labels in `production_config_v7.json` → `cpu_latency`):** offline Python ORT batch=1 short p50 2.58 ms; 512-token step p50 39.2 ms / p95 46.58 ms; MCP `octo_route_request` e2e short p50 5.06 ms; 512-token step p50 75.64 ms / p95 107.67 ms. Disable `x64quantprecision` via `OCTO_ML_ORT_X64QUANTPRECISION=0` only if you accept losing logit parity.
- **Parity on attempt_03 handoff:** 200/200 `val_parity_200.jsonl` tier agreement, max abs logit/prob diff ≤ 5e-7 — see [router_real/REPORT.md](./router_real/REPORT.md) §4.6. Weights are not in git — verify with [`fetch_router_weights.sh`](../../packages/mcp/scripts/fetch_router_weights.sh) or HTTP fetch via `download-router-assets.mjs`.

Offline benchmark numbers in the model family pages still describe lab evaluation, not live MCP guarantees until parity CI runs with published fixtures.

## Pages

| Page                                            | Contents                                                     |
| ----------------------------------------------- | ------------------------------------------------------------ |
| [Routers](./routers.md)                         | v1 to v11, including v9a, v9b, v10, v10b and v10c            |
| [Context manager](./context-manager.md)         | v1 to v3                                                     |
| [Tool selector](./tool-selector.md)             | v1 and v2                                                    |
| [Hallucination guard](./hallucination-guard.md) | v1, v1r and v2                                               |
| [How the models work together](./stack.md)      | Order of the layers, combined simulation, resource use       |
| [Data and evaluation](./data-and-evaluation.md) | Data sources, test sets, metric definitions, cost simulation |

## All trained versions

| Model                   | Base                                           | Date       | Outcome                              |
| ----------------------- | ---------------------------------------------- | ---------- | ------------------------------------ |
| Router v1               | DeBERTa-v3-small and all-MiniLM-L6-v2          | 2026-12-19 | Baseline, superseded                 |
| Router v2               | BGE-small and BGE-base                         | 2026-12-19 | Superseded by v4                     |
| Router v3               | BGE-small                                      | 2026-12-19 | Rejected                             |
| Router v4               | BGE-small                                      | 2026-12-19 | Superseded by v6                     |
| Router v5               | BGE-small                                      | 2026-12-20 | Rejected                             |
| Router v6               | BGE-small                                      | 2026-12-20 | Superseded by v7                     |
| **Router v7**           | BGE-small                                      | 2026-12-20 | **Recommended for English**          |
| **Router v8**           | multilingual-e5-small                          | 2026-12-20 | **Recommended for other languages**  |
| Router v9a              | ModernBERT-base                                | 2026-12-20 | Rejected                             |
| Router v9b              | Qwen3-0.6B                                     | 2026-12-20 | Too slow to serve, used as a teacher |
| Router v10              | multilingual-e5-small                          | 2026-12-21 | Rejected                             |
| Router v10b             | multilingual-e5-small                          | 2026-12-21 | Rejected                             |
| Router v10c             | multilingual-e5-small                          | 2026-12-23 | Rejected                             |
| Router v11              | multilingual-e5-small                          | 2026-12-23 | Rejected                             |
| Context manager v1      | LightGBM, 18 features                          | 2026-12-21 | Superseded by v2                     |
| **Context manager v2**  | LightGBM, 36 features                          | 2026-12-21 | **Recommended**                      |
| Context manager v3      | LightGBM, 49 features                          | 2026-12-23 | Rejected                             |
| **Tool selector v1**    | TF-IDF, MiniLM and linear heads                | 2026-12-23 | **Recommended, prototype**           |
| Tool selector v2        | TF-IDF, multilingual-e5-small and linear heads | 2026-12-23 | Rejected                             |
| Hallucination guard v1  | Logistic regression, 52 features               | 2026-12-23 | Experimental                         |
| Hallucination guard v1r | LightGBM, 35 features                          | 2026-12-23 | Experimental                         |
| Hallucination guard v2  | v1r plus an NLI cross-encoder                  | 2026-12-23 | Experimental                         |
