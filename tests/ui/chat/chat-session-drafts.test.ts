import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSession,
  getSession,
  loadSessionIndex,
  setSessionDraft,
} from '../../../vscode-extension/src/chat/chat-store.js';
import { buildChatWebviewHtml, ChatViewProvider } from '../../../vscode-extension/src/chat/chat-view.js';
import type { Uri, VscodeApi, Webview, WebviewView } from '../../../vscode-extension/src/shared/vscode-api.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'crucible-chat-drafts-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFixture(root: string, relPath: string, content = 'fixture'): string {
  const abs = path.join(root, ...relPath.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return abs;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function createMockVscode(root: string | undefined, pickedPaths: string[] = []): VscodeApi {
  return {
    StatusBarAlignment: { Left: 1, Right: 2 },
    Uri: { file: (fsPath: string): Uri => ({ fsPath }) },
    window: {
      terminals: [],
      createStatusBarItem: () => ({ text: '', show() {}, dispose() {} }),
      createTerminal: (o) => ({ name: o.name, show() {}, sendText() {} }),
      showQuickPick: async () => undefined,
      showInputBox: async () => undefined,
      showInformationMessage: async () => undefined,
      showWarningMessage: async () => undefined,
      showErrorMessage: async () => undefined,
      showTextDocument: async () => undefined,
      showOpenDialog: async () => pickedPaths.map((p) => ({ fsPath: p })),
    },
    workspace: {
      workspaceFolders: root ? [{ uri: { fsPath: root }, name: path.basename(root) }] : undefined,
      getConfiguration: () => ({ get: <T>(_k: string, d?: T) => d }),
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
}

function createMockWebviewView() {
  const posted: Array<Record<string, unknown>> = [];
  const webview: Webview = {
    cspSource: 'https://file+.vscode-resource.vscode-cdn.net',
    options: {},
    html: '',
    asWebviewUri: (uri: Uri): Uri => ({
      fsPath: uri.fsPath,
      toString: () => `https://file+.vscode-resource.vscode-cdn.net/${encodeURIComponent(uri.fsPath)}`,
    }),
    postMessage: async (msg) => {
      posted.push(msg as Record<string, unknown>);
      return true;
    },
    onDidReceiveMessage: () => ({ dispose() {} }),
  };
  const view: WebviewView = {
    webview,
    visible: true,
    onDidDispose: () => ({ dispose() {} }),
  };
  return { view, webview, posted };
}

function createDraftWebviewHarness() {
  const html = buildChatWebviewHtml('nonce-drafts', 'https://file+.vscode-resource.vscode-cdn.net');
  const scriptMatch = /<script nonce="nonce-drafts">([\s\S]*?)<\/script>/.exec(html);
  if (!scriptMatch?.[1]) throw new Error('Webview script missing');

  const elements = new Map<string, MiniEl>();
  let activeEl: MiniEl | null = null;
  let nextTimerId = 1;
  const timers = new Map<number, { cb: () => void; delay: number }>();
  const winListeners = new Map<string, Array<(ev: unknown) => void>>();
  const docListeners = new Map<string, Array<(ev: unknown) => void>>();
  const pendingFileReaders: Array<{ finish: (dataUrl: string) => void }> = [];
  const posted: Array<Record<string, unknown>> = [];

  class MiniEl {
    style: Record<string, string> = {};
    value = '';
    hidden = false;
    disabled = false;
    open = false;
    scrollTop = 0;
    clientHeight = 300;
    selectionStart = 0;
    selectionEnd = 0;
    private _innerHTML = '';
    private _textContent = '';
    private attrs = new Map<string, string>();
    private listeners = new Map<string, Array<(e: unknown) => void>>();
    children: MiniEl[] = [];
    parentNode: MiniEl | null = null;

    constructor(public id = '', public readonly tagName = 'DIV') {
      if (id) {
        this.attrs.set('id', id);
        elements.set(id, this);
      }
    }
    get scrollHeight(): number {
      return this.id === 'promptInput' ? Math.max(29, this.value.split('\n').length * 19 + 10) : 400;
    }
    get className(): string { return this.attrs.get('class') ?? ''; }
    set className(v: string) { if (v) this.attrs.set('class', v); else this.attrs.delete('class'); }
    get classList() {
      const set = () => new Set(this.className.split(/\s+/).filter(Boolean));
      return {
        add: (c: string) => { const s = set(); s.add(c); this.className = [...s].join(' '); },
        remove: (c: string) => { const s = set(); s.delete(c); this.className = [...s].join(' '); },
        contains: (c: string) => set().has(c),
      };
    }
    get innerHTML(): string { return this._innerHTML; }
    set innerHTML(v: string) { this._innerHTML = v; }
    get textContent(): string { return this._textContent; }
    set textContent(v: string) { this._textContent = String(v); }
    setAttribute(k: string, v: string): void { this.attrs.set(k, String(v)); }
    getAttribute(k: string): string | null { return this.attrs.get(k) ?? null; }
    hasAttribute(k: string): boolean { return this.attrs.has(k); }
    appendChild<T extends MiniEl>(node: T): T { node.parentNode = this; this.children.push(node); return node; }
    removeChild<T extends MiniEl>(node: T): T {
      const idx = this.children.indexOf(node);
      if (idx >= 0) this.children.splice(idx, 1);
      node.parentNode = null;
      return node;
    }
    get firstChild(): MiniEl | null { return this.children[0] ?? null; }
    contains(other: unknown): boolean { return other === this || this.children.some((c) => c.contains(other)); }
    closest(sel?: string): MiniEl | null {
      if (sel === 'button.chip-rm' && this.tagName === 'BUTTON' && this.classList.contains('chip-rm')) return this;
      return null;
    }
    querySelectorAll(): MiniEl[] { return []; }
    addEventListener(ev: string, cb: (e: unknown) => void): void {
      const arr = this.listeners.get(ev) ?? [];
      arr.push(cb);
      this.listeners.set(ev, arr);
    }
    dispatch(ev: string, extra: Record<string, unknown> = {}): void {
      const eventObj = { type: ev, target: this, preventDefault() {}, stopPropagation() {}, ...extra };
      for (const cb of this.listeners.get(ev) ?? []) cb(eventObj);
    }
    focus(): void { activeEl = this; }
    setSelectionRange(start: number, end: number): void { this.selectionStart = start; this.selectionEnd = end; }
  }

  const getEl = (id: string): MiniEl =>
    elements.get(id) ?? new MiniEl(id, id === 'promptInput' ? 'TEXTAREA' : id === 'sessionList' ? 'UL' : 'DIV');
  const makeChipRmBtn = (idx: number): MiniEl => {
    const btn = new MiniEl('', 'BUTTON');
    btn.className = 'chip-rm';
    btn.setAttribute('data-idx', String(idx));
    return btn;
  };

  class FakeFileReader {
    result: string | null = null;
    onload: (() => void) | null = null;
    readAsDataURL(): void {
      pendingFileReaders.push({
        finish: (dataUrl: string) => {
          this.result = dataUrl;
          this.onload?.();
        },
      });
    }
  }

  const mockWin = {
    innerWidth: 700,
    addEventListener: (ev: string, cb: (e: unknown) => void) => {
      const arr = winListeners.get(ev) ?? [];
      arr.push(cb);
      winListeners.set(ev, arr);
    },
  };
  const mockDoc = {
    get activeElement() { return activeEl; },
    getElementById: getEl,
    addEventListener: (ev: string, cb: (e: unknown) => void) => {
      const arr = docListeners.get(ev) ?? [];
      arr.push(cb);
      docListeners.set(ev, arr);
    },
    createElement: (tag: string) => new MiniEl('', tag.toUpperCase()),
  };

  const run = new Function(
    'acquireVsCodeApi', 'document', 'window', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame',
    'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'FileReader',
    scriptMatch[1],
  ) as (...args: unknown[]) => void;

  run(
    () => ({ postMessage: (m: Record<string, unknown>) => posted.push(m) }),
    mockDoc,
    mockWin,
    () => ({ lineHeight: '19px', paddingTop: '0', paddingBottom: '0', borderTopWidth: '0', borderBottomWidth: '0' }),
    (cb: () => void) => { cb(); return 1; },
    () => {},
    () => 1,
    () => {},
    (cb: () => void, delay = 0) => {
      const id = nextTimerId++;
      timers.set(id, { cb, delay });
      return id;
    },
    (id: number) => { timers.delete(id); },
    FakeFileReader,
  );

  return {
    getEl,
    makeChipRmBtn,
    posted,
    timers,
    pendingFileReaders,
    emitMessage: (data: unknown) => {
      for (const cb of winListeners.get('message') ?? []) cb({ data });
    },
    fireWindow: (ev: string) => {
      for (const cb of winListeners.get(ev) ?? []) cb({ type: ev });
    },
    fireDoc: (ev: string, payload: Record<string, unknown>) => {
      for (const cb of docListeners.get(ev) ?? []) cb({ type: ev, preventDefault() {}, stopPropagation() {}, ...payload });
    },
    flushTimers: (delayFilter?: number) => {
      for (const [id, entry] of [...timers.entries()]) {
        if (delayFilter === undefined || entry.delay === delayFilter) {
          timers.delete(id);
          entry.cb();
        }
      }
    },
  };
}

const makeSessions = (...ids: string[]) =>
  ids.map((id, i) => ({
    id,
    title: `Session ${id}`,
    displayTitle: `Session ${id}`,
    preview: '',
    previewKind: 'empty',
    searchText: '',
    messageCount: 0,
    turnCount: 0,
    updatedAt: `2026-11-22T12:0${i}:00Z`,
    lastActivityAt: `2026-11-22T12:0${i}:00Z`,
  }));

it('keeps scope requests in their originating chat and sends only the selected ID for review', () => {
  const h = createDraftWebviewHarness();
  const state = { type: 'state', sessions: makeSessions('A', 'B'), runningIds: [], running: false, messages: [] };
  h.emitMessage({ ...state, activeId: 'A' });
  h.emitMessage({ type: 'scopeChanges', sessionId: 'A', rows: [
    {id: 'sc_a', paths: ['file.ts'], domain: 'app', slugs: ['task-a'], reason: '<img>'}
  ] });
  const card = h.getEl('scopeChanges');
  expect(card.innerHTML).toContain('file.ts');
  expect(card.innerHTML).not.toContain('<img>');
  const target = h.getEl('mockButton');
  target.setAttribute('data-scope-id', 'sc_a');
  card.dispatch('click', { target });
  expect(h.posted.at(-1)).toEqual({type:'reviewScopeChange', id:'sc_a', sessionId:'A', reject:false});
  h.emitMessage({ ...state, activeId: 'B' });
  expect(card.hidden).toBe(true);
  card.dispatch('click', { target });
  expect(h.posted.filter(m => m['type'] === 'reviewScopeChange')).toHaveLength(1);
});

describe('chat-session-drafts', () => {
  it('persists, normalizes, deduplicates, and clears per-session drafts in chat-store without touching index.json or updatedAt', () => {
    const repo = makeTempDir();
    const s1 = createSession(repo, 'Session One');
    const s2 = createSession(repo, 'Session Two');
    const idxFile = path.join(repo, '.crucible-runtime', 'chat-sessions', 'index.json');
    const s1File = path.join(repo, '.crucible-runtime', 'chat-sessions', `${s1.id}.json`);
    const idxBefore = fs.readFileSync(idxFile, 'utf8');
    const orderBefore = loadSessionIndex(repo).sessions.map((s) => s.id);
    const past = new Date('2025-01-01T00:00:00Z');
    fs.utimesSync(idxFile, past, past);
    const idxMtimeBefore = fs.statSync(idxFile).mtimeMs;

    const rawDraft = {
      text: '  leading\n\tmiddle\n\ntrailing  ',
      attachments: [
        { path: ' shots/a.png ', label: ' a.png ', isImage: true, previewUri: 'https://strip.me/a.png' },
        { path: 'shots/a.png', label: 'dup.png', isImage: true },
        { path: 'clips/b.mp4', label: 'b.mp4', isImage: false, isVideo: true },
        { path: 'bad', label: 'bad', isImage: 'nope' },
        { path: '', label: 'empty', isImage: false },
      ] as unknown as Array<{ path: string; label: string; isImage: boolean; isVideo?: boolean }>,
    };

    const updated = setSessionDraft(repo, s1.id, rawDraft);
    expect(updated?.updatedAt).toBe(s1.updatedAt);
    expect(updated?.draft).toEqual({
      text: '  leading\n\tmiddle\n\ntrailing  ',
      attachments: [
        { path: 'shots/a.png', label: 'a.png', isImage: true },
        { path: 'clips/b.mp4', label: 'b.mp4', isImage: false, isVideo: true },
      ],
    });
    expect(getSession(repo, s1.id)?.draft).toEqual(updated?.draft);
    expect(fs.readFileSync(idxFile, 'utf8')).toBe(idxBefore);
    expect(fs.statSync(idxFile).mtimeMs).toBe(idxMtimeBefore);
    expect(loadSessionIndex(repo).sessions.map((s) => s.id)).toEqual(orderBefore);

    // No-op write skipped when normalized draft is identical
    fs.utimesSync(s1File, past, past);
    const s1MtimeBefore = fs.statSync(s1File).mtimeMs;
    setSessionDraft(repo, s1.id, {
      text: '  leading\n\tmiddle\n\ntrailing  ',
      attachments: [
        { path: 'shots/a.png', label: 'a.png', isImage: true },
        { path: 'clips/b.mp4', label: 'b.mp4', isImage: false, isVideo: true },
      ],
    });
    expect(fs.statSync(s1File).mtimeMs).toBe(s1MtimeBefore);

    // 200k character cap
    const capped = setSessionDraft(repo, s1.id, { text: 'x'.repeat(200_050) });
    expect(capped?.draft?.text).toHaveLength(200_000);

    // Empty draft removes field cleanly
    const cleared = setSessionDraft(repo, s1.id, { text: '', attachments: [] });
    expect(cleared?.draft).toBeUndefined();
    expect('draft' in (getSession(repo, s1.id) ?? {})).toBe(false);
    expect(getSession(repo, s2.id)?.draft).toBeUndefined();

    // Missing session returns null silently without creating a file
    expect(setSessionDraft(repo, 's-missing', { text: 'orphan' })).toBeNull();
    expect(fs.existsSync(path.join(repo, '.crucible-runtime', 'chat-sessions', 's-missing.json'))).toBe(false);
  });

  it('syncs saveDraft, enriched postState drafts, send clearing, sessionId attachment routing, and deleteSession in ChatViewProvider', async () => {
    const repo = makeTempDir();
    const imgPath = writeFixture(repo, 'assets/shot.png', 'png');
    const vidPath = writeFixture(repo, 'assets/demo.mp4', 'mp4');
    const s1 = createSession(repo, 'One');
    const s2 = createSession(repo, 'Two');

    // No-workspace postState emits empty draft
    const noWsView = createMockWebviewView();
    const noWsProvider = new ChatViewProvider(createMockVscode(undefined), { notifyFn: () => {}, importCostFn: () => {} });
    noWsProvider.resolveWebviewView(noWsView.view, {}, { isCancellationRequested: false });
    await noWsProvider.handleMessage({ type: 'ready' });
    expect(noWsView.posted.at(-1)?.['draft']).toEqual({ text: '', attachments: [] });

    const provider = new ChatViewProvider(createMockVscode(repo, [imgPath]), {
      notifyFn: () => {},
      importCostFn: () => {},
      startAgyTurnFn: (p) => {
        p.onDone?.({ kind: 'result', conversationId: 'conv-1', response: 'Done', isError: false });
        return { cancel() {} };
      },
    });
    const mockView = createMockWebviewView();
    provider.resolveWebviewView(mockView.view, {}, { isCancellationRequested: false });
    await provider.handleMessage({ type: 'ready' });
    mockView.posted.length = 0;

    // saveDraft persists without calling postState()
    await provider.handleMessage({
      type: 'saveDraft',
      sessionId: s1.id,
      text: '  draft for s1\n',
      attachments: [
        { path: 'assets/shot.png', label: 'shot.png', isImage: true },
        { path: 'assets/demo.mp4', label: 'demo.mp4', isImage: false, isVideo: true },
      ],
    });
    expect(mockView.posted).toEqual([]);
    expect(getSession(repo, s1.id)?.draft).toEqual({
      text: '  draft for s1\n',
      attachments: [
        { path: 'assets/shot.png', label: 'shot.png', isImage: true },
        { path: 'assets/demo.mp4', label: 'demo.mp4', isImage: false, isVideo: true },
      ],
    });

    // postState emits draft with enriched previewUri
    await provider.handleMessage({ type: 'switchSession', sessionId: s1.id });
    const s1State = mockView.posted.at(-1) as { draft: { text: string; attachments: Array<Record<string, unknown>> } };
    expect(s1State.draft.text).toBe('  draft for s1\n');
    expect(s1State.draft.attachments[0]?.['previewUri']).toBe(`https://file+.vscode-resource.vscode-cdn.net/${encodeURIComponent(imgPath)}`);
    expect(s1State.draft.attachments[1]?.['previewUri']).toBe(`https://file+.vscode-resource.vscode-cdn.net/${encodeURIComponent(vidPath)}`);

    // pickFiles, attachUris, attachInlineFile echo sessionId when supplied and omit key when absent
    await provider.handleMessage({ type: 'pickFiles', sessionId: s1.id });
    expect(mockView.posted.at(-1)).toMatchObject({ type: 'attachmentsAdded', sessionId: s1.id });
    await provider.handleMessage({ type: 'pickFiles' });
    expect('sessionId' in (mockView.posted.at(-1) ?? {})).toBe(false);

    await provider.handleMessage({ type: 'attachUris', uris: [pathToFileURL(vidPath).href], sessionId: s1.id });
    expect(mockView.posted.at(-1)).toMatchObject({ type: 'attachmentsAdded', sessionId: s1.id });
    await provider.handleMessage({ type: 'attachUris', uris: [pathToFileURL(vidPath).href] });
    expect('sessionId' in (mockView.posted.at(-1) ?? {})).toBe(false);

    const tinyB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]).toString('base64');
    await provider.handleMessage({ type: 'attachInlineFile', name: 'clip.png', mimeType: 'image/png', dataUrl: `data:image/png;base64,${tinyB64}`, sessionId: s1.id });
    expect(mockView.posted.at(-1)).toMatchObject({ type: 'attachmentsAdded', sessionId: s1.id });
    await provider.handleMessage({ type: 'attachInlineFile', name: 'clip2.png', mimeType: 'image/png', dataUrl: `data:image/png;base64,${tinyB64}` });
    expect('sessionId' in (mockView.posted.at(-1) ?? {})).toBe(false);

    // Sending clears persisted draft before postState
    await provider.handleMessage({ type: 'send', sessionId: s1.id, text: 'submit now', attachments: [] });
    expect(getSession(repo, s1.id)?.draft).toBeUndefined();
    const afterSendState = mockView.posted.filter((m) => m['type'] === 'state').at(-1);
    expect(afterSendState?.['draft']).toEqual({ text: '', attachments: [] });

    // Deleting session removes its persisted draft
    await provider.handleMessage({ type: 'saveDraft', sessionId: s2.id, text: 'doomed draft', attachments: [] });
    expect(getSession(repo, s2.id)?.draft?.text).toBe('doomed draft');
    await provider.handleMessage({ type: 'deleteSession', sessionId: s2.id });
    expect(getSession(repo, s2.id)).toBeNull();
  });

  it('isolates drafts per session in the Webview script across switches, same-session refreshes, reloads, async attachments, running state, deletion, and unload', () => {
    const sessionsAB = makeSessions('A', 'B');
    const h = createDraftWebviewHarness();
    const inp = h.getEl('promptInput');
    const bar = h.getEl('attachBar');
    const slashMenu = h.getEl('slashMenu');

    // 1. Hydrate session A from msg.draft on reload
    h.emitMessage({
      type: 'state',
      sessions: sessionsAB,
      activeId: 'A',
      runningIds: [],
      messages: [],
      running: false,
      draft: {
        text: 'Reloaded draft A',
        attachments: [{ path: 'a.png', label: 'a.png', isImage: true, previewUri: 'vscode-webview://ws/a.png' }],
      },
    });
    expect(inp.value).toBe('Reloaded draft A');
    expect(bar.innerHTML).toContain('a.png');
    h.posted.length = 0;

    // 2. Edit A (open slash menu too), debounce saves A, switch A -> B isolates composer & closes slash menu
    inp.value = '/ov';
    inp.dispatch('input');
    expect(slashMenu.classList.contains('open')).toBe(true);
    h.flushTimers(350);
    expect(h.posted).toEqual([{
      type: 'saveDraft',
      sessionId: 'A',
      text: '/ov',
      attachments: [{ path: 'a.png', label: 'a.png', isImage: true }],
    }]);
    h.posted.length = 0;

    // Continue editing A without waiting for debounce, then switch to B -> flushes saveDraft before state swap
    inp.value = 'Draft A unsent';
    inp.dispatch('input');
    h.emitMessage({ type: 'state', sessions: sessionsAB, activeId: 'B', runningIds: [], messages: [], running: false, draft: { text: '', attachments: [] } });
    expect(inp.value).toBe('');
    expect(bar.innerHTML).toBe('');
    expect(slashMenu.classList.contains('open')).toBe(false);
    expect(h.posted.some((m) => m['type'] === 'saveDraft' && m['sessionId'] === 'A' && m['text'] === 'Draft A unsent')).toBe(true);
    h.posted.length = 0;

    // 3. Same-session state update while typing in B must never overwrite composer
    inp.value = 'Typing in B';
    inp.dispatch('input');
    h.emitMessage({
      type: 'state',
      sessions: sessionsAB,
      activeId: 'B',
      runningIds: [],
      messages: [{ id: 'm1', role: 'assistant', markdown: 'bg update', html: '<p>bg update</p>' }],
      running: false,
      draft: { text: 'stale server draft', attachments: [] },
    });
    expect(inp.value).toBe('Typing in B');

    // 4. Late attachmentsAdded targeted at A while viewing B updates A's draft without touching B's attachBar
    h.emitMessage({
      type: 'attachmentsAdded',
      sessionId: 'A',
      attachments: [{ path: 'late.mp4', label: 'late.mp4', isImage: false, isVideo: true, previewUri: 'vscode-webview://ws/late.mp4' }],
    });
    expect(bar.innerHTML).toBe('');
    expect(h.posted.some((m) => m['type'] === 'saveDraft' && m['sessionId'] === 'A' && Array.isArray(m['attachments']) && m['attachments'].length === 2)).toBe(true);
    h.posted.length = 0;

    // 5. Switch B -> A restores A's unsent draft and merged attachments
    h.emitMessage({ type: 'state', sessions: sessionsAB, activeId: 'A', runningIds: [], messages: [], running: false, draft: { text: '', attachments: [] } });
    expect(inp.value).toBe('Draft A unsent');
    expect(bar.innerHTML).toContain('a.png');
    expect(bar.innerHTML).toContain('late.mp4');

    // 6. Send in A clears A + cancels timer, leaves B intact
    inp.value = 'Ready to send A';
    inp.dispatch('input');
    expect(h.timers.size).toBeGreaterThan(0);
    h.posted.length = 0;
    h.getEl('sendBtn').dispatch('click');
    expect(inp.value).toBe('');
    expect(bar.innerHTML).toBe('');
    expect(h.posted.at(-1)).toMatchObject({ type: 'send', sessionId: 'A', text: 'Ready to send A' });
    h.flushTimers(350);
    expect(h.posted.some((m) => m['type'] === 'saveDraft' && m['sessionId'] === 'A')).toBe(false);

    h.emitMessage({ type: 'state', sessions: sessionsAB, activeId: 'B', runningIds: [], messages: [], running: false, draft: { text: '', attachments: [] } });
    expect(inp.value).toBe('Typing in B');
    expect(bar.innerHTML).toBe('');

    // 7. Typing while running=true survives switching away and back
    h.emitMessage({ type: 'state', sessions: sessionsAB, activeId: 'B', runningIds: ['B'], messages: [], running: true });
    inp.value = 'Next follow-up while running';
    inp.dispatch('input');
    h.emitMessage({ type: 'state', sessions: sessionsAB, activeId: 'A', runningIds: ['B'], messages: [], running: false });
    expect(inp.value).toBe('');
    h.emitMessage({ type: 'state', sessions: sessionsAB, activeId: 'B', runningIds: ['B'], messages: [], running: true });
    expect(inp.value).toBe('Next follow-up while running');

    // 8. Async FileReader started in B captures sessionId 'B' even if user switches to A before onload fires
    h.fireDoc('drop', {
      dataTransfer: {
        getData: () => '',
        files: [{ name: 'clip.png', type: 'image/png', size: 128 }],
      },
    });
    h.emitMessage({ type: 'state', sessions: sessionsAB, activeId: 'A', runningIds: [], messages: [], running: false });
    h.posted.length = 0;
    h.pendingFileReaders.pop()!.finish('data:image/png;base64,abc');
    expect(h.posted.at(-1)).toMatchObject({ type: 'attachInlineFile', sessionId: 'B', name: 'clip.png' });

    // 9. Deleting active session A drops A's draft without leaking into fallback B (Wait: B had its own draft, test deleting C with draft -> fallback B keeps B's draft, or empty C -> empty D)
    const sessionsBC = makeSessions('B', 'C');
    h.emitMessage({ type: 'state', sessions: sessionsBC, activeId: 'C', runningIds: [], messages: [], running: false, draft: { text: '', attachments: [] } });
    inp.value = 'Should not leak from C';
    inp.dispatch('input');
    h.posted.length = 0;
    // Delete C -> server returns state with sessions=[D], activeId='D'
    h.emitMessage({ type: 'state', sessions: makeSessions('D'), activeId: 'D', runningIds: [], messages: [], running: false, draft: { text: '', attachments: [] } });
    expect(inp.value).toBe('');
    expect(h.posted.some((m) => m['type'] === 'saveDraft' && m['sessionId'] === 'C')).toBe(false);

    // 10. ArrowUp history recall, chip-rm attachment removal, untouched vs dirty newSession flush, and beforeunload/pagehide
    const sessionsDE = makeSessions('D', 'E');
    h.emitMessage({
      type: 'state',
      sessions: sessionsDE,
      activeId: 'D',
      runningIds: [],
      messages: [{ id: 'u1', role: 'user', markdown: 'recalled history prompt', html: '<p>recalled</p>' }],
      running: false,
      draft: { text: '', attachments: [] },
    });
    // Untouched newSession posts only newSession (no saveDraft)
    h.posted.length = 0;
    h.getEl('topbarNewBtn').dispatch('click');
    expect(h.posted).toEqual([{ type: 'newSession' }]);

    // ArrowUp recalls prompt + chip-rm removes attachment -> both sync across switch and flush before newSession
    h.emitMessage({
      type: 'attachmentsAdded',
      sessionId: 'D',
      attachments: [
        { path: 'keep.png', label: 'keep.png', isImage: true },
        { path: 'drop.png', label: 'drop.png', isImage: true },
      ],
    });
    bar.dispatch('click', { target: h.makeChipRmBtn(1) });
    inp.dispatch('keydown', { key: 'ArrowUp' });
    expect(inp.value).toBe('recalled history prompt');
    h.emitMessage({ type: 'state', sessions: sessionsDE, activeId: 'E', runningIds: [], messages: [], running: false, draft: { text: '', attachments: [] } });
    h.emitMessage({ type: 'state', sessions: sessionsDE, activeId: 'D', runningIds: [], messages: [], running: false, draft: { text: '', attachments: [] } });
    expect(inp.value).toBe('recalled history prompt');
    expect(bar.innerHTML).toContain('keep.png');
    expect(bar.innerHTML).not.toContain('drop.png');

    inp.value = 'Dirty before newSession';
    inp.dispatch('input');
    h.posted.length = 0;
    h.getEl('topbarNewBtn').dispatch('click');
    expect(h.posted).toEqual([
      { type: 'saveDraft', sessionId: 'D', text: 'Dirty before newSession', attachments: [{ path: 'keep.png', label: 'keep.png', isImage: true }] },
      { type: 'newSession' },
    ]);

    inp.value = 'Unload draft';
    inp.dispatch('input');
    h.posted.length = 0;
    h.fireWindow('beforeunload');
    h.fireWindow('pagehide');
    const unloadSaves = h.posted.filter((m) => m['type'] === 'saveDraft' && m['sessionId'] === 'D');
    expect(unloadSaves).toEqual([
      { type: 'saveDraft', sessionId: 'D', text: 'Unload draft', attachments: [{ path: 'keep.png', label: 'keep.png', isImage: true }] },
    ]);
  });
});
