import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess, spawn } from 'node:child_process';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../../../src/config.js';
import { formatElapsedMmSs, MAX_FORGE_DIGEST_LINES, resolveForgeProgressMode, runForgeTask } from '../../../src/execution/forge/forge.js';
import { invokeAgySurgeon, parseAgyProgressLine, type AgyProgressEvent } from '../../../src/execution/runners/agy-runner.js';
import { ProcessRunError } from '../../../src/execution/runners/process-runner.js';
import { OVERVIEW_FILE_NAME, readTaskStatus, RUNTIME_OVERVIEW_REL_PATH, updateTaskOverview } from '../../../src/infrastructure/database/state-snapshot.js';
import type { CrucibleConfig } from '../../../src/types.js';
import { runGit } from '../../../src/execution/worktree/git-client.js';
import { parseSlashCommand, SLASH_HELP_MARKDOWN, startSlashCommand } from '../../../vscode-extension/src/chat/chat-runner.js';
import { cleanupTempDirs, createCachedGitRepoFactory } from '../../helpers/git-repo-fixture.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const DEFAULT_VERIFY_COMMAND = 'node -e "process.exit(0)"';

function buildFastForgeConfig(verifyCommand = DEFAULT_VERIFY_COMMAND): CrucibleConfig {
  return {
    ...structuredClone(DEFAULT_CONFIG),
    verifyCommands: [{ name: 'fast-check', command: verifyCommand }],
  };
}

const fastForgeRepoFactory = createCachedGitRepoFactory({
  prefix: 'crucible-forge-stream-',
  userName: 'Crucible Stream Test',
  userEmail: 'stream@crucible.local',
  populate: (repo) => {
    const config = buildFastForgeConfig();
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(config, null, 2), 'utf8');
    fs.writeFileSync(path.join(repo, '.gitignore'), '.crucible-runtime/\n', 'utf8');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'seed.ts'), 'export const SEED = 1;\n', 'utf8');
  },
});

async function createFastForgeRepo(verifyCommand = DEFAULT_VERIFY_COMMAND): Promise<{ repo: string; config: CrucibleConfig }> {
  const repo = await fastForgeRepoFactory.cloneRepo({ linkNodeModules: false });
  tempDirs.push(repo);
  fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
  const config = buildFastForgeConfig(verifyCommand);
  if (verifyCommand !== DEFAULT_VERIFY_COMMAND) {
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(config, null, 2), 'utf8');
    await runGit(repo, ['add', 'crucible.config.json']);
    await runGit(repo, ['commit', '-m', 'update verifyCommand']);
  }
  return { repo, config };
}

afterEach(() => {
  cleanupTempDirs(tempDirs);
});

afterAll(() => fastForgeRepoFactory.dispose());

describe('parseAgyProgressLine & invokeAgySurgeon streaming', () => {
  it('parses init, tool variants, subagent, baseDir-relative paths, and result while ignoring agent_response and malformed JSON', () => {
    expect(parseAgyProgressLine('')).toBeNull();
    expect(parseAgyProgressLine('   \r\n')).toBeNull();
    expect(parseAgyProgressLine('{not json')).toBeNull();
    expect(parseAgyProgressLine('"just a string"')).toBeNull();
    expect(parseAgyProgressLine('[1, 2, 3]')).toBeNull();

    expect(parseAgyProgressLine(JSON.stringify({
      event: 'init',
      init: { conversation_id: ' conv-init-1 ', model_name: ' gemini-pro-orchestrator-neon ' },
    }))).toEqual({
      kind: 'init',
      conversationId: 'conv-init-1',
      model: 'gemini-pro-orchestrator-neon',
    });

    expect(parseAgyProgressLine(JSON.stringify({
      event: 'init',
      conversation_id: 'conv-top',
      model: 'gemini-4-carbon-high',
    }))).toEqual({
      kind: 'init',
      conversationId: 'conv-top',
      model: 'gemini-4-carbon-high',
    });

    expect(parseAgyProgressLine(JSON.stringify({
      event: 'step_update',
      step_update: { step_index: 1, step_type: 'agent_response', text_delta: 'Secret raw LLM delta' },
    }))).toBeNull();

    const baseDir = path.join(os.tmpdir(), 'crucible-wt-base');
    const insideFile = path.join(baseDir, 'src', 'config.ts');
    const outsideFile = path.join(path.dirname(baseDir), 'other-dir', 'secret.ts');

    expect(parseAgyProgressLine(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 2,
        step_type: 'tool',
        state: 'RUNNING',
        tool_name: 'read_file',
        tool_info: { parameters: { Path: insideFile } },
      },
    }), baseDir)).toEqual({
      kind: 'tool',
      stepIndex: 2,
      toolName: 'read_file',
      state: 'running',
      detail: 'src/config.ts',
    });

    expect(parseAgyProgressLine(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 3,
        step_type: 'tool',
        state: 'DONE',
        tool_info: { tool_name: 'view_file', parameters: JSON.stringify({ AbsolutePath: outsideFile }) },
      },
    }), baseDir)).toEqual({
      kind: 'tool',
      stepIndex: 3,
      toolName: 'view_file',
      state: 'done',
      detail: 'secret.ts',
    });

    expect(parseAgyProgressLine(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 4,
        step_type: 'tool',
        state: 'COMPLETED',
        tool_info: { parameters: { Path: insideFile } },
        tool_call: { name: 'edit_file', args: { TargetFile: 'src/ignored.ts' } },
      },
    }))).toEqual({
      kind: 'tool',
      stepIndex: 4,
      toolName: 'edit_file',
      state: 'done',
      detail: 'config.ts',
    });

    expect(parseAgyProgressLine(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 5,
        step_type: 'tool',
        state: 'FAILED',
        tool_name: 'run_command',
        tool_args: {
          toolSummary: '  Run   targeted \n unit tests  ',
          CommandLine: 'npx vitest run',
          Path: insideFile,
        },
      },
    }), baseDir)).toEqual({
      kind: 'tool',
      stepIndex: 5,
      toolName: 'run_command',
      state: 'error',
      detail: 'Run targeted unit tests',
    });

    const longQuery = 'q'.repeat(95);
    const queryEvt = parseAgyProgressLine(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_type: 'tool',
        is_error: true,
        tool_call: { name: 'search_web', args: { Query: longQuery } },
      },
    }));
    expect(queryEvt?.kind).toBe('tool');
    expect(queryEvt?.state).toBe('error');
    expect(queryEvt?.stepIndex).toBeUndefined();
    expect(queryEvt?.detail?.length).toBeLessThanOrEqual(80);
    expect(queryEvt?.detail?.endsWith('…')).toBe(true);

    expect(parseAgyProgressLine(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 7,
        step_type: 'subagent_invocation',
        state: 'RUNNING',
        args: { Role: 'Codebase Researcher', Description: 'Fallback desc' },
      },
    }))).toEqual({
      kind: 'tool',
      stepIndex: 7,
      toolName: 'invoke_subagent',
      state: 'running',
      detail: 'Codebase Researcher',
    });

    expect(parseAgyProgressLine(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 8,
        step_type: 'tool',
        state: 'RUNNING',
        tool_info: { name: 'write_file', is_error: true, args: { file_path: './tests/new.test.ts' } },
      },
    }), baseDir)).toEqual({
      kind: 'tool',
      stepIndex: 8,
      toolName: 'write_file',
      state: 'error',
      detail: 'tests/new.test.ts',
    });

    expect(parseAgyProgressLine(JSON.stringify({
      event: 'result',
      result: { conversation_id: 'conv-end', model: 'gemini-pro-orchestrator-neon', is_error: false },
    }))).toEqual({
      kind: 'result',
      conversationId: 'conv-end',
      model: 'gemini-pro-orchestrator-neon',
      isError: false,
    });

    expect(parseAgyProgressLine(JSON.stringify({
      event: 'result',
      result: { error: 'rate limit', conversation_id: 'conv-err' },
    }))).toEqual({
      kind: 'result',
      conversationId: 'conv-err',
      isError: true,
    });
  });

  it('streams onProgress events live before child close and ignores listener errors', async () => {
    const wt = makeTempDir('crucible-surgeon-stream-');
    const seenBeforeClose: AgyProgressEvent[] = [];
    let closedYet = false;

    const streamingSpawn = (() => {
      const child = new EventEmitter() as unknown as ChildProcess & {
        stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; exitCode: number | null;
        kill: () => boolean; unref: () => void;
      };
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.exitCode = null;
      child.kill = () => true;
      child.unref = () => {};

      child.stdin.on('finish', () => {
        setTimeout(() => {
          child.stdout.write(`${JSON.stringify({ event: 'init', init: { conversation_id: 'conv-live', model: 'gemini-pro-orchestrator-neon' } })}\n`);
          child.stdout.write(`${JSON.stringify({ event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', text_delta: 'ignored' } })}\n`);
        }, 10);
        setTimeout(() => {
          const targetAbs = path.join(wt, 'src', 'live.ts');
          child.stdout.write(`${JSON.stringify({ event: 'step_update', step_update: { step_index: 2, step_type: 'tool', state: 'RUNNING', tool_name: 'edit_file', tool_args: { TargetFile: targetAbs } } })}\n`);
          expect(closedYet).toBe(false);
          expect(seenBeforeClose.some((e) => e.kind === 'tool' && e.detail === 'src/live.ts')).toBe(true);
        }, 25);
        setTimeout(() => {
          child.stdout.write(`${JSON.stringify({ event: 'result', result: { conversation_id: 'conv-live', structured_output: { summary: 'Live stream ok', filesTouched: ['src/live.ts'] } } })}\n`);
          child.stdout.end();
          child.stderr.end();
          closedYet = true;
          child.exitCode = 0;
          child.emit('close', 0);
        }, 45);
      });
      return child;
    }) as unknown as typeof spawn;

    const res = await invokeAgySurgeon(
      {
        worktreePath: wt,
        model: 'gemini-pro-orchestrator-neon',
        effort: 'default',
        prompt: 'implement live',
        timeoutMs: 5000,
        onProgress: (evt) => {
          seenBeforeClose.push(evt);
          throw new Error('listener boom');
        },
      },
      { executablePath: 'fake-agy', spawnImpl: streamingSpawn },
    );

    expect(res).toEqual({ summary: 'Live stream ok', filesTouched: ['src/live.ts'], conversationId: 'conv-live' });
    expect(seenBeforeClose.map((e) => e.kind)).toEqual(['init', 'tool', 'result']);
  });
});

describe('formatElapsedMmSs, resolveForgeProgressMode & updateTaskOverview options', () => {
  it('formats elapsed time and resolves progress modes across flags, env, and TTY', () => {
    expect(formatElapsedMmSs(-500)).toBe('00:00');
    expect(formatElapsedMmSs(0)).toBe('00:00');
    expect(formatElapsedMmSs(999)).toBe('00:00');
    expect(formatElapsedMmSs(252_000)).toBe('04:12');
    expect(formatElapsedMmSs(6_005_000)).toBe('100:05');

    expect(() => resolveForgeProgressMode({ verbose: true, quiet: true })).toThrow(/Cannot combine --verbose and --quiet/);
    expect(resolveForgeProgressMode({ verbose: true, env: { CRUCIBLE_PROGRESS: 'quiet' } })).toBe('verbose');
    expect(resolveForgeProgressMode({ quiet: true, env: { CRUCIBLE_PROGRESS: 'verbose' } })).toBe('quiet');

    expect(resolveForgeProgressMode({ env: { CRUCIBLE_PROGRESS: 'verbose' }, isStderrTTY: false })).toBe('verbose');
    expect(resolveForgeProgressMode({ env: { CRUCIBLE_PROGRESS: '1' }, isStderrTTY: false })).toBe('verbose');
    expect(resolveForgeProgressMode({ env: { CRUCIBLE_PROGRESS: 'TRUE' }, isStderrTTY: false })).toBe('verbose');
    expect(resolveForgeProgressMode({ env: { CRUCIBLE_PROGRESS: 'phase' }, isStderrTTY: true })).toBe('phase');
    expect(resolveForgeProgressMode({ env: { CRUCIBLE_PROGRESS: 'quiet' }, isStderrTTY: true })).toBe('quiet');
    expect(resolveForgeProgressMode({ env: { CRUCIBLE_PROGRESS: '0' }, isStderrTTY: true })).toBe('quiet');
    expect(resolveForgeProgressMode({ env: { CRUCIBLE_PROGRESS: 'false' }, isStderrTTY: true })).toBe('quiet');
    expect(resolveForgeProgressMode({ env: { CRUCIBLE_PROGRESS: 'off' }, isStderrTTY: true })).toBe('quiet');

    expect(() => resolveForgeProgressMode({ env: { CRUCIBLE_PROGRESS: 'noisy' } })).toThrow(/Invalid CRUCIBLE_PROGRESS "noisy"/);

    expect(resolveForgeProgressMode({ env: {}, isStderrTTY: true })).toBe('verbose');
    expect(resolveForgeProgressMode({ env: {}, isStderrTTY: false })).toBe('phase');
  });

  it('skips .crucible-runtime/overview.md refresh only when updateTaskOverview refreshOverview is false', async () => {
    const { repo } = await createFastForgeRepo();
    fs.mkdirSync(path.join(repo, '.crucible-runtime', 'worktrees'), { recursive: true });
    await runGit(repo, ['worktree', 'add', '--detach', path.join(repo, '.crucible-runtime', 'worktrees', 'lite-task'), 'HEAD']);
    const overviewPath = path.join(repo, RUNTIME_OVERVIEW_REL_PATH);
    expect(fs.existsSync(overviewPath)).toBe(false);

    updateTaskOverview(repo, 'lite-task', { phase: 'WORKER_RUNNING', note: 'init conv', lastConversationId: 'conv-lite' }, { refreshOverview: false });
    expect(readTaskStatus(repo, 'lite-task')?.lastConversationId).toBe('conv-lite');
    expect(fs.existsSync(overviewPath)).toBe(false);

    updateTaskOverview(repo, 'lite-task', { phase: 'WORKER_RUNNING', note: 'full refresh' });
    expect(fs.existsSync(overviewPath)).toBe(true);
    expect(fs.existsSync(path.join(repo, OVERVIEW_FILE_NAME))).toBe(false);
    expect(fs.readFileSync(overviewPath, 'utf8')).toContain('full refresh');
  });
});

describe('runForgeTask streaming progress, deduplication, heartbeat, and throttling', () => {
  it('emits verbose phase/deduplicated tool/heartbeat lines and timeout/fix transitions', async () => {
    const markerFile = 'fixed.marker';
    const { repo, config } = await createFastForgeRepo(
      `node -e "process.exit(require('fs').existsSync('${markerFile}') ? 0 : 1)"`,
    );
    fs.writeFileSync(path.join(repo, 'specs', 'stream-verbose.md'), '# Stream Verbose\nImplement feature.', 'utf8');

    const lines: string[] = [];
    let attempt = 0;
    const res = await runForgeTask({
      repoRoot: repo,
      slug: 'stream-verbose',
      config,
      maxFixes: 1,
      progressMode: 'verbose',
      heartbeatIntervalMs: 30,
      statusThrottleMs: 0,
      onProgress: (line) => lines.push(line),
      surgeonFn: async (req) => {
        attempt += 1;
        if (attempt === 1) {
          req.onProgress?.({ kind: 'init', conversationId: 'conv-v1', model: req.model });
          req.onProgress?.({ kind: 'tool', stepIndex: 1, toolName: 'read_file', state: 'running', detail: 'src/seed.ts' });
          req.onProgress?.({ kind: 'tool', stepIndex: 1, toolName: 'read_file', state: 'running', detail: 'src/seed.ts' });
          req.onProgress?.({ kind: 'tool', stepIndex: 1, toolName: 'read_file', state: 'done', detail: 'src/seed.ts' });
          req.onProgress?.({ kind: 'tool', stepIndex: 2, toolName: 'list_dir', state: 'done', detail: 'src' });
          req.onProgress?.({ kind: 'tool', stepIndex: 3, toolName: 'run_command', state: 'running', detail: 'npm test' });
          req.onProgress?.({ kind: 'tool', stepIndex: 3, toolName: 'run_command', state: 'error', detail: 'npm test' });
          req.onProgress?.({ kind: 'tool', stepIndex: 3, toolName: 'run_command', state: 'error', detail: 'npm test' });
          req.onProgress?.({ kind: 'tool', toolName: 'grep_search', state: 'running', detail: 'SEED' });
          req.onProgress?.({ kind: 'tool', toolName: 'grep_search', state: 'done', detail: 'SEED' });

          await new Promise((r) => setTimeout(r, 85));

          fs.writeFileSync(path.join(req.worktreePath, 'src', 'impl.ts'), 'export const IMPL = 1;\n', 'utf8');
          const toErr = new ProcessRunError('Process timed out after 50ms: agy', { isTimeout: true });
          toErr.conversationId = 'conv-v1';
          throw toErr;
        }
        if (attempt === 2) {
          req.onProgress?.({ kind: 'init', conversationId: 'conv-v1' });
          req.onProgress?.({ kind: 'tool', stepIndex: 10, toolName: 'write_file', state: 'running', detail: 'src/impl.ts' });
          return { summary: 'Partial implementation before verify', filesTouched: ['src/impl.ts'], conversationId: 'conv-v1' };
        }
        req.onProgress?.({ kind: 'tool', stepIndex: 20, toolName: 'write_file', state: 'running', detail: markerFile });
        fs.writeFileSync(path.join(req.worktreePath, markerFile), 'ok\n', 'utf8');
        return { summary: 'Fixed verification', filesTouched: [markerFile], conversationId: 'conv-v1' };
      },
    });

    expect(attempt).toBe(3);
    expect(res.canMerge).toBe(true);
    expect(res.digest.split(/\r?\n/).length).toBeLessThanOrEqual(MAX_FORGE_DIGEST_LINES);

    for (const l of lines) {
      expect(l).toMatch(/^\[forge \d{2}:\d{2}\] /);
      expect(l).not.toContain('\n');
    }

    const bodies = lines.map((l) => l.replace(/^\[forge \d{2}:\d{2}\] /, ''));
    expect(bodies.some((b) => b.startsWith('start: stream-verbose ('))).toBe(true);
    expect(bodies).toContain('surgeon implementing (specs/stream-verbose.md)');
    expect(bodies).toContain('surgeon timeout -> resuming (forge-resume)');
    expect(bodies).toContain('verify (full)');
    expect(bodies).toContain('verify failed -> forge-fix (1/1)');
    expect(bodies.some((b) => b.startsWith('verify PASS ('))).toBe(true);

    expect(bodies.filter((b) => b === 'read_file: src/seed.ts')).toHaveLength(1);
    expect(bodies.filter((b) => b === 'list_dir: src')).toHaveLength(1);
    expect(bodies.filter((b) => b === 'run_command: npm test')).toHaveLength(1);
    expect(bodies.filter((b) => b === 'run_command (error): npm test')).toHaveLength(1);
    expect(bodies.filter((b) => b === 'grep_search: SEED')).toHaveLength(1);
    expect(bodies.some((b) => b.startsWith('working... (last: grep_search: SEED)'))).toBe(true);
    expect(bodies).toContain('write_file: src/impl.ts');
    expect(bodies).toContain(`write_file: ${markerFile}`);
  });

  it('emits only phase lines in phase mode and zero lines in quiet mode while still updating throttled status', async () => {
    const { repo, config } = await createFastForgeRepo();
    fs.writeFileSync(path.join(repo, 'specs', 'phase-only.md'), '# Phase Only\nSpec.', 'utf8');
    fs.writeFileSync(path.join(repo, 'specs', 'quiet-mode.md'), '# Quiet Mode\nSpec.', 'utf8');
    fs.writeFileSync(path.join(repo, 'specs', 'burst-throttle.md'), '# Burst\nSpec.', 'utf8');
    await runGit(repo, ['add', 'specs/']);
    await runGit(repo, ['commit', '-m', 'add specs']);

    const phaseLines: string[] = [];
    await runForgeTask({
      repoRoot: repo,
      slug: 'phase-only',
      config,
      progressMode: 'phase',
      heartbeatIntervalMs: 25,
      onProgress: (line) => phaseLines.push(line),
      surgeonFn: async (req) => {
        req.onProgress?.({ kind: 'init', conversationId: 'conv-ph' });
        req.onProgress?.({ kind: 'tool', stepIndex: 1, toolName: 'read_file', state: 'running', detail: 'src/seed.ts' });
        await new Promise((r) => setTimeout(r, 70));
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'p.ts'), 'export const P = 1;\n', 'utf8');
        return { summary: 'Phase done', filesTouched: ['src/p.ts'], conversationId: 'conv-ph' };
      },
    });
    expect(phaseLines.some((l) => l.includes('surgeon implementing'))).toBe(true);
    expect(phaseLines.some((l) => l.includes('verify PASS'))).toBe(true);
    expect(phaseLines.some((l) => l.includes('read_file'))).toBe(false);
    expect(phaseLines.some((l) => l.includes('working...'))).toBe(false);

    const quietLines: string[] = [];
    let midStatusConv: string | null | undefined;
    let midOverview = '';
    await runForgeTask({
      repoRoot: repo,
      slug: 'quiet-mode',
      config,
      progressMode: 'quiet',
      heartbeatIntervalMs: 20,
      statusThrottleMs: 0,
      onProgress: (line) => quietLines.push(line),
      surgeonFn: async (req) => {
        req.onProgress?.({ kind: 'init', conversationId: 'conv-quiet-init' });
        midStatusConv = readTaskStatus(repo, 'quiet-mode')?.lastConversationId;
        req.onProgress?.({ kind: 'tool', stepIndex: 1, toolName: 'edit_file', state: 'running', detail: 'src/q.ts' });
        midOverview = fs.readFileSync(path.join(repo, RUNTIME_OVERVIEW_REL_PATH), 'utf8');
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'q.ts'), 'export const Q = 1;\n', 'utf8');
        return { summary: 'Quiet done', filesTouched: ['src/q.ts'], conversationId: 'conv-quiet-init' };
      },
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(quietLines).toEqual([]);
    expect(midStatusConv).toBe('conv-quiet-init');
    expect(midOverview).toContain('edit_file: src/q.ts');
    expect(readTaskStatus(repo, 'quiet-mode')?.phase).toBe('VERIFIED_READY');

    let burstNoteDuringRun = '';
    await runForgeTask({
      repoRoot: repo,
      slug: 'burst-throttle',
      config,
      progressMode: 'quiet',
      heartbeatIntervalMs: 0,
      statusThrottleMs: 10_000,
      surgeonFn: async (req) => {
        req.onProgress?.({ kind: 'tool', stepIndex: 1, toolName: 'read_file', state: 'running', detail: 'first-tool.ts' });
        for (let i = 2; i <= 16; i += 1) {
          req.onProgress?.({ kind: 'tool', stepIndex: i, toolName: 'read_file', state: 'running', detail: `burst-${i}.ts` });
        }
        burstNoteDuringRun = readTaskStatus(repo, 'burst-throttle')?.note ?? '';
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'b.ts'), 'export const B = 1;\n', 'utf8');
        return { summary: 'Burst done', filesTouched: ['src/b.ts'], conversationId: 'conv-b' };
      },
    });
    expect(burstNoteDuringRun).toContain('first-tool.ts');
    expect(burstNoteDuringRun).not.toContain('burst-16.ts');
  });
});

describe('VS Code /run startSlashCommand integration', () => {
  it('injects CRUCIBLE_PROGRESS=verbose when unset, preserves user override, streams stderr progress, and strips [forge ...] from error msg', async () => {
    expect(SLASH_HELP_MARKDOWN).toContain('/run <slug>');
    expect(SLASH_HELP_MARKDOWN).toContain('--verbose');
    expect(SLASH_HELP_MARKDOWN).toContain('--quiet');

    const repo = makeTempDir('crucible-vscode-forge-');
    const envDumpCli = path.join(repo, 'env-cli.cjs');
    fs.writeFileSync(
      envDumpCli,
      [
        'console.error("[forge 00:01] surgeon implementing (specs/demo.md)");',
        'console.error("[forge 00:02] read_file: src/a.ts");',
        'console.log(JSON.stringify({ progress: process.env.CRUCIBLE_PROGRESS || null }));',
      ].join('\n'),
      'utf8',
    );

    const activities: string[] = [];
    const defaultOut = await new Promise<string>((resolve, reject) => {
      startSlashCommand({
        repoRoot: repo,
        parsed: parseSlashCommand('/run demo')!,
        cliPath: envDumpCli,
        env: { PATH: process.env['PATH'] ?? '' },
        onActivity: (note) => activities.push(note),
        onDone: resolve,
        onError: (m) => reject(new Error(m)),
      });
    });
    expect(activities.some((a) => a.includes('[forge 00:01] surgeon implementing'))).toBe(true);
    expect(activities.some((a) => a.includes('[forge 00:02] read_file: src/a.ts'))).toBe(true);
    expect(defaultOut).toContain('"progress":"verbose"');
    expect(defaultOut).not.toContain('[forge 00:01]');

    const overrideOut = await new Promise<string>((resolve, reject) => {
      startSlashCommand({
        repoRoot: repo,
        parsed: parseSlashCommand('/run demo')!,
        cliPath: envDumpCli,
        env: { PATH: process.env['PATH'] ?? '', CRUCIBLE_PROGRESS: 'quiet' },
        onDone: resolve,
        onError: (m) => reject(new Error(m)),
      });
    });
    expect(overrideOut).toContain('"progress":"quiet"');

    const failDigestCli = path.join(repo, 'fail-digest-cli.cjs');
    fs.writeFileSync(
      failDigestCli,
      [
        'console.error("[forge 00:01] start: demo");',
        'console.error("[forge 00:05] verify FAIL [test]");',
        'console.log("Forge: demo (abc1234)\\nVerify: FAIL | LOC 10/7500");',
        'process.exit(1);',
      ].join('\n'),
      'utf8',
    );
    const failWithDigest = await new Promise<{ msg: string; stderr?: string | undefined; exitCode?: number | null | undefined }>((resolve) => {
      startSlashCommand({
        repoRoot: repo,
        parsed: parseSlashCommand('/run demo')!,
        cliPath: failDigestCli,
        onError: (msg, details) => resolve({ msg, ...details }),
      });
    });
    expect(failWithDigest.exitCode).toBe(1);
    expect(failWithDigest.msg).toContain('Verify: FAIL');
    expect(failWithDigest.msg).not.toContain('[forge 00:01]');
    expect(failWithDigest.msg).not.toContain('[forge 00:05]');
    expect(failWithDigest.stderr).toContain('[forge 00:01]');
    expect(failWithDigest.stderr).toContain('[forge 00:05]');

    const failOnlyProgressCli = path.join(repo, 'fail-progress-only-cli.cjs');
    fs.writeFileSync(
      failOnlyProgressCli,
      [
        'console.error("[forge 00:01] start: demo");',
        'process.exit(1);',
      ].join('\n'),
      'utf8',
    );
    const failFallback = await new Promise<{ msg: string; stderr?: string | undefined }>((resolve) => {
      startSlashCommand({
        repoRoot: repo,
        parsed: parseSlashCommand('/run demo')!,
        cliPath: failOnlyProgressCli,
        onError: (msg, details) => resolve({ msg, ...details }),
      });
    });
    expect(failFallback.msg).toBe('[forge 00:01] start: demo');
    expect(failFallback.stderr).toContain('[forge 00:01] start: demo');
  });
});
