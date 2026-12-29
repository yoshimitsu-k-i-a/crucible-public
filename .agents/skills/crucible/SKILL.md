---
name: crucible
description: >-
  Use this skill whenever designing, implementing, verifying, or merging tasks in a Crucible repository
  to keep the parent conversation lightweight (Planning Chat) and isolate heavy coding/debugging inside
  a disposable Worktree Worker (Isolated Worktree).
---

# Crucible Consultation vs. Isolated Worktree Runbook

To preserve a single long-lived user chat session without context rot or bloat, strictly separate **Planning Chat** from **Isolated Worktree Execution**:

> Note: Examples below use the global `crucible` CLI (`crucible <subcommand>`). When running inside an unlinked Crucible source checkout, substitute `npm run crucible -- <subcommand>`.

## 1. Parent Chat (Planning Chat)

Keep only high-signal dialogue, requirements, and concise verdicts in a **short-lived** Planning Chat:
1. Prefer the **VS Code Secondary Side Bar Chat** (`Crucible` sidebar) or rotate native parent chats every **1–2 tasks** (or run `/compact`) so context stays focused and avoids cache misses.
2. **Never** run heavy `read_file` loops, full-resolution image/video inspections, or compile/test/debug loops in the parent chat. Delegate codebase exploration to `research`, rely on `.crucible-runtime/overview.md` (`<= 80` lines, or run `crucible overview`), `crucible stats` (STATSPACK spans & flow), and Worker `<= 25`-line digests.
3. Agree on scope and record task instructions in a WorkOrder. Keep generated Markdown under `.crucible-runtime/work-orders/` out of Git. Update domain documentation when product behavior or contracts change. For explicitly requested manual specs, use `specs/<slug>.md` and prefer complexity-based model routing via `crucible.config.json`. Delegate execution using **Method A** or **Method B** below. Maintain an optional root `ESSENTIAL.md` for product intent, intentional exceptions/trade-offs, and an index to authoritative specs/docs; Crucible never scaffolds or overwrites it and injects it automatically when present.
4. Review `.crucible-runtime/overview.md` / the `<= 25`-line digest returned by the Worker and choose with the user:
   - **Routine pass (`verify` OK + audit `APPROVE`):** Merge directly via `crucible merge <slug>` (pass `--reuse-review` when rebasing across strictly disjoint non-governance files).
   - **Ontology-Scoped Review & On-Demand Zero-Context Review:** Default `crucible review <slug>` evaluates strictly against the Spec acceptance criteria, active Workspace Ontology (`docs/ontology/*.md`, validated with `crucible rules check`), and Coordinator rulings using a single model (`audit`). When you want an independent artifact-only critique without ontology/spec framing, run `crucible review <slug> --zero-context` on demand.
   - **Autonomous `O` Triage & Abort / Cancel / Revert:** When findings are excessive or `maxReviewFixes` is exhausted, managed queue runs invoke autonomous Tier 2 Coordinator triage (waive-and-approve, revise task, or escalate to Tier 3 human decision). For manual control, use `crucible abort <slug>` (stop running worker), `crucible cancel <slug> --reason "..."` (remove worktree & save post-mortem), or `crucible revert <slug> --reason "..."` (safely revert a merged commit).
   - **Parallel Sequential-Catalog Tasks:** When running multiple worktrees concurrently that append sequential IDs/rows to a shared catalog (e.g. `#16`, `#17`), keep catalog numbering out of parallel implementation commits and assign final IDs in one commit right before `merge` (or after rebasing onto `main`).
   - **Diagnostics, Telemetry & Cost Sync:** Use `crucible diagnose` for environment/binary/health checks, `crucible stats` for STATSPACK execution spans (duration, tokens, cost), and `crucible cost sync` (especially after Method A `invoke_subagent` sessions) to auto-import workspace transcripts and update `.crucible-runtime/cost-report.md`.

## 2. Disposable Isolated Worktree (Choose Method A or B)

### Method A: Antigravity `invoke_subagent` (Interactive Visibility)
Invoke `invoke_subagent` with `TypeName: "self"` and `Role: "Worktree Worker (<slug>)"` passing only the generated `.crucible-runtime/work-orders/<slug>.md` (or the explicit manual spec) and `.crucible-runtime/overview.md`:
- The subagent works inside `.crucible-runtime/worktrees/<slug>`, implements code + tests, commits, and runs `crucible verify <slug>` (using `--tier fast` and targeted test files for touched modules during tight edit loops, then full `crucible verify <slug>` before returning; under `crucible run`, leave full-suite verification to the harness).
- **Task Scope Guideline:** Split tasks cleanly into small, focused scopes (staying within configured limits in `crucible.config.json` and `<= 5` core files) so Workers complete cleanly within complexity-linked timeouts.
- **Checkpoint Rule:** If `verify` fails twice (`verifyAttempts >= 2`) or exploration stalls, stop iterating, leave clean committed state, and return intermediate findings with a continue-vs-cancel recommendation instead of burning rework steps.
- Run `crucible review <slug>` (or `--zero-context` when requested) before merging. Afterward, run `crucible cost sync` on root to keep `.crucible-runtime/cost-report.md` up to date.

### Method B: Headless CLI `crucible run` (Zero Parent Context Cost)
Run directly from any terminal or client:
```powershell
crucible run <slug> [--profile <name>] [--provider agy|codex|claude]
```
`run` launches a fresh isolated Worktree Worker (Scout → Worker → Verify → Ontology-scoped Review, routed from `- **Complexity:**` and profiles in `crucible.config.json`, or overridden with `--profile` / `--provider`) inside `.crucible-runtime/worktrees/<slug>`, commits implementation, self-heals `verify` up to `--max-fixes`, records usage and STATSPACK telemetry automatically, updates `.crucible-runtime/overview.md`, and prints a `<= 25`-line digest. Add `--review --zero-context` only for on-demand artifact-only free review.
