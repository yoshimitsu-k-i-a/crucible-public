# Ontology: UI & VS Code Extension

- **Status:** active
- **AppliesTo:** vscode-extension/**, tests/ui/**
- **Rubrics:** ui-extension.*

## Responsibility

Provide the human-facing editor interface for isolated Coordinator dialogue (`crucible-coord`), 1-chat=1-Worktree management (`crucible/chat-<id>`), inline execution flow & STATSPACK visibility, approval gates, and safe navigation of verified artifacts.

## Subscopes

- `ui-chat` | ui / chat | `vscode-extension/src/chat/**`, `tests/ui/chat/**`
- `ui-cockpit` | ui / cockpit | `vscode-extension/src/cockpit/**`, `tests/ui/cockpit/**`
- `ui-monitor` | ui / monitor | `vscode-extension/src/monitor/**`, `tests/ui/monitor/**`
- `ui-orchestration` | ui / orchestration | `vscode-extension/src/orchestration/**`, `tests/ui/orchestration/**`
- `ui-quality` | ui / quality | `vscode-extension/src/quality/**`, `tests/ui/quality/**`
- `ui-shared` | ui / shared | `vscode-extension/src/shared/**`, `tests/ui/shared/**`
- `ui-worktree` | ui / worktree | `vscode-extension/src/worktree/**`, `tests/ui/worktree/**`
- `ui-entry` | Activation, manifest and resources | `vscode-extension/src/extension.ts`, `vscode-extension/package.json`, `vscode-extension/README.md`, `vscode-extension/tsconfig.json`, `vscode-extension/media/**`

## Public Contracts

- `orchestrator-chat-surface` | Present a single coherent Coordinator dialogue window with inline Execution Flow & STATSPACK, comment replies, and explicit worktree actions (open, sync from main, verify-gated merge to main).
- `approval-and-notification-flow` | Surface completion, product alert, escalation, and human-approval gates without auto-approving restricted actions or auto-merging.
- `safe-rendering-boundary` | Render untrusted content and external links safely without exposing unauthorized resources or executing inline scripts.

## Product Invariants

- [blocking] `ui-extension.product-isolated-orchestrator-view` | The Coordinator chat interface keeps dialogue isolated from repository implementation access by default.
- [blocking] `ui-extension.product-session-integrity` | Concurrent actions, approvals, worktree bindings, and notifications must remain bound to their intended conversation and work order without cross-session leakage.

## Concepts

- `chat-webview` | VS Code Chat Webview rendering markdown, inline Execution Flow & STATSPACK, comment replies, and status updates under strict CSP.
- `turn-envelope` | Per-session turn correlation wrapper isolating concurrent chat requests, streaming deltas, and completions by `sessionId`.
- `coordinator-bridge` | Extension bridge connecting Chat actions, 1-chat=1-Worktree operations, and auto-drain state with Crucible CLI and shared SQLite state.

## Invariants

- [blocking] `ui-extension.csp-nonce-and-escaping` | Webview rendering escapes untrusted text/paths and enforces script nonces without inline event handlers, inline `style=`, or `'unsafe-eval'`.
- [blocking] `ui-extension.session-scoped-state` | Active task ownership, turn envelopes, worktree bindings, and chat persistence remain strictly isolated per session ID across concurrent chats.
- [blocking] `ui-extension.provenance-bound-media-and-paths` | Validate model-generated Markdown links and Webview messages against canonical authorized roots before opening, reading, persisting, or widening `localResourceRoots`; isolate intentional user-picker external media behind file-scoped authorization and block raw `image/svg+xml` inline persistence.
- [blocking] `ui-extension.fail-closed-explicit-session` | Fail closed when an explicit `sessionId` is missing, stale, or mismatched across delayed sends and async confirmations instead of silently falling back to another active conversation.
- [blocking] `ui-extension.serialized-ownership-and-projection-safety` | Serialize cross-process ownership and session-index mutations, distinguish corrupt ownership registries from genuinely unassigned tasks (failing closed for chat-scoped mutations while preserving terminal recovery), and avoid treating legacy `status/*.json` mirrors as authoritative state.
- [blocking] `ui-extension.strict-report-csp-and-safe-cli-bridge` | Enforce nonce or hash script CSP without `'unsafe-inline'` across Webviews, preserve literal Windows CLI arguments without unguarded `cmd.exe` metacharacter forwarding, and clean up owned descendant processes on cancel/timeout.

## Quality Checks

- [blocking] `ui-extension.extension-build-and-tests` | Extension compilation, targeted unit tests, and Chat E2E checks pass cleanly after changes to `vscode-extension/**`.
- [blocking] `ui-extension.webview-boundary-validation` | Webview message handlers validate payload shapes, slugs, and workspace paths before executing commands or opening files.
