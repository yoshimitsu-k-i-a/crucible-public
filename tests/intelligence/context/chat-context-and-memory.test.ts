import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildChatHandoffContext,
  deleteChatSessionMemory,
  searchChatSessionMemory,
  syncChatSessionMemory,
} from '../../../src/intelligence/context/chat-memory.js';
import { handleMcpJsonRpcRequest } from '../../../src/orchestration/dispatch/orchestrator-mcp.js';
import { rebuildStateDb, withStateDb } from '../../../src/infrastructure/database/state-db.js';
import {
  parseAgyStreamLine,
  startAgyTurn,
  type StartAgyTurnParams,
} from '../../../vscode-extension/src/chat/chat-runner.js';
import {
  buildConsultationPrompt,
  deriveSessionTitle,
  getSession,
  loadSessionIndex,
  rotateSessionBackend,
  saveSession,
} from '../../../vscode-extension/src/chat/chat-store.js';
import { buildChatWebviewHtml } from '../../../vscode-extension/src/chat/chat-view-html.js';
import { buildExecutionFlowHtml } from '../../../vscode-extension/src/cockpit/execution-flow-html.js';
import { ChatViewProvider } from '../../../vscode-extension/src/chat/chat-view.js';
import type { Uri, VscodeApi, WebviewView } from '../../../vscode-extension/src/shared/vscode-api.js';

const tempDirs: string[] = [];
const providers: ChatViewProvider[] = [];

function makeTempDir(prefix = 'crucible-ctx-mem-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeSpawn(lines: readonly string[]) {
  return (() => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: PassThrough;
      stderr: PassThrough;
      stdin: PassThrough;
      kill: () => boolean;
    };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = () => true;
    queueMicrotask(() => {
      for (const line of lines) {
        child.stdout.write(`${line}\n`);
      }
      child.stdout.end();
      child.emit('exit', 0, null);
      child.emit('close', 0, null);
    });
    return child;
  }) as unknown as NonNullable<StartAgyTurnParams['spawnImpl']>;
}

function createHarness(
  repoRoot: string,
  opts: {
    coordinatorIsolation?: boolean;
    worldSummaries?: string[];
    handoff?: { rollingSummaryMd: string; ragSectionMd: string; hitCount: number };
  } = {},
) {
  const posted: Array<Record<string, unknown>> = [];
  const agyCalls: StartAgyTurnParams[] = [];
  const synced: Array<{ sessionId: string; count: number }> = [];
  const deleted: string[] = [];
  const handoffQueries: Array<{ query: string; excludeMessageIds: readonly string[] }> = [];
  let worldIdx = 0;

  const vscode: VscodeApi = {
    StatusBarAlignment: { Left: 1, Right: 2 },
    Uri: { file: (fsPath: string): Uri => ({ fsPath }) },
    window: {
      terminals: [],
      state: { focused: true },
      createStatusBarItem: () => ({ text: '', show() {}, dispose() {} }),
      createTerminal: (o) => ({ name: o.name, show() {}, sendText() {} }),
      showQuickPick: async () => undefined,
      showInputBox: async () => undefined,
      showInformationMessage: async () => undefined,
      showWarningMessage: async () => undefined,
      showErrorMessage: async () => undefined,
      showTextDocument: async () => undefined,
    },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: repoRoot }, name: path.basename(repoRoot) }],
      getConfiguration: () => ({
        get: <T>(key: string, defaultValue?: T): T | undefined => {
          if (key === 'coordinatorIsolation') return (opts.coordinatorIsolation ?? true) as T;
          if (key === 'chatWorktreeMode') return false as T;
          if (key === 'chatNotifyMode') return 'off' as T;
          if (key === 'queueAutoRun') return false as T;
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
    disableAutoDrain: true,
    runPreflight: () => ({ section: '' }),
    initOrchestratorIsolationFn: () => ({ isolationDir: repoRoot, mcpPermissionAllowRules: [] }),
    readOrchestratorWorldSummaryFn: () => {
      const list = opts.worldSummaries ?? ['Protocol State: workOrders=0 openAlerts=0'];
      const val = list[Math.min(worldIdx, list.length - 1)];
      worldIdx += 1;
      return val;
    },
    syncChatMemoryFn: ({ sessionId, messages }) => {
      synced.push({ sessionId, count: messages.length });
    },
    fetchChatHandoffContextFn: ({ query, excludeMessageIds }) => {
      handoffQueries.push({ query, excludeMessageIds });
      return opts.handoff;
    },
    deleteChatMemoryFn: ({ sessionId }) => {
      deleted.push(sessionId);
    },
    importCostFn: () => {},
    startAgyTurnFn: (params) => {
      agyCalls.push(params);
      return { cancel() {} };
    },
  });
  providers.push(provider);

  const webviewView: WebviewView = {
    webview: {
      cspSource: 'https://file+.vscode-resource.vscode-cdn.net',
      options: {},
      html: '',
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

  return { provider, posted, agyCalls, synced, deleted, handoffQueries };
}

afterEach(() => {
  while (providers.length > 0) {
    try { providers.pop()!.dispose(); } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('single-step context token tracking', () => {
  it('parseAgyStreamLine preserves usage even when text_delta is present on agent_response', () => {
    const withBoth = parseAgyStreamLine(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 3,
        step_type: 'agent_response',
        state: 'DONE',
        text_delta: '最終応答',
        duration_sec: 1.2,
        usage: { input_tokens: 2623, cache_read_tokens: 19325, thinking_tokens: 325 },
      },
    }));
    expect(withBoth).toEqual({
      kind: 'delta',
      text: '最終応答',
      stepIndex: 3,
      usage: { contextTokens: 21948, durationSec: 1.2, thinkingTokens: 325 },
    });

    const deltaOnly = parseAgyStreamLine(JSON.stringify({
      event: 'step_update',
      step_update: { step_index: 2, step_type: 'agent_response', text_delta: '途中' },
    }));
    expect(deltaOnly).toEqual({ kind: 'delta', text: '途中', stepIndex: 2 });
  });

  it('startAgyTurn keeps latest single-step contextTokens instead of cumulative result.usage', async () => {
    const usageEvents: number[] = [];
    let doneContextTokens: number | undefined;
    let doneInputTokens: number | undefined;

    await new Promise<void>((resolve) => {
      startAgyTurn({
        repoRoot: process.cwd(),
        executablePath: 'fake-agy',
        model: 'gemini-pro-orchestrator-neon-medium',
        prompt: 'hi',
        spawnImpl: makeFakeSpawn([
          JSON.stringify({ event: 'init', conversation_id: 'conv-1', model: 'gemini-pro-orchestrator-neon-medium' }),
          JSON.stringify({
            event: 'step_update',
            step_update: {
              step_index: 1,
              step_type: 'agent_response',
              state: 'DONE',
              usage: { input_tokens: 21382, cache_read_tokens: 0, output_tokens: 316 },
            },
          }),
          JSON.stringify({
            event: 'step_update',
            step_update: {
              step_index: 3,
              step_type: 'agent_response',
              state: 'DONE',
              text_delta: 'ok',
              usage: { input_tokens: 2623, cache_read_tokens: 19325, output_tokens: 402 },
            },
          }),
          JSON.stringify({
            event: 'result',
            conversation_id: 'conv-1',
            response: 'ok',
            usage: { input_tokens: 24005, cache_read_tokens: 19325, output_tokens: 718 },
          }),
        ]),
        onUsage: (evt) => usageEvents.push(evt.contextTokens),
        onDone: (evt) => {
          doneContextTokens = evt.usage?.contextTokens;
          doneInputTokens = evt.usage?.inputTokens;
          resolve();
        },
      });
    });

    expect(usageEvents).toEqual([21382, 21948]);
    expect(doneContextTokens).toBe(21948);
    expect(doneInputTokens).toBe(24005);
  });

  it('startAgyTurn falls back to result.usage when no step_update.usage is emitted', async () => {
    const usageEvents: number[] = [];
    let doneContextTokens: number | undefined;

    await new Promise<void>((resolve) => {
      startAgyTurn({
        repoRoot: process.cwd(),
        executablePath: 'fake-agy',
        model: 'gemini-pro-orchestrator-neon-medium',
        prompt: 'hi',
        spawnImpl: makeFakeSpawn([
          JSON.stringify({ event: 'init', conversation_id: 'conv-fb' }),
          JSON.stringify({
            event: 'result',
            conversation_id: 'conv-fb',
            response: 'hello',
            usage: { input_tokens: 5000, cache_read_tokens: 1000, output_tokens: 100 },
          }),
        ]),
        onUsage: (evt) => usageEvents.push(evt.contextTokens),
        onDone: (evt) => {
          doneContextTokens = evt.usage?.contextTokens;
          resolve();
        },
      });
    });

    expect(usageEvents).toEqual([6000]);
    expect(doneContextTokens).toBe(6000);
  });
});

describe('resumed-turn prompt slimming and handoff injection', () => {
  it('omits unchanged world summary and throttles PdM isolation reminder, then re-injects on change or every 5th resumed turn', async () => {
    const repo = makeTempDir();
    const h = createHarness(repo, {
      worldSummaries: [
        'Protocol State: workOrders=0 openAlerts=0',
        'Protocol State: workOrders=0 openAlerts=0',
        'Protocol State: workOrders=1 openAlerts=0',
        'Protocol State: workOrders=1 openAlerts=0',
        'Protocol State: workOrders=1 openAlerts=0',
        'Protocol State: workOrders=1 openAlerts=0',
        'Protocol State: workOrders=1 openAlerts=0',
      ],
      handoff: {
        rollingSummaryMd: '### User Goals & Requests\n- [T1] 四則演算と括弧対応を設計',
        ragSectionMd: '- [Turn 2 / assistant] 制約: ゼロ除算は明示エラーとする方針で合意。',
        hitCount: 1,
      },
    });

    const finish = (idx: number, text: string) => {
      h.agyCalls[idx]!.onInit?.({ kind: 'init', conversationId: 'conv-slim', model: 'm' });
      h.agyCalls[idx]!.onDone?.({ kind: 'result', conversationId: 'conv-slim', response: text, isError: false });
    };

    // Turn 1: fresh backend -> full snapshot included
    await h.provider.handleMessage({ type: 'send', text: 'Turn 1' });
    const sid = loadSessionIndex(repo).activeSessionId!;
    expect(h.agyCalls[0]!.prompt).toContain('## Logical World State Snapshot');
    finish(0, 'Reply 1');
    expect(h.synced).toHaveLength(1);

    // Turn 2: resumed #0, unchanged world summary -> both snapshot & reminder omitted
    await h.provider.handleMessage({ type: 'send', text: 'Turn 2', sessionId: sid });
    expect(h.agyCalls[1]!.conversationId).toBe('conv-slim');
    expect(h.agyCalls[1]!.prompt).not.toContain('## Logical World State Snapshot');
    expect(h.agyCalls[1]!.prompt).not.toContain('[PdM isolation rule:');
    finish(1, 'Reply 2');
    expect(getSession(repo, sid)?.resumedTurnCount).toBe(1);

    // Turn 3: resumed #1, changed world summary -> snapshot re-injected, reminder still throttled
    await h.provider.handleMessage({ type: 'send', text: 'Turn 3', sessionId: sid });
    expect(h.agyCalls[2]!.prompt).toContain('## Logical World State Snapshot');
    expect(h.agyCalls[2]!.prompt).toContain('workOrders=1');
    expect(h.agyCalls[2]!.prompt).not.toContain('[PdM isolation rule:');
    finish(2, 'Reply 3');

    // Simulate reaching resumedTurnCount = 5 to verify periodic reminder refresh
    const s = getSession(repo, sid)!;
    s.resumedTurnCount = 5;
    saveSession(repo, s, false);
    await h.provider.handleMessage({ type: 'send', text: 'Turn 4', sessionId: sid });
    expect(h.agyCalls[3]!.prompt).toContain('[PdM isolation rule:');
    expect(h.agyCalls[3]!.prompt).not.toContain('## Logical World State Snapshot');
    finish(3, 'Reply 4');

    // /compact resets backend + hash + resumedTurnCount, triggers memory sync, and next turn injects rolling summary + RAG
    const syncBeforeCompact = h.synced.length;
    await h.provider.handleMessage({ type: 'send', text: '/compact', sessionId: sid });
    expect(h.synced.length).toBe(syncBeforeCompact + 1);
    const rotated = getSession(repo, sid)!;
    expect(rotated.lastWorldSummaryHash).toBeUndefined();
    expect(rotated.resumedTurnCount ?? 0).toBe(0);

    await h.provider.handleMessage({ type: 'send', text: 'ゼロ除算の方針は？', sessionId: sid });
    expect(h.handoffQueries).toHaveLength(1);
    expect(h.agyCalls[4]!.prompt).toContain('## Session Rolling Summary');
    expect(h.agyCalls[4]!.prompt).toContain('## Relevant Earlier Dialogue (RAG)');
    expect(h.agyCalls[4]!.prompt).toContain('ゼロ除算は明示エラー');

    // Delete session cleans up memory
    await h.provider.handleMessage({ type: 'deleteSession', sessionId: sid });
    expect(h.deleted).toContain(sid);
  });

  it('rotateSessionBackend clears lastWorldSummaryHash and resumedTurnCount', () => {
    const repo = makeTempDir();
    const s = {
      id: 's-rot-meta',
      title: 'T',
      agyConversationId: 'conv-x',
      lastContextTokens: 120_000,
      backendStepCount: 14,
      lastWorldSummaryHash: 'abc123def4567890',
      resumedTurnCount: 7,
      turnCount: 7,
      createdAt: '2026-12-24T00:00:00.000Z',
      updatedAt: '2026-12-24T00:00:00.000Z',
      messages: [],
    };
    saveSession(repo, s, false);
    const out = rotateSessionBackend(repo, s.id);
    expect(out.agyConversationId).toBeUndefined();
    expect(out.lastContextTokens).toBe(0);
    expect(out.backendStepCount).toBe(0);
    expect(out.lastWorldSummaryHash).toBeUndefined();
    expect(out.resumedTurnCount).toBe(0);

    const prompt = buildConsultationPrompt(repo, out, 'hello', true, '', {
      orchestratorMode: true,
      rollingSummary: '### User Goals & Requests\n- [T1] Build calculator',
      ragDialogueSection: '- [Turn 1 / user] keep division errors explicit',
    });
    expect(prompt).toContain('## Session Rolling Summary');
    expect(prompt).toContain('## Relevant Earlier Dialogue (RAG)');
  });
});

describe('SQLite chat memory, FTS5 RAG, MCP isolation, and rebuild durability', () => {
  it('syncs Japanese & English turns, enforces session isolation & sanitization, survives rebuildStateDb, and serves coord_search_chat_history', () => {
    const repo = makeTempDir();
    syncChatSessionMemory(repo, {
      sessionId: 's-alpha',
      messages: [
        { id: 'm1', role: 'user', markdown: '電卓にShunting-Yard構文解析と括弧対応を入れたい。ゼロ除算はエラーにすること。', createdAt: '2026-12-24T01:00:00.000Z' },
        { id: 'm2', role: 'assistant', markdown: '**結論**: Shunting-Yard方式を採用し、`src/parser.ts` の変更は後続タスクに委譲します。制約: ゼロ除算は明示例外とする。', createdAt: '2026-12-24T01:00:05.000Z' },
        { id: 'm3', role: 'user', markdown: '了解、次の確認に進みます。', createdAt: '2026-12-24T01:01:00.000Z' },
        { id: 'm4', role: 'assistant', markdown: '確認事項: 負の単項演算子を対応するかご判断ください。', createdAt: '2026-12-24T01:01:05.000Z' },
      ],
    });
    syncChatSessionMemory(repo, {
      sessionId: 's-beta',
      messages: [
        { id: 'b1', role: 'user', markdown: 'SECRET_BETA_TOKEN Shunting-Yard should never leak across sessions.', createdAt: '2026-12-24T01:02:00.000Z' },
      ],
    });

    // Japanese 2-gram + English FTS search scoped to s-alpha
    const jpSearch = searchChatSessionMemory(repo, { sessionId: 's-alpha', query: 'ゼロ除算', coordinatorMode: true });
    expect(jpSearch.hits.length).toBeGreaterThanOrEqual(1);
    expect(jpSearch.hits.every((h) => h.entryId.startsWith('s-alpha:'))).toBe(true);
    expect(jpSearch.hits.some((h) => h.snippet.includes('SECRET_BETA_TOKEN'))).toBe(false);

    // Physical file path sanitized in Coordinator mode
    const pathCheck = searchChatSessionMemory(repo, { sessionId: 's-alpha', query: 'Shunting-Yard', coordinatorMode: true });
    expect(pathCheck.hits.some((h) => h.snippet.includes('src/parser.ts'))).toBe(false);

    // Exclusion skips already-injected recent messages
    const excluded = searchChatSessionMemory(repo, {
      sessionId: 's-alpha',
      query: 'Shunting-Yard',
      excludeMessageIds: ['m1', 'm2'],
    });
    expect(excluded.hits).toHaveLength(0);

    // Handoff context includes rolling summary + RAG snippet
    const handoff = buildChatHandoffContext(repo, {
      sessionId: 's-alpha',
      query: 'ゼロ除算の方針',
      excludeMessageIds: ['m3', 'm4'],
      coordinatorMode: true,
    });
    expect(handoff.rollingSummaryMd).toContain('### User Goals & Requests');
    expect(handoff.rollingSummaryMd).toContain('### Key Decisions, Conclusions & Constraints');
    expect(handoff.rollingSummaryMd).toContain('### Open Questions & Pending Actions');
    expect(handoff.rollingSummaryMd).not.toContain('src/parser.ts');
    expect(handoff.hitCount).toBeGreaterThanOrEqual(1);
    expect(handoff.ragSectionMd).toContain('[Turn');

    // MCP coord_search_chat_history enforces trustedSessionId
    const mcpOk = handleMcpJsonRpcRequest(repo, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'coord_search_chat_history', arguments: { query: 'ゼロ除算', limit: 3 } },
    }, { sessionId: 's-alpha' });
    const parsedOk = JSON.parse((mcpOk!.result as { content: Array<{ text: string }> }).content[0]!.text) as { hits: Array<{ entryId: string; snippet: string }> };
    expect(parsedOk.hits.length).toBeGreaterThanOrEqual(1);
    expect(parsedOk.hits.every((h) => h.entryId.startsWith('s-alpha:'))).toBe(true);

    const mcpNoSession = handleMcpJsonRpcRequest(repo, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'coord_search_chat_history', arguments: { query: 'ゼロ除算' } },
    });
    const parsedEmpty = JSON.parse((mcpNoSession!.result as { content: Array<{ text: string }> }).content[0]!.text) as { sessionId: string | null; hits: unknown[] };
    expect(parsedEmpty.sessionId).toBeNull();
    expect(parsedEmpty.hits).toHaveLength(0);

    // Durable across rebuildStateDb
    const backupFile = path.join(os.tmpdir(), `crucible-mem-backup-${Date.now()}.jsonl`);
    fs.writeFileSync(backupFile, '', 'utf8');
    try {
      rebuildStateDb(repo, { usageJsonlPath: backupFile, includeStatusJson: false });
      const afterRebuild = withStateDb(repo, (db) => ({
        entries: db.listChatMemoryEntries('s-alpha').length,
        summary: db.getChatSessionSummary('s-alpha')?.summaryMd ?? '',
      }), { readonly: true });
      expect(afterRebuild.entries).toBe(4);
      expect(afterRebuild.summary).toContain('Shunting-Yard');
    } finally {
      fs.rmSync(backupFile, { force: true });
    }

    // Delete removes only target session
    deleteChatSessionMemory(repo, 's-alpha');
    expect(withStateDb(repo, (db) => db.listChatMemoryEntries('s-alpha').length, { readonly: true })).toBe(0);
    expect(withStateDb(repo, (db) => db.getChatSessionSummary('s-alpha'), { readonly: true })).toBeNull();
    expect(withStateDb(repo, (db) => db.listChatMemoryEntries('s-beta').length, { readonly: true })).toBe(1);
  });
});

describe('chat UI polish regressions', () => {
  it('ignores parroted title placeholder and falls back to response heading', () => {
    expect(deriveSessionTitle('### 応答（E2E スタブ）\n本文', '10〜20文字程度の要約タイトル')).toBe('応答（E2E スタブ）');
  });

  it('ships updated slash copy, placeholder, table overflow shell, and quote preview helper', () => {
    const html = buildChatWebviewHtml('nonce-ui');
    expect(html).not.toContain('forge / blind');
    expect(html).not.toContain('/codex');
    const flowHtml = buildExecutionFlowHtml('nonce-ui');
    expect(flowHtml).toContain('id="swarmTableShell"');
    expect(flowHtml).toContain('id="swarmTableScrollHint"');
    expect(html).toContain('function formatCommentQuotePreview(');
    expect(flowHtml).toContain('swarmLogExpanded = false');
    expect(html).toContain('function renderUserCommentRefsHtml(');
    expect(html).toContain('cmt-task-pill');
  });

  it('persists normalized commentAnchors on sent user messages and exposes them in state', async () => {
    const repo = makeTempDir();
    const h = createHarness(repo);
    await h.provider.handleMessage({
      type: 'send',
      text: '> [task-swarm-demo · 完了報告] timeout\n\n原因を教えて',
      commentAnchors: [
        {
          id: 'cmt-1',
          msgId: 'm-target',
          targetKind: 'report',
          taskSlug: 'task-swarm-demo',
          label: '完了報告 · task-swarm-demo',
          quote: 'unit test timeout',
          comment: '原因を教えて',
        },
        {
          id: '',
          targetKind: 'invalid',
          label: 'bad',
          comment: '',
        },
      ],
    });
    const sid = loadSessionIndex(repo).activeSessionId!;
    const saved = getSession(repo, sid)!;
    const userMsg = saved.messages.find((m) => m.role === 'user')!;
    expect(userMsg.commentAnchors).toEqual([
      {
        id: 'cmt-1',
        msgId: 'm-target',
        targetKind: 'report',
        taskSlug: 'task-swarm-demo',
        label: '完了報告 · task-swarm-demo',
        quote: 'unit test timeout',
        comment: '原因を教えて',
      },
    ]);
    const latestState = [...h.posted].reverse().find((m) => m['type'] === 'state') as { messages: Array<{ role: string; commentAnchors?: unknown[] }> };
    const stateUser = latestState.messages.find((m) => m.role === 'user');
    expect(stateUser?.commentAnchors).toHaveLength(1);
  });
});
