# Runtime state

## Contract

Keep project guidance separate from generated runtime state.

## Acceptance criteria

Read a bounded guidance document and preserve its content digest.

## Verification

Run `npm test -- tests/infrastructure/database` from the repository root. Inspect the [test cases](../tests/infrastructure/database) for the inputs, failure paths and expected state.
