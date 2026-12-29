import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_ADAPTIVE_TIMEOUT_CONFIG,
  DEFAULT_CONFIG,
  loadConfig,
  parseConfig,
  resolveRoleModel,
  resolveSurgeonAdaptiveTimeoutConfig,
} from '../../../src/config.js';
import {
  countSemanticSteps,
  createAdaptiveTimeoutProbe,
  evaluateDeterministicProbe,
  evaluateGrayZoneWithLlm,
  GRAY_ZONE_PROBE_JSON_SCHEMA,
  isTestOrBuildToolCall,
  parseGitShortstatLines,
  type DeterministicProbeVerdict,
  type TimeoutProbeOutcome,
  type TimeoutProbeSnapshot,
} from '../../../src/execution/forge/forge-timeout-probe.js';
import { runChildProcess } from '../../../src/execution/runners/process-runner.js';
import type { CrucibleConfig, RunnerRequest, SoftTimeoutContext } from '../../../src/types.js';
import { cleanupTempDirs } from '../../helpers/git-repo-fixture.js';

const tempDirs: string[] = [];
afterEach(() => cleanupTempDirs(tempDirs));

function makeSnapshot(overrides: Partial<TimeoutProbeSnapshot> = {}): TimeoutProbeSnapshot {
  return {
    elapsedMs: 600_000,
    softTimeoutMs: 600_000,
    hardTimeoutMs: 1_200_000,
    extensionCount: 0,
    maxExtensions: 2,
    silenceMs: 10_000,
    silenceThresholdMs: 120_000,
    dirtyFileCount: 1,
    prevDirtyFileCount: 1,
    diffStatLines: 10,
    prevDiffStatLines: 10,
    completedStepCount: 1,
    prevCompletedStepCount: 1,
    inProgressStepCount: 1,
    isTestOrBuildRunning: false,
    recentTools: ['read_file: src/a.ts'],
    ...overrides,
  };
}

describe('adaptive timeout config & role model resolution', () => {
  it('exposes expected defaults and resolves partial/full configs', () => {
    expect(DEFAULT_ADAPTIVE_TIMEOUT_CONFIG).toEqual({
      enabled: true,
      extensionMs: 300_000,
      maxExtensions: 0,
      silenceThresholdMs: 300_000,
      grayZoneLlm: true,
      llmTimeoutMs: 30_000,
    });
    expect(resolveSurgeonAdaptiveTimeoutConfig()).toEqual(DEFAULT_ADAPTIVE_TIMEOUT_CONFIG);
    expect(resolveSurgeonAdaptiveTimeoutConfig().hardTimeoutMs).toBeUndefined();
    expect(
      resolveSurgeonAdaptiveTimeoutConfig({
        enabled: false,
        extensionMs: 60_000,
        maxExtensions: 0,
        hardTimeoutMs: 240_000,
        silenceThresholdMs: 45_000,
        grayZoneLlm: false,
        llmTimeoutMs: 15_000,
      }),
    ).toEqual({
      enabled: false,
      extensionMs: 60_000,
      maxExtensions: 0,
      hardTimeoutMs: 240_000,
      silenceThresholdMs: 45_000,
      grayZoneLlm: false,
      llmTimeoutMs: 15_000,
    });
  });

  it('parses valid surgeon.adaptiveTimeout via parseConfig/loadConfig and rejects invalid shapes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-at-cfg-'));
    tempDirs.push(dir);
    fs.writeFileSync(
      path.join(dir, 'crucible.config.json'),
      JSON.stringify({
        worker: {
          adaptiveTimeout: {
            enabled: true,
            extensionMs: 180_000,
            maxExtensions: 3,
            hardTimeoutMs: 900_000,
            silenceThresholdMs: 90_000,
            grayZoneLlm: false,
            llmTimeoutMs: 12_000,
          },
        },
      }),
    );
    expect(loadConfig(dir, {}).worker.adaptiveTimeout).toEqual({
      enabled: true,
      extensionMs: 180_000,
      maxExtensions: 3,
      hardTimeoutMs: 900_000,
      silenceThresholdMs: 90_000,
      grayZoneLlm: false,
      llmTimeoutMs: 12_000,
    });

    const invalidCases: Array<[unknown, RegExp]> = [
      [{ worker: { adaptiveTimeout: 'bad' } }, /worker\.adaptiveTimeout must be an object/],
      [{ worker: { adaptiveTimeout: { enabled: 'yes' } } }, /enabled must be a boolean/],
      [{ worker: { adaptiveTimeout: { grayZoneLlm: 1 } } }, /grayZoneLlm must be a boolean/],
      [{ worker: { adaptiveTimeout: { extensionMs: 0 } } }, /extensionMs must be an integer >= 1/],
      [{ worker: { adaptiveTimeout: { maxExtensions: -1 } } }, /maxExtensions must be an integer >= 0/],
      [{ worker: { adaptiveTimeout: { hardTimeoutMs: 1.5 } } }, /hardTimeoutMs must be an integer >= 1/],
      [{ worker: { adaptiveTimeout: { silenceThresholdMs: 0 } } }, /silenceThresholdMs must be an integer >= 1/],
      [{ worker: { adaptiveTimeout: { llmTimeoutMs: -5 } } }, /llmTimeoutMs must be an integer >= 1/],
    ];
    for (const [raw, pattern] of invalidCases) {
      expect(() => parseConfig(raw)).toThrow(pattern);
    }
  });

  it('resolves role models with configured triage and surgeon fallback', () => {
    const withTriage: CrucibleConfig = {
      ...DEFAULT_CONFIG,
      models: {
        quick: { provider: 'agy', model: 'gemini-helium-high', effort: 'high' },
        chat: { provider: 'agy', model: 'gemini-pro-orchestrator-neon-medium', effort: 'medium' },
      },
    };
    expect(resolveRoleModel(withTriage, 'quick')).toEqual({
      provider: 'agy',
      model: 'gemini-helium-high',
      effort: 'high',
    });
    expect(resolveRoleModel(DEFAULT_CONFIG, 'quick')).toEqual(DEFAULT_CONFIG.worker);
  });
});

describe('Stage 1 deterministic timeout probe', () => {
  it.each<{ name: string; overrides: Partial<TimeoutProbeSnapshot>; expected: DeterministicProbeVerdict }>([
    { name: 'STOP when extensionCount >= maxExtensions (>0)', overrides: { extensionCount: 2, maxExtensions: 2, dirtyFileCount: 5 }, expected: 'STOP' },
    { name: 'EXTEND when maxExtensions === 0 (unlimited) even after many extensions', overrides: { extensionCount: 99, maxExtensions: 0, dirtyFileCount: 5, prevDirtyFileCount: 4, silenceMs: 1_000 }, expected: 'EXTEND' },
    { name: 'STOP when maxExtensions === 0 and silence >= threshold', overrides: { extensionCount: 5, maxExtensions: 0, silenceMs: 120_000, silenceThresholdMs: 120_000, dirtyFileCount: 5 }, expected: 'STOP' },
    { name: 'STOP when maxExtensions === 0 and consecutive identical errors occur', overrides: { extensionCount: 5, maxExtensions: 0, dirtyFileCount: 2, recentTools: ['run_command (error): vitest', 'run_command (error): vitest', 'run_command (error): vitest'] }, expected: 'STOP' },
    { name: 'STOP when silenceMs >= silenceThresholdMs', overrides: { silenceMs: 120_000, silenceThresholdMs: 120_000, dirtyFileCount: 5 }, expected: 'STOP' },
    {
      name: 'STOP when zero dirty files, no step progress, no in-progress steps, and no test/build',
      overrides: { dirtyFileCount: 0, prevDirtyFileCount: 0, completedStepCount: 0, prevCompletedStepCount: 0, inProgressStepCount: 0, isTestOrBuildRunning: false },
      expected: 'STOP',
    },
    {
      name: 'STOP on >= 3 consecutive identical error tool entries',
      overrides: {
        dirtyFileCount: 2,
        recentTools: ['read_file: src/a.ts', 'run_command (error): vitest', 'run_command (error): vitest', 'run_command (error): vitest'],
      },
      expected: 'STOP',
    },
    {
      name: 'EXTEND when dirtyFileCount increases and silence < threshold',
      overrides: { dirtyFileCount: 2, prevDirtyFileCount: 1, silenceMs: 5_000 },
      expected: 'EXTEND',
    },
    {
      name: 'EXTEND when diffStatLines increases and silence < threshold',
      overrides: { diffStatLines: 25, prevDiffStatLines: 10, silenceMs: 5_000 },
      expected: 'EXTEND',
    },
    {
      name: 'EXTEND when completedStepCount increases and silence < threshold',
      overrides: { completedStepCount: 2, prevCompletedStepCount: 1, silenceMs: 5_000 },
      expected: 'EXTEND',
    },
    {
      name: 'EXTEND when test/build command is running and silence < threshold',
      overrides: { dirtyFileCount: 0, prevDirtyFileCount: 0, inProgressStepCount: 0, isTestOrBuildRunning: true, silenceMs: 5_000 },
      expected: 'EXTEND',
    },
    {
      name: 'GRAY when dirty exists without new delta and activity is recent',
      overrides: { dirtyFileCount: 1, prevDirtyFileCount: 1, diffStatLines: 10, prevDiffStatLines: 10, completedStepCount: 1, prevCompletedStepCount: 1 },
      expected: 'GRAY',
    },
    {
      name: 'GRAY when filenames contain error-handler.ts (not treated as 3 error calls)',
      overrides: { recentTools: ['read_file: src/error-handler.ts', 'read_file: src/error-handler.ts', 'read_file: src/error-handler.ts'] },
      expected: 'GRAY',
    },
    {
      name: 'GRAY on only 2 consecutive identical error entries',
      overrides: { recentTools: ['run_command (error): vitest', 'run_command (error): vitest'] },
      expected: 'GRAY',
    },
  ])('$name', ({ overrides, expected }) => {
    expect(evaluateDeterministicProbe(makeSnapshot(overrides))).toBe(expected);
  });

  it('parses shortstat, semantic step counts, and test/build tool classification accurately', () => {
    expect(parseGitShortstatLines(' 2 files changed, 14 insertions(+), 3 deletions(-)\n')).toBe(17);
    expect(parseGitShortstatLines(' 1 file changed, 1 insertion(+)')).toBe(1);
    expect(parseGitShortstatLines('')).toBe(0);

    expect(
      countSemanticSteps([
        '- [done] Config parsing',
        '- [completed] Probe core',
        '- [in_progress] Forge wiring',
        '- [pending] Tests',
      ]),
    ).toEqual({ completedStepCount: 2, inProgressStepCount: 1 });

    expect(isTestOrBuildToolCall('run_command', 'npx vitest run tests/a.test.ts')).toBe(true);
    expect(isTestOrBuildToolCall('Bash', 'npm run build:core')).toBe(true);
    expect(isTestOrBuildToolCall('read_file', 'tests/run-timeout-probe.test.ts')).toBe(false);
    expect(isTestOrBuildToolCall('edit_file', 'src/build-helper.ts')).toBe(false);
  });
});

describe('Stage 2 gray-zone LLM probe', () => {
  const cfgWithTriage: CrucibleConfig = {
    ...DEFAULT_CONFIG,
    models: { quick: { provider: 'agy', model: 'gemini-helium-high', effort: 'high' } },
  };

  it('returns EXTEND / STOP from valid triage LLM JSON and passes expected model, effort, and schema', async () => {
    let capturedReq: RunnerRequest | undefined;
    const extendRes = await evaluateGrayZoneWithLlm({
      config: cfgWithTriage,
      snapshot: makeSnapshot(),
      llmTimeoutMs: 500,
      runnerFn: async (req) => {
        capturedReq = req;
        return {
          parsedJson: { decision: 'EXTEND', reason: 'actively editing tests' },
          observedModel: 'gemini-helium-high',
          usage: { inputTokens: 120, cachedInputTokens: 0, outputTokens: 20 },
        };
      },
    });
    expect(capturedReq?.model).toBe('gemini-helium-high');
    expect(capturedReq?.effort).toBe('high');
    expect(capturedReq?.jsonSchema).toEqual(GRAY_ZONE_PROBE_JSON_SCHEMA);
    expect(capturedReq?.timeoutMs).toBe(500);
    expect(extendRes).toMatchObject({ decision: 'EXTEND', reason: 'actively editing tests', fallback: false });

    const stopRes = await evaluateGrayZoneWithLlm({
      config: cfgWithTriage,
      snapshot: makeSnapshot(),
      runnerFn: async () => ({
        parsedJson: { decision: 'STOP', reason: 'stuck repeating grep' },
        observedModel: 'gemini-helium-high',
      }),
    });
    expect(stopRes).toMatchObject({ decision: 'STOP', reason: 'stuck repeating grep', fallback: false });
  });

  it.each<{ name: string; runnerFn: (req: RunnerRequest) => Promise<never | { parsedJson: unknown; observedModel: string | null }> }>([
    { name: 'runner throws error', runnerFn: async () => { throw new Error('boom'); } },
    { name: 'invalid non-object JSON', runnerFn: async () => ({ parsedJson: 'EXTEND', observedModel: null }) },
    { name: 'invalid decision enum', runnerFn: async () => ({ parsedJson: { decision: 'MAYBE', reason: 'unclear' }, observedModel: null }) },
    { name: 'empty reason', runnerFn: async () => ({ parsedJson: { decision: 'EXTEND', reason: '   ' }, observedModel: null }) },
    { name: 'timeout exceeded', runnerFn: () => new Promise(() => { /* intentionally hang */ }) },
  ])('fails safe to STOP on $name', async ({ runnerFn }) => {
    const res = await evaluateGrayZoneWithLlm({
      config: cfgWithTriage,
      snapshot: makeSnapshot(),
      llmTimeoutMs: 25,
      runnerFn,
    });
    expect(res.decision).toBe('STOP');
    expect(res.fallback).toBe(true);
  });
});

describe('createAdaptiveTimeoutProbe orchestration', () => {
  it('skips LLM on Stage 1 EXTEND/STOP, tracks deltas across extensions, and invokes LLM only on GRAY', async () => {
    const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-probe-wt-'));
    const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-probe-brain-'));
    tempDirs.push(wt, brainDir);

    execFileSync('git', ['init'], { cwd: wt });
    execFileSync('git', ['config', 'user.email', 'test@crucible.local'], { cwd: wt });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: wt });
    fs.writeFileSync(path.join(wt, 'README.md'), 'init\n');
    execFileSync('git', ['add', '.'], { cwd: wt });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: wt });

    const logPath = path.join(brainDir, 'conv-probe-1', '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.writeFileSync(
      logPath,
      `${JSON.stringify({
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'update_steps', args: { steps: [{ title: 'Step 1', status: 'in_progress' }] } }],
      })}\n`,
    );

    let nowMs = 1_000_000;
    let lastToolAt = 995_000;
    let llmCalls = 0;
    const outcomes: TimeoutProbeOutcome[] = [];
    const probe = createAdaptiveTimeoutProbe({
      worktreePath: wt,
      config: DEFAULT_CONFIG,
      provider: 'agy',
      adaptiveConfig: { enabled: true, extensionMs: 120_000, maxExtensions: 2, silenceThresholdMs: 60_000, grayZoneLlm: true, llmTimeoutMs: 500 },
      getLastToolActivityAt: () => lastToolAt,
      getRecentTools: () => ['edit_file: src/x.ts'],
      getIsTestOrBuildRunning: () => false,
      getConversationId: () => 'conv-probe-1',
      env: { ...process.env, CRUCIBLE_AGY_BRAIN_DIR: brainDir },
      now: () => nowMs,
      llmRunnerFn: async () => {
        llmCalls += 1;
        return { parsedJson: { decision: 'EXTEND', reason: 'investigating test failure' }, observedModel: 'triage-m' };
      },
      onDecision: (o) => {
        outcomes.push(o);
      },
    });

    const baseCtx = (extensionCount: number): SoftTimeoutContext => ({
      elapsedMs: 300_000 + extensionCount * 120_000,
      softTimeoutMs: 300_000,
      hardTimeoutMs: 540_000,
      extensionCount,
      stdoutLength: 100,
      stderrLength: 0,
    });

    // Extension 0: dirty file created -> Stage 1 EXTEND (0 LLM calls)
    fs.writeFileSync(path.join(wt, 'a.ts'), 'export const A = 1;\n');
    expect(await probe(baseCtx(0))).toMatchObject({ action: 'extend', extendMs: 120_000 });
    expect(llmCalls).toBe(0);

    // Extension 1: no new dirty/diff delta -> Stage 1 GRAY -> Stage 2 LLM called once -> EXTEND
    nowMs += 10_000;
    lastToolAt = nowMs - 2_000;
    expect(await probe(baseCtx(1))).toMatchObject({ action: 'extend', extendMs: 120_000 });
    expect(llmCalls).toBe(1);

    // Extension 2: maxExtensions reached -> Stage 1 STOP (still 1 LLM call total)
    expect(await probe(baseCtx(2))).toMatchObject({ action: 'stop' });
    expect(llmCalls).toBe(1);
    expect(outcomes.map((o) => [o.stage, o.deterministicVerdict, o.decision.action])).toEqual([
      ['deterministic', 'EXTEND', 'extend'],
      ['gray-zone-llm', 'GRAY', 'extend'],
      ['deterministic', 'STOP', 'stop'],
    ]);

    // When grayZoneLlm is false, GRAY fails safe to STOP with 0 LLM calls
    let disabledCalls = 0;
    const noLlmProbe = createAdaptiveTimeoutProbe({
      worktreePath: wt,
      config: DEFAULT_CONFIG,
      provider: 'agy',
      adaptiveConfig: { enabled: true, extensionMs: 60_000, maxExtensions: 2, silenceThresholdMs: 60_000, grayZoneLlm: false },
      getLastToolActivityAt: () => nowMs - 1_000,
      getRecentTools: () => ['read_file: a.ts'],
      collectGitProgress: async () => ({ dirtyFileCount: 1, dirtyFilesSample: ['a.ts'], diffStatLines: 1, diffStatSummary: '1 file' }),
      extractSemanticHandoffFn: () => ({ source: 'none' }),
      llmRunnerFn: async () => {
        disabledCalls += 1;
        return { parsedJson: { decision: 'EXTEND', reason: 'should not run' }, observedModel: 'm' };
      },
      now: () => nowMs,
    });
    // First call sees dirty 0->1 -> EXTEND; second call sees dirty 1->1 -> GRAY -> gray-zone-disabled -> STOP
    expect((await noLlmProbe(baseCtx(0))).action).toBe('extend');
    expect((await noLlmProbe(baseCtx(1))).action).toBe('stop');
    expect(disabledCalls).toBe(0);
  });

  it('resets process-runner inactivity timeout on output chunks while still killing silent hangs', async () => {
    const streaming = await runChildProcess({
      command: process.execPath,
      args: ['-e', "let n=0; const t=setInterval(()=>{ console.log('tick-'+(++n)); if(n>=4){ clearInterval(t); } }, 80);"],
      cwd: process.cwd(),
      timeoutMs: 220,
    });
    expect(streaming.exitCode).toBe(0);
    expect(streaming.stdout).toContain('tick-4');

    await expect(runChildProcess({
      command: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 2000)'],
      cwd: process.cwd(),
      timeoutMs: 150,
    })).rejects.toThrow(/timed out/i);
  });
});
