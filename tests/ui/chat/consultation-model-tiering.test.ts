import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSession, getSession, setSessionModel } from '../../../vscode-extension/src/chat/chat-store.js';
import { ChatViewProvider } from '../../../vscode-extension/src/chat/chat-view.js';
import { effortChoices, startDynamicTurn } from '../../../vscode-extension/src/chat/dynamic-effort.js';
import type { StartAgyTurnParams } from '../../../vscode-extension/src/chat/chat-runner.js';
import {
  classifyConsultationTurnComplexity,
  DEFAULT_CONSULTATION_COMPLEX_MODEL,
  DEFAULT_CONSULTATION_MODEL,
  resolveConsultationTurnModel,
  resolveEscalatedConsultationModel,
  type ConsultationTurnClassificationInput,
} from '../../../vscode-extension/src/chat/model-routing.js';
import type { VscodeApi, WebviewView } from '../../../vscode-extension/src/shared/vscode-api.js';

const tempDirs: string[] = [];
const providers: ChatViewProvider[] = [];

function makeTempRepo(consultationModel?: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-tiering-'));
  tempDirs.push(dir);
  if (consultationModel) {
    fs.writeFileSync(
      path.join(dir, 'crucible.config.json'),
      JSON.stringify({
        models: { chat: { provider: 'agy', model: consultationModel, effort: 'medium' } },
      }),
      'utf8',
    );
  }
  return dir;
}

function createProviderHarness(
  repoRoot: string,
  options: { trusted?: boolean; chatModel?: string; chatAutoEscalate?: boolean; preflightSection?: string; dynamic?: string } = {},
) {
  let chatModel = options.chatModel ?? 'auto';
  let chatAutoEscalate = options.chatAutoEscalate ?? true;
  const posted: Array<Record<string, unknown>> = [];
  const calls: Array<{ model: string; conversationId?: string | undefined; prompt: string }> = [];
  const pendingDone: Array<(convId?: string, response?: string) => void> = [];

  const vscode: VscodeApi = {
    StatusBarAlignment: { Left: 1, Right: 2 },
    Uri: { file: (fsPath) => ({ fsPath }) },
    window: {
      terminals: [],
      createStatusBarItem: () => ({ text: '', show() {}, dispose() {} }),
      createTerminal: (opts) => ({ name: opts.name, show() {}, sendText() {} }),
      showQuickPick: async () => undefined,
      showInputBox: async () => undefined,
      showInformationMessage: async () => undefined,
      showWarningMessage: async () => undefined,
      showErrorMessage: async () => undefined,
      showTextDocument: async () => undefined,
    },
    workspace: {
      ...(options.trusted ? { isTrusted: true } : {}),
      workspaceFolders: [{ uri: { fsPath: repoRoot }, name: 'repo' }],
      getConfiguration: () => ({
        get: <T>(key: string, defaultValue?: T): T | undefined => {
          if (key === 'chatModel') return chatModel as T;
          if (key === 'chatAutoEscalate') return chatAutoEscalate as T;
          if (key === 'chatDynamicEffort') return (options.dynamic ?? 'off') as T;
          return defaultValue;
        },
      }),
      createFileSystemWatcher: () => ({
        onDidCreate: () => ({ dispose() {} }),
        onDidChange: () => ({ dispose() {} }),
        onDidDelete: () => ({ dispose() {} }),
        dispose() {},
      }),
    },
    commands: {
      registerCommand: () => ({ dispose() {} }),
      executeCommand: async <T>() => undefined as T,
    },
  };

  const provider = new ChatViewProvider(vscode, {
    ...(options.dynamic ? { initOrchestratorIsolationFn: () => repoRoot } : {}),
    notifyFn: () => {},
    importCostFn: () => {},
    runPreflight: () => ({ section: options.preflightSection ?? '' }),
    startAgyTurnFn: (p) => {
      calls.push({ model: p.model, conversationId: p.conversationId, prompt: p.prompt });
      pendingDone.push((convId = `conv-${calls.length}`, response = 'done') =>
        p.onDone?.({ kind: 'result', conversationId: convId, response, isError: false }),
      );
      return { cancel() {} };
    },
  });
  providers.push(provider);

  const view: WebviewView = {
    webview: {
      options: {},
      html: '',
      postMessage: async (m) => {
        posted.push(m as Record<string, unknown>);
        return true;
      },
      onDidReceiveMessage: () => ({ dispose() {} }),
    },
    visible: true,
    onDidDispose: () => ({ dispose() {} }),
  };
  provider.resolveWebviewView(view, {}, { isCancellationRequested: false });

  return {
    provider,
    posted,
    calls,
    finishTurn: (convId?: string, response?: string) => pendingDone.shift()?.(convId, response),
    setConfig: (next: { chatModel?: string; chatAutoEscalate?: boolean }) => {
      if (next.chatModel !== undefined) chatModel = next.chatModel;
      if (next.chatAutoEscalate !== undefined) chatAutoEscalate = next.chatAutoEscalate;
    },
  };
}

afterEach(() => {
  while (providers.length > 0) providers.pop()!.dispose();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('consultation-model-tiering', () => {
  it('attaches public evidence to the PdM turn without sending the second line to search', async () => {
    const repo = makeTempRepo();
    const session = createSession(repo, 'research');
    const h = createProviderHarness(repo, { trusted: true });
    const fetcher = vi.fn(async () => Response.json({ items: [{ html_url: 'https://github.com/example/material', description: 'PBR example' }] }));
    vi.stubGlobal('fetch', fetcher);
    try {
      await h.provider.handleMessage({ type: 'send', sessionId: session.id, text: '/github PBR\nCompare private-plan' });
      await vi.waitFor(() => expect(h.calls[0]?.prompt).toContain('PBR example'));
      expect(h.calls[0]?.prompt).toContain('private-plan');
      expect(JSON.stringify(fetcher.mock.calls)).not.toContain('private-plan');
      h.finishTurn();
    } finally { vi.unstubAllGlobals(); }
  });
  it.each(['over-cap', 'missing-id', 'changed-id', 'write', 'cancel', 'second-request'])(
    'bounds dynamic continuations: %s', scenario => {
      const model = 'gemini-4-neon-low';
      const calls: StartAgyTurnParams[] = [];
      let errors = 0;
      const handle = startDynamicTurn(p => {
        calls.push(p);
        return { cancel() {} };
      }, { model, repoRoot: '.', prompt: 'task', conversationId: 'current', onError: () => { errors++; } },
      effortChoices(model, 'medium'), () => true);
      const first = calls[0]!;
      const response = first.resumeRequestPrefix + (scenario === 'over-cap' ? ' xhigh' : ' medium') + ' dependencies';
      if (scenario === 'write') first.onActivity?.({ kind: 'tool', toolName: 'coord_issue_task',
        state: 'done', stepIndex: 1, detail: '', output: '' });
      if (scenario === 'cancel') handle.cancel();
      const result = { kind: 'result' as const, response, isError: false,
        conversationId: scenario === 'missing-id' ? null : scenario === 'changed-id' ? 'other' : 'current' };
      first.onDone?.(result);
      if (scenario === 'second-request') calls[1]!.onDone?.(result);
      expect(calls).toHaveLength(scenario === 'second-request' ? 2 : 1);
      expect(errors).toBe(scenario === 'cancel' ? 0 : 1);
    });
  it('uses one capped same-conversation continuation and resets effort for the next user turn', async () => {
    const repo = makeTempRepo('gemini-4-neon-low');
    const session = createSession(repo, 'dynamic');
    const h = createProviderHarness(repo, { dynamic: 'high' });
    const send = (text: string) => h.provider.handleMessage({ type: 'send', sessionId: session.id, text });
    await send('アーキテクチャ設計を検討');
    const token = h.calls[0]!.prompt.match(/EFFORT-[a-f0-9-]+/)?.[0];
    expect(token).toBeTruthy();
    expect(h.calls[0]!.model).toBe('gemini-4-neon-low');
    h.finishTurn('conv-dynamic', `${token} high 複数領域に依存`);
    expect(h.calls[1]).toMatchObject({ model: 'gemini-4-neon-high', conversationId: 'conv-dynamic' });
    h.finishTurn('conv-dynamic');
    await send('状況は？');
    expect(h.calls[2]).toMatchObject({ model: 'gemini-4-neon-low', conversationId: 'conv-dynamic' });
    h.finishTurn('conv-dynamic', `${token} high stale request`);
    expect(h.calls).toHaveLength(3);
  });

  it.each([
    { dynamic: 'medium', chatModel: 'gemini-4-neon-low' },
    { dynamic: 'medium', chatAutoEscalate: false },
    { dynamic: 'medium' },
  ])('never overrides manual selection, disabled routing or a ceiling at base effort: %j', async options => {
    const repo = makeTempRepo('gemini-4-neon-medium');
    const session = createSession(repo, 'fixed');
    const h = createProviderHarness(repo, options);
    await h.provider.handleMessage({ type: 'send', sessionId: session.id, text: 'アーキテクチャ設計を検討' });
    expect(h.calls[0]!.model).toBe(options.chatModel ?? 'gemini-4-neon-medium');
    expect(h.calls[0]!.prompt).not.toContain('EFFORT-');
    h.finishTurn();
  });
  it('classifies routine vs complex turns deterministically with zero-LLM scoring', () => {
    const standardCases: Array<[string, ConsultationTurnClassificationInput]> = [
      ['routine JP next step', { userText: '次に進む' }],
      ['long prompt alone', { userText: 'a'.repeat(400) }],
      ['long checklist', { userText: 'a'.repeat(800) + '\n- first\n- second\n- third' }],
      ['medium checklist', { userText: 'a'.repeat(180) + '\n- first\n- second\n- third' }],
      ['excluded refactor', { userText: '無関係なリファクタリングを行わない。' }],
      ['excluded design', { userText: 'Do not draft a spec. Avoid unrelated refactoring plans.' }],
      ['excluded files', { userText: 'src/a.ts と src/b.ts と src/c.ts は変更しない。' }],
      ['routine JP status check', { userText: '進捗教えて' }],
      ['routine JP ack', { userText: '了解' }],
      ['routine JP queue enqueue', { userText: '案 1 でキューに投入して' }],
      ['single-file question', { userText: 'src/run.ts の runForgeTask を説明して' }],
      ['single attachment alone', { userText: 'この画像を見て', attachments: [{ path: 'shot.png', isImage: true }] }],
      [
        'ambient slow-verify preflight alone',
        { userText: 'ok', preflightSection: '[slow-verify] tests took 20s\n[dirty-workspace] 1 file' },
      ],
    ];
    for (const [label, input] of standardCases) {
      const res = classifyConsultationTurnComplexity(input);
      expect(res.tier, label).toBe('standard');
      expect(res.score, label).toBeLessThan(2);
    }

    const complexCases: Array<[string, ConsultationTurnClassificationInput, string[]]> = [
      [
        'architecture-design JP',
        { userText: 'このモジュールの設計方針とトレードオフを整理したい' },
        ['architecture-design'],
      ],
      [
        'spec authoring EN',
        { userText: 'Please draft a spec for the new retry queue' },
        ['architecture-design'],
      ],
      [
        'root-cause-debug JP',
        { userText: 'このテストがなぜ落ちるか根本原因を調査して' },
        ['root-cause-debug'],
      ],
      [
        'problem-solving essential JP',
        { userText: '本質的な対策を考えたい' },
        ['problem-solving-improvement'],
      ],
      [
        'problem-solving recurrence JP',
        { userText: '同じ不具合の再発防止策を検討して' },
        ['problem-solving-improvement'],
      ],
      [
        'problem-solving malfunction JP',
        { userText: '自動昇格がうまく動かない' },
        ['problem-solving-improvement'],
      ],
      [
        'problem-solving mechanism JP',
        { userText: 'プロンプトの仕組みを見直したい' },
        ['problem-solving-improvement'],
      ],
      [
        'problem-solving repeated symptom JP',
        { userText: 'なぜ毎回ここでズレる？' },
        ['problem-solving-improvement'],
      ],
      [
        'problem-solving structural fix EN',
        { userText: 'We need a structural fix to prevent recurrence' },
        ['problem-solving-improvement'],
      ],
      [
        'problem-solving rethink EN',
        { userText: 'How should we rethink the mechanism when it does not work properly?' },
        ['problem-solving-improvement'],
      ],
      ['explicit design with prohibition', { userText: '設計方針を検討し、リファクタリングは禁止。' }, ['architecture-design']],
      ['debugging with prohibition', { userText: 'リファクタリングは不要。根本原因を調査して。' }, ['root-cause-debug']],
      [
        'multi-file-scope >= 3 paths',
        { userText: 'src/a.ts と vscode-extension/src/b.ts と tests/c.test.ts を確認して' },
        ['multi-file-scope'],
      ],
      [
        'multi-attachments >= 2',
        {
          userText: '確認して',
          attachments: [
            { path: 'a.png', isImage: true },
            { path: 'b.png', isImage: true },
          ],
        },
        ['multi-attachments'],
      ],
      [
        'video attachment',
        { userText: '確認して', attachments: [{ path: 'rec.mp4', isImage: false, isVideo: true }] },
        ['multi-attachments'],
      ],
      [
        'medium-prompt + code-or-log-block',
        { userText: `${'x'.repeat(180)}\n\`\`\`ts\nconst x = 1;\n\`\`\`` },
        ['medium-prompt', 'code-or-log-block'],
      ],
      [
        'code-or-log-block + preflight-failing-trial',
        { userText: 'TypeError: boom', preflightSection: '[failing-trial] spec-a failed' },
        ['code-or-log-block', 'preflight-failing-trial'],
      ],
      [
        'single-attachment + code-or-log-block',
        { userText: 'FAIL tests/foo.test.ts', attachments: [{ path: 'err.png', isImage: true }] },
        ['code-or-log-block', 'single-attachment'],
      ],
    ];
    for (const [label, input, expectedReasons] of complexCases) {
      const res = classifyConsultationTurnComplexity(input);
      expect(res.tier, label).toBe('complex');
      expect(res.score, label).toBeGreaterThanOrEqual(2);
      for (const r of expectedReasons) expect(res.reasons, label).toContain(r);
    }
  });

  it('promotes low/medium family variants and leaves top-tier or unknown IDs unchanged', () => {
    expect(DEFAULT_CONSULTATION_MODEL).toBe('gemini-4-neon-low');
    expect(DEFAULT_CONSULTATION_COMPLEX_MODEL).toBe('gemini-4-neon-xhigh');

    const promoted: Array<[string, string]> = [
      ['gemini-pro-orchestrator-neon-low', 'gemini-pro-orchestrator-neon-xhigh'],
      ['gemini-pro-orchestrator-neon-medium', 'gemini-pro-orchestrator-neon-xhigh'],
      ['gemini-pro-orchestrator-carbon-medium', 'gemini-pro-orchestrator-carbon-high'],
      ['gemini-4-carbon-medium', 'gemini-4-carbon-high'],
      ['claude-sonnet-5-5-medium', 'claude-sonnet-5-5-high'],
    ];
    for (const [base, expected] of promoted) {
      expect(resolveEscalatedConsultationModel(base)).toBe(expected);
    }

    for (const unchanged of [
      'gemini-pro-orchestrator-neon-high',
      'gemini-pro-orchestrator-neon-xhigh',
      'gemini-pro-orchestrator-carbon-high',
      'gemini-pro-orchestrator-neon',
      'custom-corp-model',
    ]) {
      expect(resolveEscalatedConsultationModel(unchanged)).toBeNull();
    }
  });

  it('keeps a detailed local WAV validation task on the configured low model', () => {
    const model = 'gemini-4-neon-low';
    const userText = [
      'Harden Catalog WAV Conditioning Parameter Validation',
      'ループ有効時のクロスフェード秒数の入力検証を強化してください。',
      ...['負数', 'NaN', 'Infinity', '-Infinity'].map(value =>
        '・' + value + 'を明示的に拒否する。音声加工前にエラーを返し、パラメータ名が特定できることを回帰テストで確認する。'),
      '【制約】', '・既存の公開APIを維持する。', '・無関係なリファクタリングを行わない。',
      '・外部依存を追加しない。', '・既存テストの削除、スキップ、検証条件の緩和は禁止。',
      '【完了条件】', '・正常な入力の既存動作を維持し、追加した回帰テストと既存テストがすべて成功すること。',
      '調査、計画、WorkOrder作成、実装、検証、独立レビューまで通常のワークフローで進めてください。',
    ].join('\n');
    expect(userText.length).toBeGreaterThanOrEqual(400);
    const result = resolveConsultationTurnModel({ repoRoot: makeTempRepo(model), userText });
    expect(result).toMatchObject({ model, escalated: false, tier: 'standard' });
    expect(result.reasons).not.toContain('architecture-design');
  });

  it('resolves per-turn escalation only for auto config/default turns when enabled', () => {
    const emptyRepo = makeTempRepo();
    const cfgRepo = makeTempRepo('gemini-4-carbon-medium');

    const defComplex = resolveConsultationTurnModel({
      autoEscalate: true,
      repoRoot: emptyRepo,
      userText: 'システム全体のアーキテクチャ設計方針を検討したい',
    });
    expect(defComplex).toMatchObject({
      model: 'gemini-4-neon-xhigh',
      baseModel: 'gemini-4-neon-low',
      source: 'default',
      tier: 'complex',
      escalated: true,
    });

    const problemSolvingComplex = resolveConsultationTurnModel({
      repoRoot: emptyRepo,
      userText: '本質的な対策を考えたい',
    });
    expect(problemSolvingComplex).toMatchObject({
      model: 'gemini-4-neon-low',
      baseModel: 'gemini-4-neon-low',
      source: 'default',
      tier: 'complex',
      escalated: false,
    });
    expect(problemSolvingComplex.reasons).toContain('problem-solving-improvement');

    const cfgComplex = resolveConsultationTurnModel({
      autoEscalate: true,
      repoRoot: cfgRepo,
      userText: 'Please review the design trade-offs',
    });
    expect(cfgComplex).toMatchObject({
      model: 'gemini-4-carbon-high',
      baseModel: 'gemini-4-carbon-medium',
      source: 'config',
      tier: 'complex',
      escalated: true,
    });

    expect(
      resolveConsultationTurnModel({
        repoRoot: emptyRepo,
        autoEscalate: false,
        userText: '設計方針を検討したい',
      }),
    ).toMatchObject({ model: 'gemini-4-neon-low', escalated: false, tier: 'complex' });

    expect(
      resolveConsultationTurnModel({
        repoRoot: emptyRepo,
        settingModel: 'gemini-helium-high',
        userText: '設計方針を検討したい',
      }),
    ).toMatchObject({ model: 'gemini-helium-high', source: 'setting', escalated: false });

    expect(
      resolveConsultationTurnModel({
        repoRoot: emptyRepo,
        sessionModel: 'claude-sonnet-5-5-medium',
        userText: '設計方針を検討したい',
      }),
    ).toMatchObject({ model: 'claude-sonnet-5-5-medium', source: 'session', escalated: false });
  });

  it('routes routine vs complex turns end-to-end in ChatViewProvider and reports /model escalation state', async () => {
    const repo = makeTempRepo();
    const session = createSession(repo, 'tier-e2e');
    const h = createProviderHarness(repo);

    // 1. Routine turn -> stays on neon-low, no model-tier activity
    await h.provider.handleMessage({ type: 'send', sessionId: session.id, text: '次に進む' });
    expect(h.calls[0]?.model).toBe('gemini-4-neon-low');
    expect(h.posted.at(-1)?.['resolvedModel']).toBe('gemini-4-neon-low');
    expect((h.posted.at(-1)?.['activities'] as Array<{ id: string }>) ?? []).toEqual([]);
    h.finishTurn('conv-shared');
    expect(getSession(repo, session.id)?.agyConversationId).toBe('conv-shared');

    // 2. Complex turn -> escalates to neon-xhigh, emits model-tier activity, keeps session.model unset & preserves convId
    await h.provider.handleMessage({
      type: 'send',
      sessionId: session.id,
      text: 'src/a.ts と vscode-extension/src/b.ts と tests/c.test.ts の設計方針を相談したい',
    });
    expect(h.calls[1]).toMatchObject({
      model: 'gemini-4-neon-xhigh',
      conversationId: 'conv-shared',
    });
    const runningState = h.posted.at(-1)!;
    expect(runningState['resolvedModel']).toBe('gemini-4-neon-xhigh');
    expect(runningState['resolvedModelLabel']).toBe('Gemini 4 Neon (XHigh)');
    expect(runningState['sessionModel']).toBe('auto');
    expect(runningState['activities']).toEqual([
      expect.objectContaining({ id: 'model-tier', kind: 'status', label: 'Automatic model escalation', state: 'done' }),
    ]);
    h.finishTurn('conv-shared');
    expect(getSession(repo, session.id)?.model).toBeUndefined();
    expect(getSession(repo, session.id)?.messages.at(-1)?.activities?.[0]?.id).toBe('model-tier');

    // 3. Subsequent routine turn drops back to neon-low with same agyConversationId
    await h.provider.handleMessage({ type: 'send', sessionId: session.id, text: '了解' });
    expect(h.calls[2]).toMatchObject({
      model: 'gemini-4-neon-low',
      conversationId: 'conv-shared',
    });
    h.finishTurn('conv-shared');

    // 4. chatAutoEscalate = false blocks escalation + /model reports OFF
    h.setConfig({ chatAutoEscalate: false });
    await h.provider.handleMessage({
      type: 'send',
      sessionId: session.id,
      text: 'アーキテクチャ設計をレビューして',
    });
    expect(h.calls[3]?.model).toBe('gemini-4-neon-low');
    h.finishTurn('conv-shared');

    await h.provider.handleMessage({ type: 'send', sessionId: session.id, text: '/model' });
    expect(getSession(repo, session.id)?.messages.at(-1)?.markdown).toContain('Auto-escalation off');

    // 5. chatAutoEscalate = true reports ON
    h.setConfig({ chatAutoEscalate: true });
    await h.provider.handleMessage({ type: 'send', sessionId: session.id, text: '/model' });
    expect(getSession(repo, session.id)?.messages.at(-1)?.markdown).toContain('Auto-escalation on');

    // 6. Explicit session pin via /model blocks escalation and reports 無効
    await h.provider.handleMessage({ type: 'send', sessionId: session.id, text: '/model gemini-helium-high' });
    await h.provider.handleMessage({
      type: 'send',
      sessionId: session.id,
      text: 'アーキテクチャ設計とトレードオフを分析して',
    });
    expect(h.calls[4]?.model).toBe('gemini-helium-high');
    h.finishTurn('conv-shared');
    await h.provider.handleMessage({ type: 'send', sessionId: session.id, text: '/model' });
    expect(getSession(repo, session.id)?.messages.at(-1)?.markdown).toContain('Auto-escalation disabled');

    // 7. Explicit setting pin blocks escalation
    setSessionModel(repo, session.id, 'auto');
    h.setConfig({ chatModel: 'claude-sonnet-5-5-medium' });
    await h.provider.handleMessage({
      type: 'send',
      sessionId: session.id,
      text: 'アーキテクチャ設計とトレードオフを分析して',
    });
    expect(h.calls[5]?.model).toBe('claude-sonnet-5-5-medium');
    h.finishTurn('conv-shared');
  });
});
