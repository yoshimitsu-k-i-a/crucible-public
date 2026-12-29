import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  formatForgeDigest,
  getForgeLogRelPath,
  MAX_FORGE_DIGEST_LINES,
  runForgeTask,
} from '../../../src/execution/forge/forge.js';
import {
  collectCrossCommitDrift,
  DEFAULT_PLATEAU_LOC_RATIO,
  DEFAULT_PLATEAU_RESUME_COUNT,
  DEFAULT_PLATEAU_VERIFY_ATTEMPTS,
  detectCrossCommitDrift,
  detectPlateauSignals,
  parseTaskLocCapMetrics,
  type AcceptedCommitDriftSample,
  type CrossCommitDriftSignalKind,
  type PlateauDetectionInput,
  type PlateauSignalKind,
} from '../../../src/execution/forge/pivot-engine.js';
import { withStateDb } from '../../../src/infrastructure/database/state-db.js';
import {
  buildOverviewData,
  formatOverviewMarkdownFromData,
  formatOverviewStructuralHealthLines,
  MAX_OVERVIEW_LINES,
  renderOverviewMarkdown,
  writeTaskStatus,
} from '../../../src/infrastructure/database/state-snapshot.js';
import type { TrialRecord, VerificationResult, VerifyStepResult } from '../../../src/types.js';
import { runGit, startWorktree } from '../../../src/execution/worktree/worktree.js';
import { cleanupTempDirs, createForgeTempRepoFactory } from '../../helpers/git-repo-fixture.js';

const tempDirs: string[] = [];
const forgeRepoFactory = createForgeTempRepoFactory();
const createTempGitRepo = () => forgeRepoFactory.createTempGitRepo(tempDirs);

afterEach(() => cleanupTempDirs(tempDirs));
afterAll(() => forgeRepoFactory.dispose());

function makeVerification(overrides: Partial<VerificationResult> = {}): VerificationResult {
  return {
    targetDir: '/tmp/wt',
    passed: true,
    productionFiles: 2,
    productionLines: 100,
    maxProductionLines: 0,
    steps: [{ step: 'test', passed: true, durationMs: 10, detail: 'ok' }],
    ...overrides,
  };
}

function makeTrial(overrides: Partial<TrialRecord> = {}): TrialRecord {
  return {
    schemaVersion: 'crucible-task-review-v1',
    slug: 'sample-task',
    specPath: 'specs/sample-task.md',
    baseRef: 'main',
    baseCommitSha: 'abcdef1',
    candidateCommitSha: '1234567',
    mergedCommitSha: null,
    mode: 'both',
    roundCount: 1,
    deterministicPassed: true,
    overallRecommendation: 'APPROVE',
    canMerge: true,
    postMergeRegression: false,
    pendingEvaluators: [],
    evaluatorResults: [],
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T00:00:00.000Z',
    ...overrides,
  };
}

describe('parseTaskLocCapMetrics', () => {
  const cases: Array<{
    name: string;
    verification: VerificationResult | null | undefined;
    expected: { netLines: number; maxLines: number; exceeded: boolean } | null;
  }> = [
    { name: 'null verification', verification: null, expected: null },
    { name: 'missing step', verification: makeVerification(), expected: null },
    {
      name: 'unparseable detail',
      verification: makeVerification({
        steps: [{ step: 'task-loc-cap', passed: true, durationMs: 1, detail: 'no numbers here' }],
      }),
      expected: null,
    },
    {
      name: 'passing task-loc-cap detail',
      verification: makeVerification({
        steps: [{ step: 'task-loc-cap', passed: true, durationMs: 1, detail: 'Task net production LOC 420/1000 (base main).' }],
      }),
      expected: { netLines: 420, maxLines: 1000, exceeded: false },
    },
    {
      name: 'failed task-loc-cap detail',
      verification: makeVerification({
        passed: false,
        steps: [{ step: 'task-loc-cap', passed: false, durationMs: 1, detail: 'Task net LOC ceiling exceeded: 1050 > 1000 (base main).' }],
      }),
      expected: { netLines: 1050, maxLines: 1000, exceeded: true },
    },
    {
      name: 'failed step overrides numeric ratio',
      verification: makeVerification({
        passed: false,
        steps: [{ step: 'task-loc-cap', passed: false, durationMs: 1, detail: 'Task net production LOC 800/1000 (base main).' }],
      }),
      expected: { netLines: 800, maxLines: 1000, exceeded: true },
    },
  ];

  it.each(cases)('$name', ({ verification, expected }) => {
    expect(parseTaskLocCapMetrics(verification)).toEqual(expected);
  });
});

describe('detectPlateauSignals', () => {
  it('exports expected default thresholds', () => {
    expect(DEFAULT_PLATEAU_VERIFY_ATTEMPTS).toBe(2);
    expect(DEFAULT_PLATEAU_RESUME_COUNT).toBe(2);
    expect(DEFAULT_PLATEAU_LOC_RATIO).toBe(0.85);
  });

  it('never triggers when verifyPassed is true and blind is absent or accepted, even with high resume/LOC/breaker', () => {
    const base: PlateauDetectionInput = {
      slug: 'passing-task',
      verifyPassed: true,
      verifyAttempts: 5,
      resumeCount: 4,
      lastExitReason: 'breaker',
      taskNetLines: 1500,
      maxTaskNetLines: 1000,
      verification: makeVerification({
        passed: true,
        steps: [{ step: 'task-loc-cap', passed: true, durationMs: 1, detail: 'Task net production LOC 950/1000 (base main).' }],
      }),
    };
    expect(detectPlateauSignals(base)).toEqual({ triggered: false, signals: [] });
    expect(detectPlateauSignals({ ...base, trial: makeTrial({ canMerge: true, roundCount: 3 }) })).toEqual({
      triggered: false,
      signals: [],
    });
  });

  it('does not trigger on failing runs below all thresholds', () => {
    const res = detectPlateauSignals({
      slug: 'early-fail',
      verifyPassed: false,
      verifyAttempts: 1,
      resumeCount: 1,
      lastExitReason: 'verify_failed',
      verification: makeVerification({
        passed: false,
        steps: [
          { step: 'task-loc-cap', passed: true, durationMs: 1, detail: 'Task net production LOC 500/1000 (base main).' },
          { step: 'test', passed: false, durationMs: 5, detail: '1 failing test' },
        ],
      }),
      trial: makeTrial({ canMerge: false, overallRecommendation: 'FIX', roundCount: 1 }),
    });
    expect(res).toEqual({ triggered: false, signals: [] });
  });

  const triggerCases: Array<{
    name: string;
    input: PlateauDetectionInput;
    expectedKinds: PlateauSignalKind[];
  }> = [
    {
      name: 'verify_streak on >= 2 consecutive verify failures',
      input: { slug: 't-verify', verifyPassed: false, verifyAttempts: 2 },
      expectedKinds: ['verify_streak'],
    },
    {
      name: 'resume_breaker on lastExitReason === breaker',
      input: { slug: 't-breaker', verifyPassed: false, verifyAttempts: 1, lastExitReason: 'breaker', resumeCount: 1 },
      expectedKinds: ['resume_breaker'],
    },
    {
      name: 'resume_breaker on resumeCount >= 2',
      input: { slug: 't-resume', verifyPassed: false, verifyAttempts: 1, resumeCount: 2 },
      expectedKinds: ['resume_breaker'],
    },
    {
      name: 'loc_bloat via failed task-loc-cap step',
      input: {
        slug: 't-loc-fail',
        verifyPassed: false,
        verifyAttempts: 1,
        verification: makeVerification({
          passed: false,
          steps: [{ step: 'task-loc-cap', passed: false, durationMs: 1, detail: 'Task net LOC ceiling exceeded: 1100 > 1000 (base main).' }],
        }),
      },
      expectedKinds: ['loc_bloat'],
    },
    {
      name: 'loc_bloat via >= 85% ratio on failed verify',
      input: {
        slug: 't-loc-ratio',
        verifyPassed: false,
        verifyAttempts: 1,
        verification: makeVerification({
          passed: false,
          steps: [{ step: 'task-loc-cap', passed: true, durationMs: 1, detail: 'Task net production LOC 850/1000 (base main).' }],
        }),
      },
      expectedKinds: ['loc_bloat'],
    },
    {
      name: 'loc_bloat via explicit taskNetLines / maxTaskNetLines',
      input: {
        slug: 't-loc-explicit',
        verifyPassed: false,
        verifyAttempts: 1,
        taskNetLines: 900,
        maxTaskNetLines: 1000,
      },
      expectedKinds: ['loc_bloat'],
    },
    {
      name: 'loc_bloat via maxTaskNetLines fallback to verification step',
      input: {
        slug: 't-loc-fallback',
        verifyPassed: false,
        verifyAttempts: 1,
        maxTaskNetLines: 1000,
        verification: makeVerification({
          passed: false,
          steps: [{ step: 'task-loc-cap', passed: true, durationMs: 1, detail: 'Task net production LOC 860/1000 (base main).' }],
        }),
      },
      expectedKinds: ['loc_bloat'],
    },
    {
      name: 'loc_bloat on blind failure even when verifyPassed is true',
      input: {
        slug: 't-loc-blind',
        verifyPassed: true,
        verifyAttempts: 0,
        taskNetLines: 900,
        maxTaskNetLines: 1000,
        trial: makeTrial({ canMerge: false, overallRecommendation: 'FIX', roundCount: 1 }),
      },
      expectedKinds: ['loc_bloat'],
    },
    {
      name: 'blind_blocked on DISCARD verdict',
      input: {
        slug: 't-blind-discard',
        verifyPassed: true,
        verifyAttempts: 0,
        trial: makeTrial({ canMerge: false, overallRecommendation: 'CANCEL', roundCount: 1 }),
      },
      expectedKinds: ['blind_blocked'],
    },
    {
      name: 'blind_blocked on roundCount >= 2',
      input: {
        slug: 't-blind-rounds',
        verifyPassed: true,
        verifyAttempts: 0,
        trial: makeTrial({ canMerge: false, overallRecommendation: 'FIX', roundCount: 2 }),
      },
      expectedKinds: ['blind_blocked'],
    },
  ];

  it.each(triggerCases)('$name', ({ input, expectedKinds }) => {
    const res = detectPlateauSignals(input);
    expect(res.triggered).toBe(true);
    expect(res.signals.map((s) => s.kind)).toEqual(expectedKinds);
    expect(res.suggestedReason).toBeTruthy();
    expect(res.suggestedCommand).toBe(`crucible pivot ${input.slug} --reason "${res.suggestedReason}"`);
  });

  it('combines multiple signals into a bounded, shell-safe single-line reason and validates slug', () => {
    const res = detectPlateauSignals({
      slug: 'multi-signal',
      verifyPassed: false,
      verifyAttempts: 3,
      resumeCount: 2,
      lastExitReason: 'breaker',
      taskNetLines: 1200,
      maxTaskNetLines: 1000,
      trial: makeTrial({ canMerge: false, overallRecommendation: 'CANCEL', roundCount: 2 }),
    });
    expect(res.triggered).toBe(true);
    expect(res.signals.map((s) => s.kind)).toEqual([
      'verify_streak',
      'resume_breaker',
      'loc_bloat',
      'blind_blocked',
    ]);
    expect(res.suggestedReason).toBeDefined();
    expect(Array.from(res.suggestedReason!).length).toBeLessThanOrEqual(120);
    expect(res.suggestedReason).not.toMatch(/["\r\n]/);
    expect(res.suggestedCommand).toBe(`crucible pivot multi-signal --reason "${res.suggestedReason}"`);

    expect(() =>
      detectPlateauSignals({ slug: '../bad-slug', verifyPassed: false, verifyAttempts: 2 }),
    ).toThrow();
  });
});

describe('formatForgeDigest plateau integration', () => {
  it('stays byte-for-byte identical when plateau is absent, untriggered, or task canAccept', () => {
    const failingVerification = makeVerification({
      passed: false,
      steps: [{ step: 'test', passed: false, durationMs: 5, detail: 'failed assertion' }],
    });
    const base = formatForgeDigest(null, 'summary', failingVerification, 'task-a', 'abc1234');
    expect(formatForgeDigest(null, 'summary', failingVerification, 'task-a', 'abc1234', 4, undefined, undefined, 'docs/trials', null, null, null, null, null, null)).toBe(base);
    expect(
      formatForgeDigest(null, 'summary', failingVerification, 'task-a', 'abc1234', 4, undefined, undefined, 'docs/trials', null, null, null, null, null, {
        triggered: false,
        signals: [],
      }),
    ).toBe(base);

    const passingVerification = makeVerification({ passed: true });
    const passBase = formatForgeDigest(null, 'ok', passingVerification, 'task-a', 'abc1234');
    expect(
      formatForgeDigest(null, 'ok', passingVerification, 'task-a', 'abc1234', 4, undefined, undefined, 'docs/trials', null, null, null, null, null, {
        triggered: true,
        signals: [{ kind: 'verify_streak', summary: 'stale' }],
        suggestedReason: 'stale',
        suggestedCommand: 'crucible pivot task-a --reason "stale"',
      }),
    ).toBe(passBase);
  });

  it('renders compact Plateau and Next lines within MAX_FORGE_DIGEST_LINES when triggered', () => {
    const failedSteps: VerifyStepResult[] = Array.from({ length: 4 }, (_, i) => ({
      step: `check-${i}`,
      passed: false,
      durationMs: 2,
      detail: `failure detail ${i}`,
    }));
    const verification = makeVerification({ passed: false, steps: failedSteps });
    const plateau = detectPlateauSignals({
      slug: 'digest-plateau',
      verifyPassed: false,
      verifyAttempts: 2,
      taskNetLines: 950,
      maxTaskNetLines: 1000,
    });
    const digest = formatForgeDigest(
      null,
      'stuck summary',
      verification,
      'digest-plateau',
      'abcdef123',
      4,
      'API換算 ¥10 (1,000 tok)',
      { complexity: 'standard', model: 'gemini-pro-orchestrator-neon-xhigh', provider: 'agy' },
      'docs/trials',
      null,
      null,
      'scope warning',
      null,
      'spec lint notice',
      plateau,
    );
    const lines = digest.split(/\r?\n/);
    expect(lines.length).toBeLessThanOrEqual(MAX_FORGE_DIGEST_LINES);
    expect(lines.some((l) => l.startsWith('Plateau: '))).toBe(true);
    expect(lines.find((l) => l.startsWith('Next: '))).toContain(plateau.suggestedCommand!);
    expect(digest).toContain('crucible discard digest-plateau');
  });
});

describe('overview VERIFY_FAILED action items', () => {
  it('renders crucible pivot guidance for breaker and verifyAttempts >= 2 while preserving existing substrings', async () => {
    const { repo } = await createTempGitRepo();
    await startWorktree({ repoRoot: repo, slug: 'breaker-overview', initSpec: true });
    await startWorktree({ repoRoot: repo, slug: 'streak-overview', initSpec: true });
    writeTaskStatus(repo, {
      slug: 'breaker-overview',
      phase: 'VERIFY_FAILED',
      headSha: 'abc1234',
      verifiedSha: null,
      verifyPassed: false,
      verifyAttempts: 1,
      resumeCount: 2,
      lastExitReason: 'breaker',
      lastLogPath: '.crucible-runtime/forge-logs/breaker-overview.log',
      note: 'breaker tripped',
      updatedAt: '2026-12-16T00:00:00.000Z',
    });
    writeTaskStatus(repo, {
      slug: 'streak-overview',
      phase: 'VERIFY_FAILED',
      headSha: 'def5678',
      verifiedSha: null,
      verifyPassed: false,
      verifyAttempts: 2,
      lastExitReason: 'verify_failed',
      note: 'verify failed 2x',
      updatedAt: '2026-12-16T00:01:00.000Z',
    });

    const data = buildOverviewData(repo);
    const md = formatOverviewMarkdownFromData(data);
    expect(md.split(/\r?\n/).length).toBeLessThanOrEqual(MAX_OVERVIEW_LINES);

    const breakerText = data.actionItems.find((a) => a.slug === 'breaker-overview')?.text ?? '';
    expect(breakerText).toContain('`forge-resume` サーキットブレーカー発動');
    expect(breakerText).toContain('specs/breaker-overview.md');
    expect(breakerText).toContain('crucible pivot breaker-overview --reason "..."');
    expect(breakerText).toContain('crucible discard breaker-overview --reason "..."');

    const streakText = data.actionItems.find((a) => a.slug === 'streak-overview')?.text ?? '';
    expect(streakText).toContain('検証失敗が 2 回連続');
    expect(streakText).toContain('crucible pivot streak-overview --reason "..."');
    expect(streakText).toContain('crucible consult "..." --slug streak-overview');
    expect(streakText).toContain('`discard`');
    expect(streakText).toContain('`blind`');
  });
});

describe('runForgeTask plateau detection integration', () => {
  it('attaches plateau result, records pivot_plateau_detected event, and renders digest without auto-pivoting or discarding', async () => {
    const { repo, config } = await createTempGitRepo();
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'stuck-calc.md'), '# Stuck Calc\nImplement `square(n)` returning `n * n`.\n');

    let attempts = 0;
    const res = await runForgeTask({
      repoRoot: repo,
      slug: 'stuck-calc',
      config,
      maxFixes: 1,
      progressMode: 'quiet',
      surgeonFn: async (req) => {
        attempts += 1;
        fs.writeFileSync(
          path.join(req.worktreePath, 'src', 'calc.ts'),
          `export function square(n: number): number { return n + ${attempts}; }\n`,
        );
        return { summary: `Attempt ${attempts}`, filesTouched: ['src/calc.ts'], conversationId: 'conv-stuck' };
      },
    });

    expect(attempts).toBe(2);
    expect(res.verification.passed).toBe(false);
    expect(res.canMerge).toBe(false);
    expect(res.plateau?.triggered).toBe(true);
    expect(res.plateau?.signals.map((s) => s.kind)).toContain('verify_streak');
    expect(res.digest).toContain('Plateau: ');
    expect(res.digest).toContain('crucible pivot stuck-calc --reason "');

    const events = withStateDb(repo, (db) => db.listTaskEvents({ slug: 'stuck-calc' }));
    const plateauEvents = events.filter((e) => e.eventType === 'pivot_plateau_detected');
    expect(plateauEvents).toHaveLength(1);
    expect(plateauEvents[0]?.detail).toContain('verify_streak');
    expect(plateauEvents[0]?.detail).toContain('crucible pivot stuck-calc');

    const logContent = fs.readFileSync(path.join(repo, getForgeLogRelPath('stuck-calc')), 'utf8');
    expect(logContent).toContain('[plateau]');

    expect(fs.existsSync(res.worktreePath)).toBe(true);
    expect(fs.existsSync(path.join(repo, '.crucible-runtime', 'pivots'))).toBe(false);
    expect(fs.existsSync(path.join(repo, '.crucible-runtime', 'discuss'))).toBe(false);
  });
});

describe('cross-commit passing-task drift detection and overview Structural Health band', () => {
  const mkCommit = (idx: number, files: Array<{ filePath: string; addedLines: number; deletedLines: number; isProduction?: boolean }>): AcceptedCommitDriftSample => ({
    commitSha: `sha-${idx}`,
    slug: `task-${idx}`,
    date: '2026-12-21',
    files,
  });

  it.each<{
    name: string;
    commits: AcceptedCommitDriftSample[];
    expectedTriggered: boolean;
    expectedKinds: CrossCommitDriftSignalKind[];
  }>([
    {
      name: 'empty history stays quiet',
      commits: [],
      expectedTriggered: false,
      expectedKinds: [],
    },
    {
      name: 'healthy balanced sequence stays quiet',
      commits: [
        mkCommit(1, [{ filePath: 'src/a.ts', addedLines: 20, deletedLines: 25 }]),
        mkCommit(2, [{ filePath: 'src/b.ts', addedLines: 30, deletedLines: 10 }]),
        mkCommit(3, [{ filePath: 'src/c.ts', addedLines: 15, deletedLines: 20 }]),
        mkCommit(4, [{ filePath: 'src/d.ts', addedLines: 10, deletedLines: 10 }]),
      ],
      expectedTriggered: false,
      expectedKinds: [],
    },
    {
      name: 'subtractive retirement touching the same hub 3x stays quiet',
      commits: [
        mkCommit(1, [{ filePath: 'src/types.ts', addedLines: 5, deletedLines: 80 }]),
        mkCommit(2, [{ filePath: 'src/types.ts', addedLines: 10, deletedLines: 40 }]),
        mkCommit(3, [{ filePath: 'src/types.ts', addedLines: 12, deletedLines: 5 }]),
      ],
      expectedTriggered: false,
      expectedKinds: [],
    },
    {
      name: 'triggers hub_churn on 3+ non-subtractive touches to same file',
      commits: [
        mkCommit(1, [{ filePath: 'src/feature.ts', addedLines: 20, deletedLines: 5 }]),
        mkCommit(2, [{ filePath: 'src/leaf.ts', addedLines: 10, deletedLines: 15 }]),
        mkCommit(3, [{ filePath: 'src/feature.ts', addedLines: 15, deletedLines: 2 }]),
        mkCommit(4, [{ filePath: 'src/feature.ts', addedLines: 10, deletedLines: 3 }]),
      ],
      expectedTriggered: true,
      expectedKinds: ['hub_churn'],
    },
    {
      name: 'triggers additive_streak on 5 consecutive net-additive accepts',
      commits: [
        mkCommit(1, [{ filePath: 'src/f1.ts', addedLines: 20, deletedLines: 0 }]),
        mkCommit(2, [{ filePath: 'src/f2.ts', addedLines: 20, deletedLines: 0 }]),
        mkCommit(3, [{ filePath: 'src/f3.ts', addedLines: 20, deletedLines: 0 }]),
        mkCommit(4, [{ filePath: 'src/f4.ts', addedLines: 20, deletedLines: 0 }]),
        mkCommit(5, [{ filePath: 'src/f5.ts', addedLines: 20, deletedLines: 0 }]),
      ],
      expectedTriggered: true,
      expectedKinds: ['additive_streak'],
    },
    {
      name: 'triggers hotspot_hit_rate when >= 50% of >= 3 accepts touch hotspots additively',
      commits: [
        mkCommit(1, [{ filePath: 'src/types.ts', addedLines: 10, deletedLines: 2 }]),
        mkCommit(2, [{ filePath: 'src/leaf.ts', addedLines: 10, deletedLines: 15 }]),
        mkCommit(3, [{ filePath: 'src/config.ts', addedLines: 15, deletedLines: 1 }]),
        mkCommit(4, [{ filePath: 'src/leaf2.ts', addedLines: 5, deletedLines: 10 }]),
      ],
      expectedTriggered: true,
      expectedKinds: ['hotspot_hit_rate'],
    },
    {
      name: 'combines hub_churn, additive_streak, and hotspot_hit_rate',
      commits: [
        mkCommit(1, [{ filePath: 'src/types.ts', addedLines: 15, deletedLines: 0 }]),
        mkCommit(2, [{ filePath: 'src/types.ts', addedLines: 12, deletedLines: 0 }]),
        mkCommit(3, [{ filePath: 'src/types.ts', addedLines: 10, deletedLines: 0 }]),
        mkCommit(4, [{ filePath: 'src/config.ts', addedLines: 8, deletedLines: 0 }]),
        mkCommit(5, [{ filePath: 'src/leaf.ts', addedLines: 6, deletedLines: 0 }]),
      ],
      expectedTriggered: true,
      expectedKinds: ['hub_churn', 'additive_streak', 'hotspot_hit_rate'],
    },
  ])('detectCrossCommitDrift: $name', ({ commits, expectedTriggered, expectedKinds }) => {
    const res = detectCrossCommitDrift({ commits });
    expect(res.triggered).toBe(expectedTriggered);
    expect(res.signals.map((s) => s.kind)).toEqual(expectedKinds);
  });

  it('surfaces cross-commit drift inside detectPlateauSignals even when verifyPassed is true', () => {
    const healthy = detectPlateauSignals({
      slug: 'healthy-pass',
      verifyPassed: true,
      verifyAttempts: 1,
      recentAccepts: [mkCommit(1, [{ filePath: 'src/leaf.ts', addedLines: 5, deletedLines: 10 }])],
    });
    expect(healthy).toEqual({ triggered: false, signals: [] });

    const drifting = detectPlateauSignals({
      slug: 'drifting-pass',
      verifyPassed: true,
      verifyAttempts: 1,
      recentAccepts: [
        mkCommit(1, [{ filePath: 'src/types.ts', addedLines: 15, deletedLines: 0 }]),
        mkCommit(2, [{ filePath: 'src/types.ts', addedLines: 15, deletedLines: 0 }]),
        mkCommit(3, [{ filePath: 'src/types.ts', addedLines: 15, deletedLines: 0 }]),
      ],
    });
    expect(drifting.triggered).toBe(true);
    expect(drifting.signals.map((s) => s.kind)).toEqual(['hub_churn', 'hotspot_hit_rate']);
    expect(drifting.drift?.triggered).toBe(true);
    expect(drifting.suggestedCommand).toContain('crucible pivot drifting-pass --reason "');
  });

  it('collects --no-ff accept merge commits and renders a <= 4-line Structural Health band in overview.md', async () => {
    const { repo } = await createTempGitRepo();
    fs.writeFileSync(path.join(repo, 'src', 'types.ts'), 'export type A = number;\n', 'utf8');
    await runGit(repo, ['add', 'src/types.ts']);
    await runGit(repo, ['commit', '-m', 'seed types']);

    // 5 --no-ff crucible: accept merge commits hitting src/types.ts 3x and adding net LOC
    for (let i = 1; i <= 5; i += 1) {
      const branch = `feat/drift-${i}`;
      await runGit(repo, ['checkout', '-b', branch]);
      const target = i <= 3 ? 'src/types.ts' : `src/leaf-${i}.ts`;
      const prev = fs.existsSync(path.join(repo, target)) ? fs.readFileSync(path.join(repo, target), 'utf8') : '';
      fs.writeFileSync(path.join(repo, target), `${prev}export const v${i} = ${i};\nexport const w${i} = ${i};\n`, 'utf8');
      await runGit(repo, ['add', target]);
      await runGit(repo, ['commit', '-m', `feat: drift ${i}`]);
      await runGit(repo, ['checkout', 'main']);
      await runGit(repo, ['merge', '--no-ff', branch, '-m', `crucible: accept drift-${i}`]);
    }

    const drift = collectCrossCommitDrift({ repoRoot: repo });
    expect(drift.windowCommits).toBe(5);
    expect(drift.triggered).toBe(true);
    expect(drift.signals.map((s) => s.kind)).toEqual(['hub_churn', 'additive_streak', 'hotspot_hit_rate']);

    const data = buildOverviewData(repo);
    const bandLines = formatOverviewStructuralHealthLines(data.structuralHealth);
    expect(bandLines.length).toBeLessThanOrEqual(4);
    expect(bandLines[0]).toBe('## Structural Health');
    expect(bandLines.join('\n')).toContain('src/types.ts');
    expect(bandLines.join('\n')).toContain('hub_churn');

    const md = renderOverviewMarkdown(repo);
    expect(md).toContain('## Structural Health');
    expect(md.split(/\r?\n/).length).toBeLessThanOrEqual(MAX_OVERVIEW_LINES);

    // Graceful fallback for empty / unavailable history
    const emptyBand = formatOverviewStructuralHealthLines(null);
    expect(emptyBand.length).toBeLessThanOrEqual(4);
    expect(emptyBand[0]).toBe('## Structural Health');
    expect(emptyBand[1]).toContain('履歴なし');
  });
});
