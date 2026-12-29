import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, loadConfig } from '../../../src/config.js';
import {
  buildDashboardHealthSnapshot,
  classifyStepStatus,
  DEFAULT_FAST_STEP_THRESHOLDS,
  DEFAULT_FULL_STEP_THRESHOLDS,
  resolveStepLatencyThresholds,
  type StepLatencyThresholds,
} from '../../../src/observability/health/dashboard-health.js';
import { withStateDb } from '../../../src/infrastructure/database/state-db.js';
import type { CrucibleConfig, VerifyCommandConfig } from '../../../src/types.js';
import {
  computeCostReport,
  isSkippedVerifyStep,
  readLedgerEntries,
  recordUsageEntry,
  sanitizeVerifySteps,
  type UsageLedgerEntry,
  type VerifyStepDurationEntry,
} from '../../../src/observability/cost/usage-cost.js';
import { verifyWorkspace } from '../../../src/verification/evidence/verifier.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'crucible-verify-skip-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const ok = true;\n', 'utf8');
  return dir;
}

function makeUsageEntry(id: string, verifySteps: VerifyStepDurationEntry[]): UsageLedgerEntry {
  return {
    id,
    kind: 'usage',
    timestamp: '2026-12-01T00:00:00.000Z',
    slug: 'task-a',
    feature: 'feat-a',
    role: 'run',
    provider: 'agy',
    model: 'gemini-pro-orchestrator-neon-xhigh',
    billing: 'subscription',
    rework: false,
    usage: { inputTokens: 1_000, cachedInputTokens: 0, outputTokens: 200 },
    durationMs: 10_000,
    verifySteps,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('verify step skip filtering & configurable health thresholds', () => {
  it('emits skipped: true for tier=full and whenChanged skips in verifyWorkspace, omitting skipped on executed steps', async () => {
    const dir = makeTempDir();
    const okCmd = `node -e "process.exit(0)"`;
    const cfg: CrucibleConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      maxProductionLines: 0,
      verifyCommands: [
        { name: 'fast-run', command: okCmd, tier: 'fast' },
        { name: 'when-skip', command: okCmd, whenChanged: ['**/*.cs'] },
        { name: 'full-skip', command: okCmd, tier: 'full' },
      ],
    };

    const res = await verifyWorkspace(dir, cfg, { tier: 'fast', changedFiles: ['src/app.ts'], disableWriteGuard: true });
    expect(res.passed).toBe(true);

    const fastStep = res.steps.find((s) => s.step === 'fast-run');
    const whenSkip = res.steps.find((s) => s.step === 'when-skip');
    const fullSkip = res.steps.find((s) => s.step === 'full-skip');

    expect(fastStep).toMatchObject({ step: 'fast-run', passed: true });
    expect('skipped' in fastStep!).toBe(false);
    expect(whenSkip).toMatchObject({ step: 'when-skip', passed: true, durationMs: 0, skipped: true });
    expect(fullSkip).toMatchObject({ step: 'full-skip', passed: true, durationMs: 0, skipped: true });
  });

  it('sanitizes verifySteps preserving skipped: true while stripping invalid/false values and round-tripping ledger entries', () => {
    const sanitized = sanitizeVerifySteps([
      { step: 'full-test', durationMs: 0, passed: true, skipped: true },
      { step: 'fast-build', durationMs: 1200.4, passed: true, skipped: false },
      { step: 'weird-skip', durationMs: 500, passed: true, skipped: 'yes' },
      { step: '   ', durationMs: 100, passed: true, skipped: true },
      { step: 'neg', durationMs: -5, passed: true },
      { step: 'bad-pass', durationMs: 100, passed: 'true' },
      null,
    ]);
    expect(sanitized).toEqual([
      { step: 'full-test', durationMs: 0, passed: true, skipped: true },
      { step: 'fast-build', durationMs: 1200, passed: true },
      { step: 'weird-skip', durationMs: 500, passed: true },
    ]);
    expect('skipped' in sanitized![1]!).toBe(false);
    expect('skipped' in sanitized![2]!).toBe(false);
    expect(sanitizeVerifySteps([{ step: 'bad', durationMs: Number.NaN, passed: true }])).toBeUndefined();

    const dir = makeTempDir();
    recordUsageEntry(dir, {
      slug: 'skip-rt',
      feature: 'feat-a',
      role: 'run',
      provider: 'agy',
      model: 'gemini-pro-orchestrator-neon-xhigh',
      usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 50 },
      verifySteps: [
        { step: 'build', durationMs: 400, passed: true, skipped: false },
        { step: 'test', durationMs: 0, passed: true, skipped: true },
      ],
    });
    const entries = readLedgerEntries(dir);
    const saved = entries.find((e) => e.kind === 'usage' && e.slug === 'skip-rt');
    expect(saved?.kind === 'usage' ? saved.verifySteps : []).toEqual([
      { step: 'build', durationMs: 400, passed: true },
      { step: 'test', durationMs: 0, passed: true, skipped: true },
    ]);
  });

  it.each<{ name: string; entry: VerifyStepDurationEntry; expected: boolean }>([
    { name: 'explicit skipped=true (0ms pass)', entry: { step: 's', durationMs: 0, passed: true, skipped: true }, expected: true },
    { name: 'explicit skipped=true (nonzero)', entry: { step: 's', durationMs: 42, passed: false, skipped: true }, expected: true },
    { name: 'explicit skipped=false (0ms pass)', entry: { step: 's', durationMs: 0, passed: true, skipped: false }, expected: false },
    { name: 'legacy 0ms passing step', entry: { step: 's', durationMs: 0, passed: true }, expected: true },
    { name: '0ms failed step is NOT skipped', entry: { step: 's', durationMs: 0, passed: false }, expected: false },
    { name: 'normal passing step', entry: { step: 's', durationMs: 250, passed: true }, expected: false },
  ])('isSkippedVerifyStep($name) -> $expected', ({ entry, expected }) => {
    expect(isSkippedVerifyStep(entry)).toBe(expected);
  });

  it('excludes explicit skipped and legacy 0ms-pass steps while retaining failed 0ms steps in computeCostReport and buildDashboardHealthSnapshot', () => {
    const dir = makeTempDir();
    const entries: UsageLedgerEntry[] = [
      makeUsageEntry('u1', [
        { step: 'test', durationMs: 1_000, passed: true },
        { step: 'only-skipped', durationMs: 0, passed: true, skipped: true },
        { step: 'fast-fail-zero', durationMs: 0, passed: false },
      ]),
      makeUsageEntry('u2', [
        { step: 'test', durationMs: 0, passed: true, skipped: true },
        { step: 'only-skipped', durationMs: 0, passed: true },
      ]),
      makeUsageEntry('u3', [
        { step: 'test', durationMs: 0, passed: true }, // legacy skip
        { step: 'fast-fail-zero', durationMs: 1_000, passed: true },
      ]),
      makeUsageEntry('u4', [
        { step: 'test', durationMs: 3_000, passed: false },
      ]),
    ];

    withStateDb(dir, (db) => {
      db.insertLedgerEntries(entries);
    });

    const costRep = computeCostReport(dir, { config: DEFAULT_CONFIG, entries, usdToJpy: 100 });
    expect(costRep.verifyStepBreakdown.map((s) => s.step)).toEqual(['test', 'fast-fail-zero']);
    expect(costRep.verifyStepBreakdown.find((s) => s.step === 'test')).toMatchObject({
      step: 'test', runs: 2, failures: 1, totalDurationMs: 4_000, avgDurationMs: 2_000, maxDurationMs: 3_000,
    });
    expect(costRep.verifyStepBreakdown.find((s) => s.step === 'fast-fail-zero')).toMatchObject({
      step: 'fast-fail-zero', runs: 2, failures: 1, totalDurationMs: 1_000, avgDurationMs: 500, maxDurationMs: 1_000,
    });

    const healthSnap = buildDashboardHealthSnapshot(dir, { config: DEFAULT_CONFIG });
    expect(healthSnap.verification.steps.map((s) => s.step)).toEqual(['test', 'fast-fail-zero']);
    expect(healthSnap.verification.steps.find((s) => s.step === 'test')).toMatchObject({
      step: 'test', runs: 2, failures: 1, failureRatePct: 50, totalDurationMs: 4_000, avgDurationMs: 2_000, maxDurationMs: 3_000, status: 'error',
    });
    expect(healthSnap.verification.steps.find((s) => s.step === 'fast-fail-zero')).toMatchObject({
      step: 'fast-fail-zero', runs: 2, failures: 1, failureRatePct: 50, totalDurationMs: 1_000, avgDurationMs: 500, status: 'error',
    });
  });

  it('validates verifyCommands[].warnMs and errorMs in loadConfig', () => {
    const dir = makeTempDir();
    const cfgPath = path.join(dir, 'crucible.config.json');

    const validCmds: VerifyCommandConfig[] = [
      { name: 'plain', command: 'echo 1' },
      { name: 'warn-only', command: 'echo 2', warnMs: 45_000 },
      { name: 'error-only', command: 'echo 3', errorMs: 90_000 },
      { name: 'equal-bounds', command: 'echo 4', warnMs: 60_000, errorMs: 60_000 },
      { name: 'ordered-bounds', command: 'echo 5', tier: 'full', warnMs: 150_000, errorMs: 400_000 },
    ];
    fs.writeFileSync(cfgPath, JSON.stringify({ verifyCommands: validCmds }));
    const loaded = loadConfig(dir);
    expect(loaded.verifyCommands).toEqual(validCmds);

    const invalidPayloads: unknown[] = [
      { verifyCommands: [{ name: 'a', command: 'echo', warnMs: 0 }] },
      { verifyCommands: [{ name: 'a', command: 'echo', errorMs: 0 }] },
      { verifyCommands: [{ name: 'a', command: 'echo', warnMs: -100 }] },
      { verifyCommands: [{ name: 'a', command: 'echo', errorMs: -1 }] },
      { verifyCommands: [{ name: 'a', command: 'echo', warnMs: 10.5 }] },
      { verifyCommands: [{ name: 'a', command: 'echo', errorMs: 10.5 }] },
      { verifyCommands: [{ name: 'a', command: 'echo', warnMs: '1000' }] },
      { verifyCommands: [{ name: 'a', command: 'echo', errorMs: null }] },
      { verifyCommands: [{ name: 'a', command: 'echo', warnMs: 120_001, errorMs: 120_000 }] },
    ];
    for (const payload of invalidPayloads) {
      fs.writeFileSync(cfgPath, JSON.stringify(payload));
      expect(() => loadConfig(dir)).toThrow();
    }
  });

  it.each<{
    label: string;
    step: string;
    commands?: VerifyCommandConfig[];
    expected: StepLatencyThresholds;
  }>([
    { label: 'no commands (fallback)', step: 'test', expected: DEFAULT_FAST_STEP_THRESHOLDS },
    { label: 'fast tier default', step: 'build', commands: [{ name: 'build', command: 'npm run build', tier: 'fast' }], expected: DEFAULT_FAST_STEP_THRESHOLDS },
    { label: 'unspecified tier default', step: 'lint', commands: [{ name: 'lint', command: 'npm run lint' }], expected: DEFAULT_FAST_STEP_THRESHOLDS },
    { label: 'full tier default', step: 'test', commands: [{ name: 'test', command: 'npm test', tier: 'full' }], expected: DEFAULT_FULL_STEP_THRESHOLDS },
    { label: 'explicit both override', step: 'test', commands: [{ name: 'test', command: 'npm test', tier: 'full', warnMs: 200_000, errorMs: 500_000 }], expected: { warnMs: 200_000, errorMs: 500_000 } },
    { label: 'warnMs only on full', step: 'test', commands: [{ name: 'test', command: 'npm test', tier: 'full', warnMs: 180_000 }], expected: { warnMs: 180_000, errorMs: 300_000 } },
    { label: 'warnMs above tier errorMs clamps errorMs', step: 'build', commands: [{ name: 'build', command: 'npm run build', tier: 'fast', warnMs: 150_000 }], expected: { warnMs: 150_000, errorMs: 150_000 } },
    { label: 'errorMs below tier warnMs clamps warnMs', step: 'test', commands: [{ name: 'test', command: 'npm test', tier: 'full', errorMs: 90_000 }], expected: { warnMs: 90_000, errorMs: 90_000 } },
  ])('resolveStepLatencyThresholds($label)', ({ step, commands, expected }) => {
    expect(resolveStepLatencyThresholds(step, commands)).toEqual(expected);
  });

  it.each<{
    avgMs: number;
    failPct: number;
    runs: number;
    thresholds: StepLatencyThresholds;
    expected: 'ok' | 'warn' | 'error';
  }>([
    { avgMs: 29_999, failPct: 0, runs: 3, thresholds: DEFAULT_FAST_STEP_THRESHOLDS, expected: 'ok' },
    { avgMs: 30_000, failPct: 0, runs: 1, thresholds: DEFAULT_FAST_STEP_THRESHOLDS, expected: 'warn' },
    { avgMs: 120_000, failPct: 0, runs: 1, thresholds: DEFAULT_FAST_STEP_THRESHOLDS, expected: 'error' },
    { avgMs: 119_999, failPct: 0, runs: 1, thresholds: DEFAULT_FULL_STEP_THRESHOLDS, expected: 'ok' },
    { avgMs: 120_000, failPct: 0, runs: 1, thresholds: DEFAULT_FULL_STEP_THRESHOLDS, expected: 'warn' },
    { avgMs: 300_000, failPct: 0, runs: 1, thresholds: DEFAULT_FULL_STEP_THRESHOLDS, expected: 'error' },
    { avgMs: 1_000, failPct: 100, runs: 1, thresholds: DEFAULT_FAST_STEP_THRESHOLDS, expected: 'ok' },
    { avgMs: 1_000, failPct: 25, runs: 4, thresholds: DEFAULT_FAST_STEP_THRESHOLDS, expected: 'warn' },
    { avgMs: 1_000, failPct: 50, runs: 2, thresholds: DEFAULT_FAST_STEP_THRESHOLDS, expected: 'error' },
  ])('classifyStepStatus($avgMs, $failPct, $runs) -> $expected', ({ avgMs, failPct, runs, thresholds, expected }) => {
    expect(classifyStepStatus(avgMs, failPct, runs, thresholds)).toBe(expected);
  });

  it('applies tier-aware defaults and custom warnMs/errorMs overrides end-to-end in buildDashboardHealthSnapshot', () => {
    const dir = makeTempDir();
    const cfg: CrucibleConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      verifyCommands: [
        { name: 'build', command: 'npm run build', tier: 'fast' }, // 30s / 120s
        { name: 'test', command: 'npm test', tier: 'full' }, // 120s / 300s
        { name: 'e2e', command: 'npm run e2e', tier: 'full', warnMs: 250_000, errorMs: 600_000 },
      ],
    };

    withStateDb(dir, (db) => {
      db.insertLedgerEntries([
        makeUsageEntry('u-lat', [
          { step: 'build', durationMs: 35_000, passed: true }, // warn (>30s fast)
          { step: 'test', durationMs: 110_000, passed: true }, // ok (<120s full)
          { step: 'e2e', durationMs: 260_000, passed: true }, // warn (>=250s custom, <600s custom)
          { step: 'fallback-step', durationMs: 120_000, passed: true }, // error (>=120s fallback)
        ]),
      ]);
    });

    const snap = buildDashboardHealthSnapshot(dir, { config: cfg });
    const statusOf = (name: string) => snap.verification.steps.find((s) => s.step === name)?.status;
    expect(statusOf('build')).toBe('warn');
    expect(statusOf('test')).toBe('ok');
    expect(statusOf('e2e')).toBe('warn');
    expect(statusOf('fallback-step')).toBe('error');
  });
});
