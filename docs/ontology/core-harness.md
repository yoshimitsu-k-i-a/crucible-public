# Ontology: Core Verification Harness

- **Status:** active
- **AppliesTo:** src/**, scripts/**, tests/orchestration/**, tests/execution/**, tests/governance/**, tests/verification/**, tests/intelligence/**, tests/observability/**, tests/infrastructure/**, tests/cli/**, tests/helpers/**
- **Rubrics:** core-review.*

## Responsibility

Maintain deterministic verification, isolated worktree execution, transactional runtime state, protocol governance, and independent single-model quality evaluation so changes can be merged safely or canceled cheaply.

## Subscopes

- `orchestration` | Orchestration | -
- `orchestration-queue` | orchestration / queue | `src/orchestration/queue/**`, `tests/orchestration/queue/**` | parent: orchestration
- `orchestration-dispatch` | orchestration / dispatch | `src/orchestration/dispatch/**`, `tests/orchestration/dispatch/**` | parent: orchestration
- `orchestration-triage` | orchestration / triage | `src/orchestration/triage/**`, `tests/orchestration/triage/**` | parent: orchestration
- `orchestration-integration` | orchestration / integration | `src/orchestration/integration/**`, `tests/orchestration/integration/**` | parent: orchestration
- `execution` | Execution | -
- `execution-forge` | execution / forge | `src/execution/forge/**`, `tests/execution/forge/**` | parent: execution
- `execution-worktree` | execution / worktree | `src/execution/worktree/**`, `tests/execution/worktree/**` | parent: execution
- `execution-workers` | execution / workers | `src/execution/workers/**`, `tests/execution/workers/**` | parent: execution
- `runners` | execution / runners | `src/execution/runners/**`, `tests/execution/runners/**` | parent: execution
- `governance` | Governance | -
- `governance-ontology` | governance / ontology | `src/governance/ontology/**`, `tests/governance/ontology/**` | parent: governance
- `governance-scope` | governance / scope | `src/governance/scope/**`, `tests/governance/scope/**` | parent: governance
- `governance-protocol` | governance / protocol | `src/governance/protocol/**`, `tests/governance/protocol/**` | parent: governance
- `governance-write-guard` | governance / write-guard | `src/governance/write-guard/**`, `tests/governance/write-guard/**` | parent: governance
- `verification` | Verification | -
- `verification-visual` | verification / visual | `src/verification/visual/**`, `tests/verification/visual/**` | parent: verification
- `verification-blind` | verification / blind | `src/verification/blind/**`, `tests/verification/blind/**` | parent: verification
- `verification-review` | verification / review | `src/verification/review/**`, `tests/verification/review/**` | parent: verification
- `verification-evidence` | verification / evidence | `src/verification/evidence/**`, `tests/verification/evidence/**` | parent: verification
- `intelligence` | Intelligence | -
- `intelligence-indexing` | intelligence / indexing | `src/intelligence/indexing/**`, `tests/intelligence/indexing/**` | parent: intelligence
- `intelligence-context` | intelligence / context | `src/intelligence/context/**`, `tests/intelligence/context/**` | parent: intelligence
- `intelligence-knowledge` | intelligence / knowledge | `src/intelligence/knowledge/**`, `tests/intelligence/knowledge/**` | parent: intelligence
- `observability` | Observability | -
- `observability-telemetry` | observability / telemetry | `src/observability/telemetry/**`, `tests/observability/telemetry/**` | parent: observability
- `cost-ledger` | observability / cost | `src/observability/cost/**`, `tests/observability/cost/**` | parent: observability
- `observability-monitor` | observability / monitor | `src/observability/monitor/**`, `tests/observability/monitor/**` | parent: observability
- `observability-health` | observability / health | `src/observability/health/**`, `tests/observability/health/**` | parent: observability
- `infrastructure` | Infrastructure | -
- `infrastructure-database` | infrastructure / database | `src/infrastructure/database/**`, `tests/infrastructure/database/**` | parent: infrastructure
- `infrastructure-environment` | infrastructure / environment | `src/infrastructure/environment/**`, `tests/infrastructure/environment/**` | parent: infrastructure
- `cli` | CLI entry and views | `src/cli.ts`, `src/cli/**`, `tests/cli/**`
- `contracts` | Shared configuration and types | `src/config.ts`, `src/types.ts`
- `tooling` | Test harness and scripts | `scripts/**`, `tests/helpers/**`

## Public Contracts

- `work-order-lifecycle` | Accept logical work orders, assign isolated execution scopes, enforce revision pinning, and invalidate stale approvals when requirements or contracts change.
- `verification-receipt` | Emit structured verification coverage and pass/fail/unavailable outcomes without hiding partial checks or failures behind green statuses.
- `quality-verdict-and-alerts` | Report independent requirement conformance, product-coherence alerts, and approval verdicts tied to exact work order revision, baseline, and candidate state.
- `integration-gate` | Merge only approved work orders whose baseline, verification, dependencies, and governance approvals are satisfied.

## Product Invariants

- [blocking] `core-harness.product-no-stale-merge` | A change evaluated against an outdated work order revision or baseline must never be merged automatically.
- [blocking] `core-harness.product-orchestrator-blindness` | Product-level projections and escalations must convey domain responsibilities, contracts, and impacts without exposing internal file layouts or raw source fragments.
- [blocking] `core-harness.product-governance-human-gate` | Changes affecting governance boundaries, product invariants, or acceptance rules require explicit human approval before integration.

## Concepts

- `worktree-worker` | Isolated Git worktree under `.crucible-runtime/worktrees/<slug>` where a worker (paired with optional read-only Scout) edits code under WriteGuard constraints.
- `atomic-state` | Runtime state, telemetry (`execution_spans`), and machine-accumulated ontology playbook lessons stored in `.crucible-runtime/crucible.db` (`node:sqlite`), with durable files written via `writeFileAtomic`.
- `spec-contract` | Task specification in `specs/<slug>.md` scoping <= 5 core files, target symbols, and test targets before `crucible run` runs.
- `protected-scope` | Governance paths (`docs/ontology/**`, `docs/rubrics/**`, `crucible.config.json`) guarded from unapproved worker edits.
- `review-audit` | Single-model independent review (`audit` default scoped to Ontology+Spec, optional `--zero-context` escalation) paired with bounded autonomous Tier 2 Coordinator triage.

## Invariants

- [blocking] `core-harness.worktree-isolation` | All worker edits remain inside `.crucible-runtime/worktrees/<slug>` and obey WriteGuard allowed and protected-path rules.
- [blocking] `core-harness.atomic-sqlite-state` | Persist runtime state and execution lessons in `.crucible-runtime/crucible.db` and durable records via `writeFileAtomic` without schema bypass.
- [blocking] `core-harness.windows-process-safety` | Normalize paths with `normalizeWinPath`, set `windowsHide: true` on child processes, and avoid POSIX-only shell syntax.
- [blocking] `core-harness.safe-path-validation` | Validate all repo-relative paths and task slugs via `assertSafeRelPath` and `assertSafeSlug` before filesystem access.
- [blocking] `core-harness.loopback-only-server` | Keep zero external runtime dependencies and bind any local HTTP or IPC listeners strictly to `127.0.0.1` (never `0.0.0.0`).
- [blocking] `core-harness.structured-gate-receipt-coverage` | Qualify verification readiness and merge eligibility from structured `GateReceipt` execution-coverage fields (candidate, base, contract, verification inputs, applicable steps, and justified disjoint reuse), never fragile skip-message strings or unverified fast-tier fallbacks.
- [blocking] `core-harness.fail-closed-scope-discovery` | Never coerce failed Git changed-file or deleted-file discovery into an empty verified scope that lets WriteGuard, conditional builds, E2E, or scoped tests report a clean skip; unknown scope must fail closed or trigger full fallback.
- [blocking] `core-harness.consistent-governance-and-safe-rollback` | Enforce consistent authorization and verification-surface invalidation across run, direct verify, and merge (including configured ontology/rubric paths, `scripts/run-tests.mjs`, and subpackage manifests) with observable restore errors; pin merges to the verified SHA, preserve unrelated dirty root files on rollback, and commit only task-owned outputs.
- [blocking] `core-harness.consensus-and-affirmative-cache` | Admit eval-cache entries only after computing an affirmative complete final verdict with non-empty identity hashes including resolved rubric and ontology checks; invalidate stale approvals whenever the candidate, baseline, or contract changes.
- [blocking] `core-harness.evidence-classification-and-blackbox-isolation` | Separate `pass`, `fail`, `unavailable`, `partial`, and evaluator `error` states across E2E, reports, and review (never mapping partial/corrupt evidence to pass, evaluator errors to `postMergeRegression`, or incomplete `canMerge=false` trials to a fallback `APPROVE` failure summary; keep leading diagnostic `stderr`/error details ahead of UI/log truncation limits); run generated black-box tests in isolated owned paths honoring non-zero exit codes.
- [blocking] `core-harness.transactional-sqlite-and-ownership-locks` | Treat SQLite as the single transactional runtime authority without routine status-mirror resurrection, destructive pre-validation DB rebuild, or unlocked cross-process JSON read-modify-write; reclaim stale locks only while verifying the observed stale owner still holds the lock, never age-evicting live PIDs.
- [blocking] `core-harness.canonical-cleanup-and-worker-quiescence` | Verify canonical realpath containment and ownership before traversing or deleting worktrees and generated files; base abort/cancel on structured worker registrations (never note-scraped PIDs) and verified termination/quiescence outcomes rather than unconditional success.
- [blocking] `core-harness.literal-args-and-descendant-cleanup` | Preserve literal argument semantics across Windows CLI launchers without forwarding unguarded shell metacharacters through `cmd.exe`, and terminate owned descendant process trees (or explicitly surface incomplete cleanup) on cancel or timeout.
- [blocking] `core-harness.producer-consumer-contract-parity` | Derive coupled producer budgets/formats and consumer gates/ceilings (e.g., audit bundle size vs. provider transport max bytes, state writers vs. logical projections, headless permission rules vs. required toolsets) from one shared source of truth so upstream cannot emit inputs that downstream deterministically rejects.
- [blocking] `core-harness.external-boundary-real-contract` | Changes to external CLI flags, permission/sandbox settings, or subprocess protocols (`agy`, `codex`, `claude`, `git`) must not rely solely on mocked spawn tests; require a minimal real-binary contract check or an explicit unverified-boundary disclosure.
- [blocking] `core-harness.lossless-partitioning-and-conservative-aggregation` | Partition oversized review/evaluation payloads losslessly across all languages (or fail closed when unpartitionable), and aggregate multi-chunk/parallel verdicts conservatively so no chunk-level blocking finding or error is ever dropped by synthesis.
- [blocking] `core-harness.context-scoped-budgets-and-batch-idempotency` | Scope retry, circuit-breaker, and autonomous triage budgets to the active candidate state (`headSha` / revision / failure category) rather than entity lifetime, and deduplicate shared-aggregate (batch) actions per cycle so sibling members cannot double-consume budgets or trigger premature escalation.
- [blocking] `core-harness.self-contained-proactive-escalation` | Escalate immediately across autonomy tiers when bounded triage cannot resolve a failure, carrying the sanitized root cause, prior-tier diagnosis, full affected scope, and cause-specific actionable options in one self-contained notice without suppressing genuinely new occurrences.
- [blocking] `core-harness.evidence-based-adaptive-timeouts` | Never abort active long-running operations (inspections, workers, test/build/E2E subprocesses) on an arbitrary fixed wall-clock timer alone; gate termination on observable liveness and progress signals (streaming tool/output activity, descendant process-tree CPU/liveness, and anti-loop error-repetition detection) bounded by a configurable hard safety cap, and decouple long-running tool calls from fixed synchronous RPC/MCP client ceilings via resumable job handoff with clean descendant teardown on close.

## Quality Checks

- [blocking] `core-harness.verify-green` | `npm run build`, `npm run typecheck`, and `npm test` pass using deterministic behavior and invariant tests with shared git fixtures.
- [advisory] `core-harness.task-loc-budget` | Keep task diffs focused and minimal (<= 5 core files recommended; `maxTaskNetLines` defaults to `0` observational) while reusing existing helpers.
- [blocking] `core-harness.contract-delivery-integrity` | Ensure ontology/rubric contract resolution hashes resolved rubric content, preserves deleted/renamed path coverage, never silently drops blocking criteria from AI review prompts, and routes contract-only edits to real catalog validation rather than doc-only skips.
- [advisory] `core-harness.per-glob-staleness-and-dedup` | Warn on individual stale `AppliesTo` globs even when paired with live globs and deduplicate overlapping ontology/rubric criteria before growing prompt budgets.
- [advisory] `core-harness.deterministic-fixture-and-sync-tests` | Prefer shared git fixtures, explicit synchronization, and controlled failure injection over sleeps or verbatim mirror assertions, avoiding proxy timeout/LOC hard gates in tests.
