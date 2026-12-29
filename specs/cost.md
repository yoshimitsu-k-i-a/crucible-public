# Usage accounting

## Contract

Track model usage with task identity and revision metadata.

## Acceptance criteria

Distinguish estimated usage from payment and avoid duplicate attribution.

## Verification

Run `npm test -- tests/observability/cost` from the repository root. Inspect the [test cases](../tests/observability/cost) for the inputs, failure paths and expected state.
