# Crucible experiments

[Test selection and review quality](verification.md)

[Measurements](RESULTS.md) · [日本語](README.ja.md) · [Data dictionary](DATA.md)

**What do you save when you give a worker less context?** Two small experiments isolate different choices. One selects narrower code context. The other changes what two workers see about each other. Neither compares end-to-end development with and without Crucible.

![Token changes across three studies](comparison.svg)

## Reproduce the arithmetic

From the repository root, with Node.js 24 or newer, no dependencies, model account or network access required:

```sh
npm run benchmarks
node benchmarks/report.mjs --check
node benchmarks/water-order.mjs
```

The first command rebuilds the Markdown tables from sanitized observations. Run the check alone to verify the committed tables before regenerating them. The last command reproduces the ordering mechanism in a four-cell fixture. The scripts do not regenerate the original model outputs. The application, prompts, transcripts and terrain files remain private.

## 1 · Selecting functions and tests

[Four generation/review pairs](data/focus.json) cover DSP parameter validation and strict asset URL matching. Both conditions received the same requirements and edit permissions. Focus supplied function and test starting locations to the context builder. We sent the resulting pack and task text to `gemini-4-neon-low` without tools in the order core A, core B, se B, se A. Each cell was sampled once.

We applied just the generated function to a separate copy. The original failed 16/20 and 10/27 targeted checks respectively. All four candidates passed their targeted checks and 201 existing tests. Separate same-model reviews blinded to condition accepted all four and rejected two unchanged controls. This was a CLI experiment, outside the full review workflow.

Input fell by 15,635 tokens. Generation plus review fell by 15,706. Generation time rose from 28.924 to 29.560 seconds. These are two task observations, with no reliable basis for a general speed or quality claim.

## 2 · Splitting a water-routing task

The same C# revision supplied two functions, depression processing (P) and drainage routing (D). All conditions received shared behavior, helper types and instructions.

| Condition | Workers | Knowledge of the other function |
|---|---:|---|
| A | 1 | Owns both functions |
| B | 2 parallel | Also sees the other initial implementation |
| C | 2 parallel | Shares contracts only, sees own implementation |

No live worker replies were exchanged. Compare B with C to isolate initial visibility. Comparing A with B also changes decomposition, duplicated context and concurrency. These were controlled prompts, not a guarantee that all workers in the product are sandboxed from reading other files.

| Series | Model | Records |
|---|---|---|
| 1 | gemini-pro-orchestrator-neon | [9 runs](data/water-1.json) |
| 2 | gemini-4-neon-low | [9 runs](data/water-2.json) |
| 3 | gemini-4-neon-low, same initial inputs as series 2 | [9 runs](data/water-3.json) |

Each series contains three rounds per condition. A first attempt at 1A in series 1 timed out after 300 seconds. Its unknown consumption is excluded and its completed retry is counted. Later series used a 600-second response limit. Model and timing differences confound comparisons across series.

Wall time runs from initial dispatch through the fixed checks. It excludes setup, contract design, terrain replays, separate regression checks, human review and integration. Tokens are reported usage, not a bill. Comparisons use the difference in sums divided by the B sum, never an average of rounded percentages.

### A reversal in one retry

In series 3, C initially used 166,307 tokens against B's 181,205. The D worker in 2C needed a 28,319-token follow-up. C finished at 194,626, or 7.4% above B. Pooling both Low series gives 358,948 vs 364,281, just 1.5% lower. Including retry work matters more than the headline from one series.

### Local success and downstream failure

The final 27 candidates passed 16 depression checks, 16 routing checks and 15 combined checks, plus terrain seeds 1001 and 2026. Checks share fixtures. Each series also tested all six ordered cross-round P/D combinations from C against these checks and terrain fixtures. These swaps are not 18 more model trials.

The unchanged baseline passed 39/39 existing regression tests. All 27 final candidates passed 38/39. The same mass-conservation test failed every time. No candidate was accepted for production. These are correlated observations on one task.

In a diagnostic replay of series 1 candidate 1B, two equal-height transfers reached cells that had already been processed. The measured unpropagated flows were 0.0003918502 and 0.0083395102 m³/s, exactly the residual of 0.0087313604 m³/s within rounding. The closed-lake fixture reported 7.864% error. [Run the minimal example](water-order.mjs) to see why sorting equal heights by cell index can lose delivery. The example uses only those two transfers and cannot reproduce the full lake's percentage, open-lake overflow or real-terrain behavior.

## Design a follow-up

Freeze an independent regression set before writing model prompts. Record every timeout and retry, randomize condition order, log cache behavior, and measure time to an accepted patch including human intervention. Use multiple unrelated projects before estimating a typical saving.
