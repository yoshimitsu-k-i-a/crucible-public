import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { appendMessage, createSession } from '../../../vscode-extension/src/chat/chat-store.js';
import { buildChatWebviewHtml, ChatViewProvider } from '../../../vscode-extension/src/chat/chat-view.js';
import { renderMarkdown, renderMarkdownBlocks } from '../../../vscode-extension/src/shared/markdown.js';
import { renderMermaidSvg, type MermaidDiagramKind } from '../../../vscode-extension/src/shared/mermaid.js';
import type { VscodeApi, WebviewView } from '../../../vscode-extension/src/shared/vscode-api.js';

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-mermaid-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('renderMermaidSvg core diagram families and safety invariants', () => {
  const validCases: Array<{
    name: string;
    kind: MermaidDiagramKind;
    src: string;
    expectedText: string[];
    expectedClasses: string[];
  }> = [
    {
      name: 'flowchart TD with all shapes, edges, subgraph, cycle, and directives',
      kind: 'flowchart',
      src: [
        '%% leading comment',
        'flowchart TD',
        '  classDef accent fill:#3794ff',
        '  subgraph sg1 [Backend Services]',
        '    A[Rect Node] --> B(Rounded)',
        '    B -->|ok| C([Stadium])',
        '    C -- "branch (1)" --> D{Diamond}',
        '  end',
        '  D -. opt .-> E((Circle))',
        '  E == fast ==> F[(Database)]',
        '  F <--> G[[Subroutine]]',
        '  G --- H["Label (Info)"]:::accent',
        '  H --> A',
        '  class A accent',
        '  style B fill:#000',
        '  linkStyle 0 stroke:#333',
        '  click A "https://example.com"',
        '  direction TD',
      ].join('\n'),
      expectedText: ['Backend Services', 'Rect Node', 'Rounded', 'Stadium', 'Diamond', 'Circle', 'Database', 'Subroutine', 'Label (Info)', 'branch (1)', 'opt', 'fast'],
      expectedClasses: ['mmd-flowchart', 'mmd-subgraph', 'mmd-node', 'mmd-edge-dotted', 'mmd-edge-thick', 'mmd-arrow-fill'],
    },
    {
      name: 'flowchart LR with chained edges and Japanese CJK text',
      kind: 'flowchart',
      src: 'graph LR\n  S[開始] --> M[日本語処理パイプライン] --> E[完了]',
      expectedText: ['開始', '日本語処理パイプライン', '完了'],
      expectedClasses: ['mmd-flowchart', 'mmd-node-label'],
    },
    {
      name: 'flowchart BT and RL orientations',
      kind: 'flowchart',
      src: 'flowchart BT\n  Bottom[下] --> Top[上]',
      expectedText: ['下', '上'],
      expectedClasses: ['mmd-flowchart', 'mmd-edge'],
    },
    {
      name: 'sequenceDiagram with actors, arrows, self-message, notes, and alt/else/loop',
      kind: 'sequence',
      src: [
        'sequenceDiagram',
        '  autonumber',
        '  actor U as ユーザー',
        '  participant API as バックエンド',
        '  activate API',
        '  U->>API: リクエスト送信',
        '  API->>API: 内部検証',
        '  alt 成功',
        '    API-->>U: 200 OK',
        '  else 失敗',
        '    API--xU: エラー応答',
        '  end',
        '  loop 再試行',
        '    U-)API: ping',
        '  end',
        '  Note right of API: 非同期ログ記録',
        '  Note over U,API: セッション完了',
        '  deactivate API',
      ].join('\n'),
      expectedText: ['ユーザー', 'バックエンド', 'リクエスト送信', '内部検証', 'alt [成功]', 'else [失敗]', 'loop [再試行]', '非同期ログ記録', 'セッション完了'],
      expectedClasses: ['mmd-sequence', 'mmd-lifeline', 'mmd-frame', 'mmd-note', 'mmd-edge-dotted'],
    },
    {
      name: 'stateDiagram-v2 with start/end, labels, descriptions, and composite states',
      kind: 'state',
      src: [
        'stateDiagram-v2',
        '  [*] --> Idle',
        '  state "待機中" as Idle',
        '  Idle : 入力待ち',
        '  state Running {',
        '    [*] --> Step1',
        '    Step1 --> Step2 : next',
        '  }',
        '  Idle --> Running : start',
        '  Running --> [*]',
      ].join('\n'),
      expectedText: ['待機中', '入力待ち', 'Running', 'Step1', 'Step2', 'start', 'next'],
      expectedClasses: ['mmd-state', 'mmd-state-start', 'mmd-state-end-outer', 'mmd-state-end-inner', 'mmd-subgraph'],
    },
    {
      name: 'classDiagram with blocks, inline members, and UML relationships',
      kind: 'class',
      src: [
        'classDiagram',
        '  class Animal {',
        '    +String name',
        '    +speak() void',
        '  }',
        '  Animal : +int age',
        '  Animal <|-- Dog : inherits',
        '  Company *-- Employee : employs',
        '  Pond o-- Duck',
        '  Client ..> Service : uses',
        '  Service ..|> IService',
      ].join('\n'),
      expectedText: ['Animal', '+String name', '+speak() void', '+int age', 'Dog', 'inherits', 'employs', 'IService'],
      expectedClasses: ['mmd-class', 'mmd-node-divider', 'mmd-member-text', 'mmd-arrow-hollow'],
    },
    {
      name: 'erDiagram with entity attributes and crow-foot relationships',
      kind: 'er',
      src: [
        'erDiagram',
        '  CUSTOMER {',
        '    int id PK',
        '    string email UK',
        '  }',
        '  CUSTOMER ||--o{ ORDER : places',
        '  ORDER ||..|{ LINE_ITEM : contains',
      ].join('\n'),
      expectedText: ['CUSTOMER', 'int id PK', 'string email UK', 'ORDER', 'LINE_ITEM', 'places', 'contains'],
      expectedClasses: ['mmd-er', 'mmd-node-divider', 'mmd-edge-dotted'],
    },
  ];

  it.each(validCases)('renders $name cleanly with SVG primitives', ({ kind, src, expectedText, expectedClasses }) => {
    const res = renderMermaidSvg(src);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.kind).toBe(kind);
    expect(res.svg.startsWith('<svg ')).toBe(true);
    expect(res.svg.endsWith('</svg>')).toBe(true);
    for (const txt of expectedText) expect(res.svg).toContain(txt);
    for (const cls of expectedClasses) expect(res.svg).toContain(cls);
    expect(res.svg).not.toMatch(/<style|<foreignObject|<script|\sstyle=|\sid=|\son[a-z]+=/i);
  });

  it('allocates wider boxes for Japanese CJK labels than equal-length ASCII labels', () => {
    const ascii = renderMermaidSvg('flowchart LR\n  A[aaaaaa]');
    const cjk = renderMermaidSvg('flowchart LR\n  A[日本語表示例]');
    expect(ascii.ok && cjk.ok).toBe(true);
    if (!ascii.ok || !cjk.ok) return;
    const widthOf = (svg: string): number => Number(/<rect class="mmd-node"[^>]*width="([0-9.]+)"/.exec(svg)?.[1] ?? 0);
    expect(widthOf(cjk.svg)).toBeGreaterThan(widthOf(ascii.svg));
  });

  it('escapes XSS payloads, produces byte-identical output, and avoids DOM id collisions', () => {
    const payload = [
      'flowchart TD',
      '  A["<script>alert(1)</script>"] -->|<img onload=alert(2)>| B["a & b \'c\'"]',
    ].join('\n');
    const r1 = renderMermaidSvg(payload);
    const r2 = renderMermaidSvg(payload);
    expect(r1).toEqual(r2);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(r1.svg).not.toContain('<script>');
    expect(r1.svg).not.toContain('<img');
    expect(r1.svg).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(r1.svg).toContain('&lt;img onload=alert(2)&gt;');
    expect(r1.svg).toContain('a &amp; b &#39;c&#39;');
    expect(r1.svg).not.toMatch(/\sid="/);
  });

  const invalidCases: Array<{ name: string; src: string }> = [
    { name: 'empty', src: '   \n  ' },
    { name: 'unsupported gantt', src: 'gantt\n  title Demo\n  Task1 :a1, 2026-01-01, 3d' },
    { name: 'unsupported mindmap', src: 'mindmap\n  root((Root))\n    Leaf' },
    { name: 'unsupported pie', src: 'pie title Pets\n  "Dogs" : 40' },
    { name: 'oversized source (>20k chars)', src: `flowchart TD\n  A[${'x'.repeat(20_050)}]` },
    { name: 'exceeds 120 nodes', src: `flowchart TD\n${Array.from({ length: 121 }, (_, i) => `  N${i}[N${i}]`).join('\n')}` },
    { name: 'exceeds 200 edges', src: `flowchart TD\n${Array.from({ length: 201 }, (_, i) => `  A --> B`).join('\n')}` },
    { name: 'unclosed subgraph', src: 'flowchart TD\n  subgraph G\n    A --> B' },
    { name: 'malformed edge statement', src: 'flowchart TD\n  A -->' },
  ];

  it.each(invalidCases)('returns { ok: false } without throwing for $name', ({ src }) => {
    const res = renderMermaidSvg(src);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason.length).toBeGreaterThan(0);
  });
});

describe('Markdown fence integration & ChatViewProvider Webview interaction', () => {
  const merRender = (src: string) => {
    const r = renderMermaidSvg(src);
    return r.ok ? { svg: r.svg, kind: r.kind } : null;
  };

  it('renders closed mermaid as .mermaid-wrap, keeps open/invalid as .code-wrap, and preserves single-arg renderMarkdown', () => {
    const closedMd = '```mermaid\nflowchart TD\n  A --> B\n```';
    const html = renderMarkdown(closedMd, { renderMermaid: merRender });
    expect(html).toContain('<div class="mermaid-wrap" data-mermaid-kind="flowchart">');
    expect(html).toContain('<span class="mermaid-label">mermaid · flowchart</span>');
    expect(html).toContain('<button type="button" class="mermaid-toggle-btn" aria-pressed="false">Code</button>');
    expect(html).toContain('<button type="button" class="copy-code-btn">Copy</button>');
    expect(html).toContain('<div class="mermaid-canvas" role="img" aria-label="Mermaid diagram (flowchart)">');
    expect(html).toContain('<pre class="mermaid-source" hidden><code class="language-mermaid">flowchart TD\n  A --&gt; B</code></pre>');

    const openMd = '```mermaid\nflowchart TD\n  A --> B';
    expect(renderMarkdown(openMd, { renderMermaid: merRender })).toContain('<div class="code-wrap">');
    expect(renderMarkdown(openMd, { renderMermaid: merRender })).not.toContain('mermaid-wrap');

    const invalidMd = '```mermaid\ngantt\n  title X\n```';
    expect(renderMarkdown(invalidMd, { renderMermaid: merRender })).toContain('<div class="code-wrap">');
    expect(renderMarkdown(closedMd)).toContain('<div class="code-wrap">');
  });

  it('wires renderMermaid into ChatViewProvider and handles streaming promotion, toggle, and copy in real Webview script', () => {
    const repo = makeTempDir();
    const s = createSession(repo, 'Mermaid Chat');
    appendMessage(repo, s.id, { id: 'm1', role: 'assistant', markdown: '```mermaid\nsequenceDiagram\n  A->>B: hello\n```' });

    const posted: Array<Record<string, unknown>> = [];
    const vscodeMock = {
      Uri: { file: (fsPath: string) => ({ fsPath }) },
      window: { showInformationMessage: async () => undefined, showErrorMessage: async () => undefined, showTextDocument: async () => undefined },
      workspace: {
        workspaceFolders: [{ uri: { fsPath: repo }, name: path.basename(repo) }],
        getConfiguration: () => ({
          get: <T>(k: string, d?: T): T | undefined => {
            if (k === 'coordinatorIsolation' || k === 'singleCoordinatorChat') return false as T;
            return d;
          },
        }),
      },
      env: { openExternal: async () => true },
    } as unknown as VscodeApi;

    let msgHandler: ((msg: unknown) => void) | undefined;
    const provider = new ChatViewProvider(vscodeMock, { importCostFn: () => {}, notifyFn: () => {} });
    const view = {
      webview: {
        options: {},
        cspSource: 'vscode-webview://test',
        html: '',
        postMessage: async (msg: unknown) => { posted.push(msg as Record<string, unknown>); return true; },
        onDidReceiveMessage: (cb: (msg: unknown) => void) => { msgHandler = cb; return { dispose() {} }; },
        asWebviewUri: (u: { fsPath: string }) => u,
      },
      onDidDispose: () => ({ dispose() {} }),
      onDidChangeVisibility: () => ({ dispose() {} }),
    } as unknown as WebviewView;

    provider.resolveWebviewView(view, {} as never, {} as never);
    msgHandler?.({ type: 'ready' });
    const stateMsg = posted.find((m) => m['type'] === 'state') as { messages?: Array<{ html?: string }> } | undefined;
    expect(stateMsg?.messages?.[0]?.html).toContain('class="mermaid-wrap" data-mermaid-kind="sequence"');

    const webHtml = buildChatWebviewHtml('mmd-1');
    expect(webHtml).toContain("style-src 'nonce-mmd-1'");
    expect(webHtml).not.toContain('unsafe-inline');
    expect(webHtml).toContain('.mermaid-canvas{padding:10px;max-width:100%;overflow-x:auto');
    expect(webHtml).toContain('.mermaid-canvas svg{display:block;max-width:100%;height:auto;margin:0 auto}');
    const script = /<script nonce="mmd-1">([\s\S]*?)<\/script>/.exec(webHtml)![1]!;
    expect(() => new Function(script)).not.toThrow();

    // Minimal simulated DOM supporting SVG fragments, comma selectors, and descendant `pre code`
    class DomNode {
      readonly nodeType: number;
      parentNode: DomEl | null = null;
      constructor(nodeType: number) { this.nodeType = nodeType; }
    }
    class DomText extends DomNode {
      data: string;
      constructor(data = '') { super(3); this.data = data; }
      get textContent(): string { return this.data; }
      set textContent(v: string) { this.data = String(v); }
    }
    const dec = (t: string): string =>
      t.replace(/&(amp|lt|gt|quot|#39);/g, (_, k: string) => (k === 'amp' ? '&' : k === 'lt' ? '<' : k === 'gt' ? '>' : k === 'quot' ? '"' : "'"));
    const enc = (t: string, attr = false): string => {
      const b = t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      return attr ? b.replace(/"/g, '&quot;') : b;
    };
    const VOID = new Set(['BR', 'HR', 'INPUT', 'IMG']);
    const els = new Map<string, DomEl>();
    const matchSingle = (el: DomEl, s: string): boolean => {
      const dot = s.indexOf('.');
      if (dot === 0) return el.classList.contains(s.slice(1));
      if (dot > 0) return el.tagName === s.slice(0, dot).toUpperCase() && el.classList.contains(s.slice(dot + 1));
      return el.tagName === s.toUpperCase();
    };
    const matchSel = (el: DomEl, sel: string): boolean =>
      sel.split(',').some((part) => {
        const chain = part.trim().split(/\s+/);
        if (!matchSingle(el, chain.at(-1)!)) return false;
        let cur = el.parentNode;
        for (let i = chain.length - 2; i >= 0; i -= 1) {
          while (cur && !matchSingle(cur, chain[i]!)) cur = cur.parentNode;
          if (!cur) return false;
          cur = cur.parentNode;
        }
        return true;
      });
    class DomEl extends DomNode {
      readonly tagName: string;
      id: string;
      style: Record<string, string> = {};
      value = '';
      hidden = false;
      childNodes: DomNode[] = [];
      private attrs = new Map<string, string>();
      private listeners = new Map<string, Array<(e: unknown) => void>>();
      constructor(id = '', tag = 'DIV') {
        super(1);
        this.id = id;
        this.tagName = tag;
        if (id) { this.attrs.set('id', id); els.set(id, this); }
      }
      get className(): string { return this.attrs.get('class') ?? ''; }
      set className(v: string) { if (v) this.attrs.set('class', v); else this.attrs.delete('class'); }
      get attributes() { return Array.from(this.attrs.entries(), ([name, value]) => ({ name, value })); }
      get classList() {
        const gs = () => new Set(this.className.split(/\s+/).filter(Boolean));
        return {
          add: (c: string) => { const x = gs(); x.add(c); this.className = [...x].join(' '); },
          remove: (c: string) => { const x = gs(); x.delete(c); this.className = [...x].join(' '); },
          contains: (c: string) => gs().has(c),
        };
      }
      get children(): DomEl[] { return this.childNodes.filter((n): n is DomEl => n instanceof DomEl); }
      get firstChild(): DomNode | null { return this.childNodes[0] ?? null; }
      get firstElementChild(): DomEl | null { return this.children[0] ?? null; }
      get lastElementChild(): DomEl | null { return this.children.at(-1) ?? null; }
      get textContent(): string { return this.childNodes.map((c) => (c instanceof DomText ? c.data : (c as DomEl).textContent)).join(''); }
      set textContent(v: string) {
        for (const c of this.childNodes) c.parentNode = null;
        this.childNodes = v ? [(() => { const t = new DomText(String(v)); t.parentNode = this; return t; })()] : [];
      }
      get innerHTML(): string { return this.childNodes.map((c) => (c instanceof DomText ? enc(c.data) : (c as DomEl).outerHTML)).join(''); }
      set innerHTML(raw: string) {
        for (const c of this.childNodes) c.parentNode = null;
        this.childNodes = [];
        const stack: DomEl[] = [];
        const push = (n: DomNode) => (stack.at(-1) ?? this).appendChild(n);
        const tagRe = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g;
        let last = 0;
        let m: RegExpExecArray | null;
        while ((m = tagRe.exec(raw)) !== null) {
          if (m.index > last) push(new DomText(dec(raw.slice(last, m.index))));
          last = tagRe.lastIndex;
          const tag = m[2]!.toUpperCase();
          if (m[1] === '/') {
            for (let i = stack.length - 1; i >= 0; i -= 1) if (stack[i]!.tagName === tag) { stack.length = i; break; }
            continue;
          }
          const el = new DomEl('', tag);
          const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:="([^"]*)")?/g;
          let am: RegExpExecArray | null;
          while ((am = attrRe.exec(m[3] ?? '')) !== null) el.setAttribute(am[1]!, am[2] !== undefined ? dec(am[2]) : '');
          push(el);
          if (!VOID.has(tag) && !(m[3] ?? '').trimEnd().endsWith('/')) stack.push(el);
        }
        if (last < raw.length) push(new DomText(dec(raw.slice(last))));
      }
      get outerHTML(): string {
        const t = this.tagName.toLowerCase();
        const attrs = [...this.attrs.entries()].map(([k, v]) => (v === '' && k === 'hidden' ? ` ${k}` : ` ${k}="${enc(v, true)}"`)).join('');
        return VOID.has(this.tagName) ? `<${t}${attrs}>` : `<${t}${attrs}>${this.innerHTML}</${t}>`;
      }
      appendChild<T extends DomNode>(n: T): T {
        if (n.parentNode) { const i = n.parentNode.childNodes.indexOf(n); if (i >= 0) n.parentNode.childNodes.splice(i, 1); }
        this.childNodes.push(n); n.parentNode = this; return n;
      }
      insertBefore<T extends DomNode>(n: T, ref: DomNode | null): T {
        if (!ref) return this.appendChild(n);
        const i = this.childNodes.indexOf(ref);
        if (i < 0) return this.appendChild(n);
        if (n.parentNode) { const j = n.parentNode.childNodes.indexOf(n); if (j >= 0) n.parentNode.childNodes.splice(j, 1); }
        this.childNodes.splice(i, 0, n); n.parentNode = this; return n;
      }
      replaceChild<T extends DomNode>(nn: T, on: DomNode): DomNode {
        const i = this.childNodes.indexOf(on);
        if (i < 0) throw new Error('missing oldNode');
        on.parentNode = null; nn.parentNode = this; this.childNodes[i] = nn; return on;
      }
      removeChild<T extends DomNode>(n: T): T {
        const i = this.childNodes.indexOf(n);
        if (i >= 0) { this.childNodes.splice(i, 1); n.parentNode = null; }
        return n;
      }
      setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); if (k === 'hidden') this.hidden = true; }
      getAttribute(k: string) { return this.attrs.get(k) ?? null; }
      hasAttribute(k: string) { return this.attrs.has(k); }
      removeAttribute(k: string) { this.attrs.delete(k); if (k === 'hidden') this.hidden = false; }
      contains(o: unknown): boolean { return o === this || this.childNodes.some((c) => c === o || (c instanceof DomEl && c.contains(o))); }
      querySelectorAll(sel: string): DomEl[] {
        const out: DomEl[] = [];
        const walk = (e: DomEl) => { for (const c of e.children) { if (matchSel(c, sel)) out.push(c); walk(c); } };
        walk(this);
        return out;
      }
      querySelector(sel: string): DomEl | null { return this.querySelectorAll(sel)[0] ?? null; }
      closest(sel: string): DomEl | null {
        let cur: DomEl | null = this;
        while (cur) { if (matchSel(cur, sel)) return cur; cur = cur.parentNode; }
        return null;
      }
      addEventListener(ev: string, cb: (e: unknown) => void) { const a = this.listeners.get(ev) ?? []; a.push(cb); this.listeners.set(ev, a); }
      dispatch(ev: string, target: DomEl = this) {
        const e = { type: ev, target, preventDefault() {}, stopPropagation() {} };
        let cur: DomEl | null = this;
        while (cur) { for (const cb of cur.listeners.get(ev) ?? []) cb(e); cur = cur.parentNode; }
      }
    }

    const getEl = (id: string) => els.get(id) ?? new DomEl(id, id === 'promptInput' ? 'TEXTAREA' : 'DIV');
    for (const id of ['sidebarBackdrop', 'sidebarCloseBtn', 'monHeart', 'monHeartLink', 'monSummaryRow', 'monHistoryWrap']) getEl(id).hidden = true;
    getEl('stopBtn').style['display'] = 'none';
    getEl('monitor').appendChild(getEl('monSummaryRow'));
    getEl('monitor').appendChild(getEl('monHistoryWrap'));
    getEl('monSummaryRow').appendChild(getEl('monToggle'));
    getEl('monHistoryWrap').appendChild(getEl('monSteps'));

    let onMessageCb: ((ev: { data: unknown }) => void) | undefined;
    const copiedTexts: string[] = [];
    const runWebview = new Function(
      'acquireVsCodeApi', 'document', 'window', 'navigator', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'setInterval', 'clearInterval',
      script,
    );
    runWebview(
      () => ({ postMessage: () => {} }),
      { activeElement: null, getElementById: getEl, addEventListener: () => {}, createElement: (t: string) => new DomEl('', t.toUpperCase()), createTextNode: (t: string) => new DomText(t) },
      { addEventListener: (ev: string, cb: (e: { data: unknown }) => void) => { if (ev === 'message') onMessageCb = cb; } },
      { clipboard: { writeText: async (text: string) => { copiedTexts.push(text); } } },
      () => ({ lineHeight: '19px', paddingTop: '0', paddingBottom: '0', borderTopWidth: '0', borderBottomWidth: '0' }),
      (cb: () => void) => { cb(); return 1; },
      () => {},
      () => 1,
      () => {},
    );

    const tl = getEl('timeline');
    onMessageCb!({
      data: {
        type: 'state',
        sessions: [{ id: 's1', title: 'S1', turnCount: 1 }],
        activeId: 's1',
        runningIds: ['s1'],
        messages: [{ id: 'u1', role: 'user', markdown: '図を描いて', blocks: ['<p>図を描いて</p>'], html: '<p>図を描いて</p>' }],
        contextTokens: 100,
        autoRotateTokens: 80_000,
        running: true,
        startedAt: Date.now() - 1000,
        lastEventAt: Date.now(),
        statusLabel: '受信中',
        activities: [],
        streamBlocks: renderMarkdownBlocks('```mermaid\nflowchart TD\n  A --> B', { renderMermaid: merRender }),
      },
    });
    expect(tl.querySelector('.code-wrap')).not.toBeNull();
    expect(tl.querySelector('.mermaid-wrap')).toBeNull();

    const closedMermaidSrc = 'flowchart TD\n  A[Start] --> B[End]';
    const closedBlocks = renderMarkdownBlocks(
      `\`\`\`mermaid\n${closedMermaidSrc}\n\`\`\`\n\n\`\`\`ts\nconst x = 1;\n\`\`\``,
      { renderMermaid: merRender },
    );
    onMessageCb!({ data: { type: 'streamDelta', sessionId: 's1', delta: '', blocks: closedBlocks, html: closedBlocks.join('\n') } });

    const wrap = tl.querySelector('.mermaid-wrap');
    expect(wrap).not.toBeNull();
    const codeWrap = tl.querySelector('.code-wrap');
    expect(codeWrap).not.toBeNull();
    expect(codeWrap!.innerHTML).toContain('language-ts');
    expect(wrap!.querySelector('svg')).not.toBeNull();

    const codeCopyBtn = codeWrap!.querySelector('button.copy-code-btn')!;
    codeCopyBtn.dispatch('click');
    expect(copiedTexts.at(-1)).toBe('const x = 1;');

    const toggleBtn = wrap!.querySelector('button.mermaid-toggle-btn')!;
    const canvas = wrap!.querySelector('.mermaid-canvas')!;
    const srcPre = wrap!.querySelector('.mermaid-source')!;
    const copyBtn = wrap!.querySelector('button.copy-code-btn')!;
    expect(canvas.hasAttribute('hidden')).toBe(false);
    expect(srcPre.hasAttribute('hidden')).toBe(true);
    expect(toggleBtn.getAttribute('aria-pressed')).toBe('false');
    expect(toggleBtn.textContent).toBe('Code');

    // Copy works even while Diagram view is active
    copyBtn.dispatch('click');
    expect(copiedTexts.at(-1)).toBe(closedMermaidSrc);

    toggleBtn.dispatch('click');
    expect(canvas.hasAttribute('hidden')).toBe(true);
    expect(srcPre.hasAttribute('hidden')).toBe(false);
    expect(toggleBtn.getAttribute('aria-pressed')).toBe('true');
    expect(toggleBtn.textContent).toBe('Show diagram');

    // Copy continues to work while Code view is active
    copyBtn.dispatch('click');
    expect(copiedTexts.at(-1)).toBe(closedMermaidSrc);
    return Promise.resolve().then(() => {
      expect(copyBtn.textContent).toBe('Copied');
      toggleBtn.dispatch('click');
      expect(canvas.hasAttribute('hidden')).toBe(false);
      expect(srcPre.hasAttribute('hidden')).toBe(true);
      expect(toggleBtn.getAttribute('aria-pressed')).toBe('false');
      expect(toggleBtn.textContent).toBe('Code');
    });
  });
});
