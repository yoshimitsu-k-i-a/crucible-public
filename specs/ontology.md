# Project constraints

## Contract

Resolve active rules for affected paths before reviewing the candidate.

## Acceptance criteria

An invalid rule must produce a diagnostic with its source.

## Verification

Run `npm test -- tests/governance/ontology` from the repository root. Inspect the [test cases](../tests/governance/ontology) for the inputs, failure paths and expected state.
