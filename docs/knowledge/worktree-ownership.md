# Check worktree identity before cleanup

- **Kind:** architecture
- **Status:** active
- **Feature:** worktree-isolation
- **Tags:** git, worktree, review
- **Anchors:** `src/execution/worktree/worktree.ts`

A worktree directory can outlive its registry entry. Inspect both Git registration and the current working tree before cleanup. Keep evidence needed after acceptance outside the disposable checkout. A worktree is a file editing boundary, not a security sandbox.
