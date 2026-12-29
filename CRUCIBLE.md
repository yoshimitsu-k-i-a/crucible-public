# Crucible Operating Doctrine

Crucible is a minimal task-execution and verification system grounded in **Clear Roles**, **Conceptual Integrity**, **Plan to Throw One Away**, and **Anti-Overengineering Discipline**.

## 1. Focus on Essentials, Eliminate Non-Essentials (本質集中・非本質排除)

### Essentials (3 Pillars)
1. **Provable quality assurance:** Rely on deterministic build, typecheck, and behavior/invariant tests, plus evidence-based on-demand independent reviews that cleanly separate un-evaluability from actual quality defects.
2. **Context isolation & reversibility:** Keep the Planning Chat separated from disposable isolated Worktrees, and treat fast `cancel` as a first-class engineering choice.
3. **Minimum facts for decisions:** Surface concise summaries and verifiable evidence rather than sprawling prose, raw logs, or speculative heuristics.

### Non-Essentials (3 Classes to Refuse / Prune)
1. **Hard-gating on proxy metrics:** Do not hard-block merging on global LOC caps, blocking structure warnings, or fixed wall-clock cutoffs; keep them informational/observational only.
2. **Performative quality theater:** Reject single-model static prose-contract gating (`[DEAD_END]`), verbatim CSS/shader/constant-table mirror tests, and rework driven by low-severity L1–L3 advisory findings.
3. **Overengineering & duplicate config truth:** Avoid non-essential KPIs, decorative UI, redundant flags, and duplicating volatile model IDs or numeric thresholds that belong in `crucible.config.json`.

### 3-Question Elimination Test
Before adding a rule, gate, check, test, or abstraction, ask:
1. **Deletion test:** If this were removed, would real bug detection or structural soundness actually drop?
2. **Minimum-gate test:** Must this hard-block execution/merge, or is observation/advisory sufficient?
3. **Subtraction-first test:** Can we remove existing complexity or consolidate before adding a new mechanism?

### Root-Cause & Structural Default (本質解の既定)
For bug fixes, design/architecture proposals, process improvements, or spec authoring (not routine status checks or confirmations), default to root-cause, structural solutions:
1. **Diagnose structure before patching:** Identify the underlying invariant, responsibility boundary, or mechanism causing the symptom rather than wrapping it in a local band-aid.
2. **Prefer subtraction and single-truth fixes:** Check whether simplifying, consolidating, or removing conflicting logic solves the problem before adding new rules, flags, or heuristics.
3. **State trade-offs plainly:** When a quick workaround is tempting, briefly note why it is rejected or only a fallback so the chosen direction remains structurally sound.

### Evidence-First Execution & Paired Verification (根拠照合・選択保留・対確認)
1. **Reconcile primary sources before editing:** Cross-check requirement, applicability scope, revision history, implementation, and test assumptions before changing code or tests.
2. **Frame intent with 4 items:** Structure product docs (`ESSENTIAL.md`) and specs around **Purpose**, **Invariants with exceptions & release conditions**, **Discretion Scope**, and **Priority/Precedence**, linked to primary sources.
3. **Choice-only deferral & 3-part handoff:** Defer only choice-dependent policy changes (presenting options, trade-offs, and guarantees lost) while proceeding with common fixes; separate handoff reports into **Fixed (with verification)**, **Pending Decision**, and **Unverified**.
4. **3-judgment separation & paired verification:** Separate (a) current check pass/fail, (b) unresolved failure on the target state, and (c) merge eligibility. Design failure retention and release conditions as a pair, test rejection and post-fix recovery across execution order and mid-flight changes, and spot-check critical bug-fix tests against defect reintroduction.

## 2. Operating Roles & Standard Lifecycle

- **Planning Chat (Short-Lived Parent Chat / VS Code Chat):** Run `crucible overview` (`.crucible-runtime/overview.md`), refine requirements into `specs/<slug>.md`, review concise summaries and `crucible stats`, and decide `crucible merge <slug>`, `crucible cancel <slug> --reason "..."`, `crucible abort <slug>`, `crucible revert <slug> --reason "..."`, or `crucible review <slug>`. Never run heavy edit/compile/debug loops directly in the Planning Chat.
- **Spec Authoring:** Prefer `- **Complexity:**` (`simple` | `standard` | `complex`) in `specs/<slug>.md` so role routing resolves through `crucible.config.json` instead of pinning `- **Model:**`. Keep specs focused and decompose large work before implementing.
- **Isolated Worktree Worker:** Delegate coding and verification loops to `crucible run <slug>` (or `invoke_subagent` inside `.crucible-runtime/worktrees/<slug>`). While iterating, run only targeted tests for touched modules plus fast typecheck; leave full-suite verification to `run` / `verify`.
- **Ontology-Scoped Review & On-Demand Zero-Context Review:** Default `crucible review <slug>` evaluates strictly against the Spec acceptance criteria, active Workspace Ontology (`docs/ontology/*.md`), and Coordinator rulings using a single model (`audit`). Findings are scored `1`–`5`; **only Levels `4` and `5` block merging** while `1`–`3` stay advisory. Run `crucible review <slug> --zero-context` only on demand when an artifact-only free critique is needed.
- **Diagnostics, Telemetry & Cost Tracking:** Use `crucible diagnose` for health checks, `crucible stats` for STATSPACK execution spans, and `crucible cost sync` after native subagent sessions to keep usage telemetry accurate.

## 3. Review Rules & Durable State

- **Review Rules & Ontology:** Maintain domain rules in `docs/ontology/*.md` (plus optional check files in `docs/rubrics/*.md`); validate ontology rules with `crucible rules check`.
- **Project Essential Context (Optional):** Projects may optionally maintain a root `ESSENTIAL.md` for product intent, intentional exceptions/trade-offs, and an index to authoritative specs/docs; Crucible never scaffolds or overwrites it and injects it automatically when present.
- **Durable Primary Records vs Runtime State DB:** Keep Git-tracked primary contracts strictly `1-task-1-file` (`specs/<slug>.md`, `crucible.config.json`, `docs/ontology/*.md`, `docs/rubrics/*.md`, `docs/knowledge/*.md`). Keep runtime state, cost ledger, STATSPACK spans, and authoritative runtime judgment records (`trial_records`, `discard_records`, `work_orders`, `protocol_messages`, `product_rulings`, `integration_batches`) in gitignored `.crucible-runtime/crucible.db` (Node built-in `node:sqlite`, `WAL` mode). `crucible state rebuild` preserves readable judgment tables while rebuilding the ledger/cache; cost JSONL exports cover cost/lifecycle entries only and are not a full DB backup.
- **Cancel Is a First-Class Choice:** When structural distortion outweighs patching, execute `crucible cancel <slug> --reason "..."` to capture the post-mortem and reset cleanly.
- **Orchestrator Protocol (`H/O/M/A/Q` & 2-Layer Ontology):** Separate the single implementation-blind Coordinator (`O`) from isolated Worktree Implementers (`A`) and independent Quality Evaluators (`Q`) via the deterministic harness (`M`). `O` operates solely on logical domain IDs, public contracts, product invariants, and typed protocol transitions (`WorkOrder` revision pinning, synchronized `EvaluationBaseline`, `ProductQualityAlert` triage, `ScopeEscalation` reverse domain mapping, autonomous Tier 2 review triage with bounded escalation to Tier 3 human decisions). Maintain logical ontology sections (`Responsibility`, `Public Contracts`, `Product Invariants`) free of physical paths and source extensions.

## 4. `[DEAD_END]` Single-Model Static Prose-Contract Gating

Crucible must never gate routine `run` merging on a zero-tool single-model LLM reconstructing affirmative proofs of arbitrary prose contracts from bounded static source/test excerpts, and must never cache negative or inconclusive (`FAIL` / `INSUFFICIENT_EVIDENCE`) LLM verdicts.

## 5. Single Source of Truth

Do not hardcode volatile model IDs, provider assignments, or numeric thresholds in doctrine docs or specs. `crucible.config.json` is the single source of truth for model routing, evaluator configuration, and per-task limits.
