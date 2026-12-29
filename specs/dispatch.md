# Launch outcomes

## Contract

Distinguish explicit launch interruptions from missing worker inputs.

## Acceptance criteria

A failed launch with missing input stays blocked even when a separate request is open.

## Verification

Run `npm test -- tests/orchestration/dispatch` from the repository root. Inspect the [test cases](../tests/orchestration/dispatch) for the inputs, failure paths and expected state.
