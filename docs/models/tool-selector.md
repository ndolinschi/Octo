# Tool selector models (v1 and v2)

Agents can have dozens of tools, and every tool schema costs tokens on every turn. The tool selector starts with a small core set and adds other tools when a turn seems to need them.

**Use v1, as a prototype.** It misses 7.63% of required tools on the test split, against a target of 1% to 2%. All cost results are **offline simulations**. No API calls were made and no money was spent.

## Why tools are only added

Providers cache the start of a prompt. Tool definitions sit near the start, so a change there forces the provider to process the later text again. The selector follows two rules:

- Never remove a tool once it is in the session.
- Add new schemas after the conversation history, so the cached part does not change.

## How it works

### Input

- The current user message and the previous one.
- The turn number and message length.
- A fixed catalog of 54 tools in 9 groups.

### Model

| Part            | v1                                                    | v2                                        |
| --------------- | ----------------------------------------------------- | ----------------------------------------- |
| Word features   | TF-IDF on words and characters, reduced to 192 values | Same block as v1                          |
| Text embeddings | all-MiniLM-L6-v2, int8                                | multilingual-e5-small, int8               |
| Other inputs    | Similarity of each message to each tool description   | None in the winning version               |
| Output heads    | One linear layer for tools and groups                 | Same, plus a separate "needs a tool" head |
| Head size       | 171.1 KB                                              | 238.9 KB plus 2.8 KB                      |
| Thresholds      | tool 0.17, group 0.98                                 | tool 0.20, group 1.01 (off), need 0.02    |

### Decision

1. Compute a probability for each tool and each group.
2. Add every tool at or above the tool threshold.
3. In v1, also add all tools of a group at or above the group threshold.
4. Keep the core tools and everything added earlier.

In v2, nothing is added when the "needs a tool" probability is below 0.02.

If the agent needs a tool that is not loaded, the simulation charges one extra round trip and then loads it.

## Training data

The benchmark is **synthetic and generated from templates**. It has 376 sessions and 3,369 turns.

| Split                             | Sessions | Turns |
| --------------------------------- | -------: | ----: |
| Train                             |      176 | 1,716 |
| Validation                        |       72 |   709 |
| Test                              |       88 |   739 |
| No-tool conversations (test only) |       40 |   205 |

There are 8 types of work, including coding, Git, databases, incidents, research and mixed Russian and English. Test sessions use templates and phrases that do not occur in training.

## Training procedure

Everything ran on a CPU.

- **v1:** linear heads trained on the features above. Three designs were compared on validation data and on a paraphrased copy of it. The hybrid of word features and MiniLM won because it gave the lowest simulated cost at equal recall.
- **v2:** trained on the original text, paraphrases and "stress" rewrites. A design had to reach 99% recall on all three validation views. The cheapest one that did was chosen.

## Results on the test split

New tools are placed after the history. Cost is for all 88 sessions, with a 5-minute cache.

| Policy                                    | Recall of required tools | Schema tokens per turn | False additions, no-tool chats | Simulated cost |
| ----------------------------------------- | -----------------------: | ---------------------: | -----------------------------: | -------------: |
| All tools, always                         |                  100.00% |                 14,612 |                          19.5% |        $35.740 |
| New top tools each turn, old ones removed |                   78.02% |                  2,008 |                           6.8% |        $20.710 |
| Core tools plus a keyword rule            |                   92.82% |                  4,250 |                          14.6% |        $19.486 |
| **v1**                                    |               **92.37%** |              **3,288** |                      **24.9%** |    **$17.866** |
| v2                                        |                   82.90% |      not in the report |                          44.4% |        $17.321 |
| Perfect selector                          |                  100.00% |                  2,327 |                           0.0% |        $16.172 |

- v1 costs 50.01% less than loading every tool (95% CI 48.61% to 51.39%) and 8.31% less than the keyword rule.
- The keyword rule finds slightly more of the required tools than v1 and makes fewer false additions. v1's advantage over it is cost, not accuracy.
- v1 and v2 never changed the cached prefix in this placement. If tools go into the system prompt instead, v1 breaks it on 120 of 651 later turns.

| Speed                            |       v1 |       v2 |
| -------------------------------- | -------: | -------: |
| Text to decision, 1 thread, p50  | 10.30 ms | 33.63 ms |
| Text to decision, 4 threads, p50 |  8.03 ms | 47.84 ms |

The v2 timing was taken on a busy machine and encodes two messages in one batch. The two separate encodes that the v2 runtime needs took 35.18 ms on 1 thread.

## Why v2 was rejected

- Recall fell by 9.47 points against v1 (p = 2.98e-6). On validation it was 99.5%, so validation did not predict the test wording.
- It added unneeded tools on 44.4% of no-tool turns, against 24.9% for v1 and a target of 5%.
- It was about 3 times slower on 1 thread.
- Its 3.05% lower simulated cost does not make up for the missed tools.

v2 was better on Russian turns: 70.0% recall against 60.0% for v1, on only 40 required tools.

### External checks for v2

| Benchmark                      | Queries | Result                                                |
| ------------------------------ | ------: | ----------------------------------------------------- |
| Toucan, held-out               |   5,704 | Recall@5 0.887, Recall@10 0.970                       |
| MCP-Atlas                      |     366 | Recall@5 0.280, against 0.301 for the v1 text encoder |
| ToolRet, instruction and query |   5,376 | Recall@5 0.266, Recall@10 0.326                       |

These checks test the text encoder's ranking of tools. They do not test the full add-only policy.

## Limits

- Recall on new wording is below target. v1 missed 50 of 655 required tools, although it found 99.83% on validation.
- v1's text encoder is English only. Recall is 73.4% on the mixed Russian and English sessions and 60.0% on turns written in Russian.
- The models know one fixed catalog. A new tool needs a new description embedding and new training.
- The data is synthetic. No version was tested on real agent sessions.
- v1 is not integrated in the [current code](./README.md#integration-status).

## Artifact check

The v1 ONNX head has SHA-256 `77241f0597bc406878c8c21f913e0f13e0ebeb4acd8653f0aa480f3ad75f5a26`. Its decisions match the original model on all 3,369 turns. It also needs the fitted text features (29.4 MB), the MiniLM encoder (22.5 MB) and the tool description embeddings.
