import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../../../src/cli.js';
import {
  approveOrchestratorGate,
  cancelOrchestratorItem,
  cancelOrchestratorItemWithTermination,
  claimNextOrchestratorDispatches,
  classifyImplFailure,
  classifyMergeFailure,
  completeOrchestratorSession,
  countAutoRecoveriesSinceLastRetry,
  DEFAULT_MAX_AUTO_RECOVERIES,
  getOrchestratorSnapshot,
  normalizeScopeGlobs,
  ORCHESTRATOR_SHARED_HOTSPOTS,
  planOrchestratorDispatch,
  resolveDefaultGatePolicy,
  retryOrchestratorItem,
  scopeGlobsConflict,
  submitOrchestratorRequest,
  TASK_WORKER_CACHE_PREFIX,
  type TerminateWorkerResult,
} from '../../../src/orchestration/queue/orchestrator.js';
import {
  getStateDbPath,
  MAX_TASK_EVENTS,
  STATE_DB_SCHEMA_VERSION,
  withStateDb,
  type OrchestratorItemRecord,
  type OrchestratorSessionRecord,
} from '../../../src/infrastructure/database/state-db.js';
import {
  hasTaskStatusMirror,
  readTaskStatus,
  syncTaskStatusMirrorIfPresent,
  writeTaskStatus,
  type ActiveTaskStatus,
} from '../../../src/infrastructure/database/state-snapshot.js';
import { runGit } from '../../../src/execution/worktree/git-client.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

const tempDirs: string[] = [];

function mkRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-orch-'));
  tempDirs.push(dir);
  return dir;
}

it('defers pickup only during the human-approved maintenance fast-forward', () => {
  const root = mkRepo(), now = new Date().toISOString();
  submitOrchestratorRequest(root, { slug: 'during-promotion', title: 'queued' });
  const set = (status: string) => withStateDb(root, db => db.upsertProtocolMessage({
    kind: 'maintenance_session', id: 'test-maintenance', workOrderId: 'maintenance:active', status, revision: 1,
    baselineHash: null, headSha: null, payloadJson: '{}', createdAt: now, updatedAt: now,
  }));
  set('APPLYING');
  expect(claimNextOrchestratorDispatches(root)).toMatchObject({ claimed: [], deferred: [{ reason: 'maintenance_applying' }] });
  set('APPLIED');
  expect(claimNextOrchestratorDispatches(root).claimed).toHaveLength(1);
});

function makeItem(overrides: Partial<OrchestratorItemRecord> & { id: string; slug: string }): OrchestratorItemRecord {
  return {
    title: overrides.slug,
    requestText: overrides.slug,
    sourceChatId: null,
    complexity: 'standard',
    stage: 'DESIGN_QUEUED',
    scopeGlobs: [],
    dependsOn: [],
    gatePolicy: { designApproval: 'manual', mergeApproval: 'manual' },
    priority: 0,
    activeSessionId: null,
    specPath: null,
    blockedReason: null,
    createdAt: '2026-12-07T00:00:00.000Z',
    updatedAt: '2026-12-07T00:00:00.000Z',
    ...overrides,
  };
}

function makeSession(overrides: Partial<OrchestratorSessionRecord> & { id: string; itemId: string; slug: string }): OrchestratorSessionRecord {
  return {
    lane: 'impl',
    status: 'RUNNING',
    claimedScopes: [],
    workerRef: null,
    startedAt: '2026-12-07T00:00:00.000Z',
    endedAt: null,
    note: null,
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('state-db v1 -> v2 backward-compatible schema migration', () => {
  it('upgrades existing v1 SQLite DB non-destructively and adds orchestrator tables', () => {
    const repo = mkRepo();
    const dbPath = getStateDbPath(repo);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE task_status (
          slug TEXT PRIMARY KEY, phase TEXT NOT NULL, base_ref TEXT, head_sha TEXT, verified_sha TEXT,
          verify_passed INTEGER, verify_attempts INTEGER NOT NULL DEFAULT 0, last_conversation_id TEXT,
          initial_head_sha TEXT, resume_count INTEGER NOT NULL DEFAULT 0, last_exit_reason TEXT,
          last_log_path TEXT, verification_json TEXT, note TEXT NOT NULL, started_at TEXT, updated_at TEXT NOT NULL
        );
        CREATE TABLE ledger_entries (
          id TEXT PRIMARY KEY, kind TEXT NOT NULL, timestamp TEXT NOT NULL, slug TEXT NOT NULL, feature TEXT NOT NULL,
          role TEXT, provider TEXT, model TEXT, billing TEXT, rework INTEGER, event TEXT, payload_json TEXT NOT NULL
        );
        CREATE TABLE task_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL, slug TEXT NOT NULL,
          event_type TEXT NOT NULL, phase TEXT, detail TEXT
        );
        CREATE TABLE runtime_cache (key TEXT PRIMARY KEY, value_text TEXT NOT NULL, updated_at TEXT NOT NULL);
        PRAGMA user_version = 1;
      `);
      raw.prepare('INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?)').run('keep', 'yes', '2026-12-01T00:00:00.000Z');
    } finally {
      raw.close();
    }

    withStateDb(repo, (db) => {
      expect(db.getMeta('keep')).toBe('yes');
      expect(db.listOrchestratorItems()).toEqual([]);
      expect(db.listOrchestratorSessions()).toEqual([]);
      expect(db.listLifecycleActionClaims()).toEqual([]);
    });

    const verify = new DatabaseSync(dbPath);
    try {
      expect(verify.prepare('PRAGMA user_version').get()?.['user_version']).toBe(STATE_DB_SCHEMA_VERSION);
      const tables = (verify.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name);
      expect(tables).toEqual(expect.arrayContaining(['orchestrator_items', 'orchestrator_sessions', 'lifecycle_action_claims', 'execution_spans']));
    } finally {
      verify.close();
    }
  });
});

describe('scope overlap engine and default gate policy', () => {
  it('normalizes globs and detects exact, dir, wildcard, hotspot, and empty-scope conflicts', () => {
    expect(normalizeScopeGlobs([' ./src\\foo.ts ', 'src/foo.ts', '/src/bar/', ''])).toEqual(['src/foo.ts', 'src/bar']);
    expect(ORCHESTRATOR_SHARED_HOTSPOTS).toEqual([
      'package.json', 'crucible.config.json', 'src/types.ts', 'src/cli.ts', 'vscode-extension/package.json',
    ]);

    expect(scopeGlobsConflict(['src/a.ts'], ['src/b.ts']).conflicts).toBe(false);
    expect(scopeGlobsConflict(['src/mod-a'], ['src/mod-b/file.ts']).conflicts).toBe(false);
    expect(scopeGlobsConflict(['src/foo'], ['src/foobar.ts']).conflicts).toBe(false);

    expect(scopeGlobsConflict(['src/**'], ['src/foo.ts']).conflicts).toBe(true);
    expect(scopeGlobsConflict(['src/*.ts'], ['src/foo.ts']).conflicts).toBe(true);
    expect(scopeGlobsConflict(['src/a?.ts'], ['src/ab.ts']).conflicts).toBe(true);
    expect(scopeGlobsConflict(['src/a?.ts'], ['src/abc.ts']).conflicts).toBe(false);
    expect(scopeGlobsConflict(['src/sub'], ['src/sub/deep/x.ts']).conflicts).toBe(true);

    const hotspotTypes = scopeGlobsConflict(['src/a.ts', 'src/types.ts'], ['src/b.ts', 'src/types.ts']);
    expect(hotspotTypes.conflicts).toBe(true);
    expect(hotspotTypes.reasons).toContain('hotspot:src/types.ts');

    const hotspotPkg = scopeGlobsConflict(['package.json'], ['**']);
    expect(hotspotPkg.conflicts).toBe(true);
    expect(hotspotPkg.reasons).toContain('hotspot:package.json');

    const emptyConflict = scopeGlobsConflict([], ['src/a.ts']);
    expect(emptyConflict.conflicts).toBe(true);
    expect(emptyConflict.reasons).toContain('empty_scope_conservative_conflict');
  });

  it('resolves default gate policies for simple, standard, complex, and overrides', () => {
    expect(resolveDefaultGatePolicy('simple')).toEqual({ designApproval: 'auto', mergeApproval: 'manual' });
    expect(resolveDefaultGatePolicy('standard')).toEqual({ designApproval: 'manual', mergeApproval: 'manual' });
    expect(resolveDefaultGatePolicy('complex')).toEqual({ designApproval: 'manual', mergeApproval: 'manual' });
    expect(resolveDefaultGatePolicy('standard', { designApproval: 'auto', mergeApproval: 'auto' })).toEqual({
      designApproval: 'auto',
      mergeApproval: 'auto',
    });
  });
});

it.each([
  ['chat-s-test', [], 'chat-s-test'],
  ['worker', ['worker'], 'worker'],
  ['unrelated', [], null],
  ['unrelated', ['worker'], null],
] as const)('uses promotion time for %s with staged workers %j', (slug, staged, expected) => {
  const root = mkRepo(), now = new Date().toISOString(), since = Date.parse(now);
  const old = new Date(since - 25 * 3600_000).toISOString();
  withStateDb(root, db => {
    db.upsertIntegrationBatch({ batchId: 'b-test', chatSessionId: 's-test', chatWorktreeSlug: 'chat-s-test',
      stagingSlug: null, stagingBranch: null, baseCommitSha: null, stagedSlugs: [...staged],
      integrationHeadSha: 'abc12345', triageAttempts: 0, failureReason: null, createdAt: old, updatedAt: now, status: 'PROMOTED' });
    db.upsertOrchestratorItem(makeItem({ id: slug, slug, stage: 'MERGED', integrationBatchId: 'b-test',
      sourceChatId: 's-test', createdAt: old, updatedAt: old }));
  });
  const snapshot = getOrchestratorSnapshot(root, { mergedSince: since });
  expect(snapshot.recentMerged?.map(i => i.slug)).toEqual(expected ? [expected] : []);
  if (expected) expect(snapshot.recentMerged?.[0]?.targetBranch).toBe('crucible/chat-s-test');
  expect(snapshot.recentPromotions).toBeUndefined();
  expect(getOrchestratorSnapshot(root, { mergedSince: since + 1 }).recentMerged).toEqual([]);
});

it('reports a multi-worker promotion once and never exposes stream merges as final', () => {
  const root = mkRepo(), now = new Date().toISOString(), since = Date.parse(now);
  const batch = { batchId: 'b-test', chatSessionId: 's-test', chatWorktreeSlug: 'chat-s-test',
    stagingSlug: null, stagingBranch: null, baseCommitSha: null, stagedSlugs: ['a','b'],
    integrationHeadSha: 'abc12345', triageAttempts: 0, failureReason: null, createdAt: now, updatedAt: now };
  const read = () => getOrchestratorSnapshot(root, { mergedSince: since });
  withStateDb(root, db => {
    db.upsertIntegrationBatch({ ...batch, status: 'COLLECTING' });
    for (const slug of batch.stagedSlugs) db.upsertOrchestratorItem(makeItem({ id: slug, slug, stage: 'MERGED',
      integrationBatchId: batch.batchId, sourceChatId: batch.chatSessionId, updatedAt: now }));
  });
  for (const status of ['COLLECTING', 'FAILED', 'READY_TO_PROMOTE', 'PROMOTED'] as const) {
    withStateDb(root, db => db.upsertIntegrationBatch({ ...batch, status }));
    const snapshot = read();
    expect(snapshot.recentMerged).toEqual([]);
    expect(snapshot.recentPromotions ?? []).toEqual(status === 'PROMOTED'
      ? [{ batchId: 'b-test', chatSessionId: 's-test', slugs: ['a','b'], head: 'abc12345' }] : []);
  }
  expect(getOrchestratorSnapshot(root, { mergedSince: since + 1 }).recentPromotions).toBeUndefined();
});

describe('submission validation and deterministic scheduler', () => {
  it('validates duplicate active slugs, default gates, and skipDesign', () => {
    const repo = mkRepo();
    const first = submitOrchestratorRequest(repo, { slug: 'feat-a', title: 'Feature A', complexity: 'simple' });
    expect(first.stage).toBe('DESIGN_QUEUED');
    expect(first.gatePolicy).toEqual({ designApproval: 'auto', mergeApproval: 'manual' });

    expect(() => submitOrchestratorRequest(repo, { slug: 'feat-a', title: 'Duplicate' })).toThrow(/Active orchestrator item already exists/);
    expect(() => submitOrchestratorRequest(repo, { slug: 'feat-b', title: 'No spec', skipDesign: true })).toThrow(/skipDesign requires/);

    const directImpl = submitOrchestratorRequest(repo, {
      slug: 'feat-b',
      title: 'Direct Impl',
      complexity: 'complex',
      skipDesign: true,
      specPath: 'specs/feat-b.md',
      scopeGlobs: ['src/b.ts'],
    });
    expect(directImpl.stage).toBe('IMPL_QUEUED');
    expect(directImpl.gatePolicy).toEqual({ designApproval: 'manual', mergeApproval: 'manual' });
  });

  it('schedules design, impl (parallel non-overlapping + deps), and strictly serial merge lanes', () => {
    const items: OrchestratorItemRecord[] = [
      makeItem({ id: 'd1', slug: 'design-a', stage: 'DESIGN_QUEUED', priority: 1 }),
      makeItem({ id: 'd2', slug: 'design-b', stage: 'DESIGN_QUEUED', priority: 2 }),
      makeItem({ id: 'd3', slug: 'design-a', stage: 'DESIGN_QUEUED', priority: 0 }),
      makeItem({ id: 'dep-merged', slug: 'base-ok', stage: 'MERGED' }),
      makeItem({ id: 'dep-discarded', slug: 'base-dead', stage: 'DISCARDED' }),
      makeItem({ id: 'i1', slug: 'impl-a', stage: 'IMPL_QUEUED', scopeGlobs: ['src/a.ts'], dependsOn: ['base-ok'], priority: 5 }),
      makeItem({ id: 'i2', slug: 'impl-overlap', stage: 'IMPL_QUEUED', scopeGlobs: ['src/**'], priority: 4 }),
      makeItem({ id: 'i3', slug: 'impl-b', stage: 'IMPL_QUEUED', scopeGlobs: ['src/b.ts'], priority: 3 }),
      makeItem({ id: 'i4', slug: 'impl-blocked', stage: 'IMPL_QUEUED', scopeGlobs: ['src/c.ts'], dependsOn: ['base-dead'], priority: 10 }),
      makeItem({ id: 'i5', slug: 'impl-unmet', stage: 'IMPL_QUEUED', scopeGlobs: ['src/d.ts'], dependsOn: ['design-a'], priority: 10 }),
      makeItem({ id: 'm1', slug: 'merge-1', stage: 'MERGE_QUEUED', priority: 1, createdAt: '2026-12-07T00:01:00.000Z' }),
      makeItem({ id: 'm2', slug: 'merge-2', stage: 'MERGE_QUEUED', priority: 1, createdAt: '2026-12-07T00:02:00.000Z' }),
    ];

    const plan = planOrchestratorDispatch({
      items,
      sessions: [],
      limits: { maxConcurrentDesign: 4, maxConcurrentImpl: 2, maxConcurrentMerge: 5 },
    });

    expect(plan.launchable.map((d) => `${d.lane}:${d.slug}`)).toEqual([
      'design:design-b',
      'design:design-a',
      'impl:impl-a',
      'impl:impl-b',
      'merge:merge-1',
    ]);
    const deferredById = new Map(plan.deferred.map((d) => [d.itemId, d.reason]));
    expect(deferredById.get('d3')).toBe('duplicate_design_slug');
    expect(deferredById.get('i2')).toBe('scope_conflict');
    expect(deferredById.get('i4')).toBe('dependency_blocked');
    expect(deferredById.get('i5')).toBe('dependency_unmet');
    expect(deferredById.get('m2')).toBe('merge_lane_busy');

    // Existing running merge session blocks all merge dispatches.
    const busyMergePlan = planOrchestratorDispatch({
      items: [makeItem({ id: 'm1', slug: 'merge-1', stage: 'MERGE_QUEUED' })],
      sessions: [makeSession({ id: 's-m', itemId: 'm0', slug: 'merge-0', lane: 'merge' })],
    });
    expect(busyMergePlan.launchable).toEqual([]);
    expect(busyMergePlan.deferred[0]?.reason).toBe('merge_lane_busy');
  });

  it('prevents double-claiming on immediate repeated claimNextOrchestratorDispatches', () => {
    const repo = mkRepo();
    submitOrchestratorRequest(repo, { slug: 'task-1', title: 'Task 1', scopeGlobs: ['src/a.ts'] });
    submitOrchestratorRequest(repo, { slug: 'task-2', title: 'Task 2', scopeGlobs: ['src/b.ts'] });

    const firstClaim = claimNextOrchestratorDispatches(repo);
    expect(firstClaim.claimed).toHaveLength(2);
    expect(firstClaim.activeCounts.design).toBe(2);

    const secondClaim = claimNextOrchestratorDispatches(repo);
    expect(secondClaim.claimed).toHaveLength(0);
    expect(secondClaim.activeCounts.design).toBe(2);
  });
});

describe('full lifecycle transitions, failures, cancellation, and CLI integration', () => {
  it('runs submit -> design -> approve -> impl -> approve -> merge -> MERGED plus fail/cancel paths', () => {
    const repo = mkRepo();
    const item = submitOrchestratorRequest(repo, { slug: 'full-flow', title: 'Full Flow', complexity: 'standard', sourceChatId: 'chat-uv' });
    expect(item.stage).toBe('DESIGN_QUEUED');

    // Design claim & complete -> AWAITING_DESIGN_APPROVAL
    const c1 = claimNextOrchestratorDispatches(repo);
    expect(c1.claimed).toHaveLength(1);
    expect(c1.claimed[0]!.item.stage).toBe('DESIGNING');
    const doneDesign = completeOrchestratorSession(repo, {
      sessionId: c1.claimed[0]!.session.id,
      outcome: 'COMPLETED',
      specPath: 'specs/full-flow.md',
      scopeGlobs: ['src/full-flow.ts'],
    });
    expect(doneDesign.item.stage).toBe('AWAITING_DESIGN_APPROVAL');
    expect(doneDesign.item.specPath).toBe('specs/full-flow.md');
    expect(doneDesign.item.scopeGlobs).toEqual(['src/full-flow.ts']);

    // Approve design -> IMPL_QUEUED
    const approvedDesign = approveOrchestratorGate(repo, 'full-flow');
    expect(approvedDesign.stage).toBe('IMPL_QUEUED');
    expect(() => approveOrchestratorGate(repo, 'full-flow')).toThrow(/Cannot approve gate/);

    // Impl claim & complete -> AWAITING_MERGE_APPROVAL
    const c2 = claimNextOrchestratorDispatches(repo);
    expect(c2.claimed[0]!.item.stage).toBe('IMPLEMENTING');
    const doneImpl = completeOrchestratorSession(repo, { sessionId: c2.claimed[0]!.session.id, outcome: 'COMPLETED' });
    expect(doneImpl.item.stage).toBe('AWAITING_MERGE_APPROVAL');

    // Approve merge -> MERGE_QUEUED -> claim -> complete -> MERGED
    const approvedMerge = approveOrchestratorGate(repo, item.id);
    expect(approvedMerge.stage).toBe('MERGE_QUEUED');
    const c3 = claimNextOrchestratorDispatches(repo);
    expect(c3.claimed[0]!.item.stage).toBe('MERGING');
    const doneMerge = completeOrchestratorSession(repo, { sessionId: c3.claimed[0]!.session.id, outcome: 'COMPLETED' });
    expect(doneMerge.item.stage).toBe('MERGED');
    const mergedAt = Date.parse(doneMerge.item.updatedAt);
    expect(getOrchestratorSnapshot(repo, { mergedSince: mergedAt }).recentMerged)
      .toMatchObject([{ id: item.id, sourceChatId: 'chat-uv', stage: 'MERGED' }]);
    expect(getOrchestratorSnapshot(repo, { mergedSince: mergedAt + 1 }).recentMerged).toEqual([]);

    // Failure path: impl FAILED -> VERIFY_FAILED
    submitOrchestratorRequest(repo, {
      slug: 'fail-impl',
      title: 'Fail Impl',
      skipDesign: true,
      specPath: 'specs/fail-impl.md',
      scopeGlobs: ['src/fail.ts'],
    });
    const cf = claimNextOrchestratorDispatches(repo);
    const failedImpl = completeOrchestratorSession(repo, {
      sessionId: cf.claimed[0]!.session.id,
      outcome: 'FAILED',
      blockedReason: 'unit tests failed',
    });
    expect(failedImpl.item.stage).toBe('VERIFY_FAILED');
    expect(failedImpl.item.blockedReason).toBe('unit tests failed');

    // Cancel path while RUNNING
    submitOrchestratorRequest(repo, { slug: 'cancel-me', title: 'Cancel Me' });
    const cc = claimNextOrchestratorDispatches(repo);
    expect(cc.claimed[0]!.item.stage).toBe('DESIGNING');
    const cancelled = cancelOrchestratorItem(repo, 'cancel-me', 'no longer needed');
    expect(cancelled.item.stage).toBe('DISCARDED');
    expect(cancelled.item.blockedReason).toBe('no longer needed');
    expect(cancelled.cancelledSessions).toHaveLength(1);
    expect(cancelled.cancelledSessions[0]!.status).toBe('CANCELLED');

    const snap = getOrchestratorSnapshot(repo);
    expect(snap.activeSessions).toEqual([]);
    expect(snap.items.map((i) => i.slug)).toEqual(['fail-impl']);
  });

  it('holds human orders when PdM asks for clarification, fails or returns an invalid decision', async () => {
    const repo = mkRepo();
    const args = ['queue', 'submit', '--repo', repo, '--slug', 'pending', '--title', 'Resolve scope'];
    for (const reviewPdmInstruction of [
      async () => ({ route: 'clarify', reason: 'Which scope?' }),
      async () => ({ route: 'forward' }),
      async () => { throw Error('offline'); },
    ]) {
      await expect(runCli(args, { reviewPdmInstruction })).rejects.toThrow();
      expect(getOrchestratorSnapshot(repo).items).toHaveLength(0);
    }
  });

  it('supports CLI orchestrate submit / status / plan / approve / cancel with --json', async () => {
    const repo = mkRepo();
    const execCli = async (args: string[]): Promise<{ code: number; out: string }> => {
      let out = '';
      const code = await runCli([...args, '--repo', repo], {
        reviewPdmInstruction: async () => ({ route: 'forward', reason: 'Consistent' }),
        writeOut: (t) => { out += t; },
        writeErr: () => {},
      });
      return { code, out };
    };

    const sub = await execCli([
      'queue', 'submit',
      '--slug', 'cli-task',
      '--title', 'CLI Task',
      '--request', 'Build CLI feature',
      '--complexity', 'standard',
      '--scope', 'src/cli-task.ts',
      '--chat-id', 'chat-42',
      '--json',
    ]);
    expect(sub.code).toBe(0);
    const created = JSON.parse(sub.out) as OrchestratorItemRecord;
    expect(created.slug).toBe('cli-task');
    expect(created.sourceChatId).toBe('chat-42');

    const statusRes = await execCli(['queue', 'status', '--max-design', '2', '--max-impl', '1', '--json']);
    expect(statusRes.code).toBe(0);
    const status = JSON.parse(statusRes.out) as { items: OrchestratorItemRecord[]; plan: { launchable: Array<{ slug: string; lane: string }> } };
    expect(status.items).toHaveLength(1);
    expect(status.plan.launchable).toEqual([expect.objectContaining({ slug: 'cli-task', lane: 'design' })]);

    // Move through design to AWAITING_DESIGN_APPROVAL so CLI approve works
    const claimed = claimNextOrchestratorDispatches(repo);
    completeOrchestratorSession(repo, { sessionId: claimed.claimed[0]!.session.id, outcome: 'COMPLETED' });

    const approveRes = await execCli(['queue', 'approve', 'cli-task', '--json']);
    expect(approveRes.code).toBe(0);
    const approved = JSON.parse(approveRes.out) as OrchestratorItemRecord;
    expect(approved.stage).toBe('IMPL_QUEUED');

    const cancelRes = await execCli(['queue', 'cancel', 'cli-task', '--reason', 'done testing', '--json']);
    expect(cancelRes.code).toBe(0);
    const cancelled = JSON.parse(cancelRes.out) as { item: OrchestratorItemRecord };
    expect(cancelled.item.stage).toBe('DISCARDED');
    expect(cancelled.item.blockedReason).toBe('done testing');
  });

  it('enforces serial mode in planOrchestratorDispatch and CLI plan/run --serial', async () => {
    const baseItems: OrchestratorItemRecord[] = [
      makeItem({ id: 'i1', slug: 'task-a', stage: 'IMPL_QUEUED', scopeGlobs: ['src/a.ts'], priority: 2 }),
      makeItem({ id: 'i2', slug: 'task-b', stage: 'IMPL_QUEUED', scopeGlobs: ['src/b.ts'], priority: 1 }),
    ];

    // Default (omitted limits) allows unlimited non-conflicting concurrency while still deferring overlaps and keeping merge serial.
    const sixDisjoint: OrchestratorItemRecord[] = [
      ...Array.from({ length: 6 }, (_, i) =>
        makeItem({ id: `u${i}`, slug: `disjoint-${i}`, stage: 'IMPL_QUEUED', scopeGlobs: [`src/mod-${i}.ts`], priority: 2 }),
      ),
      makeItem({ id: 'u-conflict', slug: 'conflict-0', stage: 'IMPL_QUEUED', scopeGlobs: ['src/mod-0.ts'], priority: 1 }),
      makeItem({ id: 'u-merge-1', slug: 'merge-1', stage: 'MERGE_QUEUED' }),
      makeItem({ id: 'u-merge-2', slug: 'merge-2', stage: 'MERGE_QUEUED' }),
    ];
    const unlimitedPlan = planOrchestratorDispatch({ items: sixDisjoint, sessions: [] });
    expect(unlimitedPlan.launchable.filter((d) => d.lane === 'impl').map((d) => d.slug)).toEqual([
      'disjoint-0', 'disjoint-1', 'disjoint-2', 'disjoint-3', 'disjoint-4', 'disjoint-5',
    ]);
    expect(unlimitedPlan.launchable.filter((d) => d.lane === 'merge')).toHaveLength(1);
    expect(unlimitedPlan.deferred).toEqual(expect.arrayContaining([
      expect.objectContaining({ slug: 'conflict-0', reason: 'scope_conflict' }),
      expect.objectContaining({ slug: 'merge-2', reason: 'merge_lane_busy' }),
    ]));
    expect(unlimitedPlan.deferred.some((d) => d.reason === 'lane_capacity_reached')).toBe(false);

    // Explicit maxConcurrentImpl / serial caps still apply cleanly.
    expect(planOrchestratorDispatch({ items: baseItems, sessions: [], limits: { maxConcurrentImpl: 4 } }).launchable.map((d) => d.slug))
      .toEqual(['task-a', 'task-b']);
    expect(planOrchestratorDispatch({ items: baseItems, sessions: [], limits: { maxConcurrentImpl: 4, serial: false } }).launchable.map((d) => d.slug))
      .toEqual(['task-a', 'task-b']);

    const capped = planOrchestratorDispatch({ items: baseItems, sessions: [], limits: { maxConcurrentImpl: 4, serial: true } });
    expect(capped.launchable.map((d) => `${d.lane}:${d.slug}`)).toEqual(['impl:task-a']);
    expect(capped.deferred).toEqual([{ itemId: 'i2', slug: 'task-b', lane: 'impl', reason: 'lane_capacity_reached' }]);

    // Table-driven merge-pending deferral checks under serial: true
    const cases: Array<{
      name: string;
      items: OrchestratorItemRecord[];
      sessions: OrchestratorSessionRecord[];
      skipMerge?: boolean;
      expectedLaunch: string[];
      expectedDeferred: Array<{ slug: string; reason: string }>;
    }> = [
      {
        name: 'MERGE_QUEUED defers dependency-ready impl while preserving dep-unmet/blocked reasons',
        items: [
          makeItem({ id: 'm1', slug: 'merge-a', stage: 'MERGE_QUEUED' }),
          makeItem({ id: 'i2', slug: 'impl-ready', stage: 'IMPL_QUEUED', scopeGlobs: ['src/b.ts'] }),
          makeItem({ id: 'i3', slug: 'impl-unmet', stage: 'IMPL_QUEUED', scopeGlobs: ['src/c.ts'], dependsOn: ['merge-a'] }),
          makeItem({ id: 'd1', slug: 'dead-dep', stage: 'DISCARDED' }),
          makeItem({ id: 'i4', slug: 'impl-blocked', stage: 'IMPL_QUEUED', scopeGlobs: ['src/d.ts'], dependsOn: ['dead-dep'] }),
        ],
        sessions: [],
        expectedLaunch: ['merge:merge-a'],
        expectedDeferred: [
          { slug: 'impl-ready', reason: 'serial_merge_pending' },
          { slug: 'impl-unmet', reason: 'dependency_unmet' },
          { slug: 'impl-blocked', reason: 'dependency_blocked' },
        ],
      },
      {
        name: 'MERGING stage / active merge session defers impl',
        items: [
          makeItem({ id: 'm1', slug: 'merge-a', stage: 'MERGING' }),
          makeItem({ id: 'i2', slug: 'impl-ready', stage: 'IMPL_QUEUED', scopeGlobs: ['src/b.ts'] }),
        ],
        sessions: [makeSession({ id: 's-m', itemId: 'm1', slug: 'merge-a', lane: 'merge' })],
        expectedLaunch: [],
        expectedDeferred: [{ slug: 'impl-ready', reason: 'serial_merge_pending' }],
      },
      {
        name: 'skipMerge ignores MERGE_QUEUED for serial_merge_pending',
        items: [
          makeItem({ id: 'm1', slug: 'merge-a', stage: 'MERGE_QUEUED' }),
          makeItem({ id: 'i2', slug: 'impl-ready', stage: 'IMPL_QUEUED', scopeGlobs: ['src/b.ts'] }),
        ],
        sessions: [],
        skipMerge: true,
        expectedLaunch: ['impl:impl-ready'],
        expectedDeferred: [{ slug: 'merge-a', reason: 'merge_disabled' }],
      },
      {
        name: 'MERGED allows next IMPL_QUEUED item to launch',
        items: [
          makeItem({ id: 'm1', slug: 'merge-a', stage: 'MERGED' }),
          makeItem({ id: 'i2', slug: 'impl-ready', stage: 'IMPL_QUEUED', scopeGlobs: ['src/b.ts'] }),
        ],
        sessions: [],
        expectedLaunch: ['impl:impl-ready'],
        expectedDeferred: [],
      },
    ];

    for (const tc of cases) {
      const plan = planOrchestratorDispatch({
        items: tc.items,
        sessions: tc.sessions,
        limits: { maxConcurrentImpl: 4, serial: true },
        ...(tc.skipMerge ? { skipMerge: true } : {}),
      });
      expect(plan.launchable.map((d) => `${d.lane}:${d.slug}`), tc.name).toEqual(tc.expectedLaunch);
      expect(plan.deferred.map((d) => ({ slug: d.slug, reason: d.reason })), tc.name).toEqual(tc.expectedDeferred);
    }

    // CLI --help, status --serial, plan --serial, and run --process-queue --serial enforce strict impl->merge->impl->merge ordering
    let helpOut = '';
    expect(await runCli(['--help'], { writeOut: (t) => { helpOut += t; }, writeErr: () => {} })).toBe(0);
    expect(helpOut).toContain('queue status [--all] [--max-design N] [--max-impl N] [--serial]');
    expect(helpOut).toContain('queue status [--all] [--max-design N] [--max-impl N] [--serial]');
    expect(helpOut).not.toContain('queue plan');
    expect(helpOut).toContain('queue run [--once|--process-queue] [--max-design N] [--max-impl N] [--max-ticks N] [--no-merge] [--serial]');

    const repo = mkRepo();
    submitOrchestratorRequest(repo, {
      slug: 'ser-a', title: 'Serial A', skipDesign: true, specPath: 'specs/ser-a.md',
      scopeGlobs: ['src/a.ts'], gatePolicy: { designApproval: 'auto', mergeApproval: 'auto' }, priority: 2,
    });
    submitOrchestratorRequest(repo, {
      slug: 'ser-b', title: 'Serial B', skipDesign: true, specPath: 'specs/ser-b.md',
      scopeGlobs: ['src/b.ts'], gatePolicy: { designApproval: 'auto', mergeApproval: 'auto' }, priority: 1,
    });

    const runStatusJson = async (extraArgs: string[]) => {
      let out = '';
      expect(await runCli(['queue', 'status', ...extraArgs, '--json', '--repo', repo], {
        writeOut: (t) => { out += t; }, writeErr: () => {},
      })).toBe(0);
      return JSON.parse(out) as { plan: { launchable: Array<{ slug: string }>; deferred: Array<{ slug: string; reason: string }> } };
    };
    expect((await runStatusJson([])).plan.launchable.map((d) => d.slug)).toEqual(['ser-a', 'ser-b']);
    const serialStatus = await runStatusJson(['--max-impl', '4', '--serial']);
    expect(serialStatus.plan.launchable.map((d) => d.slug)).toEqual(['ser-a']);
    expect(serialStatus.plan.deferred).toEqual([expect.objectContaining({ slug: 'ser-b', reason: 'lane_capacity_reached' })]);
    await expect(runCli(['queue', 'plan', '--max-impl', '4', '--serial', '--json', '--repo', repo], {
      writeOut: () => {}, writeErr: () => {},
    })).rejects.toThrow(/Unknown queue subcommand "plan"/);

    const order: string[] = [];
    let runOut = '';
    const runCode = await runCli(['queue', 'run', '--process-queue', '--max-impl', '4', '--serial', '--json', '--repo', repo], {
      writeOut: (t) => { runOut += t; },
      writeErr: () => {},
      orchestratorAdapters: {
        runImpl: async (d) => { order.push(`impl:${d.item.slug}`); return { outcome: 'COMPLETED' }; },
        runMerge: async (d) => { order.push(`merge:${d.item.slug}`); return { outcome: 'COMPLETED' }; },
      },
    });
    expect(runCode).toBe(0);
    expect(order).toEqual(['impl:ser-a', 'merge:ser-a', 'impl:ser-b', 'merge:ser-b']);
    expect((JSON.parse(runOut) as { completed: unknown[] }).completed).toHaveLength(4);
  });
});

describe('merge failure classification, bounded auto-recovery, and smart retry', () => {
  it.each<Array<string | null | undefined | ReturnType<typeof classifyMergeFailure>>>([
    ['Worktree "foo" was rebased onto "main" (abc1234) and requires requalification of Layer-2 E2E verification before accept.', 'requalification'],
    ['Worktree "foo" was rebased onto "main" (abc1234) and requires requalification of Layer-2 E2E and Semantic contract verification before accept.', 'requalification'],
    ['Worktree "foo" requires Layer-2 E2E gate requalification (candidate unverified). Re-run \'crucible forge foo\' before accept.', 'requalification'],
    ['Worktree "foo" was rebased onto "main" (abc1234) and requires requalification of Layer-2 E2E verification and \'crucible blind foo\' before accept.', 'blind_required'],
    ['Base "main" advanced after blind trial for "foo". Worktree was rebased onto "main" (abc1234) and verified; re-run \'crucible blind foo\' before accept.', 'blind_required'],
    ['Trial "foo" is triage-only and cannot be accepted. Run full \'crucible blind foo\' before accept.', 'blind_required'],
    ['Worktree HEAD (abc1234) changed after last blind run (def5678). Re-run \'crucible blind foo\'.', 'blind_required'],
    ['Rebase conflict for "foo" onto "main": CONFLICT (content): Merge conflict in src/a.ts', 'rebase_conflict'],
    ['Verification failed for "foo" after rebasing onto "main" [test]: vitest exited 1', 'post_rebase_verify'],
    ['rebase conflict on main', 'fatal'],
    ['Permission denied', 'fatal'],
    ['', 'fatal'],
    [null, 'fatal'],
    [undefined, 'fatal'],
  ])('classifyMergeFailure(%j) -> %s', (reason, expected) => {
    expect(classifyMergeFailure(reason)).toBe(expected);
  });

  it('auto-recovers recoverable merge and impl failures within budget, halts non-recoverable/exhausted items, and resets budget on retry', () => {
    expect(DEFAULT_MAX_AUTO_RECOVERIES).toBe(2);
    const repo = mkRepo();

    // 1. Recoverable merge failures re-queue to IMPL_QUEUED up to maxAutoRecoveries, then halt in BLOCKED
    const mergeItem = submitOrchestratorRequest(repo, {
      slug: 'rec-merge',
      title: 'Recoverable Merge',
      skipDesign: true,
      specPath: 'specs/rec-merge.md',
      scopeGlobs: ['src/rec-merge.ts'],
      gatePolicy: { mergeApproval: 'auto' },
    });
    const mergeFailures = [
      'Worktree "rec-merge" was rebased onto "main" (abc1234) and requires requalification of Layer-2 E2E verification before accept.',
      'Rebase conflict for "rec-merge" onto "main": CONFLICT in src/rec-merge.ts',
      'Verification failed for "rec-merge" after rebasing onto "main" [test]: failed',
    ];
    for (let i = 0; i < 3; i += 1) {
      const implClaim = claimNextOrchestratorDispatches(repo);
      completeOrchestratorSession(repo, { sessionId: implClaim.claimed[0]!.session.id, outcome: 'COMPLETED' });
      const mergeClaim = claimNextOrchestratorDispatches(repo);
      const res = completeOrchestratorSession(repo, {
        sessionId: mergeClaim.claimed[0]!.session.id,
        outcome: 'FAILED',
        blockedReason: mergeFailures[i]!,
        autoRecover: true,
      });
      expect(res.session.status).toBe('FAILED');
      if (i < 2) {
        expect(res.recovered).toBe(true);
        expect(res.item.stage).toBe('IMPL_QUEUED');
        expect(res.item.blockedReason).toBeNull();
        expect(res.item.activeSessionId).toBeNull();
      } else {
        expect(res.recovered).toBeUndefined();
        expect(res.item.stage).toBe('BLOCKED');
        expect(res.item.blockedReason).toBe(mergeFailures[i]);
      }
    }
    const recoveryEvents = withStateDb(repo, (db) =>
      db.listTaskEvents({ slug: 'rec-merge', order: 'asc' }).filter((e) => e.eventType === 'orchestrator_auto_recover'),
    );
    expect(recoveryEvents).toHaveLength(2);
    expect(recoveryEvents[0]!.detail).toContain(`${mergeItem.id} lane=merge kind=requalification attempt=1/2`);
    expect(recoveryEvents[1]!.detail).toContain(`${mergeItem.id} lane=merge kind=rebase_conflict attempt=2/2`);

    // 2. Smart /queue retry routes merge-blocked post_rebase_verify to IMPL_QUEUED and resets recovery budget
    const retried = retryOrchestratorItem(repo, 'rec-merge');
    expect(retried.stage).toBe('IMPL_QUEUED');
    const postRetryImpl = claimNextOrchestratorDispatches(repo);
    completeOrchestratorSession(repo, { sessionId: postRetryImpl.claimed[0]!.session.id, outcome: 'COMPLETED' });
    const postRetryMerge = claimNextOrchestratorDispatches(repo);
    const resetRecovered = completeOrchestratorSession(repo, {
      sessionId: postRetryMerge.claimed[0]!.session.id,
      outcome: 'FAILED',
      blockedReason: mergeFailures[0]!,
      autoRecover: true,
    });
    expect(resetRecovered.recovered).toBe(true);
    expect(resetRecovered.item.stage).toBe('IMPL_QUEUED');

    // 3. Non-recoverable merge failures (blind_required, fatal) and design lane halt immediately
    cancelOrchestratorItem(repo, 'rec-merge', 'done');
    for (const [slug, reason] of [
      ['blk-blind', 'Base "main" advanced; re-run \'crucible blind blk-blind\' before accept.'],
      ['blk-fatal', 'unexpected git error'],
    ] as const) {
      submitOrchestratorRequest(repo, {
        slug, title: slug, skipDesign: true, specPath: `specs/${slug}.md`, scopeGlobs: [`src/${slug}.ts`], gatePolicy: { mergeApproval: 'auto' },
      });
      const ci = claimNextOrchestratorDispatches(repo);
      completeOrchestratorSession(repo, { sessionId: ci.claimed[0]!.session.id, outcome: 'COMPLETED' });
      const mClaim = claimNextOrchestratorDispatches(repo).claimed.find((c) => c.item.slug === slug)!;
      const mFail = completeOrchestratorSession(repo, {
        sessionId: mClaim.session.id, outcome: 'FAILED', blockedReason: reason, autoRecover: true,
      });
      expect(mFail.recovered).toBeUndefined();
      expect(mFail.item.stage).toBe('BLOCKED');
      expect(retryOrchestratorItem(repo, slug).stage).toBe('MERGE_QUEUED');
      cancelOrchestratorItem(repo, slug, 'cleanup');
    }

    // Explicit opts.stage override is respected on recoverable merge-blocked item
    submitOrchestratorRequest(repo, {
      slug: 'blk-override', title: 'Override', skipDesign: true, specPath: 'specs/blk-override.md',
      scopeGlobs: ['src/ovr.ts'], gatePolicy: { mergeApproval: 'auto' },
    });
    const ovImpl = claimNextOrchestratorDispatches(repo);
    completeOrchestratorSession(repo, { sessionId: ovImpl.claimed[0]!.session.id, outcome: 'COMPLETED' });
    const ovMerge = claimNextOrchestratorDispatches(repo);
    completeOrchestratorSession(repo, {
      sessionId: ovMerge.claimed[0]!.session.id, outcome: 'FAILED', blockedReason: mergeFailures[1]!, autoRecover: false,
    });
    expect(retryOrchestratorItem(repo, 'blk-override', { stage: 'merge' }).stage).toBe('MERGE_QUEUED');
    cancelOrchestratorItem(repo, 'blk-override', 'cleanup');

    // Design lane never auto-recovers
    submitOrchestratorRequest(repo, { slug: 'design-fail', title: 'Design Fail' });
    const cd = claimNextOrchestratorDispatches(repo);
    const dFail = completeOrchestratorSession(repo, {
      sessionId: cd.claimed[0]!.session.id, outcome: 'FAILED', blockedReason: 'spec error', autoRecover: true,
    });
    expect(dFail.recovered).toBeUndefined();
    expect(dFail.item.stage).toBe('BLOCKED');
    cancelOrchestratorItem(repo, 'design-fail', 'cleanup');

    // 4. Impl lane auto-recovers within maxAutoRecoveries, then halts in VERIFY_FAILED
    submitOrchestratorRequest(repo, {
      slug: 'rec-impl', title: 'Rec Impl', skipDesign: true, specPath: 'specs/rec-impl.md', scopeGlobs: ['src/ri.ts'],
    });
    const i1 = claimNextOrchestratorDispatches(repo);
    const r1 = completeOrchestratorSession(repo, {
      sessionId: i1.claimed[0]!.session.id, outcome: 'FAILED', blockedReason: 'test fail 1', autoRecover: true, maxAutoRecoveries: 1,
    });
    expect(r1.recovered).toBe(true);
    expect(r1.item.stage).toBe('IMPL_QUEUED');

    const i2 = claimNextOrchestratorDispatches(repo);
    const r2 = completeOrchestratorSession(repo, {
      sessionId: i2.claimed[0]!.session.id, outcome: 'FAILED', blockedReason: 'test fail 2', autoRecover: true, maxAutoRecoveries: 1,
    });
    expect(r2.recovered).toBeUndefined();
    expect(r2.item.stage).toBe('VERIFY_FAILED');
    expect(r2.item.blockedReason).toBe('test fail 2');
  });

  it('enforces maxAutoRecoveries using durable lifecycle_action_claims even after task_events pruning and falls back to legacy task_events when absent', () => {
    const repo = mkRepo();
    const item = submitOrchestratorRequest(repo, {
      slug: 'prune-proof',
      title: 'Prune Proof',
      skipDesign: true,
      specPath: 'specs/prune-proof.md',
      scopeGlobs: ['src/pp.ts'],
    });

    // Consume the full default budget (2 auto-recoveries).
    for (let i = 0; i < 2; i += 1) {
      const claim = claimNextOrchestratorDispatches(repo);
      const res = completeOrchestratorSession(repo, {
        sessionId: claim.claimed[0]!.session.id,
        outcome: 'FAILED',
        blockedReason: `transient-${i + 1}`,
        autoRecover: true,
        maxAutoRecoveries: 2,
      });
      expect(res.recovered).toBe(true);
      expect(res.item.stage).toBe('IMPL_QUEUED');
    }

    // Overflow task_events past MAX_TASK_EVENTS * 2 so the old orchestrator_auto_recover task_events are pruned.
    const raw = new DatabaseSync(getStateDbPath(repo));
    try {
      raw.exec('BEGIN IMMEDIATE;');
      const stmt = raw.prepare('INSERT INTO task_events (timestamp, slug, event_type, phase, detail) VALUES (?, ?, ?, ?, ?)');
      for (let i = 1; i <= MAX_TASK_EVENTS * 2 + 10; i += 1) {
        stmt.run('2026-12-20T00:00:00.000Z', 'other-slug', 'noise', null, `row-${i}`);
      }
      raw.exec('COMMIT');
    } finally {
      raw.close();
    }
    withStateDb(repo, (db) => {
      db.appendTaskEvent({ slug: 'other-slug', eventType: 'trigger-prune' });
      expect(db.listTaskEvents({ slug: 'prune-proof' })).toEqual([]);
      expect(countAutoRecoveriesSinceLastRetry(db, item)).toBe(2);
    });

    // Next failure MUST halt in VERIFY_FAILED despite zero remaining task_events for prune-proof.
    const thirdClaim = claimNextOrchestratorDispatches(repo);
    const halted = completeOrchestratorSession(repo, {
      sessionId: thirdClaim.claimed[0]!.session.id,
      outcome: 'FAILED',
      blockedReason: 'third-failure',
      autoRecover: true,
      maxAutoRecoveries: 2,
    });
    expect(halted.recovered).toBeUndefined();
    expect(halted.item.stage).toBe('VERIFY_FAILED');

    // retryOrchestratorItem records a durable reset boundary.
    retryOrchestratorItem(repo, 'prune-proof');
    withStateDb(repo, (db) => {
      expect(countAutoRecoveriesSinceLastRetry(db, item)).toBe(0);
      const kinds = db.listLifecycleActionClaims({ targetRef: item.id }).map((c) => c.actionKind);
      expect(kinds).toEqual(['orchestrator-auto-recover', 'orchestrator-auto-recover', 'orchestrator-retry-reset']);
    });

    // Legacy fallback: item with zero durable claims reads task_events directly.
    const legacyRepo = mkRepo();
    const legacyItem = submitOrchestratorRequest(legacyRepo, {
      slug: 'legacy-fallback',
      title: 'Legacy Fallback',
      skipDesign: true,
      specPath: 'specs/legacy-fallback.md',
      scopeGlobs: ['src/lf.ts'],
    });
    withStateDb(legacyRepo, (db) => {
      db.appendTaskEvent({ slug: 'legacy-fallback', eventType: 'orchestrator_auto_recover', detail: `${legacyItem.id} lane=impl` });
      db.appendTaskEvent({ slug: 'legacy-fallback', eventType: 'orchestrator_retry', detail: `${legacyItem.id} reset` });
      db.appendTaskEvent({ slug: 'legacy-fallback', eventType: 'orchestrator_auto_recover', detail: `${legacyItem.id} lane=impl` });
      expect(db.listLifecycleActionClaims({ targetRef: legacyItem.id })).toEqual([]);
      expect(countAutoRecoveriesSinceLastRetry(db, legacyItem)).toBe(1);
    });
  });

  it.each<Array<string | null | undefined | ReturnType<typeof classifyImplFailure>>>([
    ['forge-resume circuit breaker tripped for "foo": resumeCount=2 >= maxResumes=2.', 'circuit_breaker'],
    ['Spec lint failed for "foo" (2 error(s)): missing_scope: missing target scope', 'spec_lint'],
    ['Protected paths only (docs/rubrics/review.md) were edited and reverted for "foo". Edit protected governance/expectation paths outside forge.', 'protected_paths_only'],
    ['Protected Target Scope path(s) (docs/ontology/core.md) were edited and reverted for "foo". Edit protected governance/expectation paths outside forge.', 'protected_target_scope'],
    ['AUDIT_PAYLOAD_TOO_LARGE: agy prompt (220000 bytes) exceeds transport ceiling (180000 bytes).', 'harness_payload_truncation'],
    ['Domain worker: no suitable files selected. Check the scope.', 'protected_target_scope'],
    ['Error: turn/start failed: Input exceeds the maximum length of 1048576 characters.', 'harness_payload_truncation'],
    ['Harness payload/truncation (REQUIRED_DIFF_TRUNCATED): Required changed-file diff was truncated.', 'harness_payload_truncation'],
    ['Domain worker: packet too large', 'harness_payload_truncation'],
    ['Error: Domain worker: packet too large (limit 1048576 bytes)', 'harness_payload_truncation'],
    ['Domain worker: stale inputs', 'recoverable'],
    ['Network error: packet too large', 'recoverable'],
    ['unit tests failed: 1 failing', 'recoverable'],
    ['Spec lint warning for "foo"', 'recoverable'],
    ['Protected paths note for "foo"', 'recoverable'],
    ['', 'recoverable'],
    [null, 'recoverable'],
    [undefined, 'recoverable'],
  ])('classifyImplFailure(%j) -> %s', (reason, expected) => {
    expect(classifyImplFailure(reason)).toBe(expected);
  });

  it('suppresses autoRecover on explicit recoverable: false and deterministic non-recoverable impl failure messages', () => {
    const repo = mkRepo();
    const nonRecoverableMessages = [
      ['nr-breaker', 'forge-resume circuit breaker tripped for "nr-breaker": resumeCount=2 >= maxResumes=2.'],
      ['nr-lint', 'Spec lint failed for "nr-lint" (1 error(s)): bad_spec: missing section'],
      ['nr-domain-packet', 'Domain worker: packet too large (limit 1048576 bytes)'],
      ['nr-protected-only', 'Protected paths only (docs/rubrics/review.md) were edited and reverted for "nr-protected-only". Edit protected governance/expectation paths outside forge.'],
      ['nr-protected-scope', 'Protected Target Scope path(s) (docs/ontology/core.md) were edited and reverted for "nr-protected-scope". Edit protected governance/expectation paths outside forge.'],
    ] as const;

    for (const [slug, reason] of nonRecoverableMessages) {
      const item = submitOrchestratorRequest(repo, {
        slug, title: slug, skipDesign: true, specPath: `specs/${slug}.md`, scopeGlobs: [`src/${slug}.ts`],
      });
      const claim = claimNextOrchestratorDispatches(repo).claimed.find((c) => c.item.slug === slug)!;
      const res = completeOrchestratorSession(repo, {
        sessionId: claim.session.id,
        outcome: 'FAILED',
        blockedReason: reason,
        autoRecover: true,
        maxAutoRecoveries: 2,
      });
      expect(res.recovered).toBeUndefined();
      expect(res.item.stage).toBe('VERIFY_FAILED');
      expect(res.item.blockedReason).toBe(reason);
      withStateDb(repo, (db) => {
        expect(db.listTaskEvents({ slug }).filter((e) => e.eventType === 'orchestrator_auto_recover')).toEqual([]);
        expect(db.listLifecycleActionClaims({ targetRef: item.id, actionKind: 'orchestrator-auto-recover' })).toEqual([]);
      });
      cancelOrchestratorItem(repo, slug, 'cleanup');
    }

    // Explicit recoverable: false suppresses both impl and recoverable merge autoRecover.
    const impItem = submitOrchestratorRequest(repo, {
      slug: 'exp-impl', title: 'Explicit Impl', skipDesign: true, specPath: 'specs/exp-impl.md', scopeGlobs: ['src/exp-impl.ts'],
    });
    const impClaim = claimNextOrchestratorDispatches(repo).claimed.find((c) => c.item.slug === 'exp-impl')!;
    const impRes = completeOrchestratorSession(repo, {
      sessionId: impClaim.session.id, outcome: 'FAILED', blockedReason: 'transient error', autoRecover: true, recoverable: false,
    });
    expect(impRes.recovered).toBeUndefined();
    expect(impRes.item.stage).toBe('VERIFY_FAILED');
    withStateDb(repo, (db) => {
      expect(db.listLifecycleActionClaims({ targetRef: impItem.id, actionKind: 'orchestrator-auto-recover' })).toEqual([]);
    });
    cancelOrchestratorItem(repo, 'exp-impl', 'cleanup');

    const mItem = submitOrchestratorRequest(repo, {
      slug: 'exp-merge', title: 'Explicit Merge', skipDesign: true, specPath: 'specs/exp-merge.md',
      scopeGlobs: ['src/exp-merge.ts'], gatePolicy: { mergeApproval: 'auto' },
    });
    const mImplClaim = claimNextOrchestratorDispatches(repo).claimed.find((c) => c.item.slug === 'exp-merge')!;
    completeOrchestratorSession(repo, { sessionId: mImplClaim.session.id, outcome: 'COMPLETED' });
    const mClaim = claimNextOrchestratorDispatches(repo).claimed.find((c) => c.item.slug === 'exp-merge')!;
    const mRes = completeOrchestratorSession(repo, {
      sessionId: mClaim.session.id,
      outcome: 'FAILED',
      blockedReason: 'Rebase conflict for "exp-merge" onto "main": CONFLICT',
      autoRecover: true,
      recoverable: false,
    });
    expect(mRes.recovered).toBeUndefined();
    expect(mRes.item.stage).toBe('BLOCKED');
    withStateDb(repo, (db) => {
      expect(db.listLifecycleActionClaims({ targetRef: mItem.id, actionKind: 'orchestrator-auto-recover' })).toEqual([]);
    });
    cancelOrchestratorItem(repo, 'exp-merge', 'cleanup');

    // Normal impl failure still auto-recovers.
    submitOrchestratorRequest(repo, {
      slug: 'ok-recover', title: 'OK Recover', skipDesign: true, specPath: 'specs/ok-recover.md', scopeGlobs: ['src/ok-recover.ts'],
    });
    const okClaim = claimNextOrchestratorDispatches(repo).claimed.find((c) => c.item.slug === 'ok-recover')!;
    const okRes = completeOrchestratorSession(repo, {
      sessionId: okClaim.session.id, outcome: 'FAILED', blockedReason: 'vitest failed: 1 test', autoRecover: true,
    });
    expect(okRes.recovered).toBe(true);
    expect(okRes.item.stage).toBe('IMPL_QUEUED');
  });

  it('resets resumeCount and breaker exit reason on IMPL_QUEUED retry, syncs mirror when present, and skips MERGE_QUEUED/DESIGN_QUEUED retries', () => {
    const repo = mkRepo();
    const mirrorPath = (slug: string): string => path.join(repo, '.crucible-runtime', 'status', `${slug}.json`);
    const makeStatus = (slug: string, overrides?: Partial<ActiveTaskStatus>): ActiveTaskStatus => ({
      slug,
      phase: 'VERIFY_FAILED',
      headSha: 'abc1234',
      verifiedSha: null,
      verifyPassed: false,
      verifyAttempts: 2,
      resumeCount: 2,
      lastExitReason: 'breaker',
      note: 'Breaker tripped',
      updatedAt: '2026-12-20T00:00:00.000Z',
      ...overrides,
    });

    // Helper checks: missing mirror returns false without creating a file.
    expect(hasTaskStatusMirror(repo, 'missing-mirror')).toBe(false);
    expect(syncTaskStatusMirrorIfPresent(repo, makeStatus('missing-mirror'))).toBe(false);
    expect(fs.existsSync(mirrorPath('missing-mirror'))).toBe(false);

    // 1. IMPL_QUEUED retry resets resumeCount + lastExitReason:'breaker', preserves verifyAttempts & historical events, syncs mirror JSON.
    submitOrchestratorRequest(repo, {
      slug: 'breaker-reset', title: 'Breaker Reset', skipDesign: true, specPath: 'specs/breaker-reset.md', scopeGlobs: ['src/br.ts'],
    });
    writeTaskStatus(repo, makeStatus('breaker-reset'), { eventType: 'forge_breaker', phase: 'VERIFY_FAILED', detail: 'tripped' });
    withStateDb(repo, (db) => {
      db.appendTaskEvent({ slug: 'breaker-reset', eventType: 'verify_failed', phase: 'VERIFY_FAILED', detail: 'old failure' });
    });
    expect(hasTaskStatusMirror(repo, 'breaker-reset')).toBe(true);
    const brClaim = claimNextOrchestratorDispatches(repo).claimed.find((c) => c.item.slug === 'breaker-reset')!;
    completeOrchestratorSession(repo, { sessionId: brClaim.session.id, outcome: 'FAILED', blockedReason: 'breaker', autoRecover: false });

    const retryTime = '2026-12-20T01:00:00.000Z';
    expect(retryOrchestratorItem(repo, 'breaker-reset', { now: retryTime }).stage).toBe('IMPL_QUEUED');

    const roStatus = readTaskStatus(repo, 'breaker-reset', true);
    const rwStatus = readTaskStatus(repo, 'breaker-reset', false);
    for (const st of [roStatus, rwStatus]) {
      expect(st?.resumeCount).toBeUndefined();
      expect(st?.lastExitReason).toBeUndefined();
      expect(st?.verifyAttempts).toBe(2);
      expect(st?.headSha).toBe('abc1234');
      expect(st?.updatedAt).toBe(retryTime);
    }
    const rawMirror = JSON.parse(fs.readFileSync(mirrorPath('breaker-reset'), 'utf8')) as Record<string, unknown>;
    expect(rawMirror['resumeCount']).toBeUndefined();
    expect(rawMirror['lastExitReason']).toBeUndefined();
    expect(rawMirror['verifyAttempts']).toBe(2);
    expect(rawMirror['updatedAt']).toBe(retryTime);

    withStateDb(repo, (db) => {
      const eventTypes = db.listTaskEvents({ slug: 'breaker-reset', order: 'asc' }).map((e) => e.eventType);
      expect(eventTypes).toContain('forge_breaker');
      expect(eventTypes).toContain('verify_failed');
      expect(eventTypes).not.toContain('status_update');
    });
    cancelOrchestratorItem(repo, 'breaker-reset', 'cleanup');

    // 2. Preserves non-breaker lastExitReason while resetting resumeCount, and seeds newer mirror JSON before reset.
    submitOrchestratorRequest(repo, {
      slug: 'keep-reason', title: 'Keep Reason', skipDesign: true, specPath: 'specs/keep-reason.md', scopeGlobs: ['src/kr.ts'],
    });
    withStateDb(repo, (db) => {
      db.upsertTaskStatus(makeStatus('keep-reason', { resumeCount: 1, lastExitReason: 'timeout', updatedAt: '2026-12-20T00:00:00.000Z' }), false);
    });
    fs.mkdirSync(path.dirname(mirrorPath('keep-reason')), { recursive: true });
    fs.writeFileSync(
      mirrorPath('keep-reason'),
      `${JSON.stringify(makeStatus('keep-reason', { resumeCount: 3, lastExitReason: 'verify_failed', verifyAttempts: 4, updatedAt: '2026-12-20T00:30:00.000Z' }), null, 2)}\n`,
      'utf8',
    );
    const krClaim = claimNextOrchestratorDispatches(repo).claimed.find((c) => c.item.slug === 'keep-reason')!;
    completeOrchestratorSession(repo, { sessionId: krClaim.session.id, outcome: 'FAILED', blockedReason: 'fail', autoRecover: false });
    retryOrchestratorItem(repo, 'keep-reason', { now: '2026-12-20T02:00:00.000Z' });
    const krStatus = readTaskStatus(repo, 'keep-reason', true);
    expect(krStatus?.resumeCount).toBeUndefined();
    expect(krStatus?.lastExitReason).toBe('verify_failed');
    expect(krStatus?.verifyAttempts).toBe(4);
    cancelOrchestratorItem(repo, 'keep-reason', 'cleanup');

    // 3. Absent mirror file: resets SQLite without creating .crucible-runtime/status/<slug>.json.
    submitOrchestratorRequest(repo, {
      slug: 'no-mirror', title: 'No Mirror', skipDesign: true, specPath: 'specs/no-mirror.md', scopeGlobs: ['src/nm.ts'],
    });
    withStateDb(repo, (db) => {
      db.upsertTaskStatus(makeStatus('no-mirror'), false);
    });
    expect(hasTaskStatusMirror(repo, 'no-mirror')).toBe(false);
    const nmClaim = claimNextOrchestratorDispatches(repo).claimed.find((c) => c.item.slug === 'no-mirror')!;
    completeOrchestratorSession(repo, { sessionId: nmClaim.session.id, outcome: 'FAILED', blockedReason: 'fail', autoRecover: false });
    retryOrchestratorItem(repo, 'no-mirror', { now: '2026-12-20T03:00:00.000Z' });
    expect(readTaskStatus(repo, 'no-mirror', true)?.resumeCount).toBeUndefined();
    expect(readTaskStatus(repo, 'no-mirror', true)?.lastExitReason).toBeUndefined();
    expect(hasTaskStatusMirror(repo, 'no-mirror')).toBe(false);
    cancelOrchestratorItem(repo, 'no-mirror', 'cleanup');

    // 4. MERGE_QUEUED and DESIGN_QUEUED retries leave task_status and mirror untouched.
    for (const [slug, stage] of [['merge-untouched', 'merge'], ['design-untouched', 'design']] as const) {
      submitOrchestratorRequest(repo, {
        slug, title: slug, skipDesign: true, specPath: `specs/${slug}.md`, scopeGlobs: [`src/${slug}.ts`],
      });
      const initial = makeStatus(slug, { updatedAt: '2026-12-20T00:05:00.000Z' });
      writeTaskStatus(repo, initial, false);
      const claim = claimNextOrchestratorDispatches(repo).claimed.find((c) => c.item.slug === slug)!;
      completeOrchestratorSession(repo, { sessionId: claim.session.id, outcome: 'FAILED', blockedReason: 'fail', autoRecover: false });
      const retried = retryOrchestratorItem(repo, slug, { stage, now: '2026-12-20T04:00:00.000Z' });
      expect(retried.stage).toBe(stage === 'merge' ? 'MERGE_QUEUED' : 'DESIGN_QUEUED');
      const st = readTaskStatus(repo, slug, true);
      expect(st?.resumeCount).toBe(2);
      expect(st?.lastExitReason).toBe('breaker');
      expect(st?.updatedAt).toBe('2026-12-20T00:05:00.000Z');
      const raw = JSON.parse(fs.readFileSync(mirrorPath(slug), 'utf8')) as Record<string, unknown>;
      expect(raw['resumeCount']).toBe(2);
      expect(raw['lastExitReason']).toBe('breaker');
      cancelOrchestratorItem(repo, slug, 'cleanup');
    }
  });

  it('cancelOrchestratorItemWithTermination and CLI orchestrate cancel terminate deduplicated live workers and report outcomes', async () => {
    const repo = mkRepo();
    submitOrchestratorRequest(repo, {
      slug: 'term-item',
      title: 'Terminate Item',
      skipDesign: true,
      specPath: 'specs/term-item.md',
      scopeGlobs: ['src/term.ts'],
    });
    const claim = claimNextOrchestratorDispatches(repo, { workerRef: 'pid:71001' });
    withStateDb(repo, (db) => {
      db.setCache(`${TASK_WORKER_CACHE_PREFIX}term-item`, 'pid:71002');
      db.upsertOrchestratorSession({
        id: 'osess_dup',
        itemId: claim.claimed[0]!.item.id,
        slug: 'term-item',
        lane: 'design',
        status: 'RUNNING',
        claimedScopes: [],
        workerRef: 'pid:71001',
        startedAt: '2026-12-21T00:00:00.000Z',
        endedAt: null,
        note: null,
      });
    });

    const seen: Array<string | null> = [];
    const res = await cancelOrchestratorItemWithTermination(repo, 'term-item', 'halt', {
      terminateWorker: async (ref) => {
        seen.push(ref);
        return {
          workerRef: ref,
          pid: ref ? Number(ref.slice(4)) : null,
          outcome: ref === 'pid:71001' ? 'terminated' : 'failed',
          ...(ref === 'pid:71002' ? { detail: 'mock failure' } : {}),
        };
      },
    });
    expect(seen).toEqual(['pid:71001', 'pid:71002']);
    expect(res.item.stage).toBe('DISCARDED');
    expect(res.cancelledSessions).toHaveLength(2);
    expect(res.terminations.map((t) => `${t.workerRef}:${t.outcome}`)).toEqual(['pid:71001:terminated', 'pid:71002:failed']);
    expect(withStateDb(repo, (db) => db.getCache(`${TASK_WORKER_CACHE_PREFIX}term-item`))).toBeNull();

    // CLI orchestrate cancel reports terminations in --json and text output
    submitOrchestratorRequest(repo, {
      slug: 'cli-term',
      title: 'CLI Term',
      skipDesign: true,
      specPath: 'specs/cli-term.md',
      scopeGlobs: ['src/cli-term.ts'],
    });
    claimNextOrchestratorDispatches(repo, { workerRef: 'pid:72001' });
    let jsonOut = '';
    expect(await runCli(['queue', 'cancel', 'cli-term', '--reason', 'stop', '--json', '--repo', repo], {
      terminateWorker: async (ref): Promise<TerminateWorkerResult> => ({ workerRef: ref, pid: 72001, outcome: 'already_dead' }),
      writeOut: (t) => { jsonOut += t; },
      writeErr: () => {},
    })).toBe(0);
    const parsed = JSON.parse(jsonOut) as { item: OrchestratorItemRecord; terminations: TerminateWorkerResult[] };
    expect(parsed.item.stage).toBe('DISCARDED');
    expect(parsed.terminations).toEqual([expect.objectContaining({ workerRef: 'pid:72001', outcome: 'already_dead' })]);

    submitOrchestratorRequest(repo, {
      slug: 'cli-term-txt',
      title: 'CLI Term Text',
      skipDesign: true,
      specPath: 'specs/cli-term-txt.md',
      scopeGlobs: ['src/cli-term-txt.ts'],
    });
    claimNextOrchestratorDispatches(repo, { workerRef: 'pid:72002' });
    let txtOut = '';
    expect(await runCli(['queue', 'cancel', 'cli-term-txt', '--repo', repo], {
      terminateWorker: async (ref): Promise<TerminateWorkerResult> => ({ workerRef: ref, pid: 72002, outcome: 'terminated' }),
      writeOut: (t) => { txtOut += t; },
      writeErr: () => {},
    })).toBe(0);
    expect(txtOut).toContain('terminations=[pid:72002:terminated]');
  });

  it('ignores RUNNING sessions for DISCARDED items in planOrchestratorDispatch and cleans spans/task_status/work_orders on cancelOrchestratorItem', () => {
    const repo = mkRepo();
    const oldItem = submitOrchestratorRequest(repo, {
      slug: 'old-engine',
      title: 'Old Engine Task',
      skipDesign: true,
      specPath: 'specs/old-engine.md',
      scopeGlobs: ['engine/**'],
    });
    const newItem = submitOrchestratorRequest(repo, {
      slug: 'new-engine',
      title: 'New Engine Task',
      skipDesign: true,
      specPath: 'specs/new-engine.md',
      scopeGlobs: ['engine/**'],
    });
    claimNextOrchestratorDispatches(repo, { workerRef: 'pid:73001' });

    // Even if an old orphaned RUNNING session remains on a DISCARDED item, planner must NOT emit scope_conflict.
    const orphanPlan = planOrchestratorDispatch({
      items: [
        { ...oldItem, stage: 'DISCARDED', activeSessionId: null },
        newItem,
      ],
      sessions: [{
        id: 'osess_orphan', itemId: oldItem.id, slug: oldItem.slug, lane: 'impl',
        status: 'RUNNING', claimedScopes: ['engine/**'], workerRef: 'pid:73001',
        startedAt: '2026-12-24T00:00:00.000Z', endedAt: null, note: null,
      }],
    });
    expect(orphanPlan.launchable.map((d) => d.slug)).toEqual(['new-engine']);
    expect(orphanPlan.deferred).toEqual([]);

    // cancelOrchestratorItem closes RUNNING spans, clears task_status, and cancels active work_order.
    withStateDb(repo, (db) => {
      db.upsertTaskStatus({
        slug: 'old-engine', phase: 'WORKER_RUNNING', headSha: null, verifiedSha: null,
        verifyPassed: null, verifyAttempts: 0, note: 'running', updatedAt: '2026-12-24T00:00:00.000Z',
      }, false);
      db.insertExecutionSpan({
        spanId: 'sp_cancel_orch', chatSessionId: null, workOrderId: 'old-engine', revision: 1,
        parentSpanId: null, actor: 'A', stage: 'run', status: 'RUNNING',
        startedAt: '2026-12-24T00:00:00.000Z', endedAt: null, durationMs: null,
        inputTokens: 0, cachedTokens: 0, outputTokens: 0, costJpy: 0, attemptNo: 1, model: null, detailSummary: 'run',
      });
      db.setCache('span_pid:sp_cancel_orch', 'pid:73001', '2026-12-24T00:00:00.000Z');
      db.upsertWorkOrder({
        id: 'old-engine', revision: 1, title: 'Old Engine', purpose: 'p', acceptanceCriteria: ['ok'],
        domainIds: ['engine'], publicContracts: [], dependsOn: [], nonGoals: [], status: 'ACTIVE',
        rulingRef: null, baselineHash: 'hash', physicalScopeGlobs: ['engine/**'], complexity: 'simple',
        attachmentIds: [], sessionId: null, createdAt: '2026-12-24T00:00:00.000Z', updatedAt: '2026-12-24T00:00:00.000Z',
      });
    });

    cancelOrchestratorItem(repo, 'old-engine', 'superseded');
    withStateDb(repo, (db) => {
      expect(db.listExecutionSpans({ workOrderId: 'old-engine', status: 'RUNNING' })).toEqual([]);
      expect(db.listExecutionSpans({ workOrderId: 'old-engine' })[0]?.status).toBe('HALTED');
      expect(db.getCache('span_pid:sp_cancel_orch')).toBeNull();
      expect(db.getTaskStatus('old-engine')).toBeNull();
      expect(db.getWorkOrder('old-engine')?.status).toBe('CANCELLED');
    });
  });
});
