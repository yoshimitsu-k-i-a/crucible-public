# Execution and review

```mermaid
flowchart LR
  Request --> Order[Work order and scope]
  Order --> Tree[Git worktree]
  Tree --> Check[Configured checks]
  Check -->|fail| Tree
  Check -->|pass| Review[Candidate review]
  Review -->|revise| Tree
  Review -->|approve| Gate[Check human decisions and candidate]
  Gate --> Main
```

| Boundary | Responsibility |
|---|---|
| [CLI](../src/cli.ts) and [extension](../vscode-extension/src/extension.ts) | Start commands and display state |
| [Queue](../src/orchestration/queue) and [dispatch](../src/orchestration/dispatch) | Schedule eligible work, propagate results and interruptions |
| [Worktree](../src/execution/worktree) and [Forge](../src/execution/forge) | Isolate edits, build worker requests and handle retries |
| [Governance](../src/governance) | Persist requirements, decisions, ownership and scope |
| [Verification](../src/verification) | Check outputs and evaluate a particular candidate |
| [Observability](../src/observability) | Report execution, timing and usage |

## State and trust boundaries

Runtime state lives under `.crucible-runtime/`. SQLite records and generated projections serve different purposes. Check task state before moving a worktree or deleting runtime files. A session ending, a work order changing status and a candidate being safe to merge are distinct events.

A launch interrupted by a human decision needs different handling from a blocked worker with missing input. Review also distinguishes an attributed automatic warning from a human hold. A fresh review can reconcile eligible automated alerts for a revised candidate. It must preserve unrelated decisions. Review records are tied to the candidate being checked.

Git worktrees share the object database. They do not restrict file reads or network access. Audits are model judgments and depend on configuration. Keep downstream regression checks, especially when workers share the same incomplete task specification. See [the mass-balance example](../benchmarks/README.md).

The public extension uses English controls. User content, provider output, historical events and some core diagnostic messages may retain their original language.
