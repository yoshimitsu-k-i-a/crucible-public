# First run

Use a trusted local Git repository. The release was prepared on Windows with Node.js 26. Use a recent Node.js with built-in SQLite, Git, npm for source builds, and VS Code 1.95 or newer for the extension.

## Install

Download the VSIX from [Releases](https://github.com/yoshimitsu-k-i-a/crucible-public/releases). Compare its SHA-256 digest with the release checksum. In VS Code run **Extensions: Install from VSIX…**, choose the file and reload the window. The extension ID is `crucible.crucible-vscode`. If another build with this ID is installed, installing the VSIX replaces it. The packaged CLI is used by the extension. For a shell command, build the source checkout separately:

```sh
npm ci
npm run build
npm link
crucible --help
```

You can skip npm link and use `node /absolute/path/to/crucible-public/dist/cli.js` instead of `crucible`.

## Offline walkthrough

In a new directory with Git author identity configured:

```sh
git init -b main
git commit --allow-empty -m "Start sample"
crucible init
git status --short
crucible queue status --json
crucible storage --json
```

Inspect the generated configuration, project rules, review rubric and ignore rules. A new queue has empty items and active sessions. The storage inventory shows the repository, runtime files and worktrees. Review generated files before committing them. Keep the runtime directory untracked.

## First model-backed task

1. Inspect `worker` and `evaluators` in the generated `crucible.config.json`. Choose provider CLIs and model IDs your account can use. The default configuration assumes an authenticated `agy` installation. Worker selection also supports `codex` and `claude`. Configure review separately. Keep credentials out of the repository.
2. Add build and test commands appropriate to the project. The configuration in Crucible's own source tree is specific to this TypeScript project.
3. Open **Crucible: Open Chat**. Ask for a small change, name the allowed files and describe observable acceptance criteria. Inspect the proposed work before authorizing execution.
4. Use **Crucible: Open Cockpit (Execution Flow)** or `crucible queue status` to follow the task. Inspect the candidate, validation evidence and any human decisions before integration.

A failed deterministic check blocks acceptance. Resolve the cause, commit the fix in the task worktree and run `crucible review SLUG --mode audit` again, replacing SLUG with the task ID. Use `crucible merge SLUG` only when the reviewed candidate is approved for integration.

## Compare motion locally

Open [motion-preview.html](../scripts/motion-preview.html) from your local checkout. Select previous and candidate clips with matching start times and optionally add a reference. Frame steps approximate constant-rate video. Export notes before closing. The file contains filenames and observations. Comparing media does not change approval state.
