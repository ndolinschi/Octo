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

**The trained weights do not run in this repository yet.** The code on `main` (checked at commit `2404e0b9`) contains the decision logic around the models, not the models themselves.

| Component                                                        | What `main` contains                                                                                                                                                                                                                      |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Router v7 and v8 in [`apps/router`](../../apps/router/README.md) | Thresholds, temperatures, language detection and the tier rule. Without a sidecar, logits come from a deterministic heuristic fallback. The `ml-onnx` feature also calls that fallback. A configured `sidecar_url` can supply real logits |
| Router v7 and v8 in [`@octo/mcp`](../../packages/mcp/README.md)  | The same logic in TypeScript. The ONNX path opens a session but still returns fallback logits                                                                                                                                             |
| Context manager v1 to v3                                         | Not integrated. Layer 3 uses an earlier hybrid rule policy with a small embedded classifier                                                                                                                                               |
| Tool selector, hallucination guard                               | Not integrated                                                                                                                                                                                                                            |

The benchmark results in these pages therefore describe the offline models. They do not describe what a user of the current build gets. The weights and datasets are not published in this repository.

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
