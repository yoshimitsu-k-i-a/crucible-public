import type { ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  startAgyJsonTurn,
  type AgyJsonProgressEvent,
  type AgyStreamEvent,
  type StartAgyTurnParams,
} from '../../../vscode-extension/src/chat/chat-runner.js';
import { getOrCreateActiveSession } from '../../../vscode-extension/src/chat/chat-store.js';
import { buildChatWebviewHtml, ChatViewProvider } from '../../../vscode-extension/src/chat/chat-view.js';
import type { Disposable, QuickPickItem, Uri, VscodeApi } from '../../../vscode-extension/src/shared/vscode-api.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'crucible-wave-ux-'): string {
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

function createMockVscode(workspaceRoot: string, configOverrides: Record<string, unknown> = {}): VscodeApi {
  return {
    StatusBarAlignment: { Left: 1, Right: 2 },
    Uri: { file: (fsPath: string): Uri => ({ fsPath }) },
    window: {
      terminals: [],
      createStatusBarItem: () => ({ text: '', show() {}, dispose() {} }),
      createTerminal: (options) => ({ name: options.name, show() {}, sendText() {} }),
      showQuickPick: async <T extends QuickPickItem>(items: readonly T[]) => items[0],
      showInputBox: async () => undefined,
      showInformationMessage: async () => undefined,
      showWarningMessage: async () => undefined,
      showErrorMessage: async () => undefined,
      showTextDocument: async () => undefined,
    },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: workspaceRoot }, name: path.basename(workspaceRoot) }],
      getConfiguration: () => ({
        get: <T>(key: string, defaultValue?: T): T | undefined =>
          Object.prototype.hasOwnProperty.call(configOverrides, key) ? (configOverrides[key] as T) : defaultValue,
      }),
      createFileSystemWatcher: () => {
        const sub = (): Disposable => ({ dispose() {} });
        return { dispose() {}, onDidCreate: sub, onDidChange: sub, onDidDelete: sub };
      },
    },
    commands: {
      registerCommand: () => ({ dispose() {} }),
      executeCommand: async <T = unknown>() => undefined as T,
    },
  };
}

function createFakeAgyJsonSpawn(lines: ReadonlyArray<Record<string, unknown>>, onSchema?: (dir: string) => void): typeof spawn {
  return ((_cmd: string, args: string[]) => {
    const schemaPath = args[args.indexOf('--json-schema') + 1]!;
    onSchema?.(path.dirname(schemaPath));
    const child = new EventEmitter() as unknown as ChildProcess & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      kill: () => boolean;
    };
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    child.stdin.on('finish', () => {
      queueMicrotask(() => {
        for (const obj of lines) child.stdout.write(`${JSON.stringify(obj)}\n`);
        child.stdout.end();
        child.stderr.end();
        child.emit('close', 0);
      });
    });
    return child;
  }) as unknown as typeof spawn;
}

function createMiniWebviewDom(nonce: string) {
  const html = buildChatWebviewHtml(nonce);
  const script = new RegExp(`<script nonce="${nonce}">([\\s\\S]*?)</script>`).exec(html)?.[1] ?? '';

  const VOID_TAGS = new Set(['BR', 'HR', 'INPUT', 'IMG']);
  const decodeEnt = (s: string): string =>
    s.replace(/&(amp|lt|gt|quot|#39);/g, (_, k: string) =>
      k === 'amp' ? '&' : k === 'lt' ? '<' : k === 'gt' ? '>' : k === 'quot' ? '"' : "'",
    );
  const encodeEnt = (s: string, attr = false): string => {
    const base = s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    return attr ? base.replace(/"/g, '&quot;') : base;
  };

  class MiniNode {
    readonly nodeType: number;
    parentNode: MiniElement | null = null;
    constructor(nodeType: number) { this.nodeType = nodeType; }
  }

  class MiniText extends MiniNode {
    data: string;
    constructor(data = '') { super(3); this.data = data; }
    get textContent(): string { return this.data; }
    set textContent(v: string) { this.data = String(v); }
  }

  const elements = new Map<string, MiniElement>();
  const matchesMiniSel = (el: MiniElement, sel: string): boolean => {
    if (sel.startsWith('.')) return el.classList.contains(sel.slice(1));
    const dot = sel.indexOf('.');
    if (dot > 0) return el.tagName === sel.slice(0, dot).toUpperCase() && el.classList.contains(sel.slice(dot + 1));
    return el.tagName === sel.toUpperCase();
  };

  const parseFragment = (rawHtml: string): MiniNode[] => {
    const roots: MiniNode[] = [];
    const stack: MiniElement[] = [];
    const pushNode = (n: MiniNode): void => {
      const parent = stack.at(-1);
      if (parent) parent.appendChild(n);
      else roots.push(n);
    };
    const tagRe = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g;
    let lastIdx = 0;
    let m: RegExpExecArray | null;
    while ((m = tagRe.exec(rawHtml)) !== null) {
      if (m.index > lastIdx) pushNode(new MiniText(decodeEnt(rawHtml.slice(lastIdx, m.index))));
      lastIdx = tagRe.lastIndex;
      const tag = m[2]!.toUpperCase();
      if (m[1] === '/') {
        for (let i = stack.length - 1; i >= 0; i -= 1) {
          if (stack[i]!.tagName === tag) { stack.length = i; break; }
        }
        continue;
      }
      const el = new MiniElement('', tag);
      const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:="([^"]*)")?/g;
      let am: RegExpExecArray | null;
      while ((am = attrRe.exec(m[3] ?? '')) !== null) {
        el.setAttribute(am[1]!, am[2] !== undefined ? decodeEnt(am[2]) : '');
      }
      pushNode(el);
      if (!VOID_TAGS.has(tag) && !(m[3] ?? '').trimEnd().endsWith('/')) stack.push(el);
    }
    if (lastIdx < rawHtml.length) pushNode(new MiniText(decodeEnt(rawHtml.slice(lastIdx))));
    return roots;
  };

  class MiniElement extends MiniNode {
    readonly tagName: string;
    id: string;
    style: Record<string, string> = {};
    value = '';
    hidden = false;
    disabled = false;
    scrollTop = 0;
    scrollHeight = 0;
    clientHeight = 300;
    childNodes: MiniNode[] = [];
    innerHtmlWrites = 0;
    private attrs = new Map<string, string>();

    constructor(id = '', tagName = 'DIV') {
      super(1);
      this.id = id;
      this.tagName = tagName;
      if (id) { this.attrs.set('id', id); elements.set(id, this); }
    }
    get className(): string { return this.attrs.get('class') ?? ''; }
    set className(v: string) { this.attrs.set('class', String(v)); }
    get classList() {
      return {
        contains: (c: string) => this.className.split(/\s+/).filter(Boolean).includes(c),
        add: (c: string) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); s.add(c); this.className = [...s].join(' '); },
        remove: (c: string) => { this.className = this.className.split(/\s+/).filter((x) => x && x !== c).join(' '); },
      };
    }
    get attributes(): Array<{ name: string; value: string }> {
      return [...this.attrs.entries()].map(([name, value]) => ({ name, value }));
    }
    get children(): MiniElement[] { return this.childNodes.filter((n): n is MiniElement => n instanceof MiniElement); }
    get firstChild(): MiniNode | null { return this.childNodes[0] ?? null; }
    get firstElementChild(): MiniElement | null { return this.children[0] ?? null; }
    get lastElementChild(): MiniElement | null { const c = this.children; return c.at(-1) ?? null; }
    get innerHTML(): string {
      return this.childNodes.map((n) => (n instanceof MiniText ? encodeEnt(n.data) : (n as MiniElement).outerHTML)).join('');
    }
    set innerHTML(raw: string) {
      this.innerHtmlWrites += 1;
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      for (const n of parseFragment(String(raw))) this.appendChild(n);
    }
    get outerHTML(): string {
      const attrs = [...this.attrs.entries()].map(([k, v]) => (v === '' ? k : `${k}="${encodeEnt(v, true)}"`)).join(' ');
      const t = this.tagName.toLowerCase();
      return `<${t}${attrs ? ` ${attrs}` : ''}>${VOID_TAGS.has(this.tagName) ? '' : `${this.innerHTML}</${t}>`}`;
    }
    get textContent(): string { return this.childNodes.map((n) => (n instanceof MiniText ? n.data : (n as MiniElement).textContent)).join(''); }
    set textContent(v: string) {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [new MiniText(String(v))];
      this.childNodes[0]!.parentNode = this;
    }
    appendChild<T extends MiniNode>(node: T): T {
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      this.childNodes.push(node);
      return node;
    }
    insertBefore<T extends MiniNode>(node: T, ref: MiniNode | null): T {
      if (!ref) return this.appendChild(node);
      if (node.parentNode) node.parentNode.removeChild(node);
      const idx = this.childNodes.indexOf(ref);
      if (idx < 0) return this.appendChild(node);
      node.parentNode = this;
      this.childNodes.splice(idx, 0, node);
      return node;
    }
    removeChild<T extends MiniNode>(node: T): T {
      const idx = this.childNodes.indexOf(node);
      if (idx >= 0) { this.childNodes.splice(idx, 1); node.parentNode = null; }
      return node;
    }
    replaceChild<T extends MiniNode>(next: MiniNode, oldNode: T): T {
      const idx = this.childNodes.indexOf(oldNode);
      if (idx >= 0) {
        if (next.parentNode) next.parentNode.removeChild(next);
        next.parentNode = this;
        oldNode.parentNode = null;
        this.childNodes.splice(idx, 1, next);
      }
      return oldNode;
    }
    setAttribute(k: string, v: string): void {
      this.attrs.set(k, String(v));
      if (k === 'id' && v) { this.id = String(v); elements.set(this.id, this); }
      if (k === 'hidden') this.hidden = true;
    }
    getAttribute(k: string): string | null { return this.attrs.get(k) ?? null; }
    hasAttribute(k: string): boolean { return this.attrs.has(k); }
    removeAttribute(k: string): void { this.attrs.delete(k); if (k === 'hidden') this.hidden = false; }
    contains(other: unknown): boolean {
      return other === this || this.childNodes.some((c) => c === other || (c instanceof MiniElement && c.contains(other)));
    }
    querySelectorAll(sel: string): MiniElement[] {
      const out: MiniElement[] = [];
      const walk = (el: MiniElement): void => {
        for (const c of el.children) { if (matchesMiniSel(c, sel)) out.push(c); walk(c); }
      };
      walk(this);
      return out;
    }
    querySelector(sel: string): MiniElement | null { return this.querySelectorAll(sel)[0] ?? null; }
    addEventListener(): void {}
    focus(): void {}
  }

  const getEl = (id: string): MiniElement => elements.get(id) ?? new MiniElement(id, id === 'promptInput' ? 'TEXTAREA' : 'DIV');
  for (const id of ['monitorHost', 'sidebarBackdrop', 'sidebarCloseBtn', 'monHeart', 'monHeartLink', 'monSummaryRow', 'monHistoryWrap']) {
    getEl(id).hidden = true;
  }
  getEl('stopBtn').style['display'] = 'none';
  getEl('monitorHost').appendChild(getEl('monitor'));
  getEl('monitor').appendChild(getEl('monDot'));
  getEl('monitor').appendChild(getEl('monBadge'));
  getEl('monitor').appendChild(getEl('monSummaryRow'));
  getEl('monitor').appendChild(getEl('monHistoryWrap'));
  getEl('monSummaryRow').appendChild(getEl('monToggle'));
  getEl('monHistoryWrap').appendChild(getEl('monSteps'));

  let nowMs = Date.parse('2026-11-21T12:00:00Z');
  const FakeDate = Object.assign(function FakeDateImpl() { return new Date(nowMs); }, {
    now: () => nowMs,
    parse: Date.parse,
    UTC: Date.UTC,
  });
  const intervalMap = new Map<number, () => void>();
  let nextTimer = 1;
  let onMessageCb: ((ev: { data: unknown }) => void) | undefined;

  new Function(
    'acquireVsCodeApi', 'document', 'window', 'getComputedStyle', 'requestAnimationFrame', 'Date', 'setInterval', 'clearInterval',
    script,
  )(
    () => ({ postMessage: () => {} }),
    { getElementById: getEl, addEventListener: () => {}, createElement: (tag: string) => new MiniElement('', tag.toUpperCase()) },
    { addEventListener: (ev: string, cb: (e: { data: unknown }) => void) => { if (ev === 'message') onMessageCb = cb; } },
    () => ({ lineHeight: '19px', paddingTop: '0', paddingBottom: '0', borderTopWidth: '0', borderBottomWidth: '0' }),
    (cb: () => void) => { cb(); return 1; },
    FakeDate,
    (cb: () => void) => { const id = nextTimer++; intervalMap.set(id, cb); return id; },
    (id: number) => { intervalMap.delete(id); },
  );

  return {
    html,
    script,
    getEl,
    emit: (data: unknown) => onMessageCb!({ data }),
    advanceNow: (ms: number) => {
      nowMs += ms;
      for (const cb of intervalMap.values()) cb();
    },
    get nowMs() { return nowMs; },
  };
}

describe('vscode-wave-thinking-progress', () => {
  it('relays init, thinking, tool, delta, usage, and step_done progress from startAgyJsonTurn while preserving parsedJson', async () => {
    const repo = makeTempDir('crucible-json-prog-');
    const inits: Array<Extract<AgyStreamEvent, { kind: 'init' }>> = [];
    const activities: Array<Extract<AgyStreamEvent, { kind: 'tool' }>> = [];
    const progress: AgyJsonProgressEvent[] = [];
    let schemaDir = '';

    const streamLines: Array<Record<string, unknown>> = [
      { event: 'init', init: { conversation_id: 'conv-json-1', model_name: 'gemini-pro-orchestrator-neon' } },
      { event: 'step_update', step_update: { step_index: 0, step_type: 'planner_thought', state: 'RUNNING' } },
      {
        event: 'step_update',
        step_update: { step_index: 1, step_type: 'tool', state: 'RUNNING', tool_name: 'read_file', args: { Path: 'src/cli.ts' } },
      },
      {
        event: 'step_update',
        step_update: { step_index: 2, step_type: 'tool', state: 'DONE', tool_name: 'grep_search' },
      },
      { event: 'step_update', step_update: { step_index: 3, step_type: 'agent_response', text_delta: '' } },
      { event: 'step_update', step_update: { step_index: 3, step_type: 'agent_response', text_delta: '{"ok":' } },
      { event: 'step_update', step_update: { step_index: 3, step_type: 'agent_response', text_delta: 'true}' } },
      {
        event: 'step_update',
        step_update: { step_index: 3, step_type: 'agent_response', state: 'DONE', usage: { input_tokens: 120, cache_read_tokens: 30 } },
      },
      { event: 'step_update', step_update: { step_index: 4, step_type: 'agent_response', state: 'COMPLETED' } },
      {
        event: 'result',
        result: { conversation_id: 'conv-json-1', response: '{"ok":true}', structured_output: { ok: true, count: 2 } },
      },
    ];

    const res = await new Promise<{ parsedJson: unknown; conversationId: string | null; rawText: string }>((resolve, reject) => {
      startAgyJsonTurn({
        repoRoot: repo,
        model: 'gemini-pro-orchestrator-neon',
        prompt: 'analyze',
        jsonSchema: { type: 'object' },
        executablePath: 'fake-agy',
        spawnImpl: createFakeAgyJsonSpawn(streamLines, (dir) => { schemaDir = dir; }),
        onInit: (evt) => inits.push(evt),
        onActivity: (evt) => activities.push(evt),
        onProgress: (evt) => progress.push(evt),
        onDone: resolve,
        onError: (msg) => reject(new Error(msg)),
      });
    });

    expect(res).toEqual({
      parsedJson: { ok: true, count: 2 },
      conversationId: 'conv-json-1',
      rawText: '{"ok":true}',
    });
    expect(fs.existsSync(schemaDir)).toBe(false);
    expect(inits).toEqual([{ kind: 'init', conversationId: 'conv-json-1', model: 'gemini-pro-orchestrator-neon' }]);
    expect(activities.map((a) => [a.toolName, a.detail, a.state])).toEqual([
      ['read_file', 'cli.ts', 'running'],
      ['grep_search', '', 'done'],
    ]);
    expect(progress).toEqual([
      { kind: 'init', conversationId: 'conv-json-1' },
      { kind: 'thinking', conversationId: 'conv-json-1' },
      { kind: 'tool', label: 'read_file (cli.ts)', conversationId: 'conv-json-1' },
      { kind: 'tool', label: 'grep_search', conversationId: 'conv-json-1' },
      { kind: 'thinking', conversationId: 'conv-json-1' },
      { kind: 'delta', conversationId: 'conv-json-1' },
      { kind: 'delta', conversationId: 'conv-json-1' },
      { kind: 'usage', conversationId: 'conv-json-1' },
      { kind: 'step_done', conversationId: 'conv-json-1' },
    ]);
  });

  it('routes multi-line implementation messages directly to startAgyTurnFn without Wave interception and omits vibe from state', async () => {
    const repo = makeTempDir('crucible-direct-chat-');
    const posted: Array<Record<string, unknown>> = [];
    const agyCalls: StartAgyTurnParams[] = [];

    const provider = new ChatViewProvider(
      createMockVscode(repo),
      {
        notifyFn: () => {},
        importCostFn: () => {},
        runPreflight: () => ({ section: '' }),
        startAgyTurnFn: (p) => { agyCalls.push(p); return { cancel() {} }; },
      },
    );
    provider.resolveWebviewView(
      { webview: { options: {}, html: '', postMessage: async (m) => { posted.push(m as Record<string, unknown>); return true; }, onDidReceiveMessage: () => ({ dispose() {} }) }, onDidDispose: () => ({ dispose() {} }) },
      {},
      { isCancellationRequested: false },
    );

    const session = getOrCreateActiveSession(repo);
    await provider.handleMessage({
      type: 'send',
      sessionId: session.id,
      text: '1. src/a.ts を更新して実装\n2. tests/a.test.ts にテストを追加',
    });

    expect(agyCalls).toHaveLength(1);
    expect(agyCalls[0]!.prompt).toContain('1. src/a.ts を更新して実装');
    const stateMsgs = posted.filter((m) => m['type'] === 'state');
    expect(stateMsgs.length).toBeGreaterThan(0);
    for (const st of stateMsgs) {
      expect('vibe' in st).toBe(false);
    }
    provider.dispose();
  });

  it('renders accessible thinking CSS/HTML, valid strict-CSP script, XSS-safe live status updates, and stays non-quiet past 30s on heartbeats', () => {
    const h = createMiniWebviewDom('wave-thinking');
    const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(h.html)?.[1] ?? '';
    expect(csp).toBe("default-src 'none'; style-src 'nonce-wave-thinking'; script-src 'nonce-wave-thinking';");
    expect(() => new Function(h.script)).not.toThrow();

    for (const cssToken of [
      '@keyframes crucibleSpin',
      '.session-live-dot,.session-status-dot.is-running{animation:crucibleSpin .75s linear infinite}',
      '.msg.assistant > .errbox,.msg.assistant > details.steps,.msg.assistant > #monitor{order:3}',
      '.msg.assistant.pending.is-awaiting-body > .msg-body{display:none}',
      '.msg.assistant.pending.is-awaiting-body > #monitor{margin-top:2px}',
      '<div id="monitorHost" hidden aria-hidden="true">',
      '.pending-pill.is-thinking::before,.pending-pill.is-streaming::before',
      '.pending-pill.is-quiet',
      '@media (prefers-reduced-motion: reduce)',
    ]) {
      expect(h.html).toContain(cssToken);
    }
    expect(h.html).not.toContain('monThinkingDots');
    expect(h.html).not.toContain('crucibleThinkingDot');

    // Start running state with default '開始待機中...'
    h.emit({
      type: 'state',
      sessions: [{ id: 's1', title: 'Wave', turnCount: 1 }],
      activeId: 's1',
      runningIds: ['s1'],
      messages: [{ id: 'u1', role: 'user', markdown: 'build' }],
      contextTokens: 0,
      autoRotateTokens: 80000,
      running: true,
      startedAt: h.nowMs,
      lastEventAt: h.nowMs,
      statusLabel: 'Waiting to start...',
      activities: [],
      streamBlocks: [],
      streamHtml: '',
    });

    const tl = h.getEl('timeline');
    const pendingCard = tl.lastElementChild!;
    const pill = pendingCard.querySelector('.pending-pill')!;
    const streamBody = pendingCard.children[1]!;
    expect(pendingCard.classList.contains('is-awaiting-body')).toBe(true);
    expect(streamBody.textContent).toBe('');
    expect(streamBody.querySelector('.pending-placeholder')).toBeNull();
    expect(h.getEl('monitor').parentNode).toBe(pendingCard);
    expect(h.getEl('monBadge').textContent).toBe('Waiting to start...');
    expect(pill.className).toBe('pending-pill is-thinking');
    expect(pill.textContent).toBe('Thinking');

    // Subsequent status updates update #monBadge in-place (no streamBody innerHTML rewrite) and escape XSS payloads
    streamBody.innerHtmlWrites = 0;
    h.emit({
      type: 'status',
      sessionId: 's1',
      label: 'Wave 実行計画を作成中 (Pass 1) <img src=x onerror=alert(1)>',
      startedAt: h.nowMs,
      lastEventAt: h.nowMs,
      activities: [],
    });
    expect(streamBody.innerHtmlWrites).toBe(0);
    expect(streamBody.textContent).toBe('');
    expect(h.getEl('monBadge').textContent).toBe('Wave 実行計画を作成中 (Pass 1) <img src=x onerror=alert(1)>');
    expect(h.getEl('monitor').querySelectorAll('img')).toHaveLength(0);
    expect(pill.textContent).toBe('Planning');

    // Keep emitting heartbeats past 30s (e.g., 45s total): monitor MUST NOT show quiet warning
    for (let i = 0; i < 9; i += 1) {
      h.advanceNow(5_000);
      h.emit({
        type: 'status',
        sessionId: 's1',
        label: 'Wave 実行計画を作成中 (Pass 1: 要件分析・タスク分解)...',
        startedAt: h.nowMs - (i + 1) * 5_000,
        lastEventAt: h.nowMs,
        activities: [],
      });
    }
    expect(h.getEl('monHeart').hidden).toBe(true);
    expect(h.getEl('monDot').className).toBe('mon-dot');
    expect(h.getEl('monitor').className).toBe('active');
    expect(h.getEl('monHeartText').textContent).toBe('');
    expect(pill.className).toBe('pending-pill is-thinking');

    // First streamed text clears is-awaiting-body and transitions pill to '受信中'
    h.emit({
      type: 'streamDelta',
      sessionId: 's1',
      delta: '計画を作成しました。',
      blocks: ['<p>計画を作成しました。</p>'],
      html: '<p>計画を作成しました。</p>',
    });
    expect(pendingCard.classList.contains('is-awaiting-body')).toBe(false);
    expect(pill.textContent).toBe('Receiving');
    expect(pill.className).toBe('pending-pill is-streaming');

    // Completion parks #monitor cleanly into #monitorHost, and runningBadge:'cli' shows '実行中' before body arrives
    h.emit({
      type: 'state',
      sessions: [{ id: 's1', title: 'Wave', turnCount: 1 }],
      activeId: 's1',
      runningIds: [],
      messages: [{ id: 'u1', role: 'user', markdown: 'build' }, { id: 'a1', role: 'assistant', markdown: '完了', html: '<p>完了</p>' }],
      contextTokens: 0,
      autoRotateTokens: 80000,
      running: false,
    });
    expect(h.getEl('monitor').parentNode).toBe(h.getEl('monitorHost'));

    h.emit({
      type: 'state',
      sessions: [{ id: 's1', title: 'Wave', turnCount: 2 }],
      activeId: 's1',
      runningIds: ['s1'],
      messages: [{ id: 'u1', role: 'user', markdown: 'build' }],
      contextTokens: 0,
      autoRotateTokens: 80000,
      running: true,
      runningBadge: 'cli',
      startedAt: h.nowMs,
      lastEventAt: h.nowMs,
      statusLabel: 'crucible verify を実行中...',
      activities: [],
      streamBlocks: [],
      streamHtml: '',
    });
    const cliCard = tl.lastElementChild!;
    expect(cliCard.querySelector('.pending-pill')!.textContent).toBe('Running');
    expect(h.getEl('monitor').parentNode).toBe(cliCard);
  });
});
