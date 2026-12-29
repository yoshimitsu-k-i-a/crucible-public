import { randomBytes } from 'node:crypto';
import type { FSWatcher } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { buildExecutionFlowHtml } from './execution-flow-html.js';
import { watchRuntimeDatabase } from '../shared/project-paths.js';
import type { Disposable, VscodeApi, WebviewPanel } from '../shared/vscode-api.js';

export const EXECUTION_FLOW_VIEW_TYPE = 'crucible.executionFlow';

export interface ExecutionFlowStatePayload {
  activeId: string | null;
  sessionTitle: string;
  running: boolean;
  worktree?: unknown;
  orchestratorQueue: unknown;
  latestAssistantMsgId?: string | undefined;
}

export interface ExecutionFlowPanelCallbacks {
  readDashboard: (mode: 'dashboard' | 'monitor' | 'report' | 'health' | 'health-record', args?: string[]) => Promise<unknown>;
  onReady: () => void;
  onOrchestratorAction: (msg: Record<string, unknown>) => void;
  onFlowComment: (msg: { text: string; commentAnchors: unknown[] }) => void;
  onFocusChat: () => void;
}

// One subscription per visible live view. Notifications carry no state or actions.
function liveDashboard(vscode: VscodeApi, panel: WebviewPanel, read: ExecutionFlowPanelCallbacks['readDashboard']) {
  let live: { seq?: number } | undefined;
  const isVisible = () => panel.visible !== false;
  let visible = isVisible();
  let watcher: FSWatcher | undefined;
  let watchedRoot: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reading = false, dirty = false;

  function changed() {
    if (!live || !isVisible() || timer) return;
    if (reading) { dirty = true; return; }
    // A fixed window from the first event also makes progress under sustained writes.
    timer = setTimeout(refresh, 150);
  }
  async function refresh() {
    clearTimeout(timer);
    timer = undefined;
    if (!live || !isVisible()) return;
    if (reading) { dirty = true; return; }
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (watchedRoot !== root || !watcher) {
      watcher?.close();
      watchedRoot = root;
      const next = root ? watchRuntimeDatabase(root, changed) : undefined;
      watcher = next;
      next?.once('close', () => { if (watcher === next) watcher = undefined; });
    }
    const current = live;
    reading = true;
    try {
      const data = await read('dashboard').catch(() => null);
      if (live === current && isVisible()) void panel.webview.postMessage({ type: 'dashboard', ...current, data });
    } finally {
      reading = false;
      if (dirty) { dirty = false; changed(); }
    }
  }
  function suspend(keepSubscription = false) {
    clearTimeout(timer);
    timer = undefined;
    dirty = false;
    watcher?.close();
    watcher = undefined;
    // Invalidate in-flight replies even when the retained Webview is shown again.
    live = keepSubscription && live ? { ...live } : undefined;
  }
  const view = panel.onDidChangeViewState?.(() => {
    const shown = isVisible();
    if (visible === shown) return;
    visible = shown;
    if (visible) changed();
    else suspend(true);
  });
  return {
    changed, suspend,
    request(seq: unknown) {
      if (reading && live && live.seq === seq) return;
      live = typeof seq === 'number' && Number.isSafeInteger(seq) ? { seq } : {};
      void refresh();
    },
    dispose() { suspend(); view?.dispose(); },
  };
}

export class ExecutionFlowPanelController implements Disposable {
  private async saveReport(rows: unknown) {
    if (!Array.isArray(rows) || !rows.length || !rows.every(row => Array.isArray(row))) return;
    try {
      const uri = await this.vscode.window.showSaveDialog?.({ filters: { CSV: ['csv'] }, saveLabel: 'Save period report' });
      if (!uri || this.disposed) return;
      if (!uri.fsPath.toLowerCase().endsWith('.csv')) throw new Error('Expected CSV');
      const csv = rows.map(row => row.map((value: unknown) => {
        const raw = String(value ?? '');
        const cell = typeof value === 'string' && /^\s*[=+@-]/.test(raw) ? "'" + raw : raw;
        return '"' + cell.replace(/"/g, '""') + '"';
      }).join(',')).join('\r\n');
      await writeFile(uri.fsPath, '\uFEFF' + csv + '\r\n', { flag: 'wx' });
    } catch {
      void this.vscode.window.showErrorMessage('Could not save CSV. Choose a new .csv file name.');
    }
  }
  private panel: WebviewPanel | undefined;
  private dashboard: ReturnType<typeof liveDashboard> | undefined;
  private disposables: Disposable[] = [];
  private disposed = false;

  constructor(
    private readonly vscode: VscodeApi,
    private readonly callbacks: ExecutionFlowPanelCallbacks,
  ) {}

  isOpen(): boolean {
    return this.panel !== undefined;
  }

  dashboardChanged(): void {
    this.dashboard?.changed();
  }

  open(): void {
    if (this.disposed) return;
    const targetCol = this.vscode.ViewColumn?.One ?? this.vscode.ViewColumn?.Active ?? 1;
    if (this.panel) {
      this.panel.reveal(targetCol, false);
      return;
    }
    if (!this.vscode.window.createWebviewPanel) return;
    const panel = this.vscode.window.createWebviewPanel(
      EXECUTION_FLOW_VIEW_TYPE,
      'Crucible: Development dashboard',
      { viewColumn: targetCol, preserveFocus: false },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        enableFindWidget: true,
        localResourceRoots: [],
      },
    );
    this.panel = panel;
    const dashboard = liveDashboard(this.vscode, panel, this.callbacks.readDashboard);
    this.dashboard = dashboard;
    const pending = new Set<string>();
    let saving = false;
    let queuedReport: Record<string, unknown> | undefined;
    const health = async (msg: Record<string, unknown>, save: boolean) => {
      const days = msg['days'], seq = msg['seq'];
      const type = save ? 'healthSaved' : 'health';
      const reply = (data: unknown) => {
        if (this.panel === panel && !this.disposed) void panel.webview.postMessage({ type, seq, data });
      };
      if (days !== 7 && days !== 30 && days !== 90 || !Number.isSafeInteger(seq)) return reply(null);
      if (save && pending.has(type)) return reply(null);
      if (save) pending.add(type);
      try {
        const args = ['--days', String(days)];
        if (save) {
          const assessment = msg['assessment'];
          if (!assessment || typeof assessment !== 'object' || Array.isArray(assessment)) return reply(null);
          // One opaque argument also on Windows. The CLI validates the project, revision and observations.
          const encoded = Buffer.from(JSON.stringify(assessment)).toString('base64url');
          if (encoded.length > 2048) return reply(null);
          args.push('--assessment', encoded);
        }
        reply(await this.callbacks.readDashboard(save ? 'health-record' : 'health', args));
      } catch {
        reply(null);
      } finally {
        if (save) pending.delete(type);
      }
    };
    const report = async (msg: Record<string, unknown>) => {
      if (pending.has('report')) { queuedReport = msg; return; }
      pending.add('report');
      try {
        const args: string[] = [];
        for (const key of ['from-ms', 'until-ms', 'compare-from-ms', 'compare-until-ms']) {
          const value = msg[key];
          if (value === undefined) continue;
          if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('Invalid timestamp');
          args.push('--' + key, String(value));
        }
        const slug = msg['task'];
        if (slug) {
          if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(slug)) throw new Error('Invalid task');
          args.push('--slug', slug);
        }
        const data = await this.callbacks.readDashboard('report', args);
        if (this.panel === panel) void panel.webview.postMessage({ type: 'report', seq: msg['seq'], data });
      } catch {
        if (this.panel === panel) void panel.webview.postMessage({ type: 'report', seq: msg['seq'], data: null });
      } finally {
        pending.delete('report');
        const next = queuedReport;
        queuedReport = undefined;
        if (next && this.panel === panel) void report(next);
      }
    };
    this.disposables.push(
      dashboard,
      panel.webview.onDidReceiveMessage((raw) => {
        if (this.panel !== panel || !raw || typeof raw !== 'object') return;
        const msg = raw as Record<string, unknown>;
        const type = msg['type'];
        if (type === 'readHealth' || type === 'saveHealth') {
          void health(msg, type === 'saveHealth');
        } else if (type === 'readReport') {
          void report(msg);
        } else if (type === 'saveReport' && !saving) {
          saving = true;
          void this.saveReport(msg['rows']).finally(() => { saving = false; });
        } else if (type === 'readDashboard') {
          dashboard.request(msg['seq']);
        } else if (type === 'pauseDashboard') {
          dashboard.suspend();
        } else if (type === 'readMonitor') {
          if (pending.has(type) || panel.visible === false) return;
          pending.add(type);
          void this.callbacks.readDashboard('monitor').catch(() => null).then(data => {
            pending.delete(type);
            if (this.panel === panel && !this.disposed) void panel.webview.postMessage({ type: 'monitor', data });
          });
        } else if (type === 'ready') {
          this.callbacks.onReady();
        } else if (type === 'orchestratorAction') {
          this.callbacks.onOrchestratorAction(msg);
        } else if (type === 'flowComment' && typeof msg['text'] === 'string') {
          const anchors = Array.isArray(msg['commentAnchors']) ? msg['commentAnchors'] : [];
          this.callbacks.onFlowComment({ text: msg['text'], commentAnchors: anchors });
        } else if (type === 'focusChat') {
          this.callbacks.onFocusChat();
        }
      }),
      panel.onDidDispose(() => {
        if (this.panel === panel) {
          this.clearDisposables();
          this.panel = undefined;
        }
      }),
    );
    panel.webview.html = buildExecutionFlowHtml(randomBytes(16).toString('base64'));
  }

  postFlowState(payload: ExecutionFlowStatePayload): void {
    if (!this.panel || this.disposed) return;
    void this.panel.webview.postMessage({
      type: 'flowState',
      activeId: payload.activeId,
      sessionTitle: payload.sessionTitle,
      running: payload.running,
      ...(payload.worktree !== undefined ? { worktree: payload.worktree } : {}),
      orchestratorQueue: payload.orchestratorQueue,
      latestAssistantMsgId: payload.latestAssistantMsgId ?? '',
    });
  }

  private clearDisposables(): void {
    this.dashboard = undefined;
    for (const d of this.disposables) {
      try { d.dispose(); } catch { /* ignore */ }
    }
    this.disposables = [];
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const p = this.panel;
    this.panel = undefined;
    this.clearDisposables();
    if (p) {
      try { p.dispose(); } catch { /* ignore */ }
    }
  }
}
