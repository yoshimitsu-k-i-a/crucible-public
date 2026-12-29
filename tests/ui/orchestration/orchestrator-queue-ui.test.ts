import { aggregateDashboard } from '../../../src/observability/monitor/dashboard-observation.js';
import { queryExecutionTelemetry } from '../../../src/observability/telemetry/execution-telemetry.js';
import { openStateDb, withStateDb } from '../../../src/infrastructure/database/state-db.js';
import { claimNextOrchestratorDispatches, getOrchestratorSnapshot, submitOrchestratorRequest } from '../../../src/orchestration/queue/orchestrator.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSession, patchSessionWorktreeMeta, renameSession } from '../../../vscode-extension/src/chat/chat-store.js';
import type { StartAgyTurnParams } from '../../../vscode-extension/src/chat/chat-runner.js';
import { buildChatWebviewHtml, ChatViewProvider, withDashboardChatTitles } from '../../../vscode-extension/src/chat/chat-view.js';
import { buildExecutionFlowHtml } from '../../../vscode-extension/src/cockpit/execution-flow-html.js';
import { ExecutionFlowPanelController } from '../../../vscode-extension/src/cockpit/execution-flow-panel.js';
import type {
  ExecutableOrchestratorCommand,
  OrchestratorItemView,
  OrchestratorSnapshotView,
  RunOrchestratorCliParams,
} from '../../../vscode-extension/src/orchestration/orchestrator-bridge.js';
import type { CancellationToken, VscodeApi, WebviewPanel, WebviewView } from '../../../vscode-extension/src/shared/vscode-api.js';

const tempDirs: string[] = [];
const activeProviders: ChatViewProvider[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-orch-ui-'));
  tempDirs.push(dir);
  return dir;
}

function extractHtmlParts(html: string, nonce: string): { csp: string; style: string; script: string } {
  return {
    csp: /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html)?.[1] ?? '',
    style: new RegExp(`<style nonce="${nonce}">([\\s\\S]*?)</style>`).exec(html)?.[1] ?? '',
    script: new RegExp(`<script nonce="${nonce}">([\\s\\S]*?)</script>`).exec(html)?.[1] ?? '',
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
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
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 10));
  }
}

interface MockEl {
  id: string;
  onclick?: () => void;
  tagName: string;
  style: Record<string, string>;
  value: string;
  innerHTML: string;
  textContent: string;
  hidden: boolean;
  disabled: boolean;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  className: string;
  children: MockEl[];
  parentNode: MockEl | null;
  lastElementChild: MockEl | null;
  classList: { add: (c: string) => void; remove: (c: string) => void; contains: (c: string) => boolean };
  addEventListener: (ev: string, cb: (e: MockEv) => void) => void;
  dispatch: (ev: string, partial?: Partial<MockEv>) => MockEv;
  appendChild: (c: MockEl) => MockEl;
  insertBefore: (c: MockEl, ref?: MockEl | null) => MockEl;
  removeChild: (c: MockEl) => MockEl;
  setAttribute: (k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  hasAttribute: (k: string) => boolean;
  querySelectorAll: (sel: string) => MockEl[];
  closest: (sel: string) => MockEl | null;
  contains: (other: unknown) => boolean;
  setSelectionRange: () => void;
  focus: () => void;
}

interface MockEv {
  type: string;
  target: MockEl | null;
  defaultPrevented: boolean;
  stopped: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

function parseButtonAttrs(attrStr: string, el: MockEl): void {
  const re = /([a-zA-Z0-9-]+)="([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(attrStr)) !== null) {
    const [, k, v] = m;
    if (k === 'class') el.className = v ?? '';
    else if (k) el.setAttribute(k, v ?? '');
  }
}

function createWebviewDomHarness() {
  const html = buildChatWebviewHtml('nonce-orch-ui');
  const { script } = extractHtmlParts(html, 'nonce-orch-ui');
  const elements = new Map<string, MockEl>();

  const mkEl = (id = '', tagName = 'DIV'): MockEl => {
    const classes = new Set<string>();
    const attrs = new Map<string, string>();
    const listeners = new Map<string, Array<(e: MockEv) => void>>();
    const el: MockEl = {
      id,
      tagName,
      style: {},
      value: '',
      innerHTML: '',
      textContent: '',
      hidden: false,
      disabled: false,
      scrollTop: 0,
      scrollHeight: 0,
      clientHeight: 200,
      className: '',
      children: [],
      parentNode: null,
      lastElementChild: null,
      classList: {
        add: (c) => {
          for (const tok of el.className.split(/\s+/).filter(Boolean)) classes.add(tok);
          classes.add(c);
          el.className = [...classes].join(' ');
        },
        remove: (c) => {
          for (const tok of el.className.split(/\s+/).filter(Boolean)) classes.add(tok);
          classes.delete(c);
          el.className = [...classes].join(' ');
        },
        contains: (c) => el.className.split(/\s+/).includes(c),
      },
      addEventListener: (ev, cb) => {
        const list = listeners.get(ev) ?? [];
        list.push(cb);
        listeners.set(ev, list);
      },
      dispatch: (ev, partial = {}) => {
        const e: MockEv = {
          type: ev,
          target: el,
          defaultPrevented: false,
          stopped: false,
          preventDefault() {
            e.defaultPrevented = true;
          },
          stopPropagation() {
            e.stopped = true;
          },
          ...partial,
        };
        for (const cb of [...(listeners.get(ev) ?? [])]) cb(e);
        return e;
      },
      appendChild: (c) => {
        el.children.push(c);
        c.parentNode = el;
        el.lastElementChild = c;
        return c;
      },
      insertBefore: (c, ref) => {
        const idx = ref ? el.children.indexOf(ref) : -1;
        if (idx >= 0) el.children.splice(idx, 0, c);
        else el.children.push(c);
        c.parentNode = el;
        el.lastElementChild = el.children[el.children.length - 1] ?? null;
        return c;
      },
      removeChild: (c) => {
        const idx = el.children.indexOf(c);
        if (idx >= 0) el.children.splice(idx, 1);
        c.parentNode = null;
        el.lastElementChild = el.children[el.children.length - 1] ?? null;
        return c;
      },
      setAttribute: (k, v) => {
        attrs.set(k, String(v));
      },
      getAttribute: (k) => attrs.get(k) ?? null,
      hasAttribute: (k) => attrs.has(k),
      querySelectorAll: () => [],
      closest: () => null,
      contains: (other) => other === el,
      setSelectionRange: () => {},
      focus: () => {},
    };
    return el;
  };

  const getEl = (id: string): MockEl => {
    let el = elements.get(id);
    if (!el) {
      el = mkEl(id);
      elements.set(id, el);
    }
    return el;
  };

  const swarmFlowBoard = getEl('swarmFlowBoard');
  let queueListHtml = '';
  let parsedQueueButtons: MockEl[] = [];
  Object.defineProperty(swarmFlowBoard, 'innerHTML', {
    get: () => queueListHtml,
    set: (val: string) => {
      queueListHtml = val;
      parsedQueueButtons = [];
      const re = /<button\b([^>]*)>([\s\S]*?)<\/button>/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(val)) !== null) {
        const btn = mkEl('', 'BUTTON');
        parseButtonAttrs(m[1] ?? '', btn);
        btn.textContent = m[2] ?? '';
        btn.closest = (sel) => {
          if (sel === 'button[data-orch-action]' && btn.getAttribute('data-orch-action')) return btn;
          if (sel === 'button[data-orch-chat-id]' && btn.getAttribute('data-orch-chat-id')) return btn;
          return null;
        };
        parsedQueueButtons.push(btn);
      }
    },
    configurable: true,
  });

  // Pre-seed default initial HTML states matching DOM attributes
  getEl('swarmPanel').hidden = true;
  getEl('swarmBody').hidden = false;
  getEl('swarmFlowBoard').hidden = true;
  getEl('swarmLogSection').hidden = true;
  getEl('swarmLogWrap').hidden = false;
  getEl('swarmLogToggleBtn').setAttribute('aria-expanded', 'true');
  getEl('swarmLogToggleIcon').textContent = '▾';
  const logFilterBtns = (['decision', 'log', 'all'] as const).map((mode) => {
    const b = mkEl('', 'BUTTON');
    b.setAttribute('data-swarm-log-filter', mode);
    if (mode === 'decision') b.classList.add('is-active');
    b.setAttribute('aria-selected', mode === 'decision' ? 'true' : 'false');
    return b;
  });
  getEl('swarmLogFilterSeg').querySelectorAll = (sel: string) =>
    sel === 'button[data-swarm-log-filter]' ? logFilterBtns : [];
  getEl('orchQueueBanner').hidden = true;
  getEl('orchTopbarBadge').hidden = true;
  getEl('swarmCollapseBtn').setAttribute('aria-expanded', 'true');
  getEl('swarmCollapseBtn').textContent = '▾';

  const createdTurnPanels: MockEl[] = [];
  const timelineMsgStubs = new Map<string, MockEl>();
  getEl('timeline').querySelectorAll = (sel: string) => {
    if (sel !== '.msg.assistant') return [];
    const htmlStr = getEl('timeline').innerHTML;
    const found: MockEl[] = [];
    const re = /<div class="msg assistant"[^>]*\bdata-msg-id="([^"]+)"/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(htmlStr)) !== null) {
      const id = m[1] ?? '';
      if (!id) continue;
      let stub = timelineMsgStubs.get(id);
      if (!stub) {
        stub = mkEl('', 'DIV');
        stub.className = 'msg assistant';
        stub.setAttribute('data-msg-id', id);
        timelineMsgStubs.set(id, stub);
      }
      found.push(stub);
    }
    return found;
  };

  let viewportWidth = 720;
  let onMessageCb: ((ev: { data: unknown }) => void) | undefined;
  let onResizeCb: (() => void) | undefined;
  const posted: Array<Record<string, unknown>> = [];

  const mockDoc = {
    activeElement: null,
    getElementById: getEl,
    addEventListener: () => {},
    createElement: (tag: string) => {
      const upper = tag.toUpperCase();
      const el = mkEl('', upper);
      if (upper === 'SECTION') createdTurnPanels.push(el);
      return el;
    },
  };
  const mockWin = {
    get innerWidth() {
      return viewportWidth;
    },
    addEventListener: (ev: string, cb: (e: unknown) => void) => {
      if (ev === 'message') onMessageCb = cb as (ev: { data: unknown }) => void;
      if (ev === 'resize') onResizeCb = cb as () => void;
    },
  };

  const runWebview = new Function(
    'acquireVsCodeApi', 'document', 'window', 'getComputedStyle', 'requestAnimationFrame', 'setInterval', 'clearInterval',
    script,
  ) as (...args: unknown[]) => void;

  runWebview(
    () => ({ postMessage: (m: Record<string, unknown>) => { posted.push(m); } }),
    mockDoc,
    mockWin,
    () => ({ lineHeight: '19px', paddingTop: '0', paddingBottom: '0', borderTopWidth: '0', borderBottomWidth: '0' }),
    (cb: () => void) => {
      cb();
      return 1;
    },
    () => 1,
    () => {},
  );

  const sendState = (
    queue: unknown,
    sessions: Array<{ id: string; title: string; unread?: boolean; lastRunStatus?: 'done' | 'error' }> = [],
    messages: Array<Record<string, unknown>> = [],
    runningIds: string[] = [],
  ) => {
    onMessageCb!({
      data: {
        type: 'state',
        sessions: sessions.map((s) => ({
          id: s.id,
          title: s.title,
          displayTitle: s.title,
          preview: '',
          previewKind: 'empty',
          messageCount: messages.length,
          ...(s.unread !== undefined ? { unread: s.unread } : {}),
          ...(s.lastRunStatus !== undefined ? { lastRunStatus: s.lastRunStatus } : {}),
        })),
        activeId: sessions[0]?.id ?? null,
        runningIds,
        messages,
        contextTokens: 0,
        autoRotateTokens: 80000,
        running: runningIds.includes(sessions[0]?.id ?? ''),
        orchestratorQueue: queue,
      },
    });
  };

  return {
    getEl,
    posted,
    sendState,
    sendWorkers(sessionId: string, workers: unknown[]) {
      onMessageCb!({ data: { type: 'projectWorkers', sessionId, workers } });
    },
    setViewportWidth(w: number) {
      viewportWidth = w;
      onResizeCb?.();
    },
    getButtons: () => parsedQueueButtons,
    getTurnPanel(msgId: string): MockEl | undefined {
      return createdTurnPanels.find((el) => el.getAttribute('data-swarm-turn-msg-id') === msgId && el.parentNode !== null);
    },
    clickQueueButton(btn: MockEl) {
      getEl('swarmFlowBoard').dispatch('click', { target: btn });
    },
    get queueListHtml() {
      return queueListHtml;
    },
  };
}

function makeItem(slug: string, stage: string, extra: Partial<OrchestratorItemView> = {}): OrchestratorItemView {
  return {
    id: extra.id ?? `id-${slug}`,
    slug,
    title: extra.title ?? slug,
    stage,
    complexity: extra.complexity ?? 'standard',
    scopeGlobs: extra.scopeGlobs ?? [],
    dependsOn: extra.dependsOn ?? [],
    ...(extra.sourceChatId !== undefined ? { sourceChatId: extra.sourceChatId } : {}),
    ...(extra.blockedReason !== undefined ? { blockedReason: extra.blockedReason } : {}),
  };
}

function makeMockVscode(repoRoot: string | undefined, cliPath = '') {
  const noopDisposable = { dispose() {} };
  const uriFile = (fsPath: string) => ({ fsPath, toString: () => `file://${fsPath.replace(/\\/g, '/')}` });
  const postedMessages: Array<Record<string, unknown>> = [];
  const warningMessages: string[] = [];

  const vscode: VscodeApi = {
    StatusBarAlignment: { Left: 1, Right: 2 },
    Uri: { file: uriFile },
    window: {
      terminals: [],
      state: { focused: true },
      createStatusBarItem: () => ({ text: '', show() {}, dispose() {} }),
      createTerminal: (opts) => ({ name: opts.name, show() {}, sendText() {} }),
      showQuickPick: async () => undefined,
      showInputBox: async () => undefined,
      showInformationMessage: async () => undefined,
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
        get: <T>(key: string, fallback?: T): T | undefined => {
          if (key === 'cliPath') return cliPath as T;
          if (key === 'queueAutoRun') return true as T;
          return fallback;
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

  return {
    vscode,
    postedMessages,
    warningMessages,
    attachWebview(provider: ChatViewProvider) {
      let visible = true, changed!: () => unknown, close!: () => unknown;
      const webviewView: WebviewView = {
        get visible() { return visible; },
        webview: {
          cspSource: 'https://test.csp',
          html: '',
          options: {},
          postMessage: async (m: unknown) => {
            if (m && typeof m === 'object') postedMessages.push(m as Record<string, unknown>);
            return true;
          },
          onDidReceiveMessage: () => noopDisposable,
        },
        onDidChangeVisibility(fn) { changed = fn; return noopDisposable; },
        onDidDispose(fn) { close = fn; return noopDisposable; },
      };
      provider.resolveWebviewView(webviewView, {}, { isCancellationRequested: false } as CancellationToken);
      return { show(value: boolean) { visible = value; changed(); }, close };
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  while (activeProviders.length > 0) activeProviders.pop()!.dispose();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function createFlowPanelDomHarness() {
  const html = buildExecutionFlowHtml('nonce-flow-ui');
  const { script } = extractHtmlParts(html, 'nonce-flow-ui');
  const elements = new Map<string, MockEl>();
  const mkEl = (id: string, tagName = 'DIV'): MockEl => {
    const classes = new Set<string>();
    const attrs = new Map<string, string>();
    const listeners = new Map<string, Array<(e: MockEv) => void>>();
    const el: MockEl = {
      id,
      tagName,
      style: {},
      value: '',
      innerHTML: '',
      textContent: '',
      hidden: false,
      disabled: false,
      scrollTop: 0,
      scrollHeight: 0,
      clientHeight: 200,
      className: '',
      children: [],
      parentNode: null,
      lastElementChild: null,
      classList: {
        add: (c) => { classes.add(c); el.className = [...classes].join(' '); },
        remove: (c) => { classes.delete(c); el.className = [...classes].join(' '); },
        contains: (c) => classes.has(c),
      },
      addEventListener: (ev, cb) => {
        const list = listeners.get(ev) ?? [];
        list.push(cb);
        listeners.set(ev, list);
      },
      dispatch: (ev, partial = {}) => {
        const e: MockEv = {
          type: ev,
          target: el,
          defaultPrevented: false,
          stopped: false,
          preventDefault() { e.defaultPrevented = true; },
          stopPropagation() { e.stopped = true; },
          ...partial,
        };
        for (const cb of [...(listeners.get(ev) ?? [])]) cb(e);
        return e;
      },
      appendChild: (c) => { el.children.push(c); c.parentNode = el; el.lastElementChild = c; return c; },
      insertBefore: (c, ref) => {
        const idx = ref ? el.children.indexOf(ref) : -1;
        if (idx >= 0) el.children.splice(idx, 0, c);
        else el.children.push(c);
        c.parentNode = el;
        el.lastElementChild = el.children[el.children.length - 1] ?? null;
        return c;
      },
      removeChild: (c) => {
        const idx = el.children.indexOf(c);
        if (idx >= 0) el.children.splice(idx, 1);
        c.parentNode = null;
        el.lastElementChild = el.children[el.children.length - 1] ?? null;
        return c;
      },
      setAttribute: (k, v) => { attrs.set(k, String(v)); },
      getAttribute: (k) => attrs.get(k) ?? null,
      hasAttribute: (k) => attrs.has(k),
      querySelectorAll: () => [],
      closest: () => null,
      contains: (other) => other === el,
      setSelectionRange: () => {},
      focus: () => {},
    };
    return el;
  };
  const getEl = (id: string): MockEl => {
    let el = elements.get(id);
    if (!el) { el = mkEl(id); elements.set(id, el); }
    return el;
  };
  let onMessageCb: ((ev: { data: unknown }) => void) | undefined;
  const posted: Array<Record<string, unknown>> = [];
  const mockDoc = {
    activeElement: null,
    getElementById: getEl,
    addEventListener: () => {},
    createElement: (tag: string) => mkEl('', tag.toUpperCase()),
  };
  const mockWin = {
    innerWidth: 1280,
    addEventListener: (ev: string, cb: (e: unknown) => void) => {
      if (ev === 'message') onMessageCb = cb as (ev: { data: unknown }) => void;
    },
  };
  const runWebview = new Function(
    'acquireVsCodeApi', 'document', 'window', 'requestAnimationFrame',
    script,
  ) as (...args: unknown[]) => void;
  runWebview(
    () => ({ postMessage: (m: Record<string, unknown>) => { posted.push(m); } }),
    mockDoc,
    mockWin,
    (cb: () => void) => { cb(); return 1; },
  );
  const sendFlowState = (
    queue: unknown,
    opts: {
      activeId?: string | null;
      worktree?: unknown;
      latestAssistantMsgId?: string;
    } = {},
  ) => {
    onMessageCb!({
      data: {
        type: 'flowState',
        activeId: opts.activeId !== undefined ? opts.activeId : 's1',
        sessionTitle: 'Flow Test',
        running: false,
        worktree: opts.worktree ?? null,
        orchestratorQueue: queue,
        latestAssistantMsgId: opts.latestAssistantMsgId ?? '',
      },
    });
  };
  return { getEl, posted, sendFlowState };
}

describe('orchestrator queue UI (slim chat sidebar + wide Execution Flow panel)', () => {
  function mountDashboard(send?: (msg: unknown) => void) {
    const { script } = extractHtmlParts(buildExecutionFlowHtml('nonce-start'), 'nonce-start');
    const posted: string[] = [];
    const highlighted: string[] = [];
    const listeners: Array<(event: unknown) => void> = [];
    const dom = createFlowPanelDomHarness();
    let visibility!: () => void, unload!: () => void;
    const get = (id: string) => Object.assign(dom.getEl(id), {
      classList: Object.assign(dom.getEl(id).classList, { toggle() {} }),
      querySelector: () => ({ scrollTop: 0, remove() {} }),
      parentElement: { classList: { add: () => highlighted.push(id), remove() {} } },
    });
    const doc = {
      hidden: false, getElementById: get, querySelector: () => null, createElement: get,
      addEventListener(type: string, cb: () => void) { if (type === 'visibilitychange') visibility = cb; },
    };
    const win = {
      matchMedia: () => ({ matches: true }), setInterval: vi.isFakeTimers() ? setInterval : () => 0, clearInterval,
      addEventListener(type: string, cb: (event?: unknown) => void) {
        if (type === 'message') listeners.push(cb);
        if (type === 'pagehide') unload = cb;
      },
    };
    new Function('acquireVsCodeApi', 'document', 'window', 'requestAnimationFrame', script)(
      () => ({ postMessage: (m: { type: string }) => { posted.push(m.type); send?.(m); } }),
      doc, win,
      (cb: () => void) => cb(),
    );
    const receive = (data: unknown) => listeners.forEach(cb => cb({ data }));
    const render = (data: unknown, seq?: number) => {
      receive({ type: 'dashboard', seq, data });
      return get('cpContent').innerHTML;
    };
    const play = () => get('cockpit').dispatch('click', {
      target: Object.assign(get('play'), { dataset: { cp: 'play' }, closest: () => get('play') }),
    });
    return { posted, render, highlighted, get, receive, play, unload, hide(hidden: boolean) { doc.hidden = hidden; visibility(); } };
  }

  function dashboardPanel(read: () => Promise<unknown>, root?: string) {
    const { vscode } = makeMockVscode(root);
    let send!: (message: unknown) => unknown, close!: () => unknown;
    let viewChanged!: (e: { webviewPanel: WebviewPanel }) => unknown;
    let visible = true;
    const disposed = vi.fn();
    const messages: unknown[] = [];
    const panel: WebviewPanel = {
      title: '', reveal() {}, dispose() { close(); }, get visible() { return visible; },
      onDidChangeViewState(fn) { viewChanged = fn; return { dispose: disposed }; },
      onDidDispose(fn) { close = fn; return { dispose: disposed }; },
      webview: {
        html: '', options: {},
        postMessage: async m => { messages.push(m); return true; },
        onDidReceiveMessage(fn) { send = fn; return { dispose: disposed }; },
      },
    };
    vscode.window.createWebviewPanel = () => panel;
    const controller = new ExecutionFlowPanelController(vscode, {
      onReady() {}, onOrchestratorAction() {}, onFlowComment() {}, onFocusChat() {}, readDashboard: read,
    });
    controller.open();
    return {
      controller, messages, disposed, send, close,
      show(value: boolean) { visible = value; viewChanged({ webviewPanel: panel }); },
      burst() { for (let i = 0; i < 20; i++) controller.dashboardChanged(); },
    };
  }

  it('signals inspection boundaries without refreshing for repeated tool updates or every text delta', async () => {
    const root = makeTempDir(), mock = makeMockVscode(root);
    let turn!: StartAgyTurnParams;
    const provider = new ChatViewProvider(mock.vscode, {
      disableAutoDrain: true, initOrchestratorIsolationFn: () => root, readOrchestratorWorldSummaryFn: () => '',
      startAgyTurnFn(params) { turn = params; return { cancel() {} }; },
    });
    const notify = vi.spyOn(ExecutionFlowPanelController.prototype, 'dashboardChanged');
    try {
      mock.attachWebview(provider);
      await provider.handleMessage({ type: 'send', text: 'Inspect the current stage' });
      notify.mockClear();
      const inspect = { kind: 'tool', stepIndex: 1, state: 'running', toolName: 'coord_inspect', output: '' } as const;
      for (const detail of ['one', 'two']) turn.onActivity?.({ ...inspect, detail });
      expect(notify).toHaveBeenCalledTimes(1);
      for (const text of ['a', 'b', 'c']) turn.onDelta?.(text);
      expect(notify).toHaveBeenCalledTimes(2);
    } finally { notify.mockRestore(); provider.dispose(); }
  });

  it('notifies the cockpit when a background chat changes stage, without waking it on identical status polls', async () => {
    vi.useFakeTimers();
    const root = makeTempDir(), mock = makeMockVscode(root);
    const other = createSession(root, 'Other');
    createSession(root, 'Selected');
    let stage = 'IMPLEMENTING';
    const provider = new ChatViewProvider(mock.vscode, {
      autoDrainIdlePollMs: 500,
      orchestratorCliFn: async <T>() => ({
        items: stage === 'MERGED' ? [] : [makeItem('one', stage, { sourceChatId: other.id })],
        plan: { launchable: [], deferred: [], activeCounts: { design: 0, impl: 0, merge: 0 } },
      }) as T,
    });
    const notify = vi.spyOn(ExecutionFlowPanelController.prototype, 'dashboardChanged');
    try {
      mock.attachWebview(provider);
      await vi.advanceTimersByTimeAsync(0);
      for (stage of ['REVIEWING', 'VERIFY_FAILED', 'IMPLEMENTING', 'AWAITING_MERGE_APPROVAL', 'MERGING', 'MERGED']) {
        notify.mockClear();
        await vi.advanceTimersByTimeAsync(500);
        expect(notify).toHaveBeenCalled();
        notify.mockClear();
        await vi.advanceTimersByTimeAsync(500);
        expect(notify).not.toHaveBeenCalled();
      }
    } finally { notify.mockRestore(); provider.dispose(); }
  });

  it('coalesces notifications, serializes in-flight changes and recovers after a failed read', async () => {
    vi.useFakeTimers();
    const slow = deferred<string>();
    const read = vi.fn(async () => 'latest').mockResolvedValueOnce('initial').mockImplementationOnce(() => slow.promise);
    const panel = dashboardPanel(read);
    try {
      panel.send({ type: 'readDashboard', seq: 1 });
      await vi.advanceTimersByTimeAsync(0);
      panel.burst();
      expect(read).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(500);
      expect(read).toHaveBeenCalledTimes(2);
      panel.burst();
      await vi.advanceTimersByTimeAsync(1000);
      panel.burst();
      expect(read).toHaveBeenCalledTimes(2);
      slow.reject(new Error('busy'));
      await vi.advanceTimersByTimeAsync(500);
      expect(read).toHaveBeenCalledTimes(3);
      expect(panel.messages).toEqual(['initial', null, 'latest'].map(data => ({ type: 'dashboard', seq: 1, data })));
      panel.burst();
      panel.close();
      await vi.advanceTimersByTimeAsync(1000);
      expect(panel.disposed).toHaveBeenCalledTimes(3);
      expect(read).toHaveBeenCalledTimes(3);
      expect(vi.getTimerCount()).toBe(0);
    } finally { panel.controller.dispose(); }
  });

  it('drops late results across a hidden panel and multiple refreshes, and cancels work on disposal', async () => {
    vi.useFakeTimers();
    const first = deferred<string>(), last = deferred<string>();
    const read = vi.fn(async () => 'fresh').mockImplementationOnce(() => first.promise);
    const panel = dashboardPanel(read);
    panel.send({ type: 'readDashboard', seq: 1 });
    panel.show(false);
    panel.burst();
    await vi.advanceTimersByTimeAsync(2000);
    panel.show(true);
    for (const seq of [2, 3]) panel.send({ type: 'readDashboard', seq });
    expect(read).toHaveBeenCalledTimes(1);
    first.resolve('stale');
    await vi.advanceTimersByTimeAsync(500);
    expect(panel.messages).toEqual([{ type: 'dashboard', seq: 3, data: 'fresh' }]);
    panel.show(false);
    panel.burst();
    await vi.advanceTimersByTimeAsync(1000);
    expect(read).toHaveBeenCalledTimes(2);
    read.mockImplementationOnce(() => last.promise);
    panel.show(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(read).toHaveBeenCalledTimes(3);
    panel.burst();
    panel.controller.dispose();
    last.resolve('closed');
    await vi.advanceTimersByTimeAsync(500);
    expect(panel.messages).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('suspends live reads for playback and hidden documents, resumes and polls after missed notifications', async () => {
    vi.useFakeTimers();
    const read = vi.fn(async () => null);
    const panel = dashboardPanel(read);
    const dom = mountDashboard(panel.send);
    const snapshot = (untilMs: number, stage: 'IMPLEMENTING' | 'REVIEWING') => aggregateDashboard({
      items: [{ slug: 'one', stage, createdAt: new Date(0).toISOString() }],
      orders: [], batches: [], spans: [], messages: [], events: [],
      dispatches: [{ id: 'd', slug: 'one', startedAt: new Date(500).toISOString() }],
    }, { fromMs: 0, untilMs });
    const first = snapshot(1000, 'IMPLEMENTING'), next = snapshot(2000, 'REVIEWING');
    try {
      await vi.advanceTimersByTimeAsync(0);
      const original = dom.render(first, 1);
      dom.play();
      expect(dom.get('cpMode').textContent).toContain('Replaying history');
      panel.burst();
      await vi.advanceTimersByTimeAsync(500);
      expect(read).toHaveBeenCalledTimes(1);
      expect(dom.render(next, 1)).toBe(original);
      dom.play();
      await vi.advanceTimersByTimeAsync(0);
      expect(read).toHaveBeenCalledTimes(2);
      expect(dom.render(next, 1)).toBe(original);
      const reviewed = dom.render(next, 2);
      expect(reviewed).toMatch(/data-live="true"[^>]*data-cp="node:Q"/);
      expect(dom.render(first, 2)).toBe(reviewed);
      dom.hide(true);
      panel.burst();
      await vi.advanceTimersByTimeAsync(15000);
      expect(read).toHaveBeenCalledTimes(2);
      dom.hide(false);
      await vi.advanceTimersByTimeAsync(14000);
      expect(read).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1000);
      expect(read).toHaveBeenCalledTimes(4);
      dom.play();
      dom.unload();
      expect(vi.getTimerCount()).toBe(0);
      panel.burst();
      await vi.advanceTimersByTimeAsync(30000);
      expect(read).toHaveBeenCalledTimes(4);
      expect(vi.getTimerCount()).toBe(0);
    } finally { panel.controller.dispose(); }
  });

  it.each(['cpMonitor', 'cpReport', 'cpHealth', 'cpLegacy'])('pauses dashboard events away from home on %s', async id => {
    vi.useFakeTimers();
    const dom = mountDashboard();
    const click = (name: string) => dom.get(name).onclick!();
    click(id);
    expect(dom.posted).toContain('pauseDashboard');
    await vi.advanceTimersByTimeAsync(15000);
    expect(dom.posted.filter(m => m === 'readDashboard')).toHaveLength(1);
    click(id === 'cpLegacy' ? 'showCockpit' : 'cpHome');
    expect(dom.posted.at(-1)).toBe('readDashboard');
    dom.unload();
  });

  it('refreshes visible chat on WAL bursts, serializes follow-ups and leaves dispatch to scheduled polls', async () => {
    const root = makeTempDir(), mock = makeMockVscode(root);
    const session = createSession(root, 'Work');
    const wal = path.join(root, '.crucible-runtime', 'crucible.db-wal');
    fs.mkdirSync(path.dirname(wal), { recursive: true });
    const burst = () => { for (let i = 0; i < 10; ++i) fs.appendFileSync(wal, 'commit'); };
    const wait = () => new Promise(resolve => setTimeout(resolve, 300));
    const calls: string[] = [];
    const slow = deferred<void>(), stale = deferred<void>();
    const provider = new ChatViewProvider(mock.vscode, {
      autoDrainIdlePollMs: 60_000,
      orchestratorCliFn: async <T>({ command }: RunOrchestratorCliParams) => {
        const n = calls.push(command.kind);
        if (n === 2) await slow.promise;
        if (n === 4) await stale.promise;
        const item = makeItem('one', ['','IMPLEMENTING','IMPL_QUEUED','REVIEWING','VERIFY_FAILED','MERGING'][n]!, { sourceChatId: session.id });
        const launchable = n === 2 ? [{ itemId: item.id, slug: item.slug, lane: 'impl' }] : [];
        return { items: [item], plan: { launchable, deferred: [], activeCounts: {} } } as T;
      },
    });
    activeProviders.push(provider);
    const view = mock.attachWebview(provider);
    const stages = () => mock.postedMessages.map(m => (m['orchestratorQueue'] as OrchestratorSnapshotView)?.items[0]?.stage);
    await waitUntil(() => stages().includes('IMPLEMENTING'));
    burst();
    await waitUntil(() => calls.length === 2);
    burst();
    await wait();
    expect(calls).toEqual(['status', 'status']);
    slow.resolve();
    await waitUntil(() => stages().includes('REVIEWING'));
    burst();
    await waitUntil(() => calls.length === 4);
    view.show(false);
    stale.resolve();
    burst();
    await wait();
    expect(stages()).not.toContain('VERIFY_FAILED');
    expect(calls).toHaveLength(4);
    view.show(true);
    await waitUntil(() => stages().includes('MERGING'));
    burst();
    view.close();
    burst();
    await wait();
    expect(calls).toEqual(Array(5).fill('status'));
  });

  it('keeps the scheduled queue poll after a failed visibility refresh', async () => {
    vi.useFakeTimers();
    const root = makeTempDir(), mock = makeMockVscode(root);
    const session = createSession(root, 'Work');
    let reads = 0;
    const provider = new ChatViewProvider(mock.vscode, {
      autoDrainIdlePollMs: 1000,
      orchestratorCliFn: async <T>() => {
        if (++reads === 2) throw new Error('transient status failure');
        const item = makeItem('one', reads === 1 ? 'IMPLEMENTING' : 'REVIEWING', { sourceChatId: session.id });
        return { items: [item], plan: { launchable: [], deferred: [], activeCounts: {} } } as T;
      },
    });
    activeProviders.push(provider);
    const view = mock.attachWebview(provider);
    await vi.advanceTimersByTimeAsync(0);
    view.show(false);
    view.show(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(reads).toBe(2);
    const queue = () => mock.postedMessages.filter(m => m['type'] === 'state').at(-1)?.['orchestratorQueue'];
    expect(queue()).toMatchObject({ items: [{ stage: 'IMPLEMENTING' }] });
    expect(queue()).not.toHaveProperty('lastError');
    await vi.advanceTimersByTimeAsync(500);
    expect(queue()).toMatchObject({ items: [{ stage: 'REVIEWING' }] });
  });

  it('detects commits while a SQLite WAL writer stays open, even after a second view unsubscribes', async () => {
    const root = makeTempDir(), db = openStateDb(root);
    const read = vi.fn(async () => db.listTaskEvents({ slug: 'one' }).length);
    const panel = dashboardPanel(read, root), other = dashboardPanel(read, root);
    try {
      panel.send({ type: 'readDashboard' });
      other.send({ type: 'readDashboard' });
      await waitUntil(() => panel.messages.length > 0 && other.messages.length > 0);
      const seen = (view: typeof panel, count: number) => view.messages.some(m => (m as { data: number }).data === count);
      const write = () => db.appendTaskEvent({ slug: 'one', eventType: 'forge_verify_requested' });
      write();
      await waitUntil(() => seen(panel, 1) && seen(other, 1));
      other.close();
      write();
      await waitUntil(() => seen(panel, 2));
      expect(seen(other, 2)).toBe(false);
      const calls = read.mock.calls.length;
      await new Promise(resolve => setTimeout(resolve, 500));
      expect(read).toHaveBeenCalledTimes(calls);
    } finally { other.controller.dispose(); panel.controller.dispose(); db.close(); }
  });

  it('wakes on worker writes across WAL replacement and stops watching when the panel closes', async () => {
    const root = makeTempDir(), dir = path.join(root, '.crucible-runtime');
    fs.mkdirSync(dir);
    const wal = path.join(dir, 'crucible.db-wal');
    const read = vi.fn(async () => 'current');
    const panel = dashboardPanel(read, root);
    try {
      panel.send({ type: 'readDashboard' });
      fs.writeFileSync(path.join(dir, 'crucible.db-shm'), 'reader');
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(read).toHaveBeenCalledTimes(1);
      for (const count of [2, 3]) {
        if (fs.existsSync(wal)) fs.unlinkSync(wal);
        fs.writeFileSync(wal, 'commit');
        await waitUntil(() => read.mock.calls.length === count);
      }
      panel.close();
      fs.appendFileSync(wal, 'closed');
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(read).toHaveBeenCalledTimes(3);
    } finally { panel.controller.dispose(); }
  });

  it('isolates worker review actions by chat and escapes project content in both views', () => {
    const worker = { sessionId: 's1', id: 'demo', description: '<probe>', status: 'PENDING', detail: 'ok',
      inputs: ['<input>'], output: 'model.glb', cost: 20, unit: 'credits' };
    const dom = createWebviewDomHarness();
    const first = { id: 's1', title: 'First' }, second = { id: 's2', title: 'Second' };
    dom.sendWorkers('s1', [worker]);
    dom.sendState(null, [first, second]);
    const box = dom.getEl('projectWorkers');
    expect(box.innerHTML).toContain('&lt;input&gt;');
    expect(box.innerHTML).toContain('Review job');
    const target = dom.getEl('worker-button');
    target.setAttribute('data-worker-id', 'demo');
    box.dispatch('click', { target });
    expect(dom.posted.at(-1)).toEqual({ type: 'reviewProjectWorker', sessionId: 's1', id: 'demo' });
    dom.sendState(null, [second, first]);
    dom.sendWorkers('s2', [worker]);
    expect(box.hidden).toBe(true);
    dom.sendWorkers('s1', [{ ...worker, status: 'RESUMABLE' }]);
    dom.sendState(null, [first, second]);
    expect(box.innerHTML).toContain('Resume retrieval');
    dom.sendWorkers('s1', [{ ...worker, status: 'UNKNOWN' }]);
    const before = dom.posted.length;
    box.dispatch('click', { target });
    expect(dom.posted).toHaveLength(before);
    const data = aggregateDashboard({ items: [], orders: [], batches: [], spans: [], messages: [], events: [] },
      { fromMs: 0, untilMs: 1000 });
    const html = mountDashboard().render({ ...data, projectWorkers: [worker] });
    expect(html).toContain('&lt;probe&gt;');
    expect(html).toContain('20 credits');
    expect(html).toContain('Awaiting approval');
  });

  it('requests dashboard data before rendering and recomputes environment visibility on refresh', () => {
    const { posted, render } = mountDashboard();
    expect(posted).toContain('readDashboard');
    for (const active of [false, true, false]) {
      const records = active ? [{ node: 'E', taskId: 'test', start: 500, end: null, outcome: 'RUNNING' }] : [];
      const data = { ...aggregateDashboard({ items: [], orders: [], batches: [], spans: [], messages: [], events: [] },
        { fromMs: 0, untilMs: 1000 }), records };
      const html = render(data);
      expect(html).toContain('data-cp="node:H"');
      expect(html.includes('data-cp="node:E"')).toBe(active);
      const chat = { taskId: 'chat-s-demo', title: '3D model', start: 200, status: 'Awaiting response' };
      const chatTimeline = active ? [{ ...chat, node: 'R', end: null }] : [];
      const updated = render({ ...data, chatRuns: [chat], chatTimeline });
      expect(updated).not.toContain('Chat request');
      expect(updated).toContain('3D model · Response');
      expect(updated.includes('3D model · Research')).toBe(active);
      expect(updated.split('data-cp="node:' + (active ? 'R' : 'PdM') + '"')[1]?.split('data-cp="node:')[0]).toContain('task:chat-s-demo');
    }
  });

  it('groups decisions by chat identity, keeps unknown owners and resolves titles without an active reply', () => {
    const root = makeTempDir();
    const map = createSession(root, 'マップ');
    const other = createSession(root, 'マップ');
    const fish = createSession(root, 'Sample<3D>');
    patchSessionWorktreeMeta(root, fish.id, { worktreeSlug: 'chat-' + fish.id });
    const input = [
      ['waterfall', map.id], ['separate', other.id], ['dry', map.id], ['orphan', null], ['old', 's-deleted'],
      ['standalone', 'orchestrator-main'], ['pending', 'orchestrator-main'],
    ] as const;
    const data = aggregateDashboard({
      items: input.map(([slug, sourceChatId]) => ({ slug, sourceChatId, stage: 'BLOCKED', createdAt: new Date(0).toISOString() })),
      orders: [], batches: [], spans: [], events: [], messages: [
        { id: 'main-ask', workOrderId: 'pending', kind: 'human_decision_request', status: 'OPEN', createdAt: new Date(0).toISOString() },
        { id: 'ask', workOrderId: 'chat-' + fish.id, kind: 'human_decision_request', status: 'OPEN', createdAt: new Date(0).toISOString() },
      ],
    }, { fromMs: 0, untilMs: 1000 });
    const { render } = mountDashboard();
    const show = () => render({ ...data, tasks: withDashboardChatTitles(root, data.tasks) }).split('Decisions and reviews</header>')[1]!.split('</section>')[0]!;
    const html = show();
    const group = (id: string) => html.split('data-cp="parent:' + id + '"')[1]!.split('</details>')[0]!;
    expect(group(map.id)).toContain('マップ');
    expect(group(map.id)).toContain('>2</small>');
    expect(group(map.id)).toContain('history:waterfall');
    expect(group(map.id)).toContain('history:dry');
    expect(group(map.id)).not.toContain('history:separate');
    expect(group(other.id)).toContain('history:separate');
    expect(group('')).toContain('Unknown parent chat');
    expect(group('')).toContain('history:orphan');
    expect(group('')).not.toContain('history:standalone');
    const external = group('orchestrator-main');
    expect(external).toContain('CLI and external tools (main)');
    expect(external).toContain('history:standalone');
    expect(external).toContain('queue status --all');
    expect(external).toContain('history:pending');
    expect(external).toContain('Respond to PdM Decision Request');
    expect(external).not.toContain('top of the original chat');
    expect(group('s-deleted')).toContain('history:old');
    expect(group(fish.id)).toContain('Sample&lt;3D&gt;');
    expect(group(fish.id)).toContain('Awaiting decision');
    renameSession(root, map.id, '地形');
    expect(show()).toContain('地形');
  });

  it('shares A and Q between orchestration and verification loops and keeps each attributable route selectable', () => {
    const data = aggregateDashboard({ items: [], orders: [], batches: [], spans: [], messages: [], events: [] },
      { fromMs: 0, untilMs: 1000 });
    const html = mountDashboard().render(data);
    const points = new Map<string, [number, number]>();
    for (const [tag, id] of html.matchAll(/<g\b[^>]*data-cp="node:(\w+)"[^>]*>/g)) {
      const coords = /translate\(([\d.-]+)[, ]+([\d.-]+)\)/.exec(tag)!;
      points.set(id!, [Number(coords[1]), Number(coords[2])]);
    }
    const [cx, cy] = points.get('O')!;
    points.delete('O');
    const [px, py] = points.get('PdM')!;
    const [hx, hy] = points.get('H')!;
    expect([hx, px]).toEqual([cx, cx]);
    expect(hy).toBeLessThan(py);
    expect(py).toBeLessThan(cy);
    expect(html).toContain('Control → PdM → Human');
    expect(html).toContain('Human → PdM → Control');
    expect(html).not.toContain('Control → Human');
    points.delete('H');
    const [mx, my] = points.get('M')!;
    points.delete('M');
    const ring = Array.from(points.values(), ([x, y]) => [x - cx, y - cy] as const);
    expect(ring).toHaveLength(7);
    const radii = ring.map(([x, y]) => Math.hypot(x, y));
    expect(Math.max(...radii) - Math.min(...radii)).toBeLessThan(1.5);
    expect(Math.hypot(mx - cx, my - cy)).toBeGreaterThan(Math.max(...radii));
    const local = /translate\((\d+),(\d+)\)"[^>]*><circle r="(\d+)" fill="var\(--g\)"/.exec(html)!;
    for (const [x, y] of [points.get('A')!, points.get('Q')!, [mx, my] as const]) {
      expect(Math.abs(Math.hypot(x - Number(local[1]), y - Number(local[2])) - Number(local[3]))).toBeLessThan(1);
    }
    expect(html).toContain('Merge → Control · Merge report');
    const routes = Array.from(html.matchAll(/data-cp="edge:(\w+)"/g), m => m[1]);
    expect(routes.sort()).toEqual(data.edges.filter(e => e.key !== 'quality').map(e => e.key).sort());
  });

  it('counts parallel work once within the visible window and distinguishes missing measurements from zero', () => {
    const iso = (t: number) => new Date(t).toISOString();
    const span = { stage: 'run', status: 'PASSED', parentSpanId: null, workOrderId: 'a' } as const;
    const data = aggregateDashboard({
      items: [], orders: [{ id: 'a', status: 'ACTIVE' }, { id: 'b', status: 'ACTIVE' }],
      batches: [], messages: [], events: [], spans: [
        { ...span, spanId: 'early', startedAt: iso(500), endedAt: iso(1300) },
        { ...span, workOrderId: 'b', spanId: 'overlap', startedAt: iso(1200), endedAt: iso(1500) },
        { ...span, spanId: 'live', startedAt: iso(1750), endedAt: null, status: 'RUNNING' },
      ],
    }, { fromMs: 1000, untilMs: 2000 });
    const html = mountDashboard().render(data);
    const title = (id: string) => html.split('data-cp="' + id + '"')[1]?.match(/<title>([^<]*)<\/title>/)?.[1];
    expect(title('node:A')).toContain('Utilization 75%');
    expect(title('node:Q')).toContain('Utilization —');
    expect(title('node:H')).not.toContain('Utilization');
    expect(title('edge:request')).toContain('×0');
    expect(title('edge:audit')).toContain('—');
  });

  function roleFace(html: string, id: string) {
    return html.split('data-cp="node:' + id + '"')[1]?.split('class="cp-wide">')[1]?.split('</g>')[0]?.replace(/<[^>]+>/g, ' ');
  }

  it('shows outcome arrows and the full time of current tasks, independent of stage counts', () => {
    const iso = (sec: number) => new Date(sec * 1000).toISOString();
    const untilMs = 100_000_000;
    const span = { stage: 'run', status: 'PASSED', parentSpanId: null, workOrderId: 'one' } as const;
    const data = aggregateDashboard({
      items: [], orders: ['one', 'two', 'moved'].map(id => ({ id, status: 'ACTIVE' })),
      batches: [], messages: [], events: [], spans: [
        { ...span, spanId: 'prior', stage: 'scout', startedAt: iso(0), endedAt: iso(90_000) },
        { ...span, spanId: 'fail', status: 'FAILED', startedAt: iso(91_000), endedAt: iso(91_060) },
        { ...span, spanId: 'fix', stage: 'run_fix', status: 'RUNNING', startedAt: iso(99_999), endedAt: null },
        { ...span, spanId: 'other', workOrderId: 'two', status: 'RUNNING', startedAt: iso(99_998), endedAt: null },
        { ...span, spanId: 'done', workOrderId: 'moved', startedAt: iso(97_000), endedAt: iso(98_000) },
        { ...span, spanId: 'review', workOrderId: 'moved', stage: 'review_diff', status: 'RUNNING', startedAt: iso(99_000), endedAt: null },
      ],
    }, { fromMs: untilMs - 86_400_000, untilMs });
    const html = mountDashboard().render(data);
    const resumed = mountDashboard().render({ ...data, tasks: data.tasks.map(t => t.id === 'moved'
      ? { ...t, state: 'IMPLEMENTING', awaitingHuman: true } : t) });
    expect(resumed).toContain('Diff audit in progress · Decision pending');
    const face = roleFace(html, 'A');
    expect(face).toMatch(/↑ 1\s+↓ 1/);
    expect(face).toContain('Total 25:01:03');
    const history = mountDashboard().render({ ...data, inspectionPolls: 4, roleTotalsMs: { A: 65000, R: 90000000, O: 3600000 } });
    expect(history).toContain('Polls 4');
    expect(roleFace(history, 'A')).toContain('Total 00:01:05');
    expect(roleFace(history, 'R')).toContain('Total 25:00:00');
    expect(face).toMatch(/A\s+Implement\s+↑ 1\s+↓ 1\s+Total 25:01:03\s+Failures 50%/);
    expect(roleFace(history, 'O')).toMatch(/Orchestrator\s+↑ 0\s+↓ 0\s+Total 01:00:00\s+Failures -/);
    expect(roleFace(history, 'H')).not.toContain('Failures');
    expect(roleFace(html, 'Q')).toContain('Total 00:33:20');
  });

  it('highlights only newly observed directions once per update, even with reduced motion', () => {
    const { render, highlighted } = mountDashboard();
    const snapshot = (untilMs: number) => aggregateDashboard({
      items: [], orders: [{ id: 'a', status: 'ACTIVE' }], batches: [], spans: [], events: [],
      dispatches: [5000, 12000, 30000, 32000].map(at => ({ id: String(at), slug: 'a', startedAt: new Date(at).toISOString() })),
      messages: [{ id: 'unknown', kind: 'product_quality_alert', status: 'OPEN', workOrderId: 'a', createdAt: new Date(31000).toISOString() }],
    }, { fromMs: 0, untilMs });
    for (const end of [10000, 30000]) render(snapshot(end));
    expect(highlighted).toEqual([]);
    for (const end of [45000, 45000, 30000, 45000]) render(snapshot(end));
    expect(highlighted).toEqual(['route-dispatch']);
  });

  it('suppresses an implementation arrow when the worker has already reached review', () => {
    const { render, highlighted } = mountDashboard();
    for (const untilMs of [1000, 16000]) render(aggregateDashboard({
      items: [{ slug: 'one', stage: 'REVIEWING', createdAt: new Date(0).toISOString() }],
      orders: [], batches: [], spans: [], messages: [], events: [],
      dispatches: [{ id: 'd', slug: 'one', startedAt: new Date(8000).toISOString() }],
    }, { fromMs: 0, untilMs }));
    expect(highlighted).toEqual([]);
  });

  it('keeps a passed verification off the implementation node until a new claim or real fix', () => {
    const { render } = mountDashboard();
    const iso = (ms: number) => new Date(ms).toISOString();
    const pass = { spanId: 'm', workOrderId: 'one', parentSpanId: null, stage: 'verify_unit',
      status: 'PASSED', startedAt: iso(100), endedAt: iso(200) } as const;
    const fix = { ...pass, spanId: 'f', stage: 'run_fix', status: 'RUNNING', startedAt: iso(350), endedAt: null } as const;
    const update = (untilMs: number, claim: number, retry = false) => render(aggregateDashboard({
      items: [{ slug: 'one', stage: 'IMPLEMENTING', createdAt: iso(0) }],
      dispatches: [{ id: 'd', slug: 'one', startedAt: iso(claim) }],
      orders: [], batches: [], spans: retry ? [fix, pass] : [pass], messages: [], events: [],
    }, { fromMs: 0, untilMs }));
    expect(update(150, 50)).toMatch(/data-live="true"[^>]*data-cp="node:M"/);
    const gap = update(300, 50);
    expect(gap).toContain('Finishing verification');
    expect(gap).not.toMatch(/data-live="true"[^>]*data-cp="node:[AM]"|cp-arrival/);
    expect(roleFace(gap, 'M')).toMatch(/↑ 1\s+↓ 0/);
    for (const html of [update(400, 50, true), update(500, 450)]) {
      expect(html).toMatch(/data-live="true"[^>]*data-cp="node:A"/);
      expect(html).not.toContain('Finishing verification');
    }
  });

  it('announces a new task location automatically without inventing an unmeasured transition', () => {
    const { render, highlighted } = mountDashboard();
    const update = (untilMs: number, stage: 'IMPLEMENTING' | 'REVIEWING') => render(aggregateDashboard({
      items: [{ slug: 'one', stage, createdAt: new Date(0).toISOString() }],
      orders: [], batches: [], spans: [], messages: [], events: [],
    }, { fromMs: 0, untilMs }));
    const first = update(1000, 'IMPLEMENTING');
    expect(first).toContain('Live');
    expect(first).toContain('Replay history');
    expect(first).not.toContain('cp-arrival');
    const moved = update(16000, 'REVIEWING');
    const review = moved.split('data-cp="node:Q"')[1]?.split('data-cp="node:')[0];
    expect(moved).toMatch(/data-live="true"[^>]*data-cp="node:Q"/);
    expect(moved).toMatch(/data-live="false"[^>]*data-cp="node:A"/);
    expect(review).toContain('cp-arrival');
    expect(review).toContain('task:one');
    expect(update(16000, 'REVIEWING')).not.toContain('cp-arrival');
    expect(update(31000, 'REVIEWING')).not.toContain('cp-arrival');
    expect(update(95000, 'IMPLEMENTING')).not.toContain('cp-arrival');
    expect(highlighted).toEqual([]);
  });

  it('shows individual current attempts on concentric rings, caps overruns and resets on retry', () => {
    const { render } = mountDashboard();
    const ids = ['one', 'two', 'three', 'four', 'five'];
    const snapshot = (at: number, retry = false) => {
      const running = ids.map((id, i) => ({
        spanId: id, workOrderId: id, stage: 'run' as const, status: 'RUNNING' as const, parentSpanId: null,
        startedAt: new Date(1000 * i).toISOString(), endedAt: null,
      }));
      const attempt = { ...running[0]!, spanId: 'retry', stage: 'run_fix' as const, startedAt: new Date(at - 50).toISOString() };
      const data = aggregateDashboard({
        items: [], orders: ids.map(id => ({ id, status: 'ACTIVE' })), batches: [], messages: [], events: [],
        spans: retry ? [...running, attempt] : running,
      }, { fromMs: 3000, untilMs: at });
      return render({ ...data, stageTimings: {
        run: { medianMs: 5000, samples: 9 }, run_fix: { medianMs: 1000, samples: 3 },
      } });
    };
    const html = snapshot(5000);
    const rings = [...html.matchAll(/data-cp="ring:(\w+)"[^>]*>[\s\S]*?<circle r="([\d.]+)"/g)];
    expect(rings.map(m => m[1])).toEqual(ids.slice(0, 4));
    expect(new Set(rings.map(m => m[2])).size).toBe(4);
    const title = (s: string, id: string) => s.split('data-cp="ring:' + id + '"')[1]?.match(/<title>([^<]*)<\/title>/)?.[1];
    expect(title(html, 'one')).toContain('Estimate 95%');
    expect(title(html, 'two')).toContain('Estimate 80%');
    expect(roleFace(html, 'A')).toContain('Total 00:00:15');
    expect(html).toContain('five · Implement · Estimate 20%');
    expect(title(snapshot(6000), 'one')).toContain('above median');
    expect(title(snapshot(7000, true), 'one')).toContain('Estimate 5%');
  });

  it('separates shared work, human decisions and insufficient timing samples', () => {
    const { render } = mountDashboard();
    const data = aggregateDashboard({
      items: [{ slug: 'ask', stage: 'AWAITING_MERGE_APPROVAL', createdAt: new Date(0).toISOString() }],
      batches: [{ chatWorktreeSlug: 'shared', stagedSlugs: ['left', 'right'], status: 'INTEGRATION_VERIFYING' }],
      orders: [], messages: [], events: [], spans: [{ spanId: 'v', workOrderId: 'shared', stage: 'verify_integration',
        status: 'RUNNING', parentSpanId: null, startedAt: new Date(500).toISOString(), endedAt: null }],
    }, { fromMs: 0, untilMs: 1000 });
    const show = (samples: number) => render({ ...data, stageTimings: { verify_integration: { medianMs: 1000, samples } } });
    expect(show(2)).toContain('left · Integration · No estimate');
    const html = show(3);
    for (const id of ['left', 'right']) expect(html).toContain(id + ' · Integration · Estimate 50% · Shared');
    expect(roleFace(html, 'T')).toContain('Total 00:00:00');
    expect(roleFace(html, 'H')).toContain('Total —');
    expect(html).toContain('ask · Human · No estimate');
    expect(html).not.toContain('NaN');
  });

  it('estimates ordinary replies only from recent successful replies, separately from coordinator work', () => {
    const { render } = mountDashboard();
    const data = aggregateDashboard({ items: [], orders: [], batches: [], spans: [], messages: [], events: [] },
      { fromMs: 0, untilMs: 10000 });
    const chat = { taskId: 'chat-s-new', start: 9000, status: 'Awaiting response', title: '作業相談' };
    const show = (status: string) => render({ ...data, stageTimings: { coord_turn: { medianMs: 500, samples: 10 } },
      chatRuns: [chat], recentRequests: [1000, 2000, 3000].map((length, i) => ({
        taskId: 'chat-s-' + i, start: 1000, end: 1000 + length, status: i === 1 ? status : 'Responded',
      })) });
    expect(show('Interrupted')).toContain('chat-s-new · PdM · No estimate');
    expect(show('Responded')).toContain('chat-s-new · PdM · Estimate 50%');
    expect(roleFace(show('Responded'), 'PdM')).toContain('Total 00:00:01');
    const totals = render({ ...data, roleTotalsMs: { PdM: 7000, O: 12000 }, chatReplies: 3 });
    expect(roleFace(totals, 'PdM')).toMatch(/Replies 3\s+Total 00:00:07/);
    expect(roleFace(totals, 'O')).toContain('Total 00:00:12');
    expect(roleFace(totals, 'O')).not.toContain('Replies');
    const inspected = render({ ...data, chatRuns: [chat], chatTimeline: [{ taskId: chat.taskId, node: 'R', start: 9400, end: null }],
      tasks: [{ id: chat.taskId, state: 'RUNNING', cumulativeMs: 6000 }] });
    expect(roleFace(inspected, 'R')).toContain('Total 00:00:01');
  });

  it('sends health assessments as a single argument and rejects invalid windows and oversized payloads', async () => {
    const { vscode } = makeMockVscode(undefined);
    const calls: unknown[] = [], replies: unknown[] = [];
    let receive!: (msg: unknown) => unknown;
    const disposable = { dispose() {} };
    vscode.window.createWebviewPanel = () => ({
      title: '', reveal() {}, dispose() {}, onDidDispose() { return disposable; },
      webview: { html: '', options: {}, cspSource: 'https://test.csp',
        postMessage: async msg => { replies.push(msg); return true; },
        onDidReceiveMessage(fn) { receive = fn; return disposable; },
      },
    });
    const panel = new ExecutionFlowPanelController(vscode, {
      onReady() {}, onOrchestratorAction() {}, onFlowComment() {}, onFocusChat() {},
      async readDashboard(mode, args) { calls.push([mode, args]); return 'result'; },
    });
    panel.open();
    receive({ type:'readHealth', seq:1, days:7 });
    receive({ type:'readHealth', seq:2, days:'--repo' });
    receive({ type:'saveHealth', seq:3, days:30, assessment:{ task:'a'.repeat(5000) } });
    const assessment = { workOrderId:'sample', revision:0 };
    receive({ type:'saveHealth', seq:4, days:30, assessment });
    await new Promise(resolve => setImmediate(resolve));
    expect(calls).toEqual([
      ['health', ['--days', '7']],
      ['health-record', ['--days', '30', '--assessment', Buffer.from(JSON.stringify(assessment)).toString('base64url')]],
    ]);
    expect(replies).toContainEqual({ type:'healthSaved', seq:4, data:'result' });
    panel.dispose();
  });

  it('passes report boundaries to the CLI and exports escaped CSV to a user-selected new file', async () => {
    const dir = makeTempDir();
    const { vscode } = makeMockVscode(dir);
    const file = path.join(dir, 'report.csv');
    vscode.window.showSaveDialog = async () => ({ fsPath: file });
    let receive!: (msg: unknown) => unknown;
    const calls: unknown[] = [];
    const disposable = { dispose() {} };
    vscode.window.createWebviewPanel = () => ({
      title: '', reveal() {}, dispose() {}, onDidDispose() { return disposable; },
      webview: { html: '', options: {}, cspSource: 'https://test.csp',
        postMessage: async msg => { calls.push(msg); return true; },
        onDidReceiveMessage(fn) { receive = fn; return disposable; },
      },
    });
    const panel = new ExecutionFlowPanelController(vscode, {
      onReady() {}, onOrchestratorAction() {}, onFlowComment() {}, onFocusChat() {},
      async readDashboard(mode, args) { return { mode, args }; },
    });
    panel.open();
    receive({ type:'readReport', seq:1, 'from-ms':100, 'until-ms':200, task:'my-task' });
    await new Promise(resolve => setImmediate(resolve));
    expect(calls).toEqual([{ type:'report', seq:1, data:{ mode:'report', args:['--from-ms','100','--until-ms','200','--slug','my-task'] } }]);
    receive({ type:'saveReport', rows:[['=example', 'a,"b"', 42]] });
    await expect.poll(() => fs.existsSync(file) && fs.readFileSync(file,'utf8')).toBe('\uFEFF"\'=example","a,""b""","42"\r\n');
    panel.dispose();
  });

  it.each([['readDashboard', 'dashboard'], ['readMonitor', 'monitor']])('coalesces %s requests and ignores replies after the panel closes', async (message, mode) => {
    const { vscode } = makeMockVscode(undefined);
    const posted: unknown[] = [];
    const disposable = { dispose() {} };
    let receive!: (msg: unknown) => unknown;
    let close!: () => unknown;
    vscode.window.createWebviewPanel = () => ({
      title: '', reveal() {}, dispose() {}, onDidDispose(fn) { close = fn; return disposable; },
      webview: {
        html: '', options: {}, cspSource: 'https://test.csp',
        postMessage: async msg => { posted.push(msg); return true; },
        onDidReceiveMessage(fn) { receive = fn; return disposable; },
      },
    });
    let reads = 0;
    const controller = new ExecutionFlowPanelController(vscode, {
      onReady() {}, onOrchestratorAction() {}, onFlowComment() {}, onFocusChat() {},
      async readDashboard(requestedMode) { return { seq: ++reads, requestedMode }; },
    });
    controller.open();
    const request = () => receive({ type: message });
    request(); request();
    await new Promise(resolve => setImmediate(resolve));
    expect(reads).toBe(1);
    request(); close();
    await new Promise(resolve => setImmediate(resolve));
    expect(posted).toEqual([{ type: mode, data: { seq: 1, requestedMode: mode } }]);
    controller.dispose();
  });

  it.each([
    ['orch', 'approve', 'approve'], ['orch', 'retry', 'retry'], ['orch', 'cancel', 'cancel'],
    ['batch', 'promote', 'promoteBatch'], ['batch', 'discard', 'discardBatch'],
  ])('routes %s %s once to its explicit target', (kind, button, action) => {
    const dom = createFlowPanelDomHarness();
    const target = kind === 'batch' ? 'batch-7' : 'task-3';
    const attrs = new Map([['data-' + kind + '-action', button], ['data-' + kind + (kind === 'batch' ? '-id' : '-slug'), target]]);
    const el = dom.getEl('action-button');
    el.closest = selector => selector === 'button[data-' + kind + '-action]' ? el : null;
    for (const [name, value] of attrs) el.setAttribute(name, value);
    dom.getEl('swarmFlowBoard').dispatch('click', { target: el });
    expect(dom.posted.filter(m => m['type'] === 'orchestratorAction')).toEqual([{ type: 'orchestratorAction', action, target }]);
  });

  it('enforces CSP, zero inline styles, valid JS syntax, and strict two-tier separation', () => {
    const chatHtml = buildChatWebviewHtml('nonce-queue-1', 'https://file+.vscode-resource.vscode-cdn.net');
    const chatParts = extractHtmlParts(chatHtml, 'nonce-queue-1');
    expect(chatParts.csp).toContain("style-src 'nonce-nonce-queue-1'");
    expect(chatParts.csp).toContain("script-src 'nonce-nonce-queue-1'");
    expect(chatParts.csp).not.toContain('unsafe-inline');
    expect(() => new Function(chatParts.script)).not.toThrow();
    expect(chatHtml.match(/\sstyle="/g) ?? []).toHaveLength(0);
    expect(chatParts.style).toContain('.swarm-summary-card{');
    expect(chatParts.style).toContain('.msg.assistant > .msg-inline-comments,.msg.assistant > .inline-thread{order:6}');
    expect(chatParts.style).toContain('.msg.assistant > .inline-thread.is-after-swarm-card{order:0}');
    expect(chatParts.style).toContain('@keyframes crucibleSpin{');
    expect(chatHtml).toMatch(/id="sessionList"[^]*id="openFlowPanelBtn"[^]*<\/aside>/);
    expect(chatHtml).not.toContain('id="swarmFlowBoard"');
    expect(chatHtml).not.toContain('id="swarmTableWrap"');
    expect(chatHtml).not.toContain('id="swarmLogWrap"');

    const flowHtml = buildExecutionFlowHtml('nonce-flow-1');
    const flowParts = extractHtmlParts(flowHtml, 'nonce-flow-1');
    expect(flowParts.csp).toContain("style-src 'nonce-nonce-flow-1'");
    expect(flowParts.csp).toContain("script-src 'nonce-nonce-flow-1'");
    expect(flowParts.csp).not.toContain('unsafe-inline');
    expect(() => new Function(flowParts.script)).not.toThrow();
    expect(flowHtml.match(/\sstyle="/g) ?? []).toHaveLength(0);
    expect(flowHtml).toContain('id="swarmFlowBoard"');
    expect(flowHtml).toContain('id="swarmTableWrap"');
    expect(flowHtml).toContain('id="swarmLogWrap"');
    expect(flowHtml).toContain('id="flowWtChip"');
    expect(flowHtml).not.toContain('id="flowTurnTabs"');
    expect(flowHtml).not.toContain('id="flowTurnBar"');
    expect(flowHtml).toContain('id="flowCommentBox"');
  });

  it('renders a single session-level summary card on the latest assistant turn and routes openExecutionFlow without turnMsgId', () => {
    const dom = createWebviewDomHarness();
    dom.sendState(null);
    expect(dom.getEl('swarmPanel').hidden).toBe(true);
    expect(dom.getEl('orchTopbarBadge').hidden).toBe(true);

    const queue = {
      enabled: true,
      draining: false,
      updatedAt: '2026-01-01T00:10:00.000Z',
      activeCounts: { design: 0, impl: 1, merge: 0 },
      items: [
        makeItem('task-turn-1', 'AWAITING_MERGE_APPROVAL', { sourceChatId: 's1' }),
        makeItem('task-turn-3', 'IMPLEMENTING', { sourceChatId: 's1' }),
        makeItem('task-cancelled', 'DISCARDED', { sourceChatId: 's1' }),
        makeItem('task-unassigned', 'IMPLEMENTING'),
        makeItem('task-other-chat', 'IMPLEMENTING', { sourceChatId: 's-other' }),
      ],
      deferred: [],
      telemetry: {
        generatedAt: '2026-01-01T00:10:00.000Z',
        chatSessionId: 's1',
        activeBallHolders: [{ spanId: 'sp3', workOrderId: 'task-turn-3', actor: 'A', stage: 'run_fix', startedAt: '2026-01-01T00:05:10.000Z', elapsedMs: 5000, attemptNo: 1, model: null, detailSummary: 'fix' }],
        workerFanOut: { totalTasks: 2, activeWorkers: 1, activeByActor: { A: 1 } },
        stageSummary: [],
        processSummaries: [
          { workOrderId: 'task-turn-1', category: '実装', actor: 'A', status: 'PASSED', count: 1, totalDurationMs: 12000, inputTokens: 1000, cachedTokens: 0, outputTokens: 500, totalTokens: 1500, costJpy: 1.5, firstStartedAt: '2026-01-01T00:01:10.000Z', lastUpdatedAt: '2026-01-01T00:01:30.000Z' },
          { workOrderId: 'task-turn-3', category: '実装', actor: 'A', status: 'RUNNING', count: 1, totalDurationMs: 5000, inputTokens: 800, cachedTokens: 0, outputTokens: 200, totalTokens: 1000, costJpy: 1.0, firstStartedAt: '2026-01-01T00:05:10.000Z', lastUpdatedAt: '2026-01-01T00:05:20.000Z' },
        ],
        taskSummaries: [
          { workOrderId: 'task-turn-1', chatSessionId: 's1', currentActor: 'A', currentStage: 'run', status: 'PASSED', spanCount: 1, totalDurationMs: 12000, inputTokens: 1000, cachedTokens: 0, outputTokens: 500, totalTokens: 1500, costJpy: 1.5, stageCounts: {}, firstStartedAt: '2026-01-01T00:01:10.000Z', lastUpdatedAt: '2026-01-01T00:01:30.000Z' },
          { workOrderId: 'task-turn-3', chatSessionId: 's1', currentActor: 'A', currentStage: 'run_fix', status: 'RUNNING', spanCount: 1, totalDurationMs: 5000, inputTokens: 800, cachedTokens: 0, outputTokens: 200, totalTokens: 1000, costJpy: 1.0, stageCounts: {}, firstStartedAt: '2026-01-01T00:05:10.000Z', lastUpdatedAt: '2026-01-01T00:05:20.000Z' },
          { workOrderId: 'task-cancelled', chatSessionId: 's1', currentActor: 'A', currentStage: 'run', status: 'HALTED', spanCount: 1, totalDurationMs: 3000, inputTokens: 0, cachedTokens: 0, outputTokens: 0, totalTokens: 0, costJpy: 0, stageCounts: {}, firstStartedAt: '2026-01-01T00:02:00.000Z', lastUpdatedAt: '2026-01-01T00:02:10.000Z' },
        ],
        totals: { spanCount: 2, totalDurationMs: 17000, inputTokens: 1800, cachedTokens: 0, outputTokens: 700, totalTokens: 2500, costJpy: 2.5 },
        mermaid: '',
      },
    };
    const messages = [
      { id: 'u1', role: 'user', markdown: 't1', html: '<p>t1</p>', createdAt: '2026-01-01T00:01:00.000Z' },
      { id: 'a1', role: 'assistant', providerBadge: 'antigravity', markdown: 'r1', html: '<p>r1</p>', createdAt: '2026-01-01T00:01:40.000Z' },
      { id: 'u2', role: 'user', markdown: 't2', html: '<p>t2</p>', createdAt: '2026-01-01T00:03:00.000Z' },
      { id: 'a2', role: 'assistant', providerBadge: 'antigravity', markdown: 'r2', html: '<p>r2</p>', createdAt: '2026-01-01T00:03:10.000Z' },
      { id: 'u3', role: 'user', markdown: 't3', html: '<p>t3</p>', createdAt: '2026-01-01T00:05:00.000Z' },
      { id: 'a3', role: 'assistant', providerBadge: 'antigravity', markdown: 'r3', html: '<p>r3</p>', createdAt: '2026-01-01T00:05:30.000Z' },
    ];
    dom.sendState(queue, [{ id: 's1', title: 'Spinning Chat' }], messages);

    const summaryPanel = dom.getEl('swarmPanel');
    expect(summaryPanel.hidden).toBe(false);
    expect(summaryPanel.className).toContain('swarm-summary-card');
    expect(summaryPanel.innerHTML).not.toContain('swarm-flow-grid');
    expect(summaryPanel.innerHTML).not.toContain('class="swarm-table"');
    expect(summaryPanel.innerHTML).toContain('task-turn-1');
    expect(summaryPanel.innerHTML).toContain('task-turn-3');
    expect(summaryPanel.innerHTML).not.toContain('task-cancelled');
    expect(summaryPanel.innerHTML).not.toContain('task-other-chat');
    expect(summaryPanel.innerHTML).not.toContain('task-unassigned');
    expect(summaryPanel.innerHTML).toContain('0/2 Done');
    expect(summaryPanel.innerHTML).toContain('data-orch-action="approve"');
    expect(summaryPanel.innerHTML).not.toContain('Open details');
    expect(dom.getEl('sessionList').innerHTML).toContain('rail-icon decision');
    expect(summaryPanel.innerHTML).not.toContain('data-turn-msg-id');
    expect(dom.getEl('sessionList').innerHTML).toContain('session-item is-current is-running');

    expect(dom.getTurnPanel('a1')).toBeUndefined();
    expect(dom.getTurnPanel('a2')).toBeUndefined();

    for (const [request, visible] of [
      [{ sourceChatId: null, workOrderId: 'workspace', affectedWorkOrders: [] }, false],
      [{ sourceChatId: 's-other', workOrderId: 'workspace' }, false],
      [{ sourceChatId: 's1', workOrderId: 'workspace' }, true],
      [{ sourceChatId: null, workOrderId: 'workspace', affectedWorkOrders: ['task-turn-3'] }, true],
    ] as const) {
      dom.sendState({ ...queue, items: [queue.items[1]], pendingHumanDecisions: [{ ...request, id: "hreq1", summary: "対象を選択", options: ["<範囲限定>", "中止"] }] }, [{ id: 's1', title: 'Spinning Chat' }], messages);
      const box = dom.getEl('decisionBox');
      expect(box.hidden).toBe(!visible);
      expect(box.innerHTML.includes('対象を選択')).toBe(visible);
      expect(box.innerHTML.includes('&lt;範囲限定&gt;')).toBe(visible);
      expect(summaryPanel.innerHTML.includes('Human decision pending')).toBe(visible);
      expect(dom.getEl('sessionList').innerHTML.includes('rail-icon decision')).toBe(visible);
    }

    dom.posted.length = 0;
    dom.getEl('openFlowPanelBtn').dispatch('click');
    dom.getEl('orchTopbarBadge').dispatch('click');
    expect(dom.posted).toEqual([
      { type: 'openExecutionFlow' },
      { type: 'openExecutionFlow' },
    ]);
  });

  it('mounts inline threads at the proper anchor for message, report, and swarm-row targets', () => {
    const html = buildChatWebviewHtml('nonce-thread-anchor');
    const { script } = extractHtmlParts(html, 'nonce-thread-anchor');
    const findContStart = script.indexOf('function findContinuationItemById(');
    const mountEnd = script.indexOf('function getThreadGroupKey(');
    expect(findContStart).toBeGreaterThan(-1);
    expect(mountEnd).toBeGreaterThan(findContStart);
    const slice = script.slice(findContStart, mountEnd);

    const mkNode = (tagName: string, attrs: Record<string, string> = {}) => {
      const classes = new Set<string>((attrs['class'] ?? '').split(/\s+/).filter(Boolean));
      const attrMap = new Map<string, string>(Object.entries(attrs));
      const node: {
        tagName: string;
        children: typeof node[];
        parentNode: typeof node | null;
        nextSibling: typeof node | null;
        classList: { add: (c: string) => void; remove: (c: string) => void; contains: (c: string) => boolean };
        getAttribute: (k: string) => string | null;
        appendChild: (c: typeof node) => typeof node;
        insertBefore: (c: typeof node, ref?: typeof node | null) => typeof node;
        removeChild: (c: typeof node) => typeof node;
        querySelector: (sel: string) => typeof node | null;
        querySelectorAll: (sel: string) => typeof node[];
        closest: (sel: string) => typeof node | null;
      } = {
        tagName,
        children: [],
        parentNode: null,
        nextSibling: null,
        classList: {
          add: (c) => { classes.add(c); },
          remove: (c) => { classes.delete(c); },
          contains: (c) => classes.has(c),
        },
        getAttribute: (k) => attrMap.get(k) ?? null,
        appendChild: (c) => {
          const prevLast = node.children[node.children.length - 1];
          if (prevLast) prevLast.nextSibling = c;
          node.children.push(c);
          c.parentNode = node;
          c.nextSibling = null;
          return c;
        },
        insertBefore: (c, ref) => {
          const idx = ref ? node.children.indexOf(ref) : -1;
          if (idx >= 0) {
            node.children.splice(idx, 0, c);
            if (idx > 0) node.children[idx - 1]!.nextSibling = c;
            c.nextSibling = node.children[idx + 1] ?? null;
          } else {
            node.appendChild(c);
          }
          c.parentNode = node;
          return c;
        },
        removeChild: (c) => {
          const idx = node.children.indexOf(c);
          if (idx >= 0) {
            node.children.splice(idx, 1);
            if (idx > 0) node.children[idx - 1]!.nextSibling = node.children[idx] ?? null;
          }
          c.parentNode = null;
          c.nextSibling = null;
          return c;
        },
        querySelector: (sel) => node.querySelectorAll(sel)[0] ?? null,
        querySelectorAll: (sel) => {
          const out: typeof node[] = [];
          const walk = (cur: typeof node) => {
            for (const ch of cur.children) {
              if (sel === '.msg-continuation-item' && ch.classList.contains('msg-continuation-item')) out.push(ch);
              if (sel === '.swarm-summary-card' && ch.classList.contains('swarm-summary-card')) out.push(ch);
              walk(ch);
            }
          };
          walk(node);
          return out;
        },
        closest: () => null,
      };
      return node;
    };

    const run = new Function(
      'listCommentableBlocks', 'formatCommentQuotePreview',
      `${slice}\nreturn { mountNodeAtBlockAnchor };`,
    ) as (a: () => unknown[], b: (s: string) => string) => {
      mountNodeAtBlockAnchor: (n: ReturnType<typeof mkNode>, t: ReturnType<typeof mkNode>, a: Record<string, unknown>) => boolean;
    };
    const { mountNodeAtBlockAnchor } = run(() => [], (s) => s);

    const msgEl = mkNode('DIV', { class: 'msg assistant', 'data-msg-id': 'a1' });
    const swarmCard = mkNode('SECTION', { class: 'swarm-summary-card' });
    const bodyEl = mkNode('DIV', { class: 'msg-body' });
    const contWrap = mkNode('DIV', { class: 'msg-continuations' });
    const contItem = mkNode('DIV', { class: 'msg-continuation-item', 'data-msg-id': 'rep-1' });
    contWrap.appendChild(contItem);
    msgEl.appendChild(swarmCard);
    msgEl.appendChild(bodyEl);
    msgEl.appendChild(contWrap);

    const msgThread = mkNode('DIV', { class: 'inline-thread' });
    expect(mountNodeAtBlockAnchor(msgThread, msgEl, { targetKind: 'message', msgId: 'a1' })).toBe(true);
    expect(msgThread.parentNode).toBe(msgEl);
    expect(msgThread.classList.contains('is-after-swarm-card')).toBe(false);

    const repThread = mkNode('DIV', { class: 'inline-thread' });
    expect(mountNodeAtBlockAnchor(repThread, msgEl, { targetKind: 'report', msgId: 'rep-1' })).toBe(true);
    expect(repThread.parentNode).toBe(contItem);
    expect(repThread.classList.contains('is-after-swarm-card')).toBe(false);

    const swarmThread = mkNode('DIV', { class: 'inline-thread' });
    expect(mountNodeAtBlockAnchor(swarmThread, msgEl, { targetKind: 'swarm-row', msgId: 'a1' })).toBe(true);
    expect(swarmThread.parentNode).toBe(msgEl);
    expect(swarmThread.classList.contains('is-after-swarm-card')).toBe(true);
    expect(msgEl.children.indexOf(swarmThread)).toBe(msgEl.children.indexOf(swarmCard) + 1);
  });

  it('renders full 3-column flow grid scoped strictly to active chat session/worktree with table grouping, log filters, diff-guard, and flowComment', () => {
    const dom = createFlowPanelDomHarness();
    const flowBoard = dom.getEl('swarmFlowBoard');
    let flowWrites = 0;
    let flowHtmlBacking = '';
    Object.defineProperty(flowBoard, 'innerHTML', {
      configurable: true,
      get: () => flowHtmlBacking,
      set: (v: string) => { flowWrites += 1; flowHtmlBacking = v; },
    });

    const mkQueue = (holders: unknown[], extra: { chatSessionId?: string; items?: OrchestratorItemView[] } = {}) => ({
      enabled: true,
      items: extra.items ?? [
        makeItem('task-a', 'VERIFY_FAILED', { sourceChatId: 's1' }),
        makeItem('task-b', 'MERGED', { sourceChatId: 's1' }),
        makeItem('task-other', 'IMPLEMENTING', { sourceChatId: 'other-session' }),
      ],
      deferred: [],
      telemetry: {
        generatedAt: '2026-01-01T00:05:00.000Z',
        chatSessionId: extra.chatSessionId ?? 's1',
        activeBallHolders: holders,
        taskSummaries: [
          { workOrderId: 'task-a', currentActor: 'A', currentStage: 'run_fix', status: holders.length ? 'RUNNING' : 'FAILED', spanCount: 2, totalDurationMs: 4200, totalTokens: 1200, costJpy: 1.5, firstStartedAt: '2026-01-01T00:01:00.000Z', lastUpdatedAt: '2026-01-01T00:01:10.000Z' },
          { workOrderId: 'task-b', currentActor: 'M', currentStage: 'merge', status: 'PASSED', spanCount: 1, totalDurationMs: 2000, totalTokens: 600, costJpy: 0.8, firstStartedAt: '2026-01-01T00:04:00.000Z', lastUpdatedAt: '2026-01-01T00:04:10.000Z' },
        ],
        processSummaries: [
          { workOrderId: 'task-a', category: 'コードテスト', status: holders.length ? 'RUNNING' : 'FAILED', count: 2, totalDurationMs: 4200, totalTokens: 1200, costJpy: 1.5, firstStartedAt: '2026-01-01T00:01:00.000Z', lastUpdatedAt: '2026-01-01T00:01:10.000Z' },
          { workOrderId: 'task-b', category: '実装', status: 'PASSED', count: 1, totalDurationMs: 2000, totalTokens: 600, costJpy: 0.8, firstStartedAt: '2026-01-01T00:04:00.000Z', lastUpdatedAt: '2026-01-01T00:04:10.000Z' },
        ],
        timelineEvents: [
          { id: 'r1', timestamp: '2026-01-01T00:01:05.000Z', category: 'decision', kind: 'scope_escalation', actor: 'O', workOrderId: 'task-a', status: 'tier2_orchestrator', severity: 'info', title: '[O裁定] Allow fix', detail: '<img src=x onerror=alert(1)>' },
          { id: 'l1', timestamp: '2026-01-01T00:01:08.000Z', category: 'log', kind: 'verify_unit', actor: 'M', workOrderId: 'task-a', status: 'FAILED', severity: 'error', title: 'verify_unit #1', detail: 'unit failed', durationMs: 4200 },
        ],
        totals: { spanCount: 3, totalDurationMs: 6200, totalTokens: 1800, costJpy: 2.3 },
      },
    });
    const flowOpts = {
      activeId: 's1',
      worktree: { slug: 'chat-s1', branchName: 'crucible/chat-s1' },
      latestAssistantMsgId: 'a2',
    };
    const activeHolders = [{ spanId: 'sp1', workOrderId: 'task-a', actor: 'O', stage: 'coord_turn', startedAt: '2026-01-01T00:01:02.000Z', elapsedMs: 1000, attemptNo: 1, model: null, detailSummary: 'triage' }];

    dom.sendFlowState(mkQueue(activeHolders), flowOpts);
    expect(dom.getEl('flowWtChip').hidden).toBe(false);
    expect(dom.getEl('flowWtChip').textContent).toBe('chat-s1');
    expect(dom.getEl('flowWtChip').getAttribute('title')).toBe('crucible/chat-s1');
    expect(flowBoard.innerHTML).toContain('swarm-flow-grid');
    expect(flowBoard.innerHTML).toContain('O: Orchestrator');
    expect(flowBoard.innerHTML).toContain('Review integration');
    expect(flowBoard.innerHTML).toContain('task-a');
    expect(flowBoard.innerHTML).toContain('task-b');
    expect(flowBoard.innerHTML).not.toContain('task-other');
    expect(flowBoard.innerHTML).not.toContain('data-orch-action="retry"');
    const writes1 = flowWrites;
    expect(writes1).toBe(1);

    dom.sendFlowState(mkQueue(activeHolders), flowOpts);
    expect(flowWrites).toBe(writes1);

    dom.sendFlowState(mkQueue([]), flowOpts);
    expect(flowBoard.innerHTML).toContain('data-orch-action="retry"');
    expect(flowWrites).toBe(writes1 + 1);

    // Mismatched telemetry chatSessionId is suppressed for active session
    dom.sendFlowState(mkQueue([], { chatSessionId: 'other-session', items: [] }), flowOpts);
    expect(dom.getEl('flowEmpty').hidden).toBe(false);
    expect(dom.getEl('swarmBody').hidden).toBe(true);

    // Restore valid session state for table/log/comment assertions
    dom.sendFlowState(mkQueue([]), flowOpts);

    const mkGrp = (mode: string) => {
      const btn = { getAttribute: (k: string) => (k === 'data-swarm-group' ? mode : null), closest: (s: string) => (s === 'button[data-swarm-group]' ? btn : null) };
      return btn as unknown as MockEl;
    };
    dom.getEl('swarmGroupSeg').dispatch('click', { target: mkGrp('chronological') });
    expect(dom.getEl('swarmTableWrap').innerHTML).not.toContain('class="swarm-group-row"');
    dom.getEl('swarmGroupSeg').dispatch('click', { target: mkGrp('process') });
    expect(dom.getEl('swarmTableWrap').innerHTML).toContain('<th>Process</th><th>Task</th>');
    dom.getEl('swarmGroupSeg').dispatch('click', { target: mkGrp('task') });
    expect(dom.getEl('swarmTableWrap').innerHTML).toContain('<th>Task</th><th>Process</th>');

    dom.getEl('swarmLogToggleBtn').dispatch('click');
    const mkLogBtn = (mode: string) => {
      const btn = { getAttribute: (k: string) => (k === 'data-swarm-log-filter' ? mode : null), closest: (s: string) => (s === 'button[data-swarm-log-filter]' ? btn : null) };
      return btn as unknown as MockEl;
    };
    dom.getEl('swarmLogFilterSeg').dispatch('click', { target: mkLogBtn('all') });
    expect(dom.getEl('swarmLogWrap').innerHTML).toContain('[O裁定] Allow fix');
    expect(dom.getEl('swarmLogWrap').innerHTML).toContain('verify_unit #1');
    expect(dom.getEl('swarmLogWrap').innerHTML).not.toContain('<img src=x');
    expect(dom.getEl('swarmLogWrap').innerHTML).toContain('&lt;img src=x onerror=alert(1)&gt;');

    const rowBtn = {
      getAttribute: (k: string) =>
        k === 'data-comment-task' ? 'task-a'
        : k === 'data-comment-label' ? '実行フロー: task-a (コードテスト)'
        : k === 'data-comment-quote' ? 'task-a | コードテスト | FAILED'
        : null,
      closest: (s: string) => (s === 'button.swarm-row-comment-btn' ? rowBtn : null),
    };
    dom.getEl('swarmTableWrap').dispatch('click', { target: rowBtn as unknown as MockEl });
    dom.getEl('flowCommentInput').value = '失敗原因を教えて';
    dom.getEl('flowCommentSendBtn').dispatch('click');
    const fc = [...dom.posted].reverse().find((m) => m['type'] === 'flowComment');
    expect(fc?.['text']).toContain('失敗原因を教えて');
    expect((fc?.['commentAnchors'] as Array<{ taskSlug?: string; targetKind?: string; msgId?: string }>)?.[0]).toMatchObject({
      taskSlug: 'task-a',
      targetKind: 'swarm-row',
      msgId: 'a2',
    });
  });

  it('handles orchestratorAction messages in ChatViewProvider with validation, dedupe, nudge, and error handling', async () => {
    const repo = makeTempDir();
    createSession(repo, 'Main');
    const mock = makeMockVscode(repo, '/custom/cli.js');
    const executed: RunOrchestratorCliParams[] = [];
    let statusCalls = 0;
    const emptySnapshot: OrchestratorSnapshotView = {
      items: [],
      activeSessions: [],
      plan: { launchable: [], deferred: [], activeCounts: { design: 0, impl: 0, merge: 0 } },
    };

    const gate = deferred<string>();
    let useGate = false;

    const provider = new ChatViewProvider(mock.vscode, {
      autoDrainIdlePollMs: 60_000,
      autoDrainActivePollMs: 60_000,
      orchestratorCliFn: async <T = unknown>(params: RunOrchestratorCliParams): Promise<T> => {
        if (params.command.kind === 'status') statusCalls += 1;
        return emptySnapshot as T;
      },
      runOrchestratorCommandFn: async (params) => {
        executed.push(params);
        if (useGate) return gate.promise;
        return 'ok';
      },
    });
    activeProviders.push(provider);
    mock.attachWebview(provider);
    await waitUntil(() => statusCalls >= 1);

    // Table-driven approve / retry / cancel
    const actionCases: Array<{ action: 'approve' | 'retry' | 'cancel'; expected: ExecutableOrchestratorCommand }> = [
      { action: 'approve', expected: { kind: 'approve', target: 'my-task' } },
      { action: 'retry', expected: { kind: 'retry', target: 'my-task' } },
      { action: 'cancel', expected: { kind: 'cancel', target: 'my-task' } },
    ];
    for (const ac of actionCases) {
      const beforeStatus = statusCalls;
      const beforePosted = mock.postedMessages.length;
      await provider.handleMessage({ type: 'orchestratorAction', action: ac.action, slug: ' my-task ' });
      expect(executed.at(-1)).toEqual({ repoRoot: repo, command: ac.expected, cliPath: '/custom/cli.js' });
      await waitUntil(() => statusCalls > beforeStatus);
      expect(mock.postedMessages.length).toBeGreaterThan(beforePosted);
    }

    // Refresh nudges autoDrain & posts state without calling runOrchestratorCommandFn
    const execCountBeforeRefresh = executed.length;
    const statusBeforeRefresh = statusCalls;
    const postedBeforeRefresh = mock.postedMessages.length;
    await provider.handleMessage({ type: 'orchestratorAction', action: 'refresh' });
    expect(executed).toHaveLength(execCountBeforeRefresh);
    expect(mock.postedMessages.length).toBeGreaterThan(postedBeforeRefresh);
    await waitUntil(() => statusCalls > statusBeforeRefresh);

    // Concurrent dedupe on same action:slug
    useGate = true;
    const first = provider.handleMessage({ type: 'orchestratorAction', action: 'approve', slug: 'dup-slug' });
    const second = provider.handleMessage({ type: 'orchestratorAction', action: 'approve', slug: 'dup-slug' });
    expect(executed.filter((e) => e.command.kind === 'approve' && e.command.target === 'dup-slug')).toHaveLength(1);
    gate.resolve('done');
    await Promise.all([first, second]);
    useGate = false;
    await provider.handleMessage({ type: 'orchestratorAction', action: 'approve', slug: 'dup-slug' });
    expect(executed.filter((e) => e.command.kind === 'approve' && e.command.target === 'dup-slug')).toHaveLength(2);

    // Invalid slugs & unknown actions rejected safely
    const beforeInvalid = executed.length;
    for (const badSlug of ['../escape', 'Bad_Slug', '', 123, null]) {
      await provider.handleMessage({ type: 'orchestratorAction', action: 'cancel', slug: badSlug });
    }
    await provider.handleMessage({ type: 'orchestratorAction', action: 'unknown', slug: 'valid-slug' });
    expect(executed).toHaveLength(beforeInvalid);

    // Command error shows warning & clears lock
    const failMock = makeMockVscode(repo);
    const failProviderWithMock = new ChatViewProvider(failMock.vscode, {
      disableAutoDrain: true,
      runOrchestratorCommandFn: async () => {
        throw new Error('boom');
      },
    });
    activeProviders.push(failProviderWithMock);
    failMock.attachWebview(failProviderWithMock);
    await failProviderWithMock.handleMessage({ type: 'orchestratorAction', action: 'retry', slug: 'err-slug' });
    expect(failMock.warningMessages.some((m) => m.includes('retry err-slug') && m.includes('boom'))).toBe(true);
    expect(failMock.postedMessages.length).toBeGreaterThanOrEqual(2);

    // Missing workspace root ignored safely
    const noRootMock = makeMockVscode(undefined);
    let noRootCalled = false;
    const noRootProvider = new ChatViewProvider(noRootMock.vscode, {
      disableAutoDrain: true,
      runOrchestratorCommandFn: async () => {
        noRootCalled = true;
        return 'ok';
      },
    });
    activeProviders.push(noRootProvider);
    await noRootProvider.handleMessage({ type: 'orchestratorAction', action: 'approve', slug: 'valid-slug' });
    expect(noRootCalled).toBe(false);
  });

  it('folds old decision requests independently of a new request for the same task', () => {
    const dom = createWebviewDomHarness();
    const messages = [
      { id: 'answer', role: 'assistant', markdown: 'Answer', html: 'Answer' },
      { id: 'report', role: 'assistant', providerBadge: 'cli', markdown: 'Question', html: 'Question',
        orchestratorReport: { itemId: 'hreq_old', slug: 'task-a', stage: 'AWAITING_HUMAN_APPROVAL', status: 'error' } },
    ];
    const render = (id: string) => {
      dom.sendState({ enabled: true, items: [], pendingHumanDecisions: [{ id, workOrderId: 'task-a' }] },
        [{ id: 's1', title: 'Test Chat' }], messages);
      return dom.getEl('timeline').innerHTML;
    };
    expect(render('hreq_old')).toContain('Decision pending · task-a');
    expect(render('hreq_new')).toContain('Decision history · task-a');
  });

  it('groups orchestrator completion reports inside the same assistant bubble and keeps inline replies out of main timeline', () => {
    const dom = createWebviewDomHarness();
    const queue = {
      enabled: true,
      draining: false,
      updatedAt: '2026-01-01T00:00:00.000Z',
      activeCounts: { design: 0, impl: 0, merge: 0 },
      items: [makeItem('task-a', 'VERIFY_FAILED')],
      deferred: [],
      telemetry: {
        activeBallHolders: [{ workOrderId: 'task-a', actor: 'A', stage: 'run_fix' }],
        taskSummaries: [],
        processSummaries: [],
        totals: { spanCount: 2, totalDurationMs: 4200, totalTokens: 1200, costJpy: 1.5 },
      },
    };
    const messages = [
      { id: 'm-user', role: 'user', markdown: '進捗を教えて', html: '<p>進捗を教えて</p>', createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'm-asst', role: 'assistant', providerBadge: 'antigravity', markdown: 'タスクを実行します。', html: '<p>タスクを実行します。</p>', createdAt: '2026-01-01T00:00:01.000Z' },
      {
        id: 'm-report-1', role: 'assistant', providerBadge: 'cli',
        markdown: '❌ 自動実行で停止: `task-a` (**VERIFY_FAILED**): timeout',
        html: '<p>❌ 自動実行で停止: task-a (VERIFY_FAILED): timeout</p>',
        createdAt: '2026-01-01T00:00:05.000Z',
        orchestratorReport: { itemId: 'id-task-a', slug: 'task-a', stage: 'VERIFY_FAILED', status: 'error' },
      },
    ];
    dom.sendState(queue, [{ id: 's1', title: 'Test Chat' }], messages);

    const tlHtml = dom.getEl('timeline').innerHTML;
    expect((tlHtml.match(/class="msg assistant"/g) ?? [])).toHaveLength(1);
    expect(tlHtml).toContain('class="msg-continuations"');
    expect(tlHtml).toContain('Needs attention · task-a');

    const mainMsgCountBefore = (dom.getEl('timeline').innerHTML.match(/<div class="msg /g) ?? []).length;
    dom.sendState(queue, [{ id: 's1', title: 'Test Chat' }], [
      ...messages,
      {
        id: 'u-cmt-1', role: 'user', markdown: '> [task-a] timeout\n\n原因は？', html: '<p>q</p>', createdAt: '2026-01-01T00:05:00.000Z',
        commentAnchors: [{ id: 'c1', msgId: 'm-asst', targetKind: 'swarm-row', taskSlug: 'task-a', label: '実行フロー', quote: 'timeout', comment: '原因は？' }],
      },
      { id: 'a-cmt-1', role: 'assistant', providerBadge: 'antigravity', markdown: 'timeout の原因は検証待機です。', html: '<p>timeout の原因は検証待機です。</p>', createdAt: '2026-01-01T00:05:10.000Z' },
    ]);
    const mainMsgCountAfter = (dom.getEl('timeline').innerHTML.match(/<div class="msg /g) ?? []).length;
    expect(mainMsgCountAfter).toBe(mainMsgCountBefore);
    expect(dom.getEl('timeline').innerHTML).not.toContain('timeout の原因は検証待機です。');
  });

  it('keeps mixed wait counts and blocker IDs scoped to a chat from scheduler to both webviews', async () => {
    const repo = makeTempDir();
    const fish = createSession(repo, 'Sample');
    const map = createSession(repo, 'マップ');
    const planTask = (slug: string, priority: number, scope: string, dependsOn: string[] = []) =>
      submitOrchestratorRequest(repo, { slug, title: slug, priority, skipDesign: true, specPath: 'specs/' + slug + '.md',
        sourceChatId: slug === 'fish' ? fish.id : map.id, scopeGlobs: [scope], dependsOn });
    planTask('fish', 5, 'private/shared.ts');
    claimNextOrchestratorDispatches(repo);
    planTask('talus', 4, 'private/shared.ts');
    planTask('loam', 3, 'private/loam.ts', ['talus']);
    planTask('forest', 2, 'private/forest.ts', ['loam']);
    planTask('sand', 1, 'private/sand.ts');
    planTask('shore', 0, 'private/shore.ts');
    const snapshot = getOrchestratorSnapshot(repo, { limits: { maxConcurrentImpl: 2 } });
    const mock = makeMockVscode(repo);
    let runMode = '';
    const provider = new ChatViewProvider(mock.vscode, {
      orchestratorCliFn: async <T>(params: RunOrchestratorCliParams): Promise<T> => {
        if (params.command.kind === 'status') return snapshot as T;
        if (params.command.kind === 'run') runMode = params.command.mode;
        return { ticksExecuted: 0, completed: [], failed: [] } as T;
      },
    });
    activeProviders.push(provider);
    mock.attachWebview(provider);
    await waitUntil(() => Boolean(runMode));
    expect(runMode).toBe('process-queue');
    const queue = mock.postedMessages.filter(m => m.type === 'state').at(-1)?.orchestratorQueue;
    const chat = createWebviewDomHarness();
    chat.sendState(queue, [map, fish].map(({ id, title }) => ({ id, title })));
    const flow = createFlowPanelDomHarness();
    flow.sendFlowState(queue, { activeId: map.id });
    expect(chat.getEl('sessionPanelMeta').textContent).toContain('Running 1 · Waiting 1');
    expect(chat.getEl('sessionList').innerHTML).toContain('>Queued 5<');
    for (const html of [chat.getEl('swarmPanel').innerHTML, flow.getEl('flowDecisionBanner').innerHTML]) {
      for (const count of ['Write scope conflict 1', 'Waiting for prerequisite 2', 'Waiting to start 1', 'Waiting for execution slot 1']) {
        expect(html).toContain(count);
      }
      expect(html).not.toContain('Ready to merge to main');
    }
    for (const html of [chat.getEl('sessionList').innerHTML, chat.getEl('swarmPanel').innerHTML, flow.getEl('swarmFlowBoard').innerHTML]) {
      expect(html).toContain('Write scope conflict (fish)');
      expect(html).toContain('Waiting for prerequisite (talus)');
      expect(html).not.toContain('private/');
    }
  });

  it('counts two active tasks in one chat and keeps the waiting sibling visible before telemetry arrives', () => {
    const chat = createWebviewDomHarness();
    const flow = createFlowPanelDomHarness();
    const queue = {
      items: ['talus', 'loam', 'forest'].map(slug => makeItem(slug, 'IMPL_QUEUED', { sourceChatId: 's1' })),
      activeSessions: [{ itemId: 'id-talus', status: 'RUNNING' }, { itemId: 'id-loam', status: 'RUNNING' }],
      deferred: [{ itemId: 'id-forest', reason: 'lane_capacity_reached' }],
    };
    chat.sendState(queue, [{ id: 's1', title: 'マップ' }]);
    flow.sendFlowState(queue);
    expect(chat.getEl('sessionPanelMeta').textContent).toContain('Running 1');
    expect(chat.getEl('swarmPanel').innerHTML).toContain('Running 2');
    expect(flow.getEl('flowDecisionBanner').innerHTML).toContain('Active tasks 2 · Waiting for execution slot 1');
  });

  it('distinguishes a pickable task from a stale deferral or running session with the same slug', () => {
    const chat = createWebviewDomHarness();
    const sessions = [{ id: 's1', title: 'マップ' }];
    const item = makeItem('talus', 'IMPL_QUEUED', { sourceChatId: 's1' });
    const queue = {
      items: [item], launchableItemIds: [item.id],
      deferred: [{ itemId: 'old', slug: 'talus', reason: 'scope_conflict', details: ['past(overlap:private/file)'] }],
    };
    chat.sendState(queue, sessions);
    expect(chat.getEl('sessionList').innerHTML).toContain('>Waiting to start<');
    chat.sendState({ ...queue, enabled: false }, sessions);
    expect(chat.getEl('sessionList').innerHTML).toContain('>Automatic runs disabled<');
    chat.sendState({ ...queue, activeSessions: [{ itemId: item.id, status: 'RUNNING' }] }, sessions);
    expect(chat.getEl('swarmPanel').innerHTML).toContain('Running');
    expect(chat.getEl('swarmPanel').innerHTML).not.toMatch(/Waiting to start|scope conflict/);
  });

  it('shows a held integration ahead of queued siblings and removes all running indicators when the last worker stops', () => {
    const dom = createWebviewDomHarness();
    const sessions = [{ id: 's1', title: 'マップ' }, { id: 's2', title: 'Sample' }];
    const queue = ['IMPL_QUEUED', 'DEPENDENCY_WAIT', 'INTEGRATION_HELD', 'INTEGRATION_HELD']
      .map((stage, i) => makeItem('item-' + i, stage, { sourceChatId: 's1' }));
    const view = (items: OrchestratorItemView[], running: string[] = []) => {
      dom.sendState({ items, activeSessions: [] }, sessions, [], running);
      return dom.getEl('sessionList').innerHTML;
    };
    const active = makeItem('live', 'REVIEWING', { sourceChatId: 's1' });
    expect(view([...queue, active])).toContain('session-running-badge');
    expect(dom.getEl('currentSessionRunning').hidden).toBe(false);
    const held = view(queue);
    expect(held).toContain('>Merge on hold<');
    expect(held).toContain('Merge on hold · local changes');
    expect(held).not.toContain('session-running-badge');
    expect(held).not.toContain('is-running');
    expect(dom.getEl('sessionPanelMeta').textContent).toBe('Total 2 · Waiting 1');
    expect(dom.getEl('sidebarToggleBadges').innerHTML).not.toContain('is-running');
    expect(dom.getEl('currentSessionRunning').hidden).toBe(true);
    expect(dom.getEl('swarmPanel').innerHTML).toContain('On hold 2');
    expect(view(queue, ['s1'])).toContain('>Responding<');
    expect(view([...queue, { ...active, sourceChatId: 's2' }])).toContain('>Merge on hold<');
    expect(dom.getEl('currentSessionRunning').hidden).toBe(true);
    expect(dom.getEl('sessionPanelMeta').textContent).toContain('Running 1');
    expect(view([])).not.toContain('session-waiting-badge');
  });

  it.each([
    ['DESIGN_QUEUED', 'Queued'], ['IMPL_QUEUED', 'Queued'], ['REVIEW_QUEUED', 'Queued'],
    ['MERGE_QUEUED', 'Queued'], ['DEPENDENCY_WAIT', 'Prerequisite pending'], ['STAGED', 'Awaiting merge'],
    ['AWAITING_DESIGN_APPROVAL', 'Awaiting approval'], ['AWAITING_MERGE_APPROVAL', 'Awaiting approval'],
  ])('keeps %s out of running and completed totals even with historical telemetry', (stage, label) => {
    const dom = createWebviewDomHarness();
    const item = { ...makeItem('a', stage, { sourceChatId: 's1' }), activeSessionId: 'past' };
    const queue = {
      items: [item], activeSessions: [{ id: 'past', itemId: item.id, status: 'COMPLETED' }],
      telemetry: { chatSessionId: 's1', totals: { spanCount: 1 }, activeBallHolders: [], taskSummaries: [] },
    };
    dom.sendState(queue, [{ id: 's1', title: 'A' }]);
    expect(dom.getEl('sessionList').innerHTML).toContain('>' + label + '<');
    expect(dom.getEl('swarmPanel').innerHTML).not.toMatch(/Running|Done ·/);
    expect(dom.getEl('sessionPanelMeta').textContent).not.toContain('Running');
    expect(dom.getEl('currentSessionRunning').hidden).toBe(true);
  });

  it('keeps scope approval visible regardless of the selected chat and its local telemetry', () => {
    const dom = createWebviewDomHarness();
    const sessions = [{id:'s1',title:'Map'}, {id:'s2',title:'Fish'}];
    for (const running of [[], ['s1']]) {
      for (const chatSessionId of ['s1','s2']) {
        const telemetry = { chatSessionId, sidebar: { running, scopePending:['s1'] },
          activeBallHolders: chatSessionId === 's1' ? [{workOrderId:'sand',actor:'O'}] : [] };
        dom.sendState({items:[makeItem('sand','IMPL_QUEUED',{sourceChatId:'s1'})],activeSessions:[],telemetry},sessions);
        expect(dom.getEl('sessionList').innerHTML).toContain(running.length ? '>Running · decision pending<' : '>Decision pending<');
      }
    }
  });

  it('projects post-verification only for the current claim, even outside chat summary limits', async () => {
    const root = makeTempDir(), mock = makeMockVscode(root);
    const chat = createSession(root, 'Work');
    const iso = (ms: number) => new Date(ms).toISOString();
    withStateDb(root, db => {
      for (const [index, slug] of ['passed', 'retried', 'failed', 'fixing'].entries()) {
        db.upsertOrchestratorItem({
          id: slug, slug, title: slug, requestText: '', sourceChatId: chat.id, stage: 'IMPLEMENTING', complexity: 'standard',
          scopeGlobs: [], dependsOn: [], priority: 0, activeSessionId: 'session-' + slug, specPath: null, blockedReason: null,
          gatePolicy: { designApproval: 'auto', mergeApproval: 'auto' }, createdAt: iso(0), updatedAt: iso(slug === 'retried' ? 500 : 50),
        });
        const span = { spanId: slug, workOrderId: slug, chatSessionId: chat.id, parentSpanId: null, revision: 1,
          durationMs: 100, inputTokens: 0, cachedTokens: 0, outputTokens: 0, costJpy: 0, attemptNo: 1, model: null, detailSummary: null };
        db.insertExecutionSpan({ ...span, actor: 'M', stage: 'verify_unit', status: slug === 'failed' ? 'FAILED' : 'PASSED',
          startedAt: iso(100 + index), endedAt: iso(200 + index) });
        if (slug === 'fixing') db.insertExecutionSpan({ ...span, spanId: 'fix', actor: 'A', stage: 'run_fix',
          status: 'RUNNING', startedAt: iso(400), endedAt: null, durationMs: null });
      }
    });
    const telemetry = queryExecutionTelemetry(root, { chatSessionId: chat.id, limitTasks: 1 });
    expect(telemetry.taskSummaries.map(t => t.workOrderId)).toEqual(['fixing']);
    expect(telemetry.verifiedImplementations).toEqual(['passed']);
    const snapshot = getOrchestratorSnapshot(root);
    const provider = new ChatViewProvider(mock.vscode, {
      orchestratorCliFn: async <T>() => ({ ...snapshot, telemetry }) as T,
    });
    activeProviders.push(provider);
    mock.attachWebview(provider);
    const current = () => mock.postedMessages.filter(m => m['type'] === 'state').at(-1)?.['orchestratorQueue'] as OrchestratorSnapshotView;
    await waitUntil(() => current()?.items.length === 4);
    const dom = createWebviewDomHarness();
    dom.sendState(current(), [{ id: chat.id, title: chat.title }]);
    const html = dom.getEl('swarmPanel').innerHTML;
    expect(html).toContain('passed (Processing verification results)');
    expect(html).toContain('retried (Implementing)');
    expect(html).toContain('fixing (Implementing)');
    expect(getOrchestratorSnapshot(root).items.every(item => item.stage === 'IMPLEMENTING')).toBe(true);
  });

  it('shows active state instead of BLOCKED/error when a task has a live ball-holder or activeSessionId', () => {
    const blockedWithReviewHolder = {
      ...makeItem('test-prune-engine-shader-qualitative', 'BLOCKED', { sourceChatId: 's1' }),
      activeSessionId: 'osess_live_1',
    };
    const blockedWithVerifyHolder = makeItem('test-prune-simulation-qualitative', 'BLOCKED', { sourceChatId: 's1' });
    const queue = {
      enabled: true,
      draining: false,
      updatedAt: '2026-12-24T09:46:15.000Z',
      activeCounts: { design: 0, impl: 2, merge: 0 },
      activeSessions: [{ id: 'osess_live_1', itemId: 'id-test-prune-engine-shader-qualitative', slug: 'test-prune-engine-shader-qualitative', lane: 'impl', status: 'RUNNING' }],
      items: [blockedWithReviewHolder, blockedWithVerifyHolder],
      deferred: [],
      telemetry: {
        chatSessionId: 's1',
        activeBallHolders: [
          { spanId: 'sp-rev', workOrderId: 'test-prune-engine-shader-qualitative', actor: 'Q', stage: 'review_diff', startedAt: '2026-12-24T09:46:13.000Z', elapsedMs: 2000, attemptNo: 1, model: null, detailSummary: 'review' },
          { spanId: 'sp-ver', workOrderId: 'test-prune-simulation-qualitative', actor: 'M', stage: 'verify_unit', startedAt: '2026-12-24T09:46:00.000Z', elapsedMs: 15000, attemptNo: 1, model: null, detailSummary: 'verify' },
        ],
        taskSummaries: [],
        processSummaries: [],
        totals: { spanCount: 2, totalDurationMs: 17000, totalTokens: 0, costJpy: 0 },
      },
    };

    const flowDom = createFlowPanelDomHarness();
    flowDom.sendFlowState(queue, { activeId: 's1' });
    const flowHtml = flowDom.getEl('swarmFlowBoard').innerHTML;
    expect(flowHtml).toContain('Unit review');
    expect(flowHtml).toContain('Unit tests');
    expect(flowHtml).not.toContain('data-orch-action="retry"');
    expect(flowHtml).not.toContain('>Stopped<');

    const chatDom = createWebviewDomHarness();
    chatDom.sendState(queue, [{ id: 's1', title: 'Test Review', unread: true, lastRunStatus: 'error' }], [
      { id: 'm1', role: 'assistant', providerBadge: 'antigravity', markdown: '実行中です', html: '<p>実行中です</p>', createdAt: '2026-12-24T09:46:00.000Z' },
    ]);
    const sessionHtml = chatDom.getEl('sessionList').innerHTML;
    expect(sessionHtml).toContain('session-running-badge');
    expect(sessionHtml).toContain('Running');
    expect(sessionHtml).not.toContain('session-error-badge');

    const summaryHtml = chatDom.getEl('swarmPanel').innerHTML;
    expect(summaryHtml).toContain('Running');
    expect(summaryHtml).toContain('Reviewing');
    expect(summaryHtml).toContain('Testing');
    expect(summaryHtml).not.toContain('Needs attention');
  });

  it('supports v4 Task Manager cockpit modes, honest animation/labels, 4-loop cards, abnormal-first sorting, and 6-tab navigation', () => {
    const dom = createFlowPanelDomHarness();
    const baseTelemetry = (holders: unknown[]) => ({
      generatedAt: '2026-12-25T05:00:00.000Z',
      chatSessionId: 's1',
      activeBallHolders: holders,
      stageSummary: [
        { actor: 'A', stage: 'run', count: 1, passedCount: 1, failedCount: 0, totalDurationMs: 20_000, avgDurationMs: 20_000, inputTokens: 2000, cachedTokens: 1000, outputTokens: 500, totalTokens: 3500, costJpy: 5.0 },
      ],
      taskSummaries: [
        { workOrderId: 'ok-heavy', currentActor: 'A', currentStage: 'run', status: 'PASSED', spanCount: 1, totalDurationMs: 90_000, totalTokens: 5000, costJpy: 12, firstStartedAt: '2026-12-25T01:00:00.000Z', lastUpdatedAt: '2026-12-25T01:01:30.000Z' },
        { workOrderId: 'err-short', currentActor: 'M', currentStage: 'verify_unit', status: 'FAILED', spanCount: 1, totalDurationMs: 5_000, totalTokens: 0, costJpy: 0, firstStartedAt: '2026-12-25T02:00:00.000Z', lastUpdatedAt: '2026-12-25T02:00:05.000Z' },
      ],
      processSummaries: [
        { workOrderId: 'ok-heavy', category: '実装', status: 'PASSED', count: 1, totalDurationMs: 90_000, totalTokens: 5000, costJpy: 12, firstStartedAt: '2026-12-25T01:00:00.000Z', lastUpdatedAt: '2026-12-25T01:01:30.000Z' },
      ],
      hourlyBuckets: [
        { hourKey: '12-25 10:00', label: '10時', spans: 1, failCount: 0, inferMs: 90_000, localMs: 0, inputTokens: 2000, cachedTokens: 1000, outputTokens: 500, costJpy: 12, attachmentBytes: 120_000, attachmentCount: 1, byTask: { 'ok-heavy': { inferMs: 90_000, localMs: 0, spans: 1, failCount: 0 } } },
        { hourKey: '12-25 13:00', label: '13時', spans: 1, failCount: 1, inferMs: 0, localMs: 5_000, inputTokens: 0, cachedTokens: 0, outputTokens: 0, costJpy: 0, attachmentBytes: 0, attachmentCount: 0, byTask: { 'err-short': { inferMs: 0, localMs: 5_000, spans: 1, failCount: 1 } } },
      ],
      attachments: [
        { id: 'att-1', mediaType: 'image/png', sizeBytes: 120_000, createdAt: '2026-12-25T01:15:00.000Z', hourKey: '12-25 10:00' },
      ],
      batches: [
        { batchId: 'b-1', status: 'FAILED', stagedSlugs: ['err-short'], triageAttempts: 1, failureReason: 'integration failed', createdAt: '2026-12-25T02:00:00.000Z', updatedAt: '2026-12-25T02:10:00.000Z' },
      ],
      actorSummaries: [
        { actor: 'A', count: 1, failedCount: 0, totalDurationMs: 90_000, inputTokens: 2000, cachedTokens: 1000, outputTokens: 500, totalTokens: 3500, costJpy: 12 },
        { actor: 'Q', count: 1, failedCount: 0, totalDurationMs: 10_000, inputTokens: 500, cachedTokens: 0, outputTokens: 100, totalTokens: 600, costJpy: 1.5 },
      ],
      totals: { spanCount: 2, totalDurationMs: 95_000, inputTokens: 2000, cachedTokens: 1000, outputTokens: 500, totalTokens: 3500, costJpy: 12 },
    });

    // Halted state with zero gates (no verify/review spans, no failed batch) shows "ゲート未実施" & suppresses particles
    dom.sendFlowState({
      enabled: true,
      items: [
        makeItem('ok-heavy', 'MERGED', { sourceChatId: 's1' }),
        makeItem('err-short', 'VERIFY_FAILED', { sourceChatId: 's1' }),
      ],
      deferred: [],
      telemetry: { ...baseTelemetry([]), batches: [] },
    }, { activeId: 's1', worktree: { slug: 'chat-s1', branchName: 'crucible/chat-s1' } });

    expect(dom.getEl('flowDecisionBanner').hidden).toBe(false);
    expect(dom.getEl('flowDecisionBanner').innerHTML).toContain('Review needed (blocked)');
    expect(dom.getEl('swarmFlowBoard').innerHTML).toContain('Gate not run');
    expect(dom.getEl('swarmFlowBoard').innerHTML).not.toContain('topo-packet');
    expect(dom.getEl('swarmFlowBoard').innerHTML).toContain('Blocked (action required)');
    expect(dom.getEl('tmLoopCardsWrap').innerHTML).toContain('Analysis by control loop');
    expect(dom.getEl('tmLoopCardsWrap').innerHTML).toContain('① O × Worker');
    expect(dom.getEl('tmLoopCardsWrap').innerHTML).toContain('④ O × Quality');

    // Failed integration batch counts toward gate failure rate and exposes S right-pane actions
    dom.sendFlowState({
      enabled: true,
      items: [
        makeItem('ok-heavy', 'MERGED', { sourceChatId: 's1' }),
        makeItem('err-short', 'STAGED', { sourceChatId: 's1' }),
      ],
      deferred: [],
      telemetry: baseTelemetry([]),
    }, {
      activeId: 's1',
      worktree: {
        slug: 'chat-s1',
        branchName: 'crucible/chat-s1',
        activeBatch: { batchId: 'b-1', status: 'FAILED', stagedSlugs: ['err-short'], failureReason: 'integration failed' },
      },
    });
    expect(dom.getEl('swarmFlowBoard').innerHTML).toContain('Gate failure rate 100% (1/1)');
    expect(dom.getEl('swarmFlowBoard').innerHTML).toContain('FAIL ×1');
    expect(dom.getEl('swarmFlowBoard').innerHTML).toContain('Retry integration');
    expect(dom.getEl('swarmFlowBoard').innerHTML).toContain('Discard batch');
    expect(dom.getEl('swarmFlowBoard').innerHTML).not.toContain('tmTopoAnimBtn');
    expect(dom.getEl('swarmFlowBoard').innerHTML).toContain('M: Unit tests');
    expect(dom.getEl('swarmFlowBoard').innerHTML).toContain('T: Integration');
    expect(dom.getEl('swarmFlowBoard').innerHTML).toContain('Review integration');

    // Abnormal-first tile order + gap marker + shared Y-axis in Process Time
    const perfHtml = dom.getEl('tmPerfPane').innerHTML;
    expect(perfHtml).toContain('Process Time');
    expect(perfHtml).toContain('Shared scale');
    expect(perfHtml).toContain('//');
    expect(perfHtml.indexOf('data-tile-slug="err-short"')).toBeLessThan(perfHtml.indexOf('data-tile-slug="ok-heavy"'));

    // Switch topology mode to causal
    const mkAttrBtn = (attr: string, val: string, matchSel: string) => {
      const btn = { getAttribute: (k: string) => (k === attr ? val : null), closest: (s: string) => (s === matchSel ? btn : null) };
      return btn as unknown as MockEl;
    };
    dom.getEl('swarmFlowBoard').dispatch('click', { target: mkAttrBtn('data-tmode', 'causal', 'button[data-tmode]') });
    expect(dom.getEl('swarmFlowBoard').innerHTML).toContain('① Integration failed');

    // Live Q:review_diff ball-holder animates even when pendingHumanDecisions exists, and tile highlights レビュー (index 3)
    const reviewTelemetry = {
      ...baseTelemetry([{ spanId: 'sp-rev', workOrderId: 'ok-heavy', actor: 'Q', stage: 'review_diff', startedAt: '2026-12-25T04:59:00.000Z', elapsedMs: 30_000, attemptNo: 2, model: null, detailSummary: 'review' }]),
      timelineEvents: [
        { id: 'fb1', timestamp: '2026-12-25T04:50:00.000Z', category: 'decision', kind: 'code_review_feedback', actor: 'Q', workOrderId: 'ok-heavy', status: 'OPEN', severity: 'warn', title: 'レビュー指摘', detail: 'Fix cache isolation regression' },
      ],
    };
    dom.sendFlowState({
      enabled: true,
      items: [makeItem('ok-heavy', 'IMPLEMENTING', { sourceChatId: 's1' })],
      deferred: [],
      pendingHumanDecisions: [{ id: 'hreq-1', workOrderId: 'workspace', summary: 'old branches cleanup', sourceChatId: 's1' }],
      telemetry: reviewTelemetry,
    }, { activeId: 's1' });
    dom.getEl('swarmFlowBoard').dispatch('click', { target: mkAttrBtn('data-tmode', 'now', 'button[data-tmode]') });
    expect(dom.getEl('swarmFlowBoard').innerHTML).toContain('topo-packet');
    expect(dom.getEl('swarmFlowBoard').innerHTML).toContain('Unit review');
    const revTileHtml = dom.getEl('tmPerfPane').innerHTML;
    expect(revTileHtml).toContain('Unit review');
    expect(revTileHtml).toMatch(/is-active"><\/span><span>Review<\/span>/);
    expect(revTileHtml).not.toMatch(/is-active"><\/span><span>Code<\/span>/);

    // Live M:verify_unit highlights テスト (index 2)
    dom.sendFlowState({
      enabled: true,
      items: [makeItem('ok-heavy', 'IMPLEMENTING', { sourceChatId: 's1' })],
      deferred: [],
      telemetry: baseTelemetry([{ spanId: 'sp-unit', workOrderId: 'ok-heavy', actor: 'M', stage: 'verify_unit', startedAt: '2026-12-25T04:59:10.000Z', elapsedMs: 20_000, attemptNo: 1, model: null, detailSummary: 'unit' }]),
    }, { activeId: 's1' });
    expect(dom.getEl('tmPerfPane').innerHTML).toMatch(/is-active"><\/span><span>Test<\/span>/);

    // Clickable edge pills S-O and Q-A reveal exact findings and open comment composer
    dom.sendFlowState({
      enabled: true,
      items: [makeItem('ok-heavy', 'IMPLEMENTING', { sourceChatId: 's1' })],
      deferred: [],
      telemetry: reviewTelemetry,
    }, { activeId: 's1', latestAssistantMsgId: 'a-latest' });
    dom.getEl('swarmFlowBoard').dispatch('click', { target: mkAttrBtn('data-topo-edge', 'S-O', '[data-topo-edge]') });
    expect(dom.getEl('swarmFlowBoard').innerHTML).toContain('Integration review failed / Quality alerts');
    expect(dom.getEl('swarmFlowBoard').innerHTML).toContain('integration failed');
    dom.getEl('swarmFlowBoard').dispatch('click', { target: mkAttrBtn('data-topo-edge', 'Q-A', '[data-topo-edge]') });
    expect(dom.getEl('swarmFlowBoard').innerHTML).toContain('Unit review rejected / Findings');
    expect(dom.getEl('swarmFlowBoard').innerHTML).toContain('Fix cache isolation regression');
    const cmtFindingBtn = {
      getAttribute: (k: string) =>
        k === 'data-finding-comment' ? '1'
        : k === 'data-comment-task' ? 'ok-heavy'
        : k === 'data-comment-label' ? '単体レビュー否決 / 指摘内容: レビュー指摘'
        : k === 'data-comment-quote' ? 'レビュー指摘: Fix cache isolation regression'
        : null,
      closest: (s: string) => (s === 'button[data-finding-comment]' ? cmtFindingBtn : null),
    };
    dom.getEl('swarmFlowBoard').dispatch('click', { target: cmtFindingBtn as unknown as MockEl });
    expect(dom.getEl('flowCommentBox').hidden).toBe(false);
    expect(dom.getEl('flowCommentQuote').textContent).toContain('Fix cache isolation regression');

    // Switch resource to Network I/O and verify honest estimation labels
    dom.getEl('panelPerf').dispatch('click', { target: mkAttrBtn('data-res', 'netio', 'button[data-res]') });
    const netHtml = dom.getEl('tmPerfPane').innerHTML;
    expect(netHtml).toContain('estimated payload');
    expect(netHtml).toContain('Only original file sizes are measured');
    expect(netHtml).toContain('Actual transfer savings have not been measured.');

    // Switch resource to Git and verify hero card
    dom.getEl('panelPerf').dispatch('click', { target: mkAttrBtn('data-res', 'git', 'button[data-res]') });
    expect(dom.getEl('tmPerfPane').innerHTML).toContain('Merge to main:');

    // 6-tab navigation switches visible panel
    dom.getEl('tmNavRail').dispatch('click', { target: mkAttrBtn('data-nav', 'roles', 'button[data-nav]') });
    expect(dom.getEl('panelRoles').hidden).toBe(false);
    expect(dom.getEl('panelTopo').hidden).toBe(true);
    expect(dom.getEl('tmRolesWrap').innerHTML).toContain('by design');
    dom.getEl('tmNavRail').dispatch('click', { target: mkAttrBtn('data-nav', 'hist', 'button[data-nav]') });
    expect(dom.getEl('panelHist').hidden).toBe(false);
    expect(dom.getEl('panelRoles').hidden).toBe(true);
  });
});
