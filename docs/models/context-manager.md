# Context manager models (v1 to v3)

A long agent session fills the context window. That costs more per turn, can cross a long-context price limit, and lowers answer quality. The context manager decides after each turn whether to keep the context, compact it, or drop stale parts.

**Use v2.** It is a small LightGBM model. All cost and quality results on this page are **offline simulations** with no real API calls and no money spent.

## How it works

| Item                      | v1                   | v2                           | v3                               |
| ------------------------- | -------------------- | ---------------------------- | -------------------------------- |
| Model                     | LightGBM             | LightGBM, depth 4, 15 leaves | LightGBM, depth 4                |
| Input features            | 18                   | 36                           | 49                               |
| Actions                   | keep, compact, reset | keep, compact, reset         | keep, 3 levels of compact, reset |
| Compact / reset threshold | 0.40 / 0.90          | 0.38 / 0.65                  | 0.30 / 0.50                      |
| ONNX size                 | 1,425.91 KB          | 535.22 KB                    | 957.56 KB                        |
| ONNX p50 on 1 thread      | 0.0346 ms            | 0.0239 ms                    | 0.0437 ms                        |

### Input

The model sees numbers, not the conversation text. Every feature uses only the current and past turns.

- **v1 features:** context size, distance to the 200K limit, growth rate, share of tool output, topic shift, stale share, repeated failures, cache state and router tier.
- **Added in v2:** 6 features for semantic drift and repetition, and 12 for the payback of a compaction and the structure of the history. The drift features use a TF-IDF and SVD encoder fitted on training text only.
- **Added in v3:** 13 clutter features, such as old tool dumps, resolved errors and superseded turns.

### Output and decision

The model returns a probability for `KEEP`, `COMPACT` and `RESET_STALE`. v2 applies them in this order:

1. Choose `RESET_STALE` if its probability is at least 0.65 and not lower than the `COMPACT` probability.
2. Otherwise choose `COMPACT` if its probability is at least 0.38.
3. Otherwise choose `KEEP`.

In v2, the model alone takes 0.0239 ms. Feature extraction from raw text raises the total to about 0.84 ms per turn.

## Training data

All versions use the same 306 sessions, split by session so that no session is in two sets.

| Split      | Sessions | Turns or rows |
| ---------- | -------: | ------------: |
| Train      |      182 |         9,710 |
| Validation |       62 |         2,010 |
| Test       |       62 |         2,067 |

The training rows include extra "drifted" passes that bring sessions close to the 200K limit.

The sessions come from four constructed sets: 30 IDE sessions, 36 sessions with growing complexity, 40 long-context sessions and 200 generated sessions. **None of them are logs of real users.** Some internal files call the first two sets "real", but scripts in the project build them.

**Labels.** For each turn, a simulator tries the actions and looks 16 turns ahead. The label is the action with the lowest simulated cost plus a quality penalty. The model never sees those future turns.

## Training procedure

Everything ran on a CPU.

1. Fit logistic regression, a small neural network and LightGBM on the training split. v3 compared two LightGBM sizes and a neural network.
2. Tune the thresholds and choose the winner on the validation split.
3. Run the winner once on the test split.

v2 gives near-limit drifted rows a weight of 1.50 and other drifted rows 0.05. This corrected a skew in the v1 training data. LightGBM won in all three versions.

## Results on the test split

62 sessions, 2,067 turns.

| Metric                |     v1 |     **v2** |     v3 |
| --------------------- | -----: | ---------: | -----: |
| Macro-F1              | 0.8184 | **0.8509** | 0.7264 |
| `COMPACT` F1          | 0.6549 | **0.6988** | 0.5150 |
| `RESET_STALE` F1      | 0.9672 | **0.9841** | 0.8657 |
| Simulated quality     | 0.9413 | **0.9419** | 0.9338 |
| 200K-limit crossings  |      0 |      **0** |      0 |
| False resets          |      0 |      **0** |      0 |
| Premature compactions |      2 |      **0** |      0 |

The Macro-F1 gain of v2 over v1 is +0.0325 (95% CI +0.0163 to +0.0487, p = 0.0002). v3 predicts 5 classes, collapsed here to 3 and scored against the v2 labels. Against its own labels it scores 0.8151.

### Simulated cost of the 62 test sessions, in USD

| Price table and cache lifetime | No management | Fixed 176K/190K rule |     v1 |     **v2** |       v3 |
| ------------------------------ | ------------: | -------------------: | -----: | ---------: | -------: |
| Standard, 5 minutes            |      1,895.10 |               767.24 | 634.09 | **631.37** |   815.41 |
| Standard, 1 hour               |      2,177.13 |               956.26 | 819.87 | **806.96** | 1,021.08 |
| Compressed, 5 minutes          |        756.55 |               327.08 | 286.01 | **286.66** |   380.44 |
| Compressed, 1 hour             |        874.48 |               407.89 | 367.77 | **365.20** |   474.85 |

Under the first price table, v2 costs 17.71% less than the fixed rule (95% CI 14.46% to 21.54%) and 66.68% less than no management.

v2 and v1 cost almost the same: the 0.43% difference is not significant (p = 0.666). Choose v2 for better decisions, no premature compactions and a smaller file.

## Why v3 was rejected

v3 tried to choose how hard to compact. It cost 29.15% more than v2 under the standard 5-minute prices.

- Its strongest compaction keeps 27% of the history. The fixed compaction in v1 and v2 keeps about 15%.
- It almost never used the lighter levels: 2 light, 1 medium and 722 aggressive actions on the test split.
- The clutter features added nothing on validation: Macro-F1 0.8198 with them, 0.8197 without.

## Limits

- No version was tested on real agent traffic or with real summaries. Quality comes from a formula, not from graded answers.
- The simulator creates both the labels and the test costs. The model learns the simulator's view of the world.
- One v2 feature, `is_reset_safe_flag`, encodes the rule for a safe reset and carries 42.12% of the total feature gain. That helps explain the high `RESET_STALE` score.
- On the 5 test sessions from the IDE set, v2 saved nothing compared with the fixed rule.
- The [current code](./README.md#integration-status) uses an earlier rule-based policy, not this model.

## Artifact check

The v2 ONNX file has SHA-256 `281fa1be0b61e08c3a6116349e7bd389cd6bfb07c04b29362d16c5182c8afed6`. It matches the original LightGBM model with a maximum difference of 1.79e-7 and the same top class on all test turns.
