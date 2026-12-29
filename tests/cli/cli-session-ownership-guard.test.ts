import { execFileSync, type SpawnOptions, type spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../../src/cli.js';
import { DEFAULT_CONFIG } from '../../src/config.js';
import type { ForgeTaskResult } from '../../src/execution/forge/forge.js';
import {
  acceptWorktree,
  assertChatSessionTaskAccess,
  CHAT_SESSION_ENV_VAR,
  claimTaskOwnerIfChatWorkspace,
  discardWorktree,
  readActiveTaskOwner,
  startWorktree,
} from '../../src/execution/worktree/worktree.js';
import {
  parseSlashCommand,
  startAgyTurn,
  startSlashCommand,
  type StartAgyTurnParams,
  type StartSlashCommandParams,
} from '../../vscode-extension/src/chat/chat-runner.js';
import {
  claimTaskOwnership,
  createSession,
  getSession,
  getTaskOwner,
  loadSessionIndex,
  releaseTaskOwnership,
} from '../../vscode-extension/src/chat/chat-store.js';
import { ChatViewProvider } from '../../vscode-extension/src/chat/chat-view.js';
import type { Uri, VscodeApi, WebviewView } from '../../vscode-extension/src/shared/vscode-api.js';

const tempDirs: string[] = [];
const providers: ChatViewProvider[] = [];

function makeTempDir(prefix = 'crucible-cli-guard-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeIsolatedEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  if (!(CHAT_SESSION_ENV_VAR in extra)) delete env[CHAT_SESSION_ENV_VAR];
  delete env['CRUCIBLE_TIMEOUT_MS'];
  delete env['CRUCIBLE_VERIFY_LOCK'];
  return env;
}

function git(repoRoot: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function initGitRepo(extraFiles: Record<string, string> = {}): { repo: string; brainDir: string } {
  const repo = makeTempDir('crucible-cli-guard-repo-');
  const brainDir = makeTempDir('crucible-cli-guard-brain-');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'core.autocrlf', 'false');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test User');

  const files: Record<string, string> = {
    '.gitignore': '.crucible-runtime/\nnode_modules/\n',
    'crucible.config.json': JSON.stringify({
      ...structuredClone(DEFAULT_CONFIG),
      maxProductionLines: 3000,
      verifyCommands: [{ name: 'test', command: 'node -e "process.exit(0)"' }],
    }, null, 2),
    'src/seed.ts': 'export const SEED = 1;\n',
    ...extraFiles,
  };
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(repo, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  return { repo, brainDir };
}

function createFakeChild(exitCode = 0) {
  const child = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    stdin: PassThrough;
    kill: () => boolean;
  };
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.kill = () => true;
  queueMicrotask(() => {
    child.stdout.end();
    child.stderr.end();
    child.emit('close', exitCode);
  });
  return child;
}

function createChatHarness(repoRoot: string) {
  const agyCalls: StartAgyTurnParams[] = [];
  const slashCalls: StartSlashCommandParams[] = [];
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
        get: <T>(key: string, defaultValue?: T): T | undefined => (key === 'chatNotifyMode' ? ('off' as T) : defaultValue),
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
    brainDirs: [],
    streamPersistDebounceMs: 0,
    runPreflight: () => ({ section: '' }),
    startAgyTurnFn: (params) => {
      agyCalls.push(params);
      params.onDone?.({ kind: 'result', conversationId: 'conv-1', response: 'OK', isError: false });
      return { cancel() {} };
    },
    startSlashCommandFn: (params) => {
      slashCalls.push(params);
      params.onDone?.('OK');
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
  return { provider, agyCalls, slashCalls };
}

async function prepareWorktreeWithCommit(repo: string, slug: string, relPath: string, content: string): Promise<string> {
  fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'specs', `${slug}.md`), `# ${slug}\n\n## Target Scope\n- \`${relPath}\`\n`, 'utf8');
  const wt = await startWorktree({ repoRoot: repo, slug });
  const abs = path.join(wt.worktreePath, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  git(wt.worktreePath, 'add', '.');
  git(wt.worktreePath, 'commit', '-q', '-m', `feat(${slug}): add ${relPath}`);
  return wt.worktreePath;
}

function makeForgeResult(slug: string): ForgeTaskResult {
  return {
    slug,
    worktreePath: '',
    surgeonSummary: 'OK',
    verification: { targetDir: '', passed: true, productionFiles: 0, productionLines: 0, maxProductionLines: 0, steps: [] },
    trial: null,
    canMerge: true,
    digest: 'OK',
  };
}

afterEach(() => {
  while (providers.length > 0) {
    try { providers.pop()!.dispose(); } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('chat-runner & ChatViewProvider CRUCIBLE_CHAT_SESSION_ID propagation', () => {
  it.each([
    { label: 'trimmed session id', chatSessionId: '  s-chat-01  ', expected: 's-chat-01' },
    { label: 'omitted session id', chatSessionId: undefined, expected: undefined },
    { label: 'whitespace-only session id', chatSessionId: '   ', expected: undefined },
  ])('startAgyTurn propagates env safely ($label)', async ({ chatSessionId, expected }) => {
    const prevProcVal = process.env['CRUCIBLE_CHAT_SESSION_ID'];
    const repo = makeTempDir();
    const callerEnv: NodeJS.ProcessEnv = { PATH: process.env['PATH'] ?? '', CUSTOM_FLAG: '1' };
    const capturedEnvs: Array<NodeJS.ProcessEnv | undefined> = [];
    const spawnImpl = ((_cmd: string, _args: readonly string[], opts: SpawnOptions) => {
      capturedEnvs.push(opts.env);
      return createFakeChild(0);
    }) as unknown as typeof spawn;

    await new Promise<void>((resolve, reject) => {
      startAgyTurn({
        repoRoot: repo,
        model: 'gemini-pro-orchestrator-neon-xhigh',
        prompt: 'hello',
        ...(chatSessionId !== undefined ? { chatSessionId } : {}),
        env: callerEnv,
        executablePath: 'fake-agy',
        spawnImpl,
        onDone: () => resolve(),
        onError: (m) => reject(new Error(m)),
      });
    });

    expect(capturedEnvs).toHaveLength(1);
    expect(capturedEnvs[0]?.['CRUCIBLE_CHAT_SESSION_ID']).toBe(expected);
    expect(capturedEnvs[0]?.['CUSTOM_FLAG']).toBe('1');
    expect('CRUCIBLE_CHAT_SESSION_ID' in callerEnv).toBe(false);
    expect(process.env['CRUCIBLE_CHAT_SESSION_ID']).toBe(prevProcVal);
  });

  it.each([
    { label: 'trimmed session id (/verify)', cmd: '/verify demo-task', chatSessionId: ' s-slash-9 ', expected: 's-slash-9' },
    { label: 'trimmed session id (/run)', cmd: '/run demo-task', chatSessionId: 's-slash-forge', expected: 's-slash-forge' },
    { label: 'omitted session id', cmd: '/verify', chatSessionId: undefined, expected: undefined },
    { label: 'whitespace-only session id', cmd: '/verify', chatSessionId: ' \t ', expected: undefined },
  ])('startSlashCommand propagates env safely ($label)', async ({ cmd, chatSessionId, expected }) => {
    const prevProcVal = process.env['CRUCIBLE_CHAT_SESSION_ID'];
    const repo = makeTempDir();
    const callerEnv: NodeJS.ProcessEnv = { PATH: process.env['PATH'] ?? '', CUSTOM_FLAG: 'yes' };
    const capturedEnvs: Array<NodeJS.ProcessEnv | undefined> = [];
    const spawnImpl = ((_cmd: string, _args: readonly string[], opts: SpawnOptions) => {
      capturedEnvs.push(opts.env);
      return createFakeChild(0);
    }) as unknown as typeof spawn;

    await new Promise<void>((resolve, reject) => {
      startSlashCommand({
        repoRoot: repo,
        parsed: parseSlashCommand(cmd)!,
        ...(chatSessionId !== undefined ? { chatSessionId } : {}),
        cliPath: 'fake-cli.js',
        env: callerEnv,
        spawnImpl,
        onDone: () => resolve(),
        onError: (m) => reject(new Error(m)),
      });
    });

    expect(capturedEnvs).toHaveLength(1);
    expect(capturedEnvs[0]?.['CRUCIBLE_CHAT_SESSION_ID']).toBe(expected);
    expect(capturedEnvs[0]?.['CUSTOM_FLAG']).toBe('yes');
    expect('CRUCIBLE_CHAT_SESSION_ID' in callerEnv).toBe(false);
    expect(process.env['CRUCIBLE_CHAT_SESSION_ID']).toBe(prevProcVal);
  });

  it('ChatViewProvider forwards session.id as chatSessionId to startAgyTurnFn and startSlashCommandFn', async () => {
    const repo = makeTempDir();
    const s = createSession(repo, 'Session Env Wire');
    const { provider, agyCalls, slashCalls } = createChatHarness(repo);

    await provider.handleMessage({ type: 'switchSession', sessionId: s.id });
    await provider.handleMessage({ type: 'send', sessionId: s.id, text: 'Discuss architecture' });
    await provider.handleMessage({ type: 'send', sessionId: s.id, text: '/verify' });

    expect(agyCalls).toHaveLength(1);
    expect(agyCalls[0]!.chatSessionId).toBe(s.id);
    expect(slashCalls).toHaveLength(1);
    expect(slashCalls[0]!.chatSessionId).toBe(s.id);
  });
});

describe('readActiveTaskOwner & assertChatSessionTaskAccess unit cases', () => {
  it('handles missing, malformed, wrong schema, invalid sessionId, closed records, and matching vs mismatched access', () => {
    const repo = makeTempDir();
    const ownersPath = path.join(repo, '.crucible-runtime', 'chat-sessions', 'task-owners.json');

    expect(() => readActiveTaskOwner(repo, '../bad')).toThrow();
    expect(readActiveTaskOwner(repo, 'demo-task')).toBeNull();

    fs.mkdirSync(path.dirname(ownersPath), { recursive: true });
    fs.writeFileSync(ownersPath, '{corrupt', 'utf8');
    expect(readActiveTaskOwner(repo, 'demo-task')).toBeNull();

    fs.writeFileSync(ownersPath, JSON.stringify({ schemaVersion: 'wrong', owners: { 'demo-task': { state: 'active', sessionId: 's-1' } } }), 'utf8');
    expect(readActiveTaskOwner(repo, 'demo-task')).toBeNull();

    fs.writeFileSync(
      ownersPath,
      JSON.stringify({
        schemaVersion: 'crucible-task-owners-v1',
        owners: {
          'bad-sid': { slug: 'bad-sid', sessionId: '../bad', state: 'active' },
          'closed-task': { slug: 'closed-task', sessionId: 's-1', state: 'closed', closedReason: 'accepted' },
          'demo-task': { slug: 'demo-task', sessionId: 's-owner', state: 'active' },
        },
      }),
      'utf8',
    );
    expect(readActiveTaskOwner(repo, 'bad-sid')).toBeNull();
    expect(readActiveTaskOwner(repo, 'closed-task')).toBeNull();
    expect(readActiveTaskOwner(repo, 'demo-task')).toEqual({ slug: 'demo-task', sessionId: 's-owner', state: 'active' });

    // Unset/whitespace env and matching owner succeed
    expect(() => assertChatSessionTaskAccess({ repoRoot: repo, slug: 'demo-task', command: 'run', env: {} })).not.toThrow();
    expect(() => assertChatSessionTaskAccess({ repoRoot: repo, slug: 'demo-task', command: 'run', env: { [CHAT_SESSION_ENV_VAR]: '  ' } })).not.toThrow();
    expect(() => assertChatSessionTaskAccess({ repoRoot: repo, slug: 'demo-task', command: 'run', env: { [CHAT_SESSION_ENV_VAR]: ' s-owner ' } })).not.toThrow();

    // Mismatched session fails closed
    expect(() =>
      assertChatSessionTaskAccess({ repoRoot: repo, slug: 'demo-task', command: 'run', env: { [CHAT_SESSION_ENV_VAR]: 's-intruder' } }),
    ).toThrow(
      'Session scope violation: task "demo-task" is owned by chat session "s-owner", not "s-intruder". Switch to session "s-owner" or adopt ownership in Consultation Chat before running "crucible run demo-task".',
    );
  });
});

describe('runCli session ownership enforcement, auto-claim & worktree lifecycle sync', () => {
  it.each([
    { command: 'verify', argv: ['verify', 'owned-task', '--tier', 'fast'] },
    { command: 'run', argv: ['run', 'owned-task'] },
    { command: 'review', argv: ['review', 'owned-task'] },
    { command: 'merge', argv: ['merge', 'owned-task'] },
    { command: 'cancel', argv: ['cancel', 'owned-task', '--reason', 'nope'] },
    { command: 'cancel', argv: ['cancel', 'owned-task', '--reason', 'nope'] },
  ])('rejects cross-session "crucible $command" before side effects', async ({ command, argv }) => {
    const { repo } = initGitRepo();
    const sOwner = createSession(repo, 'Owner');
    const sOther = createSession(repo, 'Other');
    claimTaskOwnership(repo, sOwner.id, 'owned-task');

    const runForgeSpy = vi.fn();
    await expect(
      runCli([...argv, '--repo', repo], {
        env: makeIsolatedEnv({ [CHAT_SESSION_ENV_VAR]: sOther.id }),
        runForge: runForgeSpy,
      }),
    ).rejects.toThrow(
      `Session scope violation: task "owned-task" is owned by chat session "${sOwner.id}", not "${sOther.id}". Switch to session "${sOwner.id}" or adopt ownership in Consultation Chat before running "crucible ${command} owned-task".`,
    );

    expect(runForgeSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(repo, '.crucible-runtime', 'worktrees', 'owned-task'))).toBe(false);
    expect(getTaskOwner(repo, 'owned-task')?.sessionId).toBe(sOwner.id);
  });

  it('allows workspace verify, matching session, unassigned/closed tasks, and terminal runs without CRUCIBLE_CHAT_SESSION_ID', async () => {
    const { repo, brainDir } = initGitRepo({
      'specs/owned-task.md': '# owned-task\n\n## Target Scope\n- `src/owned.ts`\n',
      'specs/closed-task.md': '# closed-task\n\n## Target Scope\n- `src/closed.ts`\n',
      'specs/unassigned-task.md': '# unassigned-task\n\n## Target Scope\n- `src/unassigned.ts`\n',
    });
    const sOwner = createSession(repo, 'Owner');
    const sOther = createSession(repo, 'Other');
    claimTaskOwnership(repo, sOwner.id, 'owned-task');
    claimTaskOwnership(repo, sOwner.id, 'closed-task');
    releaseTaskOwnership(repo, 'closed-task', 'accepted');

    await prepareWorktreeWithCommit(repo, 'owned-task', 'src/owned.ts', 'export const OWNED = 1;\n');
    await prepareWorktreeWithCommit(repo, 'closed-task', 'src/closed.ts', 'export const CLOSED = 1;\n');
    await prepareWorktreeWithCommit(repo, 'unassigned-task', 'src/unassigned.ts', 'export const UNASSIGNED = 1;\n');

    // Workspace-wide verify (no <slug>) succeeds even for another chat session
    expect(
      await runCli(['verify', '--repo', repo], {
        env: makeIsolatedEnv({ CRUCIBLE_AGY_BRAIN_DIR: brainDir, [CHAT_SESSION_ENV_VAR]: sOther.id }),
      }),
    ).toBe(0);

    // Matching session succeeds on verify <slug> and forge
    expect(
      await runCli(['verify', 'owned-task', '--repo', repo], {
        env: makeIsolatedEnv({ CRUCIBLE_AGY_BRAIN_DIR: brainDir, [CHAT_SESSION_ENV_VAR]: sOwner.id }),
      }),
    ).toBe(0);

    const forgeCalls: string[] = [];
    expect(
      await runCli(['run', 'owned-task', '--repo', repo], {
        env: makeIsolatedEnv({ [CHAT_SESSION_ENV_VAR]: sOwner.id }),
        runForge: async (p) => {
          forgeCalls.push(p.slug);
          return makeForgeResult(p.slug);
        },
      }),
    ).toBe(0);
    expect(forgeCalls).toEqual(['owned-task']);

    // Unassigned & closed tasks succeed under sOther on verify
    expect(
      await runCli(['verify', 'unassigned-task', '--repo', repo], {
        env: makeIsolatedEnv({ CRUCIBLE_AGY_BRAIN_DIR: brainDir, [CHAT_SESSION_ENV_VAR]: sOther.id }),
      }),
    ).toBe(0);
    expect(
      await runCli(['verify', 'closed-task', '--repo', repo], {
        env: makeIsolatedEnv({ CRUCIBLE_AGY_BRAIN_DIR: brainDir, [CHAT_SESSION_ENV_VAR]: sOther.id }),
      }),
    ).toBe(0);

    // Terminal run (CRUCIBLE_CHAT_SESSION_ID unset) can operate on actively owned tasks
    expect(
      await runCli(['verify', 'owned-task', '--repo', repo], {
        env: makeIsolatedEnv({ CRUCIBLE_AGY_BRAIN_DIR: brainDir }),
      }),
    ).toBe(0);
  });

  it('auto-claims unowned/closed tasks only in chat workspaces and closes ownership on acceptWorktree / discardWorktree', async () => {
    // 1. Non-chat repo: claimTaskOwnerIfChatWorkspace & start/run never create .crucible-runtime/chat-sessions
    const { repo: nonChatRepo } = initGitRepo();
    claimTaskOwnerIfChatWorkspace({ repoRoot: nonChatRepo, slug: 'plain-task', env: makeIsolatedEnv({ [CHAT_SESSION_ENV_VAR]: 's-123' }) });
    expect(fs.existsSync(path.join(nonChatRepo, '.crucible-runtime', 'chat-sessions'))).toBe(false);

    expect(
      await runCli(['run', 'plain-task', '--repo', nonChatRepo], {
        env: makeIsolatedEnv({ [CHAT_SESSION_ENV_VAR]: 's-123' }),
        runForge: async (p) => makeForgeResult(p.slug),
      }),
    ).toBe(0);
    expect(fs.existsSync(path.join(nonChatRepo, '.crucible-runtime', 'chat-sessions'))).toBe(false);

    // 2. Chat-enabled repo: run claims unowned/closed tasks and updates session + index.json
    const { repo, brainDir } = initGitRepo({
      'specs/task-accept.md': '# task-accept\n\n## Target Scope\n- `src/accepted.ts`\n',
    });
    const s1 = createSession(repo, 'Primary Session');
    const chatEnv = makeIsolatedEnv({ CRUCIBLE_AGY_BRAIN_DIR: brainDir, [CHAT_SESSION_ENV_VAR]: s1.id });

    expect(
      await runCli(['run', 'task-accept', '--repo', repo], {
        env: chatEnv,
        runForge: async (p) => makeForgeResult(p.slug),
      }),
    ).toBe(0);
    expect(getTaskOwner(repo, 'task-accept')).toMatchObject({ slug: 'task-accept', sessionId: s1.id, state: 'active' });
    expect(getSession(repo, s1.id)?.ownedSlugs).toEqual(['task-accept']);
    expect(getSession(repo, s1.id)?.activeSlug).toBe('task-accept');
    expect(loadSessionIndex(repo).sessions.find((x) => x.id === s1.id)?.activeSlug).toBe('task-accept');

    let ownerDuringForge: ReturnType<typeof getTaskOwner> = null;
    expect(
      await runCli(['run', 'task-discard', '--repo', repo], {
        env: chatEnv,
        runForge: async (p) => {
          ownerDuringForge = getTaskOwner(repo, p.slug);
          return makeForgeResult(p.slug);
        },
      }),
    ).toBe(0);
    expect(ownerDuringForge).toMatchObject({ slug: 'task-discard', sessionId: s1.id, state: 'active' });
    expect(getSession(repo, s1.id)?.ownedSlugs).toEqual(['task-accept', 'task-discard']);
    expect(getSession(repo, s1.id)?.activeSlug).toBe('task-discard');

    // Commit changes in both worktrees and close via acceptWorktree + discardWorktree
    await prepareWorktreeWithCommit(repo, 'task-accept', 'src/accepted.ts', 'export const ACCEPTED = 1;\n');
    await prepareWorktreeWithCommit(repo, 'task-discard', 'src/discarded.ts', 'export const DISCARDED = 1;\n');

    await acceptWorktree({ repoRoot: repo, slug: 'task-accept', env: chatEnv });
    expect(getTaskOwner(repo, 'task-accept')).toBeNull();
    expect(getTaskOwner(repo, 'task-accept', { includeClosed: true })).toMatchObject({
      slug: 'task-accept',
      sessionId: s1.id,
      state: 'closed',
      closedReason: 'accepted',
    });
    expect(getSession(repo, s1.id)?.ownedSlugs).toEqual(['task-discard']);
    expect(getSession(repo, s1.id)?.activeSlug).toBe('task-discard');

    // Closed task can be re-claimed by another session via forge
    const s2 = createSession(repo, 'Second Session');
    await runCli(['run', 'task-accept', '--repo', repo], {
      env: makeIsolatedEnv({ [CHAT_SESSION_ENV_VAR]: s2.id }),
      runForge: async (p) => makeForgeResult(p.slug),
    });
    expect(getTaskOwner(repo, 'task-accept')).toMatchObject({ slug: 'task-accept', sessionId: s2.id, state: 'active' });

    await discardWorktree({ repoRoot: repo, slug: 'task-discard', reason: 'superceded', saveKnowledge: false, env: chatEnv });
    expect(getTaskOwner(repo, 'task-discard')).toBeNull();
    expect(getTaskOwner(repo, 'task-discard', { includeClosed: true })).toMatchObject({
      slug: 'task-discard',
      sessionId: s1.id,
      state: 'closed',
      closedReason: 'discarded',
    });
    expect(getSession(repo, s1.id)?.ownedSlugs).toBeUndefined();
    expect(getSession(repo, s1.id)?.activeSlug).toBeUndefined();
    expect(loadSessionIndex(repo).sessions.find((x) => x.id === s1.id)?.ownedSlugs).toBeUndefined();
  });
});
