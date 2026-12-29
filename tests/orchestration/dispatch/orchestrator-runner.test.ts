import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../../../src/cli.js';
import { DEFAULT_CONFIG } from '../../../src/config.js';
import {
  approveOrchestratorGate,
  checkPidWorkerAlive,
  claimNextOrchestratorDispatches,
  completeOrchestratorSession,
  extractPendingHumanDecisionsFromDb,
  getOrchestratorSnapshot,
  reconcileStaleOrchestratorSessions,
  retryOrchestratorItem,
  submitOrchestratorRequest,
} from '../../../src/orchestration/queue/orchestrator.js';
import {
  ForgeBaseOriginMismatchError,
  ForgeCircuitBreakerError,
  ForgeWriteScopeError,
  ForgeWorkerBlockedError,
  ForgeProtectedPathsOnlyError,
  ForgeProtectedTargetScopeError,
  ForgeSpecLintError,
  resolveSurgeonTimeoutMs,
  runForgeTask,
  type ForgeTaskResult,
} from '../../../src/execution/forge/forge.js';
import {
  defaultDesignWorker,
  defaultImplWorker,
  defaultReviewWorker,
  isNonRecoverableImplError,
  runOrchestratorLoop,
  runOrchestratorTick,
  type OrchestratorLoopResult,
  type OrchestratorWorkerAdapters,
} from '../../../src/orchestration/dispatch/orchestrator-runner.js';
import { issueOrReviseWorkOrder, recordHumanDecision, recordProductQualityAlert, recordProductRuling } from '../../../src/governance/protocol/protocol-ledger.js';
import { MAX_BATCH_INTEGRATION_TRIAGE_ATTEMPTS } from '../../../src/orchestration/integration/integration-batch.js';
import { withStateDb, type OrchestratorItemRecord } from '../../../src/infrastructure/database/state-db.js';
import { readTaskStatus, writeTaskStatus } from '../../../src/infrastructure/database/state-snapshot.js';
import { detectForeignDefaultBaseAncestry, getWorktreePath, runGit, startWorktree } from '../../../src/execution/worktree/worktree.js';

const tempDirs: string[] = [];

function mkRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-orch-runner-'));
  tempDirs.push(dir);
  return dir;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function findDeadPid(): number {
  for (const candidate of [2_147_483_640, 2_147_483_600, 999_999, 888_888, 777_777]) {
    if (checkPidWorkerAlive(`pid:${candidate}`) === false) return candidate;
  }
  throw new Error('Could not find an unused PID for ESRCH test.');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('orchestrator worker pipeline — parallel impl, scope serialization, and serial merge', () => {
  it('executes two disjoint IMPL_QUEUED items concurrently in a single tick', async () => {
    const repo = mkRepo();
    submitOrchestratorRequest(repo, {
      slug: 'impl-a',
      title: 'Impl A',
      skipDesign: true,
      specPath: 'specs/impl-a.md',
      scopeGlobs: ['src/mod-a.ts'],
      gatePolicy: { mergeApproval: 'auto' },
    });
    submitOrchestratorRequest(repo, {
      slug: 'impl-b',
      title: 'Impl B',
      skipDesign: true,
      specPath: 'specs/impl-b.md',
      scopeGlobs: ['src/mod-b.ts'],
      gatePolicy: { mergeApproval: 'auto' },
    });

    let active = 0;
    let maxActive = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => { releaseBarrier = resolve; });

    const tick = await runOrchestratorTick(repo, {
      limits: { maxConcurrentImpl: 2 },
      adapters: {
        runImpl: async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          if (active === 2) releaseBarrier();
          await Promise.race([barrier, delay(500)]);
          active -= 1;
          return { outcome: 'COMPLETED', note: 'impl ok' };
        },
      },
    });

    expect(tick.claimedCount).toBe(2);
    expect(maxActive).toBe(2);
    expect(tick.results.every((r) => r.outcome === 'COMPLETED')).toBe(true);
    expect(tick.activeCounts.impl).toBe(0);

    const snap = getOrchestratorSnapshot(repo);
    expect(snap.activeSessions).toEqual([]);
    expect(snap.items.every((i) => i.stage === 'MERGE_QUEUED')).toBe(true);
  });

  it('serializes overlapping scopes and shared hotspots across ticks in drain mode', async () => {
    const repo = mkRepo();
    submitOrchestratorRequest(repo, {
      slug: 'hot-a',
      title: 'Hotspot A',
      skipDesign: true,
      specPath: 'specs/hot-a.md',
      scopeGlobs: ['src/a.ts', 'src/types.ts'],
      gatePolicy: { mergeApproval: 'manual' },
    });
    submitOrchestratorRequest(repo, {
      slug: 'hot-b',
      title: 'Hotspot B',
      skipDesign: true,
      specPath: 'specs/hot-b.md',
      scopeGlobs: ['src/b.ts', 'src/types.ts'],
      gatePolicy: { mergeApproval: 'manual' },
    });

    let activeImpl = 0;
    let maxActiveImpl = 0;
    const order: string[] = [];

    const res = await runOrchestratorLoop(repo, {
      mode: 'drain',
      limits: { maxConcurrentImpl: 2 },
      adapters: {
        runImpl: async (dispatch) => {
          activeImpl += 1;
          maxActiveImpl = Math.max(maxActiveImpl, activeImpl);
          order.push(dispatch.item.slug);
          await delay(15);
          activeImpl -= 1;
          return { outcome: 'COMPLETED', note: 'verified' };
        },
      },
    });

    expect(maxActiveImpl).toBe(1);
    expect(order).toHaveLength(2);
    expect(res.failed).toEqual([]);
    expect(res.completed).toHaveLength(2);
    expect(res.ticksExecuted).toBeGreaterThanOrEqual(2);
    expect(res.snapshot.items.every((i) => i.stage === 'AWAITING_MERGE_APPROVAL')).toBe(true);
  });

  it('drains multiple MERGE_QUEUED items strictly one-by-one (max concurrent merge = 1)', async () => {
    const repo = mkRepo();
    for (const slug of ['merge-1', 'merge-2', 'merge-3']) {
      submitOrchestratorRequest(repo, {
        slug,
        title: slug,
        skipDesign: true,
        specPath: `specs/${slug}.md`,
        scopeGlobs: [`src/${slug}.ts`],
        gatePolicy: { mergeApproval: 'auto' },
      });
    }

    // Complete impl for all three so they land in MERGE_QUEUED
    await runOrchestratorLoop(repo, {
      mode: 'drain',
      skipMerge: true,
      limits: { maxConcurrentImpl: 3 },
      adapters: {
        runImpl: async () => ({ outcome: 'COMPLETED', note: 'impl ok' }),
      },
    });

    let activeMerge = 0;
    let maxActiveMerge = 0;
    const mergedSlugs: string[] = [];

    const res = await runOrchestratorLoop(repo, {
      mode: 'drain',
      limits: { maxConcurrentMerge: 4 }, // Control plane clamps merge concurrency to 1
      adapters: {
        runMerge: async (dispatch) => {
          activeMerge += 1;
          maxActiveMerge = Math.max(maxActiveMerge, activeMerge);
          await delay(10);
          mergedSlugs.push(dispatch.item.slug);
          activeMerge -= 1;
          return { outcome: 'COMPLETED', note: `Merged ${dispatch.item.slug}` };
        },
      },
    });

    expect(maxActiveMerge).toBe(1);
    expect(mergedSlugs).toEqual(['merge-1', 'merge-2', 'merge-3']);
    expect(res.completed).toHaveLength(3);
    expect(res.failed).toEqual([]);
    expect(res.ticksExecuted).toBe(4); // 3 serial merges + 1 final empty tick

    const allItems = getOrchestratorSnapshot(repo, { includeTerminal: true }).items;
    expect(allItems.every((i) => i.stage === 'MERGED')).toBe(true);
  });

  it('defers MERGE_QUEUED items with merge_disabled when skipMerge is true while running design/impl', async () => {
    const repo = mkRepo();
    submitOrchestratorRequest(repo, {
      slug: 'ready-merge',
      title: 'Ready Merge',
      skipDesign: true,
      specPath: 'specs/ready-merge.md',
      scopeGlobs: ['src/m.ts'],
      gatePolicy: { mergeApproval: 'auto' },
    });
    const claim = claimNextOrchestratorDispatches(repo);
    completeOrchestratorSession(repo, { sessionId: claim.claimed[0]!.session.id, outcome: 'COMPLETED' });

    submitOrchestratorRequest(repo, {
      slug: 'design-only',
      title: 'Design Only',
      complexity: 'simple',
      scopeGlobs: ['src/d.ts'],
      gatePolicy: { designApproval: 'manual' },
    });

    let mergeCalled = false;
    const tick = await runOrchestratorTick(repo, {
      skipMerge: true,
      adapters: {
        runDesign: async () => ({ outcome: 'COMPLETED', specPath: 'specs/design-only.md', scopeGlobs: ['src/d.ts'] }),
        runMerge: async () => {
          mergeCalled = true;
          return { outcome: 'COMPLETED' };
        },
      },
    });

    expect(mergeCalled).toBe(false);
    expect(tick.claimedCount).toBe(1);
    expect(tick.results[0]!.item.slug).toBe('design-only');
    expect(tick.deferred).toEqual([
      expect.objectContaining({ slug: 'ready-merge', lane: 'merge', reason: 'merge_disabled' }),
    ]);
  });
});

describe('orchestrator end-to-end drain pipeline, failure isolation, retry, and reconciliation', () => {
  it('drains simple auto-gate item to MERGED and pauses standard item at AWAITING_DESIGN_APPROVAL', async () => {
    const repo = mkRepo();
    submitOrchestratorRequest(repo, {
      slug: 'simple-auto',
      title: 'Simple Auto',
      complexity: 'simple',
      scopeGlobs: ['src/simple.ts'],
      gatePolicy: { designApproval: 'auto', mergeApproval: 'auto' },
    });
    submitOrchestratorRequest(repo, {
      slug: 'std-gated',
      title: 'Standard Gated',
      complexity: 'standard',
      scopeGlobs: ['src/std.ts'],
    });

    const adapters: OrchestratorWorkerAdapters = {
      runDesign: async (d) => ({ outcome: 'COMPLETED', specPath: `specs/${d.item.slug}.md`, scopeGlobs: d.item.scopeGlobs }),
      runImpl: async () => ({ outcome: 'COMPLETED', note: 'forge passed' }),
      runMerge: async (d) => ({ outcome: 'COMPLETED', note: `Merged ${d.item.slug}` }),
    };

    const firstDrain = await runOrchestratorLoop(repo, { mode: 'drain', adapters });
    expect(firstDrain.failed).toEqual([]);
    expect(firstDrain.stoppedByLimit).toBe(false);

    const allAfterFirst = new Map(
      getOrchestratorSnapshot(repo, { includeTerminal: true }).items.map((i) => [i.slug, i]),
    );
    expect(allAfterFirst.get('simple-auto')?.stage).toBe('MERGED');
    expect(allAfterFirst.get('std-gated')?.stage).toBe('AWAITING_DESIGN_APPROVAL');

    // Approve design gate -> next drain advances std-gated to AWAITING_MERGE_APPROVAL
    approveOrchestratorGate(repo, 'std-gated');
    const secondDrain = await runOrchestratorLoop(repo, { mode: 'drain', adapters });
    expect(secondDrain.failed).toEqual([]);
    const stdAfterSecond = getOrchestratorSnapshot(repo).items.find((i) => i.slug === 'std-gated');
    expect(stdAfterSecond?.stage).toBe('AWAITING_MERGE_APPROVAL');
  });

  it('isolates thrown impl errors, avoids dangling sessions, and retries cleanly', async () => {
    const repo = mkRepo();
    submitOrchestratorRequest(repo, {
      slug: 'flaky-impl',
      title: 'Flaky Impl',
      skipDesign: true,
      specPath: 'specs/flaky-impl.md',
      scopeGlobs: ['src/flaky.ts'],
      gatePolicy: { mergeApproval: 'manual' },
    });

    const failTick = await runOrchestratorTick(repo, {
      maxAutoRecoveries: 0,
      adapters: {
        runImpl: async () => { throw new Error('typecheck crashed'); },
      },
    });
    expect(failTick.results).toHaveLength(1);
    expect(failTick.results[0]!.outcome).toBe('FAILED');
    expect(failTick.results[0]!.item.stage).toBe('VERIFY_FAILED');
    expect(failTick.results[0]!.item.blockedReason).toBe('typecheck crashed');
    expect(failTick.results[0]!.session.status).toBe('FAILED');
    expect(getOrchestratorSnapshot(repo).activeSessions).toEqual([]);

    const retried = retryOrchestratorItem(repo, 'flaky-impl');
    expect(retried.stage).toBe('IMPL_QUEUED');
    expect(retried.blockedReason).toBeNull();
    expect(retried.activeSessionId).toBeNull();

    // Cannot retry an item that is already queued
    expect(() => retryOrchestratorItem(repo, 'flaky-impl')).toThrow(/Cannot retry/);

    const okTick = await runOrchestratorTick(repo, {
      adapters: {
        runImpl: async () => ({ outcome: 'COMPLETED', note: 'fixed' }),
      },
    });
    expect(okTick.results[0]!.outcome).toBe('COMPLETED');
    expect(okTick.results[0]!.item.stage).toBe('AWAITING_MERGE_APPROVAL');
  });

  it('isolates merge failures without blocking unrelated impl items and retries back to MERGE_QUEUED', async () => {
    const repo = mkRepo();
    submitOrchestratorRequest(repo, {
      slug: 'merge-fail',
      title: 'Merge Fail',
      skipDesign: true,
      specPath: 'specs/merge-fail.md',
      scopeGlobs: ['src/mf.ts'],
      gatePolicy: { mergeApproval: 'auto' },
    });
    const c1 = claimNextOrchestratorDispatches(repo);
    completeOrchestratorSession(repo, { sessionId: c1.claimed[0]!.session.id, outcome: 'COMPLETED' });

    submitOrchestratorRequest(repo, {
      slug: 'other-impl',
      title: 'Other Impl',
      skipDesign: true,
      specPath: 'specs/other-impl.md',
      scopeGlobs: ['src/other.ts'],
      gatePolicy: { mergeApproval: 'manual' },
    });

    const tick = await runOrchestratorTick(repo, {
      adapters: {
        runMerge: async () => ({ outcome: 'FAILED', blockedReason: 'rebase conflict on main' }),
        runImpl: async () => ({ outcome: 'COMPLETED', note: 'impl succeeded' }),
      },
    });

    const bySlug = new Map(tick.results.map((r) => [r.item.slug, r]));
    expect(bySlug.get('merge-fail')?.item.stage).toBe('BLOCKED');
    expect(bySlug.get('merge-fail')?.item.blockedReason).toBe('rebase conflict on main');
    expect(bySlug.get('other-impl')?.item.stage).toBe('AWAITING_MERGE_APPROVAL');

    // Retry infers MERGE_QUEUED from the most recent FAILED merge session
    const retried = retryOrchestratorItem(repo, 'merge-fail');
    expect(retried.stage).toBe('MERGE_QUEUED');

    // Also verify task event was recorded
    const events = withStateDb(repo, (db) => db.listTaskEvents({ slug: 'merge-fail' }));
    expect(events.some((e) => e.eventType === 'orchestrator_retry')).toBe(true);
  });

  it('reconciles timed-out and dead-worker sessions while leaving fresh alive sessions untouched', () => {
    const repo = mkRepo();
    submitOrchestratorRequest(repo, {
      slug: 'stale-impl',
      title: 'Stale Impl',
      skipDesign: true,
      specPath: 'specs/stale-impl.md',
      scopeGlobs: ['src/stale.ts'],
    });
    submitOrchestratorRequest(repo, {
      slug: 'dead-design',
      title: 'Dead Design',
      scopeGlobs: ['src/dead.ts'],
    });
    submitOrchestratorRequest(repo, {
      slug: 'fresh-design',
      title: 'Fresh Design',
      scopeGlobs: ['src/fresh.ts'],
    });

    claimNextOrchestratorDispatches(repo, {
      limits: { maxConcurrentDesign: 1, maxConcurrentImpl: 1 },
      workerRef: 'worker-old',
      now: '2026-12-07T00:00:00.000Z',
    });
    // Claim remaining fresh design item at a later timestamp
    claimNextOrchestratorDispatches(repo, {
      limits: { maxConcurrentDesign: 2, maxConcurrentImpl: 1 },
      workerRef: 'worker-alive',
      now: '2026-12-07T00:55:00.000Z',
    });

    // At 01:00:00Z with staleAfterMs=1_800_000 (30m):
    // - stale-impl (started 00:00, worker-old) -> timed out -> VERIFY_FAILED
    // - dead-design (started 00:00, worker-old) -> worker dead + timed out -> BLOCKED
    // - fresh-design (started 00:55, worker-alive) -> alive & 5m old -> untouched
    const res = reconcileStaleOrchestratorSessions(repo, {
      staleAfterMs: 1_800_000,
      now: '2026-12-07T01:00:00.000Z',
      isWorkerAlive: (ref) => ref === 'worker-alive',
    });

    expect(res.reconciled).toHaveLength(2);
    const bySlug = new Map(res.reconciled.map((r) => [r.item.slug, r]));
    expect(bySlug.get('stale-impl')?.item.stage).toBe('VERIFY_FAILED');
    expect(bySlug.get('stale-impl')?.session.status).toBe('FAILED');
    expect(bySlug.get('stale-impl')?.session.note).toBe('Reconciled stale session');
    expect(bySlug.get('dead-design')?.item.stage).toBe('BLOCKED');

    const snap = getOrchestratorSnapshot(repo);
    expect(snap.activeSessions).toHaveLength(1);
    expect(snap.activeSessions[0]!.slug).toBe('fresh-design');
  });
});

describe('defaultDesignWorker and CLI orchestrate run / retry / reconcile', () => {
  it('creates an initial spec draft when missing and extracts Target Scope when spec exists', async () => {
    const repo = mkRepo();
    // Case 1: missing spec -> writes draft
    submitOrchestratorRequest(repo, {
      slug: 'draft-spec',
      title: 'Draft Spec Feature',
      requestText: 'Implement draft spec behavior',
      complexity: 'simple',
      scopeGlobs: ['src/draft.ts'],
    });
    const c1 = claimNextOrchestratorDispatches(repo);
    const out1 = await defaultDesignWorker(c1.claimed[0]!, { repoRoot: repo, workerRef: 'test' });
    expect(out1.outcome).toBe('COMPLETED');
    expect(out1.specPath).toBe('specs/draft-spec.md');
    const written = fs.readFileSync(path.join(repo, 'specs', 'draft-spec.md'), 'utf8');
    expect(written).toContain('# Draft Spec Feature (`draft-spec`)');
    expect(written).toContain('- **Complexity:** `simple`');
    expect(written).toContain('- **Target Scope:** `src/draft.ts`');
    expect(written).toContain('Implement draft spec behavior');
    completeOrchestratorSession(repo, {
      sessionId: c1.claimed[0]!.session.id,
      outcome: 'COMPLETED',
      ...(out1.specPath !== undefined ? { specPath: out1.specPath } : {}),
      ...(out1.scopeGlobs !== undefined ? { scopeGlobs: out1.scopeGlobs } : {}),
    });

    // Case 2: existing spec with empty item.scopeGlobs -> extracts Target Scope
    const existingSpecPath = path.join(repo, 'specs', 'existing-spec.md');
    fs.writeFileSync(
      existingSpecPath,
      [
        '# Existing Feature (`existing-spec`)',
        '',
        '- **Complexity:** `standard`',
        '- **Target Scope:** `src/alpha.ts`, `src/beta/**`',
        '',
        '## Goals',
        '- Do something.',
      ].join('\n'),
      'utf8',
    );
    submitOrchestratorRequest(repo, {
      slug: 'existing-spec',
      title: 'Existing Feature',
      complexity: 'standard',
    });
    const c2 = claimNextOrchestratorDispatches(repo);
    const out2 = await defaultDesignWorker(c2.claimed[0]!, { repoRoot: repo, workerRef: 'test' });
    expect(out2.outcome).toBe('COMPLETED');
    expect(out2.specPath).toBe('specs/existing-spec.md');
    expect(out2.scopeGlobs).toEqual(['src/alpha.ts', 'src/beta/**']);
  });

  it('supports CLI orchestrate run, retry, and reconcile with --json and exit codes', async () => {
    const repo = mkRepo();
    const execCli = async (
      args: string[],
      adapters?: OrchestratorWorkerAdapters,
    ): Promise<{ code: number; out: string }> => {
      let out = '';
      const code = await runCli([...args, '--repo', repo], {
        writeOut: (t) => { out += t; },
        writeErr: () => {},
        ...(adapters ? { orchestratorAdapters: adapters } : {}),
      });
      return { code, out };
    };

    // Submit an item that will fail in impl
    submitOrchestratorRequest(repo, {
      slug: 'cli-run-item',
      title: 'CLI Run Item',
      skipDesign: true,
      specPath: 'specs/cli-run-item.md',
      scopeGlobs: ['src/cli-run.ts'],
      gatePolicy: { mergeApproval: 'manual' },
    });

    // Both --once and --process-queue should error
    await expect(execCli(['queue', 'run', '--once', '--process-queue'])).rejects.toThrow(/Cannot specify both --once and --process-queue/);

    // Failing worker exhausts default auto-recovery budget and returns exit code 1
    let cliFailAttempts = 0;
    const failRun = await execCli(
      ['queue', 'run', '--process-queue', '--json'],
      { runImpl: async () => { cliFailAttempts += 1; return { outcome: 'FAILED', blockedReason: 'boom' }; } },
    );
    expect(cliFailAttempts).toBe(3);
    expect(failRun.code).toBe(1);
    const failJson = JSON.parse(failRun.out) as OrchestratorLoopResult;
    expect(failJson.failed).toHaveLength(1);
    expect(failJson.failed[0]!.item.stage).toBe('VERIFY_FAILED');

    // CLI retry re-queues to IMPL_QUEUED
    const retryRes = await execCli(['queue', 'retry', 'cli-run-item', '--stage', 'impl', '--json']);
    expect(retryRes.code).toBe(0);
    const retried = JSON.parse(retryRes.out) as OrchestratorItemRecord;
    expect(retried.stage).toBe('IMPL_QUEUED');

    // Succeeding worker returns exit code 0
    const okRun = await execCli(
      ['queue', 'run', '--once', '--json'],
      { runImpl: async () => ({ outcome: 'COMPLETED', note: 'ok' }) },
    );
    expect(okRun.code).toBe(0);
    const okJson = JSON.parse(okRun.out) as OrchestratorLoopResult;
    expect(okJson.completed).toHaveLength(1);
    expect(okJson.failed).toHaveLength(0);

    // Create a stale running session and reconcile via CLI
    submitOrchestratorRequest(repo, { slug: 'cli-stale', title: 'CLI Stale' });
    claimNextOrchestratorDispatches(repo, { now: '2026-01-01T00:00:00.000Z' });
    const recRes = await execCli(['queue', 'reconcile', '--stale-ms', '1000', '--json']);
    expect(recRes.code).toBe(0);
    const recJson = JSON.parse(recRes.out) as { reconciled: Array<{ item: OrchestratorItemRecord }> };
    expect(recJson.reconciled).toHaveLength(1);
    expect(recJson.reconciled[0]!.item.slug).toBe('cli-stale');
    expect(recJson.reconciled[0]!.item.stage).toBe('BLOCKED');
  });

  it('probes PID liveness, reconciles dead PIDs with WORKER_RUNNING sync, protects live PIDs, and exposes claimedCount/watchdog', async () => {
    const deadPid = findDeadPid();
    const pidCases: Array<[string | null, boolean | null]> = [
      [null, null],
      ['worker-name', null],
      ['pid:0', null],
      ['pid:9999999999', null],
      [`pid:${process.pid}`, true],
      [`pid:${deadPid}`, false],
    ];
    for (const [ref, expected] of pidCases) {
      expect(checkPidWorkerAlive(ref), `checkPidWorkerAlive(${String(ref)})`).toBe(expected);
    }

    const repo = mkRepo();
    submitOrchestratorRequest(repo, {
      slug: 'dead-impl', title: 'Dead Impl', skipDesign: true, specPath: 'specs/dead-impl.md', scopeGlobs: ['src/shared.ts'],
    });
    submitOrchestratorRequest(repo, {
      slug: 'live-impl', title: 'Live Impl', skipDesign: true, specPath: 'specs/live-impl.md', scopeGlobs: ['src/live.ts'],
    });
    submitOrchestratorRequest(repo, {
      slug: 'nonpid-design', title: 'NonPID Design', scopeGlobs: ['src/np.ts'],
    });

    claimNextOrchestratorDispatches(repo, {
      limits: { maxConcurrentImpl: 1, maxConcurrentDesign: 0 },
      workerRef: `pid:${deadPid}`,
      now: '2026-12-07T00:00:00.000Z',
    });
    claimNextOrchestratorDispatches(repo, {
      limits: { maxConcurrentImpl: 2, maxConcurrentDesign: 0 },
      workerRef: `pid:${process.pid}`,
      now: '2026-12-07T00:00:00.000Z',
    });
    claimNextOrchestratorDispatches(repo, {
      limits: { maxConcurrentImpl: 0, maxConcurrentDesign: 1 },
      workerRef: 'worker-legacy',
      now: '2026-12-07T00:00:00.000Z',
    });

    withStateDb(repo, (db) => {
      for (const slug of ['dead-impl', 'live-impl']) {
        db.upsertTaskStatus({
          slug, phase: 'WORKER_RUNNING', headSha: null, verifiedSha: null,
          verifyPassed: null, verifyAttempts: 0, note: 'running', updatedAt: '2026-12-07T00:00:00.000Z',
        }, false);
      }
      db.upsertTaskStatus({
        slug: 'nonpid-design', phase: 'VERIFIED_READY', headSha: null, verifiedSha: null,
        verifyPassed: true, verifyAttempts: 1, note: 'ready', updatedAt: '2026-12-07T00:00:00.000Z',
      }, false);
    });

    // 1. deadOnly skips non-PID even when stale, protects live PID, and reconciles dead PID even before staleAfterMs
    const deadOnlyRec = reconcileStaleOrchestratorSessions(repo, {
      staleAfterMs: 1_800_000,
      now: '2026-12-07T00:01:00.000Z',
      deadOnly: true,
    });
    expect(deadOnlyRec.reconciled.map((r) => r.item.slug)).toEqual(['dead-impl']);
    expect(deadOnlyRec.reconciled[0]!.item.stage).toBe('VERIFY_FAILED');
    withStateDb(repo, (db) => {
      const deadStatus = db.getTaskStatus('dead-impl');
      expect(deadStatus?.phase).toBe('VERIFY_FAILED');
      expect(deadStatus?.updatedAt).toBe('2026-12-07T00:01:00.000Z');
      expect(db.getTaskStatus('live-impl')?.phase).toBe('WORKER_RUNNING');
      expect(db.listTaskEvents({ slug: 'dead-impl' }).some((e) => e.eventType === 'orchestrator_reconcile')).toBe(true);
    });

    // 2. Timeout sweep (staleAfterMs > 0) reconciles non-PID but still protects live PID
    const timeoutRec = reconcileStaleOrchestratorSessions(repo, {
      staleAfterMs: 1_800_000,
      now: '2026-12-07T01:00:00.000Z',
    });
    expect(timeoutRec.reconciled.map((r) => r.item.slug)).toEqual(['nonpid-design']);
    withStateDb(repo, (db) => {
      expect(db.getTaskStatus('nonpid-design')?.phase).toBe('VERIFIED_READY');
      expect(db.getTaskStatus('live-impl')?.phase).toBe('WORKER_RUNNING');
    });

    // 3. Explicit staleAfterMs: 0 reconciles live PID (unless deadOnly: true)
    expect(reconcileStaleOrchestratorSessions(repo, { staleAfterMs: 0, deadOnly: true, now: '2026-12-07T01:01:00.000Z' }).reconciled).toEqual([]);
    const zeroRec = reconcileStaleOrchestratorSessions(repo, { staleAfterMs: 0, now: '2026-12-07T01:02:00.000Z' });
    expect(zeroRec.reconciled.map((r) => r.item.slug)).toEqual(['live-impl']);
    expect(withStateDb(repo, (db) => db.getTaskStatus('live-impl')?.phase)).toBe('VERIFY_FAILED');

    // 4. runOrchestratorTick auto-reconciles dead PID before claiming overlapping scope, and runOrchestratorLoop tracks claimedCount
    const autoRepo = mkRepo();
    submitOrchestratorRequest(autoRepo, {
      slug: 'crashed-holder', title: 'Crashed', skipDesign: true, specPath: 'specs/crashed.md', scopeGlobs: ['src/shared.ts'],
    });
    claimNextOrchestratorDispatches(autoRepo, { workerRef: `pid:${deadPid}`, now: '2026-12-07T00:00:00.000Z' });
    withStateDb(autoRepo, (db) => {
      db.upsertTaskStatus({
        slug: 'crashed-holder', phase: 'WORKER_RUNNING', headSha: null, verifiedSha: null,
        verifyPassed: null, verifyAttempts: 0, note: 'running', updatedAt: '2026-12-07T00:00:00.000Z',
      }, false);
    });
    submitOrchestratorRequest(autoRepo, {
      slug: 'next-waiter', title: 'Next', skipDesign: true, specPath: 'specs/next.md', scopeGlobs: ['src/shared.ts'],
      gatePolicy: { mergeApproval: 'auto' },
    });

    const loopRes = await runOrchestratorLoop(autoRepo, {
      mode: 'drain',
      adapters: {
        runImpl: async () => ({ outcome: 'COMPLETED', note: 'impl ok' }),
        runMerge: async () => ({ outcome: 'COMPLETED', note: 'merged' }),
      },
    });
    expect(loopRes.claimedCount).toBe(2); // impl + merge for next-waiter
    expect(withStateDb(autoRepo, (db) => db.getOrchestratorItemBySlug('crashed-holder')?.stage)).toBe('VERIFY_FAILED');
    expect(withStateDb(autoRepo, (db) => db.getTaskStatus('crashed-holder')?.phase)).toBe('VERIFY_FAILED');
    expect(withStateDb(autoRepo, (db) => db.getOrchestratorItemBySlug('next-waiter')?.stage)).toBe('MERGED');

    const idleLoop = await runOrchestratorLoop(autoRepo, { mode: 'once' });
    expect(idleLoop.claimedCount).toBe(0);

    // 5. CLI orchestrate run arms watchdog (> 300_000 for once, larger for drain, clamped to 32-bit max)
    const armed: number[] = [];
    const runWithWatchdog = (args: string[]) => runCli([...args, '--repo', autoRepo], {
      writeOut: () => {},
      writeErr: () => {},
      armWatchdog: (ms) => { armed.push(ms); },
      runOrchestrator: async () => ({
        mode: 'once', ticksExecuted: 1, claimedCount: 0, completed: [], failed: [],
        stoppedByLimit: false, snapshot: getOrchestratorSnapshot(autoRepo),
      }),
    });
    expect(await runWithWatchdog(['queue', 'run', '--once'])).toBe(0);
    expect(await runWithWatchdog(['queue', 'run', '--process-queue', '--max-ticks', '2'])).toBe(0);
    expect(await runWithWatchdog(['queue', 'run', '--process-queue', '--max-ticks', '1000'])).toBe(0);
    expect(armed[0]!).toBeGreaterThan(300_000);
    expect(armed[1]!).toBeGreaterThan(armed[0]!);
    expect(armed[2]!).toBe(2_147_483_647);
  });

  it('auto-recovers merge requalification to IMPL_QUEUED and completes to MERGED in drain mode without surfacing a failed stop', async () => {
    const repo = mkRepo();
    submitOrchestratorRequest(repo, {
      slug: 'self-heal',
      title: 'Self Heal',
      skipDesign: true,
      specPath: 'specs/self-heal.md',
      scopeGlobs: ['src/self-heal.ts'],
      gatePolicy: { mergeApproval: 'auto' },
    });

    const events: string[] = [];
    let mergeCalls = 0;
    const res = await runOrchestratorLoop(repo, {
      mode: 'drain',
      adapters: {
        runImpl: async () => {
          events.push('impl');
          return { outcome: 'COMPLETED', note: 'impl verified' };
        },
        runMerge: async () => {
          mergeCalls += 1;
          events.push(`merge#${mergeCalls}`);
          if (mergeCalls === 1) {
            return {
              outcome: 'FAILED',
              blockedReason: 'Worktree "self-heal" was rebased onto "main" (abc1234) and requires requalification of Layer-2 E2E verification before accept.',
            };
          }
          return { outcome: 'COMPLETED', note: 'Merged abcdef0' };
        },
      },
    });

    expect(events).toEqual(['impl', 'merge#1', 'impl', 'merge#2']);
    expect(res.failed).toEqual([]);
    expect(res.completed.map((c) => `${c.lane}:${c.item.slug}`)).toEqual([
      'impl:self-heal',
      'impl:self-heal',
      'merge:self-heal',
    ]);
    const finalItem = getOrchestratorSnapshot(repo, { includeTerminal: true }).items.find((i) => i.slug === 'self-heal');
    expect(finalItem?.stage).toBe('MERGED');
  });

  it('halts in VERIFY_FAILED with a single failed entry after exhausting bounded impl auto-recoveries', async () => {
    const repo = mkRepo();
    submitOrchestratorRequest(repo, {
      slug: 'always-fail',
      title: 'Always Fail',
      skipDesign: true,
      specPath: 'specs/always-fail.md',
      scopeGlobs: ['src/always-fail.ts'],
    });

    let attempts = 0;
    const res = await runOrchestratorLoop(repo, {
      mode: 'drain',
      maxAutoRecoveries: 2,
      adapters: {
        runImpl: async () => {
          attempts += 1;
          return { outcome: 'FAILED', blockedReason: `fail-${attempts}` };
        },
      },
    });

    expect(attempts).toBe(3);
    expect(res.completed).toEqual([]);
    expect(res.failed).toHaveLength(1);
    expect(res.failed[0]!.item.stage).toBe('VERIFY_FAILED');
    expect(res.failed[0]!.item.blockedReason).toBe('fail-3');
    expect(res.failed[0]!.recovered).toBeUndefined();
  });

  it('classifies non-recoverable Forge impl errors, halts on attempt 1 without auto-recover, and recovers after retry reset', async () => {
    const sampleLintError = () => new ForgeSpecLintError('s', 'specs/s.md', {
      slug: 's',
      passed: false,
      errors: [{ severity: 'error', code: 'missing_scope', message: 'missing target scope' }],
      warnings: [],
      coreFileCount: 0,
      testFileCount: 0,
      boundDomains: [],
      blockingInvariantCount: 0,
    });
    const forgeErrors: Array<{ slug: string; makeError: () => Error }> = [
      { slug: 'err-breaker', makeError: () => new ForgeCircuitBreakerError('err-breaker', 2, 2) },
      { slug: 'err-lint', makeError: sampleLintError },
      { slug: 'err-scope', makeError: () => new ForgeWriteScopeError('err-scope') },
      { slug: 'err-prot-only', makeError: () => new ForgeProtectedPathsOnlyError('err-prot-only', ['docs/rubrics/review.md']) },
      { slug: 'err-prot-scope', makeError: () => new ForgeProtectedTargetScopeError('err-prot-scope', ['docs/ontology/core.md'], ['docs/ontology/core.md']) },
    ];

    for (const tc of forgeErrors) {
      expect(isNonRecoverableImplError(tc.makeError()), tc.slug).toBe(true);
      const nameOnly = new Error('msg');
      nameOnly.name = tc.makeError().name;
      expect(isNonRecoverableImplError(nameOnly), `${tc.slug} nameOnly`).toBe(true);
    }
    expect(isNonRecoverableImplError(new Error('generic failure'))).toBe(false);
    expect(isNonRecoverableImplError('string error')).toBe(false);

    // Each of the 4 Forge errors halts on attempt 1 in VERIFY_FAILED with zero orchestrator_auto_recover events/claims.
    for (const tc of forgeErrors) {
      const repo = mkRepo();
      const item = submitOrchestratorRequest(repo, {
        slug: tc.slug,
        title: tc.slug,
        skipDesign: true,
        specPath: `specs/${tc.slug}.md`,
        scopeGlobs: [`src/${tc.slug}.ts`],
      });
      let attempts = 0;
      const res = await runOrchestratorLoop(repo, {
        mode: 'drain',
        maxAutoRecoveries: 2,
        adapters: {
          runImpl: async () => {
            attempts += 1;
            throw tc.makeError();
          },
        },
      });
      expect(attempts, tc.slug).toBe(1);
      expect(res.completed, tc.slug).toEqual([]);
      expect(res.failed, tc.slug).toHaveLength(1);
      expect(res.failed[0]!.item.stage, tc.slug).toBe('VERIFY_FAILED');
      withStateDb(repo, (db) => {
        expect(db.listTaskEvents({ slug: tc.slug }).filter((e) => e.eventType === 'orchestrator_auto_recover'), tc.slug).toEqual([]);
        expect(db.listLifecycleActionClaims({ targetRef: item.id, actionKind: 'orchestrator-auto-recover' }), tc.slug).toEqual([]);
      });
    }

    // Contrast: generic thrown Error still auto-recovers up to maxAutoRecoveries.
    const genericRepo = mkRepo();
    submitOrchestratorRequest(genericRepo, {
      slug: 'generic-transient',
      title: 'Generic Transient',
      skipDesign: true,
      specPath: 'specs/generic-transient.md',
      scopeGlobs: ['src/gt.ts'],
    });
    let genericAttempts = 0;
    const genericRes = await runOrchestratorLoop(genericRepo, {
      mode: 'drain',
      maxAutoRecoveries: 2,
      adapters: {
        runImpl: async () => {
          genericAttempts += 1;
          if (genericAttempts < 2) throw new Error('transient network hiccup');
          return { outcome: 'COMPLETED', note: 'recovered ok' };
        },
      },
    });
    expect(genericAttempts).toBe(2);
    expect(genericRes.failed).toEqual([]);
    expect(genericRes.completed).toHaveLength(1);

    // End-to-end: ForgeCircuitBreakerError -> VERIFY_FAILED -> retryOrchestratorItem() resets SQLite & mirror -> completes to MERGED.
    const e2eRepo = mkRepo();
    const e2eSlug = 'breaker-e2e';
    submitOrchestratorRequest(e2eRepo, {
      slug: e2eSlug,
      title: 'Breaker E2E',
      skipDesign: true,
      specPath: `specs/${e2eSlug}.md`,
      scopeGlobs: [`src/${e2eSlug}.ts`],
      gatePolicy: { mergeApproval: 'auto' },
    });
    writeTaskStatus(e2eRepo, {
      slug: e2eSlug,
      phase: 'VERIFY_FAILED',
      headSha: 'abc1234',
      verifiedSha: null,
      verifyPassed: false,
      verifyAttempts: 2,
      resumeCount: 2,
      lastExitReason: 'breaker',
      note: 'Breaker tripped',
      updatedAt: '2026-12-20T00:00:00.000Z',
    });
    let e2eImplCalls = 0;
    const adapters: OrchestratorWorkerAdapters = {
      runImpl: async () => {
        e2eImplCalls += 1;
        const st = readTaskStatus(e2eRepo, e2eSlug);
        if ((st?.resumeCount ?? 0) >= 2) {
          throw new ForgeCircuitBreakerError(e2eSlug, st!.resumeCount!, 2);
        }
        return { outcome: 'COMPLETED', note: 'verified after retry reset' };
      },
      runMerge: async () => ({ outcome: 'COMPLETED', note: 'Merged' }),
    };

    const firstRun = await runOrchestratorLoop(e2eRepo, { mode: 'drain', maxAutoRecoveries: 2, adapters });
    expect(e2eImplCalls).toBe(1);
    expect(firstRun.failed).toHaveLength(1);
    expect(firstRun.failed[0]!.item.stage).toBe('VERIFY_FAILED');

    retryOrchestratorItem(e2eRepo, e2eSlug, { now: '2026-12-20T01:00:00.000Z' });
    expect(readTaskStatus(e2eRepo, e2eSlug, true)?.resumeCount).toBeUndefined();
    expect(readTaskStatus(e2eRepo, e2eSlug, true)?.lastExitReason).toBeUndefined();
    const mirror = JSON.parse(
      fs.readFileSync(path.join(e2eRepo, '.crucible-runtime', 'status', `${e2eSlug}.json`), 'utf8'),
    ) as Record<string, unknown>;
    expect(mirror['resumeCount']).toBeUndefined();
    expect(mirror['lastExitReason']).toBeUndefined();

    const secondRun = await runOrchestratorLoop(e2eRepo, { mode: 'drain', maxAutoRecoveries: 2, adapters });
    expect(e2eImplCalls).toBe(2);
    expect(secondRun.failed).toEqual([]);
    const finalItem = getOrchestratorSnapshot(e2eRepo, { includeTerminal: true }).items.find((i) => i.slug === e2eSlug);
    expect(finalItem?.stage).toBe('MERGED');
  });

  it('wires forge.defaultReview and forge.reviewEvaluators through CLI flags and watchdog', async () => {
    let helpOut = '';
    expect(await runCli(['--help'], { writeOut: (t) => { helpOut += t; } })).toBe(0);
    expect(helpOut).toContain('[--review|--no-review]');

    const errDir = mkRepo();
    await expect(runCli(['run', 'demo', '--review=true'], { cwd: errDir })).rejects.toThrow('--review does not take a value.');
    await expect(runCli(['run', 'demo', '--no-review=false'], { cwd: errDir })).rejects.toThrow('--no-review does not take a value.');
    await expect(runCli(['run', 'demo', '--review', '--no-review'], { cwd: errDir })).rejects.toThrow('Cannot combine --review and --no-review.');

    const makeStubResult = (repoRoot: string, slug: string): ForgeTaskResult => ({
      slug,
      worktreePath: path.join(repoRoot, '.crucible-runtime', 'worktrees', slug),
      surgeonSummary: 'ok',
      verification: { targetDir: repoRoot, passed: true, productionFiles: 0, productionLines: 0, maxProductionLines: 0, steps: [] },
      trial: null,
      canMerge: true,
      digest: `Forge: ${slug}`,
    });

    const cases: Array<{
      name: string;
      forgeCfg?: Record<string, unknown>;
      args: string[];
      expectedRunBlind: boolean;
      expectedEvaluators: string[] | undefined;
    }> = [
      { name: 'no forge config default', args: ['run', 'demo'], expectedRunBlind: false, expectedEvaluators: undefined },
      { name: 'no forge config --review', args: ['run', 'demo', '--review'], expectedRunBlind: true, expectedEvaluators: undefined },
      {
        name: 'forge defaultBlind=true uses configured evaluators',
        forgeCfg: { defaultReview: true, verifyTier: 'fast', maxReviewFixes: 1, reviewEvaluators: ['antigravity', 'codex'] },
        args: ['run', 'demo'],
        expectedRunBlind: true,
        expectedEvaluators: ['antigravity', 'codex'],
      },
      {
        name: 'forge defaultBlind=true overridden by --no-review',
        forgeCfg: { defaultReview: true, verifyTier: 'fast', maxReviewFixes: 1, reviewEvaluators: ['antigravity', 'codex'] },
        args: ['run', 'demo', '--no-review'],
        expectedRunBlind: false,
        expectedEvaluators: ['antigravity', 'codex'],
      },
      {
        name: 'forge blindEvaluators overridden by --evaluators',
        forgeCfg: { defaultReview: true, verifyTier: 'fast', maxReviewFixes: 1, reviewEvaluators: ['antigravity', 'codex'] },
        args: ['run', 'demo', '--evaluators', 'antigravity,claude'],
        expectedRunBlind: true,
        expectedEvaluators: ['antigravity', 'claude'],
      },
      {
        name: 'forge blindEvaluators overridden by --review --evaluators=',
        forgeCfg: { defaultReview: true, verifyTier: 'fast', maxReviewFixes: 1, reviewEvaluators: ['antigravity', 'codex'] },
        args: ['run', 'demo', '--review', '--evaluators=claude'],
        expectedRunBlind: true,
        expectedEvaluators: ['claude'],
      },
    ];

    const watchdogs: number[] = [];
    for (const tc of cases) {
      const repo = mkRepo();
      const cfg = tc.forgeCfg ? { ...DEFAULT_CONFIG, run: tc.forgeCfg } : DEFAULT_CONFIG;
      fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(cfg));
      let captured: Parameters<typeof runForgeTask>[0] | undefined;
      let watchdog = 0;
      const code = await runCli(tc.args, {
        cwd: repo,
        writeOut: () => {},
        writeErr: () => {},
        armWatchdog: (ms) => { watchdog = ms; },
        runForge: async (p) => {
          captured = p;
          return makeStubResult(repo, p.slug);
        },
      });
      expect(code, tc.name).toBe(0);
      expect(captured?.runBlind, tc.name).toBe(tc.expectedRunBlind);
      expect(captured?.evaluatorIds, tc.name).toEqual(tc.expectedEvaluators);
      watchdogs.push(watchdog);
    }

    const stepTimeoutMs = Math.max(DEFAULT_CONFIG.evaluatorTimeoutMs, resolveSurgeonTimeoutMs({ config: DEFAULT_CONFIG, complexity: 'complex' }));
    const expectedBlindDelta = (1 + DEFAULT_CONFIG.evaluators.length) * stepTimeoutMs;
    expect(watchdogs[1]! - watchdogs[0]!).toBe(expectedBlindDelta);
    expect(watchdogs[2]! - watchdogs[3]!).toBe(expectedBlindDelta);
  });

  it('forwards forge.defaultReview and forge.reviewEvaluators in defaultImplWorker with autoAccept false', async () => {
    const cases: Array<{
      name: string;
      forgeCfg?: Record<string, unknown>;
      expectedRunBlind: boolean;
      expectedEvaluators: string[] | undefined;
    }> = [
      { name: 'omitted forge', expectedRunBlind: false, expectedEvaluators: undefined },
      { name: 'defaultBlind only', forgeCfg: { defaultReview: true }, expectedRunBlind: true, expectedEvaluators: undefined },
      { name: 'defaultBlind and blindEvaluators', forgeCfg: { defaultReview: true, reviewEvaluators: ['antigravity', 'codex'] }, expectedRunBlind: true, expectedEvaluators: ['antigravity', 'codex'] },
      { name: 'defaultBlind false with blindEvaluators', forgeCfg: { defaultReview: false, reviewEvaluators: ['antigravity'] }, expectedRunBlind: false, expectedEvaluators: ['antigravity'] },
    ];

    for (const tc of cases) {
      const repo = mkRepo();
      const cfg = tc.forgeCfg ? { ...DEFAULT_CONFIG, run: tc.forgeCfg } : DEFAULT_CONFIG;
      fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(cfg));
      submitOrchestratorRequest(repo, {
        slug: 'orch-blind',
        title: 'Orch Blind',
        skipDesign: true,
        specPath: 'specs/queue-blind.md',
        scopeGlobs: ['src/queue-blind.ts'],
      });
      const claim = claimNextOrchestratorDispatches(repo);
      expect(claim.claimed, tc.name).toHaveLength(1);

      let captured: Parameters<typeof runForgeTask>[0] | undefined;
      const outcome = await defaultImplWorker(
        claim.claimed[0]!,
        { repoRoot: repo, workerRef: 'test-worker' },
        {
          runForge: async (p) => {
            captured = p;
            return {
              slug: p.slug,
              worktreePath: path.join(repo, '.crucible-runtime', 'worktrees', p.slug),
              surgeonSummary: 'orch ok',
              verification: { targetDir: repo, passed: true, productionFiles: 0, productionLines: 0, maxProductionLines: 0, steps: [] },
              trial: null,
              canMerge: true,
              digest: 'Forge: orch-blind',
            };
          },
        },
      );
      expect(outcome.outcome, tc.name).toBe('COMPLETED');
      expect(captured?.autoMerge, tc.name).toBe(false);
      expect(captured?.runBlind, tc.name).toBe(tc.expectedRunBlind);
      expect(captured?.evaluatorIds, tc.name).toEqual(tc.expectedEvaluators);
    }
  });

  it('holds a blocked domain worker without retrying or approving it', async () => {
    const repo = mkRepo();
    const slug = 'missing-input';
    submitOrchestratorRequest(repo, { slug, title: slug, skipDesign: true,
      specPath: 'specs/missing-input.md', scopeGlobs: ['src/calc.ts'] });
    const [claim] = claimNextOrchestratorDispatches(repo).claimed;
    const outcome = await defaultImplWorker(claim!, { repoRoot: repo, workerRef: 'test-worker' }, {
      runForge: async () => { throw new ForgeWorkerBlockedError('Missing baseline'); },
    });
    expect(outcome).toMatchObject({ outcome: 'FAILED', nextStage: 'BLOCKED', recoverable: false, blockedReason: 'Missing baseline' });
  });

  it('halts orchestrator auto-recover immediately on harness payload/truncation failure', async () => {
    const repo = mkRepo();
    const slug = 'payload-no-recover';
    const item = submitOrchestratorRequest(repo, {
      slug,
      title: 'Oversized task',
      skipDesign: true,
      specPath: 'specs/payload-no-recover.md',
      scopeGlobs: ['src/payload-no-recover.ts'],
    });
    let implCalls = 0;
    const loopRes = await runOrchestratorLoop(repo, {
      mode: 'drain',
      autoRecover: true,
      maxAutoRecoveries: 2,
      adapters: {
        runImpl: async (dispatch, ctx) => {
          implCalls += 1;
          return defaultImplWorker(dispatch, ctx, {
            runForge: async (p) => ({
              slug: p.slug,
              worktreePath: path.join(repo, '.crucible-runtime', 'worktrees', p.slug),
              surgeonSummary: 'done',
              verification: { targetDir: repo, passed: true, productionFiles: 0, productionLines: 0, maxProductionLines: 0, steps: [] },
              trial: null,
              nonRetryableHarnessFailure: {
                code: 'AUDIT_PAYLOAD_TOO_LARGE',
                reason: 'agy prompt (220000 bytes) exceeds transport ceiling (180000 bytes).',
              },
              canMerge: false,
              digest: 'AUDIT_PAYLOAD_TOO_LARGE',
            }),
          });
        },
      },
    });
    expect(implCalls).toBe(1);
    expect(loopRes.failed).toHaveLength(1);
    expect(loopRes.failed[0]!.recovered).toBeUndefined();
    const persisted = getOrchestratorSnapshot(repo, { includeTerminal: true }).items.find((i) => i.id === item.id);
    expect(persisted?.stage).toBe('VERIFY_FAILED');
    expect(persisted?.blockedReason).toContain('AUDIT_PAYLOAD_TOO_LARGE');
  });

  it('isolates fallback completeOrchestratorSession failures without dropping sibling parallel results', async () => {
    const repo = mkRepo();
    submitOrchestratorRequest(repo, {
      slug: 'wo-ok',
      title: 'Sibling OK',
      skipDesign: true,
      specPath: 'specs/wo-ok.md',
      scopeGlobs: ['src/wo-ok.ts'],
    });
    submitOrchestratorRequest(repo, {
      slug: 'wo-vanish',
      title: 'Session vanished mid-worker',
      skipDesign: true,
      specPath: 'specs/wo-vanish.md',
      scopeGlobs: ['src/wo-vanish.ts'],
    });

    const tickRes = await runOrchestratorTick(repo, {
      adapters: {
        runImpl: async (dispatch) => {
          if (dispatch.item.slug === 'wo-vanish') {
            // Pre-complete session out-of-band so both normal and fallback finalize throw "is not RUNNING".
            completeOrchestratorSession(repo, {
              sessionId: dispatch.session.id,
              outcome: 'FAILED',
              blockedReason: 'closed externally',
            });
            throw new Error('worker crashed after external close');
          }
          return { outcome: 'COMPLETED', note: 'ok sibling' };
        },
      },
    });

    expect(tickRes.claimedCount).toBe(2);
    const okRes = tickRes.results.find((r) => r.item.slug === 'wo-ok');
    const vanishRes = tickRes.results.find((r) => r.item.slug === 'wo-vanish');
    expect(okRes?.outcome).toBe('COMPLETED');
    expect(vanishRes?.outcome).toBe('FAILED');
    expect(vanishRes?.error).toContain('is not RUNNING');
    expect(tickRes.activeCounts.impl).toBe(0);
  });

  it('auto-requeues dead workers up to maxAutoRetryDead, preserves live spans, and closes orphan RUNNING spans', () => {
    const repo = mkRepo();
    submitOrchestratorRequest(repo, {
      slug: 'dead-auto',
      title: 'Dead worker auto retry',
      skipDesign: true,
      specPath: 'specs/dead-auto.md',
      scopeGlobs: ['src/dead-auto.ts'],
    });
    submitOrchestratorRequest(repo, {
      slug: 'live-keep',
      title: 'Live worker untouched',
      skipDesign: true,
      specPath: 'specs/live-keep.md',
      scopeGlobs: ['src/live-keep.ts'],
    });

    const isWorkerAlive = (ref: string | null) => ref === 'pid:9001';

    // Claim dead-auto (dead pid) and live-keep (live pid)
    claimNextOrchestratorDispatches(repo, { workerRef: 'pid:9000', now: '2026-12-24T00:00:00.000Z' });
    withStateDb(repo, (db) => {
      db.upsertTaskStatus({
        slug: 'dead-auto', phase: 'WORKER_RUNNING', headSha: null, verifiedSha: null,
        verifyPassed: null, verifyAttempts: 0, note: 'running', updatedAt: '2026-12-24T00:00:00.000Z',
      }, false);
      db.insertExecutionSpan({
        spanId: 'sp_dead_worker', chatSessionId: null, workOrderId: 'dead-auto', revision: 1,
        parentSpanId: null, actor: 'A', stage: 'run', status: 'RUNNING',
        startedAt: '2026-12-24T00:00:00.000Z', endedAt: null, durationMs: null,
        inputTokens: 0, cachedTokens: 0, outputTokens: 0, costJpy: 0, attemptNo: 1, model: null, detailSummary: 'run',
      });
      db.insertExecutionSpan({
        spanId: 'sp_orphan_inspect', chatSessionId: null, workOrderId: 'repo-main', revision: 1,
        parentSpanId: null, actor: 'R', stage: 'coord_inspect', status: 'RUNNING',
        startedAt: '2026-12-24T00:00:00.000Z', endedAt: null, durationMs: null,
        inputTokens: 0, cachedTokens: 0, outputTokens: 0, costJpy: 0, attemptNo: 1, model: null, detailSummary: 'inspect',
      });
      db.setCache('span_pid:sp_orphan_inspect', 'pid:9000', '2026-12-24T00:00:00.000Z');
      db.insertExecutionSpan({
        spanId: 'sp_live_worker', chatSessionId: null, workOrderId: 'live-keep', revision: 1,
        parentSpanId: null, actor: 'A', stage: 'run', status: 'RUNNING',
        startedAt: '2026-12-24T00:00:00.000Z', endedAt: null, durationMs: null,
        inputTokens: 0, cachedTokens: 0, outputTokens: 0, costJpy: 0, attemptNo: 1, model: null, detailSummary: 'live',
      });
      db.setCache('span_pid:sp_live_worker', 'pid:9001', '2026-12-24T00:00:00.000Z');
    });

    // Update live-keep session workerRef to live pid:9001 so it stays untouched
    withStateDb(repo, (db) => {
      const liveSess = db.listOrchestratorSessions({ status: 'RUNNING' }).find((s) => s.slug === 'live-keep')!;
      db.upsertOrchestratorSession({ ...liveSess, workerRef: 'pid:9001' });
    });

    // Attempt 1: dead-auto auto-requeues to IMPL_QUEUED, task_status resets to STARTED, orphan spans close to HALTED
    const r1 = reconcileStaleOrchestratorSessions(repo, {
      deadOnly: true,
      autoRetryDeadWorkers: true,
      maxAutoRetryDead: 2,
      now: '2026-12-24T00:01:00.000Z',
      isWorkerAlive,
    });
    expect(r1.autoRetried.map((i) => [i.slug, i.stage])).toEqual([['dead-auto', 'IMPL_QUEUED']]);
    expect(r1.reconciledSpans.map((s) => s.spanId).sort()).toEqual(['sp_dead_worker', 'sp_orphan_inspect']);
    withStateDb(repo, (db) => {
      expect(db.getTaskStatus('dead-auto')?.phase).toBe('STARTED');
      expect(db.listExecutionSpans({ status: 'RUNNING' }).map((s) => s.spanId)).toEqual(['sp_live_worker']);
      expect(db.getCache('span_pid:sp_orphan_inspect')).toBeNull();
    });

    // Attempt 2: still under cap -> auto-requeues again
    claimNextOrchestratorDispatches(repo, { workerRef: 'pid:9000', now: '2026-12-24T00:02:00.000Z' });
    const r2 = reconcileStaleOrchestratorSessions(repo, {
      deadOnly: true,
      autoRetryDeadWorkers: true,
      maxAutoRetryDead: 2,
      now: '2026-12-24T00:03:00.000Z',
      isWorkerAlive,
    });
    expect(r2.autoRetried.map((i) => i.slug)).toEqual(['dead-auto']);

    // Attempt 3: cap reached -> stops at VERIFY_FAILED with limit message
    claimNextOrchestratorDispatches(repo, { workerRef: 'pid:9000', now: '2026-12-24T00:04:00.000Z' });
    const r3 = reconcileStaleOrchestratorSessions(repo, {
      deadOnly: true,
      autoRetryDeadWorkers: true,
      maxAutoRetryDead: 2,
      now: '2026-12-24T00:05:00.000Z',
      isWorkerAlive,
    });
    expect(r3.autoRetried).toEqual([]);
    expect(r3.reconciled.map((r) => [r.item.slug, r.item.stage])).toEqual([['dead-auto', 'VERIFY_FAILED']]);
    expect(r3.reconciled[0]?.item.blockedReason).toContain('auto-retry limit reached');
  });

  it('releases scope_conflict locks on cancelWorkOrder and heals pre-existing orphaned CANCELLED/DISCARDED sessions without resurrecting them', async () => {
    const { cancelWorkOrder } = await import('../../../src/governance/protocol/protocol-ledger.js');
    const { getOrchestratorSnapshot } = await import('../../../src/orchestration/queue/orchestrator.js');

    // Case A: live cancelWorkOrder propagates to session, span, task_status, and unlocks overlapping task
    const repoA = mkRepo();
    submitOrchestratorRequest(repoA, {
      slug: 'old-visual',
      title: 'Old Visual',
      skipDesign: true,
      specPath: 'specs/old-visual.md',
      scopeGlobs: ['engine/**'],
    });
    submitOrchestratorRequest(repoA, {
      slug: 'clean-visual',
      title: 'Clean Visual',
      skipDesign: true,
      specPath: 'specs/clean-visual.md',
      scopeGlobs: ['engine/**'],
    });
    claimNextOrchestratorDispatches(repoA, { workerRef: `pid:${process.pid}`, now: '2026-12-24T00:00:00.000Z' });
    withStateDb(repoA, (db) => {
      db.upsertWorkOrder({
        id: 'old-visual', revision: 1, title: 'Old Visual', purpose: 'p', acceptanceCriteria: ['ok'],
        domainIds: ['engine'], publicContracts: [], dependsOn: [], nonGoals: [], status: 'ACTIVE',
        rulingRef: null, baselineHash: 'h1', physicalScopeGlobs: ['engine/**'], complexity: 'simple',
        attachmentIds: [], sessionId: null, createdAt: '2026-12-24T00:00:00.000Z', updatedAt: '2026-12-24T00:00:00.000Z',
      });
      db.upsertTaskStatus({
        slug: 'old-visual', phase: 'WORKER_RUNNING', headSha: null, verifiedSha: null,
        verifyPassed: null, verifyAttempts: 0, note: 'running', updatedAt: '2026-12-24T00:00:00.000Z',
      }, false);
      db.insertExecutionSpan({
        spanId: 'sp_old_vis', chatSessionId: null, workOrderId: 'old-visual', revision: 1,
        parentSpanId: null, actor: 'A', stage: 'run', status: 'RUNNING',
        startedAt: '2026-12-24T00:00:00.000Z', endedAt: null, durationMs: null,
        inputTokens: 0, cachedTokens: 0, outputTokens: 0, costJpy: 0, attemptNo: 1, model: null, detailSummary: 'run',
      });
      db.setCache('span_pid:sp_old_vis', `pid:${process.pid}`, '2026-12-24T00:00:00.000Z');
    });

    cancelWorkOrder(repoA, 'old-visual', 'replaced by clean-visual');
    const snapA = getOrchestratorSnapshot(repoA);
    expect(snapA.activeSessions).toEqual([]);
    expect(snapA.plan.launchable.map((d) => d.slug)).toEqual(['clean-visual']);
    expect(snapA.plan.deferred).toEqual([]);
    withStateDb(repoA, (db) => {
      expect(db.listExecutionSpans({ workOrderId: 'old-visual', status: 'RUNNING' })).toEqual([]);
      expect(db.listExecutionSpans({ workOrderId: 'old-visual' })[0]?.status).toBe('HALTED');
      expect(db.getTaskStatus('old-visual')).toBeNull();
    });

    // Case B: pre-existing broken state (CANCELLED WO + DISCARDED item + live/dead orphaned RUNNING session)
    const repoB = mkRepo();
    const oldB = submitOrchestratorRequest(repoB, {
      slug: 'old-vis-orphan',
      title: 'Old Orphan',
      skipDesign: true,
      specPath: 'specs/old-vis-orphan.md',
      scopeGlobs: ['engine/**'],
    });
    submitOrchestratorRequest(repoB, {
      slug: 'clean-vis-b',
      title: 'Clean B',
      skipDesign: true,
      specPath: 'specs/clean-vis-b.md',
      scopeGlobs: ['engine/**'],
    });
    claimNextOrchestratorDispatches(repoB, { workerRef: `pid:${process.pid}`, now: '2026-12-24T00:00:00.000Z' });
    withStateDb(repoB, (db) => {
      db.upsertOrchestratorItem({ ...oldB, stage: 'DISCARDED', activeSessionId: null, blockedReason: 'cancelled earlier' });
      db.upsertWorkOrder({
        id: 'old-vis-orphan', revision: 1, title: 'Old Orphan', purpose: 'p', acceptanceCriteria: ['ok'],
        domainIds: ['engine'], publicContracts: [], dependsOn: [], nonGoals: [], status: 'CANCELLED',
        rulingRef: null, baselineHash: 'h2', physicalScopeGlobs: ['engine/**'], complexity: 'simple',
        attachmentIds: [], sessionId: null, createdAt: '2026-12-24T00:00:00.000Z', updatedAt: '2026-12-24T00:00:00.000Z',
      });
      db.upsertTaskStatus({
        slug: 'old-vis-orphan', phase: 'WORKER_RUNNING', headSha: null, verifiedSha: null,
        verifyPassed: null, verifyAttempts: 0, note: 'stuck', updatedAt: '2026-12-24T00:00:00.000Z',
      }, false);
      db.insertExecutionSpan({
        spanId: 'sp_orphan_b', chatSessionId: null, workOrderId: 'old-vis-orphan', revision: 1,
        parentSpanId: null, actor: 'A', stage: 'run', status: 'RUNNING',
        startedAt: '2026-12-24T00:00:00.000Z', endedAt: null, durationMs: null,
        inputTokens: 0, cachedTokens: 0, outputTokens: 0, costJpy: 0, attemptNo: 1, model: null, detailSummary: 'stuck',
      });
    });

    const recB = reconcileStaleOrchestratorSessions(repoB, {
      deadOnly: true,
      autoRetryDeadWorkers: true,
      now: '2026-12-24T00:01:00.000Z',
    });
    expect(recB.autoRetried).toEqual([]);
    expect(recB.reconciled.map((r) => [r.item.slug, r.item.stage, r.session.status])).toEqual([
      ['old-vis-orphan', 'DISCARDED', 'CANCELLED'],
    ]);
    expect(recB.reconciledSpans.map((s) => s.spanId)).toEqual(['sp_orphan_b']);
    const snapB = getOrchestratorSnapshot(repoB);
    expect(snapB.activeSessions).toEqual([]);
    expect(snapB.plan.launchable.map((d) => d.slug)).toEqual(['clean-vis-b']);
    expect(withStateDb(repoB, (db) => db.getTaskStatus('old-vis-orphan'))).toBeNull();
  });

  it('falls through from wantsZeroContext shortcut to runForge when worktree is VERIFY_FAILED or deterministic verify fails', async () => {
    const repo = mkRepo();
    fs.mkdirSync(path.join(repo, 'docs', 'ontology'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'ESSENTIAL.md'), '# Essential\nTest fallback.\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'docs', 'ontology', 'core.md'),
      '# Ontology: Core\n- **Status:** active\n- **AppliesTo:** src/**\n## Responsibility\nCore\n',
      'utf8',
    );
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify({ ...DEFAULT_CONFIG, maxProductionLines: 0 }));

    issueOrReviseWorkOrder(repo, {
      id: 'zc-fallback',
      title: 'ZC Fallback',
      purpose: 'Verify fallback to runForge on deterministic failure.',
      acceptanceCriteria: ['Falls through to runForge.'],
      domainIds: ['core'],
    });
    recordProductRuling(repo, {
      triggerKind: 'manual',
      affectedWorkOrders: ['zc-fallback'],
      decisionSummary: 'Request fresh zero-context review.',
      rationale: 'Verify behavior.',
      criteriaUpdates: ['[ZERO_CONTEXT_REVIEW_REQUESTED] Re-review after fix.'],
    });

    const wtPath = getWorktreePath(repo, 'zc-fallback');
    fs.mkdirSync(wtPath, { recursive: true });
    fs.writeFileSync(path.join(wtPath, '.git'), 'gitdir: fake\n', 'utf8');

    // Case 1: task_status.phase === 'VERIFY_FAILED' skips review-only shortcut completely.
    writeTaskStatus(repo, {
      slug: 'zc-fallback',
      phase: 'VERIFY_FAILED',
      baseRef: 'main',
      headSha: 'abc',
      verifiedSha: null,
      verifyPassed: false,
      verifyAttempts: 1,
      note: 'write guard failed',
      updatedAt: new Date().toISOString(),
    });
    const claimed1 = claimNextOrchestratorDispatches(repo, { workerRef: 'pid:1' }).claimed[0]!;
    let blindCalls1 = 0;
    let forgeCalls1 = 0;
    let forgeZeroCtx1: boolean | undefined;
    const out1 = await defaultImplWorker(
      claimed1,
      { repoRoot: repo, workerRef: 'pid:1' },
      {
        runBlind: async () => { blindCalls1 += 1; throw new Error('must not run review-only shortcut'); },
        runForge: async (p) => {
          forgeCalls1 += 1;
          forgeZeroCtx1 = p.zeroContext;
          return {
            slug: p.slug, canMerge: true, digest: 'ok', surgeonSummary: 'fixed',
            verification: { targetDir: wtPath, passed: true, productionFiles: 1, productionLines: 1, maxProductionLines: 0, steps: [] },
            trial: null,
          } as unknown as ForgeTaskResult;
        },
      },
    );
    expect(blindCalls1).toBe(0);
    expect(forgeCalls1).toBe(1);
    expect(forgeZeroCtx1).toBe(true);
    expect(out1.outcome).toBe('COMPLETED');
    completeOrchestratorSession(repo, { sessionId: claimed1.session.id, outcome: 'COMPLETED', note: 'done' });

    // Case 2: Non-VERIFY_FAILED status, but runBlind returns deterministicPassed: false -> falls through to runForge.
    writeTaskStatus(repo, {
      slug: 'zc-fallback',
      phase: 'REVIEW_ACTION_NEEDED',
      baseRef: 'main',
      headSha: 'def',
      verifiedSha: null,
      verifyPassed: null,
      verifyAttempts: 0,
      note: 'ready for zc',
      updatedAt: new Date().toISOString(),
    });
    withStateDb(repo, (db) => {
      db.upsertOrchestratorItem({ ...db.getOrchestratorItemBySlug('zc-fallback')!, stage: 'IMPL_QUEUED', activeSessionId: null });
    });
    const claimed2 = claimNextOrchestratorDispatches(repo, { workerRef: 'pid:2' }).claimed[0]!;
    let blindCalls2 = 0;
    let forgeCalls2 = 0;
    const out2 = await defaultImplWorker(
      claimed2,
      { repoRoot: repo, workerRef: 'pid:2' },
      {
        runBlind: async () => {
          blindCalls2 += 1;
          return {
            schemaVersion: 'crucible-task-review-v1',
            slug: 'zc-fallback',
            specPath: 'specs/zc-fallback.md',
            baseRef: 'main',
            baseCommitSha: 'a',
            candidateCommitSha: 'b',
            mergedCommitSha: null,
            mode: 'audit',
            roundCount: 1,
            quickOnly: false,
            bundleTruncated: false,
            requiredDiffTruncated: false,
            deterministicPassed: false,
            overallRecommendation: 'FIX',
            canMerge: false,
            pendingEvaluators: [],
            postMergeRegression: false,
            evaluatorResults: [],
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
        },
        runForge: async (p) => {
          forgeCalls2 += 1;
          return {
            slug: p.slug, canMerge: true, digest: 'ok', surgeonSummary: 'fixed deterministic failure',
            verification: { targetDir: wtPath, passed: true, productionFiles: 1, productionLines: 1, maxProductionLines: 0, steps: [] },
            trial: null,
          } as unknown as ForgeTaskResult;
        },
      },
    );
    expect(blindCalls2).toBe(1);
    expect(forgeCalls2).toBe(1);
    expect(out2.outcome).toBe('COMPLETED');
  });

  it('detects foreign main ancestry in non-default-base worktrees and fails fast before invoking Surgeon', async () => {
    const repo = mkRepo();
    const cfg = {
      ...structuredClone(DEFAULT_CONFIG),
      maxProductionLines: 0,
      verifyCommands: [{ name: 'ok', command: 'node -e "process.exit(0)"' }],
    };
    await runGit(repo, ['init', '-b', 'main']);
    await runGit(repo, ['config', 'user.email', 'test@crucible.local']);
    await runGit(repo, ['config', 'user.name', 'Crucible Test']);
    await runGit(repo, ['config', 'commit.gpgsign', 'false']);
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.gitignore'), '.crucible-runtime/\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(cfg, null, 2), 'utf8');
    fs.writeFileSync(path.join(repo, 'specs', 'wt-clean.md'), '# Clean\n\n## Target Scope\n- `src/**`\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'specs', 'wt-polluted.md'), '# Polluted\n\n## Target Scope\n- `src/**`\n', 'utf8');
    await runGit(repo, ['add', '-A']);
    await runGit(repo, ['commit', '-m', 'base']);

    // Create chat-branch at base, then advance main with a crucible.config.json commit.
    await runGit(repo, ['branch', 'chat-branch']);
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify({ ...cfg, maxProductionLines: 5000 }, null, 2), 'utf8');
    await runGit(repo, ['add', 'crucible.config.json']);
    await runGit(repo, ['commit', '-m', 'advance main config']);

    // Clean worktree branched from chat-branch -> detected: false
    const cleanWt = await startWorktree({ repoRoot: repo, slug: 'wt-clean', baseRef: 'chat-branch', config: cfg });
    const cleanRes = await detectForeignDefaultBaseAncestry({
      repoRoot: repo,
      worktreePath: cleanWt.worktreePath,
      baseRef: 'chat-branch',
    });
    expect(cleanRes.detected).toBe(false);

    // Polluted worktree branched from main while task_status records baseRef = 'chat-branch'
    const pollutedWt = await startWorktree({ repoRoot: repo, slug: 'wt-polluted', baseRef: 'main', config: cfg });
    writeTaskStatus(repo, {
      slug: 'wt-polluted',
      phase: 'VERIFY_FAILED',
      baseRef: 'chat-branch',
      headSha: await runGit(pollutedWt.worktreePath, ['rev-parse', 'HEAD']),
      verifiedSha: null,
      verifyPassed: false,
      verifyAttempts: 1,
      note: 'origin mismatch setup',
      updatedAt: new Date().toISOString(),
    });
    const pollutedRes = await detectForeignDefaultBaseAncestry({
      repoRoot: repo,
      worktreePath: pollutedWt.worktreePath,
      baseRef: 'chat-branch',
    });
    expect(pollutedRes.detected).toBe(true);
    expect(pollutedRes.foreignFiles).toContain('crucible.config.json');

    expect(isNonRecoverableImplError(new ForgeBaseOriginMismatchError('wt-polluted', 'chat-branch', 'main', 'abc12345', ['crucible.config.json']))).toBe(true);

    let surgeonCalled = false;
    await expect(runForgeTask({
      repoRoot: repo,
      slug: 'wt-polluted',
      baseRef: 'chat-branch',
      config: cfg,
      progressMode: 'quiet',
      surgeonFn: async () => {
        surgeonCalled = true;
        return { summary: 'should not run', filesTouched: [], conversationId: 'conv-never' };
      },
    })).rejects.toBeInstanceOf(ForgeBaseOriginMismatchError);
    expect(surgeonCalled).toBe(false);
  });

  it('triggers death-spiral guard on consecutive identical failures or total failures, halts auto-recover/auto-triage, and resets on retry', async () => {
    const repo = mkRepo();
    fs.mkdirSync(path.join(repo, 'docs', 'ontology'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'ESSENTIAL.md'), '# Essential\nTest death spiral.\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'docs', 'ontology', 'core.md'),
      '# Ontology: Core\n- **Status:** active\n- **AppliesTo:** src/**\n## Responsibility\nCore\n',
      'utf8',
    );
    const sameNow = '2026-12-24T12:00:00.000Z';

    // Case 1: 3 consecutive identical failures (normalized across volatile tokens) -> halts recovery and escalates.
    issueOrReviseWorkOrder(repo, {
      id: 'ds-identical',
      title: 'DS Identical',
      purpose: 'Trigger consecutive identical death spiral.',
      acceptanceCriteria: ['Stops after 3 identical failures.'],
      domainIds: ['core'],
      sourceChatId: 'chat-ds',
    });
    withStateDb(repo, (db) => {
      db.upsertOrchestratorItem({ ...db.getOrchestratorItemBySlug('ds-identical')!, stage: 'IMPL_QUEUED', sourceChatId: 'chat-ds' });
    });
    let identAttempts = 0;
    let triageCalls = 0;
    const identRes = await runOrchestratorLoop(repo, {
      mode: 'drain',
      autoRecover: true,
      maxAutoRecoveries: 5,
      autoTriage: true,
      now: sameNow,
      triageFn: async () => {
        triageCalls += 1;
        return { workOrderId: 'ds-identical', triggerId: 'x', triggerKind: 'product_quality_alert', status: 'unresolved', attempt: 1, summary: 'triage' };
      },
      adapters: {
        runImpl: async () => {
          identAttempts += 1;
          return { outcome: 'FAILED', blockedReason: `Typecheck failed at deadbeef${identAttempts} at 2026-12-24T12:0${identAttempts}:00.000Z` };
        },
      },
    });
    expect(identAttempts).toBe(3);
    expect(triageCalls).toBe(0);
    expect(identRes.failed[0]?.item.stage).toBe('VERIFY_FAILED');
    expect(identRes.triaged?.some((t) => t.status === 'escalated_human' && t.workOrderId === 'ds-identical')).toBe(true);
    expect(identRes.snapshot.pendingHumanDecisions).toHaveLength(1);
    expect(identRes.snapshot.pendingHumanDecisions?.[0]?.reason).toBe('death_spiral_detected');
    expect(identRes.snapshot.pendingHumanDecisions?.[0]?.sourceChatId).toBe('chat-ds');

    // Resolve the death-spiral hreq and retry -> failure window resets even with identical timestamps.
    recordHumanDecision(repo, {
      requestId: identRes.snapshot.pendingHumanDecisions![0]!.id,
      approved: false,
      decisionSummary: 'Investigated root cause; retry.',
      now: sameNow,
    });
    retryOrchestratorItem(repo, 'ds-identical', { now: sameNow });
    const postRetry = await runOrchestratorLoop(repo, {
      mode: 'drain',
      autoRecover: true,
      maxAutoRecoveries: 2,
      now: sameNow,
      adapters: {
        runImpl: async () => ({ outcome: 'COMPLETED', note: 'fixed' }),
        runMerge: async () => ({ outcome: 'COMPLETED', note: 'merged' }),
      },
    });
    expect(postRetry.completed.some((r) => r.item.slug === 'ds-identical' && r.item.stage === 'MERGED')).toBe(true);

    // Case 2: 4 total failures with distinct reasons -> triggers total_failures death spiral.
    submitOrchestratorRequest(repo, { slug: 'ds-total', title: 'DS Total', requestText: 'Total failures test', skipDesign: true, specPath: 'specs/ds-total.md', scopeGlobs: ['src/total/**'], sourceChatId: 'chat-total', now: sameNow });
    let totalAttempts = 0;
    const totalRes = await runOrchestratorLoop(repo, {
      mode: 'drain',
      autoRecover: true,
      maxAutoRecoveries: 6,
      now: sameNow,
      adapters: {
        runImpl: async () => {
          totalAttempts += 1;
          return { outcome: 'FAILED', blockedReason: `distinct failure mode #${totalAttempts} alpha-${totalAttempts === 1 ? 'one' : totalAttempts === 2 ? 'two' : totalAttempts === 3 ? 'three' : 'four'}` };
        },
      },
    });
    expect(totalAttempts).toBe(4);
    expect(totalRes.failed[0]?.deathSpiral?.reason).toBe('total_failures');
    expect(totalRes.triaged?.some((t) => t.status === 'escalated_human' && t.workOrderId === 'ds-total')).toBe(true);
    const snap = getOrchestratorSnapshot(repo);
    for (const stage of ['DISCARDED', 'MERGED'] as const) {
      const requests = withStateDb(repo, db => extractPendingHumanDecisionsFromDb(db,
        snap.items.map(item => item.slug === 'ds-total' ? { ...item, stage } : item)));
      expect(requests.find(r => r.workOrderId === 'ds-total')?.terminalTargetsOnly).toBe(true);
    }
    expect(snap.pendingHumanDecisions?.some((h) => h.workOrderId === 'ds-total' && h.reason === 'death_spiral_detected')).toBe(true);
  });

  it('escalates to human_decision_request when a failed integration batch exhausts automatic triage attempts', async () => {
    const repo = mkRepo();
    fs.mkdirSync(path.join(repo, 'docs', 'ontology'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'ESSENTIAL.md'), '# Essential\nBatch escalation.\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'docs', 'ontology', 'core.md'),
      '# Ontology: Core\n- **Status:** active\n- **AppliesTo:** src/**\n## Responsibility\nCore\n',
      'utf8',
    );
    const now = '2026-12-24T12:10:00.000Z';
    issueOrReviseWorkOrder(repo, {
      id: 'batch-esc-a',
      title: 'Batch Esc A',
      purpose: 'Escalate on batch triage cap.',
      acceptanceCriteria: ['Raises hreq on exhausted batch triage.'],
      domainIds: ['core'],
      sourceChatId: 'chat-batch',
    });
    recordProductQualityAlert(repo, {
      workOrderId: 'batch-esc-a',
      affectedWorkOrders: ['batch-esc-a'],
      affectedDomains: ['core'],
      category: 'contract-gap',
      productImpactSummary: 'Batch review failed.',
      contractGap: 'Batch conflict.',
      now,
    });
    withStateDb(repo, (db) => {
      db.upsertIntegrationBatch({
        batchId: 'b-esc-test',
        chatSessionId: 'chat-batch',
        chatWorktreeSlug: 'chat-s-esc',
        stagingSlug: 'stage-b-esc-test',
        stagingBranch: 'crucible/stage-b-esc-test',
        baseCommitSha: '0000000000000000000000000000000000000001',
        stagedSlugs: ['batch-esc-a'],
        integrationHeadSha: null,
        status: 'FAILED',
        triageAttempts: MAX_BATCH_INTEGRATION_TRIAGE_ATTEMPTS,
        failureReason: 'Integration review failed.',
        createdAt: now,
        updatedAt: now,
      });
      const it = db.getOrchestratorItemBySlug('batch-esc-a')!;
      db.upsertOrchestratorItem({ ...it, stage: 'IMPL_QUEUED', integrationBatchId: 'b-esc-test', sourceChatId: 'chat-batch' });
    });
    let triageCalled = false;
    const res = await runOrchestratorTick(repo, {
      autoRecover: false,
      autoTriage: true,
      now,
      triageFn: async () => {
        triageCalled = true;
        return { workOrderId: 'batch-esc-a', triggerId: 'x', triggerKind: 'product_quality_alert', status: 'unresolved', attempt: 1, summary: 'nope' };
      },
      adapters: {
        runImpl: async () => ({ outcome: 'FAILED', blockedReason: 'batch still failing' }),
      },
    });
    expect(triageCalled).toBe(false);
    expect(res.triaged?.some((t) => t.status === 'escalated_human' && t.workOrderId === 'batch-esc-a')).toBe(true);
    const snap = getOrchestratorSnapshot(repo);
    const hreq = snap.pendingHumanDecisions?.find((h) => h.reason === 'batch_integration_non_convergence');
    expect(hreq).toBeDefined();
    expect(hreq?.sourceChatId).toBe('chat-batch');
    expect(hreq?.summary).toContain('Integration review failed.');
  });

  it('re-arms batch auto-triage on new SHA or failure category, limits to once per batch per tick, and immediately escalates unresolved final attempt with root cause + diagnosis', async () => {
    const repo = mkRepo();
    fs.mkdirSync(path.join(repo, 'docs', 'ontology'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'ESSENTIAL.md'), '# Essential\nBatch escalation.\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'docs', 'ontology', 'core.md'),
      '# Ontology: Core\n- **Status:** active\n- **AppliesTo:** src/**\n## Responsibility\nCore\n',
      'utf8',
    );
    const now = '2026-12-24T13:00:00.000Z';
    const { issueOrReviseWorkOrder, recordProductQualityAlert } = await import('../../../src/governance/protocol/protocol-ledger.js');
    const { MAX_BATCH_INTEGRATION_TRIAGE_ATTEMPTS } = await import('../../../src/orchestration/integration/integration-batch.js');
    expect(MAX_BATCH_INTEGRATION_TRIAGE_ATTEMPTS).toBe(1);

    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    for (const slug of ['bm-a', 'bm-b']) {
      fs.writeFileSync(path.join(repo, 'specs', `${slug}.md`), `# ${slug}\n- **Complexity:** \`simple\`\n`);
      submitOrchestratorRequest(repo, {
        slug,
        title: slug,
        skipDesign: true,
        specPath: `specs/${slug}.md`,
        scopeGlobs: [`src/${slug}.ts`],
        sourceChatId: 'chat-bm',
        gatePolicy: { designApproval: 'auto', mergeApproval: 'manual' },
      });
      issueOrReviseWorkOrder(repo, {
        id: slug,
        title: slug,
        purpose: 'Batch triage lifecycle test.',
        acceptanceCriteria: ['Passes'],
        domainIds: ['core'],
        sourceChatId: 'chat-bm',
      });
    }
    recordProductQualityAlert(repo, {
      workOrderId: 'bm-a',
      affectedWorkOrders: ['bm-a', 'bm-b'],
      affectedDomains: ['core'],
      category: 'contract-gap',
      productImpactSummary: 'Batch review failed: REQUIRED_DIFF_TRUNCATED.',
      contractGap: 'Oversized diff.',
      integrationBatchId: 'b-bm-1',
      batchPhase: 'review',
      now,
    });
    withStateDb(repo, (db) => {
      db.upsertIntegrationBatch({
        batchId: 'b-bm-1',
        chatSessionId: 'chat-bm',
        chatWorktreeSlug: 'chat-s-bm',
        stagingSlug: 'stage-b-bm-1',
        stagingBranch: 'crucible/stage-b-bm-1',
        baseCommitSha: '0000000000000000000000000000000000000001',
        stagedSlugs: ['bm-a', 'bm-b'],
        integrationHeadSha: 'sha1111111111111111111111111111111111111',
        status: 'FAILED',
        triageAttempts: 0,
        failureReason: 'Batch product review incomplete (REQUIRED_DIFF_TRUNCATED): diff exceeded limit.',
        createdAt: now,
        updatedAt: now,
      });
      for (const slug of ['bm-a', 'bm-b']) {
        const it = db.getOrchestratorItemBySlug(slug)!;
        db.upsertOrchestratorItem({ ...it, stage: 'IMPL_QUEUED', integrationBatchId: 'b-bm-1', sourceChatId: 'chat-bm' });
      }
    });

    let triageCalls = 0;
    const tick1 = await runOrchestratorTick(repo, {
      autoRecover: false,
      autoTriage: true,
      now,
      triageFn: async (_r, opts) => {
        triageCalls += 1;
        return {
          workOrderId: opts.workOrderId,
          triggerId: 'trig-1',
          triggerKind: 'product_quality_alert',
          status: 'unresolved',
          attempt: 1,
          summary: 'Bundle overflow requires task split or sequential promotion.',
        };
      },
      adapters: { runImpl: async () => ({ outcome: 'FAILED', blockedReason: 'batch failed' }) },
    });
    // Both bm-a and bm-b failed in the same tick, yet O triage ran exactly once for the batch.
    expect(triageCalls).toBe(1);
    const escalated1 = tick1.triaged?.find((t) => t.status === 'escalated_human');
    expect(escalated1).toBeDefined();
    expect(escalated1?.summary).toContain('REQUIRED_DIFF_TRUNCATED');
    expect(escalated1?.summary).toContain('Bundle overflow requires task split');

    // Simulate the batch advancing to a new integrationHeadSha (or new failure category) and failing again -> O MUST run again.
    withStateDb(repo, (db) => {
      const b = db.getIntegrationBatch('b-bm-1')!;
      db.upsertIntegrationBatch({
        ...b,
        integrationHeadSha: 'sha2222222222222222222222222222222222222',
        failureReason: 'Batch product review requested action (FIX).',
      });
      const it = db.getOrchestratorItemBySlug('bm-a')!;
      db.upsertOrchestratorItem({ ...it, stage: 'IMPL_QUEUED' });
    });
    await runOrchestratorTick(repo, {
      autoRecover: false,
      autoTriage: true,
      now: '2026-12-24T13:05:00.000Z',
      triageFn: async (_r, opts) => {
        triageCalls += 1;
        return {
          workOrderId: opts.workOrderId,
          triggerId: 'trig-2',
          triggerKind: 'product_quality_alert',
          status: 'unresolved',
          attempt: 1,
          summary: 'New SHA review failure diagnosed.',
        };
      },
      adapters: { runImpl: async () => ({ outcome: 'FAILED', blockedReason: 'new sha failed' }) },
    });
    expect(triageCalls).toBe(2);
  });

  it('runs autoTriage when claimedCount is 0, avoids re-inflating occurrenceCount, protects resolved batch triageAttempts, and honors batch lock', async () => {
    const repo = mkRepo();
    fs.mkdirSync(path.join(repo, 'docs', 'ontology'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'ESSENTIAL.md'), '# Essential\nIdle triage.\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'docs', 'ontology', 'core.md'),
      '# Ontology: Core\n- **Status:** active\n- **AppliesTo:** src/**\n## Responsibility\nCore\n',
      'utf8',
    );
    const now = '2026-12-24T14:00:00.000Z';
    const { issueOrReviseWorkOrder, recordProductQualityAlert } = await import('../../../src/governance/protocol/protocol-ledger.js');
    issueOrReviseWorkOrder(repo, {
      id: 'idle-b-a',
      title: 'Idle Batch A',
      purpose: 'Verify idle autoTriage.',
      acceptanceCriteria: ['Escalates cleanly without re-inflating.'],
      domainIds: ['core'],
      sourceChatId: 'chat-idle',
    });
    recordProductQualityAlert(repo, {
      workOrderId: 'idle-b-a',
      affectedWorkOrders: ['idle-b-a'],
      affectedDomains: ['core'],
      category: 'contract-gap',
      productImpactSummary: 'Batch review hit REQUIRED_DIFF_TRUNCATED.',
      contractGap: 'Too large.',
      integrationBatchId: 'b-idle-1',
      batchPhase: 'review',
      now,
    });
    withStateDb(repo, (db) => {
      db.upsertIntegrationBatch({
        batchId: 'b-idle-1',
        chatSessionId: 'chat-idle',
        chatWorktreeSlug: 'chat-s-idle',
        stagingSlug: 'stage-b-idle-1',
        stagingBranch: 'crucible/stage-b-idle-1',
        baseCommitSha: '0000000000000000000000000000000000000001',
        stagedSlugs: ['idle-b-a'],
        integrationHeadSha: 'sha-idle-1',
        status: 'FAILED',
        triageAttempts: 0,
        failureReason: 'REQUIRED_DIFF_TRUNCATED',
        createdAt: now,
        updatedAt: now,
      });
      const it = db.getOrchestratorItemBySlug('idle-b-a')!;
      db.upsertOrchestratorItem({ ...it, stage: 'BLOCKED', integrationBatchId: 'b-idle-1', sourceChatId: 'chat-idle' });
    });

    // 1) Cross-process lock held -> triageFn must be skipped.
    const lockId = withStateDb(repo, (db) =>
      db.claimLifecycleAction({
        actionKey: 'batch-triage:b-idle-1:sha-idle-1:payload_truncated',
        actionKind: 'batch-auto-triage',
        targetRef: 'b-idle-1',
        triggerSource: 'orchestrate',
        initialStatus: 'CLAIMED',
        now,
      }).claim.claimId,
    );
    let calls = 0;
    const lockedTick = await runOrchestratorTick(repo, {
      autoTriage: true,
      now,
      triageFn: async () => {
        calls += 1;
        return { workOrderId: 'idle-b-a', triggerId: 't', triggerKind: 'product_quality_alert', status: 'unresolved', attempt: 1, summary: 'locked' };
      },
    });
    expect(lockedTick.claimedCount).toBe(0);
    expect(calls).toBe(0);
    withStateDb(repo, (db) => { db.finalizeLifecycleActionClaim(lockId, 'COMPLETED', 'released', now); });

    // 2) Lock released -> autoTriage runs even when claimedCount === 0 and escalates.
    const idleTick1 = await runOrchestratorTick(repo, {
      autoTriage: true,
      now,
      triageFn: async (_r, opts) => {
        calls += 1;
        return { workOrderId: opts.workOrderId, triggerId: 't', triggerKind: 'product_quality_alert', status: 'unresolved', attempt: 1, summary: 'needs split' };
      },
    });
    expect(idleTick1.claimedCount).toBe(0);
    expect(calls).toBe(1);
    const hreq1 = withStateDb(repo, (db) =>
      db.listProtocolMessages({ kind: 'human_decision_request', status: 'OPEN' })[0]!,
    );
    expect((JSON.parse(hreq1.payloadJson) as { occurrenceCount?: number }).occurrenceCount).toBe(1);

    // 3) Repeated idle tick for same (headSha, failureKey) while hreq is OPEN must NOT inflate occurrenceCount.
    await runOrchestratorTick(repo, { autoTriage: true, now: '2026-12-24T14:01:00.000Z' });
    const hreq2 = withStateDb(repo, (db) => db.getProtocolMessage(hreq1.id)!);
    expect((JSON.parse(hreq2.payloadJson) as { occurrenceCount?: number }).occurrenceCount).toBe(1);

    // 4) If O resolves via retryBatchOnly (resetting triageAttempts to 0), runner must NOT overwrite triageAttempts back to 1.
    withStateDb(repo, (db) => {
      const b = db.getIntegrationBatch('b-idle-1')!;
      db.upsertIntegrationBatch({ ...b, integrationHeadSha: 'sha-idle-2', status: 'FAILED', triageAttempts: 0, failureReason: 'review failed' });
      db.upsertProtocolMessage({ ...hreq1, status: 'APPROVED' });
    });
    await runOrchestratorTick(repo, {
      autoTriage: true,
      now: '2026-12-24T14:02:00.000Z',
      triageFn: async (r, opts) => {
        withStateDb(r, (db) => {
          const b = db.getIntegrationBatch('b-idle-1')!;
          db.upsertIntegrationBatch({ ...b, status: 'STAGING', triageAttempts: 0 });
        });
        return { workOrderId: opts.workOrderId, triggerId: 't', triggerKind: 'product_quality_alert', status: 'resolved_tier2', attempt: 1, summary: 'retried' };
      },
    });
    const afterResolve = withStateDb(repo, (db) => db.getIntegrationBatch('b-idle-1')!);
    expect(afterResolve.triageAttempts).toBe(0);
    expect(afterResolve.status).toBe('STAGING');
  });

  it('resets death-spiral history on orch-ruling-reset, intervening COMPLETED session, and ignores stale reload reconciliations', async () => {
    const repo = mkRepo();
    fs.mkdirSync(path.join(repo, 'docs', 'ontology'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'ESSENTIAL.md'), '# Essential\nDeath spiral.\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'docs', 'ontology', 'core.md'),
      '# Ontology: Core\n- **Status:** active\n- **AppliesTo:** src/**\n## Responsibility\nCore\n',
      'utf8',
    );
    const { issueOrReviseWorkOrder } = await import('../../../src/governance/protocol/protocol-ledger.js');
    const item = submitOrchestratorRequest(repo, {
      slug: 'ds-reset',
      title: 'DS Reset',
      skipDesign: true,
      specPath: 'specs/ds-reset.md',
      scopeGlobs: ['src/ds-reset.ts'],
      gatePolicy: { designApproval: 'auto', mergeApproval: 'manual' },
    });
    issueOrReviseWorkOrder(repo, {
      id: 'ds-reset',
      title: 'DS Reset',
      purpose: 'Verify death-spiral reset.',
      acceptanceCriteria: ['Resets properly.'],
      domainIds: ['core'],
    });
    // Seed 3 stale reload FAILED sessions -> must NOT trigger death spiral.
    withStateDb(repo, (db) => {
      for (let i = 1; i <= 3; i += 1) {
        db.upsertOrchestratorSession({
          id: `osess_stale_${i}`,
          itemId: item.id,
          slug: item.slug,
          lane: 'impl',
          status: 'FAILED',
          workerRef: `pid:${9000 + i}`,
          claimedScopes: [],
          startedAt: `2026-12-24T10:0${i}:00.000Z`,
          endedAt: `2026-12-24T10:0${i}:30.000Z`,
          note: 'Reconciled stale session',
        });
      }
      db.upsertOrchestratorSession({
        id: 'osess_live_fail_1',
        itemId: item.id,
        slug: item.slug,
        lane: 'impl',
        status: 'RUNNING',
        workerRef: 'pid:9999',
        claimedScopes: [],
        startedAt: '2026-12-24T10:10:00.000Z',
        endedAt: null,
        note: null,
      });
    });
    const staleRes = completeOrchestratorSession(repo, {
      sessionId: 'osess_live_fail_1',
      outcome: 'FAILED',
      blockedReason: 'real error 1',
      note: 'real error 1',
      autoRecover: false,
      now: '2026-12-24T10:11:00.000Z',
    });
    expect(staleRes.deathSpiral).toBeUndefined();

    // Seed 2 identical failures, then an intervening COMPLETED session, then 1 more identical failure -> must NOT trip consecutive_identical.
    withStateDb(repo, (db) => {
      db.upsertOrchestratorSession({
        id: 'osess_fail_a',
        itemId: item.id,
        slug: item.slug,
        lane: 'impl',
        status: 'FAILED',
        workerRef: 'pid:1',
        claimedScopes: [],
        startedAt: '2026-12-24T10:20:00.000Z',
        endedAt: '2026-12-24T10:20:30.000Z',
        note: 'same boom',
      });
      db.upsertOrchestratorSession({
        id: 'osess_fail_b',
        itemId: item.id,
        slug: item.slug,
        lane: 'impl',
        status: 'FAILED',
        workerRef: 'pid:1',
        claimedScopes: [],
        startedAt: '2026-12-24T10:21:00.000Z',
        endedAt: '2026-12-24T10:21:30.000Z',
        note: 'same boom',
      });
      db.upsertOrchestratorSession({
        id: 'osess_ok_mid',
        itemId: item.id,
        slug: item.slug,
        lane: 'impl',
        status: 'COMPLETED',
        workerRef: 'pid:1',
        claimedScopes: [],
        startedAt: '2026-12-24T10:22:00.000Z',
        endedAt: '2026-12-24T10:22:30.000Z',
        note: 'succeeded',
      });
      db.upsertOrchestratorSession({
        id: 'osess_after_ok',
        itemId: item.id,
        slug: item.slug,
        lane: 'impl',
        status: 'RUNNING',
        workerRef: 'pid:1',
        claimedScopes: [],
        startedAt: '2026-12-24T10:23:00.000Z',
        endedAt: null,
        note: null,
      });
    });
    const afterOk = completeOrchestratorSession(repo, {
      sessionId: 'osess_after_ok',
      outcome: 'FAILED',
      blockedReason: 'same boom',
      note: 'same boom',
      autoRecover: false,
      now: '2026-12-24T10:23:30.000Z',
    });
    expect(afterOk.deathSpiral).toBeUndefined();

    // Verify orch-ruling-reset populates clearedFailedSessionIds when revising a BLOCKED/VERIFY_FAILED item.
    issueOrReviseWorkOrder(repo, {
      id: 'ds-reset',
      title: 'DS Reset',
      purpose: 'Verify death-spiral reset after ruling.',
      acceptanceCriteria: ['Resets properly after ruling.'],
      domainIds: ['core'],
      rulingRef: 'ruling-test-1',
    });
    const rulingResetClaims = withStateDb(repo, (db) =>
      db.listLifecycleActionClaims({ actionKind: 'orchestrator-retry-reset', targetRef: item.id })
        .filter((c) => c.actionKey.startsWith('orch-ruling-reset:')),
    );
    expect(rulingResetClaims.length).toBeGreaterThan(0);
    const clearedPayload = JSON.parse(rulingResetClaims.at(-1)!.evidenceJson) as { clearedFailedSessionIds?: string[] };
    expect(clearedPayload.clearedFailedSessionIds).toContain('osess_after_ok');
  });

  it('lets fast workers unblock dependents before slow siblings finish', async () => {
    const repo = mkRepo();
    submitOrchestratorRequest(repo, {
      slug: 'fast-a',
      title: 'Fast A',
      skipDesign: true,
      specPath: 'specs/fast-a.md',
      scopeGlobs: ['src/fast-a.ts'],
      gatePolicy: { mergeApproval: 'auto' },
    });
    submitOrchestratorRequest(repo, {
      slug: 'slow-b',
      title: 'Slow B',
      skipDesign: true,
      specPath: 'specs/slow-b.md',
      scopeGlobs: ['src/slow-b.ts'],
      gatePolicy: { mergeApproval: 'auto' },
    });
    submitOrchestratorRequest(repo, {
      slug: 'dep-c',
      title: 'Dependent C',
      skipDesign: true,
      specPath: 'specs/dep-c.md',
      scopeGlobs: ['src/dep-c.ts'],
      dependsOn: ['fast-a'],
      gatePolicy: { mergeApproval: 'auto' },
    });

    let slowFinished = false;
    let depStartedWhileSlowRunning = false;
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve; });

    const res = await runOrchestratorLoop(repo, {
      mode: 'drain',
      adapters: {
        runImpl: async (dispatch) => {
          if (dispatch.item.slug === 'fast-a') {
            await delay(10);
            return { outcome: 'COMPLETED', note: 'fast done' };
          }
          if (dispatch.item.slug === 'slow-b') {
            await slowGate;
            slowFinished = true;
            return { outcome: 'COMPLETED', note: 'slow done' };
          }
          if (dispatch.item.slug === 'dep-c') {
            depStartedWhileSlowRunning = !slowFinished;
            releaseSlow();
            return { outcome: 'COMPLETED', note: 'dep done' };
          }
          return { outcome: 'COMPLETED' };
        },
        runMerge: async (dispatch) => {
          if (dispatch.item.slug === 'fast-a') return { outcome: 'COMPLETED', note: 'merged a' };
          return { outcome: 'COMPLETED', note: 'merged' };
        },
      },
    });

    expect(depStartedWhileSlowRunning).toBe(true);
    expect(res.failed).toEqual([]);
    expect(res.completed.filter((c) => c.lane === 'merge')).toHaveLength(3);
  });

  function submitImpl(repo: string, slug: string, scope = slug, integrationBatchId?: string) {
    return submitOrchestratorRequest(repo, {
      slug, title: slug, skipDesign: true, specPath: `specs/${slug}.md`,
      scopeGlobs: [`src/${scope}.ts`],
      ...(integrationBatchId ? { integrationBatchId } : {}),
    });
  }

  function gate() {
    let open!: () => void;
    const wait = new Promise<void>((resolve) => { open = resolve; });
    return { wait, open };
  }

  it.each(['drain', 'once', 'max-ticks', 'abort'] as const)(
    'admits only eligible late submissions while a worker is held (%s)',
    async (scenario) => {
      const repo = mkRepo();
      submitImpl(repo, 'held');
      const controller = new AbortController();
      const started = gate(), release = gate();
      const calls: string[] = [];
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const run = runOrchestratorLoop(repo, {
        mode: scenario === 'once' ? 'once' : 'drain',
        maxTicks: scenario === 'max-ticks' ? 1 : 3,
        signal: controller.signal,
        adapters: {
          runImpl: async ({ item }) => {
            calls.push(item.slug);
            if (item.slug === 'held') {
              started.open();
              await release.wait;
            }
            return { outcome: 'COMPLETED' };
          },
        },
      });
      try {
        await Promise.race([started.wait, run]);
        if (scenario === 'abort') controller.abort();
        submitImpl(repo, 'conflict', 'held');
        await vi.advanceTimersByTimeAsync(5_000);
        submitImpl(repo, 'independent');
        await vi.advanceTimersByTimeAsync(5_000);
        expect(calls).toEqual(scenario === 'drain' ? ['held', 'independent'] : ['held']);
        release.open();
        const res = await run;
        expect(calls).toEqual(scenario === 'drain' ? ['held', 'independent', 'conflict'] : ['held']);
        expect(res.claimedCount).toBe(calls.length);
        expect(res.ticksExecuted).toBe(calls.length);
        expect(res.snapshot.activeSessions).toEqual([]);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        release.open();
        vi.useRealTimers();
        await run;
      }
    },
  );

  it('keeps unrelated workers moving during triage while holding its retry, batch and later decisions', async () => {
    const repo = mkRepo();
    const started = gate(), release = gate();
    fs.mkdirSync(path.join(repo, 'docs', 'ontology'), { recursive: true });
    const issue = (slug: string) => {
      fs.writeFileSync(path.join(repo, 'docs', 'ontology', `${slug}.md`),
        `# Ontology: ${slug}\n- **Status:** active\n- **AppliesTo:** src/${slug}.ts\n## Responsibility\n${slug}\n`);
      issueOrReviseWorkOrder(repo, {
        id: slug, title: slug, purpose: 'Needs revision', acceptanceCriteria: ['Works'],
        domainIds: [slug], sourceChatId: `s-${slug}`,
      });
    };
    issue('first');
    const batch = withStateDb(repo, (db) => db.getOrchestratorItemBySlug('first')!.integrationBatchId);
    expect(batch).toBeTruthy();
    const calls: string[] = [], decisions: string[] = [];
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const run = runOrchestratorLoop(repo, {
      mode: 'drain', autoRecover: false, autoTriage: true, skipMerge: true,
      adapters: {
        runImpl: async ({ item: { slug } }) => {
          calls.push(slug);
          if (slug === 'sibling' || decisions.includes(slug)) return { outcome: 'COMPLETED' };
          recordProductQualityAlert(repo, {
            workOrderId: slug, category: 'non-convergence',
            productImpactSummary: 'Needs revision', contractGap: 'Missing criteria',
          });
          return { outcome: 'FAILED', blockedReason: 'Needs revision' };
        },
      },
      triageFn: async (root, { workOrderId }) => {
        decisions.push(workOrderId);
        const triggerId = withStateDb(root, (db) => {
          const alert = db.listProtocolMessages({ workOrderId, status: 'OPEN', kind: 'product_quality_alert' })[0]!;
          db.upsertProtocolMessage({ ...alert, status: 'RESOLVED' });
          return alert.id;
        });
        retryOrchestratorItem(root, workOrderId);
        if (workOrderId === 'first') {
          started.open();
          await release.wait;
        }
        return { workOrderId, triggerId, triggerKind: 'product_quality_alert', status: 'resolved_tier2', attempt: 1, summary: 'Retry' };
      },
    });
    try {
      await Promise.race([started.wait, run]);
      submitImpl(repo, 'sibling', 'another', batch!);
      issue('other');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(calls).toEqual(['first', 'other']);
      expect(decisions).toEqual(['first']);
      release.open();
      const res = await run;
      expect(decisions).toEqual(['first', 'other']);
      expect(res.failed).toEqual([]);
      expect(res.completed.map(({ item }) => item.slug).sort()).toEqual(['first', 'other', 'sibling']);
      expect(res.claimedCount).toBe(5);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      release.open();
      vi.useRealTimers();
      await run;
    }
  });

  it('decouples impl and review lanes so overlapping impl starts while review runs concurrently', async () => {
    const repo = mkRepo();
    submitOrchestratorRequest(repo, {
      slug: 'pipe-a',
      title: 'Pipe A',
      skipDesign: true,
      specPath: 'specs/pipe-a.md',
      scopeGlobs: ['src/shared.ts'],
      gatePolicy: { mergeApproval: 'auto' },
    });
    submitOrchestratorRequest(repo, {
      slug: 'pipe-b',
      title: 'Pipe B',
      skipDesign: true,
      specPath: 'specs/pipe-b.md',
      scopeGlobs: ['src/shared.ts'],
      gatePolicy: { mergeApproval: 'auto' },
    });

    let pipeBImplStartedWhileAReviewing = false;
    let pipeAReviewActive = false;
    let releasePipeAReview!: () => void;
    const pipeAReviewGate = new Promise<void>((resolve) => { releasePipeAReview = resolve; });
    let markPipeAReviewStarted!: () => void;
    const pipeAReviewStarted = new Promise<void>((resolve) => { markPipeAReviewStarted = resolve; });
    const activeReviews = new Set<string>();
    let maxConcurrentReviews = 0;

    const res = await runOrchestratorLoop(repo, {
      mode: 'drain',
      decoupleReview: true,
      skipMerge: true,
      adapters: {
        runImpl: async (dispatch) => {
          if (dispatch.item.slug === 'pipe-b') {
            // Confirm pipe-b's impl overlaps concurrently with pipe-a's active review
            await Promise.race([pipeAReviewStarted, delay(100)]);
            if (pipeAReviewActive) pipeBImplStartedWhileAReviewing = true;
          }
          return { outcome: 'COMPLETED', nextStage: 'REVIEW_QUEUED', note: 'impl verified' };
        },
        runReview: async (dispatch) => {
          activeReviews.add(dispatch.item.slug);
          maxConcurrentReviews = Math.max(maxConcurrentReviews, activeReviews.size);
          if (dispatch.item.slug === 'pipe-a') {
            pipeAReviewActive = true;
            markPipeAReviewStarted();
            await pipeAReviewGate;
            pipeAReviewActive = false;
          } else {
            releasePipeAReview();
            await delay(15);
          }
          activeReviews.delete(dispatch.item.slug);
          return { outcome: 'COMPLETED', note: 'review ok' };
        },
      },
    });

    expect(pipeBImplStartedWhileAReviewing).toBe(true);
    expect(maxConcurrentReviews).toBeGreaterThanOrEqual(1);
    expect(res.failed).toEqual([]);
    const finalItems = getOrchestratorSnapshot(repo, { includeTerminal: true }).items;
    expect(finalItems.every((i) => i.stage === 'MERGE_QUEUED')).toBe(true);

    // Review failure auto-recovers to IMPL_QUEUED when recoverable; harness truncation does not.
    const recoverItem = submitOrchestratorRequest(repo, {
      slug: 'rev-recover',
      title: 'Rev Recover',
      skipDesign: true,
      specPath: 'specs/rev-recover.md',
      scopeGlobs: ['src/rev-recover.ts'],
    });
    const revClaim1 = claimNextOrchestratorDispatches(repo);
    const revTarget1 = revClaim1.claimed.find((c) => c.item.id === recoverItem.id)!;
    const toRev = completeOrchestratorSession(repo, {
      sessionId: revTarget1.session.id,
      outcome: 'COMPLETED',
      nextStageOverride: 'REVIEW_QUEUED',
    });
    expect(toRev.item.stage).toBe('REVIEW_QUEUED');

    const rClaim = claimNextOrchestratorDispatches(repo, { skipMerge: true });
    const rTarget = rClaim.claimed.find((c) => c.item.id === recoverItem.id)!;
    expect(rTarget.session.lane).toBe('review');
    const recRes = completeOrchestratorSession(repo, {
      sessionId: rTarget.session.id,
      outcome: 'FAILED',
      blockedReason: 'Review requested action (FIX)',
      autoRecover: true,
      maxAutoRecoveries: 2,
    });
    expect(recRes.recovered).toBe(true);
    expect(recRes.item.stage).toBe('IMPL_QUEUED');

    // Non-recoverable truncation in review halts in VERIFY_FAILED.
    const rClaim2 = claimNextOrchestratorDispatches(repo, { skipMerge: true });
    const rTarget2 = rClaim2.claimed.find((c) => c.item.id === recoverItem.id)!;
    completeOrchestratorSession(repo, {
      sessionId: rTarget2.session.id,
      outcome: 'COMPLETED',
      nextStageOverride: 'REVIEW_QUEUED',
    });
    const rClaim3 = claimNextOrchestratorDispatches(repo, { skipMerge: true });
    const rTarget3 = rClaim3.claimed.find((c) => c.item.id === recoverItem.id)!;
    const truncRes = completeOrchestratorSession(repo, {
      sessionId: rTarget3.session.id,
      outcome: 'FAILED',
      blockedReason: 'Harness payload/truncation (AUDIT_PAYLOAD_TOO_LARGE): too large',
      autoRecover: true,
      maxAutoRecoveries: 2,
      recoverable: false,
    });
    expect(truncRes.recovered).toBeUndefined();
    expect(truncRes.item.stage).toBe('VERIFY_FAILED');
  });

  it('excludes resolved_tier2 self-healed failures from runOrchestratorLoop.failed while staying fail-closed', async () => {
    const { issueOrReviseWorkOrder, recordProductQualityAlert } = await import('../../../src/governance/protocol/protocol-ledger.js');
    const setupWorkOrder = (repo: string, slug: string) => {
      fs.mkdirSync(path.join(repo, 'docs', 'ontology'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'ESSENTIAL.md'), '# Essential\nTest.\n', 'utf8');
      fs.writeFileSync(
        path.join(repo, 'docs', 'ontology', 'core.md'),
        '# Ontology: Core\n- **Status:** active\n- **AppliesTo:** src/**\n## Responsibility\nCore\n',
        'utf8',
      );
      submitOrchestratorRequest(repo, {
        slug,
        title: slug,
        skipDesign: true,
        specPath: `specs/${slug}.md`,
        scopeGlobs: [`src/${slug}.ts`],
      });
      issueOrReviseWorkOrder(repo, {
        id: slug,
        title: slug,
        purpose: `Verify ${slug}`,
        acceptanceCriteria: ['Passes.'],
        domainIds: ['core'],
      });
    };
    const raiseAlert = (repo: string, slug: string) =>
      recordProductQualityAlert(repo, {
        workOrderId: slug,
        category: 'non-convergence',
        affectedWorkOrders: [slug],
        affectedDomains: ['core'],
        productImpactSummary: `${slug} blocked on review`,
        contractGap: 'trait missing',
      });
    const resolveAlertsFor = (repo: string, slug: string) => {
      withStateDb(repo, (db) => {
        for (const a of db.listProtocolMessages({ kind: 'product_quality_alert', workOrderId: slug, status: 'OPEN' })) {
          db.upsertProtocolMessage({ ...a, status: 'RESOLVED' });
        }
      });
    };

    // Case A: mode='once' resolves via tier-2 triage and requeues to IMPL_QUEUED -> failed is empty.
    const repoOnce = mkRepo();
    setupWorkOrder(repoOnce, 'triage-once');
    const onceRes = await runOrchestratorLoop(repoOnce, {
      mode: 'once',
      autoTriage: true,
      autoRecover: false,
      adapters: {
        runImpl: async () => {
          raiseAlert(repoOnce, 'triage-once');
          return { outcome: 'FAILED', blockedReason: 'blind blocked', recoverable: false };
        },
      },
      triageFn: async (r, opts) => {
        resolveAlertsFor(r, opts.workOrderId);
        withStateDb(r, (db) => {
          const it = db.getOrchestratorItemBySlug(opts.workOrderId)!;
          db.upsertOrchestratorItem({ ...it, stage: 'IMPL_QUEUED', blockedReason: null });
        });
        return {
          workOrderId: opts.workOrderId,
          triggerId: 'alert-once',
          triggerKind: 'product_quality_alert',
          status: 'resolved_tier2',
          attempt: 1,
          summary: 'Revised WorkOrder to v2 and requeued',
        };
      },
    });
    expect(onceRes.failed).toEqual([]);
    expect(onceRes.triaged?.some((t) => t.status === 'resolved_tier2' && t.workOrderId === 'triage-once')).toBe(true);
    expect(onceRes.snapshot.items.find((i) => i.slug === 'triage-once')?.stage).toBe('IMPL_QUEUED');

    // Case B: mode='drain' self-heals on attempt 1 and completes on attempt 2 -> failed is empty.
    const repoDrain = mkRepo();
    setupWorkOrder(repoDrain, 'triage-drain');
    let drainAttempts = 0;
    const drainRes = await runOrchestratorLoop(repoDrain, {
      mode: 'drain',
      maxTicks: 10,
      autoTriage: true,
      autoRecover: false,
      skipMerge: true,
      adapters: {
        runImpl: async () => {
          drainAttempts += 1;
          if (drainAttempts === 1) {
            raiseAlert(repoDrain, 'triage-drain');
            return { outcome: 'FAILED', blockedReason: 'blind blocked', recoverable: false };
          }
          return { outcome: 'COMPLETED', note: 'fixed in v2' };
        },
        runReview: async () => ({ outcome: 'COMPLETED', note: 'approved' }),
      },
      triageFn: async (r, opts) => {
        resolveAlertsFor(r, opts.workOrderId);
        withStateDb(r, (db) => {
          const it = db.getOrchestratorItemBySlug(opts.workOrderId)!;
          db.upsertOrchestratorItem({ ...it, stage: 'IMPL_QUEUED', blockedReason: null });
        });
        return {
          workOrderId: opts.workOrderId,
          triggerId: 'alert-drain',
          triggerKind: 'product_quality_alert',
          status: 'resolved_tier2',
          attempt: 1,
          summary: 'Revised WorkOrder to v2 and requeued',
        };
      },
    });
    expect(drainAttempts).toBe(2);
    expect(drainRes.failed).toEqual([]);
    expect(drainRes.triaged?.some((t) => t.status === 'resolved_tier2' && t.workOrderId === 'triage-drain')).toBe(true);
    expect(drainRes.completed.some((c) => c.item.slug === 'triage-drain')).toBe(true);

    // Case C: mode='drain' fail-closed — attempt 1 self-heals, attempt 2 fails unresolved -> stays in failed.
    const repoFailClosed = mkRepo();
    setupWorkOrder(repoFailClosed, 'triage-fail-closed');
    let fcAttempts = 0;
    const fcRes = await runOrchestratorLoop(repoFailClosed, {
      mode: 'drain',
      maxTicks: 10,
      autoTriage: true,
      autoRecover: false,
      adapters: {
        runImpl: async () => {
          fcAttempts += 1;
          raiseAlert(repoFailClosed, 'triage-fail-closed');
          return { outcome: 'FAILED', blockedReason: `fail-${fcAttempts}`, recoverable: false };
        },
      },
      triageFn: async (r, opts) => {
        if (fcAttempts === 1) {
          resolveAlertsFor(r, opts.workOrderId);
          withStateDb(r, (db) => {
            const it = db.getOrchestratorItemBySlug(opts.workOrderId)!;
            db.upsertOrchestratorItem({ ...it, stage: 'IMPL_QUEUED', blockedReason: null });
          });
          return {
            workOrderId: opts.workOrderId,
            triggerId: 'alert-fc-1',
            triggerKind: 'product_quality_alert',
            status: 'resolved_tier2',
            attempt: 1,
            summary: 'Requeued once',
          };
        }
        return {
          workOrderId: opts.workOrderId,
          triggerId: 'alert-fc-2',
          triggerKind: 'product_quality_alert',
          status: 'unresolved',
          attempt: 2,
          summary: 'Still failing after v2',
        };
      },
    });
    expect(fcAttempts).toBe(2);
    expect(fcRes.failed).toHaveLength(1);
    expect(fcRes.failed[0]!.item.slug).toBe('triage-fail-closed');
    expect(fcRes.failed[0]!.error).toBe('fail-2');
    expect(fcRes.snapshot.items.find((i) => i.slug === 'triage-fail-closed')?.stage).toBe('VERIFY_FAILED');
  });

  it('auto-emits non-convergence alert on decoupled review exhaustion, surfaces pre-verify failure step, and catches impl->review ping-pong death spiral', async () => {
    const repo = mkRepo();
    fs.mkdirSync(path.join(repo, 'docs', 'ontology'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'ESSENTIAL.md'), '# Essential\nDecoupled review escalation.\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'docs', 'ontology', 'core.md'),
      '# Ontology: Core\n- **Status:** active\n- **AppliesTo:** src/**\n## Responsibility\nCore\n',
      'utf8',
    );
    const makeWo = (slug: string) => {
      issueOrReviseWorkOrder(repo, {
        id: slug,
        title: slug,
        purpose: 'Test decoupled review loop.',
        acceptanceCriteria: ['Converges via O triage.'],
        domainIds: ['core'],
        sourceChatId: 's-review-loop',
      });
      withStateDb(repo, (db) => {
        db.upsertOrchestratorItem({ ...db.getOrchestratorItemBySlug(slug)!, stage: 'IMPL_QUEUED', sourceChatId: 's-review-loop' });
      });
    };

    // 1) Decoupled review fails 3 times (initial + 2 autoRecoveries) -> auto-emits alert -> M->O resolves -> completes.
    makeWo('decoupled-esc');
    let reviewCalls = 0;
    let triageCalls = 0;
    const escRes = await runOrchestratorLoop(repo, {
      mode: 'drain',
      maxTicks: 15,
      autoRecover: true,
      maxAutoRecoveries: 2,
      autoTriage: true,
      skipMerge: true,
      decoupleReview: true,
      adapters: {
        runImpl: async () => ({ outcome: 'COMPLETED', nextStage: 'REVIEW_QUEUED', note: 'impl ok' }),
        runReview: async () => {
          reviewCalls += 1;
          if (reviewCalls <= 3) {
            return { outcome: 'FAILED', blockedReason: `Review requested action (FIX round ${reviewCalls})` };
          }
          return { outcome: 'COMPLETED', note: 'approved after triage' };
        },
      },
      triageFn: async (r, opts) => {
        triageCalls += 1;
        const openAlerts = withStateDb(r, (db) =>
          db.listProtocolMessages({ kind: 'product_quality_alert', workOrderId: opts.workOrderId, status: 'OPEN' }),
        );
        expect(openAlerts.length).toBeGreaterThanOrEqual(1);
        recordProductRuling(r, {
          triggerKind: 'product_quality_alert',
          triggerId: openAlerts[0]!.id,
          affectedWorkOrders: [opts.workOrderId],
          decisionSummary: 'Clarified criteria and requeued',
          rationale: 'Tier 2 resolution',
          waivedFindings: [{ findingId: 'F-1', reason: 'out of scope' }],
        });
        return {
          workOrderId: opts.workOrderId,
          triggerId: openAlerts[0]!.id,
          triggerKind: 'product_quality_alert',
          status: 'resolved_tier2',
          attempt: 1,
          summary: 'Clarified and requeued',
        };
      },
    });
    expect(reviewCalls).toBe(4);
    expect(triageCalls).toBe(1);
    expect(escRes.failed).toEqual([]);
    expect(escRes.completed.some((r) => r.item.slug === 'decoupled-esc' && r.lane === 'review')).toBe(true);

    // 2) defaultReviewWorker surfaces actual failed deterministic step name instead of generic FIX.
    makeWo('preverify-msg');
    writeTaskStatus(repo, {
      slug: 'preverify-msg',
      phase: 'VERIFY_FAILED',
      baseRef: 'main',
      headSha: 'abc1234',
      verifiedSha: null,
      verifyPassed: false,
      verifyAttempts: 1,
      lastConversationId: null,
      note: 'pre-verify failed',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      verification: {
        targetDir: repo,
        passed: false,
        productionFiles: 1,
        productionLines: 1,
        maxProductionLines: 0,
        steps: [{ step: 'game-rocks-heavy', passed: false, durationMs: 1200, detail: 'Rocks test failed: scope upgrade violation' }],
      },
    });
    const preDispatch = claimNextOrchestratorDispatches(repo, { workerRef: 'pid:1' }).claimed
      .find((d) => d.item.slug === 'preverify-msg')!;
    const preRes = await defaultReviewWorker(
      { ...preDispatch, item: { ...preDispatch.item, integrationBatchId: null } },
      { repoRoot: repo, workerRef: 'pid:1' },
      {
      runBlind: async () => ({
        schemaVersion: 'crucible-task-review-v1',
        slug: 'preverify-msg',
        specPath: 'specs/preverify-msg.md',
        baseRef: 'main',
        baseCommitSha: '0000000',
        candidateCommitSha: 'abc1234',
        mergedCommitSha: null,
        mode: 'audit',
        deterministicPassed: false,
        canMerge: false,
        postMergeRegression: false,
        overallRecommendation: 'FIX',
        pendingEvaluators: [],
        evaluatorResults: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    });
    expect(preRes.outcome).toBe('FAILED');
    expect(preRes.blockedReason).toContain('Review pre-verify failed [game-rocks-heavy]');
    expect(preRes.blockedReason).toContain('scope upgrade violation');
    completeOrchestratorSession(repo, { sessionId: preDispatch.session.id, outcome: 'COMPLETED' });

    // 3) impl COMPLETED -> review FAILED ping-pong does NOT reset review failure history -> trips death spiral at 4th failure.
    makeWo('pingpong-ds');
    let ppReviews = 0;
    const ppRes = await runOrchestratorLoop(repo, {
      mode: 'drain',
      maxTicks: 20,
      autoRecover: true,
      maxAutoRecoveries: 6,
      autoTriage: false,
      skipMerge: true,
      decoupleReview: true,
      adapters: {
        runImpl: async () => ({ outcome: 'COMPLETED', nextStage: 'REVIEW_QUEUED', note: 'impl ok' }),
        runReview: async () => {
          ppReviews += 1;
          return { outcome: 'FAILED', blockedReason: `Review requested action (FIX)` };
        },
      },
    });
    expect(ppReviews).toBe(4);
    expect(ppRes.failed.some((r) => r.item.slug === 'pingpong-ds' && r.deathSpiral?.reason === 'total_failures')).toBe(true);
    expect(ppRes.snapshot.pendingHumanDecisions?.some((h) => h.workOrderId === 'pingpong-ds' && h.reason === 'death_spiral_detected')).toBe(true);
  });

  it('keeps stream-merged item MERGED on deferred integration failure and immediately triggers O triage', async () => {
    const repo = mkRepo();
    fs.mkdirSync(path.join(repo, 'docs', 'ontology'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'ESSENTIAL.md'), '# Essential\nStreaming runner test.\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'docs', 'ontology', 'core.md'),
      '# Ontology: Core\n- **Status:** active\n- **AppliesTo:** src/**\n## Responsibility\nCore\n',
      'utf8',
    );
    const { execFileSync } = await import('node:child_process');
    const gitRun = (cwd: string, args: string[]) =>
      execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    gitRun(repo, ['init', '-b', 'main']);
    gitRun(repo, ['config', 'user.email', 'test@crucible.local']);
    gitRun(repo, ['config', 'user.name', 'Crucible Test']);
    gitRun(repo, ['config', 'commit.gpgsign', 'false']);
    gitRun(repo, ['config', 'core.autocrlf', 'false']);
    fs.writeFileSync(path.join(repo, '.gitignore'), '.crucible-runtime/\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify({
      schemaVersion: 'crucible-config-v1',
      maxProductionLines: 0,
      maxTaskNetLines: 0,
      evaluatorTimeoutMs: 30000,
      verifyCommands: [{ name: 'fail-check', command: 'node -e "process.exit(1)"' }],
    }), 'utf8');
    gitRun(repo, ['add', '-A']);
    gitRun(repo, ['commit', '-m', 'init']);

    const { ensureChatWorktree } = await import('../../../src/execution/worktree/chat-worktree.js');
    const { startWorktree } = await import('../../../src/execution/worktree/worktree.js');
    const { issueOrReviseWorkOrder, recordQualityVerdict } = await import('../../../src/governance/protocol/protocol-ledger.js');
    const { checkStateInvariants } = await import('../../../src/infrastructure/database/state-invariants.js');

    const chatId = 's-stream-runner';
    const chatWt = await ensureChatWorktree({ repoRoot: repo, sessionId: chatId });
    const woA = issueOrReviseWorkOrder(repo, { id: 'sr-a', title: 'A', purpose: 'A', acceptanceCriteria: ['A'], domainIds: ['core'], sourceChatId: chatId, sessionId: chatId }).workOrder;
    const woB = issueOrReviseWorkOrder(repo, { id: 'sr-b', title: 'B', purpose: 'B', acceptanceCriteria: ['B'], domainIds: ['core'], sourceChatId: chatId, sessionId: chatId }).workOrder;

    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    for (const [slug, wo, file] of [['sr-a', woA, 'src/sr-a.ts'], ['sr-b', woB, 'src/sr-b.ts']] as const) {
      fs.writeFileSync(path.join(repo, 'specs', `${slug}.md`), `# ${slug}\n\n## Goal\n${slug}\n`, 'utf8');
      const wt = await startWorktree({ repoRoot: repo, slug, baseRef: chatWt.branchName });
      fs.mkdirSync(path.join(wt.worktreePath, 'src'), { recursive: true });
      fs.writeFileSync(path.join(wt.worktreePath, file), `export const x = "${slug}";\n`, 'utf8');
      gitRun(wt.worktreePath, ['add', '-A']);
      gitRun(wt.worktreePath, ['commit', '-m', `feat(${slug})`]);
      const sha = gitRun(wt.worktreePath, ['rev-parse', 'HEAD']);
      recordQualityVerdict(repo, { workOrderId: slug, revision: wo.revision, baselineHash: wo.baselineHash, headSha: sha, changedFiles: [file], summary: 'OK' });
    }
    withStateDb(repo, (db) => {
      for (const slug of ['sr-a', 'sr-b']) {
        const it = db.getOrchestratorItemBySlug(slug)!;
        db.upsertOrchestratorItem({ ...it, stage: 'MERGE_QUEUED' });
      }
    });

    const triagedSlugs: string[] = [];
    const loopRes = await runOrchestratorLoop(repo, {
      mode: 'drain',
      maxTicks: 10,
      autoTriage: true,
      autoRecover: false,
      triageFn: async (_root, opts) => {
        triagedSlugs.push(opts.workOrderId);
        return {
          workOrderId: opts.workOrderId,
          triggerId: 'alert-stream',
          triggerKind: 'product_quality_alert',
          status: 'unresolved',
          attempt: 1,
          summary: 'Deferred verify failed',
        };
      },
    });
    expect(loopRes.failed).toEqual([]);
    expect(checkStateInvariants(repo)).toEqual([]);
    expect(withStateDb(repo, (db) => db.getOrchestratorItemBySlug('sr-a')?.stage)).toBe('MERGED');
    expect(withStateDb(repo, (db) => db.getOrchestratorItemBySlug('sr-b')?.stage)).toBe('MERGED');
    const batchId = withStateDb(repo, (db) => db.getOrchestratorItemBySlug('sr-a')!.integrationBatchId!);
    expect(withStateDb(repo, (db) => db.getIntegrationBatch(batchId)?.status)).toBe('FAILED');
    expect(triagedSlugs.length).toBeGreaterThan(0);
  });
});
