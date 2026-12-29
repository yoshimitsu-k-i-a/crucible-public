import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { StartAgyTurnParams, StartSlashCommandParams } from '../../../vscode-extension/src/chat/chat-runner.js';
import {
  claimTaskOwnership,
  createSession,
  deleteSession,
  getSession,
  getTaskOwner,
} from '../../../vscode-extension/src/chat/chat-store.js';
import { buildChatWebviewHtml, ChatViewProvider } from '../../../vscode-extension/src/chat/chat-view.js';
import type { Uri, VscodeApi, WebviewView } from '../../../vscode-extension/src/shared/vscode-api.js';

const tempDirs: string[] = [];
const providers: ChatViewProvider[] = [];

function makeTempDir(prefix = 'crucible-spec-guard-'): string {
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

function git(repoRoot: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function initGitRepo(files: Record<string, string>): string {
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

function createHarness(
  repoRoot: string,
  options: {
    warningReply?: string | undefined;
    onAgyStart?: (params: StartAgyTurnParams) => void;
    onSlashStart?: (params: StartSlashCommandParams) => void;
  } = {},
) {
  const posted: Array<Record<string, unknown>> = [];
  const agyCalls: StartAgyTurnParams[] = [];
  const slashCalls: StartSlashCommandParams[] = [];
  const warningCalls: string[] = [];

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
      showWarningMessage: async (message: string) => {
        warningCalls.push(message);
        return options.warningReply;
      },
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
    brainDirs: [],
    streamPersistDebounceMs: 0,
    runPreflight: () => ({ section: '' }),
    startAgyTurnFn: (params) => {
      agyCalls.push(params);
      options.onAgyStart?.(params);
      return { cancel() {} };
    },
    startSlashCommandFn: (params) => {
      slashCalls.push(params);
      options.onSlashStart?.(params);
      return { cancel() {} };
    },
  });
  providers.push(provider);

  const webviewView: WebviewView = {
    webview: {
      cspSource: 'https://file+.vscode-resource.vscode-cdn.net',
      options: {},
      html: '',
      postMessage: async (msg) => {
        posted.push(msg as Record<string, unknown>);
        return true;
      },
      onDidReceiveMessage: () => ({ dispose() {} }),
    },
    visible: true,
    onDidDispose: () => ({ dispose() {} }),
  };
  provider.resolveWebviewView(webviewView, {}, { isCancellationRequested: false });

  return { provider, posted, agyCalls, slashCalls, warningCalls };
}

afterEach(() => {
  while (providers.length > 0) {
    try { providers.pop()!.dispose(); } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('ChatViewProvider turn-envelope spec protection & auto-claim', () => {
  it('reverts modifications/deletions to other sessions specs and auto-claims newly written own specs (including custom specsDir)', async () => {
    const repo = initGitRepo({
      'crucible.config.json': JSON.stringify({ paths: { specsDir: 'specifications' } }),
      'specifications/other-tracked.md': '# Other Tracked\n',
    });
    writeFiles(repo, { 'specifications/other-untracked.md': '# Other Untracked\n' });

    const s1 = createSession(repo, 'Session Owner');
    const s2 = createSession(repo, 'Session Writer');
    claimTaskOwnership(repo, s1.id, 'other-tracked');
    claimTaskOwnership(repo, s1.id, 'other-untracked');

    const { provider } = createHarness(repo, {
      onAgyStart: (params) => {
        writeFiles(repo, {
          'specifications/other-tracked.md': '# Tampered Tracked\n',
          'specifications/own-new-task.md': '# Own New Task\n',
        });
        fs.rmSync(path.join(repo, 'specifications/other-untracked.md'));
        params.onDone?.({ kind: 'result', conversationId: 'conv-w1', response: 'Created spec.', isError: false });
      },
    });

    await provider.handleMessage({ type: 'switchSession', sessionId: s2.id });
    await provider.handleMessage({ type: 'send', sessionId: s2.id, text: 'Draft own spec' });

    expect(fs.readFileSync(path.join(repo, 'specifications/other-tracked.md'), 'utf8')).toBe('# Other Tracked\n');
    expect(fs.readFileSync(path.join(repo, 'specifications/other-untracked.md'), 'utf8')).toBe('# Other Untracked\n');
    expect(fs.readFileSync(path.join(repo, 'specifications/own-new-task.md'), 'utf8')).toBe('# Own New Task\n');

    expect(getTaskOwner(repo, 'own-new-task')?.sessionId).toBe(s2.id);
    expect(getSession(repo, s2.id)?.ownedSlugs).toEqual(['own-new-task']);
    expect(getSession(repo, s2.id)?.activeSlug).toBe('own-new-task');

    const sysWarnings = getSession(repo, s2.id)!.messages.filter((m) => m.role === 'system');
    expect(sysWarnings).toHaveLength(1);
    expect(sysWarnings[0]!.markdown).toContain('protected-spec-modified');
    expect(sysWarnings[0]!.markdown).toContain('protected-spec-deleted');
    expect(sysWarnings[0]!.markdown).toContain('active `specs/*.md` files are protected');
  });
});

describe('ChatViewProvider cross-session command guard, switch, adopt, and release', () => {
  it.each([
    { label: 'typed /run', msg: { type: 'send', text: '/run alpha-task' }, pendingCommand: '/run alpha-task' },
    { label: 'typed /verify <slug>', msg: { type: 'send', text: '/verify alpha-task --tier fast' }, pendingCommand: '/verify alpha-task --tier fast' },
    { label: 'typed /review', msg: { type: 'send', text: '/review alpha-task --mode both' }, pendingCommand: '/review alpha-task --mode both' },
    { label: 'typed /merge', msg: { type: 'send', text: '/merge alpha-task' }, pendingCommand: '/merge alpha-task' },
    { label: 'typed /cancel', msg: { type: 'send', text: '/cancel alpha-task --reason stale' }, pendingCommand: '/cancel alpha-task --reason stale' },
    { label: 'suggested /run', msg: { type: 'runSuggestedCommand', command: '/run alpha-task' }, pendingCommand: '/run alpha-task' },
    { label: 'suggested /cancel', msg: { type: 'runSuggestedCommand', command: '/cancel alpha-task --reason "stale"' }, pendingCommand: '/cancel alpha-task --reason "stale"' },
  ])('blocks $label when task is owned by another session and persists taskGuard', async ({ msg, pendingCommand }) => {
    const repo = makeTempDir();
    const s1 = createSession(repo, 'Owner Alpha');
    const s2 = createSession(repo, 'Other Beta');
    claimTaskOwnership(repo, s1.id, 'alpha-task');

    const { provider, posted, slashCalls } = createHarness(repo, { warningReply: 'Run' });
    await provider.handleMessage({ type: 'switchSession', sessionId: s2.id });
    posted.length = 0;

    await provider.handleMessage({ ...msg, sessionId: s2.id });

    expect(slashCalls).toHaveLength(0);
    const persisted = getSession(repo, s2.id)!;
    const guardMsg = persisted.messages.find((m) => m.taskGuard);
    expect(guardMsg?.taskGuard).toEqual({
      slug: 'alpha-task',
      ownerSessionId: s1.id,
      ownerSessionTitle: 'Owner Alpha',
      pendingCommand,
    });

    const stateMsgs = posted.at(-1)!['messages'] as Array<Record<string, unknown>>;
    const lastViewMsg = stateMsgs.at(-1)!;
    expect(lastViewMsg['taskGuardView']).toEqual({
      slug: 'alpha-task',
      ownerSessionId: s1.id,
      ownerSessionTitle: 'Owner Alpha',
      pendingCommand,
      ownerExists: true,
      ownerRunning: false,
      stillOwnedByOther: true,
    });
  });

  it('allows /verify without slug and claims ownership on /run for unowned task', async () => {
    const repo = makeTempDir();
    const s1 = createSession(repo, 'Owner');
    const s2 = createSession(repo, 'Runner');
    claimTaskOwnership(repo, s1.id, 'other-task');

    const { provider, slashCalls } = createHarness(repo, {
      onSlashStart: (params) => { params.onDone?.('OK'); },
    });
    await provider.handleMessage({ type: 'switchSession', sessionId: s2.id });
    await provider.handleMessage({ type: 'send', sessionId: s2.id, text: '/verify' });
    expect(slashCalls).toHaveLength(1);
    expect(slashCalls[0]!.parsed).toEqual({ kind: 'cli', command: 'verify', cliArgs: ['verify'] });

    await provider.handleMessage({ type: 'send', sessionId: s2.id, text: '/run legacy-task' });
    expect(slashCalls).toHaveLength(2);
    expect(getTaskOwner(repo, 'legacy-task')?.sessionId).toBe(s2.id);
    expect(getSession(repo, s2.id)?.activeSlug).toBe('legacy-task');
  });

  it('refuses adopt while owner session is running, allows adopt when idle, and updates guard state', async () => {
    const repo = makeTempDir();
    const s1 = createSession(repo, 'Running Owner');
    const s2 = createSession(repo, 'Adopter');
    claimTaskOwnership(repo, s1.id, 'alpha-task');

    let finishS1Turn: (() => void) | undefined;
    const { provider, posted, slashCalls, warningCalls } = createHarness(repo, {
      onAgyStart: (params) => {
        finishS1Turn = () => params.onDone?.({ kind: 'result', conversationId: 'conv-s1', response: 'Done', isError: false });
      },
    });

    // Start active run on s1
    await provider.handleMessage({ type: 'switchSession', sessionId: s1.id });
    await provider.handleMessage({ type: 'send', sessionId: s1.id, text: 'Working on alpha-task' });

    // Switch to s2 and trigger command guard
    await provider.handleMessage({ type: 'switchSession', sessionId: s2.id });
    await provider.handleMessage({ type: 'send', sessionId: s2.id, text: '/run alpha-task' });
    expect(slashCalls).toHaveLength(0);

    const blockedView = (posted.at(-1)!['messages'] as Array<Record<string, unknown>>).at(-1)!['taskGuardView'] as Record<string, unknown>;
    expect(blockedView['ownerRunning']).toBe(true);

    // Adopt refused while s1 is running
    await provider.handleMessage({
      type: 'adoptTaskOwnership',
      slug: 'alpha-task',
      sessionId: s2.id,
      pendingCommand: '/run alpha-task',
    });
    expect(warningCalls.at(-1)).toContain('Another session is running');
    expect(getTaskOwner(repo, 'alpha-task')?.sessionId).toBe(s1.id);

    // Finish s1 run -> adopt succeeds
    finishS1Turn?.();
    await provider.handleMessage({
      type: 'adoptTaskOwnership',
      slug: 'alpha-task',
      sessionId: s2.id,
      pendingCommand: '/run alpha-task',
    });

    expect(getTaskOwner(repo, 'alpha-task')?.sessionId).toBe(s2.id);
    expect(getSession(repo, s2.id)?.activeSlug).toBe('alpha-task');

    const msgs = posted.at(-1)!['messages'] as Array<Record<string, unknown>>;
    const priorGuardMsg = msgs.find((m) => m['taskGuardView']);
    expect((priorGuardMsg!['taskGuardView'] as Record<string, unknown>)['stillOwnedByOther']).toBe(false);

    const confirmMsg = msgs.at(-1)!;
    expect(confirmMsg['providerBadge']).toBeUndefined();
    expect(confirmMsg['suggestedCommands']).toEqual([{ command: '/run alpha-task', label: '▶ /run alpha-task' }]);
  });

  it('releases ownership on successful /merge and /cancel only (not on error or cancel), and marks ownerExists=false if deleted', async () => {
    const repo = makeTempDir();
    const s1 = createSession(repo, 'Owner');
    const s2 = createSession(repo, 'Deleted Owner');
    claimTaskOwnership(repo, s1.id, 'task-a');
    claimTaskOwnership(repo, s1.id, 'task-b');
    claimTaskOwnership(repo, s2.id, 'orphan-task');

    let slashOutcome: 'done' | 'error' | 'cancel' = 'error';
    const { provider, posted } = createHarness(repo, {
      onSlashStart: (params) => {
        if (slashOutcome === 'done') params.onDone?.('OK');
        else if (slashOutcome === 'error') params.onError?.('failed');
        else params.onCancel?.();
      },
    });

    await provider.handleMessage({ type: 'switchSession', sessionId: s1.id });
    slashOutcome = 'error';
    await provider.handleMessage({ type: 'send', sessionId: s1.id, text: '/merge task-a' });
    expect(getTaskOwner(repo, 'task-a')?.state).toBe('active');

    slashOutcome = 'cancel';
    await provider.handleMessage({ type: 'send', sessionId: s1.id, text: '/cancel task-a --reason x' });
    expect(getTaskOwner(repo, 'task-a')?.state).toBe('active');

    slashOutcome = 'done';
    await provider.handleMessage({ type: 'send', sessionId: s1.id, text: '/merge task-a' });
    expect(getTaskOwner(repo, 'task-a')).toBeNull();
    expect(getTaskOwner(repo, 'task-a', { includeClosed: true })?.closedReason).toBe('accepted');
    expect(getSession(repo, s1.id)?.activeSlug).toBe('task-b');

    await provider.handleMessage({ type: 'send', sessionId: s1.id, text: '/cancel task-b --reason cleanup' });
    expect(getTaskOwner(repo, 'task-b', { includeClosed: true })?.closedReason).toBe('discarded');
    expect(getSession(repo, s1.id)?.activeSlug).toBeUndefined();

    // Verify ownerExists=false if a guard message references a deleted session
    const s3 = createSession(repo, 'Viewer');
    await provider.handleMessage({ type: 'switchSession', sessionId: s3.id });
    await provider.handleMessage({ type: 'send', sessionId: s3.id, text: '/run orphan-task' });
    // Simulate stale reference where owner session was deleted externally after warning was recorded
    deleteSession(repo, s2.id);
    await provider.handleMessage({ type: 'switchSession', sessionId: s3.id });
    const guardView = (posted.at(-1)!['messages'] as Array<Record<string, unknown>>).find((m) => m['taskGuardView'])!['taskGuardView'] as Record<string, unknown>;
    expect(guardView['ownerExists']).toBe(false);
    expect(guardView['stillOwnedByOther']).toBe(false);
  });
});

describe('chat-view-html task guard UI', () => {
  it('renders switch/adopt buttons safely with strict CSP, respects ownerRunning/ownerExists, and dispatches messages', () => {
    const html = buildChatWebviewHtml('nonce-guard-1', 'https://file+.vscode-resource.vscode-cdn.net');
    const cspMatch = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html);
    const scriptMatch = /<script nonce="nonce-guard-1">([\s\S]*?)<\/script>/.exec(html);
    expect(cspMatch?.[1]).toContain("script-src 'nonce-nonce-guard-1'");
    expect((html.match(/\sstyle="/g) ?? [])).toHaveLength(0);
    const script = scriptMatch![1]!;
    expect(() => new Function(script)).not.toThrow();

    interface MockEl {
      id: string;
      style: Record<string, string>;
      hidden: boolean;
      disabled: boolean;
      value: string;
      innerHTML: string;
      textContent: string;
      scrollTop: number;
      scrollHeight: number;
      clientHeight: number;
      className: string;
      lastElementChild: MockEl | null;
      children: MockEl[];
      classList: { add: (c: string) => void; remove: (c: string) => void; contains: (c: string) => boolean };
      addEventListener: (ev: string, cb: (e: Record<string, unknown>) => void) => void;
      dispatch: (ev: string, partial?: Record<string, unknown>) => void;
      appendChild: (c: MockEl) => MockEl;
      setAttribute: (k: string, v: string) => void;
      getAttribute: (k: string) => string | null;
      hasAttribute: (k: string) => boolean;
      querySelectorAll: (sel: string) => MockEl[];
      closest: (sel: string) => MockEl | null;
      contains: (o: unknown) => boolean;
      setSelectionRange: () => void;
      focus: () => void;
    }

    const els = new Map<string, MockEl>();
    const queriedAdoptBtns: MockEl[] = [];
    const mkEl = (id = ''): MockEl => {
      const classes = new Set<string>();
      const attrs = new Map<string, string>();
      const listeners = new Map<string, Array<(e: Record<string, unknown>) => void>>();
      const el: MockEl = {
        id,
        style: {},
        hidden: false,
        disabled: false,
        value: '',
        innerHTML: '',
        textContent: '',
        scrollTop: 0,
        scrollHeight: 0,
        clientHeight: 200,
        className: '',
        lastElementChild: null,
        children: [],
        classList: {
          add: (c) => { classes.add(c); el.className = [...classes].join(' '); },
          remove: (c) => { classes.delete(c); el.className = [...classes].join(' '); },
          contains: (c) => classes.has(c),
        },
        addEventListener: (ev, cb) => { listeners.set(ev, [...(listeners.get(ev) ?? []), cb]); },
        dispatch: (ev, partial = {}) => {
          const event = { type: ev, target: el, preventDefault() {}, stopPropagation() {}, ...partial };
          for (const cb of listeners.get(ev) ?? []) cb(event);
        },
        appendChild: (c) => { el.children.push(c); el.lastElementChild = c; return c; },
        setAttribute: (k, v) => { attrs.set(k, String(v)); },
        getAttribute: (k) => attrs.get(k) ?? null,
        hasAttribute: (k) => attrs.has(k),
        querySelectorAll: (sel) => (sel === 'button.task-guard-btn' ? queriedAdoptBtns : []),
        closest: () => null,
        contains: (o) => o === el,
        setSelectionRange: () => {},
        focus: () => {},
      };
      return el;
    };
    const getEl = (id: string): MockEl => {
      let el = els.get(id);
      if (!el) { el = mkEl(id); els.set(id, el); }
      return el;
    };

    const adoptRunningBtn = mkEl();
    adoptRunningBtn.setAttribute('data-guard-action', 'adopt');
    adoptRunningBtn.setAttribute('data-owner-running', 'true');
    adoptRunningBtn.disabled = true;
    queriedAdoptBtns.push(adoptRunningBtn);

    let onMessageCb: ((ev: { data: unknown }) => void) | undefined;
    const posted: Array<Record<string, unknown>> = [];
    const runWebview = new Function(
      'acquireVsCodeApi', 'document', 'window', 'getComputedStyle', 'requestAnimationFrame', 'setInterval', 'clearInterval',
      script,
    ) as (...args: unknown[]) => void;

    runWebview(
      () => ({ postMessage: (m: Record<string, unknown>) => { posted.push(m); } }),
      { activeElement: null, getElementById: getEl, addEventListener: () => {}, createElement: () => mkEl() },
      { innerWidth: 720, addEventListener: (ev: string, cb: (e: { data: unknown }) => void) => { if (ev === 'message') onMessageCb = cb; } },
      () => ({ lineHeight: '19px', paddingTop: '0', paddingBottom: '0', borderTopWidth: '0', borderBottomWidth: '0' }),
      (cb: () => void) => { cb(); return 1; },
      () => 1,
      () => {},
    );

    onMessageCb!({
      data: {
        type: 'state',
        sessions: [{ id: 's2', title: 'S2', displayTitle: 'S2', preview: '', previewKind: 'assistant', searchText: 'S2', messageCount: 2, updatedAt: '2026-12-10T00:00:00Z', lastActivityAt: '2026-12-10T00:00:00Z' }],
        activeId: 's2',
        runningIds: [],
        messages: [
          {
            id: 'g1',
            role: 'assistant',
            markdown: 'Blocked',
            html: '<p>Blocked</p>',
            providerBadge: 'cli',
            taskGuardView: {
              slug: 'alpha-task',
              ownerSessionId: 's1',
              ownerSessionTitle: 'Alpha',
              pendingCommand: '/run alpha-task',
              ownerExists: true,
              ownerRunning: true,
              stillOwnedByOther: true,
            },
          },
          {
            id: 'g2',
            role: 'assistant',
            markdown: 'Orphan',
            html: '<p>Orphan</p>',
            providerBadge: 'cli',
            taskGuardView: {
              slug: 'beta-task',
              ownerSessionId: 's-missing',
              ownerSessionTitle: 'Missing',
              pendingCommand: '/merge beta-task',
              ownerExists: false,
              ownerRunning: false,
              stillOwnedByOther: true,
            },
          },
        ],
        contextTokens: 0,
        autoRotateTokens: 80000,
        running: false,
      },
    });

    const tlHtml = getEl('timeline').innerHTML;
    expect(tlHtml).toContain('data-guard-action="switch" data-owner-session-id="s1"');
    expect(tlHtml).toContain('Switch session');
    expect(tlHtml).toContain('data-guard-action="adopt" data-slug="alpha-task" data-pending-cmd="/run alpha-task" data-owner-running="true"');
    expect(tlHtml).toContain('Take over here</button>');
    expect(tlHtml).not.toContain('data-owner-session-id="s-missing"');
    // syncSuggestedActionButtonsDisabled keeps adopt button disabled when data-owner-running="true"
    expect(adoptRunningBtn.disabled).toBe(true);

    const timeline = getEl('timeline');
    const switchBtn = mkEl();
    switchBtn.setAttribute('data-guard-action', 'switch');
    switchBtn.setAttribute('data-owner-session-id', 's1');
    switchBtn.closest = ((sel: string) => (sel === 'button.task-guard-btn' ? switchBtn : null)) as () => MockEl | null;
    timeline.dispatch('click', { target: switchBtn });
    expect(posted.at(-1)).toEqual({ type: 'switchSession', sessionId: 's1' });

    const adoptBtn = mkEl();
    adoptBtn.setAttribute('data-guard-action', 'adopt');
    adoptBtn.setAttribute('data-slug', 'beta-task');
    adoptBtn.setAttribute('data-pending-cmd', '/merge beta-task');
    adoptBtn.closest = ((sel: string) => (sel === 'button.task-guard-btn' ? adoptBtn : null)) as () => MockEl | null;
    timeline.dispatch('click', { target: adoptBtn });
    expect(posted.at(-1)).toEqual({
      type: 'adoptTaskOwnership',
      slug: 'beta-task',
      sessionId: 's2',
      pendingCommand: '/merge beta-task',
    });
  });

  it('guards /abort <slug> across sessions while allowing owned or unassigned tasks', async () => {
    const repo = initGitRepo({ 'specs/abort-task.md': '# Abort Task\n' });
    const h = createHarness(repo);
    const s1 = createSession(repo, 'Owner');
    const s2 = createSession(repo, 'Other');
    claimTaskOwnership(repo, s1.id, 'abort-task', { setActive: true });

    await h.provider.handleMessage({ type: 'send', text: '/abort abort-task stop', sessionId: s2.id });
    expect(h.slashCalls).toHaveLength(0);

    await h.provider.handleMessage({ type: 'send', text: '/abort abort-task stop', sessionId: s1.id });
    expect(h.slashCalls).toHaveLength(1);
    expect(h.slashCalls[0]!.parsed).toEqual({
      kind: 'cli',
      command: 'abort',
      cliArgs: ['abort', 'abort-task', '--reason', 'stop'],
      slug: 'abort-task',
    });
  });
});
