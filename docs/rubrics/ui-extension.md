# Rubric: UI & Extension Review

Review criteria for `vscode-extension/**`.

- [blocking] `ui-extension.csp-xss-safety` | Escape all dynamic model, user, and transcript content in Webview HTML, keeping strict CSP without unsafe inline scripts or inline `style=` attributes.
- [blocking] `ui-extension.webview-message-boundary` | Validate all Webview-to-extension messages and workspace file paths before opening files, mutating state, or invoking CLI commands.
- [blocking] `ui-extension.session-isolation` | Scope chat state, turn envelopes, worktree bindings, and active task ownership by session ID so concurrent Chat sessions never cross-contaminate.
- [advisory] `ui-extension.behavior-tests` | Cover UI and extension logic with deterministic unit tests for observable behavior rather than brittle HTML/CSS verbatim mirror assertions.
