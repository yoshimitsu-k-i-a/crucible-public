import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  parseSlashCommand,
  SLASH_HELP_MARKDOWN,
  startSlashCommand,
  type StartAgyTurnParams,
} from '../../../vscode-extension/src/chat/chat-runner.js';
import {
  appendMessage,
  buildConsultationPrompt,
  createSession,
  deriveSessionListItem,
  getSession,
  loadSessionIndex,
  readSessionFileDetailed,
  renameSession,
  rotateSessionBackend,
  saveSession,
  upsertMessage,
} from '../../../vscode-extension/src/chat/chat-store.js';
import { DEFAULT_CHAT_AUTO_ROTATE_MAX_STEPS, DEFAULT_CHAT_AUTO_ROTATE_TOKENS } from '../../../vscode-extension/src/chat/chat-rotate-defaults.js';
import { buildChatWebviewHtml } from '../../../vscode-extension/src/chat/chat-view-html.js';
import { ChatViewProvider } from '../../../vscode-extension/src/chat/chat-view.js';
import type { Uri, VscodeApi, WebviewView } from '../../../vscode-extension/src/shared/vscode-api.js';

const tempDirs: string[] = [];
const providers: ChatViewProvider[] = [];

function makeTempDir(prefix = 'crucible-compact-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createChatHarness(
  repoRoot: string,
  configOverrides: Record<string, unknown> = {},
) {
  const posted: Array<Record<string, unknown>> = [];
  const agyCalls: StartAgyTurnParams[] = [];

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
          if (key in configOverrides) return configOverrides[key] as T;
          if (key === 'coordinatorIsolation' || key === 'singleCoordinatorChat') return false as T;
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

  return { provider, posted, agyCalls };
}

afterEach(() => {
  while (providers.length > 0) {
    try { providers.pop()!.dispose(); } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('chat auto-rotate steps, /compact, and spec granularity prompt', () => {
  it.each([
    { input: '/compact', expected: { kind: 'compact' } },
    { input: '  /COMPACT   ', expected: { kind: 'compact' } },
    { input: '/Compact\t ', expected: { kind: 'compact' } },
    { input: '/compact extra', expected: { kind: 'error', error: 'Usage: `/compact`' } },
  ])('parses slash command "$input"', ({ input, expected }) => {
    expect(parseSlashCommand(input)).toEqual(expected);
  });

  it('documents /compact in SLASH_HELP_MARKDOWN and handles fallback in startSlashCommand', () => {
    expect(SLASH_HELP_MARKDOWN).toContain('/compact');
    let result = '';
    startSlashCommand({
      repoRoot: process.cwd(),
      parsed: { kind: 'compact' },
      onDone: (md) => { result = md; },
    });
    expect(result).toContain('/compact');
  });

  it('persists backendStepCount compatibly, patches via append/upsert, and resets on rotateSessionBackend', () => {
    const repo = makeTempDir();
    const s = createSession(repo, 'Step Tracking');
    expect(s.backendStepCount).toBe(0);

    // Legacy persisted JSON without backendStepCount (and with legacy vibeTaskId) deserializes cleanly
    const sessionFile = path.join(repo, '.crucible-runtime', 'chat-sessions', `${s.id}.json`);
    const raw = JSON.parse(fs.readFileSync(sessionFile, 'utf8')) as Record<string, unknown>;
    delete raw['backendStepCount'];
    raw['vibeTaskId'] = 'vt-legacy';
    fs.writeFileSync(sessionFile, JSON.stringify(raw, null, 2), 'utf8');

    const indexFile = path.join(repo, '.crucible-runtime', 'chat-sessions', 'index.json');
    const rawIdx = JSON.parse(fs.readFileSync(indexFile, 'utf8')) as { activeSessionId: string | null; sessions: Array<Record<string, unknown>> };
    rawIdx.sessions[0]!['vibeTaskId'] = 'vt-legacy';
    fs.writeFileSync(indexFile, JSON.stringify(rawIdx, null, 2), 'utf8');

    const loaded = readSessionFileDetailed(repo, s.id);
    expect(loaded.status).toBe('ok');
    if (loaded.status === 'ok') {
      expect(loaded.session.backendStepCount).toBe(0);
      expect('vibeTaskId' in loaded.session).toBe(false);
    }
    expect('vibeTaskId' in (loadSessionIndex(repo).sessions.find((m) => m.id === s.id) ?? {})).toBe(false);

    const afterAppend = appendMessage(
      repo,
      s.id,
      { role: 'user', markdown: 'hi' },
      { metaPatch: { agyConversationId: 'conv-1', lastContextTokens: 1200, backendStepCount: 7 } },
    );
    expect(afterAppend.backendStepCount).toBe(7);

    const afterUpsert = upsertMessage(
      repo,
      s.id,
      { id: 'm-upd', role: 'assistant', markdown: 'ok' },
      { metaPatch: { backendStepCount: 12 } },
    );
    expect(afterUpsert?.backendStepCount).toBe(12);
    expect(loadSessionIndex(repo).sessions.find((m) => m.id === s.id)?.backendStepCount).toBe(12);
    expect(deriveSessionListItem(loadSessionIndex(repo).sessions.find((m) => m.id === s.id)!, afterUpsert).backendStepCount).toBe(12);

    const rotated = rotateSessionBackend(repo, s.id);
    expect(rotated.agyConversationId).toBeUndefined();
    expect(rotated.lastContextTokens).toBe(0);
    expect(rotated.backendStepCount).toBe(0);
    expect(loadSessionIndex(repo).sessions.find((m) => m.id === s.id)?.backendStepCount).toBe(0);
  });

  it('includes 3-5 file granularity and explicit target/test/symbol handoff guidance only on fresh backends', () => {
    const repo = makeTempDir();
    fs.writeFileSync(
      path.join(repo, 'crucible.config.json'),
      JSON.stringify({ paths: { specs: 'custom-specs' }, evaluators: [] }),
      'utf8',
    );
    const sess = renameSession(repo, createSession(repo, 'Prompt Guidance').id, 'Locked');

    const freshPrompt = buildConsultationPrompt(repo, sess, 'Draft a spec', true);
    expect(freshPrompt).toContain('custom-specs/<slug>.md');
    expect(freshPrompt).toContain('3–5 core files');
    expect(freshPrompt).toContain('Target Scope');
    expect(freshPrompt).toContain('test files');
    expect(freshPrompt).toContain('symbols/types');
    for (const allowedCmd of ['/help', '/compact', '/model', '/overview', '/cost', '/knowledge', '/diagnose', '/stats', '/verify', '/run', '/review', '/merge', '/cancel']) {
      expect(freshPrompt).toContain(allowedCmd);
    }
    for (const removedCmd of ['/ask', '/debate', '/discuss', '/replan', '/plan', '/summary', '/health', '/hotspots', '/metrics', '/subsystems', '/view']) {
      expect(freshPrompt).not.toContain(`\`${removedCmd}\``);
    }
    expect(freshPrompt).not.toContain('/vibe');
    expect(freshPrompt).not.toContain('/auto');
    expect(freshPrompt).toContain('Do NOT recommend Antigravity-only built-in slash commands');
    for (const forbiddenCmd of ['/goal', '/schedule', '/browser', '/grill-me', '/teamwork', '/learn', '/boost']) {
      expect(freshPrompt).toContain(forbiddenCmd);
    }
    expect(freshPrompt).toContain('inline code');
    expect(freshPrompt).toContain('one-click execution button');

    expect(buildConsultationPrompt(repo, sess, 'Follow up', false)).toBe('Follow up');
  });

  it('tracks backendStepCount across onStepDone/onUsage/onDone and auto-rotates on step threshold', async () => {
    const repo = makeTempDir();
    const { provider, posted, agyCalls } = createChatHarness(repo, {
      chatAutoRotateTokens: 60_000,
      chatAutoRotateMaxSteps: 3,
    });

    await provider.handleMessage({ type: 'send', text: 'Turn 1' });
    const sid = loadSessionIndex(repo).activeSessionId!;
    const turn1 = agyCalls[0]!;
    expect(turn1.conversationId).toBeUndefined();

    // onStepDone before any text delta still persists backendStepCount
    turn1.onInit?.({ kind: 'init', conversationId: 'conv-step-1', model: 'gemini-pro-orchestrator-neon' });
    turn1.onStepDone?.();
    expect(getSession(repo, sid)?.backendStepCount).toBe(1);

    turn1.onUsage?.({ kind: 'usage', contextTokens: 15_000 });
    expect(getSession(repo, sid)?.backendStepCount).toBe(2);
    expect(posted.at(-1)).toMatchObject({ type: 'context', contextTokens: 15_000, autoRotateTokens: 60_000 });

    turn1.onStepDone?.();
    turn1.onDone?.({ kind: 'result', conversationId: 'conv-step-1', response: 'Done 1', isError: false });
    expect(getSession(repo, sid)?.backendStepCount).toBe(3);
    expect(getSession(repo, sid)?.lastContextTokens).toBe(15_000);

    // Turn 2: tokens (15k < 60k) are below token threshold, but steps (3 >= 3) triggers auto-rotation
    await provider.handleMessage({ type: 'send', text: 'Turn 2' });
    const turn2 = agyCalls[1]!;
    expect(turn2.conversationId).toBeUndefined();
    expect(turn2.prompt).toContain('Crucible planning chat');
    const afterRotate = getSession(repo, sid)!;
    expect(afterRotate.agyConversationId).toBeUndefined();
    expect(afterRotate.messages.some((m) => m.role === 'system')).toBe(false);
    expect(afterRotate.backendStepCount).toBe(0);
    expect(afterRotate.lastContextTokens).toBe(0);
  });

  it.each([
    {
      name: 'does not rotate at 100k tokens or 999 steps under default config',
      config: {},
      lastContextTokens: 100_000,
      backendStepCount: 999,
      expectRotated: false,
    },
    {
      name: 'rotates at 150k default token threshold',
      config: {},
      lastContextTokens: DEFAULT_CHAT_AUTO_ROTATE_TOKENS,
      backendStepCount: 1,
      expectRotated: true,
    },
    {
      name: 'disables token rotation when chatAutoRotateTokens is 0',
      config: { chatAutoRotateTokens: 0 },
      lastContextTokens: 900_000,
      backendStepCount: 1,
      expectRotated: false,
    },
  ])('auto-rotation config policy: $name', async ({ config, lastContextTokens, backendStepCount, expectRotated }) => {
    const repo = makeTempDir();
    const sess = createSession(repo, 'Policy');
    sess.agyConversationId = 'conv-existing';
    sess.lastContextTokens = lastContextTokens;
    sess.backendStepCount = backendStepCount;
    saveSession(repo, sess, false);

    const { provider, posted, agyCalls } = createChatHarness(repo, config);
    expect(posted.at(-1)?.['autoRotateTokens']).toBe((config['chatAutoRotateTokens'] as number | undefined) ?? DEFAULT_CHAT_AUTO_ROTATE_TOKENS);

    await provider.handleMessage({ type: 'send', text: 'Next turn', sessionId: sess.id });
    const call = agyCalls[0]!;
    const updated = getSession(repo, sess.id)!;
    if (expectRotated) {
      expect(call.conversationId).toBeUndefined();
      expect(call.prompt).toContain('Crucible planning chat');
      expect(updated.agyConversationId).toBeUndefined();
      expect(updated.backendStepCount).toBe(0);
      expect(updated.lastContextTokens).toBe(0);
      expect(updated.messages.some((m) => m.role === 'system')).toBe(false);
    } else {
      expect(call.conversationId).toBe('conv-existing');
      expect(updated.messages.some((m) => m.role === 'system')).toBe(false);
    }
  });

  it('/compact rotates active agy session and handles fresh session gracefully', async () => {
    const repo = makeTempDir();
    const { provider, posted, agyCalls } = createChatHarness(repo);

    // Fresh session (no agyConversationId)
    await provider.handleMessage({ type: 'send', text: '/compact' });
    const sid = loadSessionIndex(repo).activeSessionId!;
    expect(agyCalls).toHaveLength(0);
    expect(getSession(repo, sid)?.messages.at(-1)).toMatchObject({
      role: 'system',
      markdown: '— The backend session is already fresh —',
    });

    // Active session with conversationId, tokens, and steps
    const cur = getSession(repo, sid)!;
    cur.agyConversationId = 'conv-active';
    cur.lastContextTokens = 42_000;
    cur.backendStepCount = 25;
    saveSession(repo, cur, false);

    posted.length = 0;
    await provider.handleMessage({ type: 'send', text: '  /COMPACT  ' });
    const after = getSession(repo, sid)!;
    expect(after.agyConversationId).toBeUndefined();
    expect(after.lastContextTokens).toBe(0);
    expect(after.backendStepCount).toBe(0);
    expect(after.messages.at(-1)).toMatchObject({
      role: 'system',
      markdown: '— Compacted context and switched backend sessions —',
    });
    expect(posted.at(-1)?.['type']).toBe('state');
    expect(agyCalls).toHaveLength(0);
  });

  it('declares chatAutoRotateTokens default 150000 and chatAutoRotateMaxSteps default 0 in vscode-extension/package.json and webview html', () => {
    const pkgPath = path.resolve(process.cwd(), 'vscode-extension', 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
      contributes?: { configuration?: { properties?: Record<string, Record<string, unknown>> } };
    };
    const props = pkg.contributes?.configuration?.properties ?? {};
    expect(props['crucible.chatAutoRotateTokens']?.['default']).toBe(DEFAULT_CHAT_AUTO_ROTATE_TOKENS);
    expect(props['crucible.chatAutoRotateMaxSteps']).toEqual({
      type: 'integer',
      default: DEFAULT_CHAT_AUTO_ROTATE_MAX_STEPS,
      minimum: 0,
      description: 'Backend step threshold to automatically compress and rotate the underlying agy session (0 disables).',
    });
    const html = buildChatWebviewHtml('nonce-test');
    expect(html).toContain(`autoRotateTokens: ${DEFAULT_CHAT_AUTO_ROTATE_TOKENS}`);
    expect(html).not.toContain('autoRotateTokens: 80000');
  });
});
