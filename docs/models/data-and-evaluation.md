# Data and evaluation

This page lists the data behind the [Octo ML models](./README.md), explains the test sets and metrics, and shows how costs are simulated. Datasets and weights are not part of this repository.

## Router training data

The core is LLMRouterBench, where the same prompts were answered by a fixed group of models. That gives a measured solve rate and cost for each tier. The primary set has 12,325 cleaned rows. Models were grouped into tiers by cost and strength:

| Tier   | Models                                                                                           |
| ------ | ------------------------------------------------------------------------------------------------ |
| `low`  | deepseek-v3-0324, deepseek-v3.1-terminus, gpt-5-chat, kimi-k2-0905                               |
| `mid`  | qwen3-235b-a22b-2507, gemini-2.5-flash, qwen3-235b-a22b-thinking-2507, glm-4.6, deepseek-r1-0528 |
| `high` | claude-sonnet-4, gpt-5, gemini-2.5-pro                                                           |

Composition of the v7 training set, 74,761 rows:

| Source                                              |   Rows | Kind of label                                       |
| --------------------------------------------------- | -----: | --------------------------------------------------- |
| RouterBench                                         | 11,805 | Benchmark outcomes, no effort label used            |
| Arena-140k                                          |  9,961 | Preference data with derived labels                 |
| LLMRouterBench                                      |  9,069 | Measured outcomes                                   |
| Auxiliary reasoning set (WildChat-filtered, Nectar) |  8,300 | Derived from paired runs with and without reasoning |
| Stack Overflow and Stack Exchange                   |  5,806 | Graded by Qwen2.5-3B-Instruct                       |
| Arena-55k                                           |  4,500 | Preference data with derived labels                 |
| RouterArena                                         |  3,600 | Benchmark labels                                    |
| BBEH                                                |  1,320 | Benchmark labels                                    |
| Agent, tool-call, policy and code-diff rows         | 11,000 | Public tool-call sets and synthetic rows            |
| Step-aware, subagent and swarm rows                 |  9,400 | Synthetic                                           |

Later versions add multilingual and noisy rows (v8), noisy English rows (v9a and v10) and text-to-SQL rows (v11). [Routers](./routers.md#version-notes) lists the amounts.

Only LLMRouterBench rows carry solve rates and costs measured for this exact group of models. Many other labels are estimates.

### Overlap checks

- Every audited version from v3 on has zero exact overlap between training data and test sets.
- v3 to v5 contained LLMRouterBench rows that share long instruction templates with `val` and the benchmark test sets. v6 removed 215 such rows.
- v7 has no exact or 200-character-prefix overlap with its 9 test sets.
- v8 has no exact overlap. A stricter 120-character check found 11 prefix matches across three sets.

## Other training data

| Model                          | Data                                                             |
| ------------------------------ | ---------------------------------------------------------------- |
| Context manager                | 306 constructed sessions with simulator labels                   |
| Tool selector                  | 376 template-generated sessions. v2 also used generated rewrites |
| Hallucination guard v1         | 2,619 synthetic agent steps                                      |
| Hallucination guard v1r and v2 | LettuceDetect-code, real model answers                           |

### Licenses recorded in the project notes

| Dataset                                      | License      |
| -------------------------------------------- | ------------ |
| LLMRouterBench                               | MIT          |
| `KRLabsOrg/lettucedetect-code-hallucination` | CC-BY-4.0    |
| `xlangai/spider`                             | CC-BY-SA-4.0 |
| `birdsql/bird_sql_dev_20251106`              | CC-BY-SA-4.0 |

The training reports do not record a license for every source. Check each dataset's own terms before you redistribute data or weights.

## Test sets

| Name                                        |        Size | Contents                                                                                          |
| ------------------------------------------- | ----------: | ------------------------------------------------------------------------------------------------- |
| `val`                                       |       1,160 | LLMRouterBench. Used for thresholds and model choice                                              |
| `test_id`                                   |       1,161 | LLMRouterBench, 9 benchmarks also present in training                                             |
| `test_ood`                                  |         720 | LLMRouterBench, 4 benchmarks absent from training: arenahard_coding, gpqa, livemathbench and tau2 |
| `prod_30`                                   |          30 | Handwritten prompts from trivial chat to hard systems work                                        |
| `so_eval_60`                                |          60 | Stack Overflow questions, 20 easy, 20 medium and 20 hard                                          |
| `agentic_eval_60`                           |          60 | Agent tasks with tool payloads                                                                    |
| `live_agent_eval_50`                        |          50 | Handwritten multi-turn agent traces. "Live" refers to the MCP test, not to real users             |
| `orchestration_eval_60`                     |          60 | 20 direct, 20 subagent and 20 swarm tasks                                                         |
| Session benchmark (`cursor_sessions_bench`) |   262 steps | 30 constructed IDE sessions of 5 types                                                            |
| Growing-complexity benchmark                | 1,043 steps | 36 constructed sessions                                                                           |
| `multilingual_eval_90`                      |          90 | Russian 35, mixed Russian and English 25, Romanian 15, German 5, Spanish 5, Chinese 5             |
| `noisy_ood_eval_60`                         |          60 | Gibberish, raw stack traces, very short prompts, mixed topics and prompt injection                |

The session benchmarks imitate IDE sessions. They contain no recorded user sessions.

## Metrics

| Metric                  | Meaning                                                                                                             |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Quality retention       | Mean solve rate of the chosen tiers, divided by the solve rate of always using `high`                               |
| Savings                 | 1 minus the simulated cost, divided by the simulated cost of always using `high`                                    |
| Safe tier               | Easy: `low` or `mid`. Medium: `mid` or `high`. Hard: `high`. In `so_eval_60`, `mid` is also safe for hard questions |
| Exact tier              | The chosen tier equals the label                                                                                    |
| Hard steps under-routed | Hard session steps that did not go to `high`                                                                        |
| AUROC                   | Ranking quality. 0.5 is chance, 1.0 is perfect                                                                      |
| Macro-F1                | Mean F1 over the classes, each class counted equally                                                                |
| Recall@k                | Share of required tools in the first k results                                                                      |
| Drift                   | Difference between int8 and FP32 probabilities                                                                      |

Confidence intervals come from bootstrap resampling. Paired p-values use the Wilcoxon signed-rank test unless a page names another test.

## How costs are simulated

**Nothing on these pages is a measured bill.** Each result multiplies token counts by a fixed price table.

| Price table | `low` input / output | `mid` input / output | `high` input / output |
| ----------- | -------------------- | -------------------- | --------------------- |
| Standard    | $0.80 / $4           | $3 / $15             | $15 / $75             |
| Compressed  | $0.25 / $2           | $3 / $15             | $5 / $25              |

Prices are per million tokens. They are inputs to the simulation and can differ from current provider prices.

- **`test_id` and `test_ood`** use the per-prompt costs recorded in LLMRouterBench, not these price tables. They do not model a prompt cache.
- **Session results** price cached input at 0.10 of the normal rate. When the main thread changes model, the whole context is charged at the full rate. "Cache-aware savings" means a main thread that never moves down, plus cheap subagents for steps the router marks as `subagent`.
- **Context results** add a cache write price of 1.25 times the input rate for a 5-minute cache or 2.0 times for a 1-hour cache. Above 200K tokens, input costs 2.0 times and output 1.5 times as much.
- **Tool results** use $3.00 per million input tokens with the same cache prices.

The simulations do not cover retries by a real agent, provider outages, rate limits or changes in user behavior.

## Known gaps in the record

- Router v9b has no training report. Its facts come from result files and its training script.
- The original context manager v2 report lists wrong "no management" costs for three of its four price tables. These pages use the values from its result file, which match the v1 and v3 files.
- Two reports give slightly different int8 numbers for some routers, because padding and batch shape change int8 results. The [router tables](./routers.md#results-v7-to-v11) use the latest shared comparison.
- Test sets were reused across many versions. A fresh test set, ideally from real traffic with consent, is needed before stronger claims.
