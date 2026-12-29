import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { isPlainObject, normalizeWinPath } from '../../config.js';

const DEFAULT_STEP_TIMEOUT_MS = 10_000;
const DEFAULT_LAUNCH_TIMEOUT_MS = 15_000;
const DEFAULT_LOAD_WAIT_MS = 300;
const MAX_ERROR_ENTRIES = 50;

export interface FindBrowserOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  existsSync?: (p: string) => boolean;
}

/** Probes standard Windows/macOS/Linux Chrome and Edge paths (plus CRUCIBLE_BROWSER_PATH); returns null if absent. */
export function findBrowserExecutable(opts: FindBrowserOptions = {}): string | null {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const exists = opts.existsSync ?? fs.existsSync;
  const override = env['CRUCIBLE_BROWSER_PATH']?.trim();
  if (override) {
    try { if (exists(override)) return normalizeWinPath(override); } catch { /* ignore */ }
    return null;
  }
  const candidates: string[] = [];
  if (platform === 'win32') {
    const pf = env['ProgramFiles'] || 'C:\\Program Files';
    const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localApp = env['LOCALAPPDATA'] || path.join(os.homedir(), 'AppData', 'Local');
    for (const root of [pf, pf86, localApp]) candidates.push(path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    for (const root of [pf86, pf, localApp]) candidates.push(path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  } else if (platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    );
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge', '/snap/bin/chromium');
  }
  for (const c of candidates) {
    try { if (exists(c)) return platform === 'win32' ? normalizeWinPath(c) : c; } catch { /* ignore */ }
  }
  return null;
}

export interface CdpClientOptions {
  connectTimeoutMs?: number;
  defaultTimeoutMs?: number;
}
type CdpEventListener = (params: Record<string, unknown>) => void;
interface PendingCdpCall {
  resolve: (val: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function formatRemoteObject(obj: unknown): string {
  if (!isPlainObject(obj)) return String(obj ?? '');
  const v = obj['value'];
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof obj['description'] === 'string' && obj['description'].trim()) return obj['description'].trim();
  return typeof obj['type'] === 'string' ? `[${obj['type']}]` : '';
}

function formatExceptionDetails(details: unknown): string {
  if (!isPlainObject(details)) return 'Uncaught page exception';
  const text = typeof details['text'] === 'string' ? details['text'].trim() : '';
  const exc = isPlainObject(details['exception']) ? formatRemoteObject(details['exception']) : '';
  const line = typeof details['lineNumber'] === 'number' ? `:${details['lineNumber']}` : '';
  return [text, exc].filter(Boolean).join(' — ').concat(line) || 'Uncaught page exception';
}

/** Minimal zero-dependency Chrome DevTools Protocol client built on globalThis.WebSocket. */
export class CdpSessionClient {
  private readonly wsUrl: string;
  private readonly defaultTimeoutMs: number;
  private ws: InstanceType<typeof WebSocket> | null = null;
  private nextId = 1;
  private closed = false;
  private readonly pending = new Map<number, PendingCdpCall>();
  private readonly listeners = new Map<string, Set<CdpEventListener>>();
  readonly consoleErrors: string[] = [];
  readonly pageErrors: string[] = [];

  constructor(wsUrl: string, opts: CdpClientOptions = {}) {
    this.wsUrl = wsUrl;
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
  }

  static async connect(wsUrl: string, opts: CdpClientOptions = {}): Promise<CdpSessionClient> {
    const client = new CdpSessionClient(wsUrl, opts);
    await client.connect(opts.connectTimeoutMs);
    return client;
  }

  async connect(timeoutMs = DEFAULT_LAUNCH_TIMEOUT_MS): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
    if (typeof globalThis.WebSocket !== 'function') throw new Error('Node global WebSocket is unavailable in this runtime.');
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const ws = new globalThis.WebSocket(this.wsUrl);
      this.ws = ws;
      this.closed = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch { /* ignore */ }
        reject(new Error(`CDP WebSocket connection timed out after ${timeoutMs}ms: ${this.wsUrl}`));
      }, timeoutMs);
      const failConnect = (msg: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(msg));
      };
      ws.addEventListener('open', () => { if (!settled) { settled = true; clearTimeout(timer); resolve(); } });
      ws.addEventListener('error', () => {
        if (!settled) failConnect(`CDP WebSocket connection error: ${this.wsUrl}`);
        else this.rejectAllPending(new Error('CDP WebSocket encountered an error.'));
      });
      ws.addEventListener('close', () => {
        if (!settled) failConnect(`CDP WebSocket closed before opening: ${this.wsUrl}`);
        this.closed = true;
        this.rejectAllPending(new Error('CDP WebSocket closed.'));
      });
      ws.addEventListener('message', (event) => this.handleRawMessage(event.data));
    });
  }

  on(method: string, listener: CdpEventListener): () => void {
    let set = this.listeners.get(method);
    if (!set) { set = new Set(); this.listeners.set(method, set); }
    set.add(listener);
    return () => { set?.delete(listener); };
  }

  async send(method: string, params?: Record<string, unknown>, timeoutMs = this.defaultTimeoutMs): Promise<Record<string, unknown>> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || this.closed) throw new Error(`CDP session is not open for "${method}".`);
    const id = this.nextId++;
    const payload = JSON.stringify(params ? { id, method, params } : { id, method });
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP command "${method}" timed out after ${timeoutMs}ms.`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { this.ws!.send(payload); }
      catch (err: unknown) { this.pending.delete(id); clearTimeout(timer); reject(err instanceof Error ? err : new Error(String(err))); }
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.rejectAllPending(new Error('CDP session closed.'));
    const ws = this.ws;
    this.ws = null;
    if (!ws || ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => { if (!done) { done = true; clearTimeout(timer); resolve(); } };
      const timer = setTimeout(finish, 500);
      ws.addEventListener('close', finish, { once: true });
      try { ws.close(); } catch { finish(); }
    });
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending) { clearTimeout(entry.timer); entry.reject(err); this.pending.delete(id); }
  }

  private handleRawMessage(raw: unknown): void {
    const text = typeof raw === 'string' ? raw
      : raw instanceof ArrayBuffer ? Buffer.from(raw).toString('utf8')
      : ArrayBuffer.isView(raw) ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8') : '';
    if (!text) return;
    let msg: unknown;
    try { msg = JSON.parse(text); } catch { return; }
    if (!isPlainObject(msg)) return;
    if (typeof msg['id'] === 'number') {
      const entry = this.pending.get(msg['id']);
      if (!entry) return;
      this.pending.delete(msg['id']);
      clearTimeout(entry.timer);
      if (isPlainObject(msg['error'])) {
        const errMsg = typeof msg['error']['message'] === 'string' ? msg['error']['message'] : JSON.stringify(msg['error']);
        entry.reject(new Error(`CDP error: ${errMsg}`));
      } else entry.resolve(isPlainObject(msg['result']) ? msg['result'] : {});
      return;
    }
    if (typeof msg['method'] === 'string') {
      const params = isPlainObject(msg['params']) ? msg['params'] : {};
      if (msg['method'] === 'Runtime.consoleAPICalled') {
        const type = String(params['type'] ?? '').toLowerCase();
        if ((type === 'error' || type === 'assert') && this.consoleErrors.length < MAX_ERROR_ENTRIES) {
          const args = Array.isArray(params['args']) ? params['args'].map(formatRemoteObject).filter(Boolean) : [];
          this.consoleErrors.push(args.join(' ') || `console.${type}`);
        }
      } else if (msg['method'] === 'Runtime.exceptionThrown' && this.pageErrors.length < MAX_ERROR_ENTRIES) {
        this.pageErrors.push(formatExceptionDetails(params['exceptionDetails']));
      }
      const handlers = this.listeners.get(msg['method']);
      if (handlers) for (const fn of handlers) { try { fn(params); } catch { /* ignore */ } }
    }
  }
}

async function allocateLoopbackPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close((err) => err ? reject(err) : port > 0 ? resolve(port) : reject(new Error('Failed to allocate loopback port.')));
    });
  });
}

function httpGetJson(url: string, timeoutMs = 2_000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      if ((res.statusCode ?? 500) >= 400) { res.resume(); reject(new Error(`HTTP ${res.statusCode} from ${url}`)); return; }
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(e instanceof Error ? e : new Error(String(e))); } });
    });
    req.once('timeout', () => req.destroy(new Error(`HTTP GET timed out: ${url}`)));
    req.once('error', reject);
  });
}

/** Polls a loopback CDP HTTP endpoint (`/json/list`) for a `page` target WebSocket debugger URL. */
export async function discoverCdpWebSocketUrl(baseHttpUrl: string, timeoutMs = DEFAULT_LAUNCH_TIMEOUT_MS): Promise<string> {
  const cleanBase = baseHttpUrl.replace(/\/+$/, '');
  const deadline = Date.now() + timeoutMs;
  let lastError = 'no response';
  while (Date.now() < deadline) {
    try {
      const data = await httpGetJson(`${cleanBase}/json/list`, Math.min(1_500, Math.max(250, deadline - Date.now())));
      const page = Array.isArray(data)
        ? data.find((t) => isPlainObject(t) && t['type'] === 'page' && typeof t['webSocketDebuggerUrl'] === 'string')
        : undefined;
      if (isPlainObject(page) && typeof page['webSocketDebuggerUrl'] === 'string') return page['webSocketDebuggerUrl'];
      lastError = 'no page target in /json/list';
    } catch (err: unknown) { lastError = err instanceof Error ? err.message : String(err); }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out discovering CDP WebSocket URL at ${cleanBase}: ${lastError}`);
}

async function terminateChildProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.killed) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => { if (!settled) { settled = true; clearTimeout(killTimer); clearTimeout(giveUpTimer); resolve(); } };
    child.once('exit', finish);
    if (process.platform === 'win32' && typeof child.pid === 'number' && child.pid > 0) {
      try {
        const tk = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
          stdio: 'ignore',
          shell: false,
          windowsHide: true,
        });
        tk.on('error', () => { /* ignore */ });
        tk.unref();
      } catch { /* ignore */ }
    }
    try { child.kill(); } catch { finish(); return; }
    const killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, 1_000);
    const giveUpTimer = setTimeout(finish, 2_000);
  });
}

export interface CdpBoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
  top: number;
  right: number;
  bottom: number;
  left: number;
}
export interface CdpElementSnapshot {
  found: boolean;
  visible: boolean;
  tagName: string;
  id: string;
  textContent: string;
  box: CdpBoundingBox | null;
  computedStyle: Record<string, string>;
  attributes: Record<string, string | null>;
  isActiveElement: boolean;
}
export interface CdpViewportOptions {
  deviceScaleFactor?: number;
  mobile?: boolean;
  timeoutMs?: number;
}
export interface CdpWaitOptions {
  timeoutMs?: number;
  pollMs?: number;
  label?: string;
}

const DEFAULT_INSPECT_STYLE_PROPS = [
  'display', 'visibility', 'opacity', 'position', 'overflowX', 'overflowY', 'color', 'backgroundColor', 'fontSize',
] as const;
const DEFAULT_INSPECT_ATTRS = [
  'aria-expanded', 'aria-label', 'aria-controls', 'aria-current', 'aria-busy', 'aria-hidden', 'role', 'hidden', 'disabled', 'tabindex',
] as const;

export interface CdpBrowserDriverOptions {
  wsEndpoint?: string;
  debugHttpUrl?: string;
  browserPath?: string;
  stepTimeoutMs?: number;
  launchTimeoutMs?: number;
  loadWaitMs?: number;
  env?: NodeJS.ProcessEnv;
}

/** Zero-dependency CDP browser driver using Chrome/Edge headless + Node built-in WebSocket. */
export class CdpBrowserDriver {
  private readonly opts: CdpBrowserDriverOptions;
  private activeClient: CdpSessionClient | null = null;

  constructor(opts: CdpBrowserDriverOptions = {}) {
    this.opts = opts;
  }

  private resolveClient(client?: CdpSessionClient): CdpSessionClient {
    const resolved = client ?? this.activeClient;
    if (!resolved) throw new Error('No active CDP session. Run inside withSession() or pass a CdpSessionClient.');
    return resolved;
  }

  async withSession<T>(
    fn: (ctx: { client: CdpSessionClient; driver: CdpBrowserDriver }) => Promise<T>,
    opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
  ): Promise<T> {
    if (this.activeClient) throw new Error('CDP session is already active on this driver.');
    const env = opts.env ?? this.opts.env ?? process.env;
    const stepTimeoutMs = opts.timeoutMs ?? this.opts.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
    const launchTimeoutMs = this.opts.launchTimeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS;
    let child: ChildProcess | null = null;
    let userDataDir: string | null = null;
    let client: CdpSessionClient | null = null;
    try {
      let wsUrl = this.opts.wsEndpoint?.trim();
      if (!wsUrl && this.opts.debugHttpUrl?.trim()) wsUrl = await discoverCdpWebSocketUrl(this.opts.debugHttpUrl.trim(), launchTimeoutMs);
      if (!wsUrl) {
        const exe = this.opts.browserPath?.trim() || findBrowserExecutable({ env });
        if (!exe) throw new Error('No Chromium/Chrome/Edge executable found. Set CRUCIBLE_BROWSER_PATH or pass wsEndpoint.');
        const port = await allocateLoopbackPort();
        userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-cdp-profile-'));
        child = spawn(exe, [
          '--headless', '--disable-gpu', '--no-sandbox', '--no-first-run', '--no-default-browser-check',
          '--remote-debugging-address=127.0.0.1', `--remote-debugging-port=${port}`, `--user-data-dir=${userDataDir}`, 'about:blank',
        ], { cwd: os.tmpdir(), env, stdio: 'ignore', windowsHide: true });
        const spawnErr = new Promise<never>((_, reject) => child!.once('error', (err) => reject(new Error(`Failed to spawn browser "${exe}": ${err.message}`))));
        wsUrl = await Promise.race([discoverCdpWebSocketUrl(`http://127.0.0.1:${port}`, launchTimeoutMs), spawnErr]);
      }
      client = await CdpSessionClient.connect(wsUrl, { connectTimeoutMs: launchTimeoutMs, defaultTimeoutMs: stepTimeoutMs });
      await client.send('Page.enable', {}, stepTimeoutMs);
      await client.send('Runtime.enable', {}, stepTimeoutMs);
      this.activeClient = client;
      return await fn({ client, driver: this });
    } finally {
      this.activeClient = null;
      if (client) { try { await client.close(); } catch { /* ignore */ } }
      if (child) { try { await terminateChildProcess(child); } catch { /* ignore */ } }
      if (userDataDir) { try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ } }
    }
  }

  async setViewport(width: number, height: number, opts: CdpViewportOptions = {}, client?: CdpSessionClient): Promise<void> {
    if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
      throw new Error(`Invalid CDP viewport dimensions: ${width}x${height}. Expected positive finite numbers.`);
    }
    const c = this.resolveClient(client);
    const timeout = opts.timeoutMs ?? this.opts.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
    await c.send('Emulation.setDeviceMetricsOverride', {
      width: Math.round(width), height: Math.round(height),
      deviceScaleFactor: opts.deviceScaleFactor ?? 1, mobile: opts.mobile ?? false,
    }, timeout);
  }

  async navigate(url: string, opts: { timeoutMs?: number; loadWaitMs?: number } = {}, client?: CdpSessionClient): Promise<void> {
    if (!url) throw new Error('CDP navigate requires a target URL.');
    const c = this.resolveClient(client);
    const timeout = opts.timeoutMs ?? this.opts.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
    const loadWaitMs = opts.loadWaitMs ?? this.opts.loadWaitMs ?? DEFAULT_LOAD_WAIT_MS;
    let loadTimer: ReturnType<typeof setTimeout> | undefined;
    let offLoad: (() => void) | undefined;
    const loadDone = new Promise<void>((resolve) => {
      offLoad = c.on('Page.loadEventFired', () => resolve());
      loadTimer = setTimeout(resolve, loadWaitMs);
    });
    try {
      await c.send('Page.navigate', { url }, timeout);
      await loadDone;
    } finally {
      clearTimeout(loadTimer);
      offLoad?.();
    }
  }

  async evaluateJson<T = unknown>(
    expression: string,
    opts: { awaitPromise?: boolean; timeoutMs?: number } = {},
    client?: CdpSessionClient,
  ): Promise<T> {
    const c = this.resolveClient(client);
    const timeout = opts.timeoutMs ?? this.opts.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
    const res = await c.send('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: opts.awaitPromise ?? true,
    }, timeout);
    if (isPlainObject(res['exceptionDetails'])) {
      throw new Error(`CDP evaluate error: ${formatExceptionDetails(res['exceptionDetails'])}`);
    }
    const remote = res['result'];
    if (!isPlainObject(remote) || remote['type'] === 'undefined') return undefined as T;
    if ('value' in remote) return remote['value'] as T;
    throw new Error(`CDP evaluate returned non-JSON value (${String(remote['type'] ?? 'unknown')}).`);
  }

  async inspectElement(
    selector: string,
    opts: { styleProps?: readonly string[]; attributes?: readonly string[]; timeoutMs?: number } = {},
    client?: CdpSessionClient,
  ): Promise<CdpElementSnapshot> {
    const styleProps = opts.styleProps ?? DEFAULT_INSPECT_STYLE_PROPS;
    const attrs = opts.attributes ?? DEFAULT_INSPECT_ATTRS;
    const expr = `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return { found: false, visible: false, tagName: '', id: '', textContent: '', box: null, computedStyle: {}, attributes: {}, isActiveElement: false };
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const computedStyle = {};
      for (const p of ${JSON.stringify(styleProps)}) computedStyle[p] = cs[p] ?? '';
      const attributes = {};
      for (const a of ${JSON.stringify(attrs)}) attributes[a] = el.getAttribute(a);
      const opacity = Number.parseFloat(cs.opacity || '1');
      const hiddenAnc = Boolean(el.closest && el.closest('[hidden]'));
      const visible = !el.hidden && !hiddenAnc && cs.display !== 'none' && cs.visibility !== 'hidden' && !(Number.isFinite(opacity) && opacity <= 0) && r.width > 0 && r.height > 0;
      return {
        found: true, visible, tagName: el.tagName || '', id: el.id || '',
        textContent: (el.textContent || '').trim().slice(0, 500),
        box: { x: r.x, y: r.y, width: r.width, height: r.height, top: r.top, right: r.right, bottom: r.bottom, left: r.left },
        computedStyle, attributes, isActiveElement: document.activeElement === el,
      };
    })()`;
    return this.evaluateJson<CdpElementSnapshot>(
      expr,
      { awaitPromise: false, ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}) },
      client,
    );
  }

  async waitForCondition(predicateExpression: string, opts: CdpWaitOptions = {}, client?: CdpSessionClient): Promise<void> {
    const timeoutMs = opts.timeoutMs ?? this.opts.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
    const pollMs = Math.max(10, opts.pollMs ?? 50);
    const label = opts.label ?? predicateExpression.slice(0, 80);
    const deadline = Date.now() + timeoutMs;
    let lastError: string | null = null;
    while (true) {
      try {
        const ok = await this.evaluateJson<boolean>(`Boolean(${predicateExpression})`, { awaitPromise: true, timeoutMs: Math.min(timeoutMs, 2_000) }, client);
        if (ok) return;
        lastError = null;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
      if (Date.now() >= deadline) {
        throw new Error(`CDP waitForCondition timed out after ${timeoutMs}ms (${label})${lastError ? `: ${lastError}` : ''}`);
      }
      await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(10, deadline - Date.now()))));
    }
  }

  async captureScreenshot(opts: { timeoutMs?: number } = {}, client?: CdpSessionClient): Promise<Buffer> {
    const c = this.resolveClient(client);
    const timeout = opts.timeoutMs ?? this.opts.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
    const res = await c.send('Page.captureScreenshot', { format: 'png' }, timeout);
    if (typeof res['data'] !== 'string' || !res['data']) throw new Error('CDP Page.captureScreenshot returned empty image data.');
    return Buffer.from(res['data'], 'base64');
  }
}
