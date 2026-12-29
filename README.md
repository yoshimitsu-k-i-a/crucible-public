# Crucible

**Run coding tasks in separate Git worktrees, check the exact candidate, then decide what to merge.**

[Install the VSIX](https://github.com/yoshimitsu-k-i-a/crucible-public/releases/latest) · [Getting started](docs/getting-started.md) · [Architecture](docs/architecture.md) · [Benchmarks](benchmarks/README.md) · [日本語](README.ja.md)

Crucible is a TypeScript CLI and a VS Code extension. Give a task a scope and acceptance criteria. A worker edits a separate checkout. Configured checks and an independent review produce a decision tied to the candidate. Human decisions and blocking conditions are tracked separately.

![Execution flow with synthetic activity](docs/flow.png)

## Try it locally

Use a recent Node.js with built-in SQLite (Node 24 or newer recommended), npm and Git. The VSIX includes the CLI and TypeScript. To build from source:

```sh
git clone https://github.com/yoshimitsu-k-i-a/crucible-public.git
cd crucible-public
npm ci
npm run build
node dist/cli.js --help
node dist/cli.js storage --json
```

These two CLI commands require no provider. For a first task, follow the [disposable project walkthrough](docs/getting-started.md). Model-backed work requires an authenticated provider and can incur charges. Use only trusted repositories. A worktree separates files, not operating system privileges.

## What happened in our experiments?

![Comparing worker context choices](benchmarks/comparison.svg)

Two audio tasks used 22.7% fewer input tokens with narrower context. In a separate water-routing study, hiding a peer's implementation saved 10.2% in one series and cost 7.4% more in its repeat. All 27 candidates passed the local suite yet failed a downstream regression. [See the measurements and rerun the calculations](benchmarks/README.md).

## Development

| Command | Purpose |
|---|---|
| `npm run typecheck` | Check test and extension types |
| `npm test` | Run Vitest, including temporary Git repositories |
| `npm run vsix:package` | Build the extension and bundled CLI under .crucible-runtime/artifacts |
| `npm run benchmarks` | Rebuild recorded results offline |

[Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Release notes](CHANGELOG.md) · [MIT](LICENSE). Bundled TypeScript retains its own license and notices.
