import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  parseAgyStreamLine,
  type StartAgyTurnParams,
  type StartSlashCommandParams,
} from '../../../vscode-extension/src/chat/chat-runner.js';
import {
  claimTaskOwnership,
  createSession,
  getSession,
  getTaskOwner,
} from '../../../vscode-extension/src/chat/chat-store.js';
import { ChatViewProvider } from '../../../vscode-extension/src/chat/chat-view.js';
import { inspectConversationTranscript } from '../../../vscode-extension/src/chat/transcript-monitor.js';
import {
  captureTurnEnvelope,
  enforceTurnEnvelope,
  normalizeEnvelopeRepoPath,
  rebaseTurnEnvelopeSnapshotPaths,
  type TurnEnvelopeReport,
  type TurnEnvelopeSnapshot,
} from '../../../vscode-extension/src/chat/turn-envelope.js';
import type { Uri, VscodeApi, WebviewView } from '../../../vscode-extension/src/shared/vscode-api.js';

const tempDirs: string[] = [];
const providers: ChatViewProvider[] = [];
let baseGitRepo: string | undefined;

beforeAll(() => {
  baseGitRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-iso-base-'));
  git(baseGitRepo, 'init', '-q');
  git(baseGitRepo, 'config', 'core.autocrlf', 'false');
  git(baseGitRepo, 'config', 'user.email', 'test@example.com');
  git(baseGitRepo, 'config', 'user.name', 'Test User');
  writeFiles(baseGitRepo, { 'README.md': '# Repo\n' });
  git(baseGitRepo, 'add', '.');
  git(baseGitRepo, 'commit', '-q', '-m', 'init');
});

afterAll(() => {
  if (baseGitRepo) {
    fs.rmSync(baseGitRepo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    baseGitRepo = undefined;
  }
});

function makeTempDir(prefix = 'crucible-iso-'): string {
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
  fs.cpSync(baseGitRepo!, repo, { recursive: true });
  const keys = Object.keys(files);
  if (keys.length === 1 && files['README.md'] === '# Repo\n') {
    return repo;
  }
  writeFiles(repo, files);
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'seed');
  return repo;
}

function createProviderHarness(
  repoRoot: string,
  opts: {
    brainDirs?: readonly string[];
    onAgyStart?: (params: StartAgyTurnParams) => void;
    onSlashStart?: (params: StartSlashCommandParams) => void;
    enforceObserver?: (before: TurnEnvelopeSnapshot, enforceOpts: { concurrentWaveActive?: boolean; protectedPaths?: readonly string[]; ignorePaths?: readonly string[] } | undefined, report: TurnEnvelopeReport) => void;
  } = {},
) {
  const agyRuns = new Map<string, StartAgyTurnParams>();
  const slashRuns = new Map<string, StartSlashCommandParams>();
  const vscode: VscodeApi = {
    StatusBarAlignment: { Left: 1, Right: 2 },
    Uri: { file: (fsPath: string): Uri => ({ fsPath, toString: () => `file://${fsPath.replace(/\\/g, '/')}` }) },
    window: {
      terminals: [],
      state: { focused: true },
      createStatusBarItem: () => ({ text: '', show() {}, dispose() {} }),
      createTerminal: (o) => ({ name: o.name, show() {}, sendText() {} }),
      showQuickPick: async () => undefined,
      showInputBox: async () => undefined,
      showInformationMessage: async () => undefined,
      showWarningMessage: async () => undefined,
      showErrorMessage: async () => undefined,
      showTextDocument: async () => undefined,
    },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: repoRoot }, name: path.basename(repoRoot) }],
      getConfiguration: () => ({
        get: <T>(key: string, defaultValue?: T): T | undefined => {
          if (key === 'coordinatorIsolation' || key === 'singleCoordinatorChat') return false as T;
          if (key === 'chatNotifyMode') return 'off' as T;
          return defaultValue;
        },
      }),
      createFileSystemWatcher: () => ({
        dispose() {},
        onDidCreate: () => ({ dispose() {} }),
        onDidChange: () => ({ dispose() {} }),
        onDidDelete: () => ({ dispose() {} }),
      }),
    },
    commands: {
      registerCommand: () => ({ dispose() {} }),
      executeCommand: async <T = unknown>() => undefined as T,
    },
  };

  const provider = new ChatViewProvider(vscode, {
    brainDirs: opts.brainDirs ?? [],
    transcriptPollIntervalMs: 60_000,
    streamPersistDebounceMs: 0,
    runPreflight: () => ({ section: '' }),
    ...(opts.enforceObserver
      ? {
          enforceTurnEnvelope: (root, before, enforceOpts) => {
            const report = enforceTurnEnvelope(root, before, enforceOpts);
            opts.enforceObserver!(before, enforceOpts, report);
            return report;
          },
        }
      : {}),
    startAgyTurnFn: (params) => {
      if (params.chatSessionId) agyRuns.set(params.chatSessionId, params);
      opts.onAgyStart?.(params);
      return { cancel() {} };
    },
    startSlashCommandFn: (params) => {
      if (params.chatSessionId) slashRuns.set(params.chatSessionId, params);
      opts.onSlashStart?.(params);
      return { cancel() {} };
    },
  });
  providers.push(provider);

  const webviewView: WebviewView = {
    webview: {
      cspSource: 'https://file+.vscode-resource.vscode-cdn.net',
      options: {},
      html: '',
      postMessage: async () => true,
      onDidReceiveMessage: () => ({ dispose() {} }),
    },
    visible: true,
    onDidDispose: () => ({ dispose() {} }),
  };
  provider.resolveWebviewView(webviewView, {}, { isCancellationRequested: false });
  return { provider, agyRuns, slashRuns };
}

function emitTool(params: StartAgyTurnParams, toolName: string, targetPath?: string, stepIndex = 1): void {
  params.onActivity?.({
    kind: 'tool',
    stepIndex,
    state: 'done',
    toolName,
    detail: targetPath ? path.basename(targetPath) : toolName,
    output: '',
    ...(targetPath ? { targetPath } : {}),
  });
}

function finishAgy(params: StartAgyTurnParams, convId: string, response = 'Done'): void {
  params.onDone?.({ kind: 'result', conversationId: convId, response, isError: false });
}

function tickMs(ms = 5): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(() => {
  while (providers.length > 0) {
    try { providers.pop()!.dispose(); } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('chat-runner mutating tool targetPath extraction', () => {
  it.each([
    { tool: 'write_file', shape: 'args', payload: { args: { TargetFile: 'C:\\repo\\specs\\a.md' } }, expected: 'C:\\repo\\specs\\a.md' },
    { tool: 'edit_file', shape: 'tool_args', payload: { tool_args: { Path: './specs/b.md' } }, expected: './specs/b.md' },
    { tool: 'write_to_file', shape: 'tool_info.parameters object', payload: { tool_info: { parameters: { AbsolutePath: '/repo/specs/c.md' } } }, expected: '/repo/specs/c.md' },
    { tool: 'replace_file_content', shape: 'tool_info.parameters JSON string', payload: { tool_info: { parameters: JSON.stringify({ filePath: 'specs/d.md' }) } }, expected: 'specs/d.md' },
    { tool: 'multi_replace_file_content', shape: 'input path', payload: { input: { path: 'specs/e.md' } }, expected: 'specs/e.md' },
    { tool: 'delete_file', shape: 'arguments file_path', payload: { arguments: { file_path: 'specs/f.md' } }, expected: 'specs/f.md' },
    { tool: 'CREATE_FILE', shape: 'case-insensitive tool name', payload: { args: { Path: 'specs/g.md' } }, expected: 'specs/g.md' },
  ])('emits full raw targetPath for $tool ($shape)', ({ tool, payload, expected }) => {
    const evt = parseAgyStreamLine(JSON.stringify({
      event: 'step_update',
      step_update: { step_index: 2, step_type: 'tool', state: 'DONE', tool_name: tool, ...payload },
    }));
    expect(evt).toMatchObject({ kind: 'tool', toolName: tool, targetPath: expected });
  });

  it.each([
    { tool: 'read_file', args: { Path: 'specs/secret.md' } },
    { tool: 'run_command', args: { CommandLine: 'git status', Path: 'specs/ignored.md' } },
    { tool: 'grep_search', args: { Query: 'foo', Path: 'src/' } },
  ])('omits targetPath for non-mutation tool $tool', ({ tool, args }) => {
    const evt = parseAgyStreamLine(JSON.stringify({
      event: 'step_update',
      step_update: { step_index: 1, step_type: 'tool', state: 'DONE', tool_name: tool, args },
    }));
    expect(evt?.kind).toBe('tool');
    expect('targetPath' in (evt as Record<string, unknown>)).toBe(false);
  });
});

describe('transcript-monitor observedWritePaths extraction', () => {
  const writeTranscript = (brainDir: string, convId: string, rows: Array<Record<string, unknown>>) => {
    const p = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  };

  it('collects deduplicated observedWritePaths from parent and nested subagent mutations', () => {
    const root = makeTempDir();
    const brain = path.join(root, 'brain');
    writeTranscript(brain, 'child-sub', [
      { step_index: 0, type: 'USER_INPUT', content: 'write spec' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          { name: 'read_file', args: { Path: 'specs/read-only.md' } },
          { name: 'write_file', args: JSON.stringify({ Path: '"specs/sub-spec.md"' }) },
          { name: 'edit_file', args: { TargetFile: 'C:\\repo\\specs\\sub-edit.md' } },
        ],
      },
    ]);
    writeTranscript(brain, 'parent-conv', [
      { step_index: 0, type: 'USER_INPUT', content: 'go' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          { name: 'write_file', args: { Path: 'specs/parent-spec.md' } },
          { name: 'invoke_subagent', args: { Role: 'Writer' } },
        ],
      },
      { step_index: 2, type: 'GENERIC', content: 'Created the following subagent:\n{"conversationId":"child-sub"}' },
      { step_index: 3, type: 'SYSTEM_MESSAGE', content: '[Message] sender=child-sub content=done' },
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'edit_file', args: { Path: 'specs/sub-spec.md' } }],
      },
    ]);

    const snap = inspectConversationTranscript({ conversationId: 'parent-conv', brainDirs: [brain] })!;
    expect(snap.observedWritePaths).toEqual([
      'specs/parent-spec.md',
      'specs/sub-spec.md',
      'C:\\repo\\specs\\sub-edit.md',
    ]);
  });

  it('omits observedWritePaths when transcript only runs read-only or command tools', () => {
    const root = makeTempDir();
    const brain = path.join(root, 'brain');
    writeTranscript(brain, 'ro-conv', [
      { step_index: 0, type: 'USER_INPUT', content: 'inspect' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          { name: 'read_file', args: { Path: 'specs/a.md' } },
          { name: 'run_command', args: { CommandLine: 'git status' } },
        ],
      },
    ]);
    const snap = inspectConversationTranscript({ conversationId: 'ro-conv', brainDirs: [brain] })!;
    expect('observedWritePaths' in snap).toBe(false);
  });
});

describe('turn-envelope path normalization, rebase, and ignorePaths', () => {
  it('normalizes relative/absolute/backslash/casing paths and rejects escapes or runtime/git paths', () => {
    const repo = makeTempDir('crucible-norm-');
    writeFiles(repo, { 'specs/existing.md': '# existing\n' });
    const absExisting = path.join(repo, 'specs', 'existing.md');
    const absCased = process.platform === 'win32' ? absExisting.toUpperCase() : absExisting;

    const cases: Array<[string, string | null]> = [
      ['specs/foo.md', 'specs/foo.md'],
      ['./specs\\bar.md', 'specs/bar.md'],
      [absExisting, 'specs/existing.md'],
      [absCased, process.platform === 'win32' ? 'SPECS/EXISTING.MD' : 'specs/existing.md'],
      [path.join(repo, 'specs', 'nonexistent.md'), 'specs/nonexistent.md'],
      ['', null],
      ['   ', null],
      ['specs/foo.md\0bar', null],
      ['../outside.md', null],
      [path.resolve(repo, '..', 'outside.md'), null],
      ['.git/config', null],
      ['.crucible-runtime/crucible.db', null],
      [path.join(repo, '.git', 'hooks', 'pre-commit'), null],
    ];
    for (const [input, expected] of cases) {
      const actual = normalizeEnvelopeRepoPath(repo, input);
      if (process.platform === 'win32' && expected !== null) {
        expect(actual?.toLowerCase()).toBe(expected.toLowerCase());
      } else {
        expect(actual).toBe(expected);
      }
    }
  });

  it('skips ignorePaths for new, modified, and deleted untracked files without violations or allowedWrites', () => {
    const repo = initGitRepo({
      'specs/peer-tracked.md': '# Tracked v1\n',
    });
    writeFiles(repo, {
      'specs/peer-untracked.md': '# Untracked v1\n',
      'specs/peer-deleted.md': '# Untracked Del\n',
    });
    const before = captureTurnEnvelope(repo);

    writeFiles(repo, {
      'specs/peer-new.md': '# Peer New\n',
      'specs/peer-tracked.md': '# Tracked v2\n',
      'specs/peer-untracked.md': '# Untracked v2\n',
      'specs/own.md': '# Own\n',
    });
    fs.rmSync(path.join(repo, 'specs/peer-deleted.md'));

    const report = enforceTurnEnvelope(repo, before, {
      protectedPaths: ['specs/peer-deleted.md'],
      ignorePaths: ['specs/peer-new.md', 'specs/peer-tracked.md', 'specs/peer-untracked.md', 'specs/peer-deleted.md'],
    });
    expect(report.violations).toEqual([]);
    expect(report.allowedWrites).toEqual(['specs/own.md']);
    expect(fs.readFileSync(path.join(repo, 'specs/peer-new.md'), 'utf8')).toBe('# Peer New\n');
    expect(fs.readFileSync(path.join(repo, 'specs/peer-tracked.md'), 'utf8')).toBe('# Tracked v2\n');
    expect(fs.readFileSync(path.join(repo, 'specs/peer-untracked.md'), 'utf8')).toBe('# Untracked v2\n');
    expect(fs.existsSync(path.join(repo, 'specs/peer-deleted.md'))).toBe(false);
  });

  it('rebases dirtyEntries in place and returns false cleanly when git fails', () => {
    const repo = initGitRepo({ 'specs/tracked.md': 'v1\n' });
    writeFiles(repo, { 'specs/untracked.md': 'u1\n' });
    const snap = captureTurnEnvelope(repo);

    // Git error -> false and snapshot unchanged
    const beforeKeys = Object.keys(snap.dirtyEntries);
    expect(rebaseTurnEnvelopeSnapshotPaths(repo, snap, ['specs/untracked.md'], { execGit: () => null })).toBe(false);
    expect(Object.keys(snap.dirtyEntries)).toEqual(beforeKeys);

    // Modify both, then rebase
    writeFiles(repo, { 'specs/tracked.md': 'v2\n', 'specs/untracked.md': 'u2\n' });
    expect(rebaseTurnEnvelopeSnapshotPaths(repo, snap, ['specs/tracked.md', 'specs/untracked.md'])).toBe(true);
    expect(snap.dirtyEntries['specs/tracked.md']?.backupContent?.toString('utf8')).toBe('v2\n');
    expect(snap.dirtyEntries['specs/untracked.md']?.backupContent?.toString('utf8')).toBe('u2\n');

    // Delete untracked -> clean status removes entry
    fs.rmSync(path.join(repo, 'specs/untracked.md'));
    expect(rebaseTurnEnvelopeSnapshotPaths(repo, snap, ['specs/untracked.md'])).toBe(true);
    expect('specs/untracked.md' in snap.dirtyEntries).toBe(false);
  });
});

describe('ChatViewProvider concurrent session Turn Envelope isolation', () => {
  it('A finishes before B (new spec): preserves specs/task-a.md, zero violations, clean ownership', async () => {
    const repo = initGitRepo({ 'README.md': '# Repo\n' });
    const sA = createSession(repo, 'Session A');
    const sB = createSession(repo, 'Session B');
    const { provider, agyRuns } = createProviderHarness(repo);

    await provider.handleMessage({ type: 'send', sessionId: sA.id, text: 'Draft A' });
    await provider.handleMessage({ type: 'send', sessionId: sB.id, text: 'Read & Draft B' });
    const runA = agyRuns.get(sA.id)!;
    const runB = agyRuns.get(sB.id)!;

    writeFiles(repo, { 'specs/task-a.md': '# Task A\n' });
    emitTool(runA, 'write_file', path.join(repo, 'specs', 'task-a.md'));
    finishAgy(runA, 'conv-a');

    writeFiles(repo, { 'specs/task-b.md': '# Task B\n' });
    emitTool(runB, 'write_file', 'specs/task-b.md');
    finishAgy(runB, 'conv-b');

    expect(fs.readFileSync(path.join(repo, 'specs/task-a.md'), 'utf8')).toBe('# Task A\n');
    expect(fs.readFileSync(path.join(repo, 'specs/task-b.md'), 'utf8')).toBe('# Task B\n');
    expect(getTaskOwner(repo, 'task-a')?.sessionId).toBe(sA.id);
    expect(getTaskOwner(repo, 'task-b')?.sessionId).toBe(sB.id);
    expect(getSession(repo, sB.id)?.ownedSlugs).toEqual(['task-b']);
    expect(getSession(repo, sB.id)?.messages.filter((m) => m.role === 'system')).toEqual([]);
  });

  it('B finishes while A is still running (new spec): B does not steal task-a or pollute activeSlug', async () => {
    const repo = initGitRepo({ 'README.md': '# Repo\n' });
    const sA = createSession(repo, 'Session A');
    const sB = createSession(repo, 'Session B');
    const { provider, agyRuns } = createProviderHarness(repo);

    await provider.handleMessage({ type: 'send', sessionId: sA.id, text: 'Draft A' });
    await provider.handleMessage({ type: 'send', sessionId: sB.id, text: 'Check repo' });
    const runA = agyRuns.get(sA.id)!;
    const runB = agyRuns.get(sB.id)!;

    writeFiles(repo, { 'specs/task-a.md': '# Task A\n' });
    emitTool(runA, 'write_file', 'specs/task-a.md');

    emitTool(runB, 'read_file', 'README.md', 1);
    emitTool(runB, 'run_command', undefined, 2);
    finishAgy(runB, 'conv-b');

    expect(fs.existsSync(path.join(repo, 'specs/task-a.md'))).toBe(true);
    expect(getTaskOwner(repo, 'task-a')).toBeNull();
    expect(getSession(repo, sB.id)?.activeSlug).toBeUndefined();
    expect(getSession(repo, sB.id)?.messages.filter((m) => m.role === 'system')).toEqual([]);

    finishAgy(runA, 'conv-a');
    expect(getTaskOwner(repo, 'task-a')?.sessionId).toBe(sA.id);
    expect(getSession(repo, sA.id)?.activeSlug).toBe('task-a');
    expect(getSession(repo, sA.id)?.messages.filter((m) => m.role === 'system')).toEqual([]);
  });

  it.each([
    { tracked: false, order: 'A-before-B' as const },
    { tracked: true, order: 'A-before-B' as const },
    { tracked: false, order: 'B-while-A-running' as const },
    { tracked: true, order: 'B-while-A-running' as const },
  ])('preserves already-owned spec update v1->v2 (tracked=$tracked, order=$order)', async ({ tracked, order }) => {
    const repo = tracked
      ? initGitRepo({ 'specs/task-a.md': '# v1\n' })
      : initGitRepo({ 'README.md': '# Repo\n' });
    if (!tracked) writeFiles(repo, { 'specs/task-a.md': '# v1\n' });
    const sA = createSession(repo, 'Session A');
    const sB = createSession(repo, 'Session B');
    claimTaskOwnership(repo, sA.id, 'task-a');

    const { provider, agyRuns } = createProviderHarness(repo);
    await provider.handleMessage({ type: 'send', sessionId: sA.id, text: 'Update A' });
    await provider.handleMessage({ type: 'send', sessionId: sB.id, text: 'Read only B' });
    const runA = agyRuns.get(sA.id)!;
    const runB = agyRuns.get(sB.id)!;

    writeFiles(repo, { 'specs/task-a.md': '# v2\n' });
    emitTool(runA, 'edit_file', 'specs/task-a.md');
    emitTool(runB, 'read_file', 'README.md');

    if (order === 'A-before-B') {
      finishAgy(runA, 'conv-a');
      finishAgy(runB, 'conv-b');
    } else {
      finishAgy(runB, 'conv-b');
      finishAgy(runA, 'conv-a');
    }

    expect(fs.readFileSync(path.join(repo, 'specs/task-a.md'), 'utf8')).toBe('# v2\n');
    expect(getSession(repo, sA.id)?.messages.filter((m) => m.role === 'system')).toEqual([]);
    expect(getSession(repo, sB.id)?.messages.filter((m) => m.role === 'system')).toEqual([]);
  });

  it.each([
    { tamperMode: 'edit_file' as const },
    { tamperMode: 'run_command' as const },
  ])('reverts peer tampering back to v2 after rebase (via $tamperMode)', async ({ tamperMode }) => {
    const repo = initGitRepo({ 'README.md': '# Repo\n' });
    const sA = createSession(repo, 'Session A');
    const sB = createSession(repo, 'Session B');
    const { provider, agyRuns } = createProviderHarness(repo);

    await provider.handleMessage({ type: 'send', sessionId: sA.id, text: 'Write A' });
    await provider.handleMessage({ type: 'send', sessionId: sB.id, text: 'Tamper B' });
    const runA = agyRuns.get(sA.id)!;
    const runB = agyRuns.get(sB.id)!;

    writeFiles(repo, { 'specs/task-a.md': '# v2\n' });
    emitTool(runA, 'write_file', 'specs/task-a.md');
    finishAgy(runA, 'conv-a');

    // B tampers with A's newly claimed spec after A finished
    writeFiles(repo, { 'specs/task-a.md': '# v_bad\n' });
    if (tamperMode === 'edit_file') emitTool(runB, 'edit_file', 'specs/task-a.md');
    else emitTool(runB, 'run_command');
    finishAgy(runB, 'conv-b');

    expect(fs.readFileSync(path.join(repo, 'specs/task-a.md'), 'utf8')).toBe('# v2\n');
    const warnings = getSession(repo, sB.id)!.messages.filter((m) => m.role === 'system');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.markdown).toContain('protected-spec-modified');
  });

  it('handles out-of-process peer claim/update safely while still protecting same-ms pre-existing owner', async () => {
    const repo = initGitRepo({ 'specs/pre-owned.md': '# pre v1\n' });
    const sExt = createSession(repo, 'External Window');
    const sB = createSession(repo, 'Local B');
    claimTaskOwnership(repo, sExt.id, 'pre-owned');
    claimTaskOwnership(repo, sExt.id, 'ext-updated');
    writeFiles(repo, { 'specs/ext-updated.md': '# ext v1\n' });

    const { provider, agyRuns } = createProviderHarness(repo);
    // Start B immediately (same ms possible for pre-owned)
    await provider.handleMessage({ type: 'send', sessionId: sB.id, text: 'Run B' });
    const runB = agyRuns.get(sB.id)!;

    // External window creates ext-new and updates ext-updated (advance clock >= 2ms so updatedAt changes)
    await tickMs(5);
    writeFiles(repo, {
      'specs/ext-new.md': '# ext new\n',
      'specs/ext-updated.md': '# ext v2\n',
      'specs/pre-owned.md': '# tampered by B\n',
    });
    claimTaskOwnership(repo, sExt.id, 'ext-new');
    claimTaskOwnership(repo, sExt.id, 'ext-updated');
    emitTool(runB, 'edit_file', 'specs/pre-owned.md');
    finishAgy(runB, 'conv-b');

    expect(fs.readFileSync(path.join(repo, 'specs/ext-new.md'), 'utf8')).toBe('# ext new\n');
    expect(fs.readFileSync(path.join(repo, 'specs/ext-updated.md'), 'utf8')).toBe('# ext v2\n');
    expect(fs.readFileSync(path.join(repo, 'specs/pre-owned.md'), 'utf8')).toBe('# pre v1\n');
    expect(getTaskOwner(repo, 'ext-new')?.sessionId).toBe(sExt.id);
    const warnings = getSession(repo, sB.id)!.messages.filter((m) => m.role === 'system');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.markdown).toContain('specs/pre-owned.md');
    expect(warnings[0]!.markdown).toContain('protected-spec-modified');
  });

  it('attributes subagent transcript writes to A before enforcement when B runs concurrently', async () => {
    const repo = initGitRepo({ 'README.md': '# Repo\n' });
    const brain = path.join(repo, '.test-brain');
    const writeTr = (convId: string, rows: Array<Record<string, unknown>>) => {
      const p = path.join(brain, convId, '.system_generated', 'logs', 'transcript.jsonl');
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    };
    writeTr('sub-a', [
      { step_index: 0, type: 'USER_INPUT', content: 'draft sub-spec' },
      { step_index: 1, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'write_file', args: { Path: 'specs/sub-spec.md' } }] },
    ]);
    writeTr('parent-a', [
      { step_index: 0, type: 'USER_INPUT', content: 'go' },
      { step_index: 1, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Spec Writer' } }] },
      { step_index: 2, type: 'GENERIC', content: 'Created the following subagent:\n{"conversationId":"sub-a"}' },
      { step_index: 3, type: 'SYSTEM_MESSAGE', content: '[Message] sender=sub-a content=done' },
    ]);

    const sA = createSession(repo, 'Subagent A');
    const sB = createSession(repo, 'Concurrent B');
    const { provider, agyRuns } = createProviderHarness(repo, { brainDirs: [brain] });

    await provider.handleMessage({ type: 'send', sessionId: sA.id, text: 'Use subagent' });
    await provider.handleMessage({ type: 'send', sessionId: sB.id, text: 'Read B' });
    const runA = agyRuns.get(sA.id)!;
    const runB = agyRuns.get(sB.id)!;

    emitTool(runA, 'invoke_subagent');
    writeFiles(repo, { 'specs/sub-spec.md': '# Sub Spec\n' });
    finishAgy(runA, 'parent-a');
    finishAgy(runB, 'conv-b');

    expect(fs.readFileSync(path.join(repo, 'specs/sub-spec.md'), 'utf8')).toBe('# Sub Spec\n');
    expect(getTaskOwner(repo, 'sub-spec')?.sessionId).toBe(sA.id);
    expect(getSession(repo, sB.id)?.activeSlug).toBeUndefined();
    expect(getSession(repo, sB.id)?.messages.filter((m) => m.role === 'system')).toEqual([]);
  });

  it('suppresses runtime sensitive warnings on concurrent /run while guarding .git/config and hooks', async () => {
    const repo = initGitRepo({ 'README.md': '# Repo\n' });
    writeFiles(repo, {
      '.crucible-runtime/crucible.db': 'db-v1',
      '.crucible-runtime/status/alpha.json': '{"state":"init"}\n',
    });
    const sA = createSession(repo, 'Forge A');
    const sB = createSession(repo, 'Chat B');
    const seenOpts: Array<{ concurrentWaveActive?: boolean } | undefined> = [];

    const { provider, agyRuns, slashRuns } = createProviderHarness(repo, {
      enforceObserver: (_b, o) => { seenOpts.push(o); },
    });

    await provider.handleMessage({ type: 'send', sessionId: sA.id, text: '/run alpha' });
    await provider.handleMessage({ type: 'send', sessionId: sB.id, text: 'Review B' });
    const slashA = slashRuns.get(sA.id)!;
    const runB = agyRuns.get(sB.id)!;

    writeFiles(repo, {
      '.crucible-runtime/crucible.db': 'db-v2',
      '.crucible-runtime/status/alpha.json': '{"state":"forging"}\n',
    });
    finishAgy(runB, 'conv-b');
    slashA.onDone?.('Forged');

    expect(seenOpts.at(-1)?.concurrentWaveActive).toBe(true);
    expect(getSession(repo, sB.id)?.messages.filter((m) => m.role === 'system')).toEqual([]);

    // Now test .git/config + .git/hooks/* still strictly enforced even during concurrentWaveActive
    const sC = createSession(repo, 'Forge C');
    const sD = createSession(repo, 'Chat D');
    await provider.handleMessage({ type: 'send', sessionId: sC.id, text: '/run beta' });
    await provider.handleMessage({ type: 'send', sessionId: sD.id, text: 'Bad D' });
    const slashC = slashRuns.get(sC.id)!;
    const runD = agyRuns.get(sD.id)!;

    writeFiles(repo, { '.git/hooks/pre-commit': '#!/bin/sh\nexit 1\n' });
    fs.appendFileSync(path.join(repo, '.git', 'config'), '\n# tamper\n', 'utf8');
    finishAgy(runD, 'conv-d');
    slashC.onDone?.('Done');

    const warningsD = getSession(repo, sD.id)!.messages.filter((m) => m.role === 'system');
    expect(warningsD).toHaveLength(1);
    expect(warningsD[0]!.markdown).toContain('.git/config');
    expect(warningsD[0]!.markdown).toContain('.git/hooks/pre-commit');
    expect(fs.existsSync(path.join(repo, '.git/hooks/pre-commit'))).toBe(false);
  });

  it('preserves single-session non-concurrent behavior and avoids claiming on read-only tools', async () => {
    const repo = initGitRepo({ 'README.md': '# Repo\n' });
    const sRead = createSession(repo, 'Read Only');
    const sShell = createSession(repo, 'Shell');
    const seenOpts: Array<{ concurrentWaveActive?: boolean } | undefined> = [];

    const { provider, agyRuns } = createProviderHarness(repo, {
      enforceObserver: (_b, o) => { seenOpts.push(o); },
    });

    await provider.handleMessage({ type: 'send', sessionId: sRead.id, text: 'Inspect' });
    const r1 = agyRuns.get(sRead.id)!;
    writeFiles(repo, { 'specs/manual-spec.md': '# Manual\n' });
    emitTool(r1, 'read_file', 'README.md');
    finishAgy(r1, 'conv-r1');

    expect(seenOpts[0]).toEqual({ concurrentWaveActive: false });
    expect(getTaskOwner(repo, 'manual-spec')).toBeNull();

    await provider.handleMessage({ type: 'send', sessionId: sShell.id, text: 'Create via shell' });
    const r2 = agyRuns.get(sShell.id)!;
    writeFiles(repo, { 'specs/shell-spec.md': '# Shell\n' });
    emitTool(r2, 'run_command');
    finishAgy(r2, 'conv-r2');

    expect(seenOpts[1]).toEqual({ concurrentWaveActive: false });
    expect(getTaskOwner(repo, 'shell-spec')?.sessionId).toBe(sShell.id);
  });
});
