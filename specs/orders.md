# Decision history

## Contract

Record work orders and human decisions as explicit state transitions.

## Acceptance criteria

Rechecking an automatic finding must preserve pending human decisions.

## Verification

Run `npm test -- tests/governance/protocol` from the repository root. Inspect the [test cases](../tests/governance/protocol) for the inputs, failure paths and expected state.
