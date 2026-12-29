import { retainedOverview } from '../../infrastructure/database/retained-overview.cases.js';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../../../src/config.js';
import { buildDashboardHealthSnapshot } from '../../../src/observability/health/dashboard-health.js';
import { saveKnowledgeCard } from '../../../src/intelligence/knowledge/knowledge-store.js';
import { getStateDbPath, withStateDb } from '../../../src/infrastructure/database/state-db.js';
import type { ActiveTaskStatus } from '../../../src/infrastructure/database/state-snapshot.js';
import type { CrucibleConfig, TrialRecord } from '../../../src/types.js';
import type { UsageLedgerEntry, VerifyStepDurationEntry } from '../../../src/observability/cost/usage-cost.js';

const tempDirs: string[] = [];

function makeTempRepo(opts?: { withDb?: boolean; config?: Partial<CrucibleConfig> }): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-health-'));
  tempDirs.push(root);
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'app.ts'), 'export const ok = true;\n', 'utf8');
  if (opts?.config) {
    fs.writeFileSync(path.join(root, 'crucible.config.json'), JSON.stringify({ ...DEFAULT_CONFIG, ...opts.config }, null, 2), 'utf8');
  }
  if (opts?.withDb) {
    withStateDb(root, () => {});
  }
  return root;
}

function makeTrial(slug: string, overrides?: Partial<TrialRecord>): TrialRecord {
  return {
    schemaVersion: 'crucible-task-review-v1',
    slug,
    specPath: `specs/${slug}.md`,
    baseRef: 'main',
    baseCommitSha: '1111111',
    candidateCommitSha: '2222222',
    mergedCommitSha: null,
    mode: 'both',
    deterministicPassed: true,
    overallRecommendation: 'APPROVE',
    canMerge: true,
    postMergeRegression: false,
    pendingEvaluators: [],
    evaluatorResults: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function writeTrialFile(root: string, trial: TrialRecord): void {
  fs.mkdirSync(path.join(root, 'docs', 'trials'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs', 'trials', `${trial.slug}.json`), JSON.stringify(trial, null, 2), 'utf8');
}

function writeStatusFile(root: string, status: ActiveTaskStatus): void {
  fs.mkdirSync(path.join(root, '.crucible-runtime', 'status'), { recursive: true });
  fs.writeFileSync(path.join(root, '.crucible-runtime', 'status', `${status.slug}.json`), JSON.stringify(status, null, 2), 'utf8');
}

function makeUsage(id: string, slug: string, opts?: {
  role?: UsageLedgerEntry['role'];
  rework?: boolean;
  durationMs?: number;
  verifyDurationMs?: number;
  verifySteps?: VerifyStepDurationEntry[];
  conversationId?: string;
  timestamp?: string;
}): UsageLedgerEntry {
  return {
    id,
    kind: 'usage',
    timestamp: opts?.timestamp ?? '2026-12-01T00:00:00.000Z',
    slug,
    feature: slug,
    role: opts?.role ?? 'run',
    provider: 'agy',
    model: 'gemini-4-neon-low',
    billing: 'subscription',
    rework: opts?.rework ?? false,
    usage: {
      inputTokens: 10_000,
      cachedInputTokens: 0,
      outputTokens: 2_000,
      ...(opts?.conversationId ? { conversationId: opts.conversationId } : {}),
    },
    ...(opts?.durationMs !== undefined ? { durationMs: opts.durationMs } : {}),
    ...(opts?.verifyDurationMs !== undefined ? { verifyDurationMs: opts.verifyDurationMs } : {}),
    ...(opts?.verifySteps ? { verifySteps: opts.verifySteps } : {}),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('dashboard health snapshot & API', () => {
  it('returns ok status, empty findings, and zeroed hygiene/freshness on a clean initialized repo', () => {
    const root = makeTempRepo({ withDb: true });
    const nowMs = Date.parse('2026-12-07T04:00:00.000Z');
    const snap = buildDashboardHealthSnapshot(root, { config: DEFAULT_CONFIG, nowMs });

    expect(snap.generatedAt).toBe('2026-12-07T04:00:00.000Z');
    expect(snap.overallStatus).toBe('ok');
    expect(snap.findings).toEqual([]);
    expect(snap.ambient).toEqual({
      actionNeededCount: 0,
      topBottleneck: {
        severity: 'ok',
        source: 'none',
        label: 'No bottlenecks',
        detail: 'Verify steps and rework within healthy thresholds',
      },
      healthSummary: { status: 'ok', issueCount: 0, headline: 'All systems healthy' },
    });
    expect(snap.runtimeHygiene.hasStateDb).toBe(true);
    expect(snap.runtimeHygiene.stateDbSizeBytes).toBeGreaterThan(0);
    expect(snap.runtimeHygiene.worktrees).toEqual({ activeCount: 0, orphanCount: 0, orphanSlugs: [] });
    expect(snap.runtimeHygiene.stalledTasks).toEqual([]);
    expect(snap.freshness).toEqual({
      knowledge: { total: 0, fresh: 0, warning: 0, stale: 0, deprecated: 0 },
      subsystems: { total: 0, fresh: 0, stale: 0, missing: 0 },
    });
    expect(snap.blindAndEvaluators.configuredEvaluators).toEqual([
      { id: 'antigravity', label: 'Gemini 4 Neon Low', provider: 'agy', model: 'gemini-4-neon-low', required: true, quotaExempt: false, hasQuotaFallback: false },
      { id: 'codex', label: 'Codex GPT-6.3 Astra Ultra', provider: 'codex', model: 'gpt-6.3-astra', required: false, quotaExempt: true, hasQuotaFallback: false },
      { id: 'claude', label: 'Claude Code Fable 5.2 High', provider: 'claude', model: 'claude-fable-5-2', required: false, quotaExempt: true, hasQuotaFallback: false },
    ]);
  });

  it('stays strictly read-only when state DB is missing and tolerates corrupt trial/status/ledger files', () => {
    const root = makeTempRepo({ withDb: false });
    fs.mkdirSync(path.join(root, 'docs', 'trials'), { recursive: true });
    fs.writeFileSync(path.join(root, 'docs', 'trials', 'bad.json'), '{not-json', 'utf8');
    fs.writeFileSync(path.join(root, 'docs', 'usage.jsonl'), '{corrupt-line\n', 'utf8');
    fs.mkdirSync(path.join(root, '.crucible-runtime', 'status'), { recursive: true });
    fs.writeFileSync(path.join(root, '.crucible-runtime', 'status', 'bad.json'), '{bad', 'utf8');

    const snap = buildDashboardHealthSnapshot(root, { config: DEFAULT_CONFIG });
    expect(fs.existsSync(getStateDbPath(root))).toBe(false);
    expect(snap.runtimeHygiene.hasStateDb).toBe(false);
    expect(snap.runtimeHygiene.stateDbSizeBytes).toBeNull();
    expect(snap.overallStatus).toBe('warn');
    expect(snap.findings.map((f) => f.id)).toContain('runtime-missing-state-db');
  });

  it('flags slow/failing verify steps, prioritizes error findings, and computes rework/cancel telemetry', () => {
    const root = makeTempRepo({ withDb: true });
    const testSteps: UsageLedgerEntry[] = Array.from({ length: 13 }, (_, i) =>
      makeUsage(`u-test-${i}`, `feat-${i}`, {
        durationMs: 100_000,
        verifyDurationMs: 115_000,
        verifySteps: [
          { step: 'typecheck', durationMs: 5_000, passed: true },
          { step: 'test', durationMs: 110_000, passed: i >= 5 },
          { step: 'lint', durationMs: 1_000, passed: i >= 2 },
        ],
        timestamp: `2026-12-01T00:${String(i).padStart(2, '0')}:00.000Z`,
      }),
    );
    withStateDb(root, (db) => {
      db.insertLedgerEntries(testSteps);
    });

    const warnSnap = buildDashboardHealthSnapshot(root, { config: DEFAULT_CONFIG });
    expect(warnSnap.overallStatus).toBe('warn');
    expect(warnSnap.ambient.topBottleneck).toEqual({
      severity: 'warn',
      source: 'verify-step',
      label: 'test 1m50s',
      detail: 'avg 1m 50s, fails 5/13 (38.5%)',
    });

    withStateDb(root, (db) => {
      db.insertLedgerEntries([
        makeUsage('u-e2e-1', 'feat-a', { durationMs: 20_000, verifySteps: [{ step: 'e2e', durationMs: 15_000, passed: false }] }),
        makeUsage('u-e2e-2', 'feat-a', { durationMs: 20_000, verifySteps: [{ step: 'e2e', durationMs: 15_000, passed: false }] }),
      ]);
    });

    const snap = buildDashboardHealthSnapshot(root, { config: DEFAULT_CONFIG });
    const testStep = snap.verification.steps.find((s) => s.step === 'test')!;
    const e2eStep = snap.verification.steps.find((s) => s.step === 'e2e')!;
    expect(testStep.status).toBe('warn');
    expect(testStep.failureRatePct).toBeCloseTo((5 / 13) * 100, 1);
    expect(e2eStep.status).toBe('error');
    expect(e2eStep.failureRatePct).toBe(100);

    expect(snap.overallStatus).toBe('error');
    expect(snap.findings[0]!.severity).toBe('error');
    expect(snap.findings[0]!.id).toBe('verify-step:e2e');
    expect(snap.ambient.topBottleneck.source).toBe('verify-step');
    expect(snap.ambient.topBottleneck.severity).toBe('error');
    expect(snap.ambient.topBottleneck.label).toBe('e2e 15s');

    // Rework-only repo without slow verify steps + non-double-counted discardCount
    const reworkRoot = makeTempRepo({ withDb: true });
    withStateDb(reworkRoot, (db) => {
      db.insertLedgerEntries([
        makeUsage('rw-1', 'task-x', { role: 'run', rework: false, durationMs: 10_000, verifyDurationMs: 1_000 }),
        makeUsage('rw-2', 'task-x', { role: 'run-fix', rework: true, durationMs: 10_000, verifyDurationMs: 1_000 }),
        { id: 'lc-discard-1', kind: 'lifecycle', timestamp: '2026-12-01T02:00:00.000Z', event: 'cancel', slug: 'task-x', feature: 'task-x' },
      ]);
    });
    fs.mkdirSync(path.join(reworkRoot, 'docs', 'discards'), { recursive: true });
    fs.writeFileSync(path.join(reworkRoot, 'docs', 'discards', '20261201-0200-task-x.md'), '- **Date (UTC):** 2026-12-01T02:00:00.000Z\n- **Reason:** Stuck\n', 'utf8');

    const rwSnap = buildDashboardHealthSnapshot(reworkRoot, { config: DEFAULT_CONFIG });
    expect(rwSnap.verification.discardCount).toBe(1);
    expect(rwSnap.verification.reworkRatePct).toBe(100);
    expect(rwSnap.ambient.topBottleneck.source).toBe('rework');
    expect(rwSnap.findings.some((f) => f.id === 'verify-high-rework' && f.recommendedCommand === 'crucible metrics')).toBe(true);
  });

  it('tracks action-needed tasks, deferred quota trials, consensus runs, and fallback usage', () => {
    const root = makeTempRepo({ withDb: true });
    writeStatusFile(root, {
      slug: 'ready-task', phase: 'VERIFIED_READY', headSha: 'aaa', verifiedSha: 'aaa',
      verifyPassed: true, verifyAttempts: 1, note: 'ready', updatedAt: '2026-12-07T03:00:00.000Z',
    });
    writeStatusFile(root, {
      slug: 'failed-task', phase: 'VERIFY_FAILED', headSha: 'bbb', verifiedSha: null,
      verifyPassed: false, verifyAttempts: 2, note: 'failed', updatedAt: '2026-12-07T03:00:00.000Z',
    });
    writeStatusFile(root, {
      slug: 'running-task', phase: 'WORKER_RUNNING', headSha: 'ccc', verifiedSha: null,
      verifyPassed: null, verifyAttempts: 0, note: 'running', updatedAt: '2026-12-07T03:30:00.000Z',
    });

    writeTrialFile(root, makeTrial('deferred-task', {
      canMerge: false,
      overallRecommendation: 'FIX',
      pendingEvaluators: ['codex'],
      updatedAt: '2026-12-07T02:00:00.000Z',
    }));
    writeTrialFile(root, makeTrial('consensus-task', {
      canMerge: true,
      consensus: {
        status: 'RESOLVED_MAJORITY',
        roundsExecuted: 1,
        maxRounds: 2,
        includeBlackboxFailures: true,
        twoModelTieBreak: 'block',
        participatingEvaluators: ['antigravity', 'claude'],
        issues: [],
        rounds: [],
        outcomes: [],
      },
      evaluatorResults: [{
        evaluatorId: 'claude',
        label: 'Claude',
        provider: 'claude',
        model: 'opus',
        effort: 'high',
        required: false,
        quotaExempt: true,
        status: 'COMPLETED',
        durationMs: 1000,
        observedModel: 'opus',
        fallbackFrom: 'agy',
        quotaReason: null,
        errorMessage: null,
        audit: null,
        blackbox: null,
      }],
    }));

    const snap = buildDashboardHealthSnapshot(root, {
      config: DEFAULT_CONFIG,
      nowMs: Date.parse('2026-12-07T04:00:00.000Z'),
    });
    expect(snap.ambient.actionNeededCount).toBe(3); // ready-task + failed-task + deferred-task
    expect(snap.blindAndEvaluators.deferredQuotaCount).toBe(1);
    expect(snap.blindAndEvaluators.deferredQuotaTrials).toEqual([
      { slug: 'deferred-task', evaluators: ['codex'], updatedAt: '2026-12-07T02:00:00.000Z' },
    ]);
    expect(snap.blindAndEvaluators.trialsSummary).toEqual({
      total: 2,
      passed: 1,
      actionNeeded: 1,
      deferredQuota: 1,
      consensusRuns: 1,
      fallbackUsedCount: 1,
    });
    expect(snap.findings.some((f) => f.id === 'blind-deferred-quota' && f.category === 'review')).toBe(true);
  });

  function makeWorktreeRepo() {
    const root = makeTempRepo({ withDb: true });
    const git = (args: string[]) => execFileSync('git', args, { cwd: root, windowsHide: true });
    git(['init', '-b', 'main']);
    git(['config', 'user.name', 'Tester']);
    git(['config', 'user.email', 'tester@crucible.local']);
    git(['add', 'src/app.ts']);
    git(['commit', '-m', 'init']);
    const wtBase = path.join(root, '.crucible-runtime', 'worktrees');
    fs.mkdirSync(wtBase, { recursive: true });
    return { root, git, wtBase };
  }

  it('reports retained checkouts separately, ignores obsolete action flags and preserves live sessions', () => {
    const { root, git, wtBase } = makeWorktreeRepo();
    const now = '2026-12-07T01:00:00.000Z';
    const snapshot = () => buildDashboardHealthSnapshot(root, { config: DEFAULT_CONFIG, nowMs: Date.parse(now) + 10_800_000 });
    for (const slug of ['merged', 'discarded', 'cancelled', 'running']) {
      git(['worktree', 'add', '--detach', path.join(wtBase, slug), 'HEAD']);
    }
    fs.mkdirSync(path.join(wtBase, 'remnant'));
    withStateDb(root, db => {
      for (const slug of ['merged', 'discarded', 'running', 'remnant']) {
        db.upsertOrchestratorItem({
          id: slug, slug, title: slug, requestText: slug, sourceChatId: null, complexity: 'standard',
          stage: slug === 'merged' ? 'MERGED' : 'DISCARDED', scopeGlobs: [], dependsOn: [],
          gatePolicy: { designApproval: 'manual', mergeApproval: 'manual' }, priority: 0, activeSessionId: null,
          specPath: null, blockedReason: null, createdAt: now, updatedAt: now,
        });
      }
      db.upsertWorkOrder({
        id: 'cancelled', revision: 1, title: 'cancelled', purpose: 'cancelled', acceptanceCriteria: [], domainIds: [],
        publicContracts: [], dependsOn: [], nonGoals: [], status: 'CANCELLED', rulingRef: null, baselineHash: 'base',
        physicalScopeGlobs: [], complexity: 'standard', attachmentIds: [], sessionId: null, createdAt: now, updatedAt: now,
      });
      db.upsertOrchestratorSession({
        id: 'live', itemId: 'running', slug: 'running', lane: 'impl', status: 'RUNNING',
        claimedScopes: [], workerRef: null, startedAt: now, endedAt: null, note: null,
      });
    });
    writeTrialFile(root, makeTrial('discarded', { canMerge: false, pendingEvaluators: ['reviewer'] }));
    writeStatusFile(root, {
      slug: 'merged', phase: 'WORKER_RUNNING', headSha: null, verifiedSha: null,
      verifyPassed: null, verifyAttempts: 0, note: 'obsolete mirror', updatedAt: now,
    });

    const snap = snapshot();
    expect(snap.runtimeHygiene.worktrees).toEqual({
      activeCount: 1, retainedCount: 3, retainedSlugs: ['cancelled', 'discarded', 'merged'],
      orphanCount: 1, orphanSlugs: ['remnant'],
    });
    expect(snap.runtimeHygiene.stalledTasks).toEqual([]);
    expect(snap.ambient.actionNeededCount).toBe(0);
    expect(snap.blindAndEvaluators.deferredQuotaTrials).toEqual([]);
    expect(snap.findings.find(f => f.id === 'runtime-orphan-worktrees')?.detail).toContain('remnant');
    expect(fs.existsSync(path.join(wtBase, 'cancelled', 'src', 'app.ts'))).toBe(true);
  });

  it('detects orphan worktrees vs active worktrees and stalled running tasks > 2 hours', () => {
    const { root, git, wtBase } = makeWorktreeRepo();
    for (const slug of ['orphan-wt', 'status-wt', 'trial-wt']) {
      git(['worktree', 'add', '--detach', path.join(wtBase, slug), 'HEAD']);
    }
    writeStatusFile(root, {
      slug: 'status-wt', phase: 'WORKER_RUNNING', headSha: null, verifiedSha: null,
      verifyPassed: null, verifyAttempts: 0, note: 'stalled', updatedAt: '2026-12-07T01:00:00.000Z', // 3h old
    });
    writeStatusFile(root, {
      slug: 'fresh-running', phase: 'REVIEW_RUNNING', headSha: null, verifiedSha: null,
      verifyPassed: null, verifyAttempts: 0, note: 'recent', updatedAt: '2026-12-07T03:00:00.000Z', // 1h old
    });
    writeTrialFile(root, makeTrial('trial-wt'));

    const snap = buildDashboardHealthSnapshot(root, {
      config: DEFAULT_CONFIG,
      nowMs: Date.parse('2026-12-07T04:00:00.000Z'),
    });
    expect(snap.runtimeHygiene.worktrees).toEqual({
      activeCount: 2,
      orphanCount: 1,
      orphanSlugs: ['orphan-wt'],
    });
    expect(snap.runtimeHygiene.stalledTasks).toEqual([
      { slug: 'status-wt', phase: 'WORKER_RUNNING', updatedAt: '2026-12-07T01:00:00.000Z', ageMs: 10_800_000 },
    ]);
    expect(snap.overallStatus).toBe('error');
    expect(snap.findings.some((f) => f.id === 'runtime-orphan-worktrees' && f.severity === 'warn')).toBe(true);
    expect(snap.findings.some((f) => f.id === 'runtime-stalled-tasks' && f.severity === 'error')).toBe(true);
  });

  it('surfaces stale knowledge cards and missing/stale subsystem evidence in freshness and findings', () => {
    const root = makeTempRepo({
      withDb: true,
      config: {
        subsystems: [{ id: 'core', label: 'Core', globs: ['src/**'] }],
      },
    });
    saveKnowledgeCard({
      repoRoot: root,
      id: 'card-stale',
      title: 'Anchored Card',
      kind: 'decision',
      anchors: ['src/app.ts'],
      body: 'Initial body.',
    });
    fs.writeFileSync(path.join(root, 'src', 'app.ts'), 'export const ok = false;\n', 'utf8');

    const snap = buildDashboardHealthSnapshot(root);
    expect(snap.freshness.knowledge.stale).toBe(1);
    expect(snap.freshness.subsystems).toEqual({ total: 1, fresh: 0, stale: 0, missing: 1 });
    expect(snap.findings.some((f) => f.id === 'freshness-stale-knowledge' && f.recommendedCommand === 'crucible knowledge check')).toBe(true);
    expect(snap.findings.some((f) => f.id === 'freshness-subsystems' && f.recommendedCommand === 'crucible subsystems')).toBe(true);
    for (const f of snap.findings) {
      expect('targetTab' in f).toBe(false);
      expect('targetSubView' in f).toBe(false);
    }
  });

  it('emits freshness-probe-unknown warn finding when freshness probes throw', () => {
    const root = makeTempRepo({ withDb: true });
    const snap = buildDashboardHealthSnapshot(root, {
      config: DEFAULT_CONFIG,
      probes: {
        auditKnowledgeStore: () => { throw new Error('knowledge unreadable'); },
        buildSubsystemsBoardSnapshot: () => { throw new Error('subsystems unreadable'); },
      },
    });
    expect(snap.overallStatus).toBe('warn');
    const finding = snap.findings.find((f) => f.id === 'freshness-probe-unknown');
    expect(finding).toMatchObject({
      category: 'freshness',
      severity: 'warn',
      recommendedCommand: 'crucible doctor --md',
    });
    expect(finding!.detail).toContain('unknown');
    expect(finding!.detail).toContain('knowledge unreadable');
    expect(finding!.detail).toContain('subsystems unreadable');
    expect('targetTab' in finding!).toBe(false);
    expect('targetSubView' in finding!).toBe(false);
  });
});

describe('retained overview', retainedOverview);
