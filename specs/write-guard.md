# Write boundaries

## Contract

Check changed paths against the approved scope and protected documents.

## Acceptance criteria

Reject a forbidden path even when the task also makes valid edits.

## Verification

Run `npm test -- tests/governance/write-guard` from the repository root. Inspect the [test cases](../tests/governance/write-guard) for the inputs, failure paths and expected state.
