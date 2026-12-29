import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as chatStore from '../../../vscode-extension/src/chat/chat-store.js';
import { runCli } from '../../../src/cli.js';
import type { ChatNotificationPayload } from '../../../vscode-extension/src/chat/chat-notifier.js';
import { buildConsultationPrompt, createSession, getSession } from '../../../vscode-extension/src/chat/chat-store.js';
import { ChatViewProvider } from '../../../vscode-extension/src/chat/chat-view.js';
import {
  buildCompletedNotification,
  OrchestratorAutoDrainController,
  readOrchestratorDbFingerprint,
  type OrchestratorAutoDrainCliFn,
  type OrchestratorItemNotification,
  type OrchestratorQueueStateView,
} from '../../../vscode-extension/src/orchestration/orchestrator-autodrain.js';
import {
  buildOrchestratorCliArgs,
  parseOrchestratorSlashCommand,
  type OrchestratorItemView,
  type OrchestratorLane,
  type OrchestratorRunResultView,
  type OrchestratorSnapshotView,
  type RunOrchestratorCliParams,
} from '../../../vscode-extension/src/orchestration/orchestrator-bridge.js';
import type { CancellationToken, VscodeApi, WebviewView } from '../../../vscode-extension/src/shared/vscode-api.js';

const tempDirs: string[] = [];
const activeControllers: OrchestratorAutoDrainController[] = [];
const activeProviders: ChatViewProvider[] = [];

function makeTempDir(prefix = 'crucible-autodrain-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeItem(overrides: Partial<OrchestratorItemView> & { slug: string; stage: string }): OrchestratorItemView {
  return {
    id: overrides.id ?? `orch-${overrides.slug}`,
    slug: overrides.slug,
    title: overrides.title ?? overrides.slug,
    stage: overrides.stage,
    complexity: overrides.complexity ?? 'standard',
    scopeGlobs: overrides.scopeGlobs ?? [],
    dependsOn: overrides.dependsOn ?? [],
    ...(overrides.sourceChatId !== undefined ? { sourceChatId: overrides.sourceChatId } : {}),
    ...(overrides.blockedReason !== undefined ? { blockedReason: overrides.blockedReason } : {}),
    ...(overrides.gatePolicy !== undefined ? { gatePolicy: overrides.gatePolicy } : {}),
  };
}

function makeSnapshot(
  items: OrchestratorItemView[],
  launchable: Array<{ itemId: string; slug: string; lane: OrchestratorLane }> = [],
  activeCounts = { design: 0, impl: 0, merge: 0 },
): OrchestratorSnapshotView {
  return {
    items,
    activeSessions: [],
    plan: {
      launchable,
      deferred: [],
      activeCounts,
    },
  };
}

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitUntil(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

interface MockVscodeHarness {
  vscode: VscodeApi;
  postedMessages: Array<Record<string, unknown>>;
  infoMessages: string[];
  warningMessages: string[];
  setConfig(key: string, value: unknown): void;
  attachWebview(provider: ChatViewProvider, opts?: { visible?: boolean; focused?: boolean }): void;
}

function makeMockVscode(repoRoot: string | undefined): MockVscodeHarness {
  const noopDisposable = { dispose() {} };
  const uriFile = (fsPath: string) => ({ fsPath, toString: () => `file://${fsPath.replace(/\\/g, '/')}` });
  const config = new Map<string, unknown>();
  const postedMessages: Array<Record<string, unknown>> = [];
  const infoMessages: string[] = [];
  const warningMessages: string[] = [];
  const windowState = { focused: true };

  const vscode: VscodeApi = {
    StatusBarAlignment: { Left: 1, Right: 2 },
    Uri: { file: uriFile },
    window: {
      terminals: [],
      state: windowState,
      createStatusBarItem: () => ({ text: '', show() {}, dispose() {} }),
      createTerminal: (opts) => ({ name: opts.name, show() {}, sendText() {} }),
      showQuickPick: async () => undefined,
      showInputBox: async () => undefined,
      showInformationMessage: async (msg: string) => {
        infoMessages.push(msg);
        return undefined;
      },
      showWarningMessage: async (msg: string) => {
        warningMessages.push(msg);
        return undefined;
      },
      showErrorMessage: async () => undefined,
      showTextDocument: async () => undefined,
    },
    workspace: {
      ...(repoRoot ? { workspaceFolders: [{ uri: uriFile(repoRoot), name: 'repo' }] } : {}),
      getConfiguration: () => ({
        get: <T>(key: string, defaultValue?: T): T | undefined =>
          config.has(key) ? (config.get(key) as T) : defaultValue,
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

  return {
    vscode,
    postedMessages,
    infoMessages,
    warningMessages,
    setConfig(key: string, value: unknown) {
      config.set(key, value);
    },
    attachWebview(provider: ChatViewProvider, opts?: { visible?: boolean; focused?: boolean }) {
      windowState.focused = opts?.focused ?? true;
      const webviewView: WebviewView = {
        visible: opts?.visible ?? true,
        webview: {
          cspSource: 'https://test.csp',
          html: '',
          options: {},
          postMessage: async (msg: unknown) => {
            if (msg && typeof msg === 'object') {
              postedMessages.push(msg as Record<string, unknown>);
            }
            return true;
          },
          onDidReceiveMessage: () => noopDisposable,
        },
        onDidDispose: () => noopDisposable,
      };
      provider.resolveWebviewView(webviewView, {}, { isCancellationRequested: false } as CancellationToken);
    },
  };
}

afterEach(() => {
  while (activeProviders.length > 0) activeProviders.pop()!.dispose();
  while (activeControllers.length > 0) activeControllers.pop()!.dispose();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('OrchestratorAutoDrainController', () => {
  it('drains queued items strictly serially one-by-one without overlapping runs or duplicate idle emissions', async () => {
    const repo = makeTempDir();
    const states: OrchestratorQueueStateView[] = [];
    const notifications: OrchestratorItemNotification[] = [];
    const runCalls: RunOrchestratorCliParams[] = [];
    let inFlightRuns = 0;
    let maxInFlightRuns = 0;

    const itemA = makeItem({ slug: 'task-a', stage: 'IMPL_QUEUED', sourceChatId: 'chat-a' });
    const itemB = makeItem({ slug: 'task-b', stage: 'IMPL_QUEUED', sourceChatId: 'chat-b' });
    let phase = 0;
    const firstRunGate = deferred<OrchestratorRunResultView>();

    const runCliFn: OrchestratorAutoDrainCliFn = async <T = unknown>(params: RunOrchestratorCliParams): Promise<T> => {
      if (params.command.kind === 'status') {
        if (phase === 0) {
          return makeSnapshot([itemA, itemB], [{ itemId: itemA.id, slug: 'task-a', lane: 'impl' }]) as T;
        }
        if (phase === 1) {
          return makeSnapshot(
            [{ ...itemA, stage: 'MERGED' }, itemB],
            [{ itemId: itemB.id, slug: 'task-b', lane: 'impl' }],
          ) as T;
        }
        return makeSnapshot([{ ...itemA, stage: 'MERGED' }, { ...itemB, stage: 'MERGED' }], []) as T;
      }

      runCalls.push(params);
      inFlightRuns += 1;
      maxInFlightRuns = Math.max(maxInFlightRuns, inFlightRuns);
      try {
        if (phase === 0) {
          const res = await firstRunGate.promise;
          phase = 1;
          return res as T;
        }
        phase = 2;
        return {
          mode: 'once',
          ticksExecuted: 1,
          completed: [{ lane: 'impl', item: { ...itemB, stage: 'MERGED' } }],
          failed: [],
        } satisfies OrchestratorRunResultView as T;
      } finally {
        inFlightRuns -= 1;
      }
    };

    const controller = new OrchestratorAutoDrainController({
      getRepoRoot: () => repo,
      getCliPath: () => '/custom/cli.js',
      isEnabled: () => true,
      runCliFn,
      idlePollMs: 60_000,
      activePollMs: 60_000,
      onStateChange: (s) => states.push(s),
      onItemNotification: (n) => notifications.push(n),
    });
    activeControllers.push(controller);

    controller.start();
    await waitUntil(() => runCalls.length === 1);
    expect(controller.getState().draining).toBe(true);

    // Nudging mid-run must NOT launch an overlapping `orchestrate run`
    controller.nudge();
    await new Promise((r) => setTimeout(r, 25));
    expect(runCalls.length).toBe(1);
    expect(maxInFlightRuns).toBe(1);

    firstRunGate.resolve({
      mode: 'once',
      ticksExecuted: 1,
      completed: [{ lane: 'impl', item: { ...itemA, stage: 'MERGED' } }],
      failed: [],
    });

    await waitUntil(() => notifications.length === 2 && !controller.getState().draining);

    expect(maxInFlightRuns).toBe(1);
    expect(runCalls.map((c) => c.command)).toEqual([
      { kind: 'run', mode: 'once', skipMerge: false },
      { kind: 'run', mode: 'once', skipMerge: false },
    ]);
    expect(runCalls[0]?.cliPath).toBe('/custom/cli.js');
    expect(notifications.map((n) => ({ slug: n.slug, stage: n.stage, sourceChatId: n.sourceChatId }))).toEqual([
      { slug: 'task-a', stage: 'MERGED', sourceChatId: 'chat-a' },
      { slug: 'task-b', stage: 'MERGED', sourceChatId: 'chat-b' },
    ]);

    // Identical idle polls must not emit redundant state changes
    const stateCountBeforeIdle = states.length;
    controller.nudge();
    await new Promise((r) => setTimeout(r, 30));
    expect(states.length).toBe(stateCountBeforeIdle);
  });

  it.each<{
    label: string;
    result: OrchestratorRunResultView;
    expected: null | { status: 'done' | 'error'; stage: string; sourceChatId?: string; snippets: string[] };
  }>([
    {
      label: 'MERGED',
      result: {
        mode: 'once',
        ticksExecuted: 1,
        completed: [{ lane: 'merge', item: makeItem({ slug: 's-merged', stage: 'MERGED', sourceChatId: 'c1' }) }],
        failed: [],
      },
      expected: {
        status: 'done',
        stage: 'MERGED',
        sourceChatId: 'c1',
        snippets: ['✅ Automatic run complete (merged)', '`s-merged`', 'Merged into `main`.'],
      },
    },
    {
      label: 'AWAITING_MERGE_APPROVAL',
      result: {
        mode: 'once',
        ticksExecuted: 1,
        completed: [{ lane: 'impl', item: makeItem({ slug: 's-merge-wait', stage: 'AWAITING_MERGE_APPROVAL', sourceChatId: 'c2' }) }],
        failed: [],
      },
      expected: {
        status: 'done',
        stage: 'AWAITING_MERGE_APPROVAL',
        sourceChatId: 'c2',
        snippets: ['⏸ Tier 3 approval required', '`s-merge-wait`', '/queue approve s-merge-wait'],
      },
    },
    {
      label: 'AWAITING_DESIGN_APPROVAL',
      result: {
        mode: 'once',
        ticksExecuted: 1,
        completed: [{ lane: 'design', item: makeItem({ slug: 's-design-wait', stage: 'AWAITING_DESIGN_APPROVAL', sourceChatId: 'c3' }) }],
        failed: [],
      },
      expected: {
        status: 'done',
        stage: 'AWAITING_DESIGN_APPROVAL',
        sourceChatId: 'c3',
        snippets: ['⏸ Design approval required', '`s-design-wait`', '/queue approve s-design-wait'],
      },
    },
    {
      label: 'VERIFY_FAILED with error',
      result: {
        mode: 'once',
        ticksExecuted: 1,
        completed: [],
        failed: [{ lane: 'impl', item: makeItem({ slug: 's-fail', stage: 'VERIFY_FAILED', sourceChatId: 'c4' }), error: 'vitest failed' }],
      },
      expected: {
        status: 'error',
        stage: 'VERIFY_FAILED',
        sourceChatId: 'c4',
        snippets: ['❌ Automatic run stopped', '`s-fail`', '**VERIFY_FAILED**', ': vitest failed', '/queue retry s-fail'],
      },
    },
    {
      label: 'BLOCKED using blockedReason fallback',
      result: {
        mode: 'once',
        ticksExecuted: 1,
        completed: [],
        failed: [{ lane: 'merge', item: makeItem({ slug: 's-blk', stage: 'BLOCKED', blockedReason: 'merge conflict' }) }],
      },
      expected: {
        status: 'error',
        stage: 'BLOCKED',
        snippets: ['❌ Automatic run awaiting coordinator or human review', '`s-blk`', '**BLOCKED**', ': merge conflict', '/queue retry s-blk'],
      },
    },
    {
      label: 'intermediate IMPL_QUEUED emits nothing',
      result: {
        mode: 'once',
        ticksExecuted: 1,
        completed: [{ lane: 'design', item: makeItem({ slug: 's-mid', stage: 'IMPL_QUEUED', sourceChatId: 'c5' }) }],
        failed: [],
      },
      expected: null,
    },
    {
      label: 'failed entry auto-recovered to IMPL_QUEUED emits nothing',
      result: {
        mode: 'once',
        ticksExecuted: 1,
        completed: [],
        failed: [{ lane: 'merge', item: makeItem({ slug: 's-rec', stage: 'IMPL_QUEUED', sourceChatId: 'c6' }), error: 'rebased requalification' }],
      },
      expected: null,
    },
    {
      label: 'failed entry in active IMPLEMENTING stage emits nothing',
      result: {
        mode: 'once',
        ticksExecuted: 1,
        completed: [],
        failed: [{ lane: 'impl', item: makeItem({ slug: 's-active', stage: 'IMPLEMENTING', sourceChatId: 'c7' }), error: 'transient' }],
      },
      expected: null,
    },
  ])('notification formatting: $label', async ({ result, expected }) => {
    const repo = makeTempDir();
    const notifications: OrchestratorItemNotification[] = [];
    let drained = false;

    const controller = new OrchestratorAutoDrainController({
      getRepoRoot: () => repo,
      getCliPath: () => undefined,
      isEnabled: () => true,
      idlePollMs: 60_000,
      activePollMs: 60_000,
      runCliFn: async <T = unknown>(params: RunOrchestratorCliParams): Promise<T> => {
        if (params.command.kind === 'status') {
          return (
            drained
              ? makeSnapshot([], [])
              : makeSnapshot(
                  [makeItem({ slug: 'seed', stage: 'IMPL_QUEUED' })],
                  [{ itemId: 'orch-seed', slug: 'seed', lane: 'impl' }],
                )
          ) as T;
        }
        drained = true;
        return result as T;
      },
      onStateChange: () => {},
      onItemNotification: (n) => notifications.push(n),
    });
    activeControllers.push(controller);

    controller.start();
    await waitUntil(() => drained && !controller.getState().draining);

    if (!expected) {
      expect(notifications).toHaveLength(0);
    } else {
      expect(notifications).toHaveLength(1);
      const n = notifications[0]!;
      expect(n.status).toBe(expected.status);
      expect(n.stage).toBe(expected.stage);
      if (expected.sourceChatId !== undefined) {
        expect(n.sourceChatId).toBe(expected.sourceChatId);
      }
      for (const snippet of expected.snippets) {
        expect(n.markdown).toContain(snippet);
      }
    }
  });

  it('polls status and updates state when isEnabled() is false without calling orchestrate run', async () => {
    const repo = makeTempDir();
    const commands: string[] = [];
    const states: OrchestratorQueueStateView[] = [];
    const item = makeItem({ slug: 'queued-item', stage: 'IMPL_QUEUED' });

    const controller = new OrchestratorAutoDrainController({
      getRepoRoot: () => repo,
      getCliPath: () => undefined,
      isEnabled: () => false,
      idlePollMs: 60_000,
      runCliFn: async <T = unknown>(params: RunOrchestratorCliParams): Promise<T> => {
        commands.push(params.command.kind);
        return makeSnapshot([item], [{ itemId: item.id, slug: item.slug, lane: 'impl' }]) as T;
      },
      onStateChange: (s) => states.push(s),
      onItemNotification: () => {},
    });
    activeControllers.push(controller);

    controller.start();
    await waitUntil(() => commands.length === 1 && states.length === 1);

    expect(commands).toEqual(['status']);
    expect(controller.getState()).toMatchObject({
      enabled: false,
      draining: false,
      items: [item],
    });
  });

  it('circuit-breaks after maxConsecutiveErrors, records lastError, and recovers on nudge()', async () => {
    const repo = makeTempDir();
    let runAttempts = 0;
    let shouldFail = true;
    let recovered = false;
    const notifications: OrchestratorItemNotification[] = [];
    const item = makeItem({ slug: 'flaky', stage: 'IMPL_QUEUED', sourceChatId: 'chat-f' });

    const controller = new OrchestratorAutoDrainController({
      getRepoRoot: () => repo,
      getCliPath: () => undefined,
      isEnabled: () => true,
      idlePollMs: 60_000,
      activePollMs: 60_000,
      maxConsecutiveErrors: 3,
      runCliFn: async <T = unknown>(params: RunOrchestratorCliParams): Promise<T> => {
        if (params.command.kind === 'status') {
          return (recovered
            ? makeSnapshot([{ ...item, stage: 'MERGED' }], [])
            : makeSnapshot([item], [{ itemId: item.id, slug: item.slug, lane: 'impl' }])) as T;
        }
        runAttempts += 1;
        if (shouldFail) {
          throw new Error(`boom-${runAttempts}`);
        }
        recovered = true;
        return {
          mode: 'once',
          ticksExecuted: 1,
          completed: [{ lane: 'impl', item: { ...item, stage: 'MERGED' } }],
          failed: [],
        } satisfies OrchestratorRunResultView as T;
      },
      onStateChange: () => {},
      onItemNotification: (n) => notifications.push(n),
    });
    activeControllers.push(controller);

    controller.start();
    await waitUntil(() => runAttempts === 3 && !controller.getState().draining);
    expect(controller.getState().lastError).toBe('boom-3');
    // Proactive circuit-open notification emitted when maxConsecutiveErrors is reached.
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.status).toBe('error');
    expect(notifications[0]?.markdown).toContain('boom-3');

    // Subsequent poll while circuit is open does not retry run
    await new Promise((r) => setTimeout(r, 20));
    expect(runAttempts).toBe(3);

    // Nudge resets circuit breaker
    shouldFail = false;
    controller.nudge();
    await waitUntil(() => runAttempts === 4 && !controller.getState().draining);
    expect(controller.getState().lastError).toBeUndefined();
    expect(notifications).toHaveLength(2);
    expect(notifications[1]?.slug).toBe('flaky');
  });

  it('skips default CLI execution when crucible.db is missing and stops emitting callbacks after dispose()', async () => {
    const emptyRepo = makeTempDir('crucible-empty-db-');
    const dbLessStates: OrchestratorQueueStateView[] = [];

    // Safe DB guard: no runCliFn, no .crucible-runtime/crucible.db -> never spawns CLI or mutates updatedAt
    const guarded = new OrchestratorAutoDrainController({
      getRepoRoot: () => emptyRepo,
      getCliPath: () => path.join(emptyRepo, 'does-not-exist.js'),
      isEnabled: () => true,
      idlePollMs: 60_000,
      onStateChange: (s) => dbLessStates.push(s),
      onItemNotification: () => {},
    });
    activeControllers.push(guarded);

    guarded.start();
    guarded.nudge();
    await new Promise((r) => setTimeout(r, 25));
    expect(guarded.getState().updatedAt).toBeNull();
    expect(dbLessStates).toHaveLength(0);

    // Clean disposal: in-flight run resolving after dispose() emits zero callbacks
    const runGate = deferred<OrchestratorRunResultView>();
    const postDisposeStates: OrchestratorQueueStateView[] = [];
    const postDisposeNotes: OrchestratorItemNotification[] = [];
    let runStarted = false;

    const item = makeItem({ slug: 'late', stage: 'IMPL_QUEUED', sourceChatId: 'chat-l' });
    const disposable = new OrchestratorAutoDrainController({
      getRepoRoot: () => emptyRepo,
      getCliPath: () => undefined,
      isEnabled: () => true,
      idlePollMs: 60_000,
      activePollMs: 60_000,
      runCliFn: async <T = unknown>(params: RunOrchestratorCliParams): Promise<T> => {
        if (params.command.kind === 'status') {
          return makeSnapshot([item], [{ itemId: item.id, slug: item.slug, lane: 'impl' }]) as T;
        }
        runStarted = true;
        return (await runGate.promise) as T;
      },
      onStateChange: (s) => postDisposeStates.push(s),
      onItemNotification: (n) => postDisposeNotes.push(n),
    });
    activeControllers.push(disposable);

    disposable.start();
    await waitUntil(() => runStarted);
    const statesBeforeDispose = postDisposeStates.length;
    disposable.dispose();

    runGate.resolve({
      mode: 'once',
      ticksExecuted: 1,
      completed: [{ lane: 'impl', item: { ...item, stage: 'MERGED' } }],
      failed: [],
    });
    await new Promise((r) => setTimeout(r, 25));

    expect(postDisposeStates.length).toBe(statesBeforeDispose);
    expect(postDisposeNotes).toHaveLength(0);
  });

  it('readOrchestratorDbFingerprint returns null when missing and updates when db or wal changes', () => {
    const repo = makeTempDir('crucible-fp-');
    expect(readOrchestratorDbFingerprint(repo)).toBeNull();

    const runtimeDir = path.join(repo, '.crucible-runtime');
    fs.mkdirSync(runtimeDir, { recursive: true });
    const dbPath = path.join(runtimeDir, 'crucible.db');
    const walPath = path.join(runtimeDir, 'crucible.db-wal');

    fs.writeFileSync(dbPath, 'db-v1', 'utf8');
    const fp1 = readOrchestratorDbFingerprint(repo);
    expect(fp1).toMatch(/^\d+(?:\.\d+)?:\d+\|none$/);

    fs.writeFileSync(walPath, 'wal-v1', 'utf8');
    const fp2 = readOrchestratorDbFingerprint(repo);
    expect(fp2).not.toBe(fp1);
    expect(fp2).not.toContain('|none');

    fs.writeFileSync(walPath, 'wal-v2-longer', 'utf8');
    const fp3 = readOrchestratorDbFingerprint(repo);
    expect(fp3).not.toBe(fp2);
  });

  it('skips periodic idle status polls when DB fingerprint is unchanged, runs on change, and always runs on nudge()', async () => {
    const repo = makeTempDir('crucible-fp-poll-');
    let fingerprint: string | null = 'fp-1';
    let fpReads = 0;
    let statusCalls = 0;

    const controller = new OrchestratorAutoDrainController({
      getRepoRoot: () => repo,
      getCliPath: () => undefined,
      isEnabled: () => true,
      idlePollMs: 50,
      getDbFingerprint: () => {
        fpReads += 1;
        return fingerprint;
      },
      runCliFn: async <T = unknown>(): Promise<T> => {
        statusCalls += 1;
        return makeSnapshot([], []) as T;
      },
      onStateChange: () => {},
      onItemNotification: () => {},
    });
    activeControllers.push(controller);

    controller.start();
    await waitUntil(() => statusCalls === 1);
    const readsAfterInitial = fpReads;

    // Periodic idle polls check fingerprint without invoking cliFn while unchanged
    await waitUntil(() => fpReads >= readsAfterInitial + 2);
    expect(statusCalls).toBe(1);

    // Changing fingerprint triggers status poll on next periodic tick
    fingerprint = 'fp-2';
    await waitUntil(() => statusCalls === 2);
    const readsAfterChange = fpReads;

    await waitUntil(() => fpReads >= readsAfterChange + 2);
    expect(statusCalls).toBe(2);

    // Explicit nudge() bypasses fingerprint gating even when fingerprint is unchanged
    controller.nudge();
    await waitUntil(() => statusCalls === 3);
  });

  it.each(['failed poll', 'concurrent write'])('refreshes stale activity after a %s even if the DB then stays idle', async (cause) => {
    let fingerprint = 'before';
    const commands: string[] = [];
    const at = '2026-12-24T00:00:00.000Z';
    const running: OrchestratorSnapshotView = {
      ...makeSnapshot([makeItem({ slug: 'task-a', stage: 'IMPLEMENTING' })]),
      telemetry: {
        generatedAt: at, stageSummary: [], taskSummaries: [], mermaid: '',
        activeBallHolders: [{ spanId: 'active', workOrderId: 'task-a', actor: 'A', stage: 'run', attemptNo: 1,
          startedAt: at, elapsedMs: 0, model: null, detailSummary: null }],
        workerFanOut: { totalTasks: 1, activeWorkers: 1, activeByActor: { A: 1 } },
        totals: { spanCount: 1, totalDurationMs: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, totalTokens: 0, costJpy: 0 },
      },
      pendingHumanDecisions: [{ id: 'request', workOrderId: 'other', affectedWorkOrders: [], reason: 'review',
        summary: 'Awaiting decision', options: [], createdAt: at, updatedAt: at }],
    };
    const controller = new OrchestratorAutoDrainController({
      getRepoRoot: () => 'mock-repo',
      getCliPath: () => undefined,
      isEnabled: () => false,
      idlePollMs: 50,
      getDbFingerprint: () => fingerprint,
      runCliFn: async <T = unknown>({ command }: RunOrchestratorCliParams): Promise<T> => {
        commands.push(command.kind);
        if (commands.length === 2) {
          if (cause === 'failed poll') throw new Error('status unavailable');
          fingerprint = 'after';
        }
        return (commands.length <= 2 ? running : makeSnapshot([])) as T;
      },
      onStateChange: () => {},
      onItemNotification: () => {},
    });
    activeControllers.push(controller);
    controller.start();
    await waitUntil(() => controller.getState().telemetry?.activeBallHolders.length === 1);
    expect(controller.getState().pendingHumanDecisions).toHaveLength(1);
    controller.nudge();
    await waitUntil(() => controller.getState().items.length === 0);
    expect(commands).toEqual(['status', 'status', 'status']);
    expect(controller.getState().lastError).toBeUndefined();
    expect(controller.getState().telemetry).toBeUndefined();
    expect(controller.getState().pendingHumanDecisions).toEqual([]);
  });

  it('continues draining across an auto-recovered tick and emits only the final MERGED notification', async () => {
    const repo = makeTempDir('crucible-autorecover-drain-');
    const notifications: OrchestratorItemNotification[] = [];
    const item = makeItem({ slug: 'heal-task', stage: 'MERGE_QUEUED', sourceChatId: 'chat-h' });
    let runStep = 0;

    const controller = new OrchestratorAutoDrainController({
      getRepoRoot: () => repo,
      getCliPath: () => undefined,
      isEnabled: () => true,
      idlePollMs: 60_000,
      activePollMs: 60_000,
      runCliFn: async <T = unknown>(params: RunOrchestratorCliParams): Promise<T> => {
        if (params.command.kind === 'status') {
          if (runStep === 0) {
            return makeSnapshot([item], [{ itemId: item.id, slug: item.slug, lane: 'merge' }]) as T;
          }
          if (runStep === 1) {
            return makeSnapshot([{ ...item, stage: 'IMPL_QUEUED' }], [{ itemId: item.id, slug: item.slug, lane: 'impl' }]) as T;
          }
          if (runStep === 2) {
            return makeSnapshot([{ ...item, stage: 'MERGE_QUEUED' }], [{ itemId: item.id, slug: item.slug, lane: 'merge' }]) as T;
          }
          return makeSnapshot([], []) as T;
        }
        runStep += 1;
        if (runStep === 1) {
          // Auto-recovered merge failure: claimedCount > 0, no failed stop emitted
          return { mode: 'once', ticksExecuted: 1, claimedCount: 1, completed: [], failed: [] } satisfies OrchestratorRunResultView as T;
        }
        if (runStep === 2) {
          return {
            mode: 'once',
            ticksExecuted: 1,
            claimedCount: 1,
            completed: [{ lane: 'impl', item: { ...item, stage: 'MERGE_QUEUED' } }],
            failed: [],
          } satisfies OrchestratorRunResultView as T;
        }
        return {
          mode: 'once',
          ticksExecuted: 1,
          claimedCount: 1,
          completed: [{ lane: 'merge', item: { ...item, stage: 'MERGED' } }],
          failed: [],
        } satisfies OrchestratorRunResultView as T;
      },
      onStateChange: () => {},
      onItemNotification: (n) => notifications.push(n),
    });
    activeControllers.push(controller);

    controller.start();
    await waitUntil(() => runStep === 3 && !controller.getState().draining);

    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      slug: 'heal-task',
      stage: 'MERGED',
      status: 'done',
      sourceChatId: 'chat-h',
    });
  });
});

describe('ChatViewProvider orchestrator auto-drain integration', () => {
  it('routes MERGED and VERIFY_FAILED notifications to sourceChatId, updates unread, and publishes orchestratorQueue in postState()', async () => {
    const repo = makeTempDir();
    const sOrigin = createSession(repo, 'Origin Chat');
    const sOther = createSession(repo, 'Other Chat');
    const notifyPayloads: ChatNotificationPayload[] = [];
    const harness = makeMockVscode(repo);

    let tick = 0;
    const itemA = makeItem({ slug: 'feat-ok', stage: 'IMPL_QUEUED', sourceChatId: sOrigin.id });
    const itemB = makeItem({ slug: 'feat-bad', stage: 'IMPL_QUEUED', sourceChatId: sOrigin.id });

    const provider = new ChatViewProvider(harness.vscode, {
      notifyFn: (p) => notifyPayloads.push(p),
      autoDrainIdlePollMs: 60_000,
      autoDrainActivePollMs: 60_000,
      orchestratorCliFn: async <T = unknown>(params: RunOrchestratorCliParams): Promise<T> => {
        if (params.command.kind === 'status') {
          if (tick === 0) return makeSnapshot([itemA, itemB], [{ itemId: itemA.id, slug: itemA.slug, lane: 'impl' }]) as T;
          if (tick === 1) return makeSnapshot([{ ...itemA, stage: 'MERGED' }, itemB], [{ itemId: itemB.id, slug: itemB.slug, lane: 'impl' }]) as T;
          return makeSnapshot([{ ...itemA, stage: 'MERGED' }, { ...itemB, stage: 'VERIFY_FAILED' }], []) as T;
        }
        tick += 1;
        if (tick === 1) {
          return {
            mode: 'once',
            ticksExecuted: 1,
            completed: [{ lane: 'impl', item: { ...itemA, stage: 'MERGED' } }],
            failed: [],
          } satisfies OrchestratorRunResultView as T;
        }
        return {
          mode: 'once',
          ticksExecuted: 1,
          completed: [],
          failed: [{ lane: 'impl', item: { ...itemB, stage: 'VERIFY_FAILED' }, error: 'typecheck failed' }],
        } satisfies OrchestratorRunResultView as T;
      },
    });
    activeProviders.push(provider);

    // Switch active view away from sOrigin so notifications mark sOrigin unread
    await provider.handleMessage({ type: 'switchSession', sessionId: sOther.id });
    harness.attachWebview(provider);

    await waitUntil(() => notifyPayloads.length === 2);
    await waitUntil(() => {
      const last = harness.postedMessages[harness.postedMessages.length - 1];
      const q = last?.['orchestratorQueue'] as OrchestratorQueueStateView | undefined;
      return q !== undefined && !q.draining && q.items.length === 2;
    });

    const reloaded = getSession(repo, sOrigin.id)!;
    const cliMessages = reloaded.messages.filter((m) => m.providerBadge === 'cli');
    expect(cliMessages).toHaveLength(2);
    expect(cliMessages[0]?.markdown).toContain('`feat-ok`');
    expect(cliMessages[1]?.markdown).toContain('`feat-bad`');
    expect(cliMessages[1]?.markdown).toContain('typecheck failed');
    expect(reloaded.unread).toBe(true);
    expect(reloaded.lastRunStatus).toBe('error');

    expect(notifyPayloads).toEqual([
      expect.objectContaining({ sessionId: sOrigin.id, status: 'done' }),
      expect.objectContaining({ sessionId: sOrigin.id, status: 'error' }),
    ]);

    const latestState = harness.postedMessages[harness.postedMessages.length - 1]!;
    expect(latestState['orchestratorQueue']).toMatchObject({
      enabled: true,
      draining: false,
      activeCounts: { design: 0, impl: 0, merge: 0 },
    });
  });

  it('falls back to VS Code info/warning notifications when sourceChatId is missing or deleted and nudges after /queue submit and agent turns', async () => {
    const repo = makeTempDir();
    const s1 = createSession(repo, 'Main');
    const harness = makeMockVscode(repo);

    let step = 0;
    let statusCalls = 0;
    const itemMissingChat = makeItem({ slug: 'orphan-ok', stage: 'IMPL_QUEUED', sourceChatId: 'deleted-session' });
    const itemNoChat = makeItem({ slug: 'orphan-err', stage: 'IMPL_QUEUED' });

    const provider = new ChatViewProvider(harness.vscode, {
      autoDrainIdlePollMs: 60_000,
      autoDrainActivePollMs: 60_000,
      runOrchestratorCommandFn: async () => '✅ Orchestrator に投入しました: `orphan-ok`',
      startAgyTurnFn: (p) => {
        p.onDone?.({ kind: 'result', conversationId: 'conv-1', response: 'Done', isError: false });
        return { cancel() {} };
      },
      runPreflight: () => ({ section: '' }),
      orchestratorCliFn: async <T = unknown>(params: RunOrchestratorCliParams): Promise<T> => {
        if (params.command.kind === 'status') {
          statusCalls += 1;
          if (step === 1) {
            return makeSnapshot([itemMissingChat], [{ itemId: itemMissingChat.id, slug: itemMissingChat.slug, lane: 'impl' }]) as T;
          }
          if (step === 2) {
            return makeSnapshot([itemNoChat], [{ itemId: itemNoChat.id, slug: itemNoChat.slug, lane: 'impl' }]) as T;
          }
          return makeSnapshot([], []) as T;
        }
        if (step === 1) {
          step = 0;
          return {
            mode: 'once',
            ticksExecuted: 1,
            completed: [{ lane: 'impl', item: { ...itemMissingChat, stage: 'MERGED' } }],
            failed: [],
          } satisfies OrchestratorRunResultView as T;
        }
        step = 0;
        return {
          mode: 'once',
          ticksExecuted: 1,
          completed: [],
          failed: [{ lane: 'impl', item: { ...itemNoChat, stage: 'VERIFY_FAILED' }, error: 'lint error' }],
        } satisfies OrchestratorRunResultView as T;
      },
    });
    activeProviders.push(provider);

    harness.attachWebview(provider);
    await waitUntil(() => statusCalls >= 1);

    // /queue submit nudges auto-drain -> triggers missing-chat MERGED info toast
    step = 1;
    await provider.handleMessage({ type: 'send', sessionId: s1.id, text: '/queue submit orphan-ok Do work' });
    await waitUntil(() => harness.infoMessages.length === 1);
    expect(harness.infoMessages[0]).toContain('orphan-ok');

    // Agy turn finishRun nudges auto-drain -> triggers no-chat VERIFY_FAILED warning toast
    step = 2;
    await provider.handleMessage({ type: 'send', sessionId: s1.id, text: 'Submit next item' });
    await waitUntil(() => harness.warningMessages.length === 1);
    expect(harness.warningMessages[0]).toContain('orphan-err');

    // chatNotifyMode === 'off' suppresses fallback toast
    harness.setConfig('chatNotifyMode', 'off');
    step = 1;
    await provider.handleMessage({ type: 'send', sessionId: s1.id, text: '/queue submit orphan-ok Do work' });
    await waitUntil(() => step === 0);
    await new Promise((r) => setTimeout(r, 20));
    expect(harness.infoMessages).toHaveLength(1);
  });

  it('publishes orchestratorQueue in no-workspace postState() and exposes crucible.queueAutoRun setting', () => {
    const noWs = makeMockVscode(undefined);
    const disabledProvider = new ChatViewProvider(noWs.vscode, { disableAutoDrain: true });
    activeProviders.push(disabledProvider);
    noWs.attachWebview(disabledProvider);
    expect(noWs.postedMessages[0]?.['orchestratorQueue']).toBeNull();

    const enabledHarness = makeMockVscode(undefined);
    const enabledProvider = new ChatViewProvider(enabledHarness.vscode, {
      autoDrainIdlePollMs: 60_000,
      orchestratorCliFn: async () => makeSnapshot([], []) as never,
    });
    activeProviders.push(enabledProvider);
    enabledHarness.attachWebview(enabledProvider);
    expect(enabledHarness.postedMessages[0]?.['orchestratorQueue']).toMatchObject({
      enabled: true,
      draining: false,
      activeCounts: { design: 0, impl: 0, merge: 0 },
    });

    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'vscode-extension/package.json'), 'utf8'),
    ) as {
      contributes: {
        configuration: {
          properties: Record<string, { type: string; default: unknown; minimum?: number; maximum?: number }>;
        };
      };
    };
    expect(pkg.contributes.configuration.properties['crucible.queueAutoRun']).toMatchObject({
      type: 'boolean',
      default: true,
    });
    expect(pkg.contributes.configuration.properties['crucible.queueMaxConcurrentImpl']).toMatchObject({
      type: 'integer',
      default: 0,
      minimum: 0,
    });
  });
});

describe('VS Code autodrain serial loop guard, error visibility, and scope/depends-on parsing', () => {
  it('emits --serial and --max-impl from buildOrchestratorCliArgs and parses --max-impl on status and run', () => {
    expect(buildOrchestratorCliArgs({ kind: 'status', includeTerminal: false })).toEqual([
      'queue', 'status', '--json',
    ]);
    expect(buildOrchestratorCliArgs({ kind: 'status', includeTerminal: true, serial: true })).toEqual([
      'queue', 'status', '--all', '--serial', '--json',
    ]);
    expect(buildOrchestratorCliArgs({ kind: 'status', includeTerminal: false, maxConcurrentImpl: 3 })).toEqual([
      'queue', 'status', '--max-impl', '3', '--json',
    ]);
    expect(buildOrchestratorCliArgs({ kind: 'run', mode: 'once', skipMerge: false, maxConcurrentImpl: 2 })).toEqual([
      'queue', 'run', '--once', '--max-impl', '2', '--json',
    ]);
    expect(buildOrchestratorCliArgs({ kind: 'run', mode: 'once', skipMerge: false, serial: true })).toEqual([
      'queue', 'run', '--once', '--serial', '--json',
    ]);

    expect(parseOrchestratorSlashCommand('/queue status --all --max-impl 3')).toEqual({
      kind: 'status',
      includeTerminal: true,
      maxConcurrentImpl: 3,
    });
    expect(parseOrchestratorSlashCommand('/queue run --once --max-impl 4')).toEqual({
      kind: 'run',
      mode: 'once',
      skipMerge: false,
      maxConcurrentImpl: 4,
    });

    for (const invalid of [
      '/queue status --max-impl',
      '/queue status --max-impl 0',
      '/queue status --max-impl -2',
      '/queue status --max-impl 1.5',
      '/queue status --max-impl abc',
      '/queue run --once --max-impl 0',
      '/queue run --max-impl 2.5',
    ]) {
      const parsed = parseOrchestratorSlashCommand(invalid);
      expect(parsed?.kind, invalid).toBe('error');
    }
  });

  it.each<{
    label: string;
    getMaxConcurrentImpl?: () => number;
    expectedFlag: { serial: true } | { maxConcurrentImpl: number } | Record<string, never>;
  }>([
    { label: 'default (omitted = unlimited)', expectedFlag: {} },
    { label: 'explicit unlimited (0)', getMaxConcurrentImpl: () => 0, expectedFlag: {} },
    { label: 'serial (1)', getMaxConcurrentImpl: () => 1, expectedFlag: { serial: true } },
    { label: 'unclamped high (12)', getMaxConcurrentImpl: () => 12, expectedFlag: { maxConcurrentImpl: 12 } },
    { label: 'truncated float (3.9)', getMaxConcurrentImpl: () => 3.9, expectedFlag: { maxConcurrentImpl: 3 } },
    { label: 'non-finite fallback (NaN)', getMaxConcurrentImpl: () => Number.NaN, expectedFlag: {} },
    { label: 'throwing getter fallback', getMaxConcurrentImpl: () => { throw new Error('cfg'); }, expectedFlag: {} },
  ])('matches status/run dispatch limits: $label', async ({ getMaxConcurrentImpl, expectedFlag }) => {
    const repo = makeTempDir('crucible-dispatch-limit-');
    const item = makeItem({ slug: 'limit-item', stage: 'IMPL_QUEUED' });
    const seenCommands: RunOrchestratorCliParams['command'][] = [];
    let drained = false;

    const controller = new OrchestratorAutoDrainController({
      getRepoRoot: () => repo,
      getCliPath: () => undefined,
      isEnabled: () => true,
      ...(getMaxConcurrentImpl ? { getMaxConcurrentImpl } : {}),
      idlePollMs: 60_000,
      activePollMs: 60_000,
      runCliFn: async <T = unknown>(params: RunOrchestratorCliParams): Promise<T> => {
        seenCommands.push(params.command);
        if (params.command.kind === 'status') {
          return (drained
            ? makeSnapshot([{ ...item, stage: 'MERGED' }], [])
            : makeSnapshot([item], [{ itemId: item.id, slug: item.slug, lane: 'impl' }])) as T;
        }
        drained = true;
        return {
          mode: 'once',
          ticksExecuted: 1,
          claimedCount: 1,
          completed: [{ lane: 'impl', item: { ...item, stage: 'MERGED' } }],
          failed: [],
        } satisfies OrchestratorRunResultView as T;
      },
      onStateChange: () => {},
      onItemNotification: () => {},
    });
    activeControllers.push(controller);

    controller.start();
    await waitUntil(() => drained && !controller.getState().draining);

    expect(seenCommands).toEqual([
      { kind: 'status', includeTerminal: false, ...expectedFlag },
      { kind: 'run', mode: 'once', skipMerge: false, ...expectedFlag },
      { kind: 'status', includeTerminal: false, ...expectedFlag },
    ]);
  });

  it('exits drainLoop cleanly when run returns claimedCount: 0 without tight-looping', async () => {
    const repo = makeTempDir('crucible-zero-claim-');
    const item = makeItem({ slug: 'blocked-by-parallel-check', stage: 'IMPL_QUEUED' });
    let statusCalls = 0;
    let runCalls = 0;

    const controller = new OrchestratorAutoDrainController({
      getRepoRoot: () => repo,
      getCliPath: () => undefined,
      isEnabled: () => true,
      idlePollMs: 60_000,
      activePollMs: 60_000,
      runCliFn: async <T = unknown>(params: RunOrchestratorCliParams): Promise<T> => {
        if (params.command.kind === 'status') {
          statusCalls += 1;
          return makeSnapshot([item], [{ itemId: item.id, slug: item.slug, lane: 'impl' }]) as T;
        }
        runCalls += 1;
        return {
          mode: 'once',
          ticksExecuted: 1,
          claimedCount: 0,
          completed: [],
          failed: [],
        } satisfies OrchestratorRunResultView as T;
      },
      onStateChange: () => {},
      onItemNotification: () => {},
    });
    activeControllers.push(controller);

    controller.start();
    await waitUntil(() => statusCalls >= 2 && !controller.getState().draining);
    await new Promise((r) => setTimeout(r, 25));

    expect(runCalls).toBe(1);
    expect(statusCalls).toBe(2);
    expect(controller.getState().draining).toBe(false);
  });

  it('preserves lastError across status snapshots while consecutiveErrors > 0 and clears on recovery', async () => {
    const repo = makeTempDir('crucible-err-vis-');
    const item = makeItem({ slug: 'err-item', stage: 'IMPL_QUEUED' });
    let enabled = true;
    let failRun = true;
    let recovered = false;
    let statusCalls = 0;
    let runCalls = 0;

    const controller = new OrchestratorAutoDrainController({
      getRepoRoot: () => repo,
      getCliPath: () => undefined,
      isEnabled: () => enabled,
      idlePollMs: 50,
      activePollMs: 25,
      maxConsecutiveErrors: 3,
      runCliFn: async <T = unknown>(params: RunOrchestratorCliParams): Promise<T> => {
        if (params.command.kind === 'status') {
          statusCalls += 1;
          return (recovered
            ? makeSnapshot([{ ...item, stage: 'MERGED' }], [])
            : makeSnapshot([item], [{ itemId: item.id, slug: item.slug, lane: 'impl' }])) as T;
        }
        runCalls += 1;
        if (failRun) {
          enabled = false;
          throw new Error('run-boom');
        }
        recovered = true;
        return {
          mode: 'once',
          ticksExecuted: 1,
          claimedCount: 1,
          completed: [{ lane: 'impl', item: { ...item, stage: 'MERGED' } }],
          failed: [],
        } satisfies OrchestratorRunResultView as T;
      },
      onStateChange: () => {},
      onItemNotification: () => {},
    });
    activeControllers.push(controller);

    controller.start();
    await waitUntil(() => runCalls === 1 && !controller.getState().draining);
    expect(controller.getState().lastError).toBe('run-boom');

    // Wait for subsequent periodic status polls while enabled=false and consecutiveErrors=1
    await waitUntil(() => statusCalls >= 3);
    expect(controller.getState().lastError).toBe('run-boom');

    // Re-enable and nudge to recover cleanly
    enabled = true;
    failRun = false;
    controller.nudge();
    await waitUntil(() => runCalls === 2 && !controller.getState().draining);
    expect(controller.getState().lastError).toBeUndefined();
  });

  it('quotes --scope and --depends-on in chat-store prompt and splits PowerShell-expanded values in cli submit', async () => {
    const repo = makeTempDir('crucible-cli-scope-');
    const session = createSession(repo, 'Queue Prompt');
    const prompt = buildConsultationPrompt(repo, session, 'go', true);
    expect(prompt).toContain('[--depends-on "s1,s2"] [--scope "a,b"]');
    expect(prompt).toMatch(/explicit non-empty `--scope`/);
    expect(prompt).toMatch(/parallel Worktrees/i);
    expect(prompt).toMatch(/Only pass `--depends-on`/);
    expect(prompt).toMatch(/omit `--depends-on`/);

    const runSubmit = async (slug: string, scope: string, dependsOn?: string) => {
      let stdout = '';
      const code = await runCli(
        [
          'queue', 'submit',
          '--repo', repo,
          '--slug', slug,
          '--title', `Task ${slug}`,
          '--scope', scope,
          ...(dependsOn ? ['--depends-on', dependsOn] : []),
          '--json',
        ],
        {
          reviewPdmInstruction: async () => ({ route: 'forward', reason: 'Consistent' }),
          writeOut: (t) => { stdout += t; },
          writeErr: () => {},
          armWatchdog: () => {},
          clearWatchdog: () => {},
        },
      );
      expect(code).toBe(0);
      return JSON.parse(stdout) as { scopeGlobs: string[]; dependsOn: string[] };
    };

    const expanded = await runSubmit('ps-expanded', 'src/a.ts src/b.ts', 'dep-a dep-b,dep-c');
    expect(expanded.scopeGlobs).toEqual(['src/a.ts', 'src/b.ts']);
    expect(expanded.dependsOn).toEqual(['dep-a', 'dep-b', 'dep-c']);

    const spacedSingle = await runSubmit('single-spaced-path', 'my folder/file.ts');
    expect(spacedSingle.scopeGlobs).toEqual(['my folder/file.ts']);
  });

  it('discards stale in-flight status snapshots when activeChatId switches back before poll completion', async () => {
    const repo = makeTempDir('crucible-autodrain-race-');
    let activeChatId = 'chat-1';
    const seenChatIds: string[] = [];
    const emittedTelemetryChatIds: Array<string | null | undefined> = [];
    let releaseChat2: (() => void) | undefined;

    const telemetryFor = (chatSessionId: string, spanId: string) => ({
      chatSessionId,
      activeBallHolders: [{ spanId, workOrderId: 'task-a', actor: 'A' as const, stage: 'run', attemptNo: 1, startedAt: '2026-12-24T00:00:00.000Z' }],
      taskSummaries: [],
      processSummaries: [],
      totals: { totalDurationMs: 100, totalTokens: 10, costJpy: 0.1, spanCount: 1 },
      mermaid: '',
    });

    const controller = new OrchestratorAutoDrainController({
      getRepoRoot: () => repo,
      getCliPath: () => undefined,
      isEnabled: () => false,
      getActiveChatId: () => activeChatId,
      idlePollMs: 60_000,
      activePollMs: 60_000,
      runCliFn: async <T = unknown>(params: RunOrchestratorCliParams): Promise<T> => {
        const chatId = params.command.kind === 'status' ? (params.command.chatId ?? '') : '';
        seenChatIds.push(chatId);
        if (chatId === 'chat-2' && !releaseChat2) {
          await new Promise<void>((resolve) => {
            releaseChat2 = resolve;
          });
        }
        return {
          ...makeSnapshot([], []),
          telemetry: telemetryFor(chatId, `span-${chatId}`),
        } as T;
      },
      onStateChange: (s) => {
        emittedTelemetryChatIds.push(s.telemetry?.chatSessionId);
      },
      onItemNotification: () => {},
    });
    activeControllers.push(controller);

    controller.start();
    await waitUntil(() => controller.getState().telemetry?.chatSessionId === 'chat-1');

    // Switch to chat-2 (poll hangs in-flight), then switch back to chat-1 before chat-2 resolves.
    activeChatId = 'chat-2';
    controller.nudge();
    await waitUntil(() => Boolean(releaseChat2));

    activeChatId = 'chat-1';
    controller.nudge();
    releaseChat2!();

    await waitUntil(() => seenChatIds.length >= 3);
    expect(emittedTelemetryChatIds).not.toContain('chat-2');
    expect(controller.getState().telemetry?.chatSessionId).toBe('chat-1');
    expect(seenChatIds).toEqual(['chat-1', 'chat-2', 'chat-1']);
  });

  it('reconciles dead workers on startup before polling status and immediately drains auto-retried items', async () => {
    const repo = makeTempDir();
    const callOrder: string[] = [];
    const notifications: OrchestratorItemNotification[] = [];
    let phase: 'interrupted' | 'requeued' | 'done' = 'interrupted';

    const interruptedItem = makeItem({ slug: 'task-reload', stage: 'IMPLEMENTING', sourceChatId: 'chat-r' });
    const requeuedItem = makeItem({ id: interruptedItem.id, slug: 'task-reload', stage: 'IMPL_QUEUED', sourceChatId: 'chat-r' });
    const mergedItem = makeItem({ id: interruptedItem.id, slug: 'task-reload', stage: 'MERGED', sourceChatId: 'chat-r' });

    const controller = new OrchestratorAutoDrainController({
      getRepoRoot: () => repo,
      getCliPath: () => undefined,
      isEnabled: () => true,
      reconcileOnStart: true,
      idlePollMs: 60_000,
      activePollMs: 60_000,
      runCliFn: async <T = unknown>(params: RunOrchestratorCliParams): Promise<T> => {
        callOrder.push(params.command.kind);
        if (params.command.kind === 'reconcile') {
          expect(params.command.deadOnly).toBe(true);
          expect(params.command.autoRetry).toBe(true);
          phase = 'requeued';
          return {
            reconciled: [{ item: requeuedItem, session: { id: 'sess-dead', lane: 'impl' } }],
            reconciledSpans: [{ spanId: 'sp-dead', workOrderId: 'task-reload', stage: 'run', status: 'HALTED' }],
            autoRetried: [requeuedItem],
          } as T;
        }
        if (params.command.kind === 'status') {
          if (phase === 'requeued') {
            return makeSnapshot([requeuedItem], [{ itemId: requeuedItem.id, slug: 'task-reload', lane: 'impl' }]) as T;
          }
          return makeSnapshot([mergedItem], []) as T;
        }
        phase = 'done';
        return {
          mode: 'once',
          ticksExecuted: 1,
          claimedCount: 1,
          completed: [{ lane: 'impl', item: mergedItem }],
          failed: [],
        } satisfies OrchestratorRunResultView as T;
      },
      onStateChange: () => {},
      onItemNotification: (n) => notifications.push(n),
    });
    activeControllers.push(controller);

    controller.start();
    await waitUntil(() => phase === 'done' && !controller.getState().draining);

    expect(callOrder.slice(0, 3)).toEqual(['reconcile', 'status', 'run']);
    expect(notifications[0]?.markdown).toContain('automatic resume');
    expect(notifications.some((n) => n.stage === 'MERGED')).toBe(true);
  });

  it('emits a clean unlock notice instead of a failure alert when reconciling a DISCARDED item orphan session', async () => {
    const repo = makeTempDir();
    const notifications: OrchestratorItemNotification[] = [];
    const discardedItem = makeItem({ slug: 'old-cancelled', stage: 'DISCARDED', sourceChatId: 'chat-c' });
    let reconciledOnce = false;

    const controller = new OrchestratorAutoDrainController({
      getRepoRoot: () => repo,
      getCliPath: () => undefined,
      isEnabled: () => true,
      reconcileOnStart: true,
      idlePollMs: 60_000,
      activePollMs: 60_000,
      runCliFn: async <T = unknown>(params: RunOrchestratorCliParams): Promise<T> => {
        if (params.command.kind === 'reconcile') {
          reconciledOnce = true;
          return {
            reconciled: [{ item: discardedItem, session: { id: 'sess-orphan', lane: 'impl' } }],
            reconciledSpans: [{ spanId: 'sp-orphan', workOrderId: 'old-cancelled', stage: 'run', status: 'HALTED' }],
            autoRetried: [],
          } as T;
        }
        return makeSnapshot([], []) as T;
      },
      onStateChange: () => {},
      onItemNotification: (n) => notifications.push(n),
    });
    activeControllers.push(controller);

    controller.start();
    await waitUntil(() => reconciledOnce && notifications.length === 1);
    expect(notifications[0]?.status).toBe('done');
    expect(notifications[0]?.markdown).toContain('released automatically');
    expect(notifications[0]?.markdown).not.toContain('❌');
  });

  it.each([
    { sourceChatId: 'chat-h', action: 'Respond to Request' },
    { sourceChatId: null, action: 'Crucible: Respond to PdM Decision Request' },
  ])('delivers pendingHumanDecisions once with the answer action for $sourceChatId', async ({ sourceChatId, action }) => {
    const repo = makeTempDir();
    const notifications: OrchestratorItemNotification[] = [];
    const item = makeItem({ slug: 'stuck-hreq', stage: 'VERIFY_FAILED', sourceChatId });
    const hreq = {
      id: 'hreq-test-1',
      workOrderId: 'stuck-hreq',
      affectedWorkOrders: ['stuck-hreq'],
      sourceChatId,
      reason: 'death_spiral_detected',
      summary: 'Repeated failure requires human direction.',
      options: ['Retry', 'Cancel'],
      occurrenceCount: 1,
      createdAt: '2026-12-24T12:00:00.000Z',
      updatedAt: '2026-12-24T12:00:00.000Z',
    };

    const controller = new OrchestratorAutoDrainController({
      getRepoRoot: () => repo,
      getCliPath: () => undefined,
      isEnabled: () => true,
      idlePollMs: 60_000,
      activePollMs: 60_000,
      runCliFn: async <T = unknown>(params: RunOrchestratorCliParams): Promise<T> => {
        if (params.command.kind === 'status') {
          return { ...makeSnapshot([item], []), pendingHumanDecisions: [hreq] } as T;
        }
        throw new Error('should not call run');
      },
      onStateChange: () => {},
      onItemNotification: (n) => notifications.push(n),
    });
    activeControllers.push(controller);

    controller.start();
    await waitUntil(() => notifications.length === 1);
    expect(notifications[0]?.sourceChatId ?? null).toBe(sourceChatId);
    expect(notifications[0]?.stage).toBe('AWAITING_HUMAN_APPROVAL');
    expect(notifications[0]?.markdown).toContain('🛑 Human decision required');
    expect(notifications[0]?.markdown).toContain('hreq-test-1');
    expect(notifications[0]?.markdown).toContain('- Retry');
    expect(notifications[0]?.markdown).toContain(action);
    expect(notifications[0]?.notificationBody).toContain(action);
    expect(notifications[0]?.markdown).not.toMatch(/チャットで方針|decide in chat|\/queue (?:retry|cancel)/);

    // Re-poll with identical OPEN hreq -> must NOT spam duplicate notifications.
    controller.nudge();
    await new Promise((r) => setTimeout(r, 40));
    expect(notifications).toHaveLength(1);
    expect(controller.getState().pendingHumanDecisions).toHaveLength(1);
  });

  it('keeps workspace decisions accessible across restarts without replaying old warnings', async () => {
    const repo = makeTempDir();
    const notices: string[] = [];
    const values = new Map<string, unknown>();
    for (const occurrenceCount of [1, 1, 2]) {
      const request = { id: 'open', workOrderId: 'workspace', affectedWorkOrders: [], sourceChatId: null,
        reason: 'review', summary: 'Review', options: [], occurrenceCount };
      const controller = new OrchestratorAutoDrainController({
        getRepoRoot: () => repo, getCliPath: () => undefined, isEnabled: () => true,
        decisionState: { get: <T>(key: string) => values.get(key) as T | undefined,
          update: async (key, value) => { values.set(key, value); } },
        runCliFn: async <T>() => ({ ...makeSnapshot([], []), pendingHumanDecisions: [
          { ...request, id: 'old', workOrderId: 'discarded', terminalTargetsOnly: true }, request,
        ] }) as T,
        onItemNotification: n => notices.push(n.itemId), onStateChange: () => {},
      });
      activeControllers.push(controller);
      controller.start();
      await waitUntil(() => !!controller.getState().pendingHumanDecisions?.length);
      expect(controller.getState().pendingHumanDecisions?.map(r => r.id)).toEqual(['open']);
      controller.dispose();
    }
    expect(notices).toEqual(['open', 'open']);
  });

  it('renders Japanese reason label, affected tasks, root cause summary, and re-notifies on incremented occurrenceCount', async () => {
    const repo = makeTempDir();
    const notifications: OrchestratorItemNotification[] = [];
    const item = makeItem({ slug: 'batch-a', stage: 'BLOCKED', sourceChatId: 'chat-h2' });
    let occurrenceCount = 1;

    const controller = new OrchestratorAutoDrainController({
      getRepoRoot: () => repo,
      getCliPath: () => undefined,
      isEnabled: () => true,
      idlePollMs: 60_000,
      activePollMs: 60_000,
      runCliFn: async <T = unknown>(params: RunOrchestratorCliParams): Promise<T> => {
        if (params.command.kind === 'status') {
          return {
            ...makeSnapshot([item], []),
            pendingHumanDecisions: [{
              id: 'hreq-batch-1',
              workOrderId: 'batch-a',
              affectedWorkOrders: ['batch-a', 'batch-b'],
              sourceChatId: 'chat-h2',
              reason: 'batch_integration_non_convergence',
              summary: 'Root cause: REQUIRED_DIFF_TRUNCATED',
              options: ['Split tasks', 'Discard batch'],
              occurrenceCount,
              createdAt: '2026-12-24T12:00:00.000Z',
              updatedAt: '2026-12-24T12:00:00.000Z',
            }],
          } as T;
        }
        throw new Error('should not call run');
      },
      onStateChange: () => {},
      onItemNotification: (n) => notifications.push(n),
    });
    activeControllers.push(controller);

    controller.start();
    await waitUntil(() => notifications.length === 1);
    expect(notifications[0]?.markdown).toContain('Batch integration failed to converge');
    expect(notifications[0]?.markdown).toContain('batch_integration_non_convergence');
    expect(notifications[0]?.markdown).toContain('Root cause: REQUIRED_DIFF_TRUNCATED');
    expect(notifications[0]?.markdown).toContain('**Affected tasks:** `batch-a`, `batch-b`');

    // Same occurrenceCount -> deduplicated.
    controller.nudge();
    await new Promise((r) => setTimeout(r, 40));
    expect(notifications).toHaveLength(1);

    // New occurrence -> re-notifies user.
    occurrenceCount = 2;
    controller.nudge();
    await waitUntil(() => notifications.length === 2);
  });

  it('emits one deduplicated deadlock watchdog notification when stalled with deferred/staged items and re-arms after active work', async () => {
    const repo = makeTempDir();
    const notifications: OrchestratorItemNotification[] = [];
    const parent = makeItem({ id: 'parent', slug: 'foundation', stage: 'BLOCKED', sourceChatId: 'chat-dl' });
    const child = makeItem({ id: 'child', slug: 'eyes', stage: 'IMPL_QUEUED', sourceChatId: 'chat-dl' });
    const stagedItem = makeItem({ slug: 'staged-sib', stage: 'STAGED', sourceChatId: 'chat-dl' });
    const deferredItem = makeItem({ slug: 'waiting-sib', stage: 'IMPL_QUEUED', sourceChatId: 'chat-dl' });
    let phase: 'deadlock' | 'active' | 'deadlock-again' = 'deadlock';

    const controller = new OrchestratorAutoDrainController({
      getRepoRoot: () => repo,
      getCliPath: () => undefined,
      isEnabled: () => true,
      idlePollMs: 60_000,
      activePollMs: 60_000,
      runCliFn: async <T = unknown>(params: RunOrchestratorCliParams): Promise<T> => {
        if (params.command.kind === 'status') {
          if (phase === 'active') {
            return makeSnapshot([stagedItem, deferredItem], [], { design: 0, impl: 1, merge: 0 }) as T;
          }
          return {
            items: [stagedItem, deferredItem, parent, child],
            activeSessions: [],
            plan: {
              launchable: [],
              deferred: [{ itemId: child.id, slug: child.slug, lane: 'impl', reason: 'dependency_blocked', details: ['foundation:BLOCKED'] },
                { itemId: deferredItem.id, slug: deferredItem.slug, lane: 'impl', reason: 'scope_conflict' }],
              activeCounts: { design: 0, impl: 0, merge: 0 },
            },
          } as T;
        }
        throw new Error('should not call run');
      },
      onStateChange: () => {},
      onItemNotification: (n) => notifications.push(n),
    });
    activeControllers.push(controller);

    controller.start();
    await waitUntil(() => notifications.length === 1);
    expect(notifications[0]?.stage).toBe('STALLED');
    expect(notifications[0]?.sourceChatId).toBe('chat-dl');
    expect(notifications[0]?.markdown).not.toContain('deadlock');
    expect(notifications[0]?.markdown).toContain('scope_conflict');
    expect(notifications[0]?.markdown).toContain('staged-sib');
    expect(notifications[0]?.markdown).toContain('foundation');
    expect(notifications[0]?.markdown).not.toContain('eyes');

    // Repeated idle poll -> deduplicated.
    controller.nudge();
    await new Promise((r) => setTimeout(r, 40));
    expect(notifications).toHaveLength(1);

    // Work resumes -> clears deadlock signature.
    phase = 'active';
    controller.nudge();
    await new Promise((r) => setTimeout(r, 40));
    expect(notifications).toHaveLength(1);

    // Stalls again -> re-arms and notifies once more.
    phase = 'deadlock-again';
    controller.nudge();
    await waitUntil(() => notifications.length === 2);
    expect(notifications[1]?.stage).toBe('STALLED');
  });

  it('Wave 2: covers --drain alias, /queue hints, exit-1 JSON batch-promote, dirty READY_TO_PROMOTE message, circuit auto-recovery, and failure re-notification', async () => {
    // 1) /queue run accepts both --drain and --process-queue, and error hints use /queue.
    expect(parseOrchestratorSlashCommand('/queue run --drain')).toMatchObject({ kind: 'run', mode: 'process-queue' });
    expect(parseOrchestratorSlashCommand('/queue run --process-queue')).toMatchObject({ kind: 'run', mode: 'process-queue' });
    expect(parseOrchestratorSlashCommand('/queue retry')).toMatchObject({ kind: 'error', error: expect.stringContaining('/queue retry') });
    expect(parseOrchestratorSlashCommand('/queue cancel')).toMatchObject({ kind: 'error', error: expect.stringContaining('/queue cancel') });

    // 2) buildCompletedNotification distinguishes dirty chat worktree READY_TO_PROMOTE from Tier 3 governance approval.
    const dirtyNotif = buildCompletedNotification('merge', makeItem({
      slug: 'worker-a',
      stage: 'AWAITING_MERGE_APPROVAL',
      blockedReason: 'Chat worktree has uncommitted changes; commit or stash before promoting.',
    }));
    expect(dirtyNotif?.markdown).toContain('uncommitted worktree changes');
    expect(dirtyNotif?.markdown).not.toContain('protected area');
    const govNotif = buildCompletedNotification('merge', makeItem({
      slug: 'worker-b',
      stage: 'AWAITING_MERGE_APPROVAL',
      blockedReason: 'Touches governance-protected paths.',
    }));
    expect(govNotif?.markdown).toContain('Tier 3 approval required');

    // 3) runChatWorktreeCli resolves structured JSON outcome on exit code 1.
    const repo = makeTempDir();
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    const fakeCli = path.join(repo, 'fake-chat-wt.mjs');
    fs.writeFileSync(
      fakeCli,
      'console.log(JSON.stringify({ outcome: "READY_TO_PROMOTE", error: "dirty chat worktree" })); process.exit(1);\n',
      'utf8',
    );
    const { runChatWorktreeCli } = await import('../../../vscode-extension/src/worktree/chat-worktree-bridge.js');
    const promoRes = await runChatWorktreeCli<{ outcome: string; error: string }>({
      action: 'batch-promote',
      repoRoot: repo,
      sessionId: 'b-1',
      cliPath: fakeCli,
    });
    expect(promoRes).toEqual({ outcome: 'READY_TO_PROMOTE', error: 'dirty chat worktree' });

    // 4) circuitOpen auto-recovers when external snapshot state changes (new item submitted).
    let snapPhase: 'first' | 'changed' | 'done' = 'first';
    let runCount = 0;
    const recNotifs: OrchestratorItemNotification[] = [];
    const item1 = makeItem({ id: 'it-1', slug: 'task-1', stage: 'IMPL_QUEUED', sourceChatId: 'c-rec' });
    const item2 = makeItem({ id: 'it-2', slug: 'task-2', stage: 'IMPL_QUEUED', sourceChatId: 'c-rec' });
    const recCtrl = new OrchestratorAutoDrainController({
      getRepoRoot: () => repo,
      getCliPath: () => undefined,
      isEnabled: () => true,
      idlePollMs: 30,
      activePollMs: 30,
      maxConsecutiveErrors: 1,
      errorRetryDelayMs: 0,
      runCliFn: async <T = unknown>(params: RunOrchestratorCliParams): Promise<T> => {
        if (params.command.kind === 'status') {
          if (snapPhase === 'done') {
            return makeSnapshot([{ ...item1, stage: 'MERGED' }, { ...item2, stage: 'MERGED' }], []) as T;
          }
          const items = snapPhase === 'first' ? [item1] : [item1, item2];
          return makeSnapshot(items, items.map((i) => ({ itemId: i.id, slug: i.slug, lane: 'impl' as const }))) as T;
        }
        runCount += 1;
        if (runCount === 1) throw new Error('transient-1');
        snapPhase = 'done';
        return { mode: 'once', ticksExecuted: 1, completed: [{ lane: 'impl', item: { ...item2, stage: 'MERGED' } }], failed: [] } satisfies OrchestratorRunResultView as T;
      },
      onStateChange: () => {},
      onItemNotification: (n) => recNotifs.push(n),
    });
    activeControllers.push(recCtrl);
    recCtrl.start();
    await waitUntil(() => runCount === 1 && !recCtrl.getState().draining);
    expect(recNotifs.some((n) => n.markdown.includes('transient-1'))).toBe(true);
    snapPhase = 'changed';
    await waitUntil(() => runCount === 2 && !recCtrl.getState().draining);
    expect(recNotifs.some((n) => n.slug === 'task-2' && n.stage === 'MERGED')).toBe(true);
    recCtrl.dispose();

    // 5) notifiedItemStageKeys re-notifies when the same item fails again with a new updatedAt / blockedReason.
    const renRepo = makeTempDir();
    let failTurn = 0;
    const renNotifs: OrchestratorItemNotification[] = [];
    const renItem = makeItem({ id: 'it-ren', slug: 'ren-task', stage: 'IMPL_QUEUED', sourceChatId: 'c-ren' });
    const renCtrl = new OrchestratorAutoDrainController({
      getRepoRoot: () => renRepo,
      getCliPath: () => undefined,
      isEnabled: () => true,
      idlePollMs: 60_000,
      activePollMs: 60_000,
      runCliFn: async <T = unknown>(params: RunOrchestratorCliParams): Promise<T> => {
        if (params.command.kind === 'status') {
          const curStage = failTurn === 0 ? 'IMPL_QUEUED' : 'BLOCKED';
          const curItem: OrchestratorItemView = {
            ...renItem,
            stage: curStage,
            updatedAt: `2026-12-24T12:0${failTurn}:00.000Z`,
            blockedReason: failTurn === 0 ? null : `failure-${failTurn}`,
          };
          return makeSnapshot([curItem], []) as T;
        }
        return { mode: 'once', ticksExecuted: 1, completed: [], failed: [] } satisfies OrchestratorRunResultView as T;
      },
      onStateChange: () => {},
      onItemNotification: (n) => renNotifs.push(n),
    });
    activeControllers.push(renCtrl);
    failTurn = 1;
    renCtrl.start();
    await waitUntil(() => renNotifs.length === 1);
    failTurn = 2;
    renCtrl.nudge();
    await waitUntil(() => renNotifs.length === 2);
    renCtrl.dispose();
  });

  it('resolveWindowsSafeSpawn wraps crucible and .cmd/.bat shims on win32 and rejects cmd.exe metacharacters', async () => {
    const { resolveWindowsSafeSpawn } = await import('../../../vscode-extension/src/chat/chat-runner.js');
    expect(resolveWindowsSafeSpawn('crucible', ['queue', 'status'], { ComSpec: 'C:\\Windows\\System32\\cmd.exe' }, 'win32')).toEqual({
      cmd: 'C:\\Windows\\System32\\cmd.exe',
      cmdArgs: ['/d', '/c', 'crucible', 'queue', 'status'],
      wrappedCmd: true,
    });
    expect(resolveWindowsSafeSpawn('C:\\bin\\agy.cmd', ['--version'], { ComSpec: 'C:\\Windows\\System32\\cmd.exe' }, 'win32')).toEqual({
      cmd: 'C:\\Windows\\System32\\cmd.exe',
      cmdArgs: ['/d', '/c', 'C:\\bin\\agy.cmd', '--version'],
      wrappedCmd: true,
    });
    expect(resolveWindowsSafeSpawn('C:\\bin\\agy.exe', ['--version'], undefined, 'win32')).toEqual({
      cmd: 'C:\\bin\\agy.exe',
      cmdArgs: ['--version'],
      wrappedCmd: false,
    });
    expect(resolveWindowsSafeSpawn('crucible', ['queue', 'status'], undefined, 'linux')).toEqual({
      cmd: 'crucible',
      cmdArgs: ['queue', 'status'],
      wrappedCmd: false,
    });
    for (const bad of ['x&y', 'x|y', 'x<y', 'x>y', 'x^y', '%ENV%', 'x\ny']) {
      expect(() => resolveWindowsSafeSpawn('crucible', ['chat-wt', 'merge', 's1', '--message', bad], undefined, 'win32')).toThrow();
      expect(() => resolveWindowsSafeSpawn('C:\\bin\\agy.cmd', [bad], undefined, 'win32')).toThrow();
    }
  });

  it('forwards runMode="process-queue" when configured while defaulting to "once"', async () => {
    const seenModes: string[] = [];
    const ctrl = new OrchestratorAutoDrainController({
      getRepoRoot: () => '/repo',
      getCliPath: () => undefined,
      isEnabled: () => true,
      reconcileOnStart: false,
      runMode: 'process-queue',
      idlePollMs: 5000,
      activePollMs: 5000,
      runCliFn: async <T>(params: { command: { kind: string; mode?: string } }): Promise<T> => {
        if (params.command.kind === 'status') {
          return makeSnapshot(
            [makeItem({ id: 'i-pq', slug: 'pq-task', stage: 'IMPL_QUEUED' })],
            seenModes.length === 0 ? [{ itemId: 'i-pq', slug: 'pq-task', lane: 'impl' }] : [],
          ) as T;
        }
        seenModes.push(params.command.mode ?? '');
        return {
          mode: 'process-queue',
          ticksExecuted: 1,
          claimedCount: 1,
          completed: [],
          failed: [],
        } as T;
      },
      onStateChange: () => {},
      onItemNotification: () => {},
    });
    activeControllers.push(ctrl);
    ctrl.start();
    await waitUntil(() => seenModes.length === 1);
    expect(seenModes).toEqual(['process-queue']);
    ctrl.dispose();
  });

  it('suppresses false stopped alerts on resolved_tier2, dedupes triage notices, stays fail-closed, and continues drain on idle triage progress', async () => {
    const baseItem = makeItem({ id: 'i-t1', slug: 'opt-engine', stage: 'VERIFY_FAILED', sourceChatId: 'chat-t1' });
    const requeuedItem = makeItem({ id: 'i-t1', slug: 'opt-engine', stage: 'IMPL_QUEUED', sourceChatId: 'chat-t1' });

    // Case 1 & 2: Stale VERIFY_FAILED + resolved_tier2 (with and without snapshot) emits ONLY triage notice.
    for (const withSnapshot of [true, false]) {
      const notifs: OrchestratorItemNotification[] = [];
      let statusCall = 0;
      const ctrl = new OrchestratorAutoDrainController({
        getRepoRoot: () => '/repo',
        getCliPath: () => undefined,
        isEnabled: () => true,
        reconcileOnStart: false,
        idlePollMs: 5000,
        activePollMs: 5000,
        runCliFn: async <T>(params: { command: { kind: string } }): Promise<T> => {
          if (params.command.kind === 'status') {
            statusCall += 1;
            if (statusCall === 1) {
              return makeSnapshot([baseItem], [{ itemId: 'i-t1', slug: 'opt-engine', lane: 'impl' }]) as T;
            }
            return makeSnapshot([requeuedItem], []) as T;
          }
          return {
            mode: 'once',
            ticksExecuted: 1,
            claimedCount: 1,
            completed: [],
            failed: [{ lane: 'impl', item: baseItem, error: 'blind blocked' }],
            triaged: [
              {
                workOrderId: 'opt-engine',
                triggerId: 'alert-1',
                triggerKind: 'product_quality_alert',
                status: 'resolved_tier2',
                attempt: 1,
                summary: 'Revise WorkOrder to preserve Heavy/Flora traits',
              },
              {
                workOrderId: 'opt-engine',
                triggerId: 'alert-1',
                triggerKind: 'product_quality_alert',
                status: 'resolved_tier2',
                attempt: 1,
                summary: 'Duplicate notice',
              },
            ],
            ...(withSnapshot ? { snapshot: makeSnapshot([requeuedItem], []) } : {}),
          } as T;
        },
        onStateChange: () => {},
        onItemNotification: (n) => {
          notifs.push(n);
        },
      });
      activeControllers.push(ctrl);
      ctrl.start();
      await waitUntil(() => statusCall >= 2 && notifs.length >= 1);
      await new Promise((r) => setTimeout(r, 30));
      expect(notifs).toHaveLength(1);
      expect(notifs[0]!.status).toBe('done');
      expect(notifs[0]!.sourceChatId).toBe('chat-t1');
      expect(notifs[0]!.markdown).toContain('🧭 The coordinator approved a retry');
      expect(notifs[0]!.markdown).toContain('`opt-engine`');
      expect(notifs[0]!.markdown).not.toContain('❌ Automatic run stopped');
      ctrl.dispose();
    }

    // Case 3: Fail-closed — resolved_tier2 earlier, but snapshot still VERIFY_FAILED -> emits both triage notice and stopped error.
    {
      const notifs: OrchestratorItemNotification[] = [];
      let statusCall = 0;
      const ctrl = new OrchestratorAutoDrainController({
        getRepoRoot: () => '/repo',
        getCliPath: () => undefined,
        isEnabled: () => true,
        reconcileOnStart: false,
        idlePollMs: 5000,
        activePollMs: 5000,
        runCliFn: async <T>(params: { command: { kind: string } }): Promise<T> => {
          if (params.command.kind === 'status') {
            statusCall += 1;
            if (statusCall === 1) {
              return makeSnapshot([baseItem], [{ itemId: 'i-t1', slug: 'opt-engine', lane: 'impl' }]) as T;
            }
            return makeSnapshot([baseItem], []) as T;
          }
          return {
            mode: 'once',
            ticksExecuted: 1,
            claimedCount: 1,
            completed: [],
            failed: [{ lane: 'impl', item: baseItem, error: 'still failing after v2' }],
            triaged: [
              {
                workOrderId: 'opt-engine',
                triggerId: 'alert-2',
                triggerKind: 'product_quality_alert',
                status: 'resolved_tier2',
                attempt: 1,
                summary: 'Requeued once before final failure',
              },
            ],
            snapshot: makeSnapshot([baseItem], []),
          } as T;
        },
        onStateChange: () => {},
        onItemNotification: (n) => {
          notifs.push(n);
        },
      });
      activeControllers.push(ctrl);
      ctrl.start();
      await waitUntil(() => notifs.length === 2);
      expect(notifs[0]!.status).toBe('done');
      expect(notifs[0]!.markdown).toContain('🧭 The coordinator approved a retry');
      expect(notifs[1]!.status).toBe('error');
      expect(notifs[1]!.markdown).toContain('❌ Automatic run stopped');
      expect(notifs[1]!.markdown).toContain('still failing after v2');
      ctrl.dispose();
    }

    // Case 4: claimedCount=0 with resolved_tier2 and launchableCount>0 continues drainLoop instead of breaking early.
    {
      let runCalls = 0;
      const notifs: OrchestratorItemNotification[] = [];
      const ctrl = new OrchestratorAutoDrainController({
        getRepoRoot: () => '/repo',
        getCliPath: () => undefined,
        isEnabled: () => true,
        reconcileOnStart: false,
        idlePollMs: 5000,
        activePollMs: 5000,
        runCliFn: async <T>(params: { command: { kind: string } }): Promise<T> => {
          if (params.command.kind === 'status') {
            if (runCalls === 0) {
              return makeSnapshot([baseItem], [{ itemId: 'i-t1', slug: 'opt-engine', lane: 'impl' }]) as T;
            }
            if (runCalls === 1) {
              return makeSnapshot([requeuedItem], [{ itemId: 'i-t1', slug: 'opt-engine', lane: 'impl' }]) as T;
            }
            return makeSnapshot([makeItem({ id: 'i-t1', slug: 'opt-engine', stage: 'MERGED', sourceChatId: 'chat-t1' })], []) as T;
          }
          runCalls += 1;
          if (runCalls === 1) {
            return {
              mode: 'once',
              ticksExecuted: 1,
              claimedCount: 0,
              completed: [],
              failed: [],
              triaged: [
                {
                  workOrderId: 'opt-engine',
                  triggerId: 'alert-idle',
                  triggerKind: 'product_quality_alert',
                  status: 'resolved_tier2',
                  attempt: 1,
                  summary: 'Idle triage requeued opt-engine',
                },
              ],
              snapshot: makeSnapshot([requeuedItem], [{ itemId: 'i-t1', slug: 'opt-engine', lane: 'impl' }]),
            } as T;
          }
          return {
            mode: 'once',
            ticksExecuted: 1,
            claimedCount: 1,
            completed: [{ lane: 'merge', item: makeItem({ id: 'i-t1', slug: 'opt-engine', stage: 'MERGED', sourceChatId: 'chat-t1' }) }],
            failed: [],
          } as T;
        },
        onStateChange: () => {},
        onItemNotification: (n) => {
          notifs.push(n);
        },
      });
      activeControllers.push(ctrl);
      ctrl.start();
      await waitUntil(() => runCalls === 2 && notifs.length === 2);
      expect(runCalls).toBe(2);
      expect(notifs[0]!.markdown).toContain('🧭 The coordinator approved a retry');
      expect(notifs[1]!.markdown).toContain('✅ Automatic run complete (merged)');
      ctrl.dispose();
    }
  });
});

it('deduplicates persisted decision notifications across providers while retaining changed requests', () => {
  const repo = makeTempDir();
  const session = createSession(repo, 'Decision');
  for (const markdown of ['first', 'first', 'updated']) {
    const provider = new ChatViewProvider(makeMockVscode(repo).vscode, { notifyFn: () => {} });
    activeProviders.push(provider);
    provider['handleOrchestratorItemNotification']({
      itemId: 'hreq_1', slug: 'sample', sourceChatId: session.id, status: 'error',
      stage: 'AWAITING_HUMAN_APPROVAL', lane: 'merge', markdown, notificationBody: markdown,
    });
  }
  expect(getSession(repo, session.id)?.messages.map(m => m.markdown)).toEqual(['first', 'updated']);
});

it('distinguishes an upstream hold from a proven dependency cycle', async () => {
  const { classifyDeferred } = await import('../../../vscode-extension/src/orchestration/orchestrator-autodrain.js');
  const wait = (slug: string, dep: string) => ({
    itemId: slug, slug, lane: 'impl' as const, reason: 'dependency_unmet', details: [dep],
  });
  expect(classifyDeferred([wait('clay', 'sim:AWAITING_MERGE_APPROVAL')])[0]?.reason).toBe('dependency_unmet');
  expect(classifyDeferred([wait('a','b:IMPL_QUEUED'), wait('b','a:IMPL_QUEUED'), wait('c','b:IMPL_QUEUED')])
    .map(d => d.reason)).toEqual(['dependency_cycle','dependency_cycle','dependency_unmet']);
});

it.each(['read', 'write', 'deleted'])('handles %s during promotion delivery with unchanged SQLite', async failure => {
  const repo = makeTempDir(), session = createSession(repo, 'Batch');
  const file = path.join(repo, '.crucible-runtime', 'chat-sessions', session.id + '.json');
  const saved = fs.readFileSync(file);
  const provider = new ChatViewProvider(makeMockVscode(repo).vscode, { notifyFn: () => {} });
  activeProviders.push(provider);
  const snapshot = { ...makeSnapshot([]), recentPromotions: [
    { batchId: 'b-test', chatSessionId: session.id, slugs: ['a', 'b'], head: 'abc12345' },
  ] };
  let calls = 0;
  const controller = new OrchestratorAutoDrainController({
    getRepoRoot: () => repo, getCliPath: () => undefined, isEnabled: () => true,
    getDbFingerprint: () => 'unchanged', onStateChange: () => {},
    runCliFn: async <T>() => { calls++; return snapshot as T; },
    onItemNotification: e => provider['handleOrchestratorItemNotification'](e),
  });
  activeControllers.push(controller);
  if (failure === 'read') fs.writeFileSync(file, '{');
  if (failure === 'deleted') fs.unlinkSync(file);
  const spy = failure === 'write' ? vi.spyOn(chatStore, 'appendMessage').mockImplementationOnce(() => {
    throw new Error('temporary write error');
  }) : undefined;
  try {
    await controller['pollOnce']();
    expect(calls).toBe(1);
    if (failure === 'write') expect(getSession(repo, session.id)?.messages).toHaveLength(0);
  } finally {
    spy?.mockRestore();
    if (failure === 'read') fs.writeFileSync(file, saved);
  }
  await controller['pollOnce']();
  await controller['pollOnce']();
  if (failure === 'deleted') {
    expect(calls).toBe(1);
    expect(fs.existsSync(file)).toBe(false);
  } else {
    expect(calls).toBe(2);
    expect(getSession(repo, session.id)?.messages.map(m => m.orchestratorReport?.itemId)).toEqual(['batch:b-test']);
    expect(getSession(repo, session.id)?.lastRunStatus).toBe('done');
  }
});

it.each(['cleanup first', 'merge first', 'legacy cleanup'])('keeps cleanup and merge reports distinct across restarts: %s', async order => {
  const repo = makeTempDir(), session = createSession(repo, 'Recovery');
  const item = { ...makeItem({ slug: 'single', stage: 'MERGED', sourceChatId: session.id }), targetBranch: 'crucible/chat-' + session.id };
  const snapshot = { ...makeSnapshot([]), recentMerged: [item] };
  if (order === 'legacy cleanup') chatStore.appendMessage(repo, session.id, {
    role: 'assistant', markdown: '🧹 キャンセル/完了済みタスク `single` の残留セッション・スコープロックを自動解放しました。',
    orchestratorReport: { itemId: item.id, slug: item.slug, stage: 'MERGED', status: 'done' },
  });
  for (let restart = 0; restart < 2; restart++) {
    const provider = new ChatViewProvider(makeMockVscode(repo).vscode, { notifyFn: () => {} });
    activeProviders.push(provider);
    const controller = new OrchestratorAutoDrainController({
      getRepoRoot: () => repo, getCliPath: () => undefined, isEnabled: () => true,
      onStateChange: () => {}, onItemNotification: e => provider['handleOrchestratorItemNotification'](e),
      runCliFn: async <T>() => ({ reconciled: [{ item, session: { id: 'merge-worker', lane: 'merge' } }] }) as T,
    });
    activeControllers.push(controller);
    if (order === 'merge first') controller['applySnapshot'](snapshot);
    await controller['runDeadWorkerReconcile'](repo);
    controller['applySnapshot'](snapshot);
    const messages = getSession(repo, session.id)!.messages;
    expect(messages).toHaveLength(2);
    expect(messages.filter(m => m.markdown.includes('Merged into the dedicated worktree'))).toHaveLength(1);
    const cleanup = messages.find(m => m.markdown.includes(order === 'legacy cleanup' ? '残留セッション' : 'stale sessions'));
    expect(cleanup?.orchestratorReport?.itemId).toBe(item.id);
    if (order !== 'legacy cleanup') expect(cleanup?.orchestratorReport?.cleanupSessionId).toBe('merge-worker');
  }
});

it('recovers a missed merge from status once in the originating chat across restarts', () => {
  const repo = makeTempDir();
  const session = createSession(repo, 'UV');
  const other = createSession(repo, 'Other');
  const item = makeItem({ slug: 'uv', stage: 'MERGED', sourceChatId: session.id });
  const snapshot = { ...makeSnapshot([]), recentMerged: [item] };
  for (let restart = 0; restart < 2; restart++) {
    const provider = new ChatViewProvider(makeMockVscode(repo).vscode, { notifyFn: () => {} });
    activeProviders.push(provider);
    const controller = provider['autoDrain']!;
    controller['applySnapshot'](snapshot);
    controller['applySnapshot'](snapshot);
    expect(getSession(repo, session.id)?.messages.map(m => m.orchestratorReport?.itemId)).toEqual([item.id]);
    expect(getSession(repo, other.id)?.messages).toHaveLength(0);
  }
});
it('delivers one final batch report to its chat despite previous item reports and reloads', () => {
  const repo = makeTempDir(), session = createSession(repo, 'Work'), other = createSession(repo, 'Other');
  const item = { ...makeItem({ slug: 'a', stage: 'MERGED', sourceChatId: session.id }), integrationBatchId: 'b-test' };
  expect(buildCompletedNotification('merge', item)).toBeNull();
  const promotion = { batchId: 'b-test', chatSessionId: session.id, slugs: ['a','b'], head: '123456789abc' };
  for (let i = 0; i < 2; ++i) {
    const provider = new ChatViewProvider(makeMockVscode(repo).vscode, { notifyFn: () => {} });
    activeProviders.push(provider);
    const controller = provider['autoDrain']!;
    if (!i) controller['applySnapshot']({ ...makeSnapshot([]), recentMerged: [
      { id: 'legacy', slug: 'a', stage: 'MERGED', sourceChatId: session.id, targetBranch: 'chat' },
    ] });
    for (let n = 0; n < 2; n++) controller['applySnapshot']({ ...makeSnapshot([]), recentPromotions: [promotion] });
    const messages = getSession(repo, session.id)!.messages;
    expect(messages.map(m => m.orchestratorReport?.itemId)).toEqual(['legacy','batch:b-test']);
    expect(messages[1]?.markdown).toContain('12345678');
    expect(getSession(repo, other.id)?.messages).toHaveLength(0);
  }
});
