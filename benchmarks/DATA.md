# Observation schema

Files are UTF-8 JSON. Times use milliseconds unless explicitly labeled seconds. Counts are provider-reported tokens, including reasoning where reported. IDs are local to each series. Source identities, absolute paths, timestamps, traces, prompts and generated code are excluded.

## focus.json

- `model` identifies the model used for implementation and review.
- `rows` follows execution order. `core` is DSP validation and `se` is URL matching. A uses standard context and B uses Focus.
- `bytes` and `pack` describe pack bytes and the local token estimate. Use `input` for measured input and `total` for generation usage. `ms` measures generation.
- `build` and `testBuild` are exit codes. `checks` and `failed` describe targeted checks. `regression` holds existing test counts.
- `review`, `reviewMs`, `reviewInput` and `reviewTotal` describe a separate review. Add total and reviewTotal once.
- `baselineFailures` follows DSP then URL order. `negativeReview` records whether unchanged proposals were accepted.

## water-*.json

- `runs` follows execution order. Each ID is round then condition. `first` indicates first attempt success on local checks. `score` counts final local passes out of 47.
- `elapsedMs` measures wall time through fixed checks. `totalTokens` includes all recorded responses, including retries. `totalInputTokens` plus `outputTokens` equals totalTokens.
- `phases` records each response by role with its input, output and total tokens. First draft includes one PD response in A and one P and one D in B/C. Remaining phases are retries.
- `terrain` holds pass flags for the two terrain replays. `regression` counts existing tests and identifies failures.
- `swaps` records the originating P and D runs, fixed result and counts, and terrain results keyed by seed. Swaps do not add generation tokens.
