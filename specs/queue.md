# Scheduling

## Contract

Dispatch only work whose dependencies and scope permit it.

## Acceptance criteria

A blocked dependency must remain visible when capacity is available.

## Verification

Run `npm test -- tests/orchestration/queue` from the repository root. Inspect the [test cases](../tests/orchestration/queue) for the inputs, failure paths and expected state.
