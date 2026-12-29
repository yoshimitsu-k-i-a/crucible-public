# Verification evidence

## Contract

Bind checks to the current task and preserve enough information to diagnose failure.

## Acceptance criteria

A nonzero required command must prevent automatic acceptance.

## Verification

Run `npm test -- tests/verification/evidence` from the repository root. Inspect the [test cases](../tests/verification/evidence) for the inputs, failure paths and expected state.
