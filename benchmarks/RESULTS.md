# Recorded measurements

Generated with `npm run benchmarks`. Negative changes mean lower usage.

## Context selection · two tasks combined

| Input mode | Generation input | Generation and review | Generation seconds |
|---|---:|---:|---:|
Standard | 68747 | 114334 | 28.924
Focus | 53112 | 98628 | 29.56

Input change -22.7%, including output and review -13.7%.

## Water routing · three runs per condition

| Series | Condition | First pass | Initial tokens | Retry | Total | Mean seconds | C vs B |
|---|---|---:|---:|---:|---:|---:|---:|
1 | A | 3/3 | 224483 | 0 | 224483 | 334.3 | —
1 | B | 3/3 | 367173 | 0 | 367173 | 279.6 | —
1 | C | 3/3 | 347860 | 0 | 347860 | 269.4 | -5.3%
2 | A | 3/3 | 109456 | 0 | 109456 | 95.0 | —
2 | B | 3/3 | 183076 | 0 | 183076 | 62.8 | —
2 | C | 3/3 | 164322 | 0 | 164322 | 63.8 | -10.2%
3 | A | 3/3 | 105944 | 0 | 105944 | 85.7 | —
3 | B | 3/3 | 181205 | 0 | 181205 | 63.1 | —
3 | C | 2/3 | 166307 | 28319 | 194626 | 76.8 | 7.4%

Pooled Low series (2 and 3), C vs B: -1.5%.

27/27 final candidates passed 47 local checks and both terrain fixtures. 0/27 passed all 39 regression checks. 18/18 cross-run pairings passed local and terrain checks only.
