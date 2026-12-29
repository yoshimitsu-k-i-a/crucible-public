import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StartAgyTurnParams } from '../../../vscode-extension/src/chat/chat-runner.js';
import { getSession } from '../../../vscode-extension/src/chat/chat-store.js';
import { buildChatWebviewHtml, ChatViewProvider } from '../../../vscode-extension/src/chat/chat-view.js';
import type { CancellationToken, Uri, VscodeApi, WebviewView } from '../../../vscode-extension/src/shared/vscode-api.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'crucible-chat-ts-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

interface MockDomEl {
  tagName: string;
  id: string;
  style: Record<string, string>;
  hidden: boolean;
  disabled: boolean;
  value: string;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  className: string;
  textContent: string;
  nodeType: number;
  attributes: Array<{ name: string; value: string }>;
  children: MockDomEl[];
  childNodes: MockDomEl[];
  parentNode: MockDomEl | null;
  firstChild: MockDomEl | null;
  firstElementChild: MockDomEl | null;
  lastElementChild: MockDomEl | null;
  innerHTML: string;
  outerHTML: string;
  classList: { add: (c: string) => void; remove: (c: string) => void; contains: (c: string) => boolean };
  addEventListener: (ev: string, cb: (e: Record<string, unknown>) => void) => void;
  appendChild: (c: MockDomEl) => MockDomEl;
  insertBefore: (c: MockDomEl, ref: MockDomEl | null) => MockDomEl;
  removeChild: (c: MockDomEl) => MockDomEl;
  replaceChild: (n: MockDomEl, o: MockDomEl) => MockDomEl;
  setAttribute: (k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  removeAttribute: (k: string) => void;
  hasAttribute: (k: string) => boolean;
  querySelectorAll: () => MockDomEl[];
  closest: () => MockDomEl | null;
  contains: (o: unknown) => boolean;
  setSelectionRange: () => void;
  focus: () => void;
}

function createWebviewHarness(opts: { domPatch?: boolean } = {}) {
  const html = buildChatWebviewHtml('nonce-ts-1', 'https://file+.vscode-resource.vscode-cdn.net');
  const styleMatch = /<style nonce="nonce-ts-1">([\s\S]*?)<\/style>/.exec(html);
  const scriptMatch = /<script nonce="nonce-ts-1">([\s\S]*?)<\/script>/.exec(html);
  const cspMatch = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html);
  const style = styleMatch?.[1] ?? '';
  const script = scriptMatch?.[1] ?? '';
  const csp = cspMatch?.[1] ?? '';

  const els = new Map<string, MockDomEl>();

  const mkEl = (tagName = 'div', id = '', rawLeaf = false): MockDomEl => {
    const classes = new Set<string>();
    const attrs = new Map<string, string>();
    let rawInner = '';
    const el: MockDomEl = {
      tagName: tagName.toUpperCase(),
      id,
      style: {},
      hidden: false,
      disabled: false,
      value: '',
      scrollTop: 0,
      scrollHeight: 0,
      clientHeight: 200,
      className: '',
      textContent: '',
      nodeType: 1,
      attributes: [],
      children: [],
      parentNode: null,
      get childNodes() {
        return el.children;
      },
      get firstChild() {
        return el.children[0] ?? null;
      },
      get firstElementChild() {
        return el.children[0] ?? null;
      },
      get lastElementChild() {
        return el.children.at(-1) ?? null;
      },
      get innerHTML() {
        if (opts.domPatch && !rawLeaf && el.children.length > 0) {
          return el.children.map((c) => c.outerHTML).join('');
        }
        return rawInner;
      },
      set innerHTML(val: string) {
        rawInner = val;
        if (opts.domPatch && !rawLeaf) {
          el.children = [];
          const trimmed = val.trim();
          if (trimmed) {
            const child = mkEl('div', '', true);
            child.innerHTML = trimmed;
            child.parentNode = el;
            el.children.push(child);
          }
        }
      },
      get outerHTML() {
        if (rawLeaf) return rawInner;
        const clsAttr = el.className ? ` class="${el.className}"` : '';
        const attrPairs = [...attrs.entries()].map(([k, v]) => ` ${k}="${v}"`).join('');
        const tag = el.tagName.toLowerCase();
        return `<${tag}${clsAttr}${attrPairs}>${el.innerHTML || el.textContent}</${tag}>`;
      },
      classList: {
        add: (c) => { classes.add(c); el.className = [...classes].join(' '); },
        remove: (c) => { classes.delete(c); el.className = [...classes].join(' '); },
        contains: (c) => classes.has(c),
      },
      addEventListener: () => {},
      appendChild: (c) => {
        if (c.parentNode) c.parentNode.removeChild(c);
        c.parentNode = el;
        el.children.push(c);
        return c;
      },
      insertBefore: (c, ref) => {
        if (c.parentNode) c.parentNode.removeChild(c);
        c.parentNode = el;
        const idx = ref ? el.children.indexOf(ref) : -1;
        if (idx >= 0) el.children.splice(idx, 0, c);
        else el.children.push(c);
        return c;
      },
      removeChild: (c) => {
        const idx = el.children.indexOf(c);
        if (idx >= 0) el.children.splice(idx, 1);
        c.parentNode = null;
        return c;
      },
      replaceChild: (n, o) => {
        const idx = el.children.indexOf(o);
        if (idx >= 0) el.children[idx] = n;
        o.parentNode = null;
        n.parentNode = el;
        return o;
      },
      setAttribute: (k, v) => { attrs.set(k, String(v)); },
      getAttribute: (k) => attrs.get(k) ?? null,
      removeAttribute: (k) => { attrs.delete(k); },
      hasAttribute: (k) => attrs.has(k),
      querySelectorAll: () => [],
      closest: () => null,
      contains: (o) => o === el,
      setSelectionRange: () => {},
      focus: () => {},
    };
    return el;
  };

  const getEl = (id: string): MockDomEl => {
    let el = els.get(id);
    if (!el) {
      el = mkEl('div', id);
      els.set(id, el);
    }
    return el;
  };

  let onMessageCb: ((ev: { data: unknown }) => void) | undefined;
  const runWebview = new Function(
    'acquireVsCodeApi', 'document', 'window', 'getComputedStyle', 'requestAnimationFrame', 'setInterval', 'clearInterval',
    script,
  ) as (...args: unknown[]) => void;

  runWebview(
    () => ({ postMessage: () => {} }),
    { activeElement: null, getElementById: getEl, addEventListener: () => {}, createElement: (tag: string) => mkEl(tag) },
    { innerWidth: 720, addEventListener: (ev: string, cb: (e: { data: unknown }) => void) => { if (ev === 'message') onMessageCb = cb; } },
    () => ({ lineHeight: '19px', paddingTop: '0', paddingBottom: '0', borderTopWidth: '0', borderBottomWidth: '0' }),
    (cb: () => void) => { cb(); return 1; },
    () => 1,
    () => {},
  );

  const sendState = (messages: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) => {
    onMessageCb!({
      data: {
        type: 'state',
        sessions: [{ id: 's1', title: 'Test', displayTitle: 'Test', preview: '', previewKind: 'assistant', searchText: 'Test', messageCount: messages.length, updatedAt: '2026-06-15T00:00:00Z', lastActivityAt: '2026-06-15T00:00:00Z' }],
        activeId: 's1',
        runningIds: extra['running'] ? ['s1'] : [],
        messages,
        contextTokens: 100,
        autoRotateTokens: 80000,
        running: false,
        ...extra,
      },
    });
  };

  return { html, style, script, csp, getEl, sendState, emit: (data: unknown) => onMessageCb!({ data }) };
}

describe('chat-turn-timestamp webview rendering and formatting', () => {
  it('preserves CSP, compiles webview script, and adds no inline styles', () => {
    const { html, script, csp } = createWebviewHarness();
    expect(csp).toContain("style-src 'nonce-nonce-ts-1'");
    expect(csp).toContain("script-src 'nonce-nonce-ts-1'");
    expect(csp).not.toContain('unsafe-inline');
    expect(() => new Function(script)).not.toThrow();
    expect((html.match(/\sstyle="/g) ?? []).length).toBe(0);
  });

  const nowLocal = new Date(2026, 5, 15, 14, 30, 0);

  it.each<{
    label: string;
    createdAt: string | undefined;
    expectedText: string | null;
    expectedTitle: string | null;
  }>([
    {
      label: 'same local day -> HH:MM',
      createdAt: new Date(2026, 5, 15, 9, 5, 42).toISOString(),
      expectedText: '09:05',
      expectedTitle: '2026/06/15 09:05:42',
    },
    {
      label: 'same local year, different day -> MM/DD HH:MM',
      createdAt: new Date(2026, 2, 3, 23, 4, 5).toISOString(),
      expectedText: '03/03 23:04',
      expectedTitle: '2026/03/03 23:04:05',
    },
    {
      label: 'different local year -> YYYY/MM/DD HH:MM',
      createdAt: new Date(2025, 11, 31, 8, 9, 7).toISOString(),
      expectedText: '2025/12/31 08:09',
      expectedTitle: '2025/12/31 08:09:07',
    },
    {
      label: 'missing createdAt -> omitted',
      createdAt: undefined,
      expectedText: null,
      expectedTitle: null,
    },
    {
      label: 'empty createdAt -> omitted',
      createdAt: '',
      expectedText: null,
      expectedTitle: null,
    },
    {
      label: 'invalid createdAt -> omitted',
      createdAt: 'not-a-valid-date',
      expectedText: null,
      expectedTitle: null,
    },
  ])('formats timestamp branch: $label', ({ createdAt, expectedText, expectedTitle }) => {
    vi.useFakeTimers();
    vi.setSystemTime(nowLocal);
    const { getEl, sendState } = createWebviewHarness();

    sendState([
      {
        id: 'a1',
        role: 'assistant',
        markdown: 'ok',
        html: '<p>ok</p>',
        providerBadge: 'antigravity',
        durationSec: 2.3,
        ...(createdAt !== undefined ? { createdAt } : {}),
      },
    ]);

    const tlHtml = getEl('timeline').innerHTML;
    if (expectedText && expectedTitle && createdAt) {
      expect(tlHtml).toContain(
        `<span class="msg-meta-right"><time class="msg-time" datetime="${createdAt}" title="${expectedTitle}">${expectedText}</time><span class="msg-dur">2.3s</span>`,
      );
    } else {
      expect(tlHtml).not.toContain('<time class="msg-time"');
      expect(tlHtml).toContain('<span class="msg-meta-right"><span class="msg-dur">2.3s</span>');
    }
  });

  it('renders user timestamp inside .msg-meta-right when present and preserves legacy markup when omitted', () => {
    vi.useFakeTimers();
    vi.setSystemTime(nowLocal);
    const { getEl, sendState } = createWebviewHarness();
    const userIso = new Date(2026, 5, 15, 11, 7, 9).toISOString();

    sendState([
      { id: 'u1', role: 'user', markdown: 'with time', html: '<p>with time</p>', createdAt: userIso },
      { id: 'u2', role: 'user', markdown: 'no time', html: '<p>no time</p>' },
    ]);

    const tlHtml = getEl('timeline').innerHTML;
    expect(tlHtml).toContain(
      `<div class="msg-meta msg-meta-user"><span class="role-label">You</span><span class="msg-meta-right"><time class="msg-time" datetime="${userIso}" title="2026/06/15 11:07:09">11:07</time><button type="button" class="copy-msg-btn" data-msg-id="u1"`,
    );
    expect(tlHtml).toContain(
      '<div class="msg-meta msg-meta-user"><span class="role-label">You</span><button type="button" class="copy-msg-btn" data-msg-id="u2"',
    );
  });

  it('updates timestamp during pending-stream promotion and re-renders when createdAt changes', () => {
    vi.useFakeTimers();
    vi.setSystemTime(nowLocal);
    const { getEl, sendState, emit } = createWebviewHarness({ domPatch: true });
    const tUser = new Date(2026, 5, 15, 14, 15, 0).toISOString();
    const t1 = new Date(2026, 5, 15, 14, 20, 1).toISOString();
    const t2 = new Date(2026, 5, 15, 14, 25, 2).toISOString();

    sendState(
      [{ id: 'u1', role: 'user', markdown: 'hi', blocks: ['<p>hi</p>'], createdAt: tUser }],
      { running: true, runningBadge: 'antigravity', streamBlocks: ['<p>streaming</p>'] },
    );
    emit({ type: 'stream', sessionId: 's1', blocks: ['<p>streaming</p>'], html: '<p>streaming</p>' });

    sendState([
      { id: 'u1', role: 'user', markdown: 'hi', blocks: ['<p>hi</p>'], createdAt: tUser },
      { id: 'a1', role: 'assistant', markdown: 'done', blocks: ['<p>done</p>'], providerBadge: 'antigravity', durationSec: 4.5, createdAt: t1 },
    ]);

    const promotedHtml = getEl('timeline').innerHTML;
    expect(promotedHtml).toContain(
      `<span class="msg-meta-right"><time class="msg-time" datetime="${t1}" title="2026/06/15 14:20:01">14:20</time><span class="msg-dur">4.5s</span>`,
    );

    sendState([
      { id: 'u1', role: 'user', markdown: 'hi', blocks: ['<p>hi</p>'], createdAt: tUser },
      { id: 'a1', role: 'assistant', markdown: 'done', blocks: ['<p>done</p>'], providerBadge: 'antigravity', durationSec: 4.5, createdAt: t2 },
    ]);

    const updatedHtml = getEl('timeline').innerHTML;
    expect(updatedHtml).toContain(`<time class="msg-time" datetime="${tUser}" title="2026/06/15 14:15:00">14:15</time>`);
    expect(updatedHtml).toContain(`<time class="msg-time" datetime="${t2}" title="2026/06/15 14:25:02">14:25</time>`);
    expect(updatedHtml).not.toContain(`datetime="${t1}"`);
  });
});

describe('ChatViewProvider.finishRun completion timestamp', () => {
  it('overwrites checkpointed assistant createdAt with completion timestamp alongside durationSec', async () => {
    vi.useFakeTimers();
    const t0 = new Date(2026, 5, 15, 10, 0, 0).getTime();
    const t1 = t0 + 12_000;
    const t2 = t0 + 45_500;
    vi.setSystemTime(t0);

    const repo = makeTempDir('crucible-finish-ts-');
    const postedStates: Array<Record<string, unknown>> = [];
    let turnParams: StartAgyTurnParams | undefined;

    const vscode: VscodeApi = {
      StatusBarAlignment: { Left: 1, Right: 2 },
      Uri: { file: (fsPath: string): Uri => ({ fsPath }) },
      window: {
        terminals: [],
        createStatusBarItem: () => ({ text: '', show() {}, dispose() {} }),
        createTerminal: (o) => ({ name: o.name, exitStatus: undefined, show() {}, sendText() {} }),
        showWarningMessage: async () => undefined,
        showErrorMessage: async () => undefined,
        showInformationMessage: async () => undefined,
        showQuickPick: async () => undefined,
        showInputBox: async () => undefined,
        showTextDocument: async () => undefined,
      },
      workspace: {
        workspaceFolders: [{ uri: { fsPath: repo }, name: path.basename(repo) }],
        getConfiguration: () => ({ get: <T>(_k: string, d?: T): T | undefined => d }),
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
      disableAutoDrain: true,
      runPreflight: () => ({ section: '' }),
      captureTurnEnvelope: () => ({ capturedAt: Date.now(), headSha: null, dirtyEntries: {}, sensitiveHashes: {} }),
      enforceTurnEnvelope: () => ({ violations: [], allowedWrites: [], headMoved: false, skippedSensitiveCheck: true, warningMarkdown: '' }),
      importCostFn: () => {},
      notifyFn: () => {},
      sendDesktopNotificationFn: () => {},
      startAgyTurnFn: (params) => {
        turnParams = params;
        return { cancel() {} };
      },
    });

    const webviewView: WebviewView = {
      visible: true,
      webview: {
        html: '',
        cspSource: 'https://example.invalid',
        options: {},
        postMessage: async (msg) => {
          postedStates.push(msg as Record<string, unknown>);
          return true;
        },
        onDidReceiveMessage: () => ({ dispose() {} }),
        asWebviewUri: (uri) => uri,
      },
      onDidDispose: () => ({ dispose() {} }),
    };

    provider.resolveWebviewView(webviewView, undefined, { isCancellationRequested: false } as CancellationToken);
    await provider.handleMessage({ type: 'send', text: 'check completion timestamp' });

    expect(turnParams).toBeDefined();
    const sessionId = turnParams!.chatSessionId!;

    vi.setSystemTime(t1);
    turnParams!.onDelta?.('partial response');
    turnParams!.onStepDone?.();

    const checkpointSession = getSession(repo, sessionId)!;
    const checkpointAssistant = checkpointSession.messages.find((m) => m.role === 'assistant');
    expect(checkpointAssistant).toBeDefined();
    expect(checkpointAssistant!.createdAt).toBe(new Date(t1).toISOString());

    vi.setSystemTime(t2);
    turnParams!.onDone?.({ kind: 'result', conversationId: null, response: 'final response', isError: false });

    const finalSession = getSession(repo, sessionId)!;
    const finalAssistant = finalSession.messages.find((m) => m.id === checkpointAssistant!.id)!;
    expect(finalAssistant.createdAt).toBe(new Date(t2).toISOString());
    expect(Date.parse(finalAssistant.createdAt)).toBeGreaterThan(Date.parse(checkpointAssistant!.createdAt));
    expect(finalAssistant.durationSec).toBe(45.5);
    expect(finalAssistant.markdown).toBe('final response');

    const lastState = [...postedStates].reverse().find((m) => m['type'] === 'state');
    const stateMessages = (lastState?.['messages'] as Array<Record<string, unknown>>) ?? [];
    const postedAssistant = stateMessages.find((m) => m['id'] === finalAssistant.id);
    expect(postedAssistant?.['createdAt']).toBe(new Date(t2).toISOString());
    expect(postedAssistant?.['durationSec']).toBe(45.5);
  });
});
