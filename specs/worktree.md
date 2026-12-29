# Worktree ownership

## Contract

Resolve the registered repository and branch before modifying a task checkout.

## Acceptance criteria

A path that resolves outside the managed root must never become a removal target.

## Verification

Run `npm test -- tests/execution/worktree` from the repository root. Inspect the [test cases](../tests/execution/worktree) for the inputs, failure paths and expected state.
