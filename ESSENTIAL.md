# Crucible project guide

## 1. Purpose (目的)

Crucible coordinates isolated edits, independent review and explicit integration decisions.

## 2. Core Invariants, Exceptions & Release Conditions (不変条件・適用範囲・例外と解除条件)

Keep tasks scoped, preserve human holds and bind review to the candidate. Never publish private workspace data. Require explicit human approval for changes to acceptance policy. Release only after the checks for the intended revision pass.

## 3. Discretion Scope (裁量範囲)

Choose implementation details within the approved scope. Record evidence for behavior changes. Request a scope decision when a protected rule needs revision.

## 4. Priority & Precedence (優先順位・矛盾時の判断基準)

Respect the user’s approved scope, then project rules and the task contract. Report conflicting decisions before integration.

## 5. Primary Source Index (原典索引)

- Worktree ownership — `specs/worktree.md`
- Task scope — `specs/scope.md`
- Write boundaries — `specs/write-guard.md`
- Decision history — `specs/orders.md`
- Scheduling — `specs/queue.md`
- Launch outcomes — `specs/dispatch.md`
- Implementation worker — `specs/forge.md`
- Project constraints — `specs/ontology.md`
- Verification evidence — `specs/evidence.md`
- Visual review — `specs/visual.md`
- Review criteria — `specs/review.md`
- Runtime state — `specs/database.md`
- Usage accounting — `specs/cost.md`
- Execution telemetry — `specs/telemetry.md`
- Task conversation — `specs/chat.md`
- Extension integration — `specs/extension.md`
