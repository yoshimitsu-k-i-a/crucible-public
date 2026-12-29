import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { validateInlineAttachmentPayload } from '../../../vscode-extension/src/chat/attachment-validation.js';
import {
  appendMessage,
  createSession,
  formatPromptWithAttachments,
  getSession,
} from '../../../vscode-extension/src/chat/chat-store.js';
import { buildChatWebviewHtml, ChatViewProvider } from '../../../vscode-extension/src/chat/chat-view.js';
import { renderMarkdown, renderMarkdownBlocks } from '../../../vscode-extension/src/shared/markdown.js';
import type { Uri, VscodeApi, Webview, WebviewView } from '../../../vscode-extension/src/shared/vscode-api.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'crucible-media-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function createTestVscode(root: string): {
  vscode: VscodeApi;
  warnings: string[];
  dialogPick: Uri[];
} {
  const warnings: string[] = [];
  const dialogPick: Uri[] = [];
  const vscode: VscodeApi = {
    StatusBarAlignment: { Left: 1, Right: 2 },
    Uri: { file: (fsPath: string): Uri => ({ fsPath }) },
    window: {
      terminals: [],
      createStatusBarItem: () => ({ text: '', show() {}, dispose() {} }),
      createTerminal: (opts) => ({ name: opts.name, show() {}, sendText() {} }),
      showQuickPick: async () => undefined,
      showInputBox: async () => undefined,
      showOpenDialog: async () => dialogPick,
      showInformationMessage: async () => undefined,
      showWarningMessage: async (msg) => { warnings.push(msg); return undefined; },
      showErrorMessage: async () => undefined,
      showTextDocument: async () => undefined,
    },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: root }, name: path.basename(root) }],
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
  return { vscode, warnings, dialogPick };
}

function createWebviewHarness(opts: { supportsDomPatch?: boolean; innerWidth?: number } = {}) {
  const html = buildChatWebviewHtml('nonce-media-test', 'https://file+.vscode-resource.vscode-cdn.net');
  const scriptMatch = /<script nonce="nonce-media-test">([\s\S]*?)<\/script>/.exec(html);
  if (!scriptMatch?.[1]) throw new Error('Webview script missing');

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
    parentNode: MiniEl | null = null;
    constructor(nodeType: number) { this.nodeType = nodeType; }
  }
  class MiniText extends MiniNode {
    data: string;
    constructor(data = '') { super(3); this.data = data; }
    get textContent(): string { return this.data; }
    set textContent(v: string) { this.data = String(v); }
    appendData(s: string): void { this.data += s; }
  }
  interface MiniEv {
    type: string;
    key?: string;
    target?: MiniEl | null;
    defaultPrevented: boolean;
    stopped: boolean;
    preventDefault(): void;
    stopPropagation(): void;
  }

  const elements = new Map<string, MiniEl>();
  let activeEl: MiniEl | null = null;

  const matchesSimpleSel = (el: MiniEl, sel: string): boolean => {
    let rest = sel.trim();
    const attrMatches: Array<[string, string | null]> = [];
    rest = rest.replace(/\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g, (_, k: string, v?: string) => {
      attrMatches.push([k, v ?? null]);
      return '';
    });
    const dotIdx = rest.indexOf('.');
    const tagPart = dotIdx >= 0 ? rest.slice(0, dotIdx) : rest;
    const clsPart = dotIdx >= 0 ? rest.slice(dotIdx + 1) : '';
    if (tagPart && el.tagName !== tagPart.toUpperCase()) return false;
    if (clsPart && !clsPart.split('.').every((c) => el.classList.contains(c))) return false;
    for (const [k, v] of attrMatches) {
      if (!el.hasAttribute(k)) return false;
      if (v !== null && el.getAttribute(k) !== v) return false;
    }
    return true;
  };

  const parseFragment = (rawHtml: string): MiniNode[] => {
    const roots: MiniNode[] = [];
    const stack: MiniEl[] = [];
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
      const isClose = m[1] === '/';
      const tag = m[2]!.toUpperCase();
      const attrRaw = m[3] ?? '';
      if (isClose) {
        for (let i = stack.length - 1; i >= 0; i -= 1) {
          if (stack[i]!.tagName === tag) { stack.length = i; break; }
        }
        continue;
      }
      const el = new MiniEl('', tag);
      const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:="([^"]*)")?/g;
      let am: RegExpExecArray | null;
      while ((am = attrRe.exec(attrRaw)) !== null) {
        el.setAttribute(am[1]!, am[2] !== undefined ? decodeEnt(am[2]) : '');
      }
      pushNode(el);
      if (!VOID_TAGS.has(tag) && !attrRaw.trimEnd().endsWith('/')) stack.push(el);
    }
    if (lastIdx < rawHtml.length) pushNode(new MiniText(decodeEnt(rawHtml.slice(lastIdx))));
    return roots;
  };

  class MiniEl extends MiniNode {
    readonly tagName: string;
    id: string;
    style: Record<string, string> = {};
    value = '';
    hidden = false;
    disabled = false;
    open = false;
    src = '';
    alt = '';
    scrollTop = 0;
    scrollHeight = 400;
    clientHeight = 300;
    pauseCount = 0;
    loadCount = 0;
    childNodes: MiniNode[] = [];
    private attrs = new Map<string, string>();
    private listeners: Array<{ ev: string; cb: (e: MiniEv) => void }> = [];

    constructor(id = '', tagName = 'DIV') {
      super(1);
      this.id = id;
      this.tagName = tagName;
      if (id) { this.attrs.set('id', id); elements.set(id, this); }
    }
    get className(): string { return this.attrs.get('class') ?? ''; }
    set className(v: string) { if (v) this.attrs.set('class', v); else this.attrs.delete('class'); }
    get attributes(): Array<{ name: string; value: string }> {
      return Array.from(this.attrs.entries(), ([name, value]) => ({ name, value }));
    }
    get classList() {
      const getSet = () => new Set(this.className.split(/\s+/).filter(Boolean));
      return {
        add: (c: string) => { const s = getSet(); s.add(c); this.className = [...s].join(' '); },
        remove: (c: string) => { const s = getSet(); s.delete(c); this.className = [...s].join(' '); },
        contains: (c: string) => getSet().has(c),
      };
    }
    get children(): MiniEl[] { return this.childNodes.filter((n): n is MiniEl => n instanceof MiniEl); }
    get firstChild(): MiniNode | null { return this.childNodes[0] ?? null; }
    get firstElementChild(): MiniEl | null { return this.children[0] ?? null; }
    get lastElementChild(): MiniEl | null { return this.children.at(-1) ?? null; }
    get textContent(): string {
      return this.childNodes.map((c) => (c instanceof MiniText ? c.data : (c as MiniEl).textContent)).join('');
    }
    set textContent(v: string) {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = v ? [(() => { const t = new MiniText(String(v)); t.parentNode = this; return t; })()] : [];
    }
    get innerHTML(): string {
      return this.childNodes.map((c) => (c instanceof MiniText ? encodeEnt(c.data) : (c as MiniEl).outerHTML)).join('');
    }
    set innerHTML(v: string) {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      for (const node of parseFragment(v)) this.appendChild(node);
    }
    get outerHTML(): string {
      const tag = this.tagName.toLowerCase();
      const attrStr = [...this.attrs.entries()]
        .map(([k, val]) => (val === '' && (k === 'open' || k === 'hidden' || k === 'disabled') ? ` ${k}` : ` ${k}="${encodeEnt(val, true)}"`))
        .join('');
      return VOID_TAGS.has(this.tagName) ? `<${tag}${attrStr}>` : `<${tag}${attrStr}>${this.innerHTML}</${tag}>`;
    }
    private detach(node: MiniNode): void {
      if (node.parentNode) {
        const idx = node.parentNode.childNodes.indexOf(node);
        if (idx >= 0) node.parentNode.childNodes.splice(idx, 1);
        node.parentNode = null;
      }
    }
    appendChild<T extends MiniNode>(node: T): T {
      this.detach(node);
      this.childNodes.push(node);
      node.parentNode = this;
      return node;
    }
    insertBefore<T extends MiniNode>(node: T, ref: MiniNode | null): T {
      if (!ref) return this.appendChild(node);
      this.detach(node);
      const idx = this.childNodes.indexOf(ref);
      if (idx < 0) return this.appendChild(node);
      this.childNodes.splice(idx, 0, node);
      node.parentNode = this;
      return node;
    }
    replaceChild<T extends MiniNode>(newNode: T, oldNode: MiniNode): MiniNode {
      const idx = this.childNodes.indexOf(oldNode);
      if (idx < 0) throw new Error('oldNode not found');
      this.detach(newNode);
      oldNode.parentNode = null;
      this.childNodes[idx] = newNode;
      newNode.parentNode = this;
      return oldNode;
    }
    removeChild<T extends MiniNode>(oldNode: T): T {
      const idx = this.childNodes.indexOf(oldNode);
      if (idx < 0) throw new Error('oldNode not found');
      this.childNodes.splice(idx, 1);
      oldNode.parentNode = null;
      return oldNode;
    }
    setAttribute(k: string, v: string): void {
      this.attrs.set(k, String(v));
      if (k === 'id' && v) { this.id = String(v); elements.set(this.id, this); }
      if (k === 'hidden') this.hidden = true;
      if (k === 'open') this.open = true;
      if (k === 'src') this.src = String(v);
    }
    getAttribute(k: string): string | null { return this.attrs.get(k) ?? null; }
    hasAttribute(k: string): boolean { return this.attrs.has(k); }
    removeAttribute(k: string): void {
      this.attrs.delete(k);
      if (k === 'hidden') this.hidden = false;
      if (k === 'open') this.open = false;
      if (k === 'src') this.src = '';
    }
    contains(other: unknown): boolean {
      return other === this || this.childNodes.some((c) => c === other || (c instanceof MiniEl && c.contains(other)));
    }
    querySelectorAll(sel: string): MiniEl[] {
      const parts = sel.trim().split(/\s+/).filter(Boolean);
      const leaf = parts.at(-1) ?? '';
      const ancestors = parts.slice(0, -1);
      const matchesWithAncestors = (node: MiniEl): boolean => {
        if (!matchesSimpleSel(node, leaf)) return false;
        let idx = ancestors.length - 1;
        let cur: MiniEl | null = node.parentNode;
        while (idx >= 0 && cur && cur !== this.parentNode) {
          if (matchesSimpleSel(cur, ancestors[idx]!)) idx -= 1;
          if (cur === this) break;
          cur = cur.parentNode;
        }
        return idx < 0;
      };
      const out: MiniEl[] = [];
      const walk = (node: MiniEl): void => {
        for (const c of node.children) {
          if (matchesWithAncestors(c)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel: string): MiniEl | null { return this.querySelectorAll(sel)[0] ?? null; }
    closest(sel: string): MiniEl | null {
      let cur: MiniEl | null = this;
      while (cur) {
        if (matchesSimpleSel(cur, sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    addEventListener(ev: string, cb: (e: MiniEv) => void): void { this.listeners.push({ ev, cb }); }
    dispatch(ev: string, partial: Partial<MiniEv> = {}): MiniEv {
      const e: MiniEv = {
        type: ev, target: partial.target ?? this, defaultPrevented: false, stopped: false,
        preventDefault() { e.defaultPrevented = true; },
        stopPropagation() { e.stopped = true; },
        ...partial,
      };
      let cur: MiniEl | null = this;
      while (cur && !e.stopped) {
        for (const l of cur.listeners) if (l.ev === ev) l.cb(e);
        cur = cur.parentNode;
      }
      return e;
    }
    pause(): void { this.pauseCount += 1; }
    load(): void {
      this.loadCount += 1;
      if (!this.getAttribute('src')) {
        fireDocError(this);
      }
    }
    setSelectionRange(): void {}
    focus(): void { activeEl = this; }
  }

  const getEl = (id: string): MiniEl => {
    let el = elements.get(id);
    if (!el) el = new MiniEl(id, id === 'promptInput' ? 'TEXTAREA' : id === 'sessionList' ? 'UL' : 'DIV');
    return el;
  };

  for (const id of ['sidebarBackdrop', 'sidebarCloseBtn', 'monHeart', 'monHeartLink', 'monSummaryRow', 'monHistoryWrap', 'mediaLightbox', 'lightboxImg', 'lightboxVideo', 'lightboxError']) {
    getEl(id).hidden = true;
  }
  getEl('stopBtn').style['display'] = 'none';
  getEl('mediaLightbox').appendChild(getEl('lightboxBackdrop'));
  getEl('mediaLightbox').appendChild(getEl('lightboxTitle'));
  getEl('mediaLightbox').appendChild(getEl('lightboxOpenBtn'));
  getEl('mediaLightbox').appendChild(getEl('lightboxCloseBtn'));
  getEl('mediaLightbox').appendChild(getEl('lightboxImg'));
  getEl('mediaLightbox').appendChild(getEl('lightboxVideo'));
  getEl('mediaLightbox').appendChild(getEl('lightboxError'));
  getEl('lightboxError').appendChild(getEl('lightboxErrorOpenBtn'));

  const docListeners = new Map<string, Array<{ cb: (e: MiniEv) => void; capture: boolean }>>();
  function fireDocError(target: MiniEl): void {
    const ev: MiniEv = { type: 'error', target, defaultPrevented: false, stopped: false, preventDefault() {}, stopPropagation() {} };
    for (const l of docListeners.get('error') ?? []) {
      if (l.capture) l.cb(ev);
    }
  }

  let onMessageCb: ((ev: { data: unknown }) => void) | undefined;
  const postedMsgs: Array<Record<string, unknown>> = [];
  const copiedTexts: string[] = [];
  const timers = new Map<number, () => void>();
  let nextTimerId = 1;

  const mockDoc = {
    get activeElement() { return activeEl; },
    set activeElement(v: MiniEl | null) { activeEl = v; },
    getElementById: getEl,
    addEventListener: (ev: string, cb: (e: MiniEv) => void, capture = false) => {
      const list = docListeners.get(ev) ?? [];
      list.push({ cb, capture: Boolean(capture) });
      docListeners.set(ev, list);
    },
    createElement: (tag: string) => {
      const el = new MiniEl('', tag.toUpperCase());
      if (opts.supportsDomPatch === false) {
        Object.defineProperty(el, 'outerHTML', { get: () => undefined });
      }
      return el;
    },
  };
  const mockWin = {
    innerWidth: opts.innerWidth ?? 640,
    addEventListener: (ev: string, cb: (e: { data: unknown }) => void) => { if (ev === 'message') onMessageCb = cb; },
  };
  const mockNavigator = {
    clipboard: {
      writeText: async (text: string) => { copiedTexts.push(text); },
    },
  };

  const run = new Function(
    'acquireVsCodeApi', 'document', 'window', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame',
    'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'navigator',
    scriptMatch[1],
  ) as (...args: unknown[]) => void;

  run(
    () => ({ postMessage: (m: Record<string, unknown>) => postedMsgs.push(m) }),
    mockDoc,
    mockWin,
    () => ({ lineHeight: '19px', paddingTop: '0', paddingBottom: '0', borderTopWidth: '0', borderBottomWidth: '0' }),
    (cb: () => void) => { cb(); return 1; },
    () => {},
    () => 1,
    () => {},
    (cb: () => void) => { const id = nextTimerId++; timers.set(id, cb); return id; },
    (id: number) => { timers.delete(id); },
    mockNavigator,
  );

  return {
    html,
    getEl,
    postedMsgs,
    copiedTexts,
    emitMessage: (data: unknown) => onMessageCb?.({ data }),
    fireDocKeydown: (key: string) => {
      const ev: MiniEv = {
        type: 'keydown', key, defaultPrevented: false, stopped: false,
        preventDefault() { ev.defaultPrevented = true; },
        stopPropagation() { ev.stopped = true; },
      };
      for (const l of docListeners.get('keydown') ?? []) l.cb(ev);
    },
    fireDocError,
    flushTimeouts: () => {
      const cbs = [...timers.values()];
      timers.clear();
      for (const cb of cbs) cb();
    },
    get activeElement() { return activeEl; },
  };
}

describe('chat-copy-and-media-preview', () => {
  it('scopes and sanitizes Webview CSP, keeps syntax valid, and omits inline onerror handlers', () => {
    const cases: Array<{ name: string; cspSource?: string; expectScoped: boolean; expectedOrigin?: string }> = [
      { name: 'omitted cspSource', expectScoped: false },
      { name: 'empty/whitespace cspSource', cspSource: '   \t  ', expectScoped: false },
      {
        name: 'valid single origin',
        cspSource: 'https://file+.vscode-resource.vscode-cdn.net',
        expectScoped: true,
        expectedOrigin: 'https://file+.vscode-resource.vscode-cdn.net',
      },
      {
        name: 'mixed valid and malicious tokens',
        cspSource: "vscode-webview://abc123 https://127.0.0.1:8080 data: blob: * https: http://evil.example ; 'unsafe-inline' javascript:x",
        expectScoped: true,
        expectedOrigin: 'vscode-webview://abc123 https://127.0.0.1:8080',
      },
      {
        name: 'purely malicious tokens',
        cspSource: "data: blob: * https: http://evil.com 'unsafe-inline' ; script-src",
        expectScoped: false,
      },
    ];

    for (const tc of cases) {
      const html = buildChatWebviewHtml('n-csp', tc.cspSource);
      if (tc.expectScoped) {
        expect(html, tc.name).toContain(
          `Content-Security-Policy" content="default-src 'none'; img-src ${tc.expectedOrigin}; media-src ${tc.expectedOrigin}; style-src 'nonce-n-csp'; script-src 'nonce-n-csp';"`,
        );
      } else {
        expect(html, tc.name).toContain(
          `Content-Security-Policy" content="default-src 'none'; style-src 'nonce-n-csp'; script-src 'nonce-n-csp';"`,
        );
        expect(html, tc.name).not.toContain('img-src');
        expect(html, tc.name).not.toContain('media-src');
      }
      expect(html).not.toContain('unsafe-inline');
      expect(html).not.toMatch(/\sonerror\s*=/i);
      const scriptMatch = /<script nonce="n-csp">([\s\S]*?)<\/script>/.exec(html);
      expect(scriptMatch?.[1]).toBeTruthy();
      expect(() => new Function(scriptMatch![1]!)).not.toThrow();
    }
  });

  it('renders inline local image phrasing cards in Markdown, keeps external links, and escapes XSS payloads', () => {
    const resolveImage = (href: string, alt: string) => {
      if (href === 'docs/arch.png') return { src: 'vscode-webview://ws/docs/arch.png', fileTarget: href, alt };
      if (href === 'docs/empty.png?v=1') return { src: 'https://file+.vscode-resource.vscode-cdn.net/empty.png', fileTarget: href };
      if (href === 'docs/unsafe.png') return { src: 'javascript:alert(1)', fileTarget: href, alt };
      if (href === 'docs/xss.png') return { src: 'https://file+.vscode-resource.vscode-cdn.net/xss.png" onload="x()', fileTarget: 'docs/xss.png" onclick="y()', alt };
      return null;
    };

    const pHtml = renderMarkdown('図解: ![arch `v1`](docs/arch.png)', { resolveImage });
    expect(pHtml).toMatch(/^<p>図解: <span class="md-img-card">/);
    expect(pHtml).not.toContain('<figure');
    expect(pHtml).not.toContain('<div');
    expect(pHtml).toContain('class="md-img-btn" data-preview-kind="image" data-preview-src="vscode-webview://ws/docs/arch.png" data-file="docs/arch.png" data-preview-label="arch v1" aria-label="Enlarge image: arch v1"');
    expect(pHtml).toContain('<img class="md-img-thumb" src="vscode-webview://ws/docs/arch.png" alt="arch v1" loading="lazy" decoding="async" />');
    expect(pHtml).toContain('<span class="md-img-caption"><a href="#" class="file-link" data-file="docs/arch.png" data-kind="image">arch <code>v1</code></a></span>');

    const listBlocks = renderMarkdownBlocks('- item ![](docs/empty.png?v=1)', { resolveImage });
    expect(listBlocks).toEqual([
      expect.stringMatching(/^<ul><li>item <span class="md-img-card">.*data-preview-label="empty\.png".*alt="".*data-kind="image">empty\.png<\/a><\/span><\/span><\/li><\/ul>$/),
    ]);

    let calledForExternal = false;
    const extAndFallback = renderMarkdown(
      '![ext](https://example.com/a.png) ![missing](docs/missing.png) ![unsafe](docs/unsafe.png)',
      {
        resolveImage: (href, alt) => {
          if (href.startsWith('http')) calledForExternal = true;
          return resolveImage(href, alt);
        },
      },
    );
    expect(calledForExternal).toBe(false);
    expect(extAndFallback).toContain('<a href="https://example.com/a.png" target="_blank" rel="noopener noreferrer">ext</a>');
    expect(extAndFallback).toContain('<a href="#" class="file-link" data-file="docs/missing.png">missing</a>');
    expect(extAndFallback).toContain('<a href="#" class="file-link" data-file="docs/unsafe.png">unsafe</a>');
    expect(extAndFallback).not.toContain('javascript:');

    const xssHtml = renderMarkdown('![<img src=x onerror=alert(1)>](docs/xss.png)', { resolveImage });
    expect(xssHtml).not.toContain('<img src=x');
    expect(xssHtml).not.toContain('" onload="');
    expect(xssHtml).not.toContain('" onclick="');
    expect(xssHtml).toContain('&quot;');
    expect(renderMarkdown('![plain](docs/arch.png)')).toBe('<p><a href="#" class="file-link" data-file="docs/arch.png">plain</a></p>');
  });

  it('manages localResourceRoots (with 64-dir cap), validates asWebviewUri, keeps previewUri ephemeral, and supports videos', async () => {
    const repo = makeTempDir('crucible-media-repo-');
    const outsideDir = makeTempDir('crucible-media-out-');
    const localImg = path.join(repo, 'docs', 'diagram.png');
    const outsideImg = path.join(outsideDir, 'desktop-shot.png');
    const localVideo = path.join(repo, 'artifacts', 'demo.mp4');
    fs.mkdirSync(path.dirname(localImg), { recursive: true });
    fs.mkdirSync(path.dirname(localVideo), { recursive: true });
    fs.writeFileSync(localImg, 'png');
    fs.writeFileSync(outsideImg, 'png');
    fs.writeFileSync(localVideo, 'mp4');

    const { vscode, warnings, dialogPick } = createTestVscode(repo);
    dialogPick.push(vscode.Uri.file(localVideo));

    const posted: Array<Record<string, unknown>> = [];
    let mockMode: 'valid' | 'object' = 'valid';
    const optionsLog: Array<readonly Uri[] | undefined> = [];
    const webview: Webview = {
      cspSource: 'https://file+.vscode-resource.vscode-cdn.net',
      get options() { return this._opts; },
      set options(v) {
        this._opts = v;
        optionsLog.push(v.localResourceRoots);
      },
      _opts: {},
      html: '',
      asWebviewUri: (uri: Uri): Uri =>
        mockMode === 'valid'
          ? { fsPath: uri.fsPath, toString: () => `https://file+.vscode-resource.vscode-cdn.net/${encodeURIComponent(uri.fsPath)}` }
          : { fsPath: uri.fsPath },
      postMessage: async (m) => { posted.push(m as Record<string, unknown>); return true; },
      onDidReceiveMessage: () => ({ dispose() {} }),
    } as Webview & { _opts: Webview['options'] };

    const view: WebviewView = { webview, onDidDispose: () => ({ dispose() {} }) };
    const provider = new ChatViewProvider(vscode, { notifyFn: () => {}, importCostFn: () => {} });
    provider.resolveWebviewView(view, {}, { isCancellationRequested: false });

    expect(webview.options.enableScripts).toBe(true);
    expect(webview.options.localResourceRoots).toEqual([{ fsPath: repo }]);
    expect(webview.html).toContain('img-src https://file+.vscode-resource.vscode-cdn.net; media-src https://file+.vscode-resource.vscode-cdn.net;');

    // pickFiles video sets isVideo: true and attaches ephemeral previewUri
    await provider.handleMessage({ type: 'pickFiles' });
    const pickedEvt = posted.at(-1) as { type: string; attachments: Array<Record<string, unknown>> };
    expect(pickedEvt.type).toBe('attachmentsAdded');
    expect(pickedEvt.attachments[0]).toMatchObject({
      path: 'artifacts/demo.mp4',
      label: 'demo.mp4',
      isImage: false,
      isVideo: true,
    });
    expect(String(pickedEvt.attachments[0]?.['previewUri'])).toContain('https://file+.vscode-resource.vscode-cdn.net/');

    // Outside-workspace image dynamically adds dirname(outsideImg) once (no duplicate mutation)
    const countBeforeOutside = optionsLog.length;
    await provider.handleMessage({ type: 'attachUris', uris: [pathToFileURL(outsideImg).href] });
    expect(optionsLog.length).toBe(countBeforeOutside + 1);
    expect(webview.options.localResourceRoots?.map((u) => u.fsPath)).toEqual([repo, outsideDir]);
    await provider.handleMessage({ type: 'attachUris', uris: [pathToFileURL(outsideImg).href] });
    expect(optionsLog.length).toBe(countBeforeOutside + 1);

    // Inline video upload + >8 MB warning guidance
    await provider.handleMessage({
      type: 'attachInlineFile',
      name: 'clip',
      mimeType: 'video/mp4',
      dataUrl: `data:video/mp4;base64,${Buffer.from('fake-mp4').toString('base64')}`,
    });
    const inlineVid = (posted.at(-1) as { attachments: Array<Record<string, unknown>> }).attachments[0]!;
    expect(inlineVid['isVideo']).toBe(true);
    expect(String(inlineVid['path'])).toMatch(/\.mp4$/);

    const tooBigB64 = Buffer.alloc(8 * 1024 * 1024 + 4).toString('base64');
    await provider.handleMessage({ type: 'attachInlineFile', name: 'huge.mp4', mimeType: 'video/mp4', dataUrl: `data:video/mp4;base64,${tooBigB64}` });
    expect(warnings.some((w) => w.includes('8 MB') && w.includes('📎'))).toBe(true);

    // Legacy stored session without isVideo + local/external Markdown images + send strips previewUri from disk
    const sess = createSession(repo, 'Media Session');
    appendMessage(repo, sess.id, {
      role: 'user',
      markdown: '確認して',
      attachments: [{ path: 'artifacts/demo.mp4', label: 'demo.mp4', isImage: false }],
    });
    appendMessage(repo, sess.id, {
      role: 'assistant',
      markdown: '![local](docs/diagram.png) ![ext](https://example.com/e.png)',
    });
    await provider.handleMessage({ type: 'switchSession', sessionId: sess.id });
    const stateMsg = posted.at(-1) as { messages: Array<{ attachments?: Array<Record<string, unknown>>; html?: string }> };
    expect(stateMsg.messages[0]?.attachments?.[0]?.['isVideo']).toBe(true);
    expect(String(stateMsg.messages[0]?.attachments?.[0]?.['previewUri'])).toContain('https://file+.vscode-resource.vscode-cdn.net/');
    expect(stateMsg.messages[1]?.html).toContain('<img class="md-img-thumb" src="https://file+.vscode-resource.vscode-cdn.net/');
    expect(stateMsg.messages[1]?.html).toContain('<a href="https://example.com/e.png" target="_blank" rel="noopener noreferrer">ext</a>');

    // Sending message with client previewUri never persists previewUri to disk JSON
    await provider.handleMessage({
      type: 'send',
      sessionId: sess.id,
      text: '/help',
      attachments: [{ path: 'artifacts/demo.mp4', label: 'demo.mp4', isImage: false, isVideo: true, previewUri: 'https://evil.example/override' }],
    });
    const rawJson = fs.readFileSync(path.join(repo, '.crucible-runtime', 'chat-sessions', `${sess.id}.json`), 'utf8');
    expect(rawJson).not.toContain('previewUri');
    expect(getSession(repo, sess.id)?.messages.filter((m) => m.attachments).at(-1)?.attachments).toEqual([
      { path: 'artifacts/demo.mp4', label: 'demo.mp4', isImage: false, isVideo: true },
    ]);

    // formatPromptWithAttachments marks (video) and (image)
    const prompt = formatPromptWithAttachments(repo, 'check', [
      { path: 'docs/diagram.png', label: 'diagram.png', isImage: true },
      { path: 'artifacts/demo.mp4', label: 'demo.mp4', isImage: false, isVideo: true },
    ]);
    expect(prompt).toContain('(image)');
    expect(prompt).toContain('(video)');

    // Plain mock Uri returning "[object Object]" cleanly falls back without broken src
    mockMode = 'object';
    provider.postState();
    const fallbackState = posted.at(-1) as { messages: Array<{ attachments?: Array<Record<string, unknown>>; html?: string }> };
    expect(fallbackState.messages[0]?.attachments?.[0]?.['previewUri']).toBeUndefined();
    expect(fallbackState.messages[1]?.html).not.toContain('[object Object]');
    expect(fallbackState.messages[1]?.html).toContain('<a href="#" class="file-link" data-file="docs/diagram.png"');

    // Bounded extraMediaRoots cap (64 dirs + 1 workspace root = max 65)
    mockMode = 'valid';
    const bulkRoot = makeTempDir('crucible-media-cap-');
    for (let i = 0; i < 66; i += 1) {
      const d = path.join(bulkRoot, `dir-${i}`);
      fs.mkdirSync(d, { recursive: true });
      const f = path.join(d, 'p.png');
      fs.writeFileSync(f, 'png');
      await provider.handleMessage({ type: 'attachUris', uris: [pathToFileURL(f).href] });
    }
    expect(webview.options.localResourceRoots?.length).toBeLessThanOrEqual(65);
  });

  it('supports message copy buttons (raw markdown, promotion, fallback), media previews, lightbox, Escape priority, and error fallback in Webview DOM', async () => {
    const h = createWebviewHarness({ innerWidth: 320 });
    const tl = h.getEl('timeline');
    const bar = h.getEl('attachBar');

    // 1. Streaming -> promoted assistant message & user message copy buttons (system & pending lack copy button)
    const userRaw = '質問 **強調** [file](src/a.ts)';
    const assistantRaw = '回答です\n```ts\nconst x = 1;\n```';
    h.emitMessage({
      type: 'state',
      sessions: [{ id: 's1', title: 'S1', turnCount: 1 }],
      activeId: 's1',
      runningIds: ['s1'],
      messages: [
        { id: 'sys-1', role: 'system', markdown: '— 圧縮 —', blocks: ['<p>— 圧縮 —</p>'] },
        { id: 'u-1', role: 'user', markdown: userRaw, blocks: ['<p>質問 <strong>強調</strong></p>'] },
      ],
      running: true,
      activities: [],
      streamBlocks: ['<p>途中</p>'],
    });
    expect(tl.children[0]!.querySelector('button.copy-msg-btn')).toBeNull();
    expect(tl.children[2]!.classList.contains('pending')).toBe(true);
    expect(tl.children[2]!.querySelector('button.copy-msg-btn')).toBeNull();

    // Promote pending assistant message in place
    h.emitMessage({
      type: 'state',
      sessions: [{ id: 's1', title: 'S1', turnCount: 1 }],
      activeId: 's1',
      runningIds: [],
      messages: [
        { id: 'sys-1', role: 'system', markdown: '— 圧縮 —', blocks: ['<p>— 圧縮 —</p>'] },
        { id: 'u-1', role: 'user', markdown: userRaw, blocks: ['<p>質問 <strong>強調</strong></p>'] },
        { id: 'a-1', role: 'assistant', markdown: assistantRaw, providerBadge: 'antigravity', durationSec: 1.2, blocks: renderMarkdownBlocks(assistantRaw) },
      ],
      running: false,
      activities: [],
    });

    const userCopyBtn = tl.children[1]!.querySelector('button.copy-msg-btn')!;
    const asstCopyBtn = tl.children[2]!.querySelector('button.copy-msg-btn')!;
    const codeCopyBtn = tl.children[2]!.querySelector('button.copy-code-btn')!;
    expect(userCopyBtn).not.toBeNull();
    expect(asstCopyBtn).not.toBeNull();
    expect(codeCopyBtn).not.toBeNull();

    tl.dispatch('click', { target: userCopyBtn });
    await Promise.resolve();
    expect(h.copiedTexts.at(-1)).toBe(userRaw);
    expect(userCopyBtn.textContent).toBe('Copied');
    h.flushTimeouts();
    expect(userCopyBtn.textContent).toBe('Copy');

    tl.dispatch('click', { target: asstCopyBtn });
    await Promise.resolve();
    expect(h.copiedTexts.at(-1)).toBe(assistantRaw);
    expect(asstCopyBtn.textContent).toBe('Copied');

    tl.dispatch('click', { target: codeCopyBtn });
    await Promise.resolve();
    expect(h.copiedTexts.at(-1)).toBe('const x = 1;');

    // Non-DOM-patch fallback also renders copy button
    const noPatch = createWebviewHarness({ supportsDomPatch: false });
    noPatch.emitMessage({
      type: 'state',
      sessions: [{ id: 's1', title: 'S1', turnCount: 1 }],
      activeId: 's1',
      runningIds: [],
      messages: [{ role: 'user', markdown: 'raw-fallback', html: '<p>rendered</p>' }],
      running: false,
    });
    const fallbackBtn = noPatch.getEl('timeline').querySelector('button.copy-msg-btn')!;
    expect(fallbackBtn).not.toBeNull();
    noPatch.getEl('timeline').dispatch('click', { target: fallbackBtn });
    await Promise.resolve();
    expect(noPatch.copiedTexts).toEqual(['raw-fallback']);

    // 2. Pre-send #attachBar previews, removal, and send() stripping previewUri
    h.emitMessage({
      type: 'attachmentsAdded',
      attachments: [
        { path: 'shot.png', label: 'shot.png', isImage: true, previewUri: 'vscode-webview://ws/shot.png' },
        { path: 'clip.mp4', label: 'clip.mp4', isImage: false, isVideo: true, previewUri: 'vscode-webview://ws/clip.mp4' },
        { path: 'notes.md', label: 'notes.md', isImage: false },
      ],
    });
    expect(bar.querySelectorAll('.att-preview-card.is-image')).toHaveLength(1);
    expect(bar.querySelectorAll('.att-preview-card.is-video')).toHaveLength(1);
    expect(bar.querySelectorAll('video.att-video-thumb')).toHaveLength(1);
    expect(bar.querySelectorAll('.chip')).toHaveLength(1);

    // Open lightbox from pre-send thumbnail, then close via close button & restore focus
    const preImgBtn = bar.querySelector('.att-preview-card.is-image button.att-thumb-btn')!;
    preImgBtn.focus();
    bar.dispatch('click', { target: preImgBtn });
    expect(h.getEl('mediaLightbox').hidden).toBe(false);
    expect(h.getEl('lightboxImg').getAttribute('src')).toBe('vscode-webview://ws/shot.png');
    expect(h.getEl('lightboxTitle').textContent).toBe('shot.png');
    expect(h.activeElement).toBe(h.getEl('lightboxCloseBtn'));
    h.getEl('lightboxOpenBtn').dispatch('click');
    expect(h.postedMsgs.at(-1)).toEqual({ type: 'openFile', target: 'shot.png' });
    h.getEl('lightboxCloseBtn').dispatch('click');
    expect(h.getEl('mediaLightbox').hidden).toBe(true);
    expect(h.activeElement).toBe(preImgBtn);

    // Remove the image card via chip-rm, then send remaining attachments without previewUri
    const rmBtn = bar.querySelector('button.chip-rm')!;
    bar.dispatch('click', { target: rmBtn });
    expect(bar.querySelectorAll('.att-preview-card.is-image')).toHaveLength(0);
    expect(h.getEl('mediaLightbox').hidden).toBe(true);
    h.getEl('promptInput').value = '動画確認';
    h.getEl('sendBtn').dispatch('click');
    expect(h.postedMsgs.at(-1)).toEqual({
      type: 'send',
      sessionId: 's1',
      text: '動画確認',
      attachments: [
        { path: 'clip.mp4', label: 'clip.mp4', isImage: false, isVideo: true },
        { path: 'notes.md', label: 'notes.md', isImage: false },
      ],
    });

    // 3. Sent message previews + video lightbox + Escape priority over narrow sidebar drawer + capturing error fallback
    h.emitMessage({
      type: 'state',
      sessions: [{ id: 's1', title: 'S1', turnCount: 2 }],
      activeId: 's1',
      runningIds: [],
      messages: [
        {
          id: 'u-media',
          role: 'user',
          markdown: '添付確認',
          blocks: ['<p>添付確認</p>'],
          attachments: [
            { path: 'shot.png', label: 'shot.png', isImage: true, previewUri: 'vscode-webview://ws/shot.png' },
            { path: 'clip.mkv', label: 'clip.mkv', isImage: false, isVideo: true, previewUri: 'vscode-webview://ws/clip.mkv' },
          ],
        },
        {
          id: 'a-img',
          role: 'assistant',
          markdown: '![diagram](docs/diagram.png)',
          blocks: renderMarkdownBlocks('![diagram](docs/diagram.png)', {
            resolveImage: (href, alt) => ({ src: 'vscode-webview://ws/docs/diagram.png', fileTarget: href, alt }),
          }),
        },
      ],
      running: false,
    });

    expect(tl.querySelectorAll('.msg-att-card.is-image')).toHaveLength(1);
    expect(tl.querySelectorAll('video.msg-video-player')).toHaveLength(1);
    expect(tl.querySelectorAll('a.att-pill.file-link')).toHaveLength(2);
    expect(tl.querySelector('button.md-img-btn')).not.toBeNull();

    // Open narrow sidebar drawer, then open video lightbox -> Escape closes ONLY lightbox first, pauses/clears video without triggering fallback
    h.getEl('sidebarToggleBtn').dispatch('click');
    expect(h.getEl('chatSidebar').hidden).toBe(false);
    const zoomBtn = tl.querySelector('button.msg-video-zoom-btn')!;
    zoomBtn.focus();
    tl.dispatch('click', { target: zoomBtn });
    const lbVid = h.getEl('lightboxVideo');
    expect(h.getEl('mediaLightbox').hidden).toBe(false);
    expect(lbVid.hidden).toBe(false);
    expect(lbVid.getAttribute('src')).toBe('vscode-webview://ws/clip.mkv');

    h.fireDocKeydown('Escape');
    expect(h.getEl('mediaLightbox').hidden).toBe(true);
    expect(h.getEl('chatSidebar').hidden).toBe(false);
    expect(lbVid.pauseCount).toBeGreaterThanOrEqual(1);
    expect(lbVid.getAttribute('src')).toBeNull();
    expect(h.getEl('lightboxError').hidden).toBe(true);
    expect(h.activeElement).toBe(zoomBtn);

    // Backdrop click also closes lightbox cleanly
    tl.dispatch('click', { target: tl.querySelector('button.md-img-btn')! });
    expect(h.getEl('mediaLightbox').hidden).toBe(false);
    h.getEl('lightboxBackdrop').dispatch('click');
    expect(h.getEl('mediaLightbox').hidden).toBe(true);

    // Capturing error event on unsupported codec <video> activates fallback UI and posts openFile
    const sentVid = tl.querySelector('video.msg-video-player')!;
    const sentCard = sentVid.closest('.msg-att-card')!;
    const fallbackBox = sentCard.querySelector('.media-error-fallback')!;
    expect(fallbackBox.hidden).toBe(true);
    h.fireDocError(sentVid);
    expect(sentVid.hidden).toBe(true);
    expect(fallbackBox.hidden).toBe(false);
    tl.dispatch('click', { target: fallbackBox.querySelector('button.media-open-ext-btn')! });
    expect(h.postedMsgs.at(-1)).toEqual({ type: 'openFile', target: 'clip.mkv' });
  });

  it('enforces safe raster-only inline attachment persistence and rejects SVG/spoofed payloads', () => {
    const validCases = [
      { name: 'a.png', mime: 'image/png', bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]), ext: '.png' },
      { name: 'b.jpg', mime: 'image/jpeg', bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]), ext: '.jpg' },
      { name: 'c.webp', mime: 'image/webp', bytes: Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]), ext: '.webp' },
      { name: 'd.gif', mime: 'image/gif', bytes: Buffer.from('GIF89a\x01\x00'), ext: '.gif' },
      { name: 'e.bmp', mime: 'image/bmp', bytes: Buffer.concat([Buffer.from('BM'), Buffer.alloc(14)]), ext: '.bmp' },
      { name: 'f.avif', mime: 'image/avif', bytes: Buffer.concat([Buffer.alloc(4), Buffer.from('ftypavif')]), ext: '.avif' },
    ];
    for (const c of validCases) {
      const res = validateInlineAttachmentPayload({
        name: c.name,
        mimeType: c.mime,
        dataUrl: `data:${c.mime};base64,${c.bytes.toString('base64')}`,
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.isImage).toBe(true);
        expect(res.effectiveMime).toBe(c.mime);
        expect(res.safeName.endsWith(c.ext)).toBe(true);
      }
    }

    const rejectedCases = [
      { name: 'icon.svg', mime: 'image/svg+xml', bytes: Buffer.from('<svg></svg>') },
      { name: 'icon.svg', mime: 'image/png', bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
      { name: 'spoof.png', mime: 'image/png', bytes: Buffer.from('<?xml version="1.0"?><svg></svg>') },
      { name: 'bad.png', mime: 'image/png', bytes: Buffer.from('not-a-real-png') },
      { name: 'mismatch.jpg', mime: 'image/jpeg', bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
      { name: 'vec.svgz', mime: 'application/octet-stream', bytes: Buffer.from([0x1f, 0x8b, 0x08, 0x00]) },
      { name: 'inline.bin', mime: '', bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>') },
      { name: 'photo.txt', mime: 'image/png', bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]) },
    ];
    for (const c of rejectedCases) {
      const res = validateInlineAttachmentPayload({
        name: c.name,
        mimeType: c.mime,
        dataUrl: `data:${c.mime};base64,${c.bytes.toString('base64')}`,
      });
      expect(res.ok).toBe(false);
    }
  });
});
