# Task conversation

## Contract

Associate messages with their owning session and retain multilingual input.

## Acceptance criteria

Switching tabs must not redirect a response to the wrong session.

## Verification

Run `npm test -- tests/ui/chat` from the repository root. Inspect the [test cases](../tests/ui/chat) for the inputs, failure paths and expected state.
