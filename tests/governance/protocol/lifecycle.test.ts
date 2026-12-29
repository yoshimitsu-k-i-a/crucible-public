import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { runBlindTrial } from '../../../src/verification/blind/blind-engine.js';
import { runCli } from '../../../src/cli.js';
import { DEFAULT_CONFIG } from '../../../src/config.js';
import { EVAL_CACHE_KEY_PREFIX, EVAL_CACHE_SCHEMA_VERSION } from '../../../src/verification/review/eval-cache.js';
import { runForgeTask } from '../../../src/execution/forge/forge.js';
import {
  abortTaskExecution,
  clearTaskWorkerPid,
  decideLifecycleMaintenance,
  LIFECYCLE_ALERTS_CACHE_KEY,
  probeLifecycleObservation,
  readTaskWorkerPid,
  registerTaskWorkerPid,
  runLifecycleMaintenanceHook,
  TASK_WORKER_CACHE_PREFIX,
  terminateWorkerProcessTree,
  type EvidenceState,
  type LifecycleAlertsSummary,
  type LifecycleObservation,
  type TerminateWorkerResult,
} from '../../../src/governance/protocol/lifecycle.js';
import { checkPidWorkerAlive, claimNextOrchestratorDispatches, submitOrchestratorRequest } from '../../../src/orchestration/queue/orchestrator.js';
import { runOrchestratorTick } from '../../../src/orchestration/dispatch/orchestrator-runner.js';
import { withStateDb } from '../../../src/infrastructure/database/state-db.js';
import { CHAT_SESSION_ENV_VAR, acceptWorktree, discardWorktree, removeWorktreeSafely, runGit, startWorktree, verifyWorktreeTask, withRepoLock } from '../../../src/execution/worktree/worktree.js';
import { DEFAULT_TEST_HYGIENE_CONFIG } from '../../../src/verification/evidence/test-hygiene.js';
import type { CrucibleConfig } from '../../../src/types.js';
import { cleanupTempDirs, createCachedGitRepoFactory } from '../../helpers/git-repo-fixture.js';

const tempDirs: string[] = [];

const repoFactory = createCachedGitRepoFactory({
  prefix: 'crucible-lifecycle-',
  userName: 'Crucible Lifecycle Test',
  userEmail: 'lifecycle@crucible.local',
  populate: (repo) => {
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.verifyCommands = [{ name: 'test', command: 'node -e "process.exit(0)"' }];
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(cfg, null, 2));
    fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n.crucible-runtime/\n');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'seed.ts'), 'export const SEED = 1;\n');
  },
});

async function mkRepo(): Promise<{ repo: string; config: CrucibleConfig }> {
  const repo = await repoFactory.cloneRepo({ linkNodeModules: false });
  tempDirs.push(repo);
  const config = structuredClone(DEFAULT_CONFIG);
  config.verifyCommands = [{ name: 'test', command: 'node -e "process.exit(0)"' }];
  return { repo, config };
}

function findDeadPid(): number {
  for (const pid of [2_147_483_640, 2_147_483_600, 999_999, 888_888, 777_777]) {
    if (checkPidWorkerAlive(`pid:${pid}`) === false) return pid;
  }
  throw new Error('Could not find dead PID.');
}

function makeBaseObs(overrides: Partial<LifecycleObservation> = {}): LifecycleObservation {
  return {
    repoRoot: '/repo',
    trigger: 'orchestrate',
    now: '2026-12-20T12:00:00.000Z',
    gitWorktreesState: 'confirmed',
    gitBranchesState: 'confirmed',
    worktreesDirState: 'confirmed',
    reverifyDirState: 'confirmed',
    stateDbState: 'confirmed',
    evalCacheState: 'confirmed',
    deadSessionCandidates: [],
    orphanWorktreeCandidates: [],
    expiredEvalCacheKeys: [],
    existingClaims: [],
    ...overrides,
  };
}

function makeEvalCacheValue(createdAt: string, payload: Record<string, unknown> = { passed: true }): string {
  return JSON.stringify({ schemaVersion: EVAL_CACHE_SCHEMA_VERSION, kind: 'e2e', cacheKey: 'k1', createdAt, hitCount: 0, payload });
}

afterEach(() => cleanupTempDirs(tempDirs));
afterAll(() => repoFactory.dispose());

describe('decideLifecycleMaintenance fail-closed tri-state matrix', () => {
  it.each<Array<string | Record<string, EvidenceState | string | undefined>>>([
    ['all clear selects orphan cleanup', { realpathContained: 'confirmed', dotGitPresent: 'absent', gitRegistered: 'absent', branchExists: 'absent', hasLiveSession: 'absent', hasTaskStatus: 'absent' }],
    ['unknown dotGit fails closed', { dotGitPresent: 'unknown', expectedReason: 'unknown_evidence_fail_closed' }],
    ['unknown gitRegistered fails closed', { gitRegistered: 'unknown', expectedReason: 'unknown_evidence_fail_closed' }],
    ['unknown branchExists fails closed', { branchExists: 'unknown', expectedReason: 'unknown_evidence_fail_closed' }],
    ['unknown realpathContained fails closed', { realpathContained: 'unknown', expectedReason: 'unknown_evidence_fail_closed' }],
    ['unknown hasLiveSession fails closed', { hasLiveSession: 'unknown', expectedReason: 'unknown_evidence_fail_closed' }],
    ['unknown hasTaskStatus fails closed', { hasTaskStatus: 'unknown', expectedReason: 'unknown_evidence_fail_closed' }],
    ['dotGit confirmed skips', { dotGitPresent: 'confirmed', expectedReason: 'dot_git_present' }],
    ['gitRegistered confirmed skips', { gitRegistered: 'confirmed', expectedReason: 'git_registered' }],
    ['branchExists confirmed skips', { branchExists: 'confirmed', expectedReason: 'branch_exists' }],
    ['symlink/escape not contained skips', { realpathContained: 'absent', expectedReason: 'not_contained' }],
    ['live session skips', { hasLiveSession: 'confirmed', expectedReason: 'live_session_present' }],
    ['task status skips', { hasTaskStatus: 'confirmed', expectedReason: 'task_status_present' }],
    ['originSlug protected', { originSlug: 'orphan-a', expectedReason: 'origin_slug_protected' }],
  ])('%s', (_name, patchObj) => {
    const patch = patchObj as Record<string, EvidenceState | string | undefined>;
    const expectedReason = patch['expectedReason'];
    const originSlug = patch['originSlug'];
    const obs = makeBaseObs({
      ...(originSlug ? { originSlug } : {}),
      orphanWorktreeCandidates: [{
        dirKind: 'worktrees',
        actionKey: 'cleanup-orphan-worktree:worktrees:orphan-a',
        targetRef: 'orphan-a',
        worktreePath: '/repo/.crucible-runtime/worktrees/orphan-a',
        realpathContained: (patch['realpathContained'] as EvidenceState) ?? 'confirmed',
        dotGitPresent: (patch['dotGitPresent'] as EvidenceState) ?? 'absent',
        gitRegistered: (patch['gitRegistered'] as EvidenceState) ?? 'absent',
        branchExists: (patch['branchExists'] as EvidenceState) ?? 'absent',
        hasLiveSession: (patch['hasLiveSession'] as EvidenceState) ?? 'absent',
        hasTaskStatus: (patch['hasTaskStatus'] as EvidenceState) ?? 'absent',
      }],
    });
    const plan = decideLifecycleMaintenance(obs);
    if (!expectedReason) {
      expect(plan.selectedAction?.kind).toBe('cleanup-orphan-worktree');
      expect(plan.skippedUnknownCount).toBe(0);
    } else {
      expect(plan.selectedAction).toBeNull();
      expect(plan.skippedReasons.map((s) => s.reason)).toContain(expectedReason);
      expect(plan.skippedUnknownCount).toBe(expectedReason === 'unknown_evidence_fail_closed' ? 1 : 0);
    }
  });

  it('never coerces failed git discovery or unknown PID probes into absent and enforces single-action budget + cooldown + uncertain claim blocks', async () => {
    const { repo } = await mkRepo();
    const orphanDir = path.join(repo, '.crucible-runtime', 'worktrees', 'ghost-wt');
    fs.mkdirSync(orphanDir, { recursive: true });
    fs.writeFileSync(path.join(orphanDir, 'junk.txt'), 'x');

    // Failed git commands produce unknown states and zero deletions.
    const failedProbe = await probeLifecycleObservation(repo, {
      runGit: async () => ({ exitCode: 128, stdout: '', stderr: 'fatal: git broken' }),
      probePidAlive: () => null,
    });
    expect(failedProbe.gitWorktreesState).toBe('unknown');
    expect(failedProbe.gitBranchesState).toBe('unknown');
    expect(failedProbe.orphanWorktreeCandidates[0]?.gitRegistered).toBe('unknown');
    expect(failedProbe.orphanWorktreeCandidates[0]?.branchExists).toBe('unknown');

    const failedHook = await runLifecycleMaintenanceHook({
      repoRoot: repo,
      trigger: 'orchestrate',
      runGit: async () => ({ exitCode: 128, stdout: '', stderr: 'fatal: git broken' }),
      withRepoLock,
      removeWorktreeSafely,
    });
    expect(failedHook.status).toBe('noop');
    expect(fs.existsSync(orphanDir)).toBe(true);

    // Unknown PID probe fails closed and never mutates session or task_status.
    const deadPlan = decideLifecycleMaintenance(makeBaseObs({
      deadSessionCandidates: [{
        source: 'orchestrator-session',
        actionKey: 'reconcile-dead-session:orch:s1',
        targetRef: 't1',
        sessionId: 's1',
        workerRef: 'non-pid',
        workerAlive: 'unknown',
      }],
      orphanWorktreeCandidates: [
        {
          dirKind: 'worktrees', actionKey: 'cleanup-orphan-worktree:worktrees:o1', targetRef: 'o1',
          worktreePath: '/repo/.crucible-runtime/worktrees/o1', realpathContained: 'confirmed',
          dotGitPresent: 'absent', gitRegistered: 'absent', branchExists: 'absent', hasLiveSession: 'absent', hasTaskStatus: 'absent',
        },
        {
          dirKind: 'worktrees', actionKey: 'cleanup-orphan-worktree:worktrees:o2', targetRef: 'o2',
          worktreePath: '/repo/.crucible-runtime/worktrees/o2', realpathContained: 'confirmed',
          dotGitPresent: 'absent', gitRegistered: 'absent', branchExists: 'absent', hasLiveSession: 'absent', hasTaskStatus: 'absent',
        },
      ],
      expiredEvalCacheKeys: ['eval_cache:e2e:old'],
      existingClaims: [
        {
          claimId: 'u-1', actionKey: 'cleanup-orphan-worktree:worktrees:o1', actionKind: 'cleanup-orphan-worktree',
          targetRef: 'o1', triggerSource: 'verify', status: 'UNCERTAIN', evidenceJson: '{}', detail: 'half-done',
          createdAt: '2026-12-20T11:50:00.000Z', updatedAt: '2026-12-20T11:50:00.000Z', completedAt: null,
        },
        {
          claimId: 'f-1', actionKey: 'cleanup-orphan-worktree:worktrees:o2', actionKind: 'cleanup-orphan-worktree',
          targetRef: 'o2', triggerSource: 'verify', status: 'FAILED', evidenceJson: '{}', detail: 'pre-abort',
          createdAt: '2026-12-20T11:59:30.000Z', updatedAt: '2026-12-20T11:59:30.000Z', completedAt: '2026-12-20T11:59:30.000Z',
        },
      ],
    }), { cooldownMs: 60_000 });

    expect(deadPlan.uncertainClaims.map((c) => c.claimId)).toEqual(['u-1']);
    expect(deadPlan.skippedUnknownCount).toBe(1);
    expect(deadPlan.skippedReasons.map((s) => `${s.targetRef}:${s.reason}`)).toEqual(
      expect.arrayContaining(['t1:unknown_evidence_fail_closed', 'o1:blocked_by_uncertain_claim', 'o2:cooldown_active']),
    );
    expect(deadPlan.selectedAction?.kind).toBe('prune-expired-eval-cache');
    expect(['reconcile-dead-session', 'cleanup-orphan-worktree', 'prune-expired-eval-cache']).toContain(deadPlan.selectedAction?.kind);

    // Zero routine testHygiene verify breakage.
    expect(DEFAULT_TEST_HYGIENE_CONFIG.mode).toBe('advisory');
  });
});

describe('runLifecycleMaintenanceHook execution, claims, reentrancy, and Tier-0 actions', () => {
  it('cleans orphan worktree & reverify dirs, ignores symlink escape, guards reentrancy, marks post-mutation errors UNCERTAIN, and projects alerts', async () => {
    const { repo } = await mkRepo();
    const orphanDir = path.join(repo, '.crucible-runtime', 'worktrees', 'orphan-clean');
    const outsideTarget = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-outside-'));
    tempDirs.push(outsideTarget);
    fs.mkdirSync(orphanDir, { recursive: true });
    fs.writeFileSync(path.join(orphanDir, 'stale.txt'), 'bye');
    const escapeLink = path.join(repo, '.crucible-runtime', 'worktrees', 'escape-link');
    fs.symlinkSync(outsideTarget, escapeLink, process.platform === 'win32' ? 'junction' : 'dir');

    // Reentrancy guard skips nested invocation for the same repo.
    let nestedStatus: string | undefined;
    const outcome = await runLifecycleMaintenanceHook({
      repoRoot: repo,
      trigger: 'verify',
      withRepoLock,
      removeWorktreeSafely: async (r, wt) => {
        const nested = await runLifecycleMaintenanceHook({ repoRoot: r, trigger: 'verify', withRepoLock, removeWorktreeSafely });
        nestedStatus = nested.status === 'skipped' ? nested.reason : nested.status;
        await removeWorktreeSafely(r, wt);
      },
    });
    expect(outcome.status).toBe('completed');
    expect(nestedStatus).toBe('reentrant');
    expect(fs.existsSync(orphanDir)).toBe(false);
    expect(fs.existsSync(outsideTarget)).toBe(true);

    // Post-mutation throw finalizes claim to UNCERTAIN and blocks auto-replay while surfacing in lifecycle_alerts_v1.
    const crashDir = path.join(repo, '.crucible-runtime', 'reverify', 'orphan-rev-123');
    fs.mkdirSync(crashDir, { recursive: true });
    const unc = await runLifecycleMaintenanceHook({
      repoRoot: repo,
      trigger: 'orchestrate',
      withRepoLock,
      removeWorktreeSafely: async () => { throw new Error('disk failure mid-remove'); },
    });
    expect(unc.status).toBe('uncertain');
    if (unc.status === 'uncertain') expect(unc.claim.status).toBe('UNCERTAIN');

    const replay = await runLifecycleMaintenanceHook({
      repoRoot: repo,
      trigger: 'orchestrate',
      withRepoLock,
      removeWorktreeSafely,
    });
    expect(replay.status).toBe('noop');
    expect(fs.existsSync(crashDir)).toBe(true);

    const alerts = withStateDb(repo, (db) => JSON.parse(db.getCache(LIFECYCLE_ALERTS_CACHE_KEY) ?? 'null') as LifecycleAlertsSummary | null);
    expect(alerts?.uncertainClaimCount).toBe(1);
    expect(alerts?.uncertainClaims[0]?.targetRef).toBe('orphan-rev-123');
    expect(alerts?.uncertainClaims[0]?.status).toBe('UNCERTAIN');

    // Pre-mutation re-verify abort finalizes claim to FAILED without calling removeWorktreeSafely.
    const raceDir = path.join(repo, '.crucible-runtime', 'worktrees', 'orphan-race');
    fs.mkdirSync(raceDir, { recursive: true });
    let removeCalled = false;
    const preAbort = await runLifecycleMaintenanceHook({
      repoRoot: repo,
      trigger: 'orchestrate',
      withRepoLock: async (_r, fn) => {
        fs.writeFileSync(path.join(raceDir, '.git'), 'gitdir: fake\n');
        return fn();
      },
      removeWorktreeSafely: async () => { removeCalled = true; },
    });
    expect(preAbort.status).toBe('failed');
    if (preAbort.status === 'failed') expect(preAbort.claim.status).toBe('FAILED');
    expect(removeCalled).toBe(false);
    expect(fs.existsSync(raceDir)).toBe(true);
  });

  it('reconciles dead orchestrator session & standalone task_status, prunes only expired/invalid eval_cache rows, and enforces single-action budget', async () => {
    const { repo } = await mkRepo();
    const deadPid = findDeadPid();
    const now = '2026-12-20T12:00:00.000Z';

    submitOrchestratorRequest(repo, { slug: 'dead-orch', title: 'Dead Orch', skipDesign: true, specPath: 'specs/dead-orch.md', scopeGlobs: ['src/d.ts'] });
    claimNextOrchestratorDispatches(repo, { workerRef: `pid:${deadPid}`, now: '2026-12-20T11:00:00.000Z' });
    withStateDb(repo, (db) => {
      db.upsertTaskStatus({ slug: 'dead-solo', phase: 'REVIEW_RUNNING', headSha: null, verifiedSha: null, verifyPassed: null, verifyAttempts: 0, note: `pid:${deadPid}`, updatedAt: '2026-12-20T11:00:00.000Z' }, false);
      db.setCache(`${EVAL_CACHE_KEY_PREFIX}e2e:fresh`, makeEvalCacheValue('2026-12-20T11:00:00.000Z'), '2026-12-20T11:00:00.000Z');
      db.setCache(`${EVAL_CACHE_KEY_PREFIX}e2e:expired`, makeEvalCacheValue('2026-12-01T00:00:00.000Z'), '2026-12-01T00:00:00.000Z');
      db.setCache(`${EVAL_CACHE_KEY_PREFIX}e2e:corrupt`, '{bad-json', '2026-12-20T11:00:00.000Z');
      db.setCache(`${EVAL_CACHE_KEY_PREFIX}e2e:neg`, makeEvalCacheValue('2026-12-20T11:00:00.000Z', { passed: false }), '2026-12-20T11:00:00.000Z');
    });

    // Tick 1: reconciles dead orchestrator session ONLY (single-action budget).
    const r1 = await runLifecycleMaintenanceHook({ repoRoot: repo, trigger: 'orchestrate', now, withRepoLock, removeWorktreeSafely });
    expect(r1.status).toBe('completed');
    if (r1.status === 'completed') expect(r1.action.kind).toBe('reconcile-dead-session');
    expect(withStateDb(repo, (db) => db.getOrchestratorItemBySlug('dead-orch')?.stage)).toBe('VERIFY_FAILED');
    expect(withStateDb(repo, (db) => db.getTaskStatus('dead-solo')?.phase)).toBe('REVIEW_RUNNING');

    // Tick 2: reconciles dead standalone task_status.
    const r2 = await runLifecycleMaintenanceHook({ repoRoot: repo, trigger: 'orchestrate', now, withRepoLock, removeWorktreeSafely });
    expect(r2.status).toBe('completed');
    expect(withStateDb(repo, (db) => db.getTaskStatus('dead-solo')?.phase)).toBe('REVIEW_ACTION_NEEDED');

    // Tick 3: prunes expired/corrupt/non-cacheable eval_cache entries, preserves fresh valid row.
    const r3 = await runLifecycleMaintenanceHook({ repoRoot: repo, trigger: 'orchestrate', now, evalCacheConfig: { ttlHours: 24 }, withRepoLock, removeWorktreeSafely });
    expect(r3.status).toBe('completed');
    if (r3.status === 'completed') expect(r3.action.kind).toBe('prune-expired-eval-cache');
    withStateDb(repo, (db) => {
      expect(db.listCacheByPrefix(EVAL_CACHE_KEY_PREFIX).map((e) => e.key)).toEqual([`${EVAL_CACHE_KEY_PREFIX}e2e:fresh`]);
      expect(db.listOrchestratorItems({ stage: 'IMPL_QUEUED' })).toEqual([]);
    });
  });

  it('wires verify, accept, discard (without repo.lock deadlock), and orchestrate tick hooks', async () => {
    const { repo, config } = await mkRepo();
    fs.writeFileSync(path.join(repo, 'specs', 'task-acc.md'), '# Task Accept\n- **Target Scope:** `src/acc.ts`\n');
    fs.writeFileSync(path.join(repo, 'specs', 'task-disc.md'), '# Task Discard\n- **Target Scope:** `src/disc.ts`\n');
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'add specs']);

    // Pre-seed orphan directory; verify, accept, and discard must run lifecycle hook cleanly without deadlock.
    const orphan1 = path.join(repo, '.crucible-runtime', 'worktrees', 'orphan-v');
    fs.mkdirSync(orphan1, { recursive: true });
    const wtAcc = await startWorktree({ repoRoot: repo, slug: 'task-acc', config });
    fs.writeFileSync(path.join(wtAcc.worktreePath, 'src', 'acc.ts'), 'export const A = 1;\n');
    await runGit(wtAcc.worktreePath, ['add', 'src/acc.ts']);
    await runGit(wtAcc.worktreePath, ['commit', '-m', 'add acc']);
    expect((await verifyWorktreeTask({ repoRoot: repo, slug: 'task-acc', config })).passed).toBe(true);
    expect(fs.existsSync(orphan1)).toBe(false);

    const orphan2 = path.join(repo, '.crucible-runtime', 'worktrees', 'orphan-a');
    fs.mkdirSync(orphan2, { recursive: true });
    await acceptWorktree({ repoRoot: repo, slug: 'task-acc', repoLockTimeoutMs: 5_000 });
    expect(fs.existsSync(orphan2)).toBe(false);

    const orphan3 = path.join(repo, '.crucible-runtime', 'worktrees', 'orphan-d');
    fs.mkdirSync(orphan3, { recursive: true });
    await startWorktree({ repoRoot: repo, slug: 'task-disc', config });
    await discardWorktree({ repoRoot: repo, slug: 'task-disc', reason: 'cleanup test', saveKnowledge: false });
    expect(fs.existsSync(orphan3)).toBe(false);

    const orphan4 = path.join(repo, '.crucible-runtime', 'worktrees', 'orphan-o');
    fs.mkdirSync(orphan4, { recursive: true });
    await runOrchestratorTick(repo);
    expect(fs.existsSync(orphan4)).toBe(false);
    expect(withStateDb(repo, (db) => db.getCache(LIFECYCLE_ALERTS_CACHE_KEY))).not.toBeNull();
  });
});

describe('worker PID registration, process-tree termination, and abortTaskExecution', () => {
  it('registers, reads, and conditionally clears task_worker:<slug> without clobbering newer PIDs', async () => {
    const { repo } = await mkRepo();
    expect(readTaskWorkerPid(repo, 'pid-task')).toBeNull();
    expect(clearTaskWorkerPid(repo, 'pid-task')).toBe(false);

    expect(() => registerTaskWorkerPid(repo, 'pid-task', 0)).toThrow(/Invalid worker PID/);
    expect(() => registerTaskWorkerPid(repo, 'pid-task', -5)).toThrow(/Invalid worker PID/);
    expect(() => registerTaskWorkerPid(repo, 'pid-task', 2_147_483_648)).toThrow(/Invalid worker PID/);

    expect(registerTaskWorkerPid(repo, 'pid-task', 4242)).toBe('pid:4242');
    expect(readTaskWorkerPid(repo, 'pid-task')).toBe(4242);
    expect(withStateDb(repo, (db) => db.getCache(`${TASK_WORKER_CACHE_PREFIX}pid-task`))).toBe('pid:4242');

    // Mismatched expectedPid leaves newer PID intact
    expect(clearTaskWorkerPid(repo, 'pid-task', 1111)).toBe(false);
    expect(readTaskWorkerPid(repo, 'pid-task')).toBe(4242);

    // Matching expectedPid deletes
    expect(clearTaskWorkerPid(repo, 'pid-task', 4242)).toBe(true);
    expect(readTaskWorkerPid(repo, 'pid-task')).toBeNull();

    // Omitted expectedPid deletes unconditionally
    registerTaskWorkerPid(repo, 'pid-task', 5555);
    expect(clearTaskWorkerPid(repo, 'pid-task')).toBe(true);
    expect(readTaskWorkerPid(repo, 'pid-task')).toBeNull();
  });

  it.each<Array<string | string | null | Record<string, unknown>>>([
    ['null ref -> invalid_ref', null, { expectedOutcome: 'invalid_ref' }],
    ['empty ref -> invalid_ref', '', { expectedOutcome: 'invalid_ref' }],
    ['malformed ref -> invalid_ref', 'worker:123', { expectedOutcome: 'invalid_ref' }],
    ['zero pid -> invalid_ref', 'pid:0', { expectedOutcome: 'invalid_ref' }],
    ['negative pid -> invalid_ref', 'pid:-1', { expectedOutcome: 'invalid_ref' }],
    ['overflow pid -> invalid_ref', 'pid:2147483648', { expectedOutcome: 'invalid_ref' }],
    ['self pid -> self_skipped', `pid:${process.pid}`, { expectedOutcome: 'self_skipped' }],
    ['dead probe -> already_dead', 'pid:12345', { probeAlive: false, expectedOutcome: 'already_dead' }],
    ['win32 taskkill success -> terminated', 'pid:12345', { platform: 'win32', taskkillExit: 0, expectedOutcome: 'terminated', expectedTaskkill: 1 }],
    ['win32 taskkill exit 128 -> already_dead', 'pid:12345', { platform: 'win32', taskkillExit: 128, taskkillStderr: 'ERROR: process not found', expectedOutcome: 'already_dead', expectedTaskkill: 1 }],
    ['win32 taskkill failure -> failed', 'pid:12345', { platform: 'win32', taskkillExit: 1, taskkillStderr: 'access denied', expectedOutcome: 'failed', expectedTaskkill: 1 }],
  ])('terminateWorkerProcessTree: %s', async (_name, ref, optsObj) => {
    const opts = optsObj as {
      platform?: NodeJS.Platform;
      probeAlive?: boolean | null;
      taskkillExit?: number | null;
      taskkillStderr?: string;
      expectedOutcome: TerminateWorkerResult['outcome'];
      expectedTaskkill?: number;
    };
    const taskkillCalls: number[] = [];
    const killCalls: Array<[number, NodeJS.Signals | number | undefined]> = [];
    const res = await terminateWorkerProcessTree(ref as string | null, {
      ...(opts.platform ? { platform: opts.platform } : {}),
      probePidAlive: () => opts.probeAlive ?? true,
      runTaskkill: async (pid) => {
        taskkillCalls.push(pid);
        return { exitCode: opts.taskkillExit ?? 0, stderr: opts.taskkillStderr ?? '' };
      },
      killProcess: (pid, signal) => { killCalls.push([pid, signal]); },
    });
    expect(res.outcome).toBe(opts.expectedOutcome);
    expect(taskkillCalls).toHaveLength(opts.expectedTaskkill ?? 0);
    expect(killCalls).toHaveLength(0);
  });

  it('terminateWorkerProcessTree handles POSIX SIGTERM clean exit, group ESRCH fallback -> SIGKILL escalation, and EPERM failure', async () => {
    // 1. Clean exit after SIGTERM (no sleep, no SIGKILL)
    const calls1: Array<[number, NodeJS.Signals | number | undefined]> = [];
    let probeIdx1 = 0;
    let slept1 = 0;
    const res1 = await terminateWorkerProcessTree('pid:54321', {
      platform: 'linux',
      probePidAlive: () => (probeIdx1++ === 0 ? true : false),
      killProcess: (pid, signal) => { calls1.push([pid, signal]); },
      sleep: async () => { slept1 += 1; },
    });
    expect(res1.outcome).toBe('terminated');
    expect(calls1).toEqual([[-54321, 'SIGTERM']]);
    expect(slept1).toBe(0);

    // 2. Group ESRCH falls back to PID and escalates SIGTERM -> SIGKILL when still alive
    const calls2: Array<[number, NodeJS.Signals | number | undefined]> = [];
    let slept2 = 0;
    const res2 = await terminateWorkerProcessTree('pid:54322', {
      platform: 'darwin',
      probePidAlive: () => true,
      killProcess: (pid, signal) => {
        calls2.push([pid, signal]);
        if (pid < 0) {
          const err = new Error('no such group') as NodeJS.ErrnoException;
          err.code = 'ESRCH';
          throw err;
        }
      },
      sleep: async () => { slept2 += 1; },
    });
    expect(res2.outcome).toBe('terminated');
    expect(calls2).toEqual([[-54322, 'SIGTERM'], [54322, 'SIGTERM'], [-54322, 'SIGKILL'], [54322, 'SIGKILL']]);
    expect(slept2).toBe(1);

    // 3. EPERM fails closed
    const res3 = await terminateWorkerProcessTree('pid:54323', {
      platform: 'linux',
      probePidAlive: () => true,
      killProcess: () => {
        const err = new Error('operation not permitted') as NodeJS.ErrnoException;
        err.code = 'EPERM';
        throw err;
      },
    });
    expect(res3.outcome).toBe('failed');
  });

  it('abortTaskExecution deduplicates workers, clears cache, cancels sessions, resets orch/task states, preserves worktree, and logs task_abort', async () => {
    const { repo, config } = await mkRepo();
    fs.writeFileSync(path.join(repo, 'specs', 'abort-impl.md'), '# Abort Impl\n- **Target Scope:** `src/abort-impl.ts`\n');
    fs.writeFileSync(path.join(repo, 'specs', 'abort-blind.md'), '# Abort Blind\n- **Target Scope:** `src/abort-blind.ts`\n');
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'add abort specs']);
    const wt = await startWorktree({ repoRoot: repo, slug: 'abort-impl', config });

    registerTaskWorkerPid(repo, 'abort-impl', 31001);
    submitOrchestratorRequest(repo, {
      slug: 'abort-impl', title: 'Abort Impl', skipDesign: true, specPath: 'specs/abort-impl.md', scopeGlobs: ['src/abort-impl.ts'],
    });
    const implStatusAt = new Date(Date.now() + 10_000).toISOString();
    claimNextOrchestratorDispatches(repo, { workerRef: 'pid:31001', now: implStatusAt });
    withStateDb(repo, (db) => {
      // Duplicate ref in session + unique ref on second session + WORKER_RUNNING status
      db.upsertOrchestratorSession({
        id: 'osess_extra', itemId: db.getOrchestratorItemBySlug('abort-impl')!.id, slug: 'abort-impl',
        lane: 'design', status: 'RUNNING', claimedScopes: [], workerRef: 'pid:31002',
        startedAt: implStatusAt, endedAt: null, note: null,
      });
      db.upsertTaskStatus({
        slug: 'abort-impl', phase: 'WORKER_RUNNING', headSha: null, verifiedSha: null, verifyPassed: null,
        verifyAttempts: 0, note: 'running', updatedAt: implStatusAt,
      }, false);
    });

    const terminatedRefs: Array<string | null> = [];
    const resImpl = await abortTaskExecution(repo, 'abort-impl', {
      reason: 'user halted',
      now: new Date(Date.now() + 20_000).toISOString(),
      terminateWorker: async (ref) => {
        terminatedRefs.push(ref);
        return { workerRef: ref, pid: ref ? Number(ref.slice(4)) : null, outcome: 'terminated' };
      },
    });
    expect(terminatedRefs).toEqual(['pid:31001', 'pid:31002']);
    expect(resImpl.clearedWorkerCache).toBe(true);
    expect(readTaskWorkerPid(repo, 'abort-impl')).toBeNull();
    expect(resImpl.cancelledSessions).toHaveLength(2);
    expect(resImpl.cancelledSessions.every((s) => s.status === 'CANCELLED' && s.note === 'user halted')).toBe(true);
    expect(resImpl.updatedOrchestratorItems[0]?.stage).toBe('VERIFY_FAILED');
    expect(resImpl.previousPhase).toBe('WORKER_RUNNING');
    expect(resImpl.nextPhase).toBe('VERIFY_FAILED');
    expect(resImpl.taskStatus?.note).toBe('Aborted: user halted');
    expect(fs.existsSync(wt.worktreePath)).toBe(true);
    const mirrorPath = path.join(repo, '.crucible-runtime', 'status', 'abort-impl.json');
    expect(JSON.parse(fs.readFileSync(mirrorPath, 'utf8'))).toMatchObject({
      phase: 'VERIFY_FAILED',
      note: 'Aborted: user halted',
    });
    withStateDb(repo, (db) => {
      const ev = db.listTaskEvents({ slug: 'abort-impl', order: 'desc' }).find((e) => e.eventType === 'task_abort');
      expect(ev?.phase).toBe('VERIFY_FAILED');
      expect(db.getCache('overview_md')).toContain('abort-impl');
    });

    // REVIEW_RUNNING -> REVIEW_ACTION_NEEDED and design/merge lane -> BLOCKED
    submitOrchestratorRequest(repo, { slug: 'abort-blind', title: 'Abort Blind' });
    claimNextOrchestratorDispatches(repo, { workerRef: 'pid:32001', now: '2026-12-21T10:10:00.000Z' });
    withStateDb(repo, (db) => {
      db.upsertTaskStatus({
        slug: 'abort-blind', phase: 'REVIEW_RUNNING', headSha: null, verifiedSha: null, verifyPassed: null,
        verifyAttempts: 0, note: 'auditing', updatedAt: '2026-12-21T10:10:00.000Z',
      }, false);
    });
    const resBlind = await abortTaskExecution(repo, 'abort-blind', {
      reason: 'stop audit',
      terminateWorker: async (ref) => ({ workerRef: ref, pid: 32001, outcome: 'already_dead' }),
    });
    expect(resBlind.previousPhase).toBe('REVIEW_RUNNING');
    expect(resBlind.nextPhase).toBe('REVIEW_ACTION_NEEDED');
    expect(resBlind.updatedOrchestratorItems[0]?.stage).toBe('BLOCKED');
  });

  it('registers process.pid during runForgeTask and runBlindTrial and preserves/restores outer PID', async () => {
    const { repo, config } = await mkRepo();
    fs.writeFileSync(path.join(repo, 'specs', 'pid-forge.md'), '# PID Forge\n- **Target Scope:** `src/pid-forge.ts`\n');
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'add pid-forge spec']);

    let pidDuringSurgeon: number | null = null;
    let pidDuringBlindInForge: number | null = null;
    const forgeRes = await runForgeTask({
      repoRoot: repo,
      slug: 'pid-forge',
      config,
      runBlind: true,
      noContextPack: true,
      noKnowledge: true,
      skipE2e: true,
      autoMerge: false,
      surgeonFn: async (req) => {
        pidDuringSurgeon = readTaskWorkerPid(repo, 'pid-forge');
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'pid-forge.ts'), 'export const P = 1;\n');
        return { summary: 'done', filesTouched: ['src/pid-forge.ts'], conversationId: null };
      },
      blindFn: async () => {
        pidDuringBlindInForge = readTaskWorkerPid(repo, 'pid-forge');
        return {
          schemaVersion: 'crucible-task-review-v1', slug: 'pid-forge', specPath: 'specs/pid-forge.md',
          baseRef: 'main', baseCommitSha: 'a'.repeat(40), candidateCommitSha: 'b'.repeat(40),
          mergedCommitSha: null, mode: 'audit', deterministicPassed: true,
          overallRecommendation: 'APPROVE', canMerge: true, postMergeRegression: false,
          pendingEvaluators: [], evaluatorResults: [],
          createdAt: '2026-12-21T00:00:00.000Z', updatedAt: '2026-12-21T00:00:00.000Z',
        };
      },
    });
    expect(forgeRes.canMerge).toBe(true);
    expect(pidDuringSurgeon).toBe(process.pid);
    expect(pidDuringBlindInForge).toBe(process.pid);
    expect(readTaskWorkerPid(repo, 'pid-forge')).toBeNull();

    // runBlindTrial restores a pre-existing different outer PID on exit
    registerTaskWorkerPid(repo, 'pid-forge', 98765);
    let pidSeenByEvaluator: number | null = null;
    const okAuditPayload = {
      recommendation: 'APPROVE',
      conceptualIntegrityScore: 9,
      summary: 'ok',
      discardRationale: null,
      findings: [],
    };
    const okAuditRunner = async () => {
      pidSeenByEvaluator = readTaskWorkerPid(repo, 'pid-forge');
      return {
        rawText: JSON.stringify(okAuditPayload),
        parsedJson: okAuditPayload,
        observedModel: 'mock-model',
      };
    };
    const cfg = structuredClone(config);
    cfg.evaluators = [{
      id: 'antigravity', label: 'AGY', provider: 'agy', model: 'mock', effort: 'high', required: true, quotaExempt: false,
    }];
    await runBlindTrial({
      repoRoot: repo,
      slug: 'pid-forge',
      config: cfg,
      mode: 'audit',
      noCache: true,
      preVerified: forgeRes.verification,
      runners: { agy: okAuditRunner, codex: okAuditRunner, claude: okAuditRunner },
    });
    expect(pidSeenByEvaluator).toBe(process.pid);
    expect(readTaskWorkerPid(repo, 'pid-forge')).toBe(98765);
    clearTaskWorkerPid(repo, 'pid-forge');
  });

  it('enforces session ownership guards and --json output in CLI crucible abort', async () => {
    const { repo } = await mkRepo();
    let helpOut = '';
    expect(await runCli(['--help'], { writeOut: (t) => { helpOut += t; }, writeErr: () => {} })).toBe(0);
    expect(helpOut).toContain('abort <slug> [--reason "..."] [--chat-id <id>] [--json]');

    const ownersFile = path.join(repo, '.crucible-runtime', 'chat-sessions', 'task-owners.json');
    fs.mkdirSync(path.dirname(ownersFile), { recursive: true });
    fs.writeFileSync(ownersFile, JSON.stringify({
      schemaVersion: 'crucible-task-owners-v1',
      owners: {
        'owned-task': { slug: 'owned-task', sessionId: 'chat-owner', state: 'active', createdAt: '2026-12-21T00:00:00.000Z', updatedAt: '2026-12-21T00:00:00.000Z' },
      },
    }));
    withStateDb(repo, (db) => {
      db.upsertTaskStatus({
        slug: 'owned-task', phase: 'WORKER_RUNNING', headSha: null, verifiedSha: null, verifyPassed: null,
        verifyAttempts: 0, note: 'running', updatedAt: '2026-12-21T00:00:00.000Z',
      }, false);
    });
    registerTaskWorkerPid(repo, 'owned-task', 44001);

    const mockTerminate = async (ref: string | null): Promise<TerminateWorkerResult> => ({
      workerRef: ref, pid: ref ? Number(ref.slice(4)) : null, outcome: 'terminated',
    });

    await expect(runCli(['abort', 'owned-task', '--chat-id', 'chat-other', '--repo', repo], {
      terminateWorker: mockTerminate, writeOut: () => {}, writeErr: () => {},
    })).rejects.toThrow(/Session scope violation/);

    await expect(runCli(['abort', 'owned-task', '--repo', repo], {
      env: { ...process.env, CRUCIBLE_CHAT_ID: 'chat-other' },
      terminateWorker: mockTerminate, writeOut: () => {}, writeErr: () => {},
    })).rejects.toThrow(/Session scope violation/);

    await expect(runCli(['abort', 'owned-task', '--repo', repo], {
      env: { ...process.env, [CHAT_SESSION_ENV_VAR]: 'chat-other' },
      terminateWorker: mockTerminate, writeOut: () => {}, writeErr: () => {},
    })).rejects.toThrow(/Session scope violation/);

    let out = '';
    expect(await runCli(['abort', 'owned-task', '--chat-id', 'chat-owner', '--reason', 'done', '--json', '--repo', repo], {
      terminateWorker: mockTerminate,
      writeOut: (t) => { out += t; },
      writeErr: () => {},
    })).toBe(0);
    const parsed = JSON.parse(out) as { slug: string; nextPhase: string; terminations: TerminateWorkerResult[] };
    expect(parsed.slug).toBe('owned-task');
    expect(parsed.nextPhase).toBe('VERIFY_FAILED');
    expect(parsed.terminations).toEqual([expect.objectContaining({ workerRef: 'pid:44001', outcome: 'terminated' })]);
  });
});
