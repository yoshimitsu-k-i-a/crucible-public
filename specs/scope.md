# Task scope

## Contract

Map each implementation module and test to one leaf subsystem.

## Acceptance criteria

Check missing grants and overlapping leaf globs when moving files.

## Verification

Run `npm test -- tests/governance/scope` from the repository root. Inspect the [test cases](../tests/governance/scope) for the inputs, failure paths and expected state.
