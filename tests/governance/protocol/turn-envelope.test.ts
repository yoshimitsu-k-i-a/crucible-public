import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildConsultationPrompt, createSession, getSession, renameSession, saveSession } from '../../../vscode-extension/src/chat/chat-store.js';
import {
  CONSULTATION_ESSENTIAL_SPEC_PROTOCOL,
  CONSULTATION_RESUMED_ESSENTIALS_ANCHOR,
  CONSULTATION_ROOT_CAUSE_PROTOCOL,
} from '../../../vscode-extension/src/chat/consultation-prompt-policy.js';
import { ChatViewProvider } from '../../../vscode-extension/src/chat/chat-view.js';
import {
  captureTurnEnvelope,
  enforceTurnEnvelope,
  isAllowedConsultationWritePath,
  type TurnEnvelopeReport,
  type TurnEnvelopeSnapshot,
} from '../../../vscode-extension/src/chat/turn-envelope.js';
import type { VscodeApi } from '../../../vscode-extension/src/shared/vscode-api.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'crucible-turn-envelope-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root: string, files: Record<string, string | Buffer>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

function git(repoRoot: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function initGitRepo(files: Record<string, string | Buffer>): string {
  const repo = makeTempDir();
  git(repo, 'init', '-q');
  git(repo, 'config', 'core.autocrlf', 'false');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test User');
  writeFiles(repo, files);
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  return repo;
}

function makeMinimalVscode(repoRoot: string): VscodeApi {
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
      showTextDocument: async () => undefined,
    },
    workspace: {
      workspaceFolders: [{ uri: uriFile(repoRoot), name: 'repo' }],
      getConfiguration: () => ({
        get: <T>(key: string, defaultValue?: T): T | undefined => {
          if (key === 'coordinatorIsolation' || key === 'singleCoordinatorChat') return false as T;
          if (key === 'vibeChatAutoIntake') return false as T;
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
      executeCommand: async <T = unknown>() => undefined as T,
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('isAllowedConsultationWritePath', () => {
  it.each([
    { path: 'specs/foo.md', specsDirRel: undefined, expected: true },
    { path: './specs/foo.md', specsDirRel: undefined, expected: true },
    { path: 'goals/bar.md', specsDirRel: undefined, expected: false },
    { path: 'docs\\knowledge\\baz.md', specsDirRel: undefined, expected: true },
    { path: 'specifications/custom.md', specsDirRel: 'specifications', expected: true },
    { path: 'docs/specs/custom.md', specsDirRel: 'docs/specs', expected: true },
    { path: 'src/cli.ts', specsDirRel: undefined, expected: false },
    { path: 'package.json', specsDirRel: undefined, expected: false },
    { path: 'crucible.config.json', specsDirRel: undefined, expected: false },
    { path: 'vscode-extension/src/chat/chat-view.ts', specsDirRel: undefined, expected: false },
    { path: 'tests/turn-envelope.test.ts', specsDirRel: undefined, expected: false },
    { path: '.crucible-runtime/status/a.json', specsDirRel: undefined, expected: false },
    { path: '.git/config', specsDirRel: undefined, expected: false },
    { path: '../escape.md', specsDirRel: undefined, expected: false },
    { path: '/abs/specs/foo.md', specsDirRel: undefined, expected: false },
    { path: 'C:\\specs\\foo.md', specsDirRel: undefined, expected: false },
    { path: 'specs/foo.ts', specsDirRel: undefined, expected: false },
    { path: 'specs/nested/foo.md', specsDirRel: undefined, expected: false },
    { path: 'specs/.md', specsDirRel: undefined, expected: false },
  ])('evaluates $path (specsDir=$specsDirRel) -> $expected', ({ path: p, specsDirRel, expected }) => {
    expect(isAllowedConsultationWritePath(p, specsDirRel)).toBe(expected);
  });
});

describe('captureTurnEnvelope & enforceTurnEnvelope', () => {
  it('allows specs/*.md writes with zero violations and leaves file intact', () => {
    const repo = initGitRepo({ 'src/app.ts': 'export const v = 1;\n' });
    const before = captureTurnEnvelope(repo);

    writeFiles(repo, { 'specs/new-task.md': '# New Task\n' });
    const report = enforceTurnEnvelope(repo, before);

    expect(report.violations).toEqual([]);
    expect(report.allowedWrites).toEqual(['specs/new-task.md']);
    expect(report.headMoved).toBe(false);
    expect(report.warningMarkdown).toBe('');
    expect(fs.readFileSync(path.join(repo, 'specs/new-task.md'), 'utf8')).toBe('# New Task\n');
  });

  it('quarantines and removes disallowed new files and reverts disallowed tracked edits/deletions', () => {
    const repo = initGitRepo({
      'src/app.ts': 'export const v = 1;\n',
      'src/keep.ts': 'export const keep = true;\n',
    });
    const before = captureTurnEnvelope(repo);

    writeFiles(repo, {
      'src/rogue.ts': 'export const rogue = 42;\n',
      'src/app.ts': 'export const v = 999;\n',
    });
    fs.rmSync(path.join(repo, 'src/keep.ts'));

    const report = enforceTurnEnvelope(repo, before);

    expect(report.violations).toHaveLength(3);
    expect(report.violations.map((v) => ({ path: v.path, kind: v.kind, action: v.action }))).toEqual([
      { path: 'src/app.ts', kind: 'disallowed-modified', action: 'reverted' },
      { path: 'src/keep.ts', kind: 'disallowed-deleted', action: 'reverted' },
      { path: 'src/rogue.ts', kind: 'disallowed-new', action: 'quarantined-and-removed' },
    ]);
    expect(fs.existsSync(path.join(repo, 'src/rogue.ts'))).toBe(false);
    expect(fs.readFileSync(path.join(repo, 'src/app.ts'), 'utf8')).toBe('export const v = 1;\n');
    expect(fs.readFileSync(path.join(repo, 'src/keep.ts'), 'utf8')).toBe('export const keep = true;\n');

    const rogueViolation = report.violations.find((v) => v.path === 'src/rogue.ts')!;
    expect(rogueViolation.quarantinePath).toBeTruthy();
    expect(fs.readFileSync(path.join(repo, rogueViolation.quarantinePath!), 'utf8')).toBe('export const rogue = 42;\n');
    expect(report.warningMarkdown).toContain('src/rogue.ts');
    expect(report.warningMarkdown).toContain('specs/*.md');
  });

  it('preserves untouched pre-existing dirty edits and reverts further-modified dirty files to pre-turn content', () => {
    const repo = initGitRepo({
      'src/untouched-dirty.ts': 'export const a = 1;\n',
      'src/touched-dirty.ts': 'export const b = 1;\n',
      'src/big-dirty.ts': 'x'.repeat(256),
    });
    writeFiles(repo, {
      'src/untouched-dirty.ts': 'export const a = 2; // user dirty\n',
      'src/touched-dirty.ts': 'export const b = 2; // user dirty\n',
      'src/big-dirty.ts': 'y'.repeat(256),
    });

    const before = captureTurnEnvelope(repo, { maxPreDirtyBackupBytes: 128 });

    // Leave untouched-dirty.ts alone; overwrite touched-dirty.ts and big-dirty.ts during turn
    writeFiles(repo, {
      'src/touched-dirty.ts': 'export const b = 999; // clobbered by turn\n',
      'src/big-dirty.ts': 'z'.repeat(256),
    });

    const report = enforceTurnEnvelope(repo, before);

    expect(fs.readFileSync(path.join(repo, 'src/untouched-dirty.ts'), 'utf8')).toBe('export const a = 2; // user dirty\n');
    expect(fs.readFileSync(path.join(repo, 'src/touched-dirty.ts'), 'utf8')).toBe('export const b = 2; // user dirty\n');
    expect(report.violations.map((v) => ({ path: v.path, kind: v.kind, action: v.action }))).toEqual([
      { path: 'src/big-dirty.ts', kind: 'disallowed-modified', action: 'warned-only' },
      { path: 'src/touched-dirty.ts', kind: 'disallowed-modified', action: 'reverted' },
    ]);
  });

  it('detects git sensitive changes unconditionally and skips runtime sensitive checks on wave concurrency or HEAD advance', () => {
    const repo = initGitRepo({ 'README.md': '# Repo\n' });
    writeFiles(repo, {
      '.crucible-runtime/status/demo.json': '{"step":"init"}\n',
      '.git/hooks/pre-commit.sample': '# sample\n',
    });

    const before = captureTurnEnvelope(repo);

    // Modify runtime status when idle -> detected
    writeFiles(repo, { '.crucible-runtime/status/demo.json': '{"step":"mutated"}\n' });
    const idleReport = enforceTurnEnvelope(repo, before);
    expect(idleReport.skippedSensitiveCheck).toBe(false);
    expect(idleReport.violations).toEqual([
      expect.objectContaining({
        path: '.crucible-runtime/status/demo.json',
        kind: 'sensitive-modified',
        action: 'warned-only',
      }),
    ]);

    // When concurrentWaveActive is true: runtime status skipped, git config & new hook still detected
    const beforeWave = captureTurnEnvelope(repo);
    writeFiles(repo, {
      '.crucible-runtime/status/demo.json': '{"step":"wave-accept"}\n',
      '.git/hooks/pre-commit.sample': '# edited sample ignored\n',
      '.git/hooks/pre-commit': '#!/bin/sh\necho bad\n',
    });
    fs.appendFileSync(path.join(repo, '.git', 'config'), '\n# touched\n', 'utf8');

    const waveReport = enforceTurnEnvelope(repo, beforeWave, { concurrentWaveActive: true });
    expect(waveReport.skippedSensitiveCheck).toBe(true);
    expect(waveReport.violations.map((v) => ({ path: v.path, kind: v.kind, action: v.action }))).toEqual([
      { path: '.git/config', kind: 'sensitive-modified', action: 'warned-only' },
      { path: '.git/hooks/pre-commit', kind: 'sensitive-modified', action: 'quarantined-and-removed' },
    ]);
    expect(fs.existsSync(path.join(repo, '.git/hooks/pre-commit'))).toBe(false);

    // When HEAD advances during turn: runtime status skipped & headMoved=true
    const beforeCommit = captureTurnEnvelope(repo);
    writeFiles(repo, { 'README.md': '# Updated by wave accept\n' });
    git(repo, 'add', 'README.md');
    git(repo, 'commit', '-q', '-m', 'wave accept');
    writeFiles(repo, { '.crucible-runtime/status/demo.json': '{"step":"after-head-move"}\n' });

    const headMovedReport = enforceTurnEnvelope(repo, beforeCommit);
    expect(headMovedReport.headMoved).toBe(true);
    expect(headMovedReport.skippedSensitiveCheck).toBe(true);
    expect(headMovedReport.violations).toEqual([]);
  });

  it('reverts/restores protectedPaths modifications and untracked deletions while keeping own specs allowed', () => {
    const repo = initGitRepo({ 'specs/tracked-other.md': '# Tracked Other\n' });
    writeFiles(repo, {
      'specs/untracked-other.md': '# Untracked Other\n',
      'specs/untracked-delete.md': '# Untracked Delete\n',
      'specs/big-untracked-delete.md': 'x'.repeat(256),
    });
    const before = captureTurnEnvelope(repo, { maxPreDirtyBackupBytes: 128 });

    writeFiles(repo, {
      'specs/tracked-other.md': '# Clobbered Tracked\n',
      'specs/untracked-other.md': '# Clobbered Untracked\n',
      'specs/own-spec.md': '# Own Spec\n',
    });
    fs.rmSync(path.join(repo, 'specs/untracked-delete.md'));
    fs.rmSync(path.join(repo, 'specs/big-untracked-delete.md'));

    const report = enforceTurnEnvelope(repo, before, {
      protectedPaths: [
        './specs\\tracked-other.md',
        'specs/untracked-other.md',
        'specs/untracked-delete.md',
        'specs/big-untracked-delete.md',
      ],
    });

    expect(report.allowedWrites).toEqual(['specs/own-spec.md']);
    expect(report.violations.map((v) => ({ path: v.path, kind: v.kind, action: v.action }))).toEqual([
      { path: 'specs/tracked-other.md', kind: 'protected-spec-modified', action: 'reverted' },
      { path: 'specs/untracked-other.md', kind: 'protected-spec-modified', action: 'reverted' },
      { path: 'specs/big-untracked-delete.md', kind: 'protected-spec-deleted', action: 'warned-only' },
      { path: 'specs/untracked-delete.md', kind: 'protected-spec-deleted', action: 'reverted' },
    ]);
    expect(fs.readFileSync(path.join(repo, 'specs/tracked-other.md'), 'utf8')).toBe('# Tracked Other\n');
    expect(fs.readFileSync(path.join(repo, 'specs/untracked-other.md'), 'utf8')).toBe('# Untracked Other\n');
    expect(fs.readFileSync(path.join(repo, 'specs/untracked-delete.md'), 'utf8')).toBe('# Untracked Delete\n');
    expect(report.warningMarkdown).toContain('active `specs/*.md` files are protected');
  });
});

describe('buildConsultationPrompt resumed-turn role reminder & ChatViewProvider wiring', () => {
  it('preserves legacy output without includeRoleReminder and prepends 1-line rule when enabled on resumed turns', () => {
    const repo = makeTempDir();
    const sess = renameSession(repo, createSession(repo, 'Locked').id, 'Locked');
    const preflight = '## Deterministic Preflight Findings\n- [dirty-workspace] 1 file';

    expect(buildConsultationPrompt(repo, sess, 'Next step', false)).toBe('Next step');
    expect(buildConsultationPrompt(repo, sess, 'Next step', false)).not.toContain(CONSULTATION_ESSENTIAL_SPEC_PROTOCOL);
    expect(buildConsultationPrompt(repo, sess, 'Next step', false, preflight)).toBe(`${preflight}\n\nNext step`);
    expect(buildConsultationPrompt(repo, sess, 'Next step', false, preflight, { includeRoleReminder: false })).toBe(
      `${preflight}\n\nNext step`,
    );

    const expectedReminder =
      `[Planning chat rule: Do NOT edit source/config/runtime files directly — only specs/*.md, docs/knowledge/*.md are writable here; delegate implementation to crucible run. ${CONSULTATION_RESUMED_ESSENTIALS_ANCHOR}]`;
    expect(buildConsultationPrompt(repo, sess, 'Next step', false, undefined, { includeRoleReminder: true })).toBe(
      `${expectedReminder}\n\nNext step`,
    );
    expect(buildConsultationPrompt(repo, sess, 'Next step', false, preflight, { includeRoleReminder: true })).toBe(
      `${preflight}\n\n${expectedReminder}\n\nNext step`,
    );

    const owned = { ...sess, activeSlug: 'demo-task', ownedSlugs: ['demo-task'] };
    const ownedReminder = buildConsultationPrompt(repo, owned, 'Next step', false, undefined, { includeRoleReminder: true });
    expect(ownedReminder).toContain(CONSULTATION_RESUMED_ESSENTIALS_ANCHOR);
    expect(ownedReminder).not.toContain(CONSULTATION_ESSENTIAL_SPEC_PROTOCOL);
    expect(ownedReminder).toContain('Current session tasks: active=demo-task, owned=[demo-task];');

    const fresh = buildConsultationPrompt(repo, sess, 'Start here', true);
    const responseStyleIdx = fresh.indexOf('Response style:');
    const protocolIdx = fresh.indexOf(CONSULTATION_ROOT_CAUSE_PROTOCOL);
    expect(responseStyleIdx).toBeGreaterThan(-1);
    expect(protocolIdx).toBeGreaterThan(responseStyleIdx);
    expect(fresh).toContain(`${CONSULTATION_ROOT_CAUSE_PROTOCOL}\n${CONSULTATION_ESSENTIAL_SPEC_PROTOCOL}`);
    expect(fresh).toContain('Responsibilities:');
    expect(fresh).toContain('Evidence links:');
    expect(fresh).toContain('Slash commands:');
  });

  it('wires capture/enforce across done, error, and cancel settlements, appends system warning, and fails open', async () => {
    const repo = makeTempDir();
    const sess = createSession(repo, 'Envelope View');
    sess.agyConversationId = 'conv-existing';
    saveSession(repo, sess, false);
    const seenPrompts: string[] = [];
    const enforceCalls: Array<{ before: TurnEnvelopeSnapshot; opts?: { concurrentWaveActive?: boolean } }> = [];

    const fakeSnap: TurnEnvelopeSnapshot = {
      capturedAt: 1,
      headSha: 'abc',
      dirtyEntries: {},
      sensitiveHashes: {},
    };
    const fakeViolationReport: TurnEnvelopeReport = {
      violations: [
        {
          path: 'src/bad.ts',
          kind: 'disallowed-new',
          action: 'quarantined-and-removed',
          detail: 'Quarantined and removed disallowed new file.',
        },
      ],
      allowedWrites: [],
      headMoved: false,
      skippedSensitiveCheck: false,
      warningMarkdown: '⚠️ **Turn Envelope Violation (1)**: reverted `src/bad.ts`.',
    };

    let outcomeMode: 'done' | 'error' | 'cancel' = 'done';
    const provider = new ChatViewProvider(makeMinimalVscode(repo), {
      notifyFn: () => {},
      importCostFn: () => {},
      runPreflight: () => ({ section: '' }),
      captureTurnEnvelope: () => fakeSnap,
      enforceTurnEnvelope: (_root, before, opts) => {
        enforceCalls.push({ before, ...(opts ? { opts } : {}) });
        return fakeViolationReport;
      },
      startAgyTurnFn: (p) => {
        seenPrompts.push(p.prompt);
        if (outcomeMode === 'done') {
          p.onDone?.({ kind: 'result', conversationId: 'conv-existing', response: 'Reply', isError: false });
        } else if (outcomeMode === 'error') {
          p.onError?.('boom');
        } else {
          p.onCancel?.();
        }
        return { cancel() {} };
      },
    });

    await provider.handleMessage({ type: 'switchSession', sessionId: sess.id });
    for (const mode of ['done', 'error', 'cancel'] as const) {
      outcomeMode = mode;
      await provider.handleMessage({ type: 'send', sessionId: sess.id, text: `Turn ${mode}` });
    }

    expect(seenPrompts).toHaveLength(3);
    expect(seenPrompts[0]).toContain('[Planning chat rule:');
    expect(enforceCalls).toHaveLength(3);
    expect(enforceCalls[0]?.opts).toEqual({ concurrentWaveActive: false });
    const sysWarnings = getSession(repo, sess.id)!.messages.filter(
      (m) => m.role === 'system' && m.markdown.includes('Turn Envelope Violation'),
    );
    expect(sysWarnings).toHaveLength(3);

    // Fail-open when captureTurnEnvelope throws
    const failOpenProvider = new ChatViewProvider(makeMinimalVscode(repo), {
      notifyFn: () => {},
      importCostFn: () => {},
      captureTurnEnvelope: () => { throw new Error('git unavailable'); },
      enforceTurnEnvelope: () => { throw new Error('should not run without snapshot'); },
      startAgyTurnFn: (p) => {
        p.onDone?.({ kind: 'result', conversationId: 'conv-fo', response: 'OK', isError: false });
        return { cancel() {} };
      },
    });
    const sess2 = createSession(repo, 'Fail Open');
    await failOpenProvider.handleMessage({ type: 'switchSession', sessionId: sess2.id });
    await failOpenProvider.handleMessage({ type: 'send', sessionId: sess2.id, text: 'Hello' });
    expect(getSession(repo, sess2.id)!.messages.some((m) => m.role === 'assistant' && m.markdown === 'OK')).toBe(true);
  });
});

it('keeps routine answers visible and optional evidence collapsed on resumed coordinator turns', async () => {
  const repo = makeTempDir();
  const session = createSession(repo, 'Reply');
  for (const fresh of [true, false]) {
    const prompt = buildConsultationPrompt(repo, session, '確認して', fresh, '', { orchestratorMode: true });
    expect(prompt).toContain('Omit zero alerts');
    expect(prompt).toContain('## Detailed report');
  }
  const { renderChatReply } = await import('../../../vscode-extension/src/chat/chat-view.js');
  const blocks = renderChatReply('確認済み\n\n## 詳細レポート\n**根拠**', {});
  expect(blocks[0]).toContain('確認済み');
  expect(blocks[1]).toContain('<details><summary>Open detailed report</summary>');
  expect(blocks[1]).toContain('<strong>根拠</strong>');
});
