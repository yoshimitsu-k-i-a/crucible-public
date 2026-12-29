import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  extractSuggestedSlashCommands,
  parseSlashCommand,
  validateSuggestedSlashCommand,
  type StartAgyTurnParams,
  type StartSlashCommandParams,
} from '../../../vscode-extension/src/chat/chat-runner.js';
import { appendMessage, createSession } from '../../../vscode-extension/src/chat/chat-store.js';
import { buildChatWebviewHtml, ChatViewProvider } from '../../../vscode-extension/src/chat/chat-view.js';
import type { Uri, VscodeApi, WebviewView } from '../../../vscode-extension/src/shared/vscode-api.js';

const tempDirs: string[] = [];
const providers: ChatViewProvider[] = [];

function makeTempDir(prefix = 'crucible-suggested-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createChatHarness(
  repoRoot: string,
  options: { warningReply?: string | undefined } = {},
) {
  const posted: Array<Record<string, unknown>> = [];
  const agyCalls: StartAgyTurnParams[] = [];
  const slashCalls: StartSlashCommandParams[] = [];
  const warningCalls: Array<{ message: string; args: unknown[] }> = [];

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
      showWarningMessage: async (message: string, ...args: string[]) => {
        warningCalls.push({ message, args });
        return options.warningReply;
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
    startAgyTurnFn: (params) => {
      agyCalls.push(params);
      return { cancel() {} };
    },
    startSlashCommandFn: (params) => {
      slashCalls.push(params);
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

  return { provider, posted, agyCalls, slashCalls, warningCalls };
}

afterEach(() => {
  while (providers.length > 0) {
    try { providers.pop()!.dispose(); } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('suggested slash action buttons', () => {
  it.each([
    {
      name: 'inline code commands across workflow actions',
      md: [
        '次の手順で進めてください: `/run my-slug` のあとに `/review my-slug --mode both` を実行。',
        '完了後は `/merge my-slug` または `/verify my-slug --tier fast` を確認してください。',
      ].join('\n'),
      expected: [
        { command: '/run my-slug', destructive: undefined },
        { command: '/review my-slug --mode both', destructive: undefined },
        { command: '/merge my-slug', destructive: undefined },
        { command: '/verify my-slug --tier fast', destructive: undefined },
      ],
    },
    {
      name: 'standalone list lines and allowed fenced blocks',
      md: [
        '- /plan feat-a',
        '1. /overview',
        '```bash',
        '/cost',
        '/diagnose',
        '```',
      ].join('\n'),
      expected: [
        { command: '/overview', destructive: undefined },
        { command: '/cost', destructive: undefined },
        { command: '/diagnose', destructive: undefined },
      ],
    },
    {
      name: 'compact command',
      md: '`/compact`',
      expected: [
        { command: '/compact', destructive: undefined },
      ],
    },
    {
      name: 'destructive discard command',
      md: [
        'やり直す場合は `/cancel my-slug --reason "reset  design"` を実行してください。',
      ].join('\n'),
      expected: [
        { command: '/cancel my-slug --reason "reset  design"', destructive: true },
      ],
    },
  ])('extracts $name', ({ md, expected }) => {
    const actual = extractSuggestedSlashCommands(md);
    expect(actual.map((x) => ({ command: x.command, destructive: x.destructive }))).toEqual(expected);
    for (const item of actual) {
      expect(item.label).toBe(`▶ ${item.command.replace(/\s+/g, ' ')}`);
    }
  });

  it('rejects placeholders, unsupported/invalid commands, disallowed fences, and caps deduplicated output at 4', () => {
    const md = [
      'Placeholder: `/run <slug>` `/merge [slug]` `/plan {slug}` `/verify my-slug ...` `/review my-slug…`',
      'Unsupported: `/goal run` `/schedule 5m` `/unknown` `/help` `/auto implement new feature` `/ask check`',
      'Invalid syntax: `/run` `/compact extra` `/overview extra prose`',
      '- /run slug — 説明つき',
      '```ts',
      '/run inside-ts-fence',
      '```',
      'Valid duplicates & cap: `/run alpha` `/FORGE   alpha` `/verify alpha` `/review alpha` `/merge alpha` `/plan alpha`',
    ].join('\n');

    const actual = extractSuggestedSlashCommands(md);
    expect(actual.map((x) => x.command)).toEqual([
      '/run alpha',
      '/verify alpha',
      '/review alpha',
      '/merge alpha',
    ]);
    expect(extractSuggestedSlashCommands(md, 2).map((x) => x.command)).toEqual([
      '/run alpha',
      '/verify alpha',
    ]);
    for (const retired of ['/auto approve --all', '/auto cancel --running', '/auto stop', '/vibe add x']) {
      expect(validateSuggestedSlashCommand(retired)).toBeNull();
      expect(extractSuggestedSlashCommands(`\`${retired}\``)).toEqual([]);
    }
  });

  it('postState attaches suggestedCommands only to non-cli assistant messages', async () => {
    const repo = makeTempDir();
    const { provider, posted } = createChatHarness(repo);
    const sess = createSession(repo, 'Suggested State');

    appendMessage(repo, sess.id, { role: 'user', markdown: '`/run should-not-attach`' });
    appendMessage(repo, sess.id, {
      role: 'assistant',
      markdown: '次は `/run my-task` を実行してください。\n<!-- crucible-title: 実装確認 -->',
      providerBadge: 'antigravity',
    });
    appendMessage(repo, sess.id, {
      role: 'assistant',
      markdown: 'CLI出力: `/merge my-task`',
      providerBadge: 'cli',
    });

    posted.length = 0;
    await provider.handleMessage({ type: 'switchSession', sessionId: sess.id });

    const stateMsg = posted.at(-1)!;
    const msgs = stateMsg['messages'] as Array<Record<string, unknown>>;
    expect(msgs).toHaveLength(3);
    expect(msgs[0]!['suggestedCommands']).toBeUndefined();
    expect(msgs[1]!['suggestedCommands']).toEqual([
      { command: '/run my-task', label: '▶ /run my-task' },
    ]);
    expect(msgs[2]!['suggestedCommands']).toBeUndefined();
  });

  it('executes safe runSuggestedCommand via native slash runner and rejects invalid or busy requests', async () => {
    const repo = makeTempDir();
    const { provider, agyCalls, slashCalls, warningCalls } = createChatHarness(repo);
    const sess = createSession(repo, 'Run Action');

    // Disallowed command is ignored safely without invoking slash or agy
    await provider.handleMessage({ type: 'runSuggestedCommand', command: '/goal something', sessionId: sess.id });
    expect(slashCalls).toHaveLength(0);
    expect(agyCalls).toHaveLength(0);

    // Valid command launches native slash runner
    await provider.handleMessage({ type: 'runSuggestedCommand', command: '/run my-task', sessionId: sess.id });
    expect(slashCalls).toHaveLength(1);
    expect(slashCalls[0]!.parsed).toEqual({
      kind: 'cli',
      command: 'run',
      cliArgs: ['run', 'my-task'],
      slug: 'my-task',
    });

    // While running, another suggested command warns and does not start
    await provider.handleMessage({ type: 'runSuggestedCommand', command: '/merge my-task', sessionId: sess.id });
    expect(slashCalls).toHaveLength(1);
    expect(warningCalls.at(-1)?.message).toBe('Wait for the current operation to finish.');
  });

  it('requires modal confirmation before running destructive suggested commands', async () => {
    const repoCancel = makeTempDir();
    const cancelled = createChatHarness(repoCancel, { warningReply: undefined });
    const sessCancel = createSession(repoCancel, 'Discard Cancel');

    await cancelled.provider.handleMessage({
      type: 'runSuggestedCommand',
      command: '/cancel my-task --reason "test"',
      sessionId: sessCancel.id,
    });
    expect(cancelled.warningCalls).toHaveLength(1);
    expect(cancelled.warningCalls[0]!.message).toBe('"/cancel my-task --reason "test"" — Run this command?');
    expect(cancelled.warningCalls[0]!.args).toEqual([{ modal: true }, 'Run']);
    expect(cancelled.slashCalls).toHaveLength(0);

    const repoConfirm = makeTempDir();
    const confirmed = createChatHarness(repoConfirm, { warningReply: 'Run' });
    const sessConfirm = createSession(repoConfirm, 'Discard Confirm');

    await confirmed.provider.handleMessage({
      type: 'runSuggestedCommand',
      command: '/cancel my-task --reason "test"',
      sessionId: sessConfirm.id,
    });
    expect(confirmed.warningCalls).toHaveLength(1);
    expect(confirmed.slashCalls).toHaveLength(1);
    expect(confirmed.slashCalls[0]!.parsed).toEqual({
      kind: 'cli',
      command: 'cancel',
      cliArgs: ['cancel', 'my-task', '--reason', 'test'],
      slug: 'my-task',
    });
  });

  it('emits suggested action bar CSS, renderer, and click wiring in webview HTML', () => {
    const html = buildChatWebviewHtml('nonce-suggested-1');
    const scriptMatch = /<script nonce="nonce-suggested-1">([\s\S]*?)<\/script>/.exec(html);
    expect(scriptMatch?.[1]).toBeTruthy();
    expect(() => new Function(scriptMatch![1]!)).not.toThrow();

    for (const token of [
      '.msg-suggested-actions',
      '.suggested-cmd-btn',
      '.suggested-cmd-btn.is-destructive',
      'renderSuggestedActionsHtml',
      'syncSuggestedActionButtonsDisabled',
      "type: 'runSuggestedCommand'",
      '/abort',
    ]) {
      expect(html).toContain(token);
    }
  });

  it('parses and validates /abort <slug> [reason] as non-destructive suggested slash command', () => {
    expect(parseSlashCommand('/abort my-task')).toEqual({
      kind: 'cli',
      command: 'abort',
      cliArgs: ['abort', 'my-task'],
      slug: 'my-task',
    });
    expect(parseSlashCommand('/abort my-task pause for review')).toEqual({
      kind: 'cli',
      command: 'abort',
      cliArgs: ['abort', 'my-task', '--reason', 'pause for review'],
      slug: 'my-task',
    });
    const v1 = validateSuggestedSlashCommand('/abort my-task');
    expect(v1).toEqual({ command: '/abort my-task', label: '▶ /abort my-task' });
    expect(v1?.destructive).toBeUndefined();
    const v2 = validateSuggestedSlashCommand('/abort my-task stop now');
    expect(v2?.command).toBe('/abort my-task stop now');
    expect(v2?.destructive).toBeUndefined();
    expect(validateSuggestedSlashCommand('/abort ../escape')).toBeNull();
  });
});
