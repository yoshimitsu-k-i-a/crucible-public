# Verification and qualitative review

## Reproduce selection without running tests

Run the following from the source checkout after installing development dependencies.

~~~sh
node scripts/run-tests.mjs --changed tests/execution/workers/fixtures/meshy.json --dry-run --json
node scripts/run-tests.mjs --changed src/types.ts --dry-run --json
~~~

The first plan selects the project worker tests if the registered reader is still present. The second covers the full suite because shared types affect the verification surface. Unmapped inputs conservatively select the full suite. Overlapping impact counts must not be added.

## Measure both layers

~~~sh
npm run build
node scripts/run-tests.mjs --layer unit --full
node scripts/run-tests.mjs --layer integration --full
node scripts/test-inventory.mjs
~~~

Use a clean, unchanged checkout. The inventory compares the recorded revision and working-tree digest across profiles. It includes case outcomes, elapsed time per layer, files without measurements and potential implementation mirrors in the current source. These are inspection leads. A title scan cannot prove test semantics. An assertion that checks generated output can be valid even if a text scan flags it.

For comparisons, keep the machine, concurrency, revision and background load fixed. Record cold and warm runs separately. Summing per-file durations overstates wall time under parallel execution. The two inventory timings exclude build, type checking, browser checks and model latency.

## Optional model calibration

After building and configuring the local Antigravity runner, opt in with:

~~~sh
node scripts/qualitative-benchmark.mjs --live gemini-4-neon-low
~~~

This invokes an external model twice and may cost money. Seven synthetic communication decisions appear in both orders, with one tie control. The runner receives the questions in separate sessions without the answer key. Inspect individual explanations as well as agreement and order stability. The authored preferences are not independent human ratings. This small exercise does not estimate defect detection, replace executable checks, or grant merge approval.
