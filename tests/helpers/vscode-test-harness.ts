import * as path from 'node:path';
import { buildChatWebviewHtml } from '../../vscode-extension/src/chat/chat-view-html.js';
import type {
  Disposable, ExtensionContext, FileSystemWatcher, QuickPickItem, StatusBarItem, Terminal, Uri, VscodeApi, WebviewView,
} from '../../vscode-extension/src/shared/vscode-api.js';

export class MockDisposable implements Disposable {
  disposed = false;
  private readonly onDisposeFn?: (() => void) | undefined;
  constructor(onDispose?: () => void) { this.onDisposeFn = onDispose; }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.onDisposeFn?.();
  }
  static from(...disposables: ReadonlyArray<{ dispose(): unknown }>): MockDisposable {
    return new MockDisposable(() => { for (const d of disposables) d.dispose(); });
  }
}

export class MockEventEmitter<T> implements Disposable {
  private readonly listeners = new Set<(event: T) => unknown>();
  private readonly onListenerDispose?: (() => void) | undefined;
  disposed = false;
  constructor(onListenerDispose?: () => void) { this.onListenerDispose = onListenerDispose; }
  readonly event = (listener: (event: T) => unknown): Disposable => {
    this.listeners.add(listener);
    return new MockDisposable(() => { if (this.listeners.delete(listener)) this.onListenerDispose?.(); });
  };
  get listenerCount(): number { return this.listeners.size; }
  fire(data: T): void { for (const listener of [...this.listeners]) listener(data); }
  dispose(): void { this.disposed = true; this.listeners.clear(); }
}

export const MockConfigurationTarget = { Global: 1, Workspace: 2, WorkspaceFolder: 3 } as const;

export interface MockVscodeApi extends VscodeApi {
  readonly EventEmitter: typeof MockEventEmitter;
  readonly Disposable: typeof MockDisposable;
  readonly ConfigurationTarget: typeof MockConfigurationTarget;
}

export interface VscodeMockOptions {
  workspaceRoot?: string | undefined;
  workspaceFolders?: readonly { readonly uri: Uri; readonly name: string }[] | undefined;
  cliPath?: string | undefined;
  config?: Readonly<Record<string, unknown>> | undefined;
  availableCommands?: string[] | undefined;
  failingCommands?: ReadonlySet<string> | undefined;
  activeColorThemeKind?: number | undefined;
  windowFocused?: boolean | undefined;
  trackWindowFocus?: boolean | undefined;
  appName?: string | undefined;
  omitEnv?: boolean | undefined;
  openDialogPick?: readonly Uri[] | undefined;
  overrides?: {
    window?: Partial<VscodeApi['window']>;
    workspace?: Partial<VscodeApi['workspace']>;
    commands?: Partial<VscodeApi['commands']>;
    env?: Partial<NonNullable<VscodeApi['env']>>;
    Range?: VscodeApi['Range'];
    Uri?: Partial<VscodeApi['Uri']>;
    ViewColumn?: VscodeApi['ViewColumn'];
  };
}

export interface VscodeMockHarness {
  vscode: MockVscodeApi;
  context: ExtensionContext;
  statusItems: Array<StatusBarItem & { shown: boolean; disposed: boolean }>;
  terminals: Array<Terminal & { sent: string[]; disposed?: boolean }>;
  watchers: Array<{ glob: string; disposed: boolean; fireCreate: () => void; fireChange: () => void }>;
  fireColorThemeChange: (kind: number) => void;
  fireWindowFocusChange: (focused: boolean) => void;
  readonly windowFocusListenerCount: number;
  readonly windowFocusDisposeCount: number;
  configValues: Record<string, unknown>;
  registered: Map<string, (...args: unknown[]) => unknown>;
  executed: Array<{ command: string; rest: unknown[] }>;
  openedDocs: string[];
  openedDocCalls: Array<{ fsPath: string; options?: unknown }>;
  externalOpened: string[];
  infoMessages: string[];
  infoMessageQueue: Array<string | undefined>;
  warningMessages: string[];
  errorMessages: string[];
  quickPickQueue: Array<string | undefined>;
  quickPickItemsLog: Array<readonly QuickPickItem[]>;
  inputBoxQueue: Array<string | undefined>;
}

export function createVscodeMock(options: VscodeMockOptions = {}): VscodeMockHarness {
  const statusItems: VscodeMockHarness['statusItems'] = [];
  const terminals: VscodeMockHarness['terminals'] = [];
  const watchers: VscodeMockHarness['watchers'] = [];
  const themeEmitter = new MockEventEmitter<{ readonly kind: number }>();
  let activeThemeKind = options.activeColorThemeKind;
  let windowFocused = options.windowFocused ?? true;
  let windowFocusDisposeCount = 0;
  const windowFocusEmitter = new MockEventEmitter<{ readonly focused: boolean }>(() => { windowFocusDisposeCount += 1; });
  const configValues: Record<string, unknown> = {
    coordinatorIsolation: false,
    singleCoordinatorChat: false,
    ...(options.config ?? {}),
  };
  const registered = new Map<string, (...args: unknown[]) => unknown>();
  const executed: VscodeMockHarness['executed'] = [];
  const openedDocs: string[] = [];
  const openedDocCalls: VscodeMockHarness['openedDocCalls'] = [];
  const externalOpened: string[] = [];
  const infoMessages: string[] = [];
  const infoMessageQueue: Array<string | undefined> = [];
  const warningMessages: string[] = [];
  const errorMessages: string[] = [];
  const quickPickQueue: Array<string | undefined> = [];
  const quickPickItemsLog: Array<readonly QuickPickItem[]> = [];
  const inputBoxQueue: Array<string | undefined> = [];
  const cliPath = options.cliPath ?? '';

  const baseWindow: VscodeApi['window'] = {
    terminals,
    get activeColorTheme() { return activeThemeKind === undefined ? undefined : { kind: activeThemeKind }; },
    onDidChangeActiveColorTheme: themeEmitter.event,
    ...(options.trackWindowFocus
      ? { state: { get focused() { return windowFocused; } }, onDidChangeWindowState: windowFocusEmitter.event }
      : {}),
    ...(options.openDialogPick !== undefined ? { showOpenDialog: async () => options.openDialogPick } : {}),
    createStatusBarItem: () => {
      const item: VscodeMockHarness['statusItems'][number] = {
        text: '', tooltip: undefined, command: undefined, shown: false, disposed: false,
        show() { item.shown = true; },
        dispose() { item.disposed = true; },
      };
      statusItems.push(item);
      return item;
    },
    createTerminal: (termOptions) => {
      const term: VscodeMockHarness['terminals'][number] = {
        name: termOptions.name, exitStatus: undefined, sent: [],
        show() {},
        sendText(text) { term.sent.push(text); },
      };
      terminals.push(term);
      return term;
    },
    showQuickPick: async <T extends QuickPickItem>(items: readonly T[]) => {
      quickPickItemsLog.push(items);
      const next = quickPickQueue.shift();
      return next === undefined ? items[0] : items.find((i) => i.label === next);
    },
    showInputBox: async () => inputBoxQueue.shift(),
    showInformationMessage: async (msg, ...items) => {
      infoMessages.push(msg);
      const next = infoMessageQueue.shift();
      return next !== undefined && items.includes(next) ? next : undefined;
    },
    showWarningMessage: async (msg) => { warningMessages.push(msg); return undefined; },
    showErrorMessage: async (msg) => { errorMessages.push(msg); return undefined; },
    showTextDocument: async (uri, docOptions) => {
      openedDocs.push(uri.fsPath);
      openedDocCalls.push(docOptions !== undefined ? { fsPath: uri.fsPath, options: docOptions } : { fsPath: uri.fsPath });
    },
    ...options.overrides?.window,
  };

  const baseWorkspaceFolders = options.workspaceFolders !== undefined
    ? options.workspaceFolders
    : options.workspaceRoot
      ? [{ uri: { fsPath: options.workspaceRoot }, name: path.basename(options.workspaceRoot) }]
      : undefined;

  const baseWorkspace: VscodeApi['workspace'] = {
    workspaceFolders: baseWorkspaceFolders,
    getConfiguration: () => ({
      get: <T>(key: string, defaultValue?: T): T | undefined => {
        if (Object.prototype.hasOwnProperty.call(configValues, key)) return configValues[key] as T;
        if (key === 'cliPath') return cliPath as T;
        return defaultValue;
      },
    }),
    createFileSystemWatcher: (globPattern): FileSystemWatcher => {
      const createEmitter = new MockEventEmitter<Uri>();
      const changeEmitter = new MockEventEmitter<Uri>();
      const deleteEmitter = new MockEventEmitter<Uri>();
      const entry = {
        glob: globPattern, disposed: false,
        fireCreate: () => createEmitter.fire({ fsPath: '' }),
        fireChange: () => changeEmitter.fire({ fsPath: '' }),
      };
      watchers.push(entry);
      return { dispose() { entry.disposed = true; }, onDidCreate: createEmitter.event, onDidChange: changeEmitter.event, onDidDelete: deleteEmitter.event };
    },
    ...options.overrides?.workspace,
  };

  const baseCommands: VscodeApi['commands'] = {
    registerCommand: (id, cb) => {
      registered.set(id, cb);
      return new MockDisposable(() => { registered.delete(id); });
    },
    ...(options.availableCommands ? { getCommands: async () => options.availableCommands! } : {}),
    executeCommand: async <T = unknown>(command: string, ...rest: unknown[]) => {
      executed.push({ command, rest });
      if (options.failingCommands?.has(command)) throw new Error(`Command failed: ${command}`);
      const handler = registered.get(command);
      return (handler ? await handler(...rest) : undefined) as T;
    },
    ...options.overrides?.commands,
  };

  const envObj: VscodeApi['env'] = options.omitEnv
    ? undefined
    : {
        ...(options.appName !== undefined ? { appName: options.appName } : {}),
        openExternal: async (uri) => { externalOpened.push(uri.fsPath); return true; },
        ...options.overrides?.env,
      };

  const vscode: MockVscodeApi = {
    StatusBarAlignment: { Left: 1, Right: 2 },
    ColorThemeKind: { Light: 1, Dark: 2, HighContrast: 3, HighContrastLight: 4 },
    ...(options.overrides?.ViewColumn !== undefined ? { ViewColumn: options.overrides.ViewColumn } : {}),
    ...(options.overrides?.Range !== undefined ? { Range: options.overrides.Range } : {}),
    Uri: { file: (fsPath: string): Uri => ({ fsPath }), parse: (value: string): Uri => ({ fsPath: value, toString: () => value }), ...options.overrides?.Uri },
    ...(envObj !== undefined ? { env: envObj } : {}),
    window: baseWindow,
    workspace: baseWorkspace,
    commands: baseCommands,
    EventEmitter: MockEventEmitter,
    Disposable: MockDisposable,
    ConfigurationTarget: MockConfigurationTarget,
  };

  return {
    vscode, context: { subscriptions: [] }, statusItems, terminals, watchers,
    fireColorThemeChange: (kind: number) => { activeThemeKind = kind; themeEmitter.fire({ kind }); },
    fireWindowFocusChange: (focused: boolean) => { windowFocused = focused; windowFocusEmitter.fire({ focused }); },
    get windowFocusListenerCount() { return windowFocusEmitter.listenerCount; },
    get windowFocusDisposeCount() { return windowFocusDisposeCount; },
    configValues, registered, executed, openedDocs, openedDocCalls, externalOpened,
    infoMessages, infoMessageQueue, warningMessages, errorMessages, quickPickQueue, quickPickItemsLog, inputBoxQueue,
  };
}

export interface MockWebviewViewOptions {
  initialVisible?: boolean | undefined;
  cspSource?: string | undefined;
  asWebviewUri?: ((localResource: Uri) => Uri) | undefined;
  onDispose?: (() => void) | undefined;
}

export interface MockWebviewViewHarness {
  view: WebviewView;
  posted: Array<Record<string, unknown>>;
  setVisible: (visible: boolean) => void;
  fireMessage: (message: unknown) => void;
  disposeView: () => void;
  getDisposedCount: () => number;
  resolveOn: (provider: { resolveWebviewView(view: WebviewView, context: unknown, token: { isCancellationRequested: boolean }): unknown }) => void;
}

export function createMockWebviewView(options: MockWebviewViewOptions = {}): MockWebviewViewHarness {
  let visible = options.initialVisible ?? true;
  let disposedCount = 0;
  const posted: Array<Record<string, unknown>> = [];
  const visEmitter = new MockEventEmitter<void>(() => { disposedCount += 1; });
  const disposeEmitter = new MockEventEmitter<void>(() => { disposedCount += 1; });
  const msgEmitter = new MockEventEmitter<unknown>(() => { disposedCount += 1; });

  const view: WebviewView = {
    get visible() { return visible; },
    webview: {
      ...(options.cspSource !== undefined ? { cspSource: options.cspSource } : {}),
      options: {}, html: '',
      ...(options.asWebviewUri ? { asWebviewUri: options.asWebviewUri } : {}),
      postMessage: async (message) => { posted.push(message as Record<string, unknown>); return true; },
      onDidReceiveMessage: msgEmitter.event,
    },
    onDidChangeVisibility: visEmitter.event,
    onDidDispose: (listener) => disposeEmitter.event(() => { options.onDispose?.(); listener(); }),
  };

  return {
    view, posted,
    setVisible(next: boolean) { visible = next; visEmitter.fire(); },
    fireMessage(message: unknown) { msgEmitter.fire(message); },
    disposeView() { disposeEmitter.fire(); },
    getDisposedCount() { return disposedCount; },
    resolveOn(provider) { provider.resolveWebviewView(view, {}, { isCancellationRequested: false }); },
  };
}

const VOID_TAGS = new Set(['BR', 'HR', 'INPUT', 'IMG', 'META', 'LINK']);
const decodeEnt = (s: string): string =>
  s.replace(/&(amp|lt|gt|quot|#39);/g, (_, k: string) =>
    k === 'amp' ? '&' : k === 'lt' ? '<' : k === 'gt' ? '>' : k === 'quot' ? '"' : "'",
  );
const encodeEnt = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const camelToKebab = (s: string): string => s.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
const kebabToCamel = (s: string): string => s.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());

export interface FocusOptions { preventScroll?: boolean; }

export interface MiniDomEvent {
  type: string;
  key?: string;
  keyCode?: number;
  isComposing?: boolean;
  target?: MiniElement | null;
  data?: unknown;
  defaultPrevented: boolean;
  stopped: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

export class MiniNode {
  readonly nodeType: number;
  parentNode: MiniElement | null = null;
  constructor(nodeType: number) { this.nodeType = nodeType; }
  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentNode.childNodes.length ? this.parentNode.childNodes[idx + 1]! : null;
  }
}

export class MiniText extends MiniNode {
  data: string;
  constructor(data = '') { super(3); this.data = data; }
  get textContent(): string { return this.data; }
  set textContent(v: string) { this.data = String(v); }
  appendData(s: string): void { this.data += s; }
}

interface MiniElementHooks {
  registerElement: (id: string, el: MiniElement) => void;
  getElementById: (id: string) => MiniElement | undefined;
  onFocus: (el: MiniElement, opts?: FocusOptions) => void;
}

function matchesSingleMiniSel(el: MiniElement, rawSel: string): boolean {
  let rest = rawSel.trim();
  if (!rest) return false;
  const attrMatches: Array<[string, string | null]> = [];
  rest = rest.replace(/\[([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:="([^"]*)")?\]/g, (_, k: string, v?: string) => {
    attrMatches.push([k, v !== undefined ? decodeEnt(v) : null]);
    return '';
  });
  let idPart = '';
  rest = rest.replace(/#([a-zA-Z0-9_-]+)/g, (_, id: string) => { idPart = id; return ''; });
  const dotIdx = rest.indexOf('.');
  const tagPart = dotIdx >= 0 ? rest.slice(0, dotIdx) : rest;
  const clsPart = dotIdx >= 0 ? rest.slice(dotIdx + 1) : '';
  if (tagPart && tagPart !== '*' && el.tagName !== tagPart.toUpperCase()) return false;
  if (idPart && el.id !== idPart) return false;
  if (clsPart && !clsPart.split('.').filter(Boolean).every((c) => el.classList.contains(c))) return false;
  return attrMatches.every(([k, v]) => el.hasAttribute(k) && (v === null || el.getAttribute(k) === v));
}

const matchesMiniSel = (el: MiniElement, sel: string): boolean =>
  sel.includes(',') ? sel.split(',').some((part) => matchesSingleMiniSel(el, part)) : matchesSingleMiniSel(el, sel);

function parseStyleAttribute(rawStyle: string, target: Record<string, string>): void {
  for (const decl of rawStyle.split(';')) {
    const colon = decl.indexOf(':');
    if (colon <= 0) continue;
    const key = kebabToCamel(decl.slice(0, colon).trim().toLowerCase());
    if (key) target[key] = decl.slice(colon + 1).trim();
  }
}

export class MiniElement extends MiniNode {
  readonly tagName: string;
  id: string;
  style: Record<string, string> = {};
  value = '';
  disabled = false;
  scrollLeft = 0;
  scrollTop = 0;
  scrollHeight = 0;
  clientHeight = 300;
  childNodes: MiniNode[] = [];
  innerHtmlWrites = 0;
  readonly dataset: Record<string, string | undefined>;
  private readonly attrs = new Map<string, string>();
  private readonly listeners: Array<{ ev: string; capture: boolean; cb: (e: MiniDomEvent) => void }> = [];
  private readonly hooks?: MiniElementHooks | undefined;

  constructor(id = '', tagName = 'DIV', hooks?: MiniElementHooks) {
    super(1);
    this.id = id;
    this.tagName = tagName.toUpperCase();
    this.hooks = hooks;
    if (id) { this.attrs.set('id', id); hooks?.registerElement(id, this); }
    this.dataset = new Proxy<Record<string, string | undefined>>({}, {
      get: (_, prop) => (typeof prop === 'string' ? this.attrs.get(`data-${camelToKebab(prop)}`) : undefined),
      set: (_, prop, value) => {
        if (typeof prop !== 'string') return false;
        const name = `data-${camelToKebab(prop)}`;
        if (value === undefined) this.attrs.delete(name); else this.attrs.set(name, String(value));
        return true;
      },
      deleteProperty: (_, prop) => (typeof prop === 'string' ? (this.attrs.delete(`data-${camelToKebab(prop)}`), true) : false),
      ownKeys: () => Array.from(this.attrs.keys()).filter((k) => k.startsWith('data-')).map((k) => kebabToCamel(k.slice(5))),
      getOwnPropertyDescriptor: (_, prop) => {
        if (typeof prop !== 'string') return undefined;
        const val = this.attrs.get(`data-${camelToKebab(prop)}`);
        return val !== undefined ? { enumerable: true, configurable: true, value: val } : undefined;
      },
    });
  }

  get hidden(): boolean { return this.attrs.has('hidden'); }
  set hidden(v: boolean) { if (v) this.attrs.set('hidden', ''); else this.attrs.delete('hidden'); }
  get open(): boolean { return this.attrs.has('open'); }
  set open(v: boolean) { if (v) this.attrs.set('open', ''); else this.attrs.delete('open'); }
  get className(): string { return this.attrs.get('class') ?? ''; }
  set className(v: string) { if (v) this.attrs.set('class', v); else this.attrs.delete('class'); }
  get attributes(): Array<{ name: string; value: string }> { return Array.from(this.attrs.entries(), ([name, value]) => ({ name, value })); }

  get classList() {
    const getSet = () => new Set(this.className.split(/\s+/).filter(Boolean));
    return {
      add: (c: string) => { const s = getSet(); s.add(c); this.className = [...s].join(' '); },
      remove: (c: string) => { const s = getSet(); s.delete(c); this.className = [...s].join(' '); },
      contains: (c: string) => getSet().has(c),
      toggle: (c: string, force?: boolean) => {
        const s = getSet();
        const add = force !== undefined ? force : !s.has(c);
        if (add) s.add(c); else s.delete(c);
        this.className = [...s].join(' ');
        return add;
      },
    };
  }

  get children(): MiniElement[] { return this.childNodes.filter((n): n is MiniElement => n instanceof MiniElement); }
  get firstChild(): MiniNode | null { return this.childNodes[0] ?? null; }
  get firstElementChild(): MiniElement | null { return this.children[0] ?? null; }
  get lastElementChild(): MiniElement | null { return this.children.at(-1) ?? null; }
  get textContent(): string { return this.childNodes.map((c) => (c instanceof MiniText ? c.data : (c as MiniElement).textContent)).join(''); }
  set textContent(v: string) {
    for (const c of this.childNodes) c.parentNode = null;
    if (!v) { this.childNodes = []; return; }
    const t = new MiniText(String(v));
    t.parentNode = this;
    this.childNodes = [t];
  }

  get innerHTML(): string {
    return this.childNodes.map((c) => (c instanceof MiniText ? encodeEnt(c.data) : (c as MiniElement).outerHTML)).join('');
  }
  set innerHTML(v: string) {
    this.innerHtmlWrites += 1;
    if (this.id === 'sessionList') this.scrollTop = 0;
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    for (const node of parseHtmlFragment(String(v ?? ''), this.hooks)) this.appendChild(node);
  }
  get outerHTML(): string {
    const tag = this.tagName.toLowerCase();
    const attrStr = [...this.attrs.entries()]
      .map(([k, val]) => (val === '' && (k === 'open' || k === 'hidden' || k === 'disabled') ? ` ${k}` : ` ${k}="${encodeEnt(val)}"`))
      .join('');
    return VOID_TAGS.has(this.tagName) ? `<${tag}${attrStr}>` : `<${tag}${attrStr}>${this.innerHTML}</${tag}>`;
  }

  private detach(node: MiniNode): void {
    if (!node.parentNode) return;
    const prevIdx = node.parentNode.childNodes.indexOf(node);
    if (prevIdx >= 0) node.parentNode.childNodes.splice(prevIdx, 1);
    node.parentNode = null;
  }
  appendChild<T extends MiniNode>(node: T): T {
    this.detach(node); this.childNodes.push(node); node.parentNode = this; return node;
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
    this.detach(newNode); oldNode.parentNode = null; this.childNodes[idx] = newNode; newNode.parentNode = this; return oldNode;
  }
  removeChild<T extends MiniNode>(oldNode: T): T {
    const idx = this.childNodes.indexOf(oldNode);
    if (idx < 0) throw new Error('oldNode not found');
    this.childNodes.splice(idx, 1); oldNode.parentNode = null; return oldNode;
  }

  setAttribute(k: string, v: string): void {
    const strVal = String(v);
    this.attrs.set(k, strVal);
    if (k === 'id' && strVal) { this.id = strVal; this.hooks?.registerElement(strVal, this); }
    else if (k === 'style') parseStyleAttribute(strVal, this.style);
    else if (k === 'disabled') this.disabled = true;
  }
  getAttribute(k: string): string | null { return this.attrs.get(k) ?? null; }
  hasAttribute(k: string): boolean { return this.attrs.has(k); }
  removeAttribute(k: string): void { this.attrs.delete(k); if (k === 'disabled') this.disabled = false; }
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
  closest(sel: string): MiniElement | null {
    for (let cur: MiniElement | null = this; cur; cur = cur.parentNode) if (matchesMiniSel(cur, sel)) return cur;
    return null;
  }
  addEventListener(ev: string, cb: (e: MiniDomEvent) => void, capture = false): void { this.listeners.push({ ev, capture, cb }); }
  dispatch(ev: string, partial: Partial<MiniDomEvent> = {}): MiniDomEvent {
    const e: MiniDomEvent = {
      type: ev, target: partial.target ?? this, defaultPrevented: false, stopped: false,
      preventDefault() { e.defaultPrevented = true; },
      stopPropagation() { e.stopped = true; },
      ...partial,
    };
    for (let cur: MiniElement | null = this; cur && !e.stopped; cur = cur.parentNode) {
      for (const l of cur.listeners) if (l.ev === ev) l.cb(e);
    }
    return e;
  }
  setSelectionRange(): void {}
  focus(opts?: FocusOptions): void { this.hooks?.onFocus(this, opts); }
}

function parseHtmlFragment(rawHtml: string, hooks?: MiniElementHooks): MiniNode[] {
  const cleaned = rawHtml.replace(/<!--[\s\S]*?-->/g, '');
  const rootKids: MiniNode[] = [];
  const stack: MiniElement[] = [];
  const pushNode = (n: MiniNode): void => { const p = stack.at(-1); if (p) p.appendChild(n); else rootKids.push(n); };
  const tagRe = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g;
  let lastIdx = 0;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(cleaned)) !== null) {
    if (m.index > lastIdx) pushNode(new MiniText(decodeEnt(cleaned.slice(lastIdx, m.index))));
    lastIdx = tagRe.lastIndex;
    const tag = m[2]!.toUpperCase();
    const attrRaw = m[3] ?? '';
    if (m[1] === '/') {
      for (let i = stack.length - 1; i >= 0; i -= 1) if (stack[i]!.tagName === tag) { stack.length = i; break; }
      continue;
    }
    const el = new MiniElement('', tag, hooks);
    const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:="([^"]*)")?/g;
    let am: RegExpExecArray | null;
    while ((am = attrRe.exec(attrRaw)) !== null) el.setAttribute(am[1]!, am[2] !== undefined ? decodeEnt(am[2]) : '');
    pushNode(el);
    if (!VOID_TAGS.has(tag) && !attrRaw.trimEnd().endsWith('/')) stack.push(el);
  }
  if (lastIdx < cleaned.length) pushNode(new MiniText(decodeEnt(cleaned.slice(lastIdx))));
  return rootKids;
}

export interface WebviewTestHarnessOptions {
  nonce?: string;
  cspSource?: string;
  innerWidth?: number;
  nowMs?: number;
  rafMode?: 'sync' | 'manual';
  autoRun?: boolean;
}

export interface WebviewTestHarness {
  html: string;
  script: string;
  csp: string;
  body: MiniElement;
  doc: {
    activeElement: MiniElement | null;
    body: MiniElement;
    getElementById: (id: string) => MiniElement;
    addEventListener: (ev: string, cb: (e: MiniDomEvent) => void, capture?: boolean) => void;
    createElement: (tag: string) => MiniElement;
    createTextNode: (text: string) => MiniText;
  };
  getEl: (id: string) => MiniElement;
  createElement: (tag: string) => MiniElement;
  createTextNode: (text: string) => MiniText;
  activeElement: MiniElement | null;
  readonly lastFocusOptions: FocusOptions | undefined;
  clearLastFocusOptions: () => void;
  posted: Array<Record<string, unknown>>;
  readonly hasMessageListener: boolean;
  emitMessage: (data: unknown) => void;
  dispatchDocument: (ev: string, partial?: Partial<MiniDomEvent>) => MiniDomEvent;
  resize: (width: number) => void;
  readonly nowMs: number;
  setNow: (ms: number) => void;
  advanceTime: (deltaMs: number) => void;
  intervals: Map<number, { delay: number; cb: () => void }>;
  tickIntervals: () => void;
  timeouts: Map<number, { delay: number; cb: () => void }>;
  runTimeouts: (delay?: number) => void;
  rafQueue: Map<number, () => void>;
  cancelledRafIds: Set<number>;
  flushRafs: () => void;
}

export function createWebviewTestHarness(options: WebviewTestHarnessOptions = {}): WebviewTestHarness {
  const nonce = options.nonce ?? 'test-nonce';
  const html = buildChatWebviewHtml(nonce, options.cspSource);
  const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html)?.[1] ?? '';
  const scriptMatch = new RegExp(`<script nonce="${nonce.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}">([\\s\\S]*?)</script>`).exec(html);
  if (!scriptMatch?.[1]) throw new Error(`Webview script block not found for nonce="${nonce}"`);
  const script = scriptMatch[1];

  const elements = new Map<string, MiniElement>();
  let activeEl: MiniElement | null = null;
  let lastFocusOpts: FocusOptions | undefined;
  let viewportWidth = options.innerWidth ?? 720;
  let currentNowMs = options.nowMs ?? Date.now();
  let webviewState: unknown = undefined;
  const posted: Array<Record<string, unknown>> = [];

  const hooks: MiniElementHooks = {
    registerElement: (id, el) => { elements.set(id, el); },
    getElementById: (id) => elements.get(id),
    onFocus: (el, opts) => {
      lastFocusOpts = opts;
      activeEl = el;
      if (!opts?.preventScroll && el.classList.contains('session-row')) {
        const listEl = elements.get('sessionList');
        if (listEl) listEl.scrollTop = 0;
      }
    },
  };

  const body = new MiniElement('', 'BODY', hooks);
  const bodyOpenIdx = html.indexOf('<body>');
  const scriptTagIdx = scriptMatch.index ?? -1;
  if (bodyOpenIdx >= 0 && scriptTagIdx > bodyOpenIdx + 6) {
    for (const node of parseHtmlFragment(html.slice(bodyOpenIdx + 6, scriptTagIdx), hooks)) body.appendChild(node);
  }

  const getEl = (id: string): MiniElement => {
    let el = elements.get(id);
    if (!el) el = new MiniElement(id, id === 'sessionList' || id === 'monSteps' ? 'UL' : id === 'promptInput' ? 'TEXTAREA' : 'DIV', hooks);
    return el;
  };

  const docListeners = new Map<string, Array<(e: MiniDomEvent) => void>>();
  const doc: WebviewTestHarness['doc'] = {
    get activeElement() { return activeEl; },
    set activeElement(v: MiniElement | null) { activeEl = v; },
    body, getElementById: getEl,
    addEventListener: (ev, cb) => { const arr = docListeners.get(ev) ?? []; arr.push(cb); docListeners.set(ev, arr); },
    createElement: (tag: string) => new MiniElement('', tag.toUpperCase(), hooks),
    createTextNode: (text: string) => new MiniText(text),
  };

  const winListeners = new Map<string, Array<(e: unknown) => void>>();
  const mockWin = {
    get innerWidth() { return viewportWidth; },
    addEventListener: (ev: string, cb: (e: unknown) => void) => { const arr = winListeners.get(ev) ?? []; arr.push(cb); winListeners.set(ev, arr); },
  };
  const FakeDate = Object.assign(function FakeDateImpl() { return new Date(currentNowMs); }, {
    now: () => currentNowMs, parse: Date.parse, UTC: Date.UTC,
  });

  let nextRafId = 1;
  const rafQueue = new Map<number, () => void>();
  const cancelledRafIds = new Set<number>();
  const rafMode = options.rafMode ?? 'sync';
  const mockRaf = (cb: () => void): number => {
    const id = nextRafId++;
    if (rafMode === 'sync') cb(); else rafQueue.set(id, cb);
    return id;
  };
  const mockCancelRaf = (id: number): void => { cancelledRafIds.add(id); rafQueue.delete(id); };
  const flushRafs = (): void => { const entries = [...rafQueue.entries()]; rafQueue.clear(); for (const [, cb] of entries) cb(); };

  let nextIntervalId = 1;
  const intervals = new Map<number, { delay: number; cb: () => void }>();
  const fakeSetInterval = (cb: () => void, delay = 0): number => { const id = nextIntervalId++; intervals.set(id, { delay, cb }); return id; };
  const fakeClearInterval = (id: number): void => { intervals.delete(id); };

  let nextTimeoutId = 1;
  const timeouts = new Map<number, { delay: number; cb: () => void }>();
  const fakeSetTimeout = (cb: () => void, delay = 0): number => { const id = nextTimeoutId++; timeouts.set(id, { delay, cb }); return id; };
  const fakeClearTimeout = (id: number): void => { timeouts.delete(id); };

  if (options.autoRun !== false) {
    const runWebview = new Function(
      'acquireVsCodeApi', 'document', 'window', 'getComputedStyle', 'requestAnimationFrame',
      'cancelAnimationFrame', 'Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', script,
    ) as (...args: unknown[]) => void;
    runWebview(
      () => ({ postMessage: (m: Record<string, unknown>) => { posted.push(m); }, getState: () => webviewState, setState: (next: unknown) => { webviewState = next; } }),
      doc, mockWin,
      () => ({ lineHeight: '19px', paddingTop: '0', paddingBottom: '0', borderTopWidth: '0', borderBottomWidth: '0' }),
      mockRaf, mockCancelRaf, FakeDate, fakeSetInterval, fakeClearInterval, fakeSetTimeout, fakeClearTimeout,
    );
  }

  return {
    html, script, csp, body, doc, getEl,
    createElement: doc.createElement,
    createTextNode: doc.createTextNode,
    get activeElement() { return activeEl; },
    set activeElement(v: MiniElement | null) { activeEl = v; },
    get lastFocusOptions() { return lastFocusOpts; },
    clearLastFocusOptions: () => { lastFocusOpts = undefined; },
    posted,
    get hasMessageListener() { return (winListeners.get('message')?.length ?? 0) > 0; },
    emitMessage: (data: unknown) => { for (const cb of [...(winListeners.get('message') ?? [])]) cb({ data }); },
    dispatchDocument: (ev: string, partial: Partial<MiniDomEvent> = {}): MiniDomEvent => {
      const eventObj: MiniDomEvent = {
        type: ev, target: partial.target ?? null, defaultPrevented: false, stopped: false,
        preventDefault() { eventObj.defaultPrevented = true; },
        stopPropagation() { eventObj.stopped = true; },
        ...partial,
      };
      for (const cb of [...(docListeners.get(ev) ?? [])]) cb(eventObj);
      return eventObj;
    },
    resize: (width: number) => { viewportWidth = width; for (const cb of [...(winListeners.get('resize') ?? [])]) cb({}); },
    get nowMs() { return currentNowMs; },
    setNow: (ms: number) => { currentNowMs = ms; },
    advanceTime: (deltaMs: number) => { currentNowMs += deltaMs; },
    intervals,
    tickIntervals: () => { for (const entry of [...intervals.values()]) entry.cb(); },
    timeouts,
    runTimeouts: (delay?: number) => {
      for (const [id, entry] of [...timeouts.entries()]) {
        if (delay === undefined || entry.delay === delay) { timeouts.delete(id); entry.cb(); }
      }
    },
    rafQueue, cancelledRafIds, flushRafs,
  };
}
