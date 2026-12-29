# Rubric: Core Review

Core architectural and verification invariants for Crucible changes across `src/`, `scripts/`, and `tests/`.

- [blocking] `core-review.worktree-isolation` | All code edits stay inside the isolated Git worktree and within WriteGuard allowed paths and protected-path rules.
- [blocking] `core-review.atomic-state` | Use SQLite (.crucible-runtime/crucible.db) for runtime state and writeFileAtomic for durable files without schema bypass.
- [blocking] `core-review.windows-safety` | Normalize paths with normalizeWinPath, set windowsHide: true on child processes, and avoid POSIX-only shell syntax.
- [blocking] `core-review.loopback-security` | Keep zero external runtime dependencies and bind any local HTTP or IPC listeners strictly to loopback 127.0.0.1 (never 0.0.0.0).
- [blocking] `core-review.safe-path-slug` | Validate all user or config relative paths and task slugs via assertSafeRelPath and assertSafeSlug before filesystem use.
- [blocking] `core-review.test-discipline` | Test observable behavior and invariants in existing domain test files using shared git fixtures instead of raw git init or mirror assertions.
- [blocking] `core-review.truthful-failure-diagnostics` | Incomplete/failed summaries and alerts must surface the actual error or unevaluable reason (never fallback `APPROVE`) and keep actionable `stderr`/cause text visible within log/UI truncation budgets.
- [blocking] `core-review.producer-consumer-parity` | Verify coupled producer/consumer pairs (budget vs. transport ceiling, writer vs. reader, permission config vs. called tools) share a single source of truth with no self-contradiction.
- [blocking] `core-review.external-boundary-proof` | Flag diffs that modify external CLI flags, headless permissions, or process protocols while providing only mocked spawn tests with no real-binary contract verification.
- [blocking] `core-review.scalable-lossless-aggregation` | Oversized multi-file or multi-language payloads must partition losslessly (or fail closed) and preserve every blocking finding/error across Map-Reduce or parallel aggregation.
- [blocking] `core-review.state-scoped-retry-budgets` | Retry/triage/circuit-breaker limits must reset when candidate state or failure category changes and run at most once per shared batch/aggregate per tick.
- [blocking] `core-review.actionable-proactive-escalation` | Non-convergent or capped autonomous flows must proactively escalate with root cause, affected tasks, and concrete options (never silent stalls or cause-less "attempts exhausted" notices) and re-notify on new occurrences.
- [blocking] `core-review.evidence-based-timeouts` | Long-running subprocesses, inspections, and tool invocations must distinguish active work from stalls via observable liveness/progress signals (output, tool events, or process-tree CPU activity) plus loop detection and a hard safety cap—never arbitrary short fixed wall-clock cutoffs or unguarded synchronous RPC ceilings that prematurely kill healthy work.
- [advisory] `core-review.anti-second-system` | Keep diffs focused and small (observational `maxTaskNetLines: 0`) and reuse existing helpers instead of introducing duplicate parallel subsystems.
