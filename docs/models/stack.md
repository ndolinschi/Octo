# How the models work together

A coding agent makes three cost decisions on each step: which model to call, what to keep in context, and which tools to load. The Octo design handles them in layers. This page describes the design and what was tested as a combination.

All savings are **offline simulations**. No money was spent.

## Two states of the design

| Part                | Tested together in the offline stack             | Built and tested only on its own   |
| ------------------- | ------------------------------------------------ | ---------------------------------- |
| Layer 1, routing    | Router v7 and v8                                 | v9a to v11                         |
| Layer 2, escalation | Rule-based ladder                                |                                    |
| Layer 3, context    | Rule-based hybrid policy with a small classifier | Context manager v1 to v3           |
| Tools               |                                                  | Tool selector v1 and v2            |
| Output check        |                                                  | Hallucination guard v1, v1r and v2 |

**No test has combined all four model families.** The numbers of the separate models cannot be added together.

## Order of one step

```mermaid
flowchart TD
  step["Agent step: prompt, messages, tools"] --> lang{"Non-English text?"}
  lang -- "no" --> v7["Router v7"]
  lang -- "yes" --> v8["Router v8"]
  v7 --> rule["Tier rule: tier, effort, execution mode"]
  v8 --> rule
  rule --> ctx["Layer 3: context action"]
  ctx --> esc["Layer 2: escalation ladder"]
  esc --> llm["Model call"]
  tools["Tool selector v1, not combined yet"] -. "adds tool schemas" .-> llm
  llm -.-> guard["Hallucination guard, experimental"]
```

Dotted lines show parts that are proposed and not integrated.

1. **Pick a router.** A character check on the first 2,000 characters sends Cyrillic, Chinese, Japanese, Korean, Arabic, Hebrew and Devanagari text, and text with several accented letters, to v8. Everything else goes to v7.
2. **Route the step.** The router returns a tier, an effort level and an execution mode.
3. **Manage the context.** Layer 3 keeps, trims or compacts the context, or moves the step to a fresh subagent.
4. **Apply the session state.** Layer 2 can raise the tier. It does not lower the main thread again, because a change of model loses the prompt cache.

### Tier rule

Two rules exist for steps with high effort.

| Rule             | Behavior                                                    |
| ---------------- | ----------------------------------------------------------- |
| `eval_lift`      | A high-effort step cannot stay on `low`. It moves to `mid`  |
| `unified_strict` | As above, and a high-effort `mid` step also moves to `high` |

The model tests recommend `eval_lift`. On v7, `unified_strict` gained 0.51 points of `test_id` quality and lost 3.39 points of simulated savings. It also lowered the safe-tier share on session steps from 99.24% to 97.71%, because more easy steps went to `high`.

The router in this repository currently defaults to `unified_strict`. `@octo/mcp` defaults to `eval_lift` for v7. Set the mode explicitly if you compare results with these pages.

### Escalation ladder

Layer 2 is a set of rules, not a trained model. It has 5 rungs: low tier with low, medium or high effort, then a strong model with medium effort, then a frontier model with high effort.

It moves up on signals such as 2 failed test runs in a row, 4 tool calls without progress, 2 services touched or 6 files touched. Stronger signals go directly to the top rung.

### Context rules

The offline stack uses the rule-based policy. Its actions are keep, mask old tool outputs, compact, branch to a subagent and drop stale context. It treats 200K tokens as a hard limit, compacts at 190K, and treats a projected size of 176K as "close to the limit".

[Context manager v2](./context-manager.md) is the learned candidate to replace this policy. It beat a fixed 176K/190K rule in its own simulation. It was not compared with this hybrid policy inside the full stack.

## Combined simulation

36 constructed sessions with growing complexity, 1,043 steps. The baseline always uses the strongest model and never manages context.

| Configuration                   | Mean cost per session (simulated) | Savings (95% CI)             | Hard steps handled safely | 200K-limit crossings |
| ------------------------------- | --------------------------------: | ---------------------------- | ------------------------: | -------------------: |
| Always strongest, no management |                            $17.66 | baseline                     |                   469/469 |                  136 |
| Router only                     |                            $22.97 | −30.07% (−41.87% to −14.28%) |                   370/469 |                  136 |
| Context rules only              |                            $13.94 | 21.09% (11.93% to 28.37%)    |                   469/469 |                    0 |
| Router and ladder               |                             $7.54 | 57.31% (47.56% to 65.12%)    |                   463/469 |                    0 |
| All three layers                |                             $7.55 | 57.23% (47.51% to 65.05%)    |                   463/469 |                    0 |

- **A router alone loses money in long sessions.** Each change of model re-reads the whole context without the cache. It also left 99 hard steps on a weaker model.
- **The ladder brings most of the gain.** It keeps the session on one model and compacts when it moves up.
- **Layer 3 added no savings on top of the ladder here.** It lowered the peak context from 154,017 to 131,373 tokens.
- 6 hard steps were still not handled safely.

This benchmark used a reference tier rule that is close to `unified_strict`, not the recommended `eval_lift`.

## Language routing

On `multilingual_eval_90`, v7 plus v8 with automatic detection reached 93.33% exact, against 96.67% for v8 alone. All 5 German prompts went to v7, because they have few or no accented letters. An optional language hint is part of the design for that case.

## Resource use

Offline Python reference, 4 CPU threads.

| Loaded models | Peak memory | Short English prompt p50 / p95 | Long session step p50 / p95 |
| ------------- | ----------: | ------------------------------ | --------------------------- |
| v7            |    372.7 MB | 2.54 / 3.02 ms                 | 88.56 / 97.01 ms            |
| v7 and v8     |    771.4 MB | 2.62 / 3.25 ms                 | 87.24 / 93.62 ms            |

The tool selector and the hallucination guard are not included. The v2 guard would add hundreds of milliseconds to many answers, so it does not fit this budget.

## What is missing

- Real ONNX inference in the router and the MCP server. See [Integration status](./README.md#integration-status).
- A test of context manager v2 and tool selector v1 inside the full stack.
- Any measurement on real sessions with real provider bills.
