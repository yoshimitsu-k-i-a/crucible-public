# Execution telemetry

## Contract

Aggregate observed spans while retaining task order.

## Acceptance criteria

Rendering a summary must preserve the measured counts and timing.

## Verification

Run `npm test -- tests/observability/telemetry` from the repository root. Inspect the [test cases](../tests/observability/telemetry) for the inputs, failure paths and expected state.
