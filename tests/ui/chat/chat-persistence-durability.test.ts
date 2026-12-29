import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess, spawn } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createSession,
  getSession,
  loadSessionIndex,
  loadSessionIndexDetailed,
  readSessionFileDetailed,
  saveSession,
  upsertMessage,
  writeFileAtomic,
} from '../../../vscode-extension/src/chat/chat-store.js';
import { startAgyTurn, type StartAgyTurnParams } from '../../../vscode-extension/src/chat/chat-runner.js';
import { ChatViewProvider, type ChatViewDeps } from '../../../vscode-extension/src/chat/chat-view.js';
import { activateWithApi, deactivate } from '../../../vscode-extension/src/extension.js';
import type {
  ExtensionContext,
  Uri,
  VscodeApi,
  Webview,
  WebviewView,
  WebviewViewProvider,
} from '../../../vscode-extension/src/shared/vscode-api.js';

const tempDirs: string[] = [];
const providersToDispose: ChatViewProvider[] = [];

function makeTempDir(prefix = 'crucible-chat-durability-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeErrno(code: string, message = code): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

function createFakeChild() {
  const child = new EventEmitter() as unknown as ChildProcess & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    killedWith: Array<NodeJS.Signals | number | undefined>;
    kill: (signal?: NodeJS.Signals | number) => boolean;
  };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killedWith = [];
  child.kill = (signal?: NodeJS.Signals | number) => {
    child.killedWith.push(signal);
    return true;
  };
  return child;
}

function createHarness(root: string, deps: ChatViewDeps = {}) {
  const posted: Array<Record<string, unknown>> = [];
  const warningMessages: string[] = [];
  const viewDisposables: Array<() => void> = [];
  let onDidReceiveMessage: ((msg: unknown) => unknown) | undefined;
  let registeredProvider: WebviewViewProvider | undefined;

  const webview: Webview = {
    cspSource: 'https://file+.vscode-resource.vscode-cdn.net',
    options: {},
    html: '',
    postMessage: async (msg) => {
      posted.push(msg as Record<string, unknown>);
      return true;
    },
    onDidReceiveMessage: (cb) => {
      onDidReceiveMessage = cb;
      return { dispose() { onDidReceiveMessage = undefined; } };
    },
  };
  const webviewView: WebviewView = {
    webview,
    visible: true,
    onDidDispose: (cb) => {
      viewDisposables.push(cb);
      return { dispose() {} };
    },
  };
  const vscode: VscodeApi = {
    StatusBarAlignment: { Left: 1, Right: 2 },
    Uri: { file: (fsPath: string): Uri => ({ fsPath }) },
    window: {
      terminals: [],
      state: { focused: true },
      createStatusBarItem: () => ({ text: '', show() {}, dispose() {} }),
      createTerminal: (o) => ({ name: o.name, show() {}, sendText() {} }),
      showQuickPick: async () => undefined,
      showInputBox: async () => undefined,
      showInformationMessage: async () => undefined,
      showWarningMessage: async (msg) => {
        warningMessages.push(msg);
        return undefined;
      },
      showErrorMessage: async () => undefined,
      showTextDocument: async () => undefined,
      registerWebviewViewProvider: (_id, provider) => {
        registeredProvider = provider;
        return { dispose() {} };
      },
    },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: root }, name: path.basename(root) }],
      getConfiguration: () => ({
        get: <T>(key: string, defaultValue?: T): T | undefined => {
          if (key === 'coordinatorIsolation' || key === 'singleCoordinatorChat') return false as T;
          if (key === 'vibeChatAutoIntake') return false as T;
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
  const context: ExtensionContext = { subscriptions: [] };
  const cancelToken = { isCancellationRequested: false };
  const provider = new ChatViewProvider(vscode, { brainDirs: [], ...deps });
  providersToDispose.push(provider);
  provider.resolveWebviewView(webviewView, {}, cancelToken);

  return {
    vscode,
    context,
    provider,
    webviewView,
    posted,
    warningMessages,
    getRegisteredProvider: () => registeredProvider,
    fireMessage: (msg: unknown) => onDidReceiveMessage?.(msg),
    fireViewDispose: () => {
      for (const cb of [...viewDisposables]) cb();
    },
    resolveFreshView: () => {
      const nextPosted: Array<Record<string, unknown>> = [];
      const fresh = new ChatViewProvider(vscode, { brainDirs: [], ...deps });
      providersToDispose.push(fresh);
      const freshView: WebviewView = {
        webview: {
          ...webview,
          postMessage: async (m) => {
            nextPosted.push(m as Record<string, unknown>);
            return true;
          },
        },
        visible: true,
        onDidDispose: () => ({ dispose() {} }),
      };
      fresh.resolveWebviewView(freshView, {}, cancelToken);
      return { provider: fresh, posted: nextPosted };
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  deactivate();
  while (providersToDispose.length > 0) {
    try { providersToDispose.pop()!.dispose(); } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('chat-store atomic I/O, lock retries, index protection, and upsertMessage', () => {
  it('retries writeFileAtomic on transient locks, uses win32 copyFileSync fallback, and cleans temp files', () => {
    const dir = makeTempDir();
    const target = path.join(dir, 'nested', 'session.json');

    const lockCases: Array<{
      label: string;
      platform: NodeJS.Platform;
      renameErrors: NodeJS.ErrnoException[];
      copyErrors?: NodeJS.ErrnoException[];
      shouldThrow?: RegExp;
      expectCopyCalls: number;
    }> = [
      { label: 'win32 EBUSY rename recovers on 3rd try', platform: 'win32', renameErrors: [makeErrno('EBUSY'), makeErrno('EPERM')], expectCopyCalls: 0 },
      { label: 'linux EBUSY rename recovers', platform: 'linux', renameErrors: [makeErrno('EBUSY')], expectCopyCalls: 0 },
      { label: 'linux EPERM does not retry', platform: 'linux', renameErrors: [makeErrno('EPERM')], shouldThrow: /EPERM/, expectCopyCalls: 0 },
      { label: 'win32 falls back to copyFileSync and retries up to 2 times', platform: 'win32', renameErrors: [makeErrno('EBUSY'), makeErrno('EPERM'), makeErrno('EACCES')], copyErrors: [makeErrno('EBUSY'), makeErrno('EACCES')], expectCopyCalls: 3 },
      { label: 'win32 rethrows after copyFileSync exhausts 2 retries', platform: 'win32', renameErrors: [makeErrno('EPERM'), makeErrno('EPERM'), makeErrno('EACCES')], copyErrors: [makeErrno('EBUSY'), makeErrno('EBUSY'), makeErrno('EBUSY')], shouldThrow: /EBUSY/, expectCopyCalls: 3 },
    ];

    for (const tc of lockCases) {
      let renameCalls = 0;
      let copyCalls = 0;
      let unlinkedTmp: string | undefined;
      let writtenTmp: string | undefined;
      const fsOps = {
        mkdirSync: fs.mkdirSync,
        writeFileSync: (p: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, opts?: fs.WriteFileOptions) => {
          writtenTmp = String(p);
          return fs.writeFileSync(p, data, opts);
        },
        renameSync: (src: fs.PathLike, dest: fs.PathLike) => {
          renameCalls += 1;
          const err = tc.renameErrors[renameCalls - 1];
          if (err) throw err;
          fs.renameSync(src, dest);
        },
        copyFileSync: (src: fs.PathLike, dest: fs.PathLike) => {
          copyCalls += 1;
          const err = tc.copyErrors?.[copyCalls - 1];
          if (err) throw err;
          fs.copyFileSync(src, dest);
        },
        existsSync: fs.existsSync,
        unlinkSync: (p: fs.PathLike) => {
          unlinkedTmp = String(p);
          fs.unlinkSync(p);
        },
      };

      if (tc.shouldThrow) {
        expect(() => writeFileAtomic(target, '{"ok":true}', { retryDelaysMs: [0, 0], platform: tc.platform, fsOps }), tc.label).toThrow(tc.shouldThrow);
        expect(unlinkedTmp, tc.label).toBe(writtenTmp);
      } else {
        writeFileAtomic(target, '{"ok":true}', { retryDelaysMs: [0, 0], platform: tc.platform, fsOps });
        expect(fs.readFileSync(target, 'utf8'), tc.label).toBe('{"ok":true}');
      }
      expect(copyCalls, tc.label).toBe(tc.expectCopyCalls);
      expect(fs.readdirSync(path.dirname(target)).some((f) => f.endsWith('.tmp')), tc.label).toBe(false);
    }
  });

  it('distinguishes missing vs transient retry vs persistent errors on reads, protects index.json, and upserts in-place', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const dir = makeTempDir();
    const s1 = createSession(dir, 'First');
    const s2 = createSession(dir, 'Second');
    const s1File = path.join(dir, '.crucible-runtime', 'chat-sessions', `${s1.id}.json`);
    const idxFile = path.join(dir, '.crucible-runtime', 'chat-sessions', 'index.json');

    // ENOENT returns missing with 0 retries, and upsertMessage returns null without resurrecting deleted session
    let enoentReads = 0;
    const missingRes = readSessionFileDetailed(dir, 'nonexistent-id', {
      retryDelaysMs: [0, 0],
      fsOps: { readFileSync: ((...args: Parameters<typeof fs.readFileSync>) => { enoentReads += 1; return fs.readFileSync(...args); }) as typeof fs.readFileSync },
    });
    expect(missingRes).toEqual({ status: 'missing' });
    expect(enoentReads).toBe(1);
    expect(upsertMessage(dir, 'nonexistent-id', { id: 'm1', role: 'assistant', markdown: 'ghost' })).toBeNull();
    expect(fs.existsSync(path.join(dir, '.crucible-runtime', 'chat-sessions', 'nonexistent-id.json'))).toBe(false);

    // Transient EBUSY + SyntaxError recovery on readSessionFileDetailed and loadSessionIndexDetailed
    let readAttempt = 0;
    const recoveredSession = readSessionFileDetailed(dir, s1.id, {
      retryDelaysMs: [0, 0, 0],
      fsOps: {
        readFileSync: ((p: fs.PathOrFileDescriptor, enc: BufferEncoding) => {
          readAttempt += 1;
          if (readAttempt === 1) throw makeErrno('EBUSY');
          if (readAttempt === 2) return '{"id":"broken"';
          return fs.readFileSync(p, enc);
        }) as typeof fs.readFileSync,
      },
    });
    expect(recoveredSession.status).toBe('ok');
    expect(readAttempt).toBe(3);

    // Persistent read error -> status: 'error' & upsertMessage throws
    const errRes = readSessionFileDetailed(dir, s1.id, {
      retryDelaysMs: [0],
      fsOps: { readFileSync: (() => { throw makeErrno('EACCES'); }) as unknown as typeof fs.readFileSync },
    });
    expect(errRes.status).toBe('error');
    expect(() => upsertMessage(dir, s1.id, { id: 'm-err', role: 'assistant', markdown: 'hi' }, {
      readOptions: { retryDelaysMs: [0], fsOps: { readFileSync: (() => { throw makeErrno('EPERM'); }) as unknown as typeof fs.readFileSync } },
    })).toThrow(/Failed to read chat session/);

    // Invalid schema returns error
    let idxAttempt = 0;
    const badIdx = loadSessionIndexDetailed(dir, {
      retryDelaysMs: [0],
      fsOps: { readFileSync: (() => { idxAttempt += 1; return '[]'; }) as unknown as typeof fs.readFileSync },
    });
    expect(badIdx.status).toBe('error');
    expect(idxAttempt).toBe(2);

    // Corrupt index.json rebuilds from sibling session files instead of wiping sibling sessions
    fs.writeFileSync(idxFile, '{corrupt json', 'utf8');
    const updatedS1 = upsertMessage(dir, s1.id, {
      id: 'm-chk',
      role: 'assistant',
      markdown: 'draft 1',
      providerBadge: 'antigravity',
      error: 'temp warning',
      activities: [{ id: 'a1', kind: 'tool', label: 'read_file', state: 'running' }],
      durationSec: 1.5,
    });
    expect(updatedS1?.messages).toHaveLength(1);
    const createdAt1 = updatedS1!.messages[0]!.createdAt;
    const rebuiltIndex = loadSessionIndex(dir);
    expect(rebuiltIndex.sessions.map((s) => s.id).sort()).toEqual([s1.id, s2.id].sort());
    expect(errSpy).toHaveBeenCalled();

    // Locked index.json throws without overwriting index.json
    const idxBeforeLock = fs.readFileSync(idxFile, 'utf8');
    expect(() => saveSession(dir, updatedS1!, false, {
      indexReadOptions: {
        retryDelaysMs: [0],
        fsOps: { readFileSync: (() => { throw makeErrno('EBUSY'); }) as unknown as typeof fs.readFileSync },
      },
    })).toThrow(/EBUSY/);
    expect(fs.readFileSync(idxFile, 'utf8')).toBe(idxBeforeLock);

    // In-place update preserves createdAt, cleanly clears omitted optional fields, respects titleLocked, and syncIndex:false skips index.json
    const prevIdxRaw = fs.readFileSync(idxFile, 'utf8');
    const lockedSession = getSession(dir, s1.id)!;
    lockedSession.title = 'Pinned Title';
    lockedSession.titleLocked = true;
    saveSession(dir, lockedSession, false);
    const idxAfterPin = fs.readFileSync(idxFile, 'utf8');
    expect(idxAfterPin).not.toBe(prevIdxRaw);

    const afterSyncFalse = upsertMessage(
      dir,
      s1.id,
      { id: 'm-chk', role: 'assistant', markdown: 'draft 2', providerBadge: 'antigravity' },
      {
        syncIndex: false,
        metaPatch: { agyConversationId: 'conv-1', lastContextTokens: 4200, autoTitle: 'Ignored Title', runOutcome: { status: 'done', unread: true } },
      },
    )!;
    expect(afterSyncFalse.messages).toHaveLength(1);
    expect(afterSyncFalse.messages[0]!.createdAt).toBe(createdAt1);
    expect(afterSyncFalse.messages[0]!.error).toBeUndefined();
    expect(afterSyncFalse.messages[0]!.activities).toBeUndefined();
    expect(afterSyncFalse.messages[0]!.durationSec).toBeUndefined();
    expect(afterSyncFalse.title).toBe('Pinned Title');
    expect(afterSyncFalse.agyConversationId).toBe('conv-1');
    expect(afterSyncFalse.lastContextTokens).toBe(4200);
    expect(afterSyncFalse.unread).toBe(true);
    expect(afterSyncFalse.turnCount).toBe(0);
    expect(fs.readFileSync(idxFile, 'utf8')).toBe(idxAfterPin);
    expect(fs.existsSync(s1File)).toBe(true);

    // User upsert increments turnCount; unlocked session accepts normalized autoTitle and clears unread
    const s2Updated = upsertMessage(
      dir,
      s2.id,
      { id: 'u1', role: 'user', markdown: 'hello' },
      { metaPatch: { autoTitle: '# **New   Topic**\n', runOutcome: { status: 'error', unread: false } } },
    )!;
    expect(s2Updated.turnCount).toBe(1);
    expect(s2Updated.title).toBe('New Topic');
    expect(s2Updated.lastRunStatus).toBe('error');
    expect(s2Updated.unread).toBeUndefined();
  });
});

describe('startAgyTurn immediate result settlement', () => {
  it('settles immediately on non-error result without waiting for close, preserves usage ordering, and avoids duplicate onDone', async () => {
    const dir = makeTempDir();
    const child = createFakeChild();
    const events: string[] = [];
    let doneCount = 0;

    vi.useFakeTimers();
    const handle = startAgyTurn({
      repoRoot: dir,
      model: 'gemini-pro-orchestrator-neon',
      prompt: 'hi',
      executablePath: 'fake-agy',
      spawnImpl: (() => child) as unknown as typeof spawn,
      onUsage: (u) => events.push(`usage:${u.contextTokens}`),
      onDone: (r) => {
        doneCount += 1;
        events.push(`done:${r.conversationId}:${r.response}`);
      },
      onCancel: () => events.push('cancel'),
      onError: (m) => events.push(`error:${m}`),
    });

    child.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: 'conv-lingering' })}\n`);
    child.stdout.write(`${JSON.stringify({ event: 'step_update', step_update: { step_index: 0, step_type: 'agent_response', text_delta: 'Hello ' } })}\n`);
    child.stdout.write(`${JSON.stringify({ event: 'result', response: 'Hello world', is_error: false, usage: { input_tokens: 100, cache_read_tokens: 50, output_tokens: 20 } })}\n`);

    expect(doneCount).toBe(1);
    expect(events).toEqual(['usage:150', 'done:conv-lingering:Hello world']);

    // cancel() after settlement is a no-op
    handle.cancel();
    expect(events).toHaveLength(2);
    expect(child.killedWith).toEqual([]);

    // Post-result watchdog kills lingering child at 10s if it never closed
    vi.advanceTimersByTime(10_000);
    expect(child.killedWith).toEqual([undefined]);

    // Late close never triggers onDone/onCancel a second time
    child.emit('close', 0);
    expect(doneCount).toBe(1);
    expect(events).toEqual(['usage:150', 'done:conv-lingering:Hello world']);
  });

  it('handles cancel before result, deltas-only close fallback, and isError result on close', () => {
    const dir = makeTempDir();

    // 1. Cancel before result ignores late result and reports onCancel on close
    const c1 = createFakeChild();
    const ev1: string[] = [];
    const h1 = startAgyTurn({
      repoRoot: dir, model: 'm', prompt: 'p', executablePath: 'fake-agy',
      spawnImpl: (() => c1) as unknown as typeof spawn,
      onDone: () => ev1.push('done'),
      onCancel: () => ev1.push('cancel'),
    });
    h1.cancel();
    c1.stdout.write(`${JSON.stringify({ event: 'result', response: 'too late', is_error: false })}\n`);
    c1.emit('close', null);
    expect(ev1).toEqual(['cancel']);

    // 2. Deltas-only exit 0 without result settles on close
    const c2 = createFakeChild();
    const ev2: string[] = [];
    startAgyTurn({
      repoRoot: dir, model: 'm', prompt: 'p', executablePath: 'fake-agy',
      spawnImpl: (() => c2) as unknown as typeof spawn,
      onDone: (r) => ev2.push(`done:${r.response}`),
    });
    c2.stdout.write(`${JSON.stringify({ event: 'step_update', step_update: { step_index: 0, step_type: 'agent_response', text_delta: 'Streamed only' } })}\n`);
    c2.emit('close', 0);
    expect(ev2).toEqual(['done:Streamed only']);

    // 3. Error result does not settle early and reports onError on close
    const c3 = createFakeChild();
    const ev3: string[] = [];
    startAgyTurn({
      repoRoot: dir, model: 'm', prompt: 'p', executablePath: 'fake-agy',
      spawnImpl: (() => c3) as unknown as typeof spawn,
      onDone: () => ev3.push('done'),
      onError: (msg, details) => ev3.push(`err:${msg}:${details?.exitCode}`),
    });
    c3.stdout.write(`${JSON.stringify({ event: 'result', is_error: true, error: 'quota exceeded' })}\n`);
    expect(ev3).toEqual([]);
    c3.emit('close', 1);
    expect(ev3).toEqual(['err:quota exceeded:1']);
  });
});

describe('ChatViewProvider streaming checkpoints, warnings, reload flush, and extension lifecycle', () => {
  it('throttles checkpoints, flushes on step_done/usage, avoids Webview duplication, and commits single message in-place', () => {
    vi.useFakeTimers();
    const dir = makeTempDir();
    let callbacks: StartAgyTurnParams | undefined;
    const h = createHarness(dir, {
      streamPersistDebounceMs: 250,
      startAgyTurnFn: (p) => { callbacks = p; return { cancel() {} }; },
    });

    h.fireMessage({ type: 'send', text: 'Analyze durability' });
    const session = loadSessionIndex(dir).sessions[0]!;
    // No empty assistant placeholder immediately after send
    expect(getSession(dir, session.id)?.messages.map((m) => m.role)).toEqual(['user']);

    callbacks!.onInit?.({ kind: 'init', conversationId: 'conv-chk', model: 'gemini-pro-orchestrator-neon' });
    callbacks!.onDelta?.('First part', { stepIndex: 0 });
    // Debounce has not elapsed yet
    expect(getSession(dir, session.id)?.messages).toHaveLength(1);

    // Trailing timer flushes once after 250ms
    vi.advanceTimersByTime(250);
    let saved = getSession(dir, session.id)!;
    expect(saved.messages).toHaveLength(2);
    expect(saved.messages[1]!.markdown).toBe('First part');
    const checkpointMsgId = saved.messages[1]!.id;
    expect(saved.title).not.toBe('Draft');

    // postState() hides the checkpointed in-progress message from `messages` while active
    h.posted.length = 0;
    h.provider.postState();
    const midState = h.posted.at(-1) as { running: boolean; messages: Array<{ id: string }>; streamHtml: string };
    expect(midState.running).toBe(true);
    expect(midState.messages.some((m) => m.id === checkpointMsgId)).toBe(false);
    expect(midState.streamHtml).toContain('First part');

    // Continuous deltas stay throttled until timer or onStepDone; onStepDone flushes immediately
    callbacks!.onDelta?.(' more text', { stepIndex: 0 });
    expect(getSession(dir, session.id)!.messages[1]!.markdown).toBe('First part');
    callbacks!.onStepDone?.();
    expect(getSession(dir, session.id)!.messages[1]!.markdown).toBe('First part more text');

    // onUsage flushes immediately, stripping incomplete trailing title tag without setting mid-stream title
    callbacks!.onDelta?.(' step2\n<!-- crucible-title: Draft', { stepIndex: 1 });
    callbacks!.onUsage?.({ kind: 'usage', contextTokens: 1234 });
    saved = getSession(dir, session.id)!;
    expect(saved.messages[1]!.markdown).toBe('First part more text\n\n step2');
    expect(saved.title).not.toBe('Draft');
    expect(saved.lastContextTokens).toBe(1234);

    // Final result updates same assistant message in-place
    callbacks!.onDone?.({
      kind: 'result',
      conversationId: 'conv-chk',
      response: 'First part more text\n\n step2\n<!-- crucible-title: Final Title -->',
      isError: false,
      usage: { inputTokens: 1000, cachedInputTokens: 500, outputTokens: 200, contextTokens: 1500 },
    });

    const finalSession = getSession(dir, session.id)!;
    expect(finalSession.messages).toHaveLength(2);
    expect(finalSession.messages[1]!.id).toBe(checkpointMsgId);
    expect(finalSession.messages[1]!.markdown).toBe('First part more text\n\n step2');
    expect(finalSession.title).toBe('Final Title');
    expect(finalSession.lastContextTokens).toBe(1500);
    expect(finalSession.lastRunStatus).toBe('done');

    const finalState = h.posted.at(-1) as { running: boolean; messages: Array<{ id: string }> };
    expect(finalState.running).toBe(false);
    expect(finalState.messages.map((m) => m.id)).toEqual([finalSession.messages[0]!.id, checkpointMsgId]);
  });

  it('logs console.error and warns via showWarningMessage at most once per run on checkpoint failure and on finishRun failure', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const dir = makeTempDir();
    let callbacks: StartAgyTurnParams | undefined;
    const h = createHarness(dir, {
      streamPersistDebounceMs: 0,
      startAgyTurnFn: (p) => { callbacks = p; return { cancel() {} }; },
    });

    h.fireMessage({ type: 'send', text: 'Trigger disk failure' });
    const sessionId = loadSessionIndex(dir).sessions[0]!.id;
    const sessionFile = path.join(dir, '.crucible-runtime', 'chat-sessions', `${sessionId}.json`);

    // Replace session file with a directory to force persistent EISDIR read failure
    fs.rmSync(sessionFile, { force: true });
    fs.mkdirSync(sessionFile, { recursive: true });

    callbacks!.onDelta?.('chunk 1', { stepIndex: 0 });
    callbacks!.onDelta?.('chunk 2', { stepIndex: 0 });
    // Warned only once across repeated checkpoint failures in the same run
    expect(h.warningMessages).toHaveLength(1);
    expect(h.warningMessages[0]).toContain('Could not save the partial response');

    callbacks!.onDone?.({ kind: 'result', conversationId: 'conv-fail', response: 'final', isError: false });
    expect(h.warningMessages).toHaveLength(2);
    expect(h.warningMessages[1]).toContain('Could not save the response');
    expect(errSpy).toHaveBeenCalled();

    const endState = h.posted.at(-1) as { running: boolean };
    expect(endState.running).toBe(false);
  });

  it('flushes on webviewView.onDidDispose without killing live runs, and flushes cleanly on deactivate()', () => {
    const dir = makeTempDir();
    let callbacks: StartAgyTurnParams | undefined;
    let cancelCalls = 0;
    const h = createHarness(dir, {
      streamPersistDebounceMs: 60_000,
      startAgyTurnFn: (p) => {
        callbacks = p;
        return {
          cancel() {
            cancelCalls += 1;
            p.onCancel?.();
          },
        };
      },
    });

    h.fireMessage({ type: 'send', text: 'Reload test' });
    const sessionId = loadSessionIndex(dir).sessions[0]!.id;
    callbacks!.onDelta?.('Streamed before reload', { stepIndex: 0 });

    // Panel dispose flushes synchronously without cancelling live run
    h.fireViewDispose();
    expect(cancelCalls).toBe(0);
    const afterPanelDispose = getSession(dir, sessionId)!;
    expect(afterPanelDispose.messages).toHaveLength(2);
    expect(afterPanelDispose.messages[1]!.markdown).toBe('Streamed before reload');

    // Fresh ChatViewProvider sees the persisted assistant response
    const reloaded = h.resolveFreshView();
    const reloadedState = reloaded.posted.at(-1) as { messages: Array<{ role: string; markdown: string }> };
    expect(reloadedState.messages.map((m) => [m.role, m.markdown])).toEqual([
      ['user', 'Reload test'],
      ['assistant', 'Streamed before reload'],
    ]);

    // If extension host stayed alive, late onDone still updates in-place cleanly
    callbacks!.onDone?.({ kind: 'result', conversationId: 'conv-alive', response: 'Streamed before reload + final', isError: false });
    expect(getSession(dir, sessionId)!.messages).toHaveLength(2);
    expect(getSession(dir, sessionId)!.messages[1]!.markdown).toBe('Streamed before reload + final');

    // Extension activation -> deactivate() flushes active runs & cancels synchronously without overwriting with *(中断されました)*
    const extDir = makeTempDir();
    let extCallbacks: StartAgyTurnParams | undefined;
    let extCancelCalls = 0;
    const extH = createHarness(extDir, { streamPersistDebounceMs: 60_000 });
    activateWithApi(extH.context, extH.vscode, {
      chatDeps: {
        brainDirs: [],
        streamPersistDebounceMs: 60_000,
        startAgyTurnFn: (p) => {
          extCallbacks = p;
          return {
            cancel() {
              extCancelCalls += 1;
              p.onCancel?.();
            },
          };
        },
      },
    });
    const extProvider = extH.getRegisteredProvider()!;
    let extOnMsg: ((m: unknown) => unknown) | undefined;
    extProvider.resolveWebviewView(
      {
        webview: {
          cspSource: 'https://file+.vscode-resource.vscode-cdn.net',
          options: {},
          html: '',
          postMessage: async () => true,
          onDidReceiveMessage: (cb) => { extOnMsg = cb; return { dispose() {} }; },
        },
        visible: true,
        onDidDispose: () => ({ dispose() {} }),
      },
      {},
      { isCancellationRequested: false },
    );
    extOnMsg!({ type: 'send', text: 'Deactivate flush test' });
    const extSessionId = loadSessionIndex(extDir).activeSessionId!;
    extCallbacks!.onActivity?.({ kind: 'tool', stepIndex: 0, state: 'running', toolName: 'read_file', detail: 'a.ts', output: '' });
    extCallbacks!.onDelta?.('Partial before deactivate', { stepIndex: 1 });

    deactivate();
    deactivate(); // idempotent
    expect(extCancelCalls).toBe(1);
    const afterDeactivate = getSession(extDir, extSessionId)!;
    expect(afterDeactivate.messages.at(-1)?.markdown).toBe('Partial before deactivate');
    expect(afterDeactivate.messages.at(-1)?.activities?.[0]?.state).toBe('interrupted');
  });

  it('persists full response end-to-end with lingering startAgyTurn process across ChatViewProvider reload', () => {
    const dir = makeTempDir();
    const child = createFakeChild();
    const h = createHarness(dir, {
      streamPersistDebounceMs: 5_000,
      startAgyTurnFn: (p) => startAgyTurn({
        ...p,
        executablePath: 'fake-agy',
        spawnImpl: (() => child) as unknown as typeof spawn,
      }),
    });

    h.fireMessage({ type: 'send', text: 'End-to-end lingering test' });
    const sessionId = loadSessionIndex(dir).sessions[0]!.id;

    child.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: 'conv-e2e' })}\n`);
    child.stdout.write(`${JSON.stringify({ event: 'step_update', step_update: { step_index: 0, step_type: 'agent_response', text_delta: 'Complete answer' } })}\n`);
    child.stdout.write(`${JSON.stringify({ event: 'result', conversation_id: 'conv-e2e', response: 'Complete answer', is_error: false, usage: { input_tokens: 400, cache_read_tokens: 100, output_tokens: 50 } })}\n`);

    // Child process never emitted close, yet provider already settled and persisted everything
    const persisted = getSession(dir, sessionId)!;
    expect(persisted.agyConversationId).toBe('conv-e2e');
    expect(persisted.lastContextTokens).toBe(500);
    expect(persisted.messages.map((m) => [m.role, m.markdown])).toEqual([
      ['user', 'End-to-end lingering test'],
      ['assistant', 'Complete answer'],
    ]);

    // Reloading into a fresh ChatViewProvider shows the complete conversation
    const reloaded = h.resolveFreshView();
    const state = reloaded.posted.at(-1) as { running: boolean; messages: Array<{ role: string; markdown: string }> };
    expect(state.running).toBe(false);
    expect(state.messages.map((m) => [m.role, m.markdown])).toEqual([
      ['user', 'End-to-end lingering test'],
      ['assistant', 'Complete answer'],
    ]);
    child.emit('close', 0);
  });
});
