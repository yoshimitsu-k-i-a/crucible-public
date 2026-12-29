import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runConsultationPreflight, type PreflightSessionScope } from '../../../vscode-extension/src/chat/chat-preflight.js';
import {
  buildConsultationPrompt,
  claimTaskOwnership,
  createSession,
  deleteSession,
  deriveSessionListItem,
  filterOverviewForSession,
  getActiveTaskOwners,
  getOtherSessionActiveOwners,
  getSession,
  getSessionActiveOwnedSlugs,
  getTaskOwner,
  getTaskOwnersPath,
  loadSessionIndex,
  loadTaskOwnerRegistry,
  releaseAllTasksForSession,
  releaseTaskOwnership,
  renameSession,
  saveSession,
  summarizeSession,
} from '../../../vscode-extension/src/chat/chat-store.js';
import { ChatViewProvider } from '../../../vscode-extension/src/chat/chat-view.js';
import type { VscodeApi } from '../../../vscode-extension/src/shared/vscode-api.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'crucible-ownership-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

function makeMinimalVscode(repoRoot: string, openedPaths: string[] = []): VscodeApi {
  const noopDisposable = { dispose() {} };
  const uriFile = (fsPath: string) => ({ fsPath, toString: () => `file://${fsPath.replace(/\\/g, '/')}` });
  return {
    StatusBarAlignment: { Left: 1, Right: 2 },
    Uri: { file: uriFile },
    window: {
      terminals: [],
      createStatusBarItem: () => ({ text: '', show() {}, dispose() {} }),
      createTerminal: (opts) => ({ name: opts.name, show() {}, sendText() {} }),
      showQuickPick: async () => undefined,
      showInputBox: async () => undefined,
      showInformationMessage: async () => undefined,
      showWarningMessage: async () => undefined,
      showErrorMessage: async () => undefined,
      showTextDocument: async (uri) => {
        openedPaths.push(uri.fsPath);
        return undefined;
      },
    },
    workspace: {
      workspaceFolders: [{ uri: uriFile(repoRoot), name: 'repo' }],
      getConfiguration: () => ({
        get: <T>(key: string, defaultValue?: T): T | undefined => {
          if (key === 'coordinatorIsolation' || key === 'singleCoordinatorChat') return false as T;
          return defaultValue;
        },
      }),
      createFileSystemWatcher: () => ({
        onDidCreate: () => noopDisposable,
        onDidChange: () => noopDisposable,
        onDidDelete: () => noopDisposable,
        dispose() {},
      }),
    },
    commands: {
      registerCommand: () => noopDisposable,
      executeCommand: async <T = unknown>(_cmd: string, ...args: unknown[]) => {
        const first = args[0] as { fsPath?: string } | undefined;
        if (first?.fsPath) openedPaths.push(first.fsPath);
        return undefined as T;
      },
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('task ownership store', () => {
  it('claims multiple tasks, blocks silent steals, force-adopts, shifts activeSlug on release, and releases on deleteSession', () => {
    const repo = makeTempDir();
    expect(loadTaskOwnerRegistry(repo)).toEqual({ schemaVersion: 'crucible-task-owners-v1', owners: {} });
    expect(getTaskOwnersPath(repo)).toBe(path.join(repo, '.crucible-runtime', 'chat-sessions', 'task-owners.json'));

    const s1 = createSession(repo, 'Session Alpha');
    const s2 = createSession(repo, 'Session Beta');

    expect(() => claimTaskOwnership(repo, s1.id, 'Bad_Slug')).toThrow(/Invalid task slug/);
    expect(() => claimTaskOwnership(repo, '../bad', 'valid-slug')).toThrow(/Invalid session ID/);

    const c1 = claimTaskOwnership(repo, s1.id, 'task-one');
    expect(c1.ok).toBe(true);
    if (!c1.ok) return;
    expect(c1.session?.ownedSlugs).toEqual(['task-one']);
    expect(c1.session?.activeSlug).toBe('task-one');
    expect(c1.session?.slug).toBe('task-one');

    const c2 = claimTaskOwnership(repo, s1.id, 'task-two');
    expect(c2.ok).toBe(true);
    if (!c2.ok) return;
    expect(c2.session?.ownedSlugs).toEqual(['task-one', 'task-two']);
    expect(c2.session?.activeSlug).toBe('task-two');

    const c3 = claimTaskOwnership(repo, s1.id, 'task-three', { setActive: false });
    expect(c3.ok).toBe(true);
    if (!c3.ok) return;
    expect(c3.session?.ownedSlugs).toEqual(['task-one', 'task-two', 'task-three']);
    expect(c3.session?.activeSlug).toBe('task-two');

    // Exclusive ownership blocks silent steal
    const conflict = claimTaskOwnership(repo, s2.id, 'task-two');
    expect(conflict).toEqual({
      ok: false,
      conflictSessionId: s1.id,
      conflictSessionTitle: 'Session Alpha',
    });

    // forceAdopt transfers ownership cleanly and shifts previous owner activeSlug
    const adopted = claimTaskOwnership(repo, s2.id, 'task-two', { forceAdopt: true });
    expect(adopted.ok).toBe(true);
    expect(getTaskOwner(repo, 'task-two')?.sessionId).toBe(s2.id);
    const s1AfterAdopt = getSession(repo, s1.id)!;
    expect(s1AfterAdopt.ownedSlugs).toEqual(['task-one', 'task-three']);
    expect(s1AfterAdopt.activeSlug).toBe('task-three');
    expect(s1AfterAdopt.slug).toBe('task-three');
    expect(getSession(repo, s2.id)?.ownedSlugs).toEqual(['task-two']);
    expect(getSession(repo, s2.id)?.activeSlug).toBe('task-two');

    // Other-session active owners map
    const othersFromS1 = getOtherSessionActiveOwners(repo, s1.id);
    expect(Array.from(othersFromS1.entries())).toEqual([['task-two', s2.id]]);
    expect(Object.keys(getActiveTaskOwners(repo)).sort()).toEqual(['task-one', 'task-three', 'task-two']);

    // Release with wrong expectedSessionId fails; matching release shifts activeSlug and closes record
    expect(releaseTaskOwnership(repo, 'task-three', 'accepted', { expectedSessionId: s2.id })).toBe(false);
    expect(releaseTaskOwnership(repo, 'task-three', 'accepted', { expectedSessionId: s1.id })).toBe(true);
    expect(releaseTaskOwnership(repo, 'task-three', 'accepted')).toBe(false);
    expect(getTaskOwner(repo, 'task-three')).toBeNull();
    expect(getTaskOwner(repo, 'task-three', { includeClosed: true })).toMatchObject({
      slug: 'task-three',
      sessionId: s1.id,
      state: 'closed',
      closedReason: 'accepted',
    });
    expect(getSession(repo, s1.id)?.ownedSlugs).toEqual(['task-one']);
    expect(getSession(repo, s1.id)?.activeSlug).toBe('task-one');

    // deleteSession releases all remaining active tasks without recreating deleted session file
    const s1File = path.join(repo, '.crucible-runtime', 'chat-sessions', `${s1.id}.json`);
    const fallbackSession = deleteSession(repo, s1.id);
    expect(fallbackSession.id).toBe(s2.id);
    expect(fs.existsSync(s1File)).toBe(false);
    expect(getTaskOwner(repo, 'task-one', { includeClosed: true })).toMatchObject({
      state: 'closed',
      closedReason: 'released',
    });
    expect(getTaskOwner(repo, 'task-two')?.sessionId).toBe(s2.id);

    // releaseAllTasksForSession closes remaining active tasks for s2
    expect(releaseAllTasksForSession(repo, s2.id)).toEqual(['task-two']);
    expect(getTaskOwner(repo, 'task-two')).toBeNull();
    expect(getSession(repo, s2.id)?.ownedSlugs).toBeUndefined();
    expect(getSession(repo, s2.id)?.activeSlug).toBeUndefined();
  });

  it('normalizes ownership metadata across index rebuild, deriveSessionListItem, summarizeSession, and corrupt registry', () => {
    const repo = makeTempDir();
    const s = createSession(repo, 'Normalize', 'legacy-feat');
    expect(s.ownedSlugs).toEqual(['legacy-feat']);
    expect(s.activeSlug).toBe('legacy-feat');

    // Persist dirty duplicate/invalid slugs and verify normalization + index rebuild ignoring task-owners.json
    const dirty = {
      ...s,
      ownedSlugs: ['legacy-feat', 'BAD SLUG', 'second-task', 'legacy-feat'],
      activeSlug: 'second-task',
      slug: 'stale-slug',
    };
    saveSession(repo, dirty, true);
    claimTaskOwnership(repo, s.id, 'third-task');

    // Corrupt index.json rebuilds via saveSession/rebuildSessionMetasFromDir while skipping task-owners.json
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const idxPath = path.join(repo, '.crucible-runtime', 'chat-sessions', 'index.json');
    fs.writeFileSync(idxPath, '{corrupt', 'utf8');
    saveSession(repo, getSession(repo, s.id)!, true);
    errSpy.mockRestore();
    const rebuilt = loadSessionIndex(repo);
    expect(rebuilt.sessions).toHaveLength(1);
    expect(rebuilt.sessions[0]).toMatchObject({
      id: s.id,
      ownedSlugs: ['legacy-feat', 'second-task', 'third-task'],
      activeSlug: 'third-task',
      slug: 'third-task',
    });

    const loaded = getSession(repo, s.id)!;
    const summary = summarizeSession(loaded);
    const derived = deriveSessionListItem(rebuilt.sessions[0]!, loaded);
    expect(summary.ownedSlugs).toEqual(['legacy-feat', 'second-task', 'third-task']);
    expect(derived.activeSlug).toBe('third-task');
    expect(derived.slug).toBe('third-task');

    // External CLI close in task-owners.json omits closed slug via getSessionActiveOwnedSlugs
    expect(releaseTaskOwnership(repo, 'third-task', 'discarded')).toBe(true);
    expect(getSessionActiveOwnedSlugs(repo, {
      id: s.id,
      ownedSlugs: ['legacy-feat', 'second-task', 'third-task'],
      activeSlug: 'third-task',
      slug: 'third-task',
    })).toEqual(['legacy-feat', 'second-task']);

    // Corrupt task-owners.json fails open to empty registry
    fs.writeFileSync(getTaskOwnersPath(repo), '{corrupt', 'utf8');
    expect(loadTaskOwnerRegistry(repo)).toEqual({ schemaVersion: 'crucible-task-owners-v1', owners: {} });
  });
});

describe('prompt context isolation', () => {
  const sampleOverview = [
    '# Crucible Overview',
    '',
    '- **最終更新**: 2026-12-10 | **Base (`main`)**: `abc1234` | **コア行数**: `500 LOC (無制限)`',
    '',
    '## 1. 進行中・確認待ちタスク (Active Tasks)',
    '| タスク (`slug`) | 状態 | 通常検証 (`verify`) | ブラインド監査 (`blind`) | 概要・最新メモ |',
    '| :--- | :--- | :---: | :---: | :--- |',
    '| `own-task` | 実装中 | PASS | - | own |',
    '| `other-task` | 実装中 | FAIL | - | other |',
    '| `legacy-task` | 確認待ち | PASS | - | legacy |',
    '',
    '## 2. チャットでの相談・判断事項 (Action Items)',
    '- [ ] **`own-task`**: ready to accept',
    '- [ ] **`other-task`**: needs triage',
    '- [ ] **`legacy-task`**: unassigned item',
    '',
    '## 3. 直近の完了タスク (Recent Accepted - 最新5件)',
    '- `2026-12-09` **`other-task`** (`1111111`) — Verify: PASS / Blind: ACCEPT',
    '',
    '## 4. 廃棄ログ・再発防止メモ (Discarded Guardrails - 最新5件)',
    '- **`other-task`**: keep guardrail (`docs/discards/other-task.md`)',
    '',
    '## 5. クォータ回復待ちの再検証 (Deferred Blind Quota)',
    '- **`other-task`**: 保留モデル `[codex]` → `npm run crucible -- reverify other-task`',
    '',
  ].join('\n');

  it.each<{
    name: string;
    otherSlugs: Array<[string, string]>;
    expectEmptyActive: boolean;
    expectEmptyActions: boolean;
    expectedFiltered: string[];
  }>([
    {
      name: 'filters only other-session rows while keeping own, unassigned, and Sections 3-5',
      otherSlugs: [['other-task', 's-other'], ['unstarted-draft', 's-other']],
      expectEmptyActive: false,
      expectEmptyActions: false,
      expectedFiltered: ['other-task'],
    },
    {
      name: 'replaces table and action bullets with empty messages when all items belong to other sessions',
      otherSlugs: [['own-task', 's-1'], ['other-task', 's-2'], ['legacy-task', 's-3']],
      expectEmptyActive: true,
      expectEmptyActions: true,
      expectedFiltered: ['own-task', 'other-task', 'legacy-task'],
    },
  ])('filterOverviewForSession: $name', ({ otherSlugs, expectEmptyActive, expectEmptyActions, expectedFiltered }) => {
    const res = filterOverviewForSession(sampleOverview, new Map(otherSlugs));
    expect(res.otherSessionSlugs).toEqual(expectedFiltered);
    expect(res.markdown).toContain('## 3. 直近の完了タスク');
    expect(res.markdown).toContain('## 4. 廃棄ログ・再発防止メモ');
    expect(res.markdown).toContain('## 5. クォータ回復待ちの再検証');
    expect(res.markdown).toContain('1111111');
    expect(res.markdown).toContain('docs/discards/other-task.md');
    expect(res.markdown).toContain('reverify other-task');
    if (expectEmptyActive) {
      expect(res.markdown).toContain('- No active tasks in this session.');
      expect(res.markdown).not.toContain('| タスク (`slug`) |');
    } else {
      expect(res.markdown).toContain('| `own-task` |');
      expect(res.markdown).toContain('| `legacy-task` |');
      expect(res.markdown).not.toContain('| `other-task` |');
    }
    if (expectEmptyActions) {
      expect(res.markdown).toContain('- No pending decisions in this session.');
    } else {
      expect(res.markdown).toContain('- [ ] **`own-task`**');
      expect(res.markdown).toContain('- [ ] **`legacy-task`**');
      expect(res.markdown).not.toContain('- [ ] **`other-task`**');
    }
  });

  it('builds fresh and resumed consultation prompts with session scope and read-only other-session isolation', () => {
    const repo = makeTempDir();
    writeFiles(repo, {
      '.crucible-runtime/overview.md': sampleOverview,
      'specs/other-draft.md': '# Draft\n',
    });

    const sOwn = renameSession(repo, createSession(repo, 'Own').id, 'Own');
    const sOther = renameSession(repo, createSession(repo, 'Other').id, 'Other');
    claimTaskOwnership(repo, sOwn.id, 'own-task');
    claimTaskOwnership(repo, sOther.id, 'other-task');
    claimTaskOwnership(repo, sOther.id, 'other-draft');

    const ownLoaded = getSession(repo, sOwn.id)!;
    const freshPrompt = buildConsultationPrompt(repo, ownLoaded, 'Check status', true);
    expect(freshPrompt).toContain('## Current Session Scope');
    expect(freshPrompt).toContain(`\`${sOwn.id}\``);
    expect(freshPrompt).toContain('- **Active Task:** `own-task`');
    expect(freshPrompt).toContain('- **Owned Active Tasks:** `own-task`');
    expect(freshPrompt).toContain('| `own-task` |');
    expect(freshPrompt).toContain('| `legacy-task` |');
    expect(freshPrompt).not.toContain('| `other-task` |');
    expect(freshPrompt).toContain('## Other Chat Sessions (Read-Only — Do NOT Operate)');
    expect(freshPrompt).toContain(`- \`other-task\` (Owned by another session. Do not modify or run; owner: \`${sOther.id}\`)`);
    expect(freshPrompt).not.toContain('other-draft');

    // Resumed without includeRoleReminder remains exact
    expect(buildConsultationPrompt(repo, ownLoaded, 'Follow up', false, 'PF')).toBe('PF\n\nFollow up');
    // Resumed with includeRoleReminder includes active/owned tasks concisely
    const resumedWithReminder = buildConsultationPrompt(repo, ownLoaded, 'Follow up', false, 'PF', { includeRoleReminder: true });
    expect(resumedWithReminder).toContain('[Planning chat rule:');
    expect(resumedWithReminder).toContain('active=own-task, owned=[own-task]');
  });
});

describe('preflight session isolation & ChatViewProvider wiring', () => {
  it('isolates other-session draft specs, failing trials, worktrees, and referenced specs while keeping own and unassigned items', () => {
    const repo = makeTempDir();
    fs.mkdirSync(path.join(repo, '.crucible-runtime', 'worktrees', 'own-wt'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.crucible-runtime', 'worktrees', 'other-wt'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.crucible-runtime', 'worktrees', 'legacy-wt'), { recursive: true });
    writeFiles(repo, {
      'specs/own-wt.md': '# Own\n',
      'specs/other-wt.md': '# Other\n',
      'specs/other-draft.md': '# Draft\n',
      'specs/legacy-wt.md': '# Legacy\n',
      '.crucible-runtime/status/own-wt.json': JSON.stringify({ slug: 'own-wt', phase: 'VERIFY_FAILED', verifyPassed: false, verifyAttempts: 1 }),
      '.crucible-runtime/status/other-wt.json': JSON.stringify({ slug: 'other-wt', phase: 'VERIFY_FAILED', verifyPassed: false, verifyAttempts: 2 }),
      'docs/trials/legacy-wt.json': JSON.stringify({ slug: 'legacy-wt', status: 'FAILED', verify: { passed: false, failedStep: 'vitest' } }),
    });

    const otherOwners = new Map<string, string>([
      ['other-wt', 's-other'],
      ['other-draft', 's-other'],
    ]);

    const res = runConsultationPreflight(repo, {
      isFreshBackend: false,
      userMessage: 'Check specs/own-wt.md, specs/other-wt.md, and specs/legacy-wt.md',
      execGit: () => '?? specs/other-draft.md\n M src/shared.ts\n',
      sessionScope: { sessionId: 's-own', otherSessionOwners: otherOwners },
    });

    expect(res.findings).toEqual([
      { kind: 'active-worktree', summary: 'worktree "legacy-wt" (status: FAILED)' },
      { kind: 'other-session-worktree', summary: 'worktree "other-wt" (Owned by another session. Do not modify or run; owner: s-other, status: VERIFY_FAILED)' },
      { kind: 'active-worktree', summary: 'worktree "own-wt" (status: VERIFY_FAILED)' },
      { kind: 'failing-trial', summary: 'trial "legacy-wt" (status: FAILED, failedStep: vitest)' },
      { kind: 'failing-trial', summary: 'trial "own-wt" (status: VERIFY_FAILED, verifyAttempts: 1)' },
      { kind: 'spec-status', summary: 'Spec "specs/own-wt.md" has active worktree; status: VERIFY_FAILED, verifyAttempts: 1' },
      { kind: 'other-session-worktree', summary: 'Spec "specs/other-wt.md" (Owned by another session. Do not modify or run; owner: s-other; DO NOT MODIFY/RUN)' },
      { kind: 'spec-status', summary: 'Spec "specs/legacy-wt.md" has active worktree; status: FAILED, failedStep: vitest' },
      { kind: 'dirty-workspace', summary: 'Uncommitted workspace changes: 1 file(s) (src/shared.ts)' },
    ]);

    // When only other-session draft specs are dirty, dirty-workspace is omitted completely
    const draftOnly = runConsultationPreflight(repo, {
      isFreshBackend: false,
      userMessage: 'hello',
      execGit: () => '?? specs/other-draft.md\n',
      sessionScope: { sessionId: 's-own', otherSessionOwners: otherOwners },
    });
    expect(draftOnly.findings.some((f) => f.kind === 'dirty-workspace')).toBe(false);
  });

  it('passes sessionScope to runPreflight only when other sessions own tasks and syncs activeSlug', async () => {
    const repo = makeTempDir();
    writeFiles(repo, {
      '.crucible-runtime/worktrees/my-task/src/item.ts': 'export const item = 1;\n',
    });
    const opened: string[] = [];
    const preflightCalls: Array<{ isFreshBackend: boolean; userMessage: string; sessionScope?: PreflightSessionScope | undefined }> = [];
    const costImports: string[] = [];

    const provider = new ChatViewProvider(makeMinimalVscode(repo, opened), {
      notifyFn: () => {},
      importCostFn: (p) => { costImports.push(p.slug); },
      runPreflight: (_root, opts) => {
        preflightCalls.push(opts);
        return { section: '' };
      },
      startAgyTurnFn: (p) => {
        p.onDone?.({ kind: 'result', conversationId: 'conv-1', response: 'OK', isError: false });
        return { cancel() {} };
      },
    });

    const s1 = createSession(repo, 'Session 1');
    const s2 = createSession(repo, 'Session 2');
    claimTaskOwnership(repo, s1.id, 'my-task');

    await provider.handleMessage({ type: 'switchSession', sessionId: s1.id });
    await provider.handleMessage({ type: 'send', sessionId: s1.id, text: 'Turn on s1' });
    expect(preflightCalls[0]).toEqual({ isFreshBackend: true, userMessage: 'Turn on s1' });
    expect(costImports[0]).toBe('my-task');

    // peekPreferredSlug resolves worktree link via activeSlug
    await provider.handleMessage({ type: 'openFile', target: 'src/item.ts' });
    expect(opened[0]).toBe(path.join(repo, '.crucible-runtime', 'worktrees', 'my-task', 'src', 'item.ts'));

    // Now s2 runs while s1 owns 'my-task' -> sessionScope is passed
    await provider.handleMessage({ type: 'switchSession', sessionId: s2.id });
    await provider.handleMessage({ type: 'send', sessionId: s2.id, text: 'Turn on s2' });
    expect(preflightCalls[1]?.sessionScope?.sessionId).toBe(s2.id);
    expect(preflightCalls[1]?.sessionScope?.otherSessionOwners?.get('my-task')).toBe(s1.id);
  });
});
