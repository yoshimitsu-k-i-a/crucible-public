# Implementation worker

## Contract

Run the configured worker against the specific task checkout.

## Acceptance criteria

Keep a valid resume identity when an optional scouting step is unavailable.

## Verification

Run `npm test -- tests/execution/forge` from the repository root. Inspect the [test cases](../tests/execution/forge) for the inputs, failure paths and expected state.
