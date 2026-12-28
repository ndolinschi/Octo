# Router models (v1 to v11)

The router reads one agent step and decides how strong a model that step needs. It is a text encoder with several small output heads. One forward pass gives the whole decision.

**Use v7 for English and agent traffic, and v8 for other languages.** Terms such as "quality retention", "safe tier" and the test set names are defined in [Data and evaluation](./data-and-evaluation.md). All savings on this page are offline simulations. No money was spent.

## How a router works

### Input

The input is the prompt, or the tool schemas and messages of an agent step serialized as JSON. Long inputs keep the start and the end and drop the middle, because the newest step is at the end.

| Version        | Window (tokens) | Head | Tail | Text prefix |
| -------------- | --------------: | ---: | ---: | ----------- |
| v1             |             256 |  256 |    0 | none        |
| v2 to v5       |             512 |  384 |  128 | none        |
| v6             |             512 |  192 |  320 | none        |
| v7             |             512 |  160 |  352 | none        |
| v8, v10 to v11 |             512 |  160 |  352 | `query: `   |
| v9a            |           1,024 |  256 |  768 | none        |
| v9b            |             512 |  160 |  352 | none        |

### Outputs

| Output             | Values                                                                | Since |
| ------------------ | --------------------------------------------------------------------- | ----- |
| `tier_logits`      | Chance that a `low`, `mid` or `high` tier model solves the step       | v1    |
| `effort_logits`    | Reasoning effort: `low`, `medium` or `high`                           | v1    |
| `delta_pred`       | Extra chance of success from `low` to `mid`, and from `mid` to `high` | v2    |
| `exec_mode_logits` | `direct`, `subagent` or `swarm`                                       | v7    |
| `embedding`        | Vector for the out-of-distribution (OOD) gate                         | v8    |

### Architecture

From v2 on, the encoder's first-token vector and mean-pooled vector are joined and passed through a projection (dropout, linear, GELU, LayerNorm). Linear heads read the result. v9b has no first-token summary, so it uses the last real token and the mean.

### From logits to a decision

1. Divide each tier logit by its calibrated temperature and apply a sigmoid.
2. Build a second estimate from `p_low` plus the predicted deltas, clipped to 0 and 1.
3. Average the two estimates to get `p_low`, `p_mid` and `p_high`.
4. Choose `low` if `p_low >= tau_low`. Otherwise choose `mid` if `p_mid >= tau_mid`. Otherwise choose `high`.
5. If effort is `high` and the tier is `low`, raise the tier to `mid`.

Step 5 is the `eval_lift` rule, which produced the published v7 and v8 results. v2 to v5 used a stricter rule that sent every high-effort step to `high`. The optional `unified_strict` mode also raises `mid` to `high` when effort is `high`. See [Tier rule](./stack.md#tier-rule).

The thresholds are tuned on the validation split only. Each model has three presets: `balanced_q95`, `quality_q97` and `strict_q98`. The number is the target share of always-high quality.

Values for the two recommended models at `quality_q97`:

| Model | `tau_low` / `tau_mid` | Temperatures (low, mid, high) | int8 ONNX SHA-256                                                  |
| ----- | --------------------- | ----------------------------- | ------------------------------------------------------------------ |
| v7    | 0.77 / 0.58           | 1.0054, 1.1702, 1.2633        | `08aa586872702b241075bcd8456be633685c6c3b9e0c01cf50a5158587d2d17b` |
| v8    | 0.65 / 0.68           | 1.1882, 1.2812, 1.3243        | `b05a38bac137804102561b192389111d3c459a9cdf4cf04852f9db513b178866` |

## How the routers were trained

All router versions were trained on Google Colab GPUs, exported to ONNX and quantized to int8. v1 was tested as int8 and as FP32. The final checks ran the exported model on a CPU.

Every loss contains a tier term (binary cross-entropy against measured solve rates) and an effort term (cross-entropy). v2 added the delta term and a ranking loss that compares prompts from the same source. v7 added the execution-mode term. v10 to v11 added knowledge distillation from earlier routers.

| Version             |               Training rows | Epochs |          Training time | GPU |
| ------------------- | --------------------------: | -----: | ---------------------: | --- |
| v1 DeBERTa / MiniLM | 9,284 plus 15,000 auxiliary |      4 |        1,263 s / 319 s | T4  |
| v2                  |                      36,058 |      3 |           not recorded | T4  |
| v3                  |                      53,325 |      3 |           not recorded | T4  |
| v4                  |                      54,576 |      3 |           not recorded | T4  |
| v5                  |                      67,638 |      3 |              2,230.7 s | T4  |
| v6                  |                      65,361 |      3 |              2,168.5 s | T4  |
| v7                  |                      74,761 |      3 |              2,581.6 s | T4  |
| v8                  |                      81,961 |      3 |                3,167 s | T4  |
| v9a                 |                      75,561 |      1 | 2,266.7 s, with export | T4  |
| v9b                 |                      17,997 |      1 |              1,246.6 s | L4  |
| v10                 |                      82,719 |      3 |                  768 s | L4  |
| v10b                |                      82,719 |      3 |                769.5 s | L4  |
| v10c                |                      82,719 |      3 |                1,222 s | T4  |
| v11                 |                     103,980 |      3 |                903.8 s | L4  |

## Results: v2 to v6

All rows use the int8 model on a CPU at `quality_q97`. The v2 row uses thresholds re-tuned for this comparison (0.61 / 0.20), not the originally shipped 0.61 / 0.35.

| Metric                           |           v2 |            v3 |          v4 |          v5 |          v6 |
| -------------------------------- | -----------: | ------------: | ----------: | ----------: | ----------: |
| `test_id` quality                |       96.19% |        97.03% |      97.10% |      96.51% |      96.88% |
| `test_id` savings (simulated)    |       27.92% |        23.12% |      27.38% |      28.18% |      21.31% |
| `test_ood` quality               |       92.00% |        99.48% |      93.62% |      90.45% |      94.66% |
| `test_ood` savings (simulated)   |       62.93% |        26.92% |      58.14% |      58.80% |      52.24% |
| `prod_30` tier / effort accuracy | 100% / 86.7% | 50.0% / 50.0% | 100% / 100% | 100% / 100% | 100% / 100% |
| `so_eval_60` safe tier           |        88.3% |         90.0% |       88.3% |       41.7% |       96.7% |
| `agentic_eval_60` safe tier      |      not run |       not run |       90.0% |       70.0% |       88.3% |
| int8 size                        |     34.29 MB |      34.39 MB |    34.39 MB |    34.27 MB |    34.27 MB |

The training reports disagree on v5: the v5 report gives 96.51% and 28.18% on `test_id`, and a later table gives 95.61% and 28.77%. This table uses the v5 report. A later rerun of v6 also differs slightly (96.74% and 22.84% on `test_id`).

## Results: v7 to v11

This table comes from one comparison protocol, on the int8 models at `quality_q97`. Bold marks the recommended models, not the best number.

| Metric                                           |          **v7** |          **v8** |             v9a |             v9b |           v10 |            v10b |            v10c |             v11 |
| ------------------------------------------------ | --------------: | --------------: | --------------: | --------------: | ------------: | --------------: | --------------: | --------------: |
| `test_id` quality                                |          97.42% |          96.41% |          95.29% |          97.66% |        97.98% |          96.95% |          97.61% |          98.23% |
| `test_id` savings (simulated)                    |          22.50% |          24.87% |          24.45% |          21.27% |        22.67% |          24.84% |          21.37% |          21.99% |
| `test_ood` quality                               |          95.13% |          96.78% |          96.80% |          96.36% |        94.72% |          96.61% |          94.13% |          95.62% |
| `test_ood` savings (simulated)                   |          56.62% |          32.91% |          28.97% |          36.12% |        56.40% |          33.80% |          38.34% |          53.80% |
| `prod_30` tier accuracy                          |          86.67% |          96.67% |          93.33% |          96.67% |        93.33% |          86.67% |          93.33% |          80.00% |
| `so_eval_60` safe tier                           |            100% |          85.00% |          88.33% |          96.67% |        96.67% |          85.00% |          58.33% |            100% |
| `agentic_eval_60` safe tier                      |          93.33% |          81.67% |          91.67% |          95.00% |        91.67% |          85.00% |          85.00% |          91.67% |
| `live_agent_eval_50` safe tier                   |            100% |             94% |             96% |            100% |          100% |             84% |             94% |             94% |
| `orchestration_eval_60` accuracy                 |          96.67% |          95.00% |          76.67% |          93.33% |        83.33% |          93.33% |          98.33% |          95.00% |
| Session benchmark: easy steps sent to `low`      |          46.62% |          53.38% |          49.32% |          76.35% |        20.95% |          63.51% |          61.49% |          47.97% |
| Session benchmark: hard steps under-routed       |            0/51 |            1/51 |            0/51 |            2/51 |          0/51 |           30/51 |            1/51 |            8/51 |
| `multilingual_eval_90` exact / safe tier         | 42.22% / 70.00% | 96.67% / 97.78% | 65.56% / 83.33% | 55.56% / 90.00% | 83.33% / 100% | 91.11% / 95.56% | 92.22% / 93.33% | 91.11% / 97.78% |
| Cache-aware savings, standard prices (simulated) |          37.12% |          36.01% |          15.36% |          38.37% |        30.00% |          59.31% |          36.75% |          44.90% |
| Sessions with every hard step on `high`          |           30/30 |           29/30 |           30/30 |           29/30 |         30/30 |           18/30 |           29/30 |           26/30 |
| int8 size                                        |        34.27 MB |       118.57 MB |       151.04 MB |       599.78 MB |     118.39 MB |       118.39 MB |       118.30 MB |       118.30 MB |

Read savings together with the hard-step rows. v10b and v11 save more than v7 in the simulation because they send hard steps to weaker models.

### CPU latency

Single prompts, 4 threads, milliseconds. The rows come from separate runs on a shared machine, so compare only within a row.

| Run        | Prompt set            | v7 p50 | v8 p50 | Candidate p50              |
| ---------- | --------------------- | -----: | -----: | -------------------------- |
| v9a check  | 100 `test_id` prompts |   5.90 |   6.21 | v9a: 19.66                 |
| v9a check  | 60 session steps      |  91.70 |  85.56 | v9a: 554.27                |
| v10c check | 100 `test_id` prompts |   5.64 |   6.15 | v10c: 5.16, v9b: 92.14     |
| v10c check | 60 session steps      |  86.97 |  87.96 | v10c: 37.43, v9b: 1,009.53 |
| v11 check  | 60 session steps      | 140.10 | 150.37 | v11: 45.76                 |

A short prompt takes a few milliseconds. A full 512-token agent step takes about 90 ms on v7 and v8.

## Version notes

### v1: first baseline

**Data.** 9,284 LLMRouterBench rows plus 15,000 auxiliary reasoning rows.

**Models.** DeBERTa-v3-small and all-MiniLM-L6-v2, each with a tier head and an effort head.

**Result.** MiniLM int8 (23.2 MB) was preferred. It was 24 times smaller than DeBERTa FP32, and int8 damaged DeBERTa (maximum probability drift 0.346 against 0.062 for MiniLM).

**Limits.** The gain over a fixed mix of tiers was small: +0.00507 curve area on `test_id` for MiniLM. Ranking on unseen benchmarks was near chance.

### v2: delta head and realistic prompts

**Data.** 36,058 rows: 11,788 auxiliary reasoning, 9,284 LLMRouterBench, 8,000 Arena-55k and 6,986 RouterBench.

**Changes.** The window grew to 512 tokens. v2 added the delta head, the ranking loss and the effort rule. BGE-base and a frozen BGE-small with LightGBM were also trained. BGE-small won on size, speed and `prod_30`.

**Limits.** Ranking on unseen benchmarks stayed near chance. v2 did not separate easy and hard Stack Overflow questions (Spearman 0.040), and it got only 2 of 6 effort labels right on hard system prompts.

### v3: harder data, over-escalation (rejected)

**Data.** 53,325 rows from 7 sources, including Arena-140k and 5,806 Stack Overflow and Stack Exchange questions. Qwen2.5-3B-Instruct graded the difficulty of those questions.

**Result.** Stack Overflow ranking rose to Spearman 0.464. Everyday prompts broke: `prod_30` tier accuracy fell from 100% to 50%.

**Why.** 4,500 everyday Arena prompts carried a `high` effort label, so the model called ordinary work hard. A DeBERTa v3 variant failed while loading its tokenizer and was never trained.

### v4: corrected effort labels

**Data.** 54,576 rows from 8 sources. Arena-140k effort labels were rebalanced, everyday prompts returned, and each row got its own effort weight.

**Result.** `prod_30` reached 30/30 for tier and effort, and Stack Overflow ranking stayed at Spearman 0.490. v4 replaced v2.

**Limits.** Weak on multi-turn tool use: 13.7% effort accuracy on the `tau2` part of `test_ood`.

### v5: agent and tool-call data (rejected)

**Data.** 67,638 rows: the v4 set plus 13,062 agent rows with tool calls, multi-turn traces, policies and code diffs.

**Result.** The model ranked agent tasks better (Spearman 0.884 against 0.770 for v4). The validation-only threshold search then picked a cheap `tau_low` of 0.40, which sent 19 of 20 medium and 16 of 20 hard Stack Overflow prompts to `low`.

**Lesson.** Later threshold searches added safety limits.

### v6: tail-heavy window

**Data.** 65,361 rows, after removing 215 rows that shared a prefix with a test set.

**Changes.** Head 192 and tail 320, so long tool schemas do not push out the current step. The threshold search has a safety floor.

**Result.** 96.7% safe on `so_eval_60`. Over the MCP server, 100% safe and 96.0% exact on `live_agent_eval_50`. v6 replaced v4.

**Limits.** Inside long sessions v6 judged the overall goal, not the current step, and sent only 5.4% of easy steps to `low`.

### v7: step-aware routing (recommended for English)

**Base.** `BAAI/bge-small-en-v1.5`, with four heads.

**Data.** 74,761 rows: the v6 set plus 9,400 generated rows. Of those, 5,000 pair a hard session goal with an easier or harder current step, 2,200 are subagent tasks and 2,200 are swarm tasks. The audit found no exact or 200-character-prefix overlap with the 9 test sets.

**Training.** 3 epochs, batch 32, encoder learning rate 2.5e-5, head learning rate 3e-4. The loss is tier + 1.5 × delta + 0.5 × effort + 0.30 × ranking + 0.45 × execution mode.

**Result.**

- No hard step was under-routed in the 30-session benchmark, and all 60 Stack Overflow prompts got a safe tier.
- Execution mode was right on 58 of 60 prompts (macro-F1 0.9667).
- Simulated session savings were 53.32% with an ideal prompt cache. With cache misses priced in, they were 37.12% (95% CI 30.44% to 45.54%) under the standard prices and 33.07% under the compressed prices.
- int8 stays close to FP32: mean probability difference 0.0109, effort agreement 98.75%, execution-mode agreement 100%.

**Limits.**

- English only. On `multilingual_eval_90` it is 42.22% exact, and only 10% of hard prompts reach `high`.
- Cautious on simple prompts: 4 of 30 `prod_30` prompts went to `mid` instead of `low`.
- Ranking on unseen benchmarks stays weak. AUROC on the `gpqa` part is 0.547, 0.530 and 0.565 for the three tiers.
- Do not use `balanced_q95` for agent sessions. It sent none of the hard session steps to `high`.
- It scores one step at a time and does not remember the session. Layer 2 of the [stack](./stack.md) adds that memory.

### v8: multilingual specialist (recommended for other languages)

**Base.** `intfloat/multilingual-e5-small`, with the same four heads and an embedding output.

**Data.** 81,961 rows: the v7 set, 5,400 multilingual rows (Russian 1,800, mixed Russian and English 1,400, Romanian 700, German 500, Spanish 500, Chinese 500) and 1,800 noisy or adversarial rows. There is no exact overlap with the 11 test sets. A 120-character prefix check found 6 matches in `val`, 4 in `test_id` and 1 in `agentic_eval_60`.

**Training.** 3 epochs, batch 32, encoder learning rate 3e-5, head learning rate 3e-4. The delta weight is 0.50, not 1.5.

**Result.** 96.67% exact and 97.78% safe on `multilingual_eval_90`, with every hard prompt on `high`.

**Limits.**

- Less safe than v7 on English agent traffic: 85% against 100% on `so_eval_60`, and 1 of 51 hard session steps under-routed.
- The OOD gate treats normal agent traffic as unusual. It flags 58.3% of `agentic_eval_60`, 66.0% of `live_agent_eval_50` and 78.6% of session steps. Keep it off for agent traffic.
- On noisy input, v8 reaches 95.0% safe only with that gate on. Without it, the score is 71.67%.

### v9a: ModernBERT with a longer window (rejected)

**Base.** `answerdotai/ModernBERT-base`, 1,024-token window.

**Data.** 75,561 rows: the v7 set plus 800 noisy English rows. One epoch.

**Result.** int8 quantization changed the model too much: mean probability difference 0.1095, about 10 times v7, and effort agreement 81.87%. Execution-mode accuracy fell from 95.0% in FP32 to 76.67% in int8. A session step took about 554 ms, 6 times v7.

**Note.** The first v9a report gives slightly different int8 numbers (for example 95.43% `test_id` quality) from the later shared comparison in the table above (95.29%).

### v9b: Qwen3-0.6B classifier (teacher only)

**Base.** `Qwen/Qwen3-0.6B` with LoRA rank 16, used as a classifier in one forward pass. It generates no text.

**Data.** A stratified sample of 17,997 rows from the v9a set. One epoch.

**Result.** The strongest agent-suite scores of the v9 pair: 95% safe on `agentic_eval_60` and 100% on `live_agent_eval_50`. Its OOD gate raised no false alarms on session steps.

**Limits.** 599.78 MB in int8 and about 1 second per session step on a CPU. It under-routed 2 of 51 hard session steps and scored 55.56% exact on multilingual prompts. It became a teacher for v10 to v11. No separate training report exists for v9b, so these facts come from its result files and training script.

### v10: distillation from three routers (rejected)

**Idea.** Put the strengths of v7, v8 and v9b into one multilingual-e5-small model.

**Data.** 82,719 rows: the v8 set plus 800 noisy English rows, minus 42 rows that overlapped test sets. 56,344 rows (68.1%) had soft labels from a teacher. Long agent rows had almost none.

**Training.** Ground-truth loss plus distillation (temperature 2.0, weight 0.45) and a penalty for sending hard rows to `low` (0.35).

**Result.** No hard session step was under-routed, and all multilingual prompts were safe. The model was too cautious: 20.95% of easy session steps went to `low`. Execution-mode accuracy fell to 83.33%.

### v10b: more teacher coverage (rejected)

**Changes.** v7 or v8 soft labels for every row, a stronger execution-mode loss, and a weaker hard-row penalty (0.22). v9b labels covered only 3,032 rows, because v9b was too slow to score the rest.

**Result.** Execution mode recovered to 93.33% and multilingual exact rose to 91.11%. The weaker penalty was a mistake: 30 of 51 hard session steps were under-routed. The 59.31% simulated savings come from that failure.

### v10c: full teacher coverage (rejected)

**Changes.** v9b labels for all agent rows (21,375 rows in total), a hard-row penalty of 0.40, and an added effort penalty.

**Result.** The best execution-mode accuracy, 98.33%, and only 1 hard session step under-routed. It sent 31 of 60 Stack Overflow prompts to `low`, so `so_eval_60` safety fell to 58.33%.

### v11: SQL data and a medium-row guard (rejected)

**Data.** 103,980 rows: the v10c set plus 21,261 text-to-SQL rows (14,273 from `gretelai/synthetic_text_to_sql` and 6,988 from Spider). The SQL rows have rule-based difficulty labels, not measured outcomes.

**Changes.** A penalty for sending medium Stack Overflow and agent rows to `low`.

**Result.** `so_eval_60` safety returned to 100%, and `test_id` quality was the highest at 98.23%. The difference from v7 is not significant (p = 0.100).

**Limits.** 8 of 51 hard session steps were under-routed, and `prod_30` fell to 80.00%. On 1,534 held-out BIRD SQL questions, v11 was 84.88% safe against 84.75% for v7 (p = 0.867). It under-routed 72.29% of the challenging ones.

## Limits that apply to every router

- Ranking prompts by difficulty on unseen benchmarks is close to chance in every version measured (AUROC about 0.4 to 0.6).
- Most agent, multilingual and session test sets are small and were written for this project. They are not logs of real users.
- Thresholds are tuned for int8 outputs with specific settings. A change of batch size shifts results slightly: v7 on `test_id` gives 97.16% quality with single prompts and 97.42% with padded batches.
- v10 to v11 were compared many times on the same test sets, so small differences between them can be noise.
