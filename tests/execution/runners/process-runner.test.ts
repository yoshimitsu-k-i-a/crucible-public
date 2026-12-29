import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess, spawn } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { invokeAgySurgeon } from '../../../src/execution/runners/agy-runner.js';
import { invokeClaudeSurgeon } from '../../../src/execution/runners/claude-runner.js';
import { invokeCodexSurgeon } from '../../../src/execution/runners/codex-runner.js';
import {
  createProcessActivityTimeoutProbe,
  parsePosixPsOutput,
  parseWindowsProcessTreeJson,
  sampleProcessTreeActivity,
} from '../../../src/execution/runners/process-activity.js';
import { ProcessRunError, resolveWindowsCmdShimSpawn, runChildProcess, withTempDir } from '../../../src/execution/runners/process-runner.js';
import type { SoftTimeoutContext, SoftTimeoutDecision } from '../../../src/types.js';

interface FakeChildHandle {
  child: ChildProcess & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    exitCode: number | null;
    killed: boolean;
  };
  emitStdout: (text: string) => void;
  emitStderr: (text: string) => void;
  complete: (code?: number) => void;
}

function createFakeChild(opts: { killCloses?: boolean } = {}): FakeChildHandle {
  const killCloses = opts.killCloses ?? true;
  const emitter = new EventEmitter() as ChildProcess & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    exitCode: number | null;
    killed: boolean;
  };
  emitter.stdin = new PassThrough();
  emitter.stdout = new PassThrough();
  emitter.stderr = new PassThrough();
  emitter.exitCode = null;
  emitter.killed = false;
  emitter.unref = (() => emitter) as unknown as ChildProcess['unref'];

  const closeWith = (code: number | null): void => {
    if (emitter.exitCode !== null) return;
    emitter.exitCode = code;
    emitter.stdout.end();
    emitter.stderr.end();
    emitter.emit('close', code);
  };

  emitter.kill = ((_signal?: NodeJS.Signals | number) => {
    emitter.killed = true;
    if (killCloses) {
      Promise.resolve().then(() => closeWith(null));
    }
    return true;
  }) as unknown as ChildProcess['kill'];

  return {
    child: emitter,
    emitStdout: (text: string) => { emitter.stdout.write(text); },
    emitStderr: (text: string) => { emitter.stderr.write(text); },
    complete: (code = 0) => closeWith(code),
  };
}

const tempDirs: string[] = [];

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('runChildProcess soft timeout & hard ceiling', () => {
  it('(a) preserves legacy timeout behavior when onSoftTimeout is omitted', async () => {
    vi.useFakeTimers();
    const handle = createFakeChild();
    const run = runChildProcess({
      command: 'fake-cmd',
      args: [],
      cwd: process.cwd(),
      timeoutMs: 100,
      spawnImpl: (() => handle.child) as unknown as typeof spawn,
    });
    const rejection = expect(run).rejects.toMatchObject({
      name: 'ProcessRunError',
      isTimeout: true,
      message: 'Process timed out after 100ms: fake-cmd',
    });

    await vi.advanceTimersByTimeAsync(100);
    await rejection;
    expect(handle.child.killed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('(b) extends soft timeout once, reports accurate SoftTimeoutContext, and completes cleanly', async () => {
    vi.useFakeTimers();
    const handle = createFakeChild();
    const contexts: SoftTimeoutContext[] = [];

    const run = runChildProcess({
      command: 'fake-cmd',
      args: [],
      cwd: process.cwd(),
      timeoutMs: 100,
      hardTimeoutMs: 500,
      spawnImpl: (() => handle.child) as unknown as typeof spawn,
      onSoftTimeout: (ctx) => {
        contexts.push(ctx);
        return { action: 'extend', extendMs: 150, reason: 'still working' };
      },
    });

    handle.emitStdout('hello');
    handle.emitStderr('warn');

    await vi.advanceTimersByTimeAsync(100);
    expect(contexts).toHaveLength(1);
    expect(contexts[0]).toMatchObject({
      softTimeoutMs: 100,
      hardTimeoutMs: 500,
      extensionCount: 0,
      stdoutLength: 5,
      stderrLength: 4,
    });
    expect(contexts[0]!.elapsedMs).toBeGreaterThanOrEqual(100);

    await vi.advanceTimersByTimeAsync(80);
    handle.emitStdout(' world');
    handle.complete(0);

    const res = await run;
    expect(res).toEqual({ exitCode: 0, stdout: 'hello world', stderr: 'warn' });
    expect(handle.child.killed).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each<{ label: string; decision: SoftTimeoutDecision; expectedReason?: string }>([
    { label: 'explicit stop decision', decision: { action: 'stop', reason: 'stalled' }, expectedReason: '(stalled)' },
    { label: 'non-positive extendMs', decision: { action: 'extend', extendMs: 0 } },
    { label: 'NaN extendMs', decision: { action: 'extend', extendMs: Number.NaN } },
  ])('(c) terminates with ProcessRunError(isTimeout: true) on $label', async ({ decision, expectedReason }) => {
    vi.useFakeTimers();
    const handle = createFakeChild();
    const run = runChildProcess({
      command: 'fake-cmd',
      args: [],
      cwd: process.cwd(),
      timeoutMs: 100,
      spawnImpl: (() => handle.child) as unknown as typeof spawn,
      onSoftTimeout: () => decision,
    });

    const caught = run.catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(100);
    const err = await caught;
    expect(err).toBeInstanceOf(ProcessRunError);
    expect((err as ProcessRunError).isTimeout).toBe(true);
    if (expectedReason) {
      expect((err as ProcessRunError).message).toContain(expectedReason);
    }
    expect(handle.child.killed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('(d) enforces hardTimeoutMs even when onSoftTimeout keeps returning extend', async () => {
    vi.useFakeTimers();
    const handle = createFakeChild();
    const extensionCounts: number[] = [];

    const run = runChildProcess({
      command: 'fake-cmd',
      args: [],
      cwd: process.cwd(),
      timeoutMs: 100,
      hardTimeoutMs: 250,
      spawnImpl: (() => handle.child) as unknown as typeof spawn,
      onSoftTimeout: (ctx) => {
        extensionCounts.push(ctx.extensionCount);
        return { action: 'extend', extendMs: 120 };
      },
    });

    const caught = run.catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(100); // t=100 -> ext 0, extend 120 -> next at t=220
    await vi.advanceTimersByTimeAsync(120); // t=220 -> ext 1, clamped to 30ms -> t=250
    await vi.advanceTimersByTimeAsync(30);  // t=250 -> hardTimeoutMs ceiling reached

    const err = await caught;
    expect(err).toBeInstanceOf(ProcessRunError);
    expect((err as ProcessRunError).isTimeout).toBe(true);
    expect(extensionCounts).toEqual([0, 1]);
    expect(handle.child.killed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each<{ label: string; onSoftTimeout: () => SoftTimeoutDecision | Promise<SoftTimeoutDecision> }>([
    { label: 'sync throw', onSoftTimeout: () => { throw new Error('sync probe boom'); } },
    { label: 'async rejection', onSoftTimeout: async () => { throw new Error('async probe boom'); } },
  ])('(e) falls back to ProcessRunError(isTimeout: true) on callback $label', async ({ onSoftTimeout }) => {
    vi.useFakeTimers();
    const handle = createFakeChild();
    const run = runChildProcess({
      command: 'fake-cmd',
      args: [],
      cwd: process.cwd(),
      timeoutMs: 100,
      spawnImpl: (() => handle.child) as unknown as typeof spawn,
      onSoftTimeout,
    });

    const caught = run.catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(100);
    const err = await caught;
    expect(err).toBeInstanceOf(ProcessRunError);
    expect((err as ProcessRunError).isTimeout).toBe(true);
    expect((err as ProcessRunError).message).toContain('probe boom');
    expect(handle.child.killed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('guards against in-flight async probe when hardTimeoutMs settles first', async () => {
    vi.useFakeTimers();
    const handle = createFakeChild();
    let resolveProbe!: (d: SoftTimeoutDecision) => void;
    let probeCalls = 0;

    const run = runChildProcess({
      command: 'fake-cmd',
      args: [],
      cwd: process.cwd(),
      timeoutMs: 100,
      hardTimeoutMs: 150,
      spawnImpl: (() => handle.child) as unknown as typeof spawn,
      onSoftTimeout: () => {
        probeCalls += 1;
        return new Promise<SoftTimeoutDecision>((resolve) => {
          resolveProbe = resolve;
        });
      },
    });

    const caught = run.catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(100);
    expect(probeCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(50);
    const err = await caught;
    expect(err).toBeInstanceOf(ProcessRunError);
    expect((err as ProcessRunError).isTimeout).toBe(true);
    expect((err as ProcessRunError).message).toContain('hard timeout after 150ms');

    // Resolving the orphaned probe after settle must be a safe no-op with zero lingering timers.
    resolveProbe({ action: 'extend', extendMs: 100 });
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('Surgeon runner soft timeout passthrough', () => {
  it.each(['agy', 'codex', 'claude'] as const)(
    'passes hardTimeoutMs and onSoftTimeout through invoke%sSurgeon',
    async (provider) => {
      const worktreePath = mkTempDir(`crucible-wt-${provider}-`);
      const homeDir = mkTempDir(`crucible-home-${provider}-`);
      const fakeExe = path.join(homeDir, `${provider}.exe`);
      fs.writeFileSync(fakeExe, '');

      const softContexts: SoftTimeoutContext[] = [];
      let activeHandle: FakeChildHandle | undefined;
      const spawnImpl = (() => {
        activeHandle = createFakeChild();
        return activeHandle.child;
      }) as unknown as typeof spawn;

      const onSoftTimeout = (ctx: SoftTimeoutContext): SoftTimeoutDecision => {
        softContexts.push(ctx);
        // Complete the child cleanly right after the soft timeout probe fires.
        queueMicrotask(() => {
          if (!activeHandle) return;
          if (provider === 'agy') {
            activeHandle.emitStdout([
              JSON.stringify({ event: 'init', init: { conversation_id: 'c1', model: 'gemini-pro-orchestrator' } }),
              JSON.stringify({ event: 'result', result: { conversation_id: 'c1', structured_output: { summary: 'done', filesTouched: ['src/a.ts'] } } }),
            ].join('\n'));
          } else if (provider === 'codex') {
            activeHandle.emitStdout([
              JSON.stringify({ type: 'thread.started', thread_id: 't1' }),
              JSON.stringify({ type: 'turn.started' }),
              JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify({ summary: 'done', filesTouched: ['src/a.ts'] }) } }),
              JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } }),
            ].join('\n'));
          } else {
            activeHandle.emitStdout([
              JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1', model: 'claude-fable-5-2' }),
              JSON.stringify({ type: 'result', session_id: 's1', is_error: false, structured_output: { summary: 'done', filesTouched: ['src/a.ts'] } }),
            ].join('\n'));
          }
          activeHandle.complete(0);
        });
        return { action: 'extend', extendMs: 200 };
      };

      const baseReq = {
        worktreePath,
        model: 'test-model',
        effort: 'medium',
        prompt: 'implement',
        timeoutMs: 25,
        hardTimeoutMs: 500,
        onSoftTimeout,
      };

      const res = provider === 'agy'
        ? await invokeAgySurgeon(baseReq, { executablePath: fakeExe, spawnImpl })
        : provider === 'codex'
          ? await invokeCodexSurgeon({ ...baseReq, codexHomeDir: path.join(homeDir, 'codex-sandbox') }, { executablePath: fakeExe, homeDir, spawnImpl })
          : await invokeClaudeSurgeon(baseReq, { executablePath: fakeExe, spawnImpl });

      expect(res.summary).toBe('done');
      expect(softContexts).toHaveLength(1);
      expect(softContexts[0]).toMatchObject({ softTimeoutMs: 25, hardTimeoutMs: 500, extensionCount: 0 });
    },
  );
});

describe('withTempDir', () => {
  it('passes Windows retry options to rmSyncImpl and preserves return value or callback error on EPERM', async () => {
    const rmCalls: Array<{ target: string; opts: fs.RmOptions | undefined }> = [];
    const eperm = Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });

    const okResult = await withTempDir('crucible-wt-ok-', async (dir) => {
      tempDirs.push(dir);
      return `ok:${path.basename(dir)}`;
    }, {
      rmSyncImpl: ((target: fs.PathLike, opts?: fs.RmOptions) => {
        rmCalls.push({ target: String(target), opts });
      }) as typeof fs.rmSync,
    });
    expect(okResult).toMatch(/^ok:crucible-wt-ok-/);
    expect(rmCalls).toHaveLength(1);
    expect(rmCalls[0]!.opts).toEqual({ recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

    const preservedReturn = await withTempDir('crucible-wt-eperm-ret-', async (dir) => {
      tempDirs.push(dir);
      return 'preserved-value';
    }, {
      rmSyncImpl: (() => { throw eperm; }) as unknown as typeof fs.rmSync,
    });
    expect(preservedReturn).toBe('preserved-value');

    await expect(withTempDir('crucible-wt-eperm-err-', async (dir) => {
      tempDirs.push(dir);
      throw new Error('original callback timeout');
    }, {
      rmSyncImpl: (() => { throw eperm; }) as unknown as typeof fs.rmSync,
    })).rejects.toThrow('original callback timeout');
  });

  it('wraps Windows .cmd/.bat shims safely, rejects cmd.exe metacharacters, and runs a real .cmd shim without EINVAL', async () => {
    const winWrap = resolveWindowsCmdShimSpawn('C:\\bin\\codex.cmd', ['exec', '--json'], { ComSpec: 'C:\\Windows\\System32\\cmd.exe' }, 'win32');
    expect(winWrap).toEqual({
      command: 'C:\\Windows\\System32\\cmd.exe',
      args: ['/d', '/c', 'C:\\bin\\codex.cmd', 'exec', '--json'],
      wrappedCmd: true,
    });
    expect(resolveWindowsCmdShimSpawn('C:\\bin\\codex.exe', ['exec'], undefined, 'win32')).toEqual({
      command: 'C:\\bin\\codex.exe',
      args: ['exec'],
      wrappedCmd: false,
    });
    expect(resolveWindowsCmdShimSpawn('/usr/local/bin/codex.cmd', ['exec'], undefined, 'linux')).toEqual({
      command: '/usr/local/bin/codex.cmd',
      args: ['exec'],
      wrappedCmd: false,
    });
    for (const bad of ['a&b', 'a|b', 'a<b', 'a>b', 'a^b', '%PATH%', 'a\nb']) {
      expect(() => resolveWindowsCmdShimSpawn('C:\\bin\\agy.cmd', [bad], undefined, 'win32')).toThrow(/metacharacters/i);
    }

    if (process.platform === 'win32') {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-shim-'));
      tempDirs.push(dir);
      const shimPath = path.join(dir, 'echo-shim.cmd');
      fs.writeFileSync(shimPath, '@echo off\r\necho SHIM_OK:%~1\r\n', 'utf8');
      const res = await runChildProcess({
        command: shimPath,
        args: ['hello-shim'],
        cwd: dir,
        timeoutMs: 10_000,
      });
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain('SHIM_OK:hello-shim');

      await expect(
        runChildProcess({
          command: shimPath,
          args: ['safe&echo PWNED'],
          cwd: dir,
          timeoutMs: 10_000,
        }),
      ).rejects.toThrow(/metacharacters/i);
    }
  });

  it('forwards pid and lastOutputAgeMs to onSoftTimeout and aborts cleanly via AbortSignal', async () => {
    vi.useFakeTimers();
    const handle = createFakeChild();
    (handle.child as { pid?: number }).pid = 4242;
    const seen: SoftTimeoutContext[] = [];
    const run = runChildProcess({
      command: 'fake-activity',
      args: [],
      cwd: process.cwd(),
      timeoutMs: 100,
      spawnImpl: (() => handle.child) as unknown as typeof spawn,
      onSoftTimeout: (ctx) => {
        seen.push(ctx);
        return { action: 'stop', reason: 'checked' };
      },
    });
    const rejection = expect(run).rejects.toThrow(/checked/);
    await vi.advanceTimersByTimeAsync(40);
    handle.emitStdout('tick');
    await vi.advanceTimersByTimeAsync(60);
    await rejection;
    expect(seen).toHaveLength(1);
    expect(seen[0]!.pid).toBe(4242);
    expect(seen[0]!.lastOutputAgeMs).toBeGreaterThanOrEqual(60);
    expect(seen[0]!.lastOutputAgeMs).toBeLessThan(100);

    // AbortSignal terminates active process and rejects
    const abortHandle = createFakeChild();
    const controller = new AbortController();
    const abortRun = runChildProcess({
      command: 'fake-abort',
      args: [],
      cwd: process.cwd(),
      timeoutMs: 10_000,
      signal: controller.signal,
      spawnImpl: (() => abortHandle.child) as unknown as typeof spawn,
    });
    const abortExpect = expect(abortRun).rejects.toThrow(/aborted/i);
    controller.abort();
    await abortExpect;
    expect(abortHandle.child.killed).toBe(true);

    // Already-aborted signal rejects before spawn
    const spawnSpy = vi.fn();
    await expect(
      runChildProcess({
        command: 'never-spawn',
        args: [],
        cwd: process.cwd(),
        timeoutMs: 1000,
        signal: controller.signal,
        spawnImpl: spawnSpy as unknown as typeof spawn,
      }),
    ).rejects.toThrow(/aborted before spawn/i);
    expect(spawnSpy).not.toHaveBeenCalled();
  });

  it('parses Windows/POSIX process trees and applies evidence-based CPU/output activity decisions', async () => {
    const winSnap = parseWindowsProcessTreeJson(
      JSON.stringify({ rootAlive: true, processCount: 3, totalCpuMs: 1234.567, names: ['node.exe', 'dotnet.exe'] }),
      1000,
    );
    expect(winSnap).toEqual({
      rootAlive: true,
      processCount: 3,
      totalCpuMs: 1234.57,
      activeProcessNames: ['node.exe', 'dotnet.exe'],
      observedAtMs: 1000,
    });
    expect(parseWindowsProcessTreeJson('not-json')).toBeNull();

    const psRaw = [
      '  100     1 00:00:02 node',
      '  101   100 00:01:05 vitest',
      '  102   101 1-00:00:00 worker',
      '  200     1 09:00:00 unrelated',
    ].join('\n');
    const posixSnap = parsePosixPsOutput(psRaw, 100, 2000);
    expect(posixSnap).toEqual({
      rootAlive: true,
      processCount: 3,
      totalCpuMs: (2 + 65 + 86400) * 1000,
      activeProcessNames: ['node', 'vitest', 'worker'],
      observedAtMs: 2000,
    });

    // Recent output extends immediately without sampling OS
    const sampleSpy = vi.fn(async () => null);
    const outProbe = createProcessActivityTimeoutProbe({
      label: 'build',
      softTimeoutMs: 10_000,
      extensionMs: 20_000,
      deltaWaitMs: 0,
      sampleActivity: sampleSpy,
    });
    expect(
      await outProbe({ elapsedMs: 10_000, softTimeoutMs: 10_000, extensionCount: 0, stdoutLength: 10, stderrLength: 0, pid: 100, lastOutputAgeMs: 2_000 }),
    ).toMatchObject({ action: 'extend', extendMs: 20_000 });
    expect(sampleSpy).not.toHaveBeenCalled();

    // Silent process with CPU progress extends
    let cpu = 100;
    const cpuProbe = createProcessActivityTimeoutProbe({
      label: 'test',
      softTimeoutMs: 10_000,
      extensionMs: 15_000,
      deltaWaitMs: 10,
      sampleActivity: async () => {
        cpu += 50;
        return { rootAlive: true, processCount: 2, totalCpuMs: cpu, activeProcessNames: ['node.exe'], observedAtMs: Date.now() };
      },
    });
    expect(
      await cpuProbe({ elapsedMs: 10_000, softTimeoutMs: 10_000, extensionCount: 0, stdoutLength: 0, stderrLength: 0, pid: 100, lastOutputAgeMs: 10_000 }),
    ).toMatchObject({ action: 'extend', reason: expect.stringContaining('cpuDelta=50ms') });

    // Silent process with zero CPU progress stops with truthful diagnostic
    const idleProbe = createProcessActivityTimeoutProbe({
      label: 'test',
      softTimeoutMs: 10_000,
      deltaWaitMs: 10,
      sampleActivity: async () => ({ rootAlive: true, processCount: 1, totalCpuMs: 100, activeProcessNames: ['node.exe'], observedAtMs: Date.now() }),
    });
    expect(
      await idleProbe({ elapsedMs: 10_000, softTimeoutMs: 10_000, extensionCount: 0, stdoutLength: 0, stderrLength: 0, pid: 100, lastOutputAgeMs: 10_000 }),
    ).toMatchObject({ action: 'stop', reason: expect.stringContaining('zero CPU progress') });

    // Dead root process stops
    const deadProbe = createProcessActivityTimeoutProbe({
      label: 'test',
      softTimeoutMs: 10_000,
      deltaWaitMs: 10,
      sampleActivity: async () => ({ rootAlive: false, processCount: 0, totalCpuMs: 0, activeProcessNames: [], observedAtMs: Date.now() }),
    });
    expect(
      await deadProbe({ elapsedMs: 10_000, softTimeoutMs: 10_000, extensionCount: 0, stdoutLength: 0, stderrLength: 0, pid: 100, lastOutputAgeMs: 10_000 }),
    ).toMatchObject({ action: 'stop', reason: expect.stringContaining('no longer alive') });

    // Unavailable activity sampler fails closed
    const unavailProbe = createProcessActivityTimeoutProbe({
      label: 'test',
      softTimeoutMs: 10_000,
      deltaWaitMs: 10,
      sampleActivity: async () => null,
    });
    expect(
      await unavailProbe({ elapsedMs: 10_000, softTimeoutMs: 10_000, extensionCount: 0, stdoutLength: 0, stderrLength: 0, pid: 100, lastOutputAgeMs: 10_000 }),
    ).toMatchObject({ action: 'stop', reason: expect.stringContaining('unavailable') });

    // maxExtensions stops even when active
    const maxProbe = createProcessActivityTimeoutProbe({
      label: 'test',
      softTimeoutMs: 10_000,
      maxExtensions: 2,
      sampleActivity: sampleSpy,
    });
    expect(
      await maxProbe({ elapsedMs: 30_000, softTimeoutMs: 10_000, extensionCount: 2, stdoutLength: 0, stderrLength: 0, pid: 100, lastOutputAgeMs: 1_000 }),
    ).toMatchObject({ action: 'stop', reason: expect.stringContaining('extension limit reached') });
  });

  it('real-OS contract: extends silent CPU-busy Node child and stops silent idle Node child', async () => {
    const busyDecisions: SoftTimeoutDecision[] = [];
    // Sampling the real process tree can take longer than a fixed CPU workload on Windows.
    // Keep the silent child busy until the probe extends it, with an independent safety bound.
    const busyRes = await withTempDir('busy-probe-', (cwd) => runChildProcess({
      command: process.execPath,
      args: ['-e', `
        const { existsSync } = require('node:fs');
        const deadline = Date.now() + 20_000;
        let x = 0;
        while (!existsSync('release')) {
          if (Date.now() > deadline) process.exit(1);
          for (let i = 0; i < 100_000; i++) x = (x + 1) % 1000003;
        }
        console.log('BUSY_DONE:' + x);
      `],
      cwd,
      timeoutMs: 400,
      hardTimeoutMs: 15_000,
      onSoftTimeout: async (ctx) => {
        const probe = createProcessActivityTimeoutProbe({
          label: 'busy-node',
          softTimeoutMs: 400,
          extensionMs: 1_500,
          deltaWaitMs: 500,
          sampleActivity: sampleProcessTreeActivity,
        });
        const d = await probe(ctx);
        busyDecisions.push(d);
        if (d.action === 'extend') fs.writeFileSync(path.join(cwd, 'release'), '');
        return d;
      },
    }));
    expect(busyRes.exitCode).toBe(0);
    expect(busyRes.stdout).toContain('BUSY_DONE:');
    expect(busyDecisions).toContainEqual(expect.objectContaining({ action: 'extend', reason: expect.stringContaining('process tree active') }));

    const idleDecisions: SoftTimeoutDecision[] = [];
    await expect(
      runChildProcess({
        command: process.execPath,
        args: ['-e', 'setTimeout(() => {}, 30000);'],
        cwd: os.tmpdir(),
        timeoutMs: 300,
        hardTimeoutMs: 15_000,
        onSoftTimeout: async (ctx) => {
          const probe = createProcessActivityTimeoutProbe({
            label: 'idle-node',
            softTimeoutMs: 300,
            extensionMs: 500,
            deltaWaitMs: 400,
            sampleActivity: sampleProcessTreeActivity,
          });
          const d = await probe(ctx);
          idleDecisions.push(d);
          return d;
        },
      }),
    ).rejects.toMatchObject({ isTimeout: true, message: expect.stringContaining('zero CPU progress') });
    expect(idleDecisions.some((d) => d.action === 'stop')).toBe(true);
  }, 35_000);
});
