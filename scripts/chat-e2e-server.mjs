import * as fs from 'node:fs';
import * as http from 'node:http';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withStateDb } from '../dist/infrastructure/database/state-db.js';
import { finishExecutionSpanSafe, recordCompletedSpanSafe, startExecutionSpanSafe } from '../dist/observability/telemetry/execution-telemetry.js';

const require = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_DIST_PATH = path.resolve(REPO_ROOT, 'dist', 'cli.js');
const { ChatViewProvider } = require(path.resolve(REPO_ROOT, 'vscode-extension', 'dist', 'chat', 'chat-view.js'));

const VSCODE_DARK_THEME_CSS = `:root{
color-scheme:dark;
--vscode-font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
--vscode-font-size:13px;
--vscode-editor-font-family:Consolas,"Courier New",monospace;
--vscode-foreground:#cccccc;
--vscode-descriptionForeground:#9d9d9d;
--vscode-editor-foreground:#d4d4d4;
--vscode-editor-background:#1e1e1e;
--vscode-sideBar-background:#252526;
--vscode-editorWidget-background:#252526;
--vscode-panel-border:#3c3c3c;
--vscode-input-background:#3c3c3c;
--vscode-input-foreground:#cccccc;
--vscode-input-border:#3c3c3c;
--vscode-input-placeholderForeground:#8c8c8c;
--vscode-button-background:#0e639c;
--vscode-button-hoverBackground:#1177bb;
--vscode-button-foreground:#ffffff;
--vscode-button-secondaryBackground:#3a3d41;
--vscode-button-secondaryHoverBackground:#45494e;
--vscode-button-secondaryForeground:#ffffff;
--vscode-badge-background:#4d4d4d;
--vscode-badge-foreground:#ffffff;
--vscode-textLink-foreground:#3794ff;
--vscode-textCodeBlock-background:#2d2d30;
--vscode-focusBorder:#007fd4;
--vscode-list-hoverBackground:#2a2d2e;
--vscode-list-activeSelectionBackground:#094771;
--vscode-list-activeSelectionForeground:#ffffff;
--vscode-toolbar-hoverBackground:#383a3d;
--vscode-errorForeground:#f48771;
--vscode-editorWarning-foreground:#cca700;
--vscode-charts-green:#4ec9b0;
--vscode-charts-blue:#3794ff;
--vscode-testing-iconPassed:#73c991;
}`;

function parseArgs(argv) {
  let port = 4173;
  let repo = '';
  let sandbox = false;
  let liveAgent = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--port' && argv[i + 1]) {
      port = Number(argv[i + 1]);
      i += 1;
    } else if (a === '--repo' && argv[i + 1]) {
      repo = path.resolve(argv[i + 1]);
      i += 1;
    } else if (a === '--sandbox') {
      sandbox = true;
    } else if (a === '--live-agent') {
      liveAgent = true;
    }
  }
  if (!Number.isFinite(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid --port: ${port}`);
  }
  if (!repo) sandbox = true;
  return { port: Math.trunc(port), repo, sandbox, liveAgent };
}

function makeNoopDisposable() {
  return { dispose() {} };
}

function seedSandboxRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-chat-e2e-'));
  const config = {
    version: 1,
    verifyCommands: [],
    evaluators: [
      { id: 'agy-neon', provider: 'agy', model: 'gemini-pro-orchestrator-neon-xhigh', effort: 'xhigh', required: true },
    ],
  };
  fs.writeFileSync(path.join(dir, 'crucible.config.json'), `${JSON.stringify(config, null, 2)}\n`, 'utf8');

  const now = Date.now();
  const isoAgo = (sec) => new Date(now - sec * 1000).toISOString();

  withStateDb(dir, (db) => {
    db.upsertOrchestratorItem({
      id: 'orch_e2e_demo_1',
      slug: 'task-swarm-demo',
      title: 'STATSPACK execution flow demo',
      requestText: 'Live swarm flow visualization & STATSPACK telemetry demo task.',
      sourceChatId: null,
      complexity: 'standard',
      stage: 'IMPLEMENTING',
      scopeGlobs: ['src/observability/telemetry/execution-telemetry.ts'],
      dependsOn: [],
      gatePolicy: { designApproval: 'auto', mergeApproval: 'manual' },
      priority: 10,
      activeSessionId: null,
      specPath: null,
      blockedReason: null,
      createdAt: isoAgo(180),
      updatedAt: isoAgo(5),
    });
    db.upsertOrchestratorItem({
      id: 'orch_e2e_demo_2',
      slug: 'task-telemetry-ui',
      title: 'Improve Mermaid status badges',
      requestText: 'Style Mermaid active/done/failed nodes cleanly under strict CSP.',
      sourceChatId: null,
      complexity: 'simple',
      stage: 'AWAITING_MERGE_APPROVAL',
      scopeGlobs: ['vscode-extension/src/shared/mermaid.ts'],
      dependsOn: [],
      gatePolicy: { designApproval: 'auto', mergeApproval: 'manual' },
      priority: 5,
      activeSessionId: null,
      specPath: null,
      blockedReason: null,
      createdAt: isoAgo(420),
      updatedAt: isoAgo(90),
    });
    db.upsertProtocolMessage({
      id: 'pm_e2e_esc_1',
      kind: 'scope_escalation',
      workOrderId: 'task-swarm-demo',
      revision: 1,
      baselineHash: null,
      headSha: null,
      status: 'open',
      payloadJson: JSON.stringify({ reason: 'Shared CSS scope check' }),
      createdAt: isoAgo(110),
      updatedAt: isoAgo(45),
    });
    db.upsertProtocolMessage({
      id: 'pm_e2e_fb_1',
      kind: 'code_review_feedback',
      workOrderId: 'task-swarm-demo',
      revision: 1,
      baselineHash: null,
      headSha: null,
      status: 'open',
      payloadJson: JSON.stringify({ feedback: 'Check narrow viewport wrapping on hotspot badges' }),
      createdAt: isoAgo(36),
      updatedAt: isoAgo(36),
    });
    db.upsertProtocolMessage({
      id: 'pm_e2e_qv_1',
      kind: 'quality_verdict',
      workOrderId: 'task-telemetry-ui',
      revision: 1,
      baselineHash: null,
      headSha: null,
      status: 'approved',
      payloadJson: JSON.stringify({ verdict: 'CSP compliant and visually clean' }),
      createdAt: isoAgo(70),
      updatedAt: isoAgo(70),
    });
    db.insertProductRuling({
      id: 'rul_e2e_1',
      authorityTier: 'tier2_orchestrator',
      triggerKind: 'scope_escalation',
      triggerId: 'pm_e2e_esc_1',
      affectedWorkOrders: ['task-swarm-demo'],
      decisionSummary: 'Allow shared panel CSS edit',
      rationale: 'Keep strict CSP intact',
      criteriaUpdates: [],
      humanDecisionRef: null,
      createdAt: isoAgo(95),
    });
    db.insertProductRuling({
      id: 'rul_e2e_2',
      authorityTier: 'tier3_human',
      triggerKind: 'human_decision_request',
      triggerId: null,
      affectedWorkOrders: ['task-telemetry-ui'],
      decisionSummary: 'Merge after visual review',
      rationale: 'Manual approval policy',
      criteriaUpdates: [],
      humanDecisionRef: null,
      createdAt: isoAgo(60),
    });
  });

  // Historical completed task (`task-telemetry-ui`)
  recordCompletedSpanSafe(dir, {
    workOrderId: 'task-telemetry-ui',
    actor: 'A',
    stage: 'run',
    status: 'PASSED',
    durationMs: 14_200,
    inputTokens: 12_400,
    cachedTokens: 4_800,
    outputTokens: 1_900,
    costJpy: 18.6,
    model: 'gemini-pro-orchestrator-neon',
    endedAt: isoAgo(150),
    detailSummary: 'Mermaid class parsing & CSS',
  });
  recordCompletedSpanSafe(dir, {
    workOrderId: 'task-telemetry-ui',
    actor: 'M',
    stage: 'verify_unit',
    status: 'PASSED',
    durationMs: 6_800,
    endedAt: isoAgo(130),
    detailSummary: 'test:unit',
  });
  recordCompletedSpanSafe(dir, {
    workOrderId: 'task-telemetry-ui',
    actor: 'Q',
    stage: 'review_diff',
    status: 'PASSED',
    durationMs: 9_400,
    inputTokens: 6_200,
    cachedTokens: 1_100,
    outputTokens: 780,
    costJpy: 9.2,
    model: 'gemini-pro-orchestrator-neon-xhigh',
    endedAt: isoAgo(110),
    detailSummary: 'APPROVE',
  });
  // Read-only inspector span
  recordCompletedSpanSafe(dir, {
    workOrderId: 'repo-main',
    actor: 'R',
    stage: 'o_inspect',
    status: 'PASSED',
    durationMs: 2_300,
    inputTokens: 1_800,
    cachedTokens: 300,
    outputTokens: 290,
    costJpy: 2.4,
    model: 'gemini-pro-orchestrator-neon-medium',
    endedAt: isoAgo(75),
    detailSummary: 'Check CSP compliance',
  });
  // Live running ball-holder (`task-swarm-demo`) with rework history
  recordCompletedSpanSafe(dir, {
    workOrderId: 'task-swarm-demo',
    actor: 'A',
    stage: 'run',
    status: 'PASSED',
    durationMs: 6_200,
    inputTokens: 4_100,
    cachedTokens: 900,
    outputTokens: 650,
    costJpy: 5.4,
    model: 'gemini-pro-orchestrator-neon',
    endedAt: isoAgo(58),
    detailSummary: 'Initial swarm panel implementation',
  });
  recordCompletedSpanSafe(dir, {
    workOrderId: 'task-swarm-demo',
    actor: 'M',
    stage: 'verify_unit',
    status: 'FAILED',
    durationMs: 4_100,
    endedAt: isoAgo(40),
    detailSummary: 'test:unit (initial)',
  });
  const initialActiveSpanId = startExecutionSpanSafe(dir, {
    workOrderId: 'task-swarm-demo',
    actor: 'A',
    stage: 'run_fix',
    startedAt: isoAgo(12),
    model: 'gemini-pro-orchestrator-neon',
    detailSummary: 'Swarm panel live wiring',
  });

  return { dir, initialActiveSpanId };
}

function createVscodeShim(repoRoot, configOverrides) {
  const configValues = {
    cliPath: CLI_DIST_PATH,
    queueAutoRun: false,
    coordinatorIsolation: false,
    singleCoordinatorChat: false,
    ...configOverrides,
  };
  return {
    StatusBarAlignment: { Left: 1, Right: 2 },
    ColorThemeKind: { Light: 1, Dark: 2, HighContrast: 3 },
    ViewColumn: { Active: -1, Beside: -2, One: 1, Two: 2 },
    Uri: {
      file(fsPath) {
        return { fsPath, toString: () => `file:///${fsPath.replace(/\\/g, '/')}` };
      },
      parse(val) {
        return { fsPath: val, toString: () => val };
      },
    },
    env: {
      appName: 'Crucible Chat E2E Browser Shim',
      async openExternal() { return true; },
    },
    window: {
      terminals: [],
      state: { focused: true },
      onDidChangeWindowState: () => makeNoopDisposable(),
      activeColorTheme: { kind: 2 },
      onDidChangeActiveColorTheme: () => makeNoopDisposable(),
      createStatusBarItem: () => ({ text: '', show() {}, dispose() {} }),
      createTerminal: (opts) => ({ name: opts.name, show() {}, sendText() {} }),
      showQuickPick: async () => undefined,
      showInputBox: async () => undefined,
      showOpenDialog: async () => undefined,
      showInformationMessage: async (msg) => { console.log(`[ui-info] ${msg}`); return undefined; },
      showWarningMessage: async (msg) => { console.log(`[ui-warn] ${msg}`); return undefined; },
      showErrorMessage: async (msg) => { console.error(`[ui-error] ${msg}`); return undefined; },
      showTextDocument: async () => undefined,
    },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: repoRoot, toString: () => `file:///${repoRoot.replace(/\\/g, '/')}` }, name: path.basename(repoRoot) }],
      getConfiguration: () => ({
        get(key, fallback) {
          return Object.prototype.hasOwnProperty.call(configValues, key) ? configValues[key] : fallback;
        },
      }),
      createFileSystemWatcher: () => ({
        onDidCreate: () => makeNoopDisposable(),
        onDidChange: () => makeNoopDisposable(),
        onDidDelete: () => makeNoopDisposable(),
        dispose() {},
      }),
    },
    commands: {
      registerCommand: () => makeNoopDisposable(),
      executeCommand: async () => undefined,
      getCommands: async () => [],
    },
  };
}

function createStreamingStubAgyTurn() {
  return function stubStartAgyTurn(params) {
    let cancelled = false;
    const timers = [];
    const schedule = (ms, fn) => {
      const t = setTimeout(() => {
        if (!cancelled) fn();
      }, ms);
      timers.push(t);
    };
    const cleanPrompt = params.prompt.replace(/\n\n\[System note:[\s\S]*$/i, '').trim();
    const reply = [
      `### Response (E2E stub)`,
      '',
      `Received: ${cleanPrompt.split('\n').slice(-1)[0]?.slice(0, 120) || '(empty)'}`,
      '',
      '```mermaid',
      'flowchart LR',
      '  H(["H"]) --> O["O"]:::done --> A["A: run"]:::active --> Q["Q: review"]:::idle',
      '```',
      '',
      '- **Status:** Streaming and Mermaid rendering are working.',
      '- Use `/stats` to post the current STATSPACK summary.',
    ].join('\n');

    schedule(25, () => params.onInit?.({ kind: 'init', conversationId: 'e2e-stub-conv', model: params.model }));
    schedule(60, () => params.onActivity?.({
      kind: 'tool',
      stepIndex: 1,
      state: 'running',
      toolName: 'read_file',
      detail: 'Inspecting execution_spans summary',
      output: '',
    }));
    schedule(140, () => params.onActivity?.({
      kind: 'tool',
      stepIndex: 1,
      state: 'done',
      toolName: 'read_file',
      detail: 'Inspecting execution_spans summary',
      output: 'OK',
      durationSec: 0.08,
    }));
    schedule(180, () => params.onDelta?.(reply.slice(0, Math.floor(reply.length / 2)), { stepIndex: 2 }));
    schedule(260, () => params.onDelta?.(reply.slice(Math.floor(reply.length / 2)), { stepIndex: 2 }));
    schedule(310, () => params.onUsage?.({ kind: 'usage', contextTokens: 6420, durationSec: 0.31 }));
    schedule(340, () => params.onDone?.({
      kind: 'result',
      conversationId: 'e2e-stub-conv',
      response: reply,
      isError: false,
      durationSec: 0.34,
      usage: { inputTokens: 1200, cachedInputTokens: 400, outputTokens: 280, contextTokens: 6420 },
    }));

    return {
      cancel() {
        cancelled = true;
        for (const t of timers) clearTimeout(t);
        params.onCancel?.();
      },
    };
  };
}

function injectBrowserBridge(rawHtml, opts = {}) {
  const eventsPath = opts.eventsPath || '/api/events';
  const messagePath = opts.messagePath || '/api/message';
  const nonceMatch = /<script nonce="([^"]+)">/.exec(rawHtml);
  const nonce = nonceMatch ? nonceMatch[1] : '';
  const cspPatched = rawHtml.replace(
    /(<meta http-equiv="Content-Security-Policy" content="[^"]*)(")/,
    `$1 connect-src 'self';$2`,
  );
  const themeStyle = `<style nonce="${nonce}">\n${VSCODE_DARK_THEME_CSS}\n</style>\n`;
  const bridgeScript = `<script nonce="${nonce}">
(function(){
  window.__crucibleCspViolations = [];
  window.__crucibleConsoleErrors = [];
  window.__cruciblePostedMessages = [];
  document.addEventListener('securitypolicyviolation', function(e){
    window.__crucibleCspViolations.push({
      directive: e.effectiveDirective || e.violatedDirective || '',
      blockedURI: e.blockedURI || 'inline',
      lineNumber: e.lineNumber || 0,
    });
  });
  var origErr = console.error;
  console.error = function(){
    try { window.__crucibleConsoleErrors.push(Array.prototype.slice.call(arguments).map(String).join(' ')); } catch(_){}
    return origErr.apply(console, arguments);
  };
  var es = new EventSource(${JSON.stringify(eventsPath)});
  es.onmessage = function(ev){
    try {
      var payload = JSON.parse(ev.data);
      window.dispatchEvent(new MessageEvent('message', { data: payload }));
    } catch(_){}
  };
  window.acquireVsCodeApi = function(){
    var saved = null;
    return {
      postMessage: function(msg){
        window.__cruciblePostedMessages.push(msg);
        fetch(${JSON.stringify(messagePath)}, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(msg),
        }).catch(function(err){
          console.error('[bridge postMessage failed]', err && err.message || String(err));
        });
      },
      getState: function(){ return saved; },
      setState: function(next){ saved = next; return next; },
    };
  };
})();
</script>\n`;
  const withTheme = cspPatched.includes('</head>')
    ? cspPatched.replace('</head>', `${themeStyle}</head>`)
    : `${themeStyle}${cspPatched}`;
  const anchor = `<script nonce="${nonce}">`;
  return withTheme.includes(anchor)
    ? withTheme.replace(anchor, `${bridgeScript}${anchor}`)
    : `${bridgeScript}${withTheme}`;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

export async function startChatE2eServer(rawOpts = {}) {
  const opts = {
    port: rawOpts.port ?? 4173,
    repo: rawOpts.repo ?? '',
    sandbox: rawOpts.sandbox ?? !rawOpts.repo,
    liveAgent: rawOpts.liveAgent ?? false,
  };
  const sandboxInfo = opts.sandbox ? seedSandboxRepo() : null;
  const repoRoot = sandboxInfo ? sandboxInfo.dir : opts.repo;

  const vscode = createVscodeShim(repoRoot, {});
  const flowSseClients = new Set();
  let lastFlowStateMsg = null;
  let flowMessageListener = null;
  let flowWebviewHtml = '';
  const broadcastFlow = (message) => {
    if (message && typeof message === 'object' && message.type === 'flowState') {
      lastFlowStateMsg = message;
    }
    const wire = `data: ${JSON.stringify(message)}\n\n`;
    for (const r of [...flowSseClients]) {
      try { r.write(wire); } catch { flowSseClients.delete(r); }
    }
  };
  vscode.window.createWebviewPanel = (viewType, title) => {
    const webview = {
      cspSource: '',
      options: {},
      get html() { return flowWebviewHtml; },
      set html(v) { flowWebviewHtml = v; },
      asWebviewUri: (uri) => uri,
      async postMessage(message) { broadcastFlow(message); return true; },
      onDidReceiveMessage(listener) { flowMessageListener = listener; return makeNoopDisposable(); },
    };
    return {
      viewType,
      title,
      webview,
      reveal() {},
      onDidDispose: () => makeNoopDisposable(),
      dispose() {},
    };
  };
  const deps = opts.liveAgent ? {} : { startAgyTurnFn: createStreamingStubAgyTurn() };
  const provider = new ChatViewProvider(vscode, deps);

  const sseClients = new Set();
  let lastStateMsg = null;
  let webviewMessageListener = null;

  const broadcast = (message) => {
    if (message && typeof message === 'object' && message.type === 'state') {
      lastStateMsg = message;
    }
    const wire = `data: ${JSON.stringify(message)}\n\n`;
    for (const res of [...sseClients]) {
      try {
        res.write(wire);
      } catch {
        sseClients.delete(res);
      }
    }
  };

  const mockWebview = {
    cspSource: '',
    options: {},
    html: '',
    asWebviewUri: (uri) => uri,
    async postMessage(message) {
      broadcast(message);
      return true;
    },
    onDidReceiveMessage(listener) {
      webviewMessageListener = listener;
      return makeNoopDisposable();
    },
  };

  const mockWebviewView = {
    webview: mockWebview,
    visible: true,
    onDidDispose: () => makeNoopDisposable(),
    onDidChangeVisibility: () => makeNoopDisposable(),
    show() {},
  };

  await provider.resolveWebviewView(mockWebviewView, undefined, { isCancellationRequested: false });

  // Link the initial sandbox chat session to seeded items & spans so Session 1 displays them and new empty sessions stay clean.
  if (sandboxInfo && lastStateMsg && typeof lastStateMsg.activeId === 'string' && lastStateMsg.activeId) {
    const linkedChatId = lastStateMsg.activeId;
    withStateDb(repoRoot, (db) => {
      for (const itemId of ['orch_e2e_demo_1', 'orch_e2e_demo_2']) {
        const item = db.getOrchestratorItem(itemId);
        if (item) {
          db.upsertOrchestratorItem({ ...item, sourceChatId: linkedChatId });
        }
      }
    });
    const { DatabaseSync } = await import('node:sqlite');
    const rawDb = new DatabaseSync(path.join(repoRoot, '.crucible-runtime', 'crucible.db'));
    try {
      rawDb.prepare('UPDATE execution_spans SET chat_session_id = ? WHERE chat_session_id IS NULL').run(linkedChatId);
    } finally {
      rawDb.close();
    }
    if (webviewMessageListener) {
      await webviewMessageListener({ type: 'orchestratorAction', action: 'refresh' });
    }
  }

  // Sandbox simulation state for live ball-holder transitions
  let simStep = 0;
  let activeSpanId = sandboxInfo?.initialActiveSpanId ?? null;
  const simStages = [
    { actor: 'M', stage: 'verify_unit', model: null, detail: 'test:unit (rerun)' },
    { actor: 'Q', stage: 'review_diff', model: 'gemini-pro-orchestrator-neon-xhigh', detail: 'review (diff)' },
    { actor: 'M', stage: 'merge', model: null, detail: 'merge task-swarm-demo' },
    null, // all done
  ];

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');

    if (req.method === 'GET' && reqUrl.pathname === '/') {
      const html = injectBrowserBridge(mockWebview.html);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(html);
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/flow') {
      if (!flowWebviewHtml) provider.openExecutionFlowPanel();
      const html = injectBrowserBridge(flowWebviewHtml, { eventsPath: '/api/flow-events', messagePath: '/api/flow-message' });
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(html);
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/flow-events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      flowSseClients.add(res);
      if (lastFlowStateMsg) {
        res.write(`data: ${JSON.stringify(lastFlowStateMsg)}\n\n`);
      }
      req.on('close', () => { flowSseClients.delete(res); });
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/flow-message') {
      try {
        const msg = await readJsonBody(req);
        if (flowMessageListener) await flowMessageListener(msg);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      sseClients.add(res);
      if (lastStateMsg) {
        res.write(`data: ${JSON.stringify(lastStateMsg)}\n\n`);
      }
      req.on('close', () => {
        sseClients.delete(res);
      });
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/message') {
      try {
        const msg = await readJsonBody(req);
        if (webviewMessageListener) {
          await webviewMessageListener(msg);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/simulate-step') {
      if (!sandboxInfo) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'simulate-step is only available in --sandbox mode' }));
        return;
      }
      if (activeSpanId) {
        finishExecutionSpanSafe(repoRoot, activeSpanId, {
          status: 'PASSED',
          durationMs: 3200 + simStep * 1100,
          inputTokens: 1500,
          cachedTokens: 300,
          outputTokens: 320,
          costJpy: 2.8,
          detailSummary: 'simulated step done',
        });
        activeSpanId = null;
      }
      const next = simStages[simStep % simStages.length];
      simStep += 1;
      if (next) {
        activeSpanId = startExecutionSpanSafe(repoRoot, {
          workOrderId: 'task-swarm-demo',
          chatSessionId: lastStateMsg?.activeId,
          actor: next.actor,
          stage: next.stage,
          model: next.model,
          detailSummary: next.detail,
        });
      }
      if (webviewMessageListener) {
        await webviewMessageListener({ type: 'orchestratorAction', action: 'refresh' });
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        step: simStep,
        activeStage: next ? `${next.actor}:${next.stage}` : 'DONE',
      }));
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/simulate-report') {
      if (!sandboxInfo) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'simulate-report is only available in --sandbox mode' }));
        return;
      }
      const { appendMessage } = require(path.resolve(REPO_ROOT, 'vscode-extension', 'dist', 'chat', 'chat-store.js'));
      const activeId = lastStateMsg && typeof lastStateMsg.activeId === 'string' ? lastStateMsg.activeId : '';
      if (!activeId) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'No active chat session' }));
        return;
      }
      const reportMd = '❌ Auto-run stopped: `task-swarm-demo` (**VERIFY_FAILED**): unit test timeout — After review and fixes, run `/queue retry task-swarm-demo`.';
      appendMessage(repoRoot, activeId, {
        role: 'assistant',
        markdown: reportMd,
        providerBadge: 'cli',
        orchestratorReport: {
          itemId: 'orch_e2e_demo_1',
          slug: 'task-swarm-demo',
          stage: 'VERIFY_FAILED',
          status: 'error',
        },
      });
      if (webviewMessageListener) {
        await webviewMessageListener({ type: 'orchestratorAction', action: 'refresh' });
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, sessionId: activeId }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  let closed = false;
  const close = () => new Promise((resolve) => {
    if (closed) { resolve(); return; }
    closed = true;
    try { provider.dispose(); } catch { /* ignore */ }
    for (const res of sseClients) {
      try { res.end(); } catch { /* ignore */ }
    }
    sseClients.clear();
    for (const res of flowSseClients) {
      try { res.end(); } catch { /* ignore */ }
    }
    flowSseClients.clear();
    server.close(() => {
      if (sandboxInfo) {
        try { fs.rmSync(sandboxInfo.dir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      resolve();
    });
    setTimeout(() => {
      if (sandboxInfo) {
        try { fs.rmSync(sandboxInfo.dir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      resolve();
    }, 1000).unref();
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, '127.0.0.1', resolve);
  });
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : opts.port;
  const url = `http://127.0.0.1:${actualPort}`;
  return { url, port: actualPort, repoRoot, sandbox: opts.sandbox, liveAgent: opts.liveAgent, close };
}

function isCliMain() {
  if (!process.argv[1]) return false;
  try {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isCliMain()) {
  const opts = parseArgs(process.argv.slice(2));
  startChatE2eServer(opts).then((srv) => {
    const onSig = () => { void srv.close().then(() => process.exit(0)); };
    process.on('SIGINT', onSig);
    process.on('SIGTERM', onSig);
    console.log(`Crucible Chat E2E Server listening on ${srv.url} (mode=${srv.sandbox ? 'sandbox' : 'repo'}, agent=${srv.liveAgent ? 'live' : 'stub'}, repo=${srv.repoRoot})`);
  }).catch((err) => {
    console.error(err instanceof Error ? err.stack || err.message : String(err));
    process.exit(1);
  });
}
