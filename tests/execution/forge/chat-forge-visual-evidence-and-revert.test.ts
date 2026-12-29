import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  collectForgeVisualEvidence,
  extractSuggestedSlashCommands,
  formatForgeSlashResult,
  formatRevertSlashOutput,
  MAX_FORGE_VISUAL_ATTACHMENTS,
  parseSlashCommand,
  SLASH_HELP_MARKDOWN,
  startSlashCommand,
  validateSuggestedSlashCommand,
  type StartSlashCommandParams,
} from '../../../vscode-extension/src/chat/chat-runner.js';
import {
  appendMessage,
  buildConsultationPrompt,
  claimTaskOwnership,
  createSession,
  getSession,
  getTaskOwner,
  normalizeSuggestedCommands,
  readSessionFileDetailed,
  releaseTaskOwnership,
  upsertMessage,
} from '../../../vscode-extension/src/chat/chat-store.js';
import { buildChatWebviewHtml, ChatViewProvider } from '../../../vscode-extension/src/chat/chat-view.js';
import type { Uri, VscodeApi, WebviewView } from '../../../vscode-extension/src/shared/vscode-api.js';

const tempDirs: string[] = [];
const providers: ChatViewProvider[] = [];

function makeTempDir(prefix = 'crucible-forge-ev-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (providers.length > 0) {
    try { providers.pop()!.dispose(); } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function writeE2eArtifacts(
  repoRoot: string,
  slug: string,
  opts: {
    timestamp?: string;
    passed?: boolean;
    cacheHit?: boolean;
    writeReport?: boolean;
    evidenceFiles?: Array<{ relPath: string; kind: string; bytes?: number; archivedPath?: string; createFile?: boolean }>;
  } = {},
): void {
  const e2eDir = path.join(repoRoot, '.crucible-runtime', 'e2e');
  const evDir = path.join(e2eDir, slug, 'evidence');
  fs.mkdirSync(evDir, { recursive: true });
  if (opts.writeReport !== false) {
    fs.writeFileSync(path.join(e2eDir, `${slug}-report.md`), `# E2E Report (${slug})\n`, 'utf8');
  }
  const files = (opts.evidenceFiles ?? []).map((f) => {
    if (f.createFile !== false) {
      const target = path.join(evDir, f.relPath.replace(/^[\\/]+/, ''));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, f.kind === 'video' ? 'MP4' : 'PNG', 'utf8');
    }
    return {
      relPath: f.relPath,
      kind: f.kind,
      bytes: f.bytes ?? 12,
      archivedPath: f.archivedPath ?? `.crucible-runtime/e2e/${slug}/evidence/${f.relPath}`,
    };
  });
  fs.writeFileSync(
    path.join(e2eDir, `${slug}-result.json`),
    JSON.stringify({
      schemaVersion: 'crucible-e2e-result-v1',
      slug,
      timestamp: opts.timestamp ?? new Date().toISOString(),
      passed: opts.passed ?? true,
      cacheHit: opts.cacheHit ?? false,
      evidenceFiles: files,
      reportRelPath: `.crucible-runtime/e2e/${slug}-report.md`,
      evidenceDirRelPath: `.crucible-runtime/e2e/${slug}/evidence`,
    }),
    'utf8',
  );
}

function createProviderHarness(
  repoRoot: string,
  opts: {
    warningReply?: string | undefined;
    inputBoxReply?: string | undefined;
    onSlashStart?: (p: StartSlashCommandParams) => void;
  } = {},
) {
  const posted: Array<Record<string, unknown>> = [];
  const slashCalls: StartSlashCommandParams[] = [];
  const warnings: Array<{ message: string; args: unknown[] }> = [];
  const inputBoxCalls: Array<Record<string, unknown>> = [];

  const vscode: VscodeApi = {
    StatusBarAlignment: { Left: 1, Right: 2 },
    Uri: {
      file: (fsPath: string): Uri => ({
        fsPath,
        toString: () => pathToFileURL(fsPath).toString(),
      }),
    },
    window: {
      terminals: [],
      state: { focused: true },
      createStatusBarItem: () => ({ text: '', show() {}, dispose() {} }),
      createTerminal: (o) => ({ name: o.name, show() {}, sendText() {} }),
      showQuickPick: async () => undefined,
      showInputBox: async (options) => {
        inputBoxCalls.push(options as unknown as Record<string, unknown>);
        return opts.inputBoxReply;
      },
      showInformationMessage: async () => undefined,
      showWarningMessage: async (message: string, ...args: string[]) => {
        warnings.push({ message, args });
        return opts.warningReply;
      },
      showErrorMessage: async () => undefined,
      showTextDocument: async () => undefined,
    },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: repoRoot }, name: path.basename(repoRoot) }],
      getConfiguration: () => ({
        get: <T>(key: string, defaultValue?: T): T | undefined => {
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
    startSlashCommandFn: (p) => {
      slashCalls.push(p);
      opts.onSlashStart?.(p);
      return { cancel() {} };
    },
  });
  providers.push(provider);

  const webviewView: WebviewView = {
    webview: {
      cspSource: 'https://file+.vscode-resource.vscode-cdn.net',
      options: {},
      html: '',
      asWebviewUri: (u) => ({
        fsPath: u.fsPath,
        toString: () => `https://file+.vscode-resource.vscode-cdn.net/${encodeURIComponent(u.fsPath.replace(/\\/g, '/'))}`,
      }),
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

  return { provider, posted, slashCalls, warnings, inputBoxCalls };
}

function createWebviewDomHarness() {
  const html = buildChatWebviewHtml('nonce-ev-test', 'https://file+.vscode-resource.vscode-cdn.net');
  const scriptMatch = /<script nonce="nonce-ev-test">([\s\S]*?)<\/script>/.exec(html);
  if (!scriptMatch?.[1]) throw new Error('Missing script');

  const VOID = new Set(['BR', 'HR', 'INPUT', 'IMG']);
  const dec = (s: string) => s.replace(/&(amp|lt|gt|quot|#39);/g, (_, k: string) =>
    (k === 'amp' ? '&' : k === 'lt' ? '<' : k === 'gt' ? '>' : k === 'quot' ? '"' : "'"));
  const enc = (s: string, attr = false) => {
    const b = s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    return attr ? b.replace(/"/g, '&quot;') : b;
  };

  class Node { nodeType: number; parentNode: El | null = null; constructor(t: number) { this.nodeType = t; } }
  class Text extends Node {
    data: string;
    constructor(d = '') { super(3); this.data = d; }
    get textContent() { return this.data; }
    set textContent(v: string) { this.data = String(v); }
    appendData(s: string) { this.data += s; }
  }
  const elements = new Map<string, El>();
  const matchSel = (el: El, sel: string): boolean => {
    let rest = sel.trim();
    const attrs: Array<[string, string | null]> = [];
    rest = rest.replace(/\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g, (_, k: string, v?: string) => { attrs.push([k, v ?? null]); return ''; });
    const dot = rest.indexOf('.');
    const tag = dot >= 0 ? rest.slice(0, dot) : rest;
    const cls = dot >= 0 ? rest.slice(dot + 1) : '';
    if (tag && el.tagName !== tag.toUpperCase()) return false;
    if (cls && !cls.split('.').every((c) => el.classList.contains(c))) return false;
    return attrs.every(([k, v]) => el.hasAttribute(k) && (v === null || el.getAttribute(k) === v));
  };
  const parseFrag = (raw: string): Node[] => {
    const roots: Node[] = [];
    const stack: El[] = [];
    const push = (n: Node) => { (stack.at(-1) ? stack.at(-1)!.appendChild(n) : roots.push(n)); };
    const re = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g;
    let last = 0; let m: RegExpExecArray | null;
    while ((m = re.exec(raw)) !== null) {
      if (m.index > last) push(new Text(dec(raw.slice(last, m.index))));
      last = re.lastIndex;
      const tag = m[2]!.toUpperCase();
      if (m[1] === '/') {
        for (let i = stack.length - 1; i >= 0; i -= 1) if (stack[i]!.tagName === tag) { stack.length = i; break; }
        continue;
      }
      const el = new El('', tag);
      let am: RegExpExecArray | null;
      const are = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:="([^"]*)")?/g;
      while ((am = are.exec(m[3] ?? '')) !== null) el.setAttribute(am[1]!, am[2] !== undefined ? dec(am[2]) : '');
      push(el);
      if (!VOID.has(tag) && !(m[3] ?? '').trimEnd().endsWith('/')) stack.push(el);
    }
    if (last < raw.length) push(new Text(dec(raw.slice(last))));
    return roots;
  };
  class El extends Node {
    tagName: string; id: string; style: Record<string, string> = {}; value = ''; hidden = false; disabled = false;
    scrollTop = 0; scrollHeight = 200; clientHeight = 200; childNodes: Node[] = [];
    private attrs = new Map<string, string>();
    private listeners: Array<{ ev: string; cb: (e: Record<string, unknown>) => void }> = [];
    constructor(id = '', tag = 'DIV') { super(1); this.id = id; this.tagName = tag; if (id) { this.attrs.set('id', id); elements.set(id, this); } }
    get className() { return this.attrs.get('class') ?? ''; }
    set className(v: string) { if (v) this.attrs.set('class', v); else this.attrs.delete('class'); }
    get attributes() { return Array.from(this.attrs.entries(), ([name, value]) => ({ name, value })); }
    get classList() {
      const s = () => new Set(this.className.split(/\s+/).filter(Boolean));
      return { add: (c: string) => { const n = s(); n.add(c); this.className = [...n].join(' '); }, remove: (c: string) => { const n = s(); n.delete(c); this.className = [...n].join(' '); }, contains: (c: string) => s().has(c) };
    }
    get children(): El[] { return this.childNodes.filter((n): n is El => n instanceof El); }
    get firstChild(): Node | null { return this.childNodes[0] ?? null; }
    get firstElementChild(): El | null { return this.children[0] ?? null; }
    get lastElementChild(): El | null { return this.children.at(-1) ?? null; }
    get textContent(): string { return this.childNodes.map((c) => (c instanceof Text ? c.data : (c as El).textContent)).join(''); }
    set textContent(v: string) { for (const c of this.childNodes) c.parentNode = null; this.childNodes = v ? [(() => { const t = new Text(String(v)); t.parentNode = this; return t; })()] : []; }
    get innerHTML(): string { return this.childNodes.map((c) => (c instanceof Text ? enc(c.data) : (c as El).outerHTML)).join(''); }
    set innerHTML(v: string) { for (const c of this.childNodes) c.parentNode = null; this.childNodes = []; for (const n of parseFrag(v)) this.appendChild(n); }
    get outerHTML(): string {
      const tag = this.tagName.toLowerCase();
      const a = [...this.attrs.entries()].map(([k, v]) => (v === '' && (k === 'open' || k === 'hidden' || k === 'disabled') ? ` ${k}` : ` ${k}="${enc(v, true)}"`)).join('');
      return VOID.has(this.tagName) ? `<${tag}${a}>` : `<${tag}${a}>${this.innerHTML}</${tag}>`;
    }
    private detach(n: Node) { if (n.parentNode) { const i = n.parentNode.childNodes.indexOf(n); if (i >= 0) n.parentNode.childNodes.splice(i, 1); n.parentNode = null; } }
    appendChild<T extends Node>(n: T): T { this.detach(n); this.childNodes.push(n); n.parentNode = this; return n; }
    insertBefore<T extends Node>(n: T, ref: Node | null): T { if (!ref) return this.appendChild(n); this.detach(n); const i = this.childNodes.indexOf(ref); if (i < 0) return this.appendChild(n); this.childNodes.splice(i, 0, n); n.parentNode = this; return n; }
    replaceChild<T extends Node>(n: T, old: Node): Node { const i = this.childNodes.indexOf(old); if (i < 0) throw new Error('missing'); this.detach(n); old.parentNode = null; this.childNodes[i] = n; n.parentNode = this; return old; }
    removeChild<T extends Node>(old: T): T { const i = this.childNodes.indexOf(old); if (i < 0) throw new Error('missing'); this.childNodes.splice(i, 1); old.parentNode = null; return old; }
    setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); if (k === 'id' && v) { this.id = v; elements.set(v, this); } if (k === 'hidden') this.hidden = true; }
    getAttribute(k: string) { return this.attrs.get(k) ?? null; }
    hasAttribute(k: string) { return this.attrs.has(k); }
    removeAttribute(k: string) { this.attrs.delete(k); if (k === 'hidden') this.hidden = false; }
    contains(o: unknown): boolean { return o === this || this.childNodes.some((c) => c === o || (c instanceof El && c.contains(o))); }
    querySelectorAll(sel: string): El[] {
      const out: El[] = [];
      const walk = (n: El) => { for (const c of n.children) { if (matchSel(c, sel)) out.push(c); walk(c); } };
      walk(this);
      return out;
    }
    querySelector(sel: string) { return this.querySelectorAll(sel)[0] ?? null; }
    closest(sel: string): El | null { let cur: El | null = this; while (cur) { if (matchSel(cur, sel)) return cur; cur = cur.parentNode; } return null; }
    addEventListener(ev: string, cb: (e: Record<string, unknown>) => void) { this.listeners.push({ ev, cb }); }
    dispatch(ev: string, partial: Record<string, unknown> = {}) {
      const e = { type: ev, target: this, defaultPrevented: false, stopped: false, preventDefault() { e.defaultPrevented = true; }, stopPropagation() { e.stopped = true; }, ...partial };
      let cur: El | null = this;
      while (cur && !e.stopped) { for (const l of cur.listeners) if (l.ev === ev) l.cb(e); cur = cur.parentNode; }
    }
    setSelectionRange() {}
    focus() {}
  }
  const getEl = (id: string) => elements.get(id) ?? new El(id, id === 'promptInput' ? 'TEXTAREA' : 'DIV');
  let onMessage: ((ev: { data: unknown }) => void) | undefined;
  const posted: Array<Record<string, unknown>> = [];
  new Function(
    'acquireVsCodeApi', 'document', 'window', 'getComputedStyle', 'requestAnimationFrame', 'setInterval', 'clearInterval',
    scriptMatch[1]!,
  )(
    () => ({ postMessage: (m: Record<string, unknown>) => { posted.push(m); } }),
    { activeElement: null, getElementById: getEl, addEventListener: () => {}, createElement: (t: string) => new El('', (t || 'DIV').toUpperCase()) },
    { innerWidth: 720, addEventListener: (ev: string, cb: (e: { data: unknown }) => void) => { if (ev === 'message') onMessage = cb; } },
    () => ({ lineHeight: '19px', paddingTop: '0', paddingBottom: '0', borderTopWidth: '0', borderBottomWidth: '0' }),
    (cb: () => void) => { cb(); return 1; },
    () => 1,
    () => {},
  );
  return { html, getEl, posted, sendState: (data: Record<string, unknown>) => onMessage!({ data }) };
}

describe('chat forge visual evidence and /revert', () => {
  it.each([
    {
      input: '/revert my-task 描画崩れを修正する',
      expected: { kind: 'cli', command: 'revert', cliArgs: ['revert', 'my-task', '--reason', '描画崩れを修正する'], slug: 'my-task' },
    },
    {
      input: '/revert my-task --reason "UI layout broken" --commit ABCDEF1 --no-build --no-save-knowledge',
      expected: {
        kind: 'cli',
        command: 'revert',
        cliArgs: ['revert', 'my-task', '--reason', 'UI layout broken', '--commit', 'abcdef1', '--no-save-knowledge', '--no-build'],
        slug: 'my-task',
      },
    },
    {
      input: '/revert my-task --commit=1234567 --reason=bad_perf extra',
      expected: {
        kind: 'cli',
        command: 'revert',
        cliArgs: ['revert', 'my-task', '--reason', 'bad_perf extra', '--commit', '1234567'],
        slug: 'my-task',
      },
    },
  ])('parses valid /revert command: $input', ({ input, expected }) => {
    expect(parseSlashCommand(input)).toEqual(expected);
  });

  it.each([
    '/revert',
    '/revert --reason x',
    '/revert my-task',
    '/revert my-task --reason ""',
    '/revert my-task bad --commit abc',
    '/revert my-task bad --commit nothex1',
    '/revert my-task bad --commit',
    '/revert my-task bad --commit abcdef1 --commit abcdef2',
    '/revert my-task bad --no-build=true',
    '/revert my-task bad --no-build --no-build',
    '/revert my-task bad --no-save-knowledge=1',
    '/revert my-task bad --unknown-flag',
  ])('rejects invalid /revert command: %s', (input) => {
    expect(parseSlashCommand(input)).toMatchObject({ kind: 'error' });
  });

  it('documents /revert and forge auto-accept flags cleanly without /auto or /vibe', () => {
    expect(SLASH_HELP_MARKDOWN).toContain('--auto-merge');
    expect(SLASH_HELP_MARKDOWN).toContain('--no-auto-merge');
    expect(SLASH_HELP_MARKDOWN).toContain('/revert <slug> <reason...> [--commit <sha>] [--no-save-knowledge] [--no-build]');
    expect(SLASH_HELP_MARKDOWN).not.toContain('/auto');
    expect(SLASH_HELP_MARKDOWN).not.toContain('/vibe');

    const repo = makeTempDir();
    const s = createSession(repo, 'Prompt Check');
    const prompt = buildConsultationPrompt(repo, s, 'hello', true);
    expect(prompt).toContain('`/cancel`, `/revert`');
    expect(prompt).toContain('cancel, or revert tasks owned by another chat session');
    expect(prompt).not.toContain('/auto');
    expect(prompt).not.toContain('/vibe');
  });

  it('validates /revert as destructive suggested command and persists/normalizes message fields cleanly', () => {
    const validated = validateSuggestedSlashCommand('/revert my-task "fix layout" --no-build');
    expect(validated).toEqual({
      command: '/revert my-task "fix layout" --no-build',
      label: '▶ /revert my-task "fix layout" --no-build',
      destructive: true,
    });
    expect(validateSuggestedSlashCommand('/revert my-task <reason>')).toBeNull();
    expect(extractSuggestedSlashCommands('問題があれば `/revert my-task rollback` を実行してください。')).toEqual([
      { command: '/revert my-task rollback', label: '▶ /revert my-task rollback', destructive: true },
    ]);

    const normalized = normalizeSuggestedCommands([
      null,
      { command: '', label: 'bad' },
      { command: '/merge a', label: '▶ /merge a' },
      { command: '/revert a why', label: '▶ /revert a why', destructive: true },
      ...Array.from({ length: 10 }, (_, i) => ({ command: `/cost --k ${i}`, label: `c${i}` })),
    ]);
    expect(normalized).toHaveLength(8);
    expect(normalized![1]).toEqual({ command: '/revert a why', label: '▶ /revert a why', destructive: true });
    expect(normalizeSuggestedCommands('not-array')).toBeUndefined();

    const repo = makeTempDir();
    const s = createSession(repo, 'Store Compat');
    appendMessage(repo, s.id, {
      role: 'assistant',
      markdown: 'done',
      suggestedCommands: [{ command: '/merge demo-a', label: '▶ /merge demo-a' }],
      revertSlug: 'demo-a',
    });
    upsertMessage(repo, s.id, {
      id: 'm-bad',
      role: 'assistant',
      markdown: 'bad',
      suggestedCommands: [{ command: '   ', label: 'empty' }],
      revertSlug: '../evil',
    });
    const sessionFile = path.join(repo, '.crucible-runtime', 'chat-sessions', `${s.id}.json`);
    const raw = JSON.parse(fs.readFileSync(sessionFile, 'utf8')) as { messages: Array<Record<string, unknown>> };
    raw.messages.push({ id: 'm-legacy', role: 'assistant', markdown: 'legacy', createdAt: new Date().toISOString() });
    raw.messages.push({ id: 'm-corrupt', role: 'assistant', markdown: 'corrupt', createdAt: new Date().toISOString(), suggestedCommands: 'bad', revertSlug: 'BAD SLUG' });
    fs.writeFileSync(sessionFile, JSON.stringify(raw, null, 2), 'utf8');

    const loaded = readSessionFileDetailed(repo, s.id);
    expect(loaded.status).toBe('ok');
    if (loaded.status === 'ok') {
      expect(loaded.session.messages[0]!.revertSlug).toBe('demo-a');
      expect(loaded.session.messages[0]!.suggestedCommands).toEqual([{ command: '/merge demo-a', label: '▶ /merge demo-a' }]);
      expect(loaded.session.messages[1]!.revertSlug).toBeUndefined();
      expect(loaded.session.messages[1]!.suggestedCommands).toBeUndefined();
      expect(loaded.session.messages[2]!.markdown).toBe('legacy');
      expect(loaded.session.messages[3]!.suggestedCommands).toBeUndefined();
      expect(loaded.session.messages[3]!.revertSlug).toBeUndefined();
    }
  });

  it('collectForgeVisualEvidence enforces freshness, 8-item cap, containment, and rejects traversal/symlinks', () => {
    const repo = makeTempDir();
    const outside = makeTempDir('crucible-outside-');
    fs.writeFileSync(path.join(outside, 'secret.png'), 'SECRET', 'utf8');
    fs.writeFileSync(path.join(repo, 'root-leak.png'), 'LEAK', 'utf8');

    const now = Date.now();
    // Stale result rejected completely
    writeE2eArtifacts(repo, 'stale-task', {
      timestamp: new Date(now - 10_000).toISOString(),
      evidenceFiles: [{ relPath: 'shot.png', kind: 'image' }],
    });
    expect(collectForgeVisualEvidence({ repoRoot: repo, slug: 'stale-task', startedAtMs: now })).toEqual({
      attachments: [],
      totalVisualCount: 0,
      overflowCount: 0,
    });

    // Fresh run with 10 media items + text log + invalid traversal/escape items
    const junctionDir = path.join(repo, '.crucible-runtime', 'e2e', 'demo-task', 'evidence', 'escape-dir');
    fs.mkdirSync(path.dirname(junctionDir), { recursive: true });
    fs.symlinkSync(outside, junctionDir, process.platform === 'win32' ? 'junction' : 'dir');

    const manyMedia = [
      { relPath: 'console.log', kind: 'text' },
      { relPath: 'shot-1.png', kind: 'image' },
      { relPath: 'flow.mp4', kind: 'video' },
      { relPath: '../root-leak.png', kind: 'image', archivedPath: '.crucible-runtime/e2e/demo-task/evidence/../../../root-leak.png', createFile: false },
      { relPath: 'abs.png', kind: 'image', archivedPath: '/etc/passwd', createFile: false },
      { relPath: 'win.png', kind: 'image', archivedPath: 'C:\\temp\\x.png', createFile: false },
      { relPath: 'outside-e2e.png', kind: 'image', archivedPath: 'root-leak.png', createFile: false },
      { relPath: 'escape-dir/secret.png', kind: 'image', createFile: false },
      ...Array.from({ length: 8 }, (_, i) => ({ relPath: `sub/extra-${i}.png`, kind: 'image' })),
    ];
    writeE2eArtifacts(repo, 'demo-task', {
      timestamp: new Date(now - 500).toISOString(),
      passed: true,
      cacheHit: true,
      evidenceFiles: manyMedia,
    });

    const collected = collectForgeVisualEvidence({ repoRoot: repo, slug: 'demo-task', startedAtMs: now });
    expect(MAX_FORGE_VISUAL_ATTACHMENTS).toBe(8);
    expect(collected.passed).toBe(true);
    expect(collected.cacheHit).toBe(true);
    expect(collected.reportRelPath).toBe('.crucible-runtime/e2e/demo-task-report.md');
    expect(collected.attachments).toHaveLength(8);
    expect(collected.totalVisualCount).toBe(10);
    expect(collected.overflowCount).toBe(2);
    expect(collected.attachments[0]).toEqual({
      path: '.crucible-runtime/e2e/demo-task/evidence/shot-1.png',
      label: 'shot-1.png',
      isImage: true,
    });
    expect(collected.attachments[1]).toEqual({
      path: '.crucible-runtime/e2e/demo-task/evidence/flow.mp4',
      label: 'flow.mp4',
      isImage: false,
      isVideo: true,
    });
    expect(collected.attachments.some((a) => a.path.includes('secret') || a.path.includes('root-leak'))).toBe(false);
  });

  it('formats routine PASS, blind PASS, E2E PASS/FAIL, AutoAccept ACCEPTED/FAILED, and /revert via startSlashCommand', async () => {
    const repo = makeTempDir();
    const makeFakeCli = (name: string, lines: string[], exitCode = 0): string => {
      const file = path.join(repo, `${name}.cjs`);
      fs.writeFileSync(
        file,
        `${lines.join('\n')}\nprocess.exit(${exitCode});\n`,
        'utf8',
      );
      return file;
    };

    const runCli = (cmd: string, cliPath: string) =>
      new Promise<{ ok: boolean; md: string; err?: string; meta?: Record<string, unknown> }>((resolve) => {
        startSlashCommand({
          repoRoot: repo,
          parsed: parseSlashCommand(cmd)!,
          cliPath,
          onDone: (md, meta) => resolve({ ok: true, md, meta: meta as Record<string, unknown> }),
          onError: (err, details) => resolve({ ok: false, md: details?.markdown ?? '', err, meta: details as Record<string, unknown> }),
        });
      });

    // 1. Routine verify-only PASS
    const routineCli = makeFakeCli('routine', [
      'console.log("Forge: task-a (1234567)");',
      'console.log("Verify: PASS | LOC 100 (uncapped)");',
      'console.log("Surgeon [standard/neon]: Done");',
      'console.log("Blind: skipped (routine verify-only) | canAccept=true");',
      'console.log("Next: crucible accept task-a");',
    ]);
    const r1 = await runCli('/run task-a', routineCli);
    expect(r1.ok).toBe(true);
    expect(r1.md).toContain('### ✅ Run complete: `task-a`');
    expect(r1.meta?.['suggestedCommands']).toEqual([
      { command: '/merge task-a', label: '▶ /merge task-a' },
      { command: '/review task-a', label: '▶ /review task-a' },
    ]);

    // 2. Blind PASS with trial report
    fs.mkdirSync(path.join(repo, 'docs', 'trials'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'docs', 'trials', 'task-b.md'), '# Trial\n', 'utf8');
    const blindCli = makeFakeCli('blind', [
      'console.log("Forge: task-b (1234567)");',
      'console.log("Verify: PASS | LOC 120 (uncapped)");',
      'console.log("Verdict: ACCEPT | canAccept=true | pending=[]");',
      'console.log("Next: crucible accept task-b");',
    ]);
    const r2 = await runCli('/run task-b --review', blindCli);
    expect(r2.ok).toBe(true);
    expect(r2.md).toContain('[Blind Trial report (task-b)](docs/trials/task-b.md)');
    expect(r2.meta?.['suggestedCommands']).toEqual([{ command: '/merge task-b', label: '▶ /merge task-b' }]);

    // 3. E2E FAIL (exit code 1) with images/videos & [forge] stderr preserved in details.stderr
    const e2eFailCli = makeFakeCli('e2e-fail', [
      'console.error("[forge 00:02] running e2e");',
      'console.log("Forge: task-c (1234567)");',
      'console.log("Verify: PASS | LOC 120 (uncapped)");',
      'console.log("E2E: FAIL | evidence=2 | findings=1 blocking");',
      'console.log("Blind: skipped (routine verify-only) | canAccept=false");',
      'console.log("Next: fix e2e");',
    ], 1);
    writeE2eArtifacts(repo, 'task-c', {
      passed: false,
      evidenceFiles: [
        { relPath: 'broken.png', kind: 'image' },
        { relPath: 'repro.mp4', kind: 'video' },
      ],
    });
    const r3 = await runCli('/run task-c', e2eFailCli);
    expect(r3.ok).toBe(false);
    expect(r3.err).toBe('E2E: FAIL | evidence=2 | findings=1 blocking');
    expect(r3.md).toContain('### ❌ Verification failed: `task-c`');
    expect(r3.md).toContain('[E2E report (task-c)](.crucible-runtime/e2e/task-c-report.md)');
    expect(r3.meta?.['stderr']).toContain('[forge 00:02]');
    expect(r3.meta?.['attachments']).toHaveLength(2);
    expect(r3.meta?.['suggestedCommands']).toBeUndefined();

    // 4. AutoAccept ACCEPTED + E2E PASS with overflow
    const autoAcceptCli = makeFakeCli('auto-ok', [
      'console.log("Forge: task-d (1234567)");',
      'console.log("Verify: PASS | LOC 100 (uncapped)");',
      'console.log("E2E: PASS | evidence=9 | findings=0 blocking");',
      'console.log("Blind: skipped (routine verify-only) | canAccept=true");',
      'console.log("AutoAccept: ACCEPTED -> deadbee");',
    ]);
    writeE2eArtifacts(repo, 'task-d', {
      passed: true,
      evidenceFiles: Array.from({ length: 9 }, (_, i) => ({ relPath: `img-${i}.png`, kind: 'image' })),
    });
    const r4 = await runCli('/run task-d --auto-merge', autoAcceptCli);
    expect(r4.ok).toBe(true);
    expect(r4.md).toContain('### ✅ Run complete · merged automatically: `task-d`');
    expect(r4.md).toContain('`/revert task-d <reason>`');
    expect(r4.md).toContain('+1 more');
    expect(r4.meta?.['autoAccepted']).toBe(true);
    expect(r4.meta?.['attachments']).toHaveLength(8);
    expect(r4.meta?.['suggestedCommands']).toBeUndefined();

    // 5. AutoAccept FAILED (exit code 0, worktree preserved + /merge recovery button)
    const autoFailCli = makeFakeCli('auto-fail', [
      'console.log("Forge: task-e (1234567)");',
      'console.log("Verify: PASS | LOC 100 (uncapped)");',
      'console.log("Blind: skipped (routine verify-only) | canAccept=true");',
      'console.log("AutoAccept: FAILED (worktree preserved) | merge conflict");',
      'console.log("/merge task-e");',
    ]);
    const r5 = await runCli('/run task-e --auto-merge', autoFailCli);
    expect(r5.ok).toBe(true);
    expect(r5.md).toContain('### ⚠️ Run complete (automatic merge failed · worktree retained): `task-e`');
    expect(r5.md).not.toContain('\n- /merge task-e');
    expect(r5.meta?.['suggestedCommands']).toEqual([{ command: '/merge task-e', label: '▶ /merge task-e' }]);

    // 6. /revert formatted output
    const revertCli = makeFakeCli('rev', [
      'console.log("Reverted task-d (deadbee) -> cafebabe");',
      'console.log("Post-mortem saved to docs/discards/task-d.md");',
      'console.log("Knowledge card saved to docs/knowledge/k1.md");',
      'console.log("Deprecated knowledge card docs/knowledge/k0.md");',
    ]);
    const r6 = await runCli('/revert task-d "ui broken"', revertCli);
    expect(r6.ok).toBe(true);
    expect(r6.md).toContain('### ↩️ Revert complete: `task-d`');
    expect(r6.md).toContain('[docs/discards/task-d.md](docs/discards/task-d.md)');
    expect(r6.md).toContain('[docs/knowledge/k1.md](docs/knowledge/k1.md)');
    expect(r6.md).toContain('[docs/knowledge/k0.md](docs/knowledge/k0.md)');
    expect(formatRevertSlashOutput('task-d', 'plain text')).toBeNull();
    // Ensure unused import lint isn't triggered by using formatForgeSlashResult directly
    expect(formatForgeSlashResult({ repoRoot: repo, slug: 'x', stdout: 'raw', exitCode: 0, startedAtMs: Date.now() }).isForgeDigest).toBe(false);

    // 7. Modern canMerge=true/false digest lines are parsed accurately (not ignored in favor of exitCode).
    const mergeBlocked = formatForgeSlashResult({
      repoRoot: repo,
      slug: 'task-cm-block',
      stdout: [
        'Forge: task-cm-block (1234567)',
        'Verify: PASS | LOC 50 (uncapped)',
        'Verdict: INCOMPLETE (required-evaluator-missing) | canMerge=false | pending=[codex]',
      ].join('\n'),
      exitCode: 0,
      startedAtMs: Date.now(),
    });
    expect(mergeBlocked.canAccept).toBe(false);
    const mergeOk = formatForgeSlashResult({
      repoRoot: repo,
      slug: 'task-cm-ok',
      stdout: [
        'Forge: task-cm-ok (1234567)',
        'Verify: PASS | LOC 50 (uncapped)',
        'Verdict: APPROVE | canMerge=true | pending=[]',
      ].join('\n'),
      exitCode: 0,
      startedAtMs: Date.now(),
    });
    expect(mergeOk.canAccept).toBe(true);
  });

  it('ChatViewProvider enriches assistant attachments ephemally, syncs auto-accept ownership, guards /revert, and runs promptRevert', async () => {
    const repo = makeTempDir();
    const s1 = createSession(repo, 'Session One');
    const s2 = createSession(repo, 'Session Two');

    let nextAction: 'forge-auto' | 'forge-fail' | 'merge' | 'revert' = 'forge-auto';
    const { provider, posted, slashCalls, warnings, inputBoxCalls } = createProviderHarness(repo, {
      inputBoxReply: 'layout\nbroken "header"',
      warningReply: 'Run',
      onSlashStart: (p) => {
        if (nextAction === 'forge-auto') {
          p.onDone?.('### ✅ Run complete · merged automatically: `alpha-task`', {
            autoAccepted: true,
            attachments: [{ path: '.crucible-runtime/e2e/alpha-task/evidence/shot.png', label: 'shot.png', isImage: true }],
          });
        } else if (nextAction === 'forge-fail') {
          p.onError?.('E2E: FAIL', {
            exitCode: 1,
            markdown: '### ❌ Verification failed: `beta-task`',
            attachments: [{ path: '.crucible-runtime/e2e/beta-task/evidence/fail.png', label: 'fail.png', isImage: true }],
          });
        } else if (nextAction === 'merge') {
          p.onDone?.('Accepted beta-task');
        } else {
          p.onDone?.('### ↩️ Revert complete: `alpha-task`');
        }
      },
    });

    writeE2eArtifacts(repo, 'alpha-task', { evidenceFiles: [{ relPath: 'shot.png', kind: 'image' }] });
    writeE2eArtifacts(repo, 'beta-task', { passed: false, evidenceFiles: [{ relPath: 'fail.png', kind: 'image' }] });

    await provider.handleMessage({ type: 'switchSession', sessionId: s1.id });
    nextAction = 'forge-auto';
    await provider.handleMessage({ type: 'send', sessionId: s1.id, text: '/run alpha-task --auto-merge' });

    // Ownership released & activeSlug cleared on autoAccepted=true
    expect(getTaskOwner(repo, 'alpha-task')).toBeNull();
    expect(getTaskOwner(repo, 'alpha-task', { includeClosed: true })?.closedReason).toBe('accepted');
    expect(getSession(repo, s1.id)?.activeSlug).toBeUndefined();

    // Ephemeral previewUri in postState, NOT on disk; revertSlug attached
    const persisted = getSession(repo, s1.id)!.messages.at(-1)!;
    expect(persisted.attachments?.[0]).toEqual({ path: '.crucible-runtime/e2e/alpha-task/evidence/shot.png', label: 'shot.png', isImage: true });
    expect((persisted.attachments?.[0] as unknown as Record<string, unknown>)['previewUri']).toBeUndefined();
    expect(persisted.revertSlug).toBe('alpha-task');

    const lastStateMsgs = posted.at(-1)!['messages'] as Array<Record<string, unknown>>;
    const lastViewMsg = lastStateMsgs.at(-1)!;
    expect((lastViewMsg['attachments'] as Array<Record<string, unknown>>)[0]!['previewUri']).toContain('vscode-resource');
    expect(lastViewMsg['revertSlug']).toBe('alpha-task');

    // Cross-session /revert guard blocks active task owned by s1, while allowing closed alpha-task
    claimTaskOwnership(repo, s1.id, 'beta-task');
    await provider.handleMessage({ type: 'switchSession', sessionId: s2.id });
    const callsBeforeBlocked = slashCalls.length;
    await provider.handleMessage({ type: 'send', sessionId: s2.id, text: '/revert beta-task why' });
    expect(slashCalls).toHaveLength(callsBeforeBlocked);
    expect((posted.at(-1)!['messages'] as Array<Record<string, unknown>>).at(-1)!['taskGuardView']).toMatchObject({
      slug: 'beta-task',
      stillOwnedByOther: true,
    });

    // promptRevert triggers showInputBox, sanitizes quotes/newlines, and runs /revert on closed alpha-task
    nextAction = 'revert';
    await provider.handleMessage({ type: 'promptRevert', slug: 'alpha-task', sessionId: s2.id });
    expect(inputBoxCalls).toHaveLength(1);
    expect(slashCalls.at(-1)!.parsed).toEqual({
      kind: 'cli',
      command: 'revert',
      cliArgs: ['revert', 'alpha-task', '--reason', "layout broken 'header'"],
      slug: 'alpha-task',
    });

    // Destructive runSuggestedCommand modal confirmation for /revert
    await provider.handleMessage({ type: 'runSuggestedCommand', command: '/revert alpha-task "via modal"', sessionId: s2.id });
    expect(warnings.at(-1)?.args).toEqual([{ modal: true }, 'Run']);
    expect(slashCalls.at(-1)!.parsed).toMatchObject({ command: 'revert', slug: 'alpha-task' });

    // Failing /run retains markdown + error + attachments; /merge attaches revertSlug
    await provider.handleMessage({ type: 'switchSession', sessionId: s1.id });
    nextAction = 'forge-fail';
    await provider.handleMessage({ type: 'send', sessionId: s1.id, text: '/run beta-task' });
    const failMsg = (posted.at(-1)!['messages'] as Array<Record<string, unknown>>).at(-1)!;
    expect(failMsg['markdown']).toContain('Verification failed');
    expect(failMsg['error']).toContain('E2E: FAIL');
    expect((failMsg['attachments'] as Array<Record<string, unknown>>)[0]!['previewUri']).toContain('vscode-resource');

    nextAction = 'merge';
    await provider.handleMessage({ type: 'send', sessionId: s1.id, text: '/merge beta-task' });
    expect((posted.at(-1)!['messages'] as Array<Record<string, unknown>>).at(-1)!['revertSlug']).toBe('beta-task');
    // postState preserves providerBadge==='cli' non-auto-extraction when suggestedCommands absent, and re-validates explicit suggestedCommands
    appendMessage(repo, s1.id, { role: 'assistant', markdown: 'CLI note `/merge should-not-extract`', providerBadge: 'cli' });
    appendMessage(repo, s1.id, {
      role: 'assistant',
      markdown: 'Forged',
      providerBadge: 'cli',
      suggestedCommands: [
        { command: '/goal forbidden', label: 'bad' },
        { command: '/merge beta-task', label: '▶ /merge beta-task' },
      ],
    });
    await provider.handleMessage({ type: 'switchSession', sessionId: s1.id });
    const postMsgs = posted.at(-1)!['messages'] as Array<Record<string, unknown>>;
    expect(postMsgs.at(-2)!['suggestedCommands']).toBeUndefined();
    expect(postMsgs.at(-1)!['suggestedCommands']).toEqual([{ command: '/merge beta-task', label: '▶ /merge beta-task' }]);

    // promptRevert aborts cleanly on cancel and when busy
    const cancelHarness = createProviderHarness(repo, { inputBoxReply: undefined });
    await cancelHarness.provider.handleMessage({ type: 'switchSession', sessionId: s2.id });
    await cancelHarness.provider.handleMessage({ type: 'promptRevert', slug: 'alpha-task', sessionId: s2.id });
    expect(cancelHarness.slashCalls).toHaveLength(0);

    const busyHarness = createProviderHarness(repo, { inputBoxReply: 'valid reason' });
    await busyHarness.provider.handleMessage({ type: 'switchSession', sessionId: s2.id });
    await busyHarness.provider.handleMessage({ type: 'send', sessionId: s2.id, text: '/overview' });
    await busyHarness.provider.handleMessage({ type: 'promptRevert', slug: 'alpha-task', sessionId: s2.id });
    expect(busyHarness.warnings.at(-1)?.message).toBe('Wait for the current operation to finish.');
    expect(busyHarness.slashCalls).toHaveLength(1);
    releaseTaskOwnership(repo, 'beta-task', 'accepted');
  });

  it('webview HTML renders assistant media in fresh and live-promoted paths and handles revert-prompt-btn clicks', () => {
    const { html, getEl, posted, sendState } = createWebviewDomHarness();
    expect(html.match(/\sstyle="/g) ?? []).toHaveLength(0);
    expect(html).not.toContain('/auto');
    expect(html).not.toContain('/vibe');
    expect(html).toContain('/revert');
    expect(html).toContain('[--auto-merge|--no-auto-merge]');

    // 1. Fresh render with assistant image + video + suggested + revertSlug
    sendState({
      type: 'state',
      sessions: [{ id: 's1', title: 'S1', displayTitle: 'S1', preview: '', previewKind: 'assistant', searchText: 'S1', messageCount: 1, updatedAt: '2026-12-10T00:00:00Z', lastActivityAt: '2026-12-10T00:00:00Z' }],
      activeId: 's1',
      runningIds: [],
      running: false,
      messages: [
        {
          id: 'm1',
          role: 'assistant',
          markdown: 'Forge done',
          html: '<p>Forge done</p>',
          providerBadge: 'cli',
          attachments: [
            { path: '.crucible-runtime/e2e/t/evidence/a.png', label: 'a.png', isImage: true, previewUri: 'https://file+.vscode-resource.vscode-cdn.net/a.png' },
            { path: '.crucible-runtime/e2e/t/evidence/b.mp4', label: 'b.mp4', isImage: false, isVideo: true, previewUri: 'https://file+.vscode-resource.vscode-cdn.net/b.mp4' },
          ],
          suggestedCommands: [{ command: '/merge t', label: '▶ /merge t' }],
          revertSlug: 't',
        },
      ],
    });
    const tlHtml = getEl('timeline').innerHTML;
    expect(tlHtml).toContain('class="msg-atts"');
    expect(tlHtml).toContain('class="msg-img-btn"');
    expect(tlHtml).toContain('class="msg-video-player"');
    expect(tlHtml).toContain('class="suggested-cmd-btn is-destructive revert-prompt-btn" data-revert-slug="t"');

    // Click revert button -> posts promptRevert (not runSuggestedCommand)
    const tl = getEl('timeline');
    const revertBtn = tl.querySelector('button.revert-prompt-btn')!;
    tl.dispatch('click', { target: revertBtn });
    expect(posted.at(-1)).toEqual({ type: 'promptRevert', slug: 't', sessionId: 's1' });

    // 2. Live promotion (canPromote) path: running -> finished with attachments + revertSlug
    sendState({
      type: 'state',
      sessions: [{ id: 's1', title: 'S1', displayTitle: 'S1', preview: '', previewKind: 'assistant', searchText: 'S1', messageCount: 2, updatedAt: '2026-12-10T00:00:00Z', lastActivityAt: '2026-12-10T00:00:00Z' }],
      activeId: 's1',
      runningIds: ['s1'],
      running: true,
      runningBadge: 'cli',
      messages: [
        {
          id: 'm1',
          role: 'assistant',
          markdown: 'Forge done',
          html: '<p>Forge done</p>',
          providerBadge: 'cli',
          attachments: [
            { path: '.crucible-runtime/e2e/t/evidence/a.png', label: 'a.png', isImage: true, previewUri: 'https://file+.vscode-resource.vscode-cdn.net/a.png' },
          ],
          revertSlug: 't',
        },
      ],
    });
    // While running, revert button is disabled and ignores clicks
    const btnWhileRunning = tl.querySelector('button.revert-prompt-btn')!;
    expect(btnWhileRunning.disabled).toBe(true);
    const postedBefore = posted.length;
    tl.dispatch('click', { target: btnWhileRunning });
    expect(posted).toHaveLength(postedBefore);

    sendState({
      type: 'state',
      sessions: [{ id: 's1', title: 'S1', displayTitle: 'S1', preview: '', previewKind: 'assistant', searchText: 'S1', messageCount: 2, updatedAt: '2026-12-10T00:00:00Z', lastActivityAt: '2026-12-10T00:00:00Z' }],
      activeId: 's1',
      runningIds: [],
      running: false,
      messages: [
        {
          id: 'm1',
          role: 'assistant',
          markdown: 'Forge done',
          html: '<p>Forge done</p>',
          providerBadge: 'cli',
          attachments: [
            { path: '.crucible-runtime/e2e/t/evidence/a.png', label: 'a.png', isImage: true, previewUri: 'https://file+.vscode-resource.vscode-cdn.net/a.png' },
          ],
          revertSlug: 't',
        },
        {
          id: 'm2',
          role: 'assistant',
          markdown: 'Live forge',
          html: '<p>Live forge</p>',
          providerBadge: 'cli',
          attachments: [
            { path: '.crucible-runtime/e2e/t2/evidence/live.png', label: 'live.png', isImage: true, previewUri: 'https://file+.vscode-resource.vscode-cdn.net/live.png' },
          ],
          revertSlug: 't2',
        },
      ],
    });
    const promotedHtml = tl.innerHTML;
    expect(promotedHtml).toContain('live.png');
    expect(promotedHtml).toContain('data-revert-slug="t2"');
  });
});
