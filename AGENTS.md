# Repository Engineering Guidelines

## Tech Stack & Layout

- **Core CLI / Engine (`src/`):** TypeScript (ESM, `moduleResolution: "NodeNext"`), zero external runtime dependencies, Node built-in `node:sqlite` (`WAL` mode) for local runtime state.
- **VS Code Extension (`vscode-extension/src/`):** TypeScript (CommonJS), zero external runtime dependencies.
- **Tests (`tests/`):** Vitest with TypeScript type checking (`tsconfig.test.json`).
- **Build & Tooling Scripts (`scripts/`):** Node `.mjs` scripts.

## Coding Conventions

- Keep runtime dependencies at zero; prefer Node.js built-ins (`node:fs`, `node:path`, `node:crypto`, `node:child_process`, `node:sqlite`, `node:http`).
- Use explicit `.js` extensions for relative imports in TypeScript source files (`src/` and `vscode-extension/src/`).
- Respect strict compiler settings (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`); avoid passing `undefined` explicitly to optional properties when omitted.
- Write Windows-safe path and process code: normalize paths consistently, validate containment against repository roots (rejecting symlinks and path escapes), and pass `windowsHide: true` when spawning subprocesses.
- Keep tests focused on observable behavior and invariants using compact parameterized cases rather than verbatim implementation mirrors (see `docs/test-discipline.md`).

## Standard Commands

- **Build:** `npm run build`
- **Typecheck:** `npm run typecheck`
- **Full Test Suite:** `npm test`
- **Scoped Tests:** `npm run test:scoped`
