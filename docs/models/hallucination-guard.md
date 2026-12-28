# Hallucination guard models (v1, v1r and v2)

The guard looks for claims in an agent's output that its context does not support. It reads only text: the request, the context, the tool results and the answer. It does not need the internal scores of the language model.

**Status: experimental. No version is ready for production.** On real model answers, the best version finds about 13% of hallucinations when it wrongly flags about 3% of correct answers.

## Three versions, two tasks

|                | v1                     | v1r                                     | v2                                                   |
| -------------- | ---------------------- | --------------------------------------- | ---------------------------------------------------- |
| Task           | Agent steps with tools | Answers that must match a given context | Both: v1 for steps, a cascade for answers            |
| Model          | Logistic regression    | LightGBM                                | v1r, then an NLI cross-encoder and a logistic fusion |
| Input features | 52                     | 35                                      | 35, plus 16 NLI values                               |
| Output         | 5 classes              | Risk score                              | Risk score                                           |
| Training data  | Synthetic steps        | Real model answers                      | v1r is frozen, fusion fitted on validation           |
| Main file      | 3.09 KB                | 2,424.14 KB                             | 164.51 MB for the NLI model                          |

## v1: structural checks for agent steps

### How it works

v1 compares an agent step with the files, symbols, tool schemas and earlier outputs of the session. Its features cover unknown paths and identifiers, invalid tool arguments, claims that contradict the last tool result, and repeated failing calls.

It returns one of 5 classes: `GROUNDED_OK`, `FABRICATED_ENTITY`, `TOOL_SCHEMA_ARG_HALLUCINATION`, `TOOL_OUTPUT_CONTRADICTION` or `STUCK_RETRY_LOOP`. The risk score is 1 minus the `GROUNDED_OK` probability.

### Training

The data is 2,619 synthetic steps in 360 sessions, in English, Russian, Romanian and Spanish. The split by session is 216 train, 72 validation and 72 test. A label check before training corrected 138 steps.

Rules, logistic regression, LightGBM and a small neural network were compared on validation. Logistic regression won by a tiny margin.

### Results

| Test                                        |  AUROC |
| ------------------------------------------- | -----: |
| Synthetic test, 528 steps                   | 0.9997 |
| Real answers, 5,101 examples, no retraining | 0.5269 |

The first number shows that the feature code works on template data. Plain rules already reach a macro-F1 of 0.9648 there, against 0.9892 for v1. The second number is close to guessing. **Do not quote 0.9997 as real accuracy.**

v1 takes 1.02 ms per step at p50 on 1 thread.

## v1r: grounding score for real answers

### How it works

v1r measures how much of the answer the context covers: words, identifiers, paths, numbers and phrases, overall and per sentence. LightGBM turns 35 such values into a risk score.

### Training

v1r uses the official splits of `KRLabsOrg/lettucedetect-code-hallucination` (CC-BY-4.0), which contains real model answers with marked hallucinations: 66,368 train, 2,816 validation and 5,101 test. Of the test answers, 2,556 contain a hallucination.

Four LightGBM sizes and a logistic regression were compared on validation. The best LightGBM reached a validation AUROC of 0.6951.

### Results

Test AUROC is 0.6895, against 0.5927 for the best single feature. It takes 5.94 ms at p50 on 1 thread.

## v2: cascade with a language-inference model

### How it works

For agent steps, v2 uses v1 unchanged. For answers, it runs two stages:

1. Compute the v1r score. At or below 0.4855 or at or above 0.7745, return it.
2. Otherwise, take up to 4 prose sentences from the answer. Pair each one with the context window that shares the most words with it.
3. Score the pairs with `cross-encoder/nli-deberta-v3-small` in int8. The model estimates whether the context supports each sentence.
4. Combine the v1r score and the 16 NLI values in a logistic regression.

About 60% of answers reach the second stage.

### Training

The NLI model was used as published, not fine-tuned. The fusion and the score band were fitted on the 2,816 validation answers. The validation scores of the fusion are therefore optimistic.

## Results on real answers

LettuceDetect-code test split, 5,101 answers.

| Model             | AUROC (95% CI)                | Test false positive rate / recall in the strict mode |
| ----------------- | ----------------------------- | ---------------------------------------------------- |
| v1, no retraining | 0.5269 (0.5110 to 0.5422)     | not reported                                         |
| v1r               | 0.6895 (0.6753 to 0.7041)     | 2.83% / 12.05%                                       |
| NLI model alone   | 0.5833 (0.5681 to 0.5985)     | 3.69% / 5.63%                                        |
| **v2 cascade**    | **0.6985 (0.6842 to 0.7127)** | **3.42% / 12.68%**                                   |

The strict mode sets the threshold for at most 3% false positives on validation.

The gain of v2 over v1r is +0.0090 AUROC (95% CI +0.0037 to +0.0142, DeLong p = 0.00092). It is statistically significant and too small to matter in practice. On test, recall at a 3% false positive rate is slightly lower for v2 (11.62%) than for v1r (12.25%).

| Speed on the answer task, p50 | 1 thread | 4 threads |
| ----------------------------- | -------: | --------: |
| First stage                   |  8.08 ms |   7.73 ms |
| v2 cascade                    | 231.0 ms |  165.6 ms |

### Tool-call check

A derived test from BFCL v3 compared simple checks with the NLI model. The wrong calls were constructed, not produced by a language model.

| Problem                       | Best simple check              | AUROC | NLI DeBERTa AUROC |
| ----------------------------- | ------------------------------ | ----: | ----------------: |
| Unrelated tool                | Word overlap                   | 0.952 |             0.566 |
| Wrong argument value          | Value not found in the request | 0.743 |             0.489 |
| Unknown tool or argument name | Schema validation              | 1.000 |             0.600 |

For tool calls, deterministic checks are cheaper and better than the NLI model.

## Limits

- The strict mode misses almost 9 of 10 hallucinations. The balanced threshold wrongly flags about 76% of correct answers with v1r.
- Contradictions are hard to find: AUROC 0.6383 for v2 on the code-agent part.
- int8 changes the NLI model. On 636 long pairs, the top class matched FP32 in only 72.6% of cases.
- The schema and retry-loop classes of v1 were never tested on real agent traces.
- The guard is not integrated in the [current code](./README.md#integration-status).
