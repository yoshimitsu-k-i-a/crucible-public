import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildOrchestratorCliArgs,
  executeOrchestratorSlashCommand,
  formatOrchestratorActionMarkdown,
  formatOrchestratorStatusMarkdown,
  parseOrchestratorSlashCommand,
  runOrchestratorCliCommand,
  type OrchestratorExecRunner,
  type OrchestratorSnapshotView,
} from '../../../vscode-extension/src/orchestration/orchestrator-bridge.js';
import { buildConsultationPrompt, createSession } from '../../../vscode-extension/src/chat/chat-store.js';
import { buildChatWebviewHtml } from '../../../vscode-extension/src/chat/chat-view-html.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'crucible-orch-ui-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('VS Code Orchestrator Bridge (orchestrator-bridge.ts)', () => {
  it('parses /queue and /queue commands, flags, and returns Japanese usage errors on invalid syntax', () => {
    expect(parseOrchestratorSlashCommand('/help')).toBeNull();
    expect(parseOrchestratorSlashCommand('/auto status')).toBeNull();
    expect(parseOrchestratorSlashCommand('/vibe add hello')).toBeNull();
    expect(parseOrchestratorSlashCommand('plain text')).toBeNull();

    expect(parseOrchestratorSlashCommand('/queue')).toEqual({ kind: 'status', includeTerminal: false });
    expect(parseOrchestratorSlashCommand('/queue status --all')).toEqual({ kind: 'status', includeTerminal: true });

    expect(parseOrchestratorSlashCommand(
      '/queue submit auth-flow Add OAuth login --complexity complex --scope src/auth.ts,tests/auth.test.ts --depends-on core-db --design-gate manual --merge-gate auto',
    )).toEqual({
      kind: 'submit',
      slug: 'auth-flow',
      title: 'Add OAuth login',
      requestText: 'Add OAuth login',
      complexity: 'complex',
      scopeGlobs: ['src/auth.ts', 'tests/auth.test.ts'],
      dependsOn: ['core-db'],
      designGate: 'manual',
      mergeGate: 'auto',
    });

    expect(parseOrchestratorSlashCommand('/queue approve auth-flow')).toEqual({ kind: 'approve', target: 'auth-flow' });
    expect(parseOrchestratorSlashCommand('/queue retry auth-flow --stage merge')).toEqual({
      kind: 'retry',
      target: 'auth-flow',
      stage: 'merge',
    });
    expect(parseOrchestratorSlashCommand('/queue cancel auth-flow no longer needed')).toEqual({
      kind: 'cancel',
      target: 'auth-flow',
      reason: 'no longer needed',
    });
    expect(parseOrchestratorSlashCommand('/queue run --process-queue --no-merge')).toEqual({
      kind: 'run',
      mode: 'process-queue',
      skipMerge: true,
    });
    expect(parseOrchestratorSlashCommand('/queue reconcile --stale-ms 60000')).toEqual({
      kind: 'reconcile',
      staleAfterMs: 60000,
    });

    // Invalid syntax cases
    expect(parseOrchestratorSlashCommand('/queue unknown')).toMatchObject({ kind: 'error' });
    expect(parseOrchestratorSlashCommand('/queue submit Bad_Slug desc')).toMatchObject({ kind: 'error' });
    expect(parseOrchestratorSlashCommand('/queue submit valid-slug')).toMatchObject({ kind: 'error' });
    expect(parseOrchestratorSlashCommand('/queue run --once --process-queue')).toMatchObject({ kind: 'error' });
    expect(parseOrchestratorSlashCommand('/queue retry foo --stage invalid')).toMatchObject({ kind: 'error' });
    expect(parseOrchestratorSlashCommand('/queue reconcile --stale-ms -5')).toMatchObject({ kind: 'error' });
  });

  it('builds safe CLI argv including --chat-id and --json, parses JSON stdout, and handles errors', async () => {
    const submitCmd = parseOrchestratorSlashCommand('/queue submit my-task Build API --scope src/api.ts --complexity standard');
    expect(submitCmd?.kind).toBe('submit');
    if (!submitCmd || submitCmd.kind === 'error') throw new Error('unexpected');

    const argv = buildOrchestratorCliArgs(submitCmd, { chatId: 'chat-session-7' });
    expect(argv).toEqual([
      'queue', 'submit',
      '--slug', 'my-task',
      '--title', 'Build API',
      '--request', 'Build API',
      '--complexity', 'standard',
      '--scope', 'src/api.ts',
      '--chat-id', 'chat-session-7',
      '--json',
    ]);

    const capturedArgs: string[][] = [];
    const mockRunner: OrchestratorExecRunner = async (_cmd, args) => {
      capturedArgs.push([...args]);
      return {
        stdout: JSON.stringify({
          id: 'orch-99',
          slug: 'my-task',
          title: 'Build API',
          stage: 'DESIGN_QUEUED',
          complexity: 'standard',
          scopeGlobs: ['src/api.ts'],
          dependsOn: [],
          gatePolicy: { designApproval: 'manual', mergeApproval: 'manual' },
        }),
        stderr: '',
      };
    };

    const md = await executeOrchestratorSlashCommand({
      repoRoot: process.cwd(),
      command: submitCmd,
      chatId: 'chat-session-7',
      cliPath: '/fake/cli.js',
      execRunner: mockRunner,
    });
    expect(capturedArgs[0]).toContain('--chat-id');
    expect(capturedArgs[0]).toContain('chat-session-7');
    expect(capturedArgs[0]).toContain('--json');
    expect(md).toContain('my-task');
    expect(md).toContain('DESIGN_QUEUED');

    // Run command exiting with code 1 while returning valid JSON summary is parsed cleanly
    const partialFailRunner: OrchestratorExecRunner = async () => {
      const err = Object.assign(new Error('exit 1'), {
        code: 1,
        stdout: JSON.stringify({
          mode: 'once',
          ticksExecuted: 1,
          completed: [],
          failed: [{ lane: 'impl', item: { id: 'o1', slug: 'broken', title: 'Broken', stage: 'VERIFY_FAILED', complexity: 'simple', scopeGlobs: [], dependsOn: [] }, error: 'tests failed' }],
        }),
        stderr: '',
      });
      throw err;
    };
    const runOut = await runOrchestratorCliCommand({
      repoRoot: process.cwd(),
      command: { kind: 'run', mode: 'once', skipMerge: false },
      cliPath: '/fake/cli.js',
      execRunner: partialFailRunner,
    });
    expect(formatOrchestratorActionMarkdown('run', runOut)).toContain('failed=1');
    expect(formatOrchestratorActionMarkdown('run', runOut)).toContain('broken');

    // Non-zero exit without JSON throws descriptive error
    const failRunner: OrchestratorExecRunner = async () => {
      throw Object.assign(new Error('boom'), { code: 2, stdout: '', stderr: 'Item not found: missing' });
    };
    await expect(runOrchestratorCliCommand({
      repoRoot: process.cwd(),
      command: { kind: 'approve', target: 'missing' },
      cliPath: '/fake/cli.js',
      execRunner: failRunner,
    })).rejects.toThrow(/Item not found: missing/);
  });

  it('formats readable Japanese status and action summaries', () => {
    const snapshot: OrchestratorSnapshotView = {
      items: [
        {
          id: 'o1',
          slug: 'ui-panel',
          title: 'UI Panel',
          stage: 'AWAITING_MERGE_APPROVAL',
          complexity: 'standard',
          scopeGlobs: ['dashboard-ui/tabs/overview.js'],
          dependsOn: [],
          sourceChatId: 'chat-1',
        },
      ],
      activeSessions: [],
      plan: {
        launchable: [],
        deferred: [{ itemId: 'o2', slug: 'other', lane: 'merge', reason: 'merge_lane_busy' }],
        activeCounts: { design: 1, impl: 2, merge: 0 },
      },
    };
    const statusMd = formatOrchestratorStatusMarkdown(snapshot);
    expect(statusMd).toContain('Coordinator Task Queue');
    expect(statusMd).toContain('Design `1` / Impl `2` / Merge `0`');
    expect(statusMd).toContain('ui-panel');
    expect(statusMd).toContain('/queue approve <slug>');
    expect(statusMd).toContain('merge_lane_busy');

    expect(formatOrchestratorActionMarkdown('approve', { id: 'o1', slug: 'ui-panel', stage: 'MERGE_QUEUED' }))
      .toContain('MERGE_QUEUED');
    expect(formatOrchestratorActionMarkdown('retry', { id: 'o1', slug: 'ui-panel', stage: 'IMPL_QUEUED' }))
      .toContain('IMPL_QUEUED');
    expect(formatOrchestratorActionMarkdown('cancel', { item: { id: 'o1', slug: 'ui-panel', stage: 'DISCARDED' }, cancelledSessions: [{ id: 's1', lane: 'impl' }] }))
      .toContain('sessions stopped: 1');
    expect(formatOrchestratorActionMarkdown('reconcile', { reconciled: [] }))
      .toContain('0 reclaimed');
  });

  it('supports --skip-design and --serial in orchestrator bridge, registers /queue in webview, and injects enqueue protocol in buildConsultationPrompt', () => {
    const skipSubmit = parseOrchestratorSlashCommand('/queue submit fast-task Ship fast --skip-design --merge-gate auto');
    expect(skipSubmit).toEqual({
      kind: 'submit',
      slug: 'fast-task',
      title: 'Ship fast',
      requestText: 'Ship fast',
      scopeGlobs: [],
      dependsOn: [],
      mergeGate: 'auto',
      skipDesign: true,
    });
    if (!skipSubmit || skipSubmit.kind === 'error') throw new Error('unexpected');
    expect(buildOrchestratorCliArgs(skipSubmit, { chatId: 'chat-99' })).toEqual([
      'queue', 'submit',
      '--slug', 'fast-task',
      '--title', 'Ship fast',
      '--request', 'Ship fast',
      '--merge-gate', 'auto',
      '--skip-design',
      '--chat-id', 'chat-99',
      '--json',
    ]);

    const serialRun = parseOrchestratorSlashCommand('/queue run --process-queue --serial');
    expect(serialRun).toEqual({ kind: 'run', mode: 'process-queue', skipMerge: false, serial: true });
    if (!serialRun || serialRun.kind === 'error') throw new Error('unexpected');
    expect(buildOrchestratorCliArgs(serialRun)).toEqual(['queue', 'run', '--process-queue', '--serial', '--json']);

    const helpErr = parseOrchestratorSlashCommand('/queue unknown');
    expect(helpErr).toMatchObject({ kind: 'error' });
    if (!helpErr || helpErr.kind !== 'error') throw new Error('unexpected');
    expect(helpErr.error).toContain('--skip-design');
    expect(helpErr.error).toContain('--serial');

    const html = buildChatWebviewHtml('nonce-orch', 'https://file+.vscode-resource.vscode-cdn.net');
    expect(html).toContain("{ cmd: '/queue', hasArgs: true, desc: 'Manage the shared queue (status|submit|approve|retry|cancel|run|reconcile)' }");

    const repo = makeTempDir('crucible-orch-prompt-');
    const session = createSession(repo, 'Enqueue Protocol');
    const prompt = buildConsultationPrompt(repo, session, '仕様を確定しよう', true);
    expect(prompt).toContain('`/queue`');
    expect(prompt).toContain('Shared Queue Enqueue on Explicit Approval');
    expect(prompt).toContain('crucible queue submit --slug <slug> --title "<title>" --skip-design --design-gate auto --merge-gate manual --chat-id ' + session.id);
    expect(prompt).toContain('Default to `--merge-gate manual`');
    expect(prompt).toContain('`--merge-gate auto` only when the user explicitly requests automatic merge');
    expect(prompt).toContain('Never run `crucible run`, `crucible merge`, or `crucible queue run` directly');
  });
});
