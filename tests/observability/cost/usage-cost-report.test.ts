import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../../../src/config.js';
import { buildOverviewData, formatOverviewMarkdownFromData, MAX_OVERVIEW_LINES, renderOverviewMarkdown } from '../../../src/infrastructure/database/state-snapshot.js';
import {
  classifyContextPackCohort,
  computeCostReport,
  computeOverviewCostTotals,
  readLedgerEntries,
  recordUsageEntry,
  renderCostCliSummary,
  renderCostReportMarkdown,
  sanitizeContextPackTelemetry,
  type ContextPackTelemetryEntry,
  type LedgerEntry,
} from '../../../src/observability/cost/usage-cost.js';
import { cleanupTempDirs, createCachedGitRepoFactory } from '../../helpers/git-repo-fixture.js';

const tempDirs: string[] = [];
const batchedRepoFactory = createCachedGitRepoFactory({
  prefix: 'crucible-cost-batched-',
  userName: 'Cost Test',
  userEmail: 'cost@crucible.local',
  populate: (repo) => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'seed.ts'), 'export const seed = 0;\n');
  },
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

afterEach(() => {
  cleanupTempDirs(tempDirs);
});

afterAll(() => {
  batchedRepoFactory.dispose();
});

describe('usage-cost-report & overview snapshot integrity', () => {
  it('exposes non-overlapping agySubJpy and otherSubJpy on CostReportDailyRow matching grossJpy', () => {
    const repo = makeTempDir('crucible-daily-cost-');
    const entries: LedgerEntry[] = [
      {
        id: 'u-agy-sub',
        kind: 'usage',
        timestamp: '2026-12-07T01:00:00.000Z',
        slug: 't1',
        feature: 'dash',
        role: 'worker',
        provider: 'agy',
        model: 'gemini-pro-orchestrator-neon',
        billing: 'subscription',
        rework: false,
        usage: { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 500, reportedCostUsd: 1.0 },
      },
      {
        id: 'u-agy-api',
        kind: 'usage',
        timestamp: '2026-12-07T02:00:00.000Z',
        slug: 't1',
        feature: 'dash',
        role: 'review',
        provider: 'agy',
        model: 'gemini-pro-orchestrator-carbon',
        billing: 'api',
        rework: false,
        usage: { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 500, reportedCostUsd: 2.0 },
      },
      {
        id: 'u-codex-sub',
        kind: 'usage',
        timestamp: '2026-12-07T03:00:00.000Z',
        slug: 't1',
        feature: 'dash',
        role: 'review',
        provider: 'codex',
        model: 'gpt-5',
        billing: 'subscription',
        rework: false,
        usage: { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 500, reportedCostUsd: 3.0 },
      },
      {
        id: 'u-claude-api',
        kind: 'usage',
        timestamp: '2026-12-07T04:00:00.000Z',
        slug: 't1',
        feature: 'dash',
        role: 'review',
        provider: 'claude',
        model: 'claude-opus-4',
        billing: 'api',
        rework: false,
        usage: { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 500, reportedCostUsd: 4.0 },
      },
    ];

    const report = computeCostReport(repo, { config: DEFAULT_CONFIG, entries, usdToJpy: 150 });
    expect(report.dailyBreakdown).toHaveLength(1);
    const row = report.dailyBreakdown[0]!;
    expect(row.grossJpy).toBeCloseTo(1500, 6);
    expect(row.agyJpy).toBeCloseTo(450, 6);
    expect(row.otherJpy).toBeCloseTo(1050, 6);
    expect(row.agySubJpy).toBeCloseTo(150, 6);
    expect(row.otherSubJpy).toBeCloseTo(450, 6);
    expect(row.paidApiJpy).toBeCloseTo(900, 6);
    expect(row.agySubJpy + row.otherSubJpy + row.paidApiJpy).toBeCloseTo(row.grossJpy, 6);
  });

  it('retains up to 20 recentAccepted in overview data while keeping overview.md capped at 5 items and <= 80 lines', () => {
    const repo = makeTempDir('crucible-ov-accepted-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Tester']);
    git(repo, ['config', 'user.email', 'tester@crucible.local']);
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(DEFAULT_CONFIG, null, 2));
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'seed.ts'), 'export const seed = 0;\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'init']);

    for (let i = 1; i <= 8; i += 1) {
      fs.writeFileSync(path.join(repo, 'src', `f${i}.ts`), `export const v${i} = ${i};\n`);
      git(repo, ['add', '-A']);
      git(repo, ['commit', '-m', `crucible: accept task-${i}`]);
    }

    const data = buildOverviewData(repo);
    expect(data.recentAccepted).toHaveLength(8);
    expect(data.recentAccepted[0]?.slug).toBe('task-8');
    expect(data.recentAccepted[7]?.slug).toBe('task-1');

    const mdFromData = formatOverviewMarkdownFromData(data);
    const mdRendered = renderOverviewMarkdown(repo);
    for (const md of [mdFromData, mdRendered]) {
      expect(md).toContain('task-8');
      expect(md).toContain('task-4');
      expect(md).not.toContain('task-3');
      expect(md.trimEnd().split('\n').length).toBeLessThanOrEqual(MAX_OVERVIEW_LINES);
    }
  });

  it('sanitizes and classifies Context Pack telemetry across all cohorts', () => {
    const base: ContextPackTelemetryEntry = {
      mode: 'sliced',
      includedFiles: 3,
      omittedFiles: 1,
      includedSlices: 5,
      promptTokens: 1200,
      fullScanTokens: 4800,
      compressionRatio: 0.25,
      truncated: false,
    };

    const counts = { instructions: 50, supporting: 12, pack: 180, repeated: 40 };
    expect(sanitizeContextPackTelemetry({ ...base, focusOutcome: 'adaptive', ordinaryPromptTokens: 1500,
      promptChars: { ...counts, text: 'private' } })).toEqual({ ...base, focusOutcome: 'adaptive',
      ordinaryPromptTokens: 1500, promptChars: counts });
    expect(sanitizeContextPackTelemetry({ ...base, focusOutcome: 'private', ordinaryPromptTokens: -1,
      promptChars: { ...counts, repeated: 999 } })).toEqual(base);
    const full = sanitizeContextPackTelemetry({
      ...base,
      specificity: 'concrete',
      depSignaturesEnabled: true,
      depSignatureFiles: 2,
      depSignatureSymbols: 7,
      depSignatureTokens: 420,
      skipReason: '  manual-note  ',
    });
    expect(full).toEqual({
      ...base,
      specificity: 'concrete',
      depSignaturesEnabled: true,
      depSignatureFiles: 2,
      depSignatureSymbols: 7,
      depSignatureTokens: 420,
      skipReason: 'manual-note',
    });

    // Drops invalid optional fields while preserving valid required fields + spec specificity literals
    const withBadOpt = sanitizeContextPackTelemetry({
      ...base,
      specificity: 'symbol-exact',
      depSignaturesEnabled: 'yes',
      depSignatureFiles: -1,
      depSignatureSymbols: 1.5,
      depSignatureTokens: NaN,
      skipReason: '   ',
    });
    expect(withBadOpt).toEqual({ ...base, specificity: 'symbol-exact' });

    const invalidInputs: unknown[] = [
      null,
      'sliced',
      { ...base, mode: 'unknown' },
      { ...base, includedFiles: -1 },
      { ...base, omittedFiles: 1.2 },
      { ...base, includedSlices: NaN },
      { ...base, promptTokens: Infinity },
      { ...base, fullScanTokens: -5 },
      { ...base, compressionRatio: -0.1 },
      { ...base, truncated: 'false' },
    ];
    for (const raw of invalidInputs) {
      expect(sanitizeContextPackTelemetry(raw)).toBeUndefined();
    }

    const cohortCases: Array<[ContextPackTelemetryEntry, ReturnType<typeof classifyContextPackCohort>]> = [
      [{ ...base, depSignaturesEnabled: true, depSignatureFiles: 2 }, '1hop-injected'],
      [{ ...base, depSignaturesEnabled: true, depSignatureFiles: 0 }, '1hop-enabled-0dep'],
      [{ ...base, depSignaturesEnabled: true }, '1hop-enabled-0dep'],
      [{ ...base, depSignaturesEnabled: false, depSignatureFiles: 2 }, '1hop-disabled'],
      [base, '1hop-disabled'],
      [{ ...base, mode: 'index-only' }, 'index-only'],
      [{ ...base, mode: 'skipped', skipReason: 'config-disabled' }, 'skipped'],
      [{ ...base, mode: 'error' }, 'skipped'],
    ];
    for (const [entry, expected] of cohortCases) {
      expect(classifyContextPackCohort(entry)).toBe(expected);
    }
  });

  it('aggregates Context Pack A/B cohorts, persists via SQLite ledger, and renders markdown Section 9 + CLI summary', () => {
    const repo = makeTempDir('crucible-cp-ab-');
    const cp = (over: Partial<ContextPackTelemetryEntry>): ContextPackTelemetryEntry => ({
      mode: 'sliced',
      includedFiles: 2,
      omittedFiles: 0,
      includedSlices: 4,
      promptTokens: 1000,
      fullScanTokens: 4000,
      compressionRatio: 0.25,
      truncated: false,
      ...over,
    });

    // Empty report omits Section 9 and ContextPack A/B CLI line
    const emptyReport = computeCostReport(repo, { config: DEFAULT_CONFIG, entries: [], usdToJpy: 100 });
    expect(emptyReport.contextPackCohorts).toEqual([]);
    expect(renderCostReportMarkdown(emptyReport)).not.toContain('## 9. Context Pack');
    expect(renderCostCliSummary(emptyReport)).not.toContain('ContextPack A/B:');

    // Persist one entry via recordUsageEntry to verify SQLite roundtrip + sanitization
    recordUsageEntry(repo, {
      slug: 'ab-inj-1',
      feature: 'ab',
      role: 'run',
      provider: 'agy',
      model: 'gemini-pro-orchestrator-neon',
      billing: 'subscription',
      usage: { inputTokens: 100, cachedInputTokens: 300, outputTokens: 50, reportedCostUsd: 1.0 },
      exitReason: 'verify_failed',
      verifySteps: [
        { step: 'loc-cap', durationMs: 10, passed: true },
        { step: 'typecheck', durationMs: 0, passed: true, skipped: true },
        { step: 'test', durationMs: 20, passed: true },
      ],
      contextPack: cp({ depSignaturesEnabled: true, depSignatureFiles: 2, depSignatureTokens: 300, promptTokens: 1200, compressionRatio: 0.3 }),
    }, DEFAULT_CONFIG);
    const roundtripped = readLedgerEntries(repo);
    expect(roundtripped).toHaveLength(1);
    expect((roundtripped[0] as Extract<LedgerEntry, { kind: 'usage' }>).contextPack?.depSignatureFiles).toBe(2);

    const entries: LedgerEntry[] = [
      ...roundtripped,
      {
        id: 'ab-inj-2',
        kind: 'usage',
        timestamp: '2026-12-10T01:00:00.000Z',
        slug: 'ab-inj-2',
        feature: 'ab',
        role: 'run',
        provider: 'agy',
        model: 'gemini-pro-orchestrator-neon',
        billing: 'subscription',
        rework: false,
        usage: { inputTokens: 300, cachedInputTokens: 100, outputTokens: 100, reportedCostUsd: 3.0 },
        exitReason: 'verify_failed',
        contextPack: cp({ depSignaturesEnabled: true, depSignatureFiles: 1, depSignatureTokens: 100, promptTokens: 800, compressionRatio: 0.2 }),
      },
      {
        id: 'ab-0dep',
        kind: 'usage',
        timestamp: '2026-12-10T02:00:00.000Z',
        slug: 'ab-0dep',
        feature: 'ab',
        role: 'run',
        provider: 'agy',
        model: 'gemini-pro-orchestrator-neon',
        billing: 'subscription',
        rework: false,
        usage: { inputTokens: 500, cachedInputTokens: 500, outputTokens: 100, reportedCostUsd: 2.0 },
        exitReason: 'timeout',
        contextPack: cp({ depSignaturesEnabled: true, depSignatureFiles: 0, depSignatureTokens: 0, promptTokens: 900, compressionRatio: 0.4 }),
      },
      {
        id: 'ab-dis',
        kind: 'usage',
        timestamp: '2026-12-10T03:00:00.000Z',
        slug: 'ab-dis',
        feature: 'ab',
        role: 'run',
        provider: 'agy',
        model: 'gemini-pro-orchestrator-neon',
        billing: 'subscription',
        rework: false,
        usage: { inputTokens: 400, cachedInputTokens: 100, outputTokens: 50, reportedCostUsd: 4.0 },
        verifySteps: [{ step: 'test', durationMs: 30, passed: false }],
        contextPack: cp({ depSignaturesEnabled: false, promptTokens: 700, compressionRatio: 0.35 }),
      },
      {
        id: 'ab-idx',
        kind: 'usage',
        timestamp: '2026-12-10T04:00:00.000Z',
        slug: 'ab-idx',
        feature: 'ab',
        role: 'run',
        provider: 'agy',
        model: 'gemini-pro-orchestrator-neon',
        billing: 'subscription',
        rework: false,
        usage: { inputTokens: 200, cachedInputTokens: 0, outputTokens: 50, reportedCostUsd: 1.5 },
        exitReason: 'completed',
        contextPack: cp({ mode: 'index-only', promptTokens: 500, compressionRatio: 0.15 }),
      },
      {
        id: 'ab-skip',
        kind: 'usage',
        timestamp: '2026-12-10T05:00:00.000Z',
        slug: 'ab-skip',
        feature: 'ab',
        role: 'run',
        provider: 'agy',
        model: 'gemini-pro-orchestrator-neon',
        billing: 'subscription',
        rework: false,
        usage: { inputTokens: 600, cachedInputTokens: 0, outputTokens: 100, reportedCostUsd: 2.5 },
        exitReason: 'completed',
        contextPack: cp({ mode: 'skipped', includedFiles: 0, includedSlices: 0, promptTokens: 0, fullScanTokens: 0, compressionRatio: 1, skipReason: 'config-disabled' }),
      },
      // Non-forge roles must not be counted in A/B cohorts
      {
        id: 'ab-resume-ignored',
        kind: 'usage',
        timestamp: '2026-12-10T06:00:00.000Z',
        slug: 'ab-inj-1',
        feature: 'ab',
        role: 'run-resume',
        provider: 'agy',
        model: 'gemini-pro-orchestrator-neon',
        billing: 'subscription',
        rework: true,
        usage: { inputTokens: 9999, cachedInputTokens: 0, outputTokens: 999, reportedCostUsd: 99 },
        exitReason: 'completed',
        contextPack: cp({ depSignaturesEnabled: true, depSignatureFiles: 3, depSignatureTokens: 999 }),
      },
      {
        id: 'ab-fix-ignored',
        kind: 'usage',
        timestamp: '2026-12-10T07:00:00.000Z',
        slug: 'ab-inj-1',
        feature: 'ab',
        role: 'run-fix',
        provider: 'agy',
        model: 'gemini-pro-orchestrator-neon',
        billing: 'subscription',
        rework: true,
        usage: { inputTokens: 9999, cachedInputTokens: 0, outputTokens: 999, reportedCostUsd: 99 },
        exitReason: 'completed',
        contextPack: cp({ depSignaturesEnabled: false }),
      },
    ];

    const report = computeCostReport(repo, { config: DEFAULT_CONFIG, entries, usdToJpy: 100 });
    const cohorts = report.contextPackCohorts ?? [];
    expect(cohorts.map((c) => c.cohort)).toEqual(['1hop-injected', '1hop-enabled-0dep', '1hop-disabled', 'index-only', 'skipped']);

    const inj = cohorts[0]!;
    expect(inj.runs).toBe(2);
    expect(inj.verifiedRuns).toBe(2);
    expect(inj.firstTryPassRatePct).toBeCloseTo(50, 6);
    expect(inj.avgJpy).toBeCloseTo(200, 6);
    expect(inj.avgInputTokens).toBeCloseTo(200, 6);
    expect(inj.avgTotalTokens).toBeCloseTo(475, 6);
    expect(inj.cacheHitRatePct).toBeCloseTo(50, 6);
    expect(inj.avgPromptTokens).toBeCloseTo(1000, 6);
    expect(inj.avgDepSignatureTokens).toBeCloseTo(200, 6);
    expect(inj.avgCompressionRatio).toBeCloseTo(0.25, 6);

    expect(cohorts[1]!.verifiedRuns).toBe(0);
    expect(cohorts[1]!.firstTryPassRatePct).toBeNull();
    expect(cohorts[2]!.firstTryPassRatePct).toBeCloseTo(0, 6);
    expect(cohorts[3]!.firstTryPassRatePct).toBeCloseTo(100, 6);
    expect(cohorts[4]!.firstTryPassRatePct).toBeCloseTo(100, 6);

    const md = renderCostReportMarkdown(report);
    expect(md).toContain('## 9. Context Pack / 1-Hop シグネチャ効果計測 (A/B)');
    expect(md).toContain('| `1hop-injected` | 2 | 50.0% | ¥200 | 200 | 475 | 50.0% | 1,000 | 200 | 0.25x |');
    expect(md).toContain('| `1hop-enabled-0dep` | 1 | - | ¥200 | 500 | 1,100 | 50.0% | 900 | 0 | 0.40x |');

    const cli = renderCostCliSummary(report);
    expect(cli).toContain('ContextPack A/B:');
    expect(cli).toContain('1hop-injected=2x, ¥200/run, cache=50.0%, pass1=50.0%');
    expect(cli).toContain('1hop-enabled-0dep=1x, ¥200/run, cache=50.0%, pass1=-');
  });

  it('computes overview totals and per-slug rework rates with exact parity to computeCostReport', () => {
    const repo = makeTempDir('crucible-ov-cost-parity-');
    const emptyOverview = computeOverviewCostTotals(repo, { config: DEFAULT_CONFIG, entries: [], usdToJpy: 155 });
    expect(emptyOverview.totals).toEqual({
      grossUsd: 0,
      grossJpy: 0,
      subscriptionJpy: 0,
      paidApiJpy: 0,
      reworkRatePct: 0,
    });
    expect(emptyOverview.bySlug.size).toBe(0);

    const entries: LedgerEntry[] = [
      {
        id: 's1-forge-1',
        kind: 'usage',
        timestamp: '2026-12-11T01:00:00.000Z',
        slug: 'slug-alpha',
        feature: 'feat-a',
        role: 'run',
        provider: 'agy',
        model: 'gemini-pro-orchestrator-neon',
        billing: 'subscription',
        rework: false,
        usage: { inputTokens: 1000, cachedInputTokens: 200, outputTokens: 300, reportedCostUsd: 1.25 },
      },
      {
        id: 's1-fix',
        kind: 'usage',
        timestamp: '2026-12-11T01:10:00.000Z',
        slug: 'slug-alpha',
        feature: 'feat-a',
        role: 'run-fix',
        provider: 'codex',
        model: 'gpt-5',
        billing: 'api',
        rework: true,
        usage: { inputTokens: 500, cachedInputTokens: 0, outputTokens: 200, reportedCostUsd: 0.75 },
      },
      {
        id: 's2-resume-1',
        kind: 'usage',
        timestamp: '2026-12-11T02:00:00.000Z',
        slug: 'slug-beta',
        feature: 'feat-b',
        role: 'run',
        provider: 'agy',
        model: 'gemini-pro-orchestrator-neon',
        billing: 'subscription',
        rework: false,
        usage: { inputTokens: 800, cachedInputTokens: 0, outputTokens: 400, reportedCostUsd: 2.0 },
      },
      {
        id: 's2-resume-2',
        kind: 'usage',
        timestamp: '2026-12-11T02:15:00.000Z',
        slug: 'slug-beta',
        feature: 'feat-b',
        role: 'run-resume',
        provider: 'agy',
        model: 'gemini-pro-orchestrator-neon',
        billing: 'subscription',
        rework: false,
        usage: { inputTokens: 400, cachedInputTokens: 0, outputTokens: 200, reportedCostUsd: 1.0 },
      },
      {
        id: 's3-discard-u',
        kind: 'usage',
        timestamp: '2026-12-11T03:00:00.000Z',
        slug: 'slug-gamma',
        feature: 'feat-c',
        role: 'worker',
        provider: 'claude',
        model: 'claude-opus-4',
        billing: 'api',
        rework: false,
        usage: { inputTokens: 1200, cachedInputTokens: 0, outputTokens: 600, reportedCostUsd: 3.0 },
      },
      {
        id: 's3-discard-l',
        kind: 'lifecycle',
        timestamp: '2026-12-11T03:30:00.000Z',
        event: 'cancel',
        slug: 'slug-gamma',
        feature: 'feat-c',
        reason: 'pivot',
      },
      {
        id: 's4-lifecycle-only',
        kind: 'lifecycle',
        timestamp: '2026-12-11T04:00:00.000Z',
        event: 'merge',
        slug: 'slug-no-usage',
        feature: 'feat-d',
        deliveredLines: 10,
      },
    ];

    const overview = computeOverviewCostTotals(repo, { config: DEFAULT_CONFIG, entries, usdToJpy: 155 });
    const full = computeCostReport(repo, { config: DEFAULT_CONFIG, entries, usdToJpy: 155, skipArtifactGitStats: true });

    expect(overview.totals.grossUsd).toBe(full.totals.grossUsd);
    expect(overview.totals.grossJpy).toBe(full.totals.grossJpy);
    expect(overview.totals.subscriptionJpy).toBe(full.totals.subscriptionJpy);
    expect(overview.totals.paidApiJpy).toBe(full.totals.paidApiJpy);
    expect(overview.totals.reworkRatePct).toBe(full.totals.reworkRatePct);

    expect([...overview.bySlug.keys()].sort()).toEqual(['slug-alpha', 'slug-beta', 'slug-gamma']);
    expect(overview.bySlug.has('slug-no-usage')).toBe(false);
    for (const slug of ['slug-alpha', 'slug-beta', 'slug-gamma']) {
      const expected = computeCostReport(repo, { config: DEFAULT_CONFIG, entries, slug, usdToJpy: 155, skipArtifactGitStats: true }).totals;
      const actual = overview.bySlug.get(slug);
      expect(actual).toEqual({
        grossJpy: expected.grossJpy,
        reworkRatePct: expected.reworkRatePct,
      });
    }
  });

  it('batches commit numstat lookups across accepted commits and falls back cleanly for missing SHAs and non-git dirs', async () => {
    const repo = await batchedRepoFactory.cloneRepo({ linkNodeModules: false });
    tempDirs.push(repo);

    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 1;\nexport const a2 = 2;\n');
    git(repo, ['add', 'src/a.ts']);
    git(repo, ['commit', '-m', 'accept a']);
    const shaA = git(repo, ['rev-parse', 'HEAD']);

    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'docs', 'guide.md'), '# Guide\nline 2\nline 3\n');
    git(repo, ['add', 'docs/guide.md']);
    git(repo, ['commit', '-m', 'accept guide']);
    const shaB = git(repo, ['rev-parse', 'HEAD']);

    const missingSha = 'deadbeef'.repeat(5);
    const cfg = {
      ...DEFAULT_CONFIG,
      cost: {
        ...DEFAULT_CONFIG.cost,
        artifacts: [
          { id: 'code', label: 'Code', globs: ['src/**'] },
          { id: 'docs', label: 'Docs', globs: ['docs/**'] },
        ],
      },
    };
    const entries: LedgerEntry[] = [
      {
        id: 'acc-a',
        kind: 'lifecycle',
        timestamp: '2026-12-12T01:00:00.000Z',
        event: 'merge',
        slug: 'task-a',
        feature: 'batch',
        commitSha: shaA,
        deliveredLines: 99,
      },
      {
        id: 'acc-b',
        kind: 'lifecycle',
        timestamp: '2026-12-12T02:00:00.000Z',
        event: 'merge',
        slug: 'task-b',
        feature: 'batch',
        commitSha: shaB,
        deliveredLines: 99,
      },
      {
        id: 'acc-missing',
        kind: 'lifecycle',
        timestamp: '2026-12-12T03:00:00.000Z',
        event: 'merge',
        slug: 'task-missing',
        feature: 'batch',
        commitSha: missingSha,
        deliveredLines: 7,
        deletedLines: 3,
        changedFiles: ['src/fallback.ts'],
      },
    ];

    // First call (cold cache) and second call (warm cache including cached null for missingSha) match exactly.
    const coldReport = computeCostReport(repo, { config: cfg, entries, usdToJpy: 150 });
    const warmReport = computeCostReport(repo, { config: cfg, entries, usdToJpy: 150 });

    const summarize = (r: typeof coldReport) =>
      r.artifactRows.map((a) => ({ artifact: a.artifact, addedLines: a.addedLines, deletedLines: a.deletedLines, slugs: a.slugs }));
    const expected = [
      { artifact: 'code', addedLines: 9, deletedLines: 3, slugs: ['task-a', 'task-missing'] },
      { artifact: 'docs', addedLines: 3, deletedLines: 0, slugs: ['task-b'] },
    ];
    expect(summarize(coldReport).sort((x, y) => x.artifact.localeCompare(y.artifact))).toEqual(expected);
    expect(summarize(warmReport).sort((x, y) => x.artifact.localeCompare(y.artifact))).toEqual(expected);

    // Non-git directory skips chunk caching and falls back to lifecycle metadata without throwing.
    const nonGitDir = makeTempDir('crucible-cost-nongit-');
    const nonGitReport = computeCostReport(nonGitDir, { config: cfg, entries: [entries[2]!], usdToJpy: 150 });
    expect(nonGitReport.artifactRows.map((a) => ({ artifact: a.artifact, addedLines: a.addedLines, deletedLines: a.deletedLines }))).toEqual([
      { artifact: 'code', addedLines: 7, deletedLines: 3 },
    ]);
  });
});
