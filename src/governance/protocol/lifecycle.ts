import * as fs from 'node:fs';
import * as path from 'node:path';
import { assertSafeSlug, isPlainObject, loadConfig, normalizeWinPath, SAFE_SLUG_PATTERN } from '../../config.js';
import { EVAL_CACHE_KEY_PREFIX, EVAL_CACHE_SCHEMA_VERSION, isCacheableEvalPayload, resolveEvalCacheConfig } from '../../verification/review/eval-cache.js';
import {
  checkPidWorkerAlive,
  parsePidWorkerRef,
  parseTaskWorkerCacheValue,
  reconcileStaleOrchestratorSessions,
  TASK_WORKER_CACHE_PREFIX,
  terminateWorkerProcessTree,
  type PidAliveProbeFn,
  type TerminateWorkerOptions,
  type TerminateWorkerOutcome,
  type TerminateWorkerResult,
} from '../../orchestration/queue/orchestrator.js';
import { runChildProcess } from '../../execution/runners/process-runner.js';
import {
  getStateDbPath,
  withStateDb,
  type LifecycleActionClaimRecord,
  type OrchestratorItemRecord,
  type OrchestratorSessionRecord,
  type OrchestratorStage,
  type StateDbHandle,
} from '../../infrastructure/database/state-db.js';
import {
  hasTaskStatusMirror,
  readTaskStatus,
  syncTaskStatusMirrorIfPresent,
  writeOverviewSnapshot,
  type ActiveTaskStatus,
  type TaskPhase,
} from '../../infrastructure/database/state-snapshot.js';
import type { CrucibleConfig, EvalCacheConfig } from '../../types.js';
import { parseRegisteredWorktreeSlugs } from '../../execution/worktree/worktree-discovery.js';

export {
  TASK_WORKER_CACHE_PREFIX,
  terminateWorkerProcessTree,
  type PidAliveProbeFn,
  type TerminateWorkerOptions,
  type TerminateWorkerOutcome,
  type TerminateWorkerResult,
};

export const LIFECYCLE_ALERTS_CACHE_KEY = 'lifecycle_alerts_v1';
export const DEFAULT_LIFECYCLE_COOLDOWN_MS = 60_000;

const GIT_PROBE_TIMEOUT_MS = 30_000;
const MS_PER_HOUR = 3_600_000;
const activeMaintenanceRepos = new Set<string>();

export type EvidenceState = 'confirmed' | 'absent' | 'unknown';
export type LifecycleTrigger = 'verify' | 'accept' | 'discard' | 'orchestrate';
export type LifecycleTier0ActionKind = 'reconcile-dead-session' | 'cleanup-orphan-worktree' | 'prune-expired-eval-cache';

export interface LifecycleDeadSessionCandidate {
  source: 'orchestrator-session' | 'standalone-task-status'; actionKey: string; targetRef: string;
  sessionId?: string; phase?: 'WORKER_RUNNING' | 'REVIEW_RUNNING'; workerRef: string | null; workerAlive: EvidenceState;
}
export interface LifecycleOrphanWorktreeCandidate {
  dirKind: 'worktrees' | 'reverify'; actionKey: string; targetRef: string; worktreePath: string;
  realpathContained: EvidenceState; dotGitPresent: EvidenceState; gitRegistered: EvidenceState;
  branchExists: EvidenceState; hasLiveSession: EvidenceState; hasTaskStatus: EvidenceState;
}
export interface LifecycleObservation {
  repoRoot: string; trigger: LifecycleTrigger; originSlug?: string; now: string;
  gitWorktreesState: EvidenceState; gitBranchesState: EvidenceState; worktreesDirState: EvidenceState;
  reverifyDirState: EvidenceState; stateDbState: EvidenceState; evalCacheState: EvidenceState;
  deadSessionCandidates: LifecycleDeadSessionCandidate[];
  orphanWorktreeCandidates: LifecycleOrphanWorktreeCandidate[];
  expiredEvalCacheKeys: string[];
  existingClaims: LifecycleActionClaimRecord[];
}
export interface LifecycleMaintenancePolicy { cooldownMs?: number; }
export interface LifecycleSkippedReason { actionKey: string; actionKind: LifecycleTier0ActionKind; targetRef: string; reason: string; }
export type LifecyclePlannedAction =
  | { kind: 'reconcile-dead-session'; actionKey: string; targetRef: string; source: 'orchestrator-session' | 'standalone-task-status'; sessionId?: string; phase?: 'WORKER_RUNNING' | 'REVIEW_RUNNING'; workerRef: string | null; evidence: Record<string, unknown>; }
  | { kind: 'cleanup-orphan-worktree'; actionKey: string; targetRef: string; dirKind: 'worktrees' | 'reverify'; worktreePath: string; evidence: Record<string, unknown>; }
  | { kind: 'prune-expired-eval-cache'; actionKey: string; targetRef: string; keys: string[]; evidence: Record<string, unknown>; };
export interface LifecycleMaintenancePlan {
  selectedAction: LifecyclePlannedAction | null;
  skippedReasons: LifecycleSkippedReason[];
  uncertainClaims: LifecycleActionClaimRecord[];
  skippedUnknownCount: number;
}
export interface LifecycleAlertsSummary {
  updatedAt: string; trigger: LifecycleTrigger; uncertainClaimCount: number;
  uncertainClaims: Array<{ claimId: string; actionKey: string; actionKind: string; targetRef: string; status: string; detail: string | null; updatedAt: string }>;
  skippedUnknownCount: number;
  lastAction: { actionKey: string; actionKind: LifecycleTier0ActionKind; targetRef: string; status: string; detail: string | null } | null;
}
export type GitProbeFn = (repoRoot: string, args: string[]) => Promise<{ exitCode: number | null; stdout: string; stderr: string }>;
export interface ProbeLifecycleOptions {
  trigger?: LifecycleTrigger; originSlug?: string; now?: string; evalCacheConfig?: EvalCacheConfig;
  runGit?: GitProbeFn; probePidAlive?: PidAliveProbeFn;
}
export interface RunLifecycleMaintenanceParams extends ProbeLifecycleOptions {
  repoRoot: string; trigger: LifecycleTrigger; config?: Pick<CrucibleConfig, 'evalCache'>;
  policy?: LifecycleMaintenancePolicy;
  withRepoLock?: <T>(repoRoot: string, fn: () => Promise<T>) => Promise<T>;
  removeWorktreeSafely?: (repoRoot: string, worktreePath: string) => Promise<void>;
  throwOnError?: boolean;
}
export type LifecycleMaintenanceOutcome =
  | { status: 'skipped'; trigger: LifecycleTrigger; reason: 'reentrant' }
  | { status: 'noop'; trigger: LifecycleTrigger; plan: LifecycleMaintenancePlan }
  | { status: 'conflict'; trigger: LifecycleTrigger; reason: 'claim_conflict'; action: LifecyclePlannedAction; claim: LifecycleActionClaimRecord; plan: LifecycleMaintenancePlan }
  | { status: 'completed'; trigger: LifecycleTrigger; action: LifecyclePlannedAction; claim: LifecycleActionClaimRecord; plan: LifecycleMaintenancePlan }
  | { status: 'failed' | 'uncertain'; trigger: LifecycleTrigger; action: LifecyclePlannedAction; claim: LifecycleActionClaimRecord; error: string; plan: LifecycleMaintenancePlan }
  | { status: 'error'; trigger: LifecycleTrigger; error: string };

const cmpPath = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
const normSlash = (p: string): string => normalizeWinPath(p).replace(/\\/g, '/').replace(/\/+$/, '');
const repoGuardKey = (repoRoot: string): string => cmpPath(path.resolve(normalizeWinPath(repoRoot)));
const isErrno = (err: unknown, ...codes: string[]): boolean => { const c = (err as NodeJS.ErrnoException | null)?.code; return typeof c === 'string' && codes.includes(c); };
const mapPidProbe = (res: boolean | null): EvidenceState => (res === true ? 'confirmed' : res === false ? 'absent' : 'unknown');
const defaultRunGit: GitProbeFn = (repoRoot, args) => runChildProcess({ command: 'git', args, cwd: normalizeWinPath(repoRoot), timeoutMs: GIT_PROBE_TIMEOUT_MS });

function collectRepoRootCandidates(root: string): string[] {
  const out = [normSlash(root)];
  for (const fn of [fs.realpathSync.native, fs.realpathSync]) {
    try { const real = normSlash(fn(root)); if (!out.includes(real)) out.push(real); } catch { /* ignore */ }
  }
  return out;
}

function parsePorcelainWorktreePaths(porcelain: string): Set<string> {
  const paths = new Set<string>();
  for (const line of porcelain.split(/\r?\n/)) {
    if (!line.startsWith('worktree ')) continue;
    const raw = line.slice('worktree '.length).trim();
    if (raw) paths.add(cmpPath(normSlash(raw)));
  }
  return paths;
}

function parseLocalBranchNames(output: string): Set<string> {
  const branches = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    const clean = line.replace(/^[*+\s]+/, '').trim();
    if (clean) branches.add(clean);
  }
  return branches;
}

function extractTaskWorkerRef(db: StateDbHandle, status: ActiveTaskStatus): string | null {
  const cached = parseTaskWorkerCacheValue(db.getCache(`${TASK_WORKER_CACHE_PREFIX}${status.slug}`));
  if (cached) return cached;
  const match = /\bpid:(\d+)\b/i.exec(status.note);
  return match ? `pid:${match[1]}` : null;
}

/** Registers the active worker PID (`pid:<pid>`) for `slug` in SQLite runtime cache. */
export function registerTaskWorkerPid(repoRoot: string, slug: string, pid: number = process.pid): string {
  const root = normalizeWinPath(repoRoot);
  const safeSlug = assertSafeSlug(slug);
  const ref = `pid:${pid}`;
  if (parsePidWorkerRef(ref) === null) {
    throw new Error(`Invalid worker PID: ${String(pid)} (expected positive safe int32).`);
  }
  withStateDb(root, (db) => {
    db.setCache(`${TASK_WORKER_CACHE_PREFIX}${safeSlug}`, ref);
  });
  return ref;
}

/** Reads the registered numeric worker PID for `slug` from SQLite runtime cache, or `null`. */
export function readTaskWorkerPid(repoRoot: string, slug: string): number | null {
  const root = normalizeWinPath(repoRoot);
  const safeSlug = assertSafeSlug(slug);
  if (!fs.existsSync(getStateDbPath(root))) return null;
  const raw = withStateDb(root, (db) => db.getCache(`${TASK_WORKER_CACHE_PREFIX}${safeSlug}`), { readonly: true });
  return parsePidWorkerRef(parseTaskWorkerCacheValue(raw));
}

/** Deletes `task_worker:<slug>` only if `expectedPid` matches the stored PID (or is omitted). */
export function clearTaskWorkerPid(repoRoot: string, slug: string, expectedPid?: number): boolean {
  const root = normalizeWinPath(repoRoot);
  const safeSlug = assertSafeSlug(slug);
  if (!fs.existsSync(getStateDbPath(root))) return false;
  if (expectedPid !== undefined && parsePidWorkerRef(`pid:${expectedPid}`) === null) return false;
  const key = `${TASK_WORKER_CACHE_PREFIX}${safeSlug}`;
  return withStateDb(root, (db) => db.runInTransaction(() => {
    const raw = db.getCache(key);
    if (raw === null) return false;
    if (expectedPid !== undefined) {
      const storedPid = parsePidWorkerRef(parseTaskWorkerCacheValue(raw));
      if (storedPid !== expectedPid) return false;
    }
    return db.deleteCache(key);
  }));
}

export interface AbortTaskOptions {
  reason?: string;
  now?: string;
  terminateWorker?: typeof terminateWorkerProcessTree;
  probePidAlive?: PidAliveProbeFn;
}

export interface AbortTaskResult {
  slug: string;
  reason: string;
  terminations: TerminateWorkerResult[];
  clearedWorkerCache: boolean;
  cancelledSessions: OrchestratorSessionRecord[];
  updatedOrchestratorItems: OrchestratorItemRecord[];
  taskStatus: ActiveTaskStatus | null;
  previousPhase: TaskPhase | null;
  nextPhase: TaskPhase | null;
  overviewPath: string;
}

const RUNNING_ORCH_STAGES = new Set<OrchestratorStage>(['DESIGNING', 'IMPLEMENTING', 'MERGING']);

/** Halts active workers for `slug`, cancels running orchestrator sessions, and resets task status without removing the worktree. */
export async function abortTaskExecution(
  repoRoot: string,
  slug: string,
  opts?: AbortTaskOptions,
): Promise<AbortTaskResult> {
  const root = normalizeWinPath(repoRoot);
  const safeSlug = assertSafeSlug(slug);
  const reasonText = opts?.reason?.trim() || 'Aborted by user';
  const now = opts?.now ?? new Date().toISOString();
  const cacheKey = `${TASK_WORKER_CACHE_PREFIX}${safeSlug}`;

  const refs: string[] = [];
  const seenRefs = new Set<string>();
  const pushRef = (ref: string | null | undefined): void => {
    const trimmed = ref?.trim();
    if (!trimmed || seenRefs.has(trimmed)) return;
    seenRefs.add(trimmed);
    refs.push(trimmed);
  };

  if (fs.existsSync(getStateDbPath(root))) {
    withStateDb(root, (db) => {
      const st = db.getTaskStatus(safeSlug);
      if (st) {
        pushRef(extractTaskWorkerRef(db, st));
      } else {
        pushRef(parseTaskWorkerCacheValue(db.getCache(cacheKey)));
      }
      for (const s of db.listOrchestratorSessions({ status: 'RUNNING' })) {
        if (s.slug === safeSlug) pushRef(s.workerRef);
      }
    }, { readonly: true });
  } else if (hasTaskStatusMirror(root, safeSlug)) {
    const mirror = readTaskStatus(root, safeSlug, true);
    const match = mirror ? /\bpid:(\d+)\b/i.exec(mirror.note) : null;
    if (match) pushRef(`pid:${match[1]}`);
  }

  const terminateFn = opts?.terminateWorker ?? terminateWorkerProcessTree;
  const terminations: TerminateWorkerResult[] = [];
  for (const ref of refs) {
    terminations.push(await terminateFn(ref, opts?.probePidAlive ? { probePidAlive: opts.probePidAlive } : undefined));
  }

  const abortedNote = `Aborted: ${reasonText}`;
  const dbOutcome = withStateDb(root, (db) => db.runInTransaction(() => {
    if (hasTaskStatusMirror(root, safeSlug)) {
      db.seedLegacyState({ includeStatusJson: true });
    }
    const clearedWorkerCache = db.deleteCache(cacheKey);
    const cancelledSessions: OrchestratorSessionRecord[] = [];
    const cancelledLaneByItemId = new Map<string, OrchestratorSessionRecord['lane']>();
    for (const s of db.listOrchestratorSessions({ status: 'RUNNING' })) {
      if (s.slug !== safeSlug) continue;
      const cancelled: OrchestratorSessionRecord = { ...s, status: 'CANCELLED', endedAt: now, note: reasonText };
      db.upsertOrchestratorSession(cancelled);
      cancelledSessions.push(cancelled);
      cancelledLaneByItemId.set(s.itemId, s.lane);
    }

    const updatedOrchestratorItems: OrchestratorItemRecord[] = [];
    const updatedItemIds = new Set<string>();
    const candidateItems = new Map<string, OrchestratorItemRecord>();
    for (const itemId of cancelledLaneByItemId.keys()) {
      const it = db.getOrchestratorItem(itemId);
      if (it) candidateItems.set(it.id, it);
    }
    for (const it of db.listOrchestratorItems({ slug: safeSlug, includeTerminal: false })) {
      candidateItems.set(it.id, it);
    }
    for (const item of candidateItems.values()) {
      if (!RUNNING_ORCH_STAGES.has(item.stage)) continue;
      const lane = cancelledLaneByItemId.get(item.id);
      const nextStage: OrchestratorStage = item.stage === 'IMPLEMENTING' || lane === 'impl' ? 'VERIFY_FAILED' : 'BLOCKED';
      const updatedItem: OrchestratorItemRecord = {
        ...item,
        stage: nextStage,
        activeSessionId: null,
        blockedReason: abortedNote,
        updatedAt: now,
      };
      db.upsertOrchestratorItem(updatedItem);
      if (!updatedItemIds.has(updatedItem.id)) {
        updatedItemIds.add(updatedItem.id);
        updatedOrchestratorItems.push(updatedItem);
      }
    }

    const st = db.getTaskStatus(safeSlug);
    const termDetail = terminations.length > 0
      ? terminations.map((t) => `${t.workerRef ?? 'null'}:${t.outcome}`).join(',')
      : 'none';
    let updatedTaskStatus: ActiveTaskStatus | null = null;
    let previousPhase: TaskPhase | null = null;
    let nextPhase: TaskPhase | null = null;
    if (st) {
      previousPhase = st.phase;
      nextPhase = st.phase === 'WORKER_RUNNING' ? 'VERIFY_FAILED' : st.phase === 'REVIEW_RUNNING' ? 'REVIEW_ACTION_NEEDED' : st.phase;
      const eventDetail = `${previousPhase} -> ${nextPhase} reason=${reasonText} workers=[${termDetail}] cancelledSessions=${cancelledSessions.length}`;
      updatedTaskStatus = { ...st, phase: nextPhase, note: abortedNote, updatedAt: now };
      db.upsertTaskStatus(updatedTaskStatus, { eventType: 'task_abort', phase: nextPhase, detail: eventDetail, timestamp: now });
    } else {
      const eventDetail = `reason=${reasonText} workers=[${termDetail}] cancelledSessions=${cancelledSessions.length}`;
      db.appendTaskEvent({ slug: safeSlug, eventType: 'task_abort', detail: eventDetail, timestamp: now });
    }

    return { clearedWorkerCache, cancelledSessions, updatedOrchestratorItems, updatedTaskStatus, previousPhase, nextPhase };
  }));

  if (dbOutcome.updatedTaskStatus) {
    syncTaskStatusMirrorIfPresent(root, dbOutcome.updatedTaskStatus);
  }
  const overviewPath = writeOverviewSnapshot(root);

  return {
    slug: safeSlug,
    reason: reasonText,
    terminations,
    clearedWorkerCache: dbOutcome.clearedWorkerCache,
    cancelledSessions: dbOutcome.cancelledSessions,
    updatedOrchestratorItems: dbOutcome.updatedOrchestratorItems,
    taskStatus: dbOutcome.updatedTaskStatus,
    previousPhase: dbOutcome.previousPhase,
    nextPhase: dbOutcome.nextPhase,
    overviewPath,
  };
}

function isEvalCacheValueExpiredOrInvalid(rawValue: string, ttlHours: number, nowMs: number): boolean {
  try {
    const p: unknown = JSON.parse(rawValue);
    if (!isPlainObject(p) || p['schemaVersion'] !== EVAL_CACHE_SCHEMA_VERSION) return true;
    if (p['kind'] !== 'e2e' && p['kind'] !== 'blind' && p['kind'] !== 'semantic-contract') return true;
    if (typeof p['cacheKey'] !== 'string' || !p['cacheKey'] || typeof p['createdAt'] !== 'string') return true;
    const createdMs = Date.parse(p['createdAt']);
    if (!Number.isFinite(createdMs) || typeof p['hitCount'] !== 'number' || !Number.isFinite(p['hitCount'])) return true;
    if (!('payload' in p) || !isCacheableEvalPayload(p['payload'])) return true;
    return nowMs - createdMs > ttlHours * MS_PER_HOUR;
  } catch { return true; }
}

function probeRealpathContained(baseDir: string, entryPath: string, name: string, dirKind: 'worktrees' | 'reverify'): EvidenceState {
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || name.includes('\0')) return 'absent';
  if (dirKind === 'worktrees' && !SAFE_SLUG_PATTERN.test(name)) return 'absent';
  let st: fs.Stats;
  try { st = fs.lstatSync(entryPath); } catch { return 'unknown'; }
  if (st.isSymbolicLink() || !st.isDirectory()) return 'absent';
  let realBaseCmp: string, realEntryCmp: string;
  try {
    realBaseCmp = cmpPath(normalizeWinPath(fs.realpathSync(baseDir)));
    realEntryCmp = cmpPath(normalizeWinPath(fs.realpathSync(entryPath)));
  } catch { return 'unknown'; }
  const prefix = realBaseCmp.endsWith(path.sep) ? realBaseCmp : `${realBaseCmp}${path.sep}`;
  return realEntryCmp !== realBaseCmp && realEntryCmp.startsWith(prefix) ? 'confirmed' : 'absent';
}

function probeOptionalPath(target: string): EvidenceState {
  try { fs.lstatSync(target); return 'confirmed'; }
  catch (err: unknown) { return isErrno(err, 'ENOENT', 'ENOTDIR') ? 'absent' : 'unknown'; }
}

const probeLegacyStatusFile = (root: string, slug: string): EvidenceState =>
  SAFE_SLUG_PATTERN.test(slug) ? probeOptionalPath(path.join(root, '.crucible-runtime', 'status', `${slug}.json`)) : 'absent';

function isDirEntryRegistered(
  entryPath: string, name: string, dirKind: 'worktrees' | 'reverify',
  registeredSlugs: Set<string>, registeredPaths: Set<string>,
): boolean {
  if (dirKind === 'worktrees' && registeredSlugs.has(name)) return true;
  if (registeredPaths.has(cmpPath(normSlash(entryPath)))) return true;
  for (const fn of [fs.realpathSync.native, fs.realpathSync]) {
    try { if (registeredPaths.has(cmpPath(normSlash(fn(entryPath))))) return true; } catch { /* ignore */ }
  }
  return false;
}

const matchesReverifySlug = (dirKind: 'worktrees' | 'reverify', targetRef: string, slug: string): boolean =>
  targetRef === slug || (dirKind === 'reverify' && targetRef.startsWith(`${slug}-`));

/** Probes git, filesystem, PID liveness, SQLite state, and claims using strict tri-state evidence semantics. */
export async function probeLifecycleObservation(repoRoot: string, opts?: ProbeLifecycleOptions): Promise<LifecycleObservation> {
  const root = normalizeWinPath(repoRoot), trigger: LifecycleTrigger = opts?.trigger ?? 'orchestrate';
  const now = opts?.now ?? new Date().toISOString(), nowMs = Date.parse(now);
  const runGit = opts?.runGit ?? defaultRunGit, probePid = opts?.probePidAlive ?? checkPidWorkerAlive;
  const evalCfg = resolveEvalCacheConfig(opts?.evalCacheConfig);

  const [wtRes, brRes] = await Promise.all([
    runGit(root, ['worktree', 'list', '--porcelain']).catch(() => null),
    runGit(root, ['branch', '--list']).catch(() => null),
  ]);
  const gitWorktreesState: EvidenceState = wtRes && wtRes.exitCode === 0 ? 'confirmed' : 'unknown';
  const gitBranchesState: EvidenceState = brRes && brRes.exitCode === 0 ? 'confirmed' : 'unknown';
  const registeredSlugs = new Set(gitWorktreesState === 'confirmed' ? parseRegisteredWorktreeSlugs(wtRes!.stdout, collectRepoRootCandidates(root)) : []);
  const registeredPaths = gitWorktreesState === 'confirmed' ? parsePorcelainWorktreePaths(wtRes!.stdout) : new Set<string>();
  const localBranches = gitBranchesState === 'confirmed' ? parseLocalBranchNames(brRes!.stdout) : new Set<string>();

  let stateDbState: EvidenceState = 'absent', evalCacheState: EvidenceState = Number.isFinite(nowMs) ? 'absent' : 'unknown';
  let runningSessions: OrchestratorSessionRecord[] = [], taskStatuses: ActiveTaskStatus[] = [], existingClaims: LifecycleActionClaimRecord[] = [];
  const deadSessionCandidates: LifecycleDeadSessionCandidate[] = [], expiredEvalCacheKeys: string[] = [];
  const sessionAliveById = new Map<string, EvidenceState>();

  if (fs.existsSync(getStateDbPath(root))) {
    try {
      withStateDb(root, (db) => {
        runningSessions = db.listOrchestratorSessions({ status: 'RUNNING' });
        taskStatuses = db.listTaskStatuses();
        existingClaims = db.listLifecycleActionClaims();
        const runningSlugs = new Set<string>();
        for (const s of runningSessions) {
          runningSlugs.add(s.slug);
          const workerAlive = mapPidProbe(probePid(s.workerRef));
          sessionAliveById.set(s.id, workerAlive);
          deadSessionCandidates.push({ source: 'orchestrator-session', actionKey: `reconcile-dead-session:orch:${s.id}`, targetRef: s.slug, sessionId: s.id, workerRef: s.workerRef, workerAlive });
        }
        for (const st of taskStatuses) {
          if (runningSlugs.has(st.slug) || (st.phase !== 'WORKER_RUNNING' && st.phase !== 'REVIEW_RUNNING')) continue;
          const workerRef = extractTaskWorkerRef(db, st);
          deadSessionCandidates.push({ source: 'standalone-task-status', actionKey: `reconcile-dead-session:task:${st.slug}`, targetRef: st.slug, phase: st.phase, workerRef, workerAlive: mapPidProbe(probePid(workerRef)) });
        }
        if (Number.isFinite(nowMs)) {
          for (const row of db.listCacheByPrefix(EVAL_CACHE_KEY_PREFIX)) {
            if (isEvalCacheValueExpiredOrInvalid(row.value, evalCfg.ttlHours, nowMs)) expiredEvalCacheKeys.push(row.key);
          }
          evalCacheState = 'confirmed';
        } else { evalCacheState = 'unknown'; }
      }, { readonly: true });
      stateDbState = 'confirmed';
    } catch { stateDbState = 'unknown'; evalCacheState = 'unknown'; }
  }

  const taskStatusSlugs = new Set(taskStatuses.map((s) => s.slug));
  const blindRunningSlugs = taskStatuses.filter((s) => s.phase === 'REVIEW_RUNNING').map((s) => s.slug);
  const orphanWorktreeCandidates: LifecycleOrphanWorktreeCandidate[] = [];

  const scanDir = (dirKind: 'worktrees' | 'reverify'): EvidenceState => {
    const baseDir = path.join(root, '.crucible-runtime', dirKind);
    let entries: string[];
    try { entries = fs.readdirSync(baseDir).sort(); }
    catch (err: unknown) { return isErrno(err, 'ENOENT', 'ENOTDIR') ? 'absent' : 'unknown'; }
    for (const name of entries) {
      const worktreePath = path.join(baseDir, name);
      const realpathContained = probeRealpathContained(baseDir, worktreePath, name, dirKind);
      const dotGitPresent = realpathContained === 'confirmed' ? probeOptionalPath(path.join(worktreePath, '.git')) : realpathContained === 'unknown' ? 'unknown' : 'absent';
      const gitRegistered: EvidenceState = gitWorktreesState !== 'confirmed' ? 'unknown' : isDirEntryRegistered(worktreePath, name, dirKind, registeredSlugs, registeredPaths) ? 'confirmed' : 'absent';
      const branchExists: EvidenceState = gitBranchesState !== 'confirmed' ? 'unknown' : dirKind === 'reverify' ? 'absent' : localBranches.has(`crucible/${name}`) ? 'confirmed' : 'absent';
      const matched = stateDbState === 'unknown' ? [] : runningSessions.filter((s) => matchesReverifySlug(dirKind, name, s.slug));
      const hasLiveSession: EvidenceState = stateDbState === 'unknown' ? 'unknown' : matched.length === 0 ? 'absent' : matched.some((s) => sessionAliveById.get(s.id) === 'unknown') ? 'unknown' : 'confirmed';
      const hasTaskStatus: EvidenceState = stateDbState === 'unknown'
        ? 'unknown'
        : (taskStatusSlugs.has(name) || (dirKind === 'reverify' && blindRunningSlugs.some((sl) => name.startsWith(`${sl}-`)))) ? 'confirmed' : probeLegacyStatusFile(root, name);
      orphanWorktreeCandidates.push({ dirKind, actionKey: `cleanup-orphan-worktree:${dirKind}:${name}`, targetRef: name, worktreePath, realpathContained, dotGitPresent, gitRegistered, branchExists, hasLiveSession, hasTaskStatus });
    }
    return 'confirmed';
  };

  const worktreesDirState = scanDir('worktrees'), reverifyDirState = scanDir('reverify');
  deadSessionCandidates.sort((a, b) => a.actionKey.localeCompare(b.actionKey));
  orphanWorktreeCandidates.sort((a, b) => a.actionKey.localeCompare(b.actionKey));
  expiredEvalCacheKeys.sort();
  return {
    repoRoot: root, trigger, ...(opts?.originSlug ? { originSlug: opts.originSlug } : {}), now,
    gitWorktreesState, gitBranchesState, worktreesDirState, reverifyDirState, stateDbState, evalCacheState,
    deadSessionCandidates, orphanWorktreeCandidates, expiredEvalCacheKeys, existingClaims,
  };
}

/** Pure zero-IO fail-closed decision engine selecting at most one Tier-0 maintenance action. */
export function decideLifecycleMaintenance(observation: LifecycleObservation, policy?: LifecycleMaintenancePolicy): LifecycleMaintenancePlan {
  const rawCooldown = policy?.cooldownMs ?? DEFAULT_LIFECYCLE_COOLDOWN_MS;
  const cooldownMs = Number.isFinite(rawCooldown) && rawCooldown >= 0 ? rawCooldown : DEFAULT_LIFECYCLE_COOLDOWN_MS;
  const nowMs = Date.parse(observation.now);
  const uncertainClaims = observation.existingClaims
    .filter((c) => c.status === 'CLAIMED' || c.status === 'UNCERTAIN')
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.claimId.localeCompare(b.claimId));
  const blockedActionKeys = new Set(uncertainClaims.map((c) => c.actionKey));
  const latestFailedMs = new Map<string, number>();
  for (const c of observation.existingClaims) {
    if (c.status !== 'FAILED') continue;
    const ts = Date.parse(c.completedAt ?? c.updatedAt);
    if (!Number.isFinite(ts)) continue;
    const prev = latestFailedMs.get(c.actionKey);
    if (prev === undefined || ts > prev) latestFailedMs.set(c.actionKey, ts);
  }
  const inCooldown = (actionKey: string): boolean => {
    const last = latestFailedMs.get(actionKey);
    return last !== undefined && Number.isFinite(nowMs) && cooldownMs > 0 && nowMs - last < cooldownMs;
  };

  let selectedAction: LifecyclePlannedAction | null = null;
  const skippedReasons: LifecycleSkippedReason[] = [];
  let skippedUnknownCount = 0;
  const skip = (actionKey: string, actionKind: LifecycleTier0ActionKind, targetRef: string, reason: string): void => {
    skippedReasons.push({ actionKey, actionKind, targetRef, reason });
    if (reason === 'unknown_evidence_fail_closed') skippedUnknownCount += 1;
  };

  for (const [label, state, kind, targetRef] of [
    ['probe:worktrees-dir', observation.worktreesDirState, 'cleanup-orphan-worktree', 'worktrees'],
    ['probe:reverify-dir', observation.reverifyDirState, 'cleanup-orphan-worktree', 'reverify'],
    ['probe:git-worktrees', observation.gitWorktreesState, 'cleanup-orphan-worktree', 'git'],
    ['probe:git-branches', observation.gitBranchesState, 'cleanup-orphan-worktree', 'git'],
    ['probe:state-db', observation.stateDbState, 'reconcile-dead-session', 'state-db'],
    ['probe:eval-cache', observation.evalCacheState, 'prune-expired-eval-cache', 'eval-cache'],
  ] as const) {
    if (state === 'unknown') skip(label, kind, targetRef, 'unknown_evidence_fail_closed');
  }

  for (const cand of observation.deadSessionCandidates) {
    if (blockedActionKeys.has(cand.actionKey)) { skip(cand.actionKey, 'reconcile-dead-session', cand.targetRef, 'blocked_by_uncertain_claim'); continue; }
    if (cand.workerAlive === 'unknown') { skip(cand.actionKey, 'reconcile-dead-session', cand.targetRef, 'unknown_evidence_fail_closed'); continue; }
    if (cand.workerAlive === 'confirmed') { skip(cand.actionKey, 'reconcile-dead-session', cand.targetRef, 'worker_alive'); continue; }
    if (inCooldown(cand.actionKey)) { skip(cand.actionKey, 'reconcile-dead-session', cand.targetRef, 'cooldown_active'); continue; }
    if (selectedAction) { skip(cand.actionKey, 'reconcile-dead-session', cand.targetRef, 'single_action_budget_reached'); continue; }
    selectedAction = {
      kind: 'reconcile-dead-session', actionKey: cand.actionKey, targetRef: cand.targetRef, source: cand.source,
      ...(cand.sessionId ? { sessionId: cand.sessionId } : {}), ...(cand.phase ? { phase: cand.phase } : {}),
      workerRef: cand.workerRef, evidence: { source: cand.source, workerRef: cand.workerRef, workerAlive: cand.workerAlive },
    };
  }

  for (const cand of observation.orphanWorktreeCandidates) {
    if (observation.originSlug && matchesReverifySlug(cand.dirKind, cand.targetRef, observation.originSlug)) { skip(cand.actionKey, 'cleanup-orphan-worktree', cand.targetRef, 'origin_slug_protected'); continue; }
    if (blockedActionKeys.has(cand.actionKey)) { skip(cand.actionKey, 'cleanup-orphan-worktree', cand.targetRef, 'blocked_by_uncertain_claim'); continue; }
    const states = [cand.realpathContained, cand.dotGitPresent, cand.gitRegistered, cand.branchExists, cand.hasLiveSession, cand.hasTaskStatus];
    if (states.includes('unknown')) { skip(cand.actionKey, 'cleanup-orphan-worktree', cand.targetRef, 'unknown_evidence_fail_closed'); continue; }
    const blocker = cand.realpathContained !== 'confirmed' ? 'not_contained' : cand.dotGitPresent !== 'absent' ? 'dot_git_present'
      : cand.gitRegistered !== 'absent' ? 'git_registered' : cand.branchExists !== 'absent' ? 'branch_exists'
        : cand.hasLiveSession !== 'absent' ? 'live_session_present' : cand.hasTaskStatus !== 'absent' ? 'task_status_present' : null;
    if (blocker) { skip(cand.actionKey, 'cleanup-orphan-worktree', cand.targetRef, blocker); continue; }
    if (inCooldown(cand.actionKey)) { skip(cand.actionKey, 'cleanup-orphan-worktree', cand.targetRef, 'cooldown_active'); continue; }
    if (selectedAction) { skip(cand.actionKey, 'cleanup-orphan-worktree', cand.targetRef, 'single_action_budget_reached'); continue; }
    selectedAction = {
      kind: 'cleanup-orphan-worktree', actionKey: cand.actionKey, targetRef: cand.targetRef, dirKind: cand.dirKind, worktreePath: cand.worktreePath,
      evidence: { dirKind: cand.dirKind, realpathContained: cand.realpathContained, dotGitPresent: cand.dotGitPresent, gitRegistered: cand.gitRegistered, branchExists: cand.branchExists, hasLiveSession: cand.hasLiveSession, hasTaskStatus: cand.hasTaskStatus },
    };
  }

  if (observation.evalCacheState === 'confirmed' && observation.expiredEvalCacheKeys.length > 0) {
    const actionKey = 'prune-expired-eval-cache';
    if (blockedActionKeys.has(actionKey)) skip(actionKey, 'prune-expired-eval-cache', 'eval-cache', 'blocked_by_uncertain_claim');
    else if (inCooldown(actionKey)) skip(actionKey, 'prune-expired-eval-cache', 'eval-cache', 'cooldown_active');
    else if (selectedAction) skip(actionKey, 'prune-expired-eval-cache', 'eval-cache', 'single_action_budget_reached');
    else selectedAction = { kind: 'prune-expired-eval-cache', actionKey, targetRef: 'eval-cache', keys: [...observation.expiredEvalCacheKeys], evidence: { expiredCount: observation.expiredEvalCacheKeys.length } };
  }
  return { selectedAction, skippedReasons, uncertainClaims, skippedUnknownCount };
}

function persistLifecycleAlerts(root: string, trigger: LifecycleTrigger, now: string, skippedUnknownCount: number, lastAction: LifecycleAlertsSummary['lastAction']): void {
  try {
    withStateDb(root, (db) => {
      const uncertain = db.listLifecycleActionClaims()
        .filter((c) => c.status === 'CLAIMED' || c.status === 'UNCERTAIN')
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.claimId.localeCompare(b.claimId));
      const summary: LifecycleAlertsSummary = {
        updatedAt: now, trigger, uncertainClaimCount: uncertain.length,
        uncertainClaims: uncertain.slice(0, 20).map((c) => ({ claimId: c.claimId, actionKey: c.actionKey, actionKind: c.actionKind, targetRef: c.targetRef, status: c.status, detail: c.detail, updatedAt: c.updatedAt })),
        skippedUnknownCount, lastAction,
      };
      db.setCache(LIFECYCLE_ALERTS_CACHE_KEY, JSON.stringify(summary), now);
    });
  } catch { /* fail-safe: alert projection must never crash calling lifecycle op */ }
}

/** Runs at most one non-recursive, claim-guarded Tier-0 lifecycle maintenance action. */
export async function runLifecycleMaintenanceHook(params: RunLifecycleMaintenanceParams): Promise<LifecycleMaintenanceOutcome> {
  const root = normalizeWinPath(params.repoRoot), guardKey = repoGuardKey(root);
  if (activeMaintenanceRepos.has(guardKey)) return { status: 'skipped', trigger: params.trigger, reason: 'reentrant' };
  activeMaintenanceRepos.add(guardKey);

  const now = params.now ?? new Date().toISOString();
  const evalCacheConfig = params.evalCacheConfig ?? params.config?.evalCache ?? (() => { try { return loadConfig(root).evalCache; } catch { return undefined; } })();
  const runGit = params.runGit ?? defaultRunGit, probePid = params.probePidAlive ?? checkPidWorkerAlive;
  try {
    const observation = await probeLifecycleObservation(root, {
      trigger: params.trigger, now, ...(params.originSlug ? { originSlug: params.originSlug } : {}),
      ...(evalCacheConfig ? { evalCacheConfig } : {}), runGit, probePidAlive: probePid,
    });
    const plan = decideLifecycleMaintenance(observation, params.policy);
    const action = plan.selectedAction;
    if (!action) { persistLifecycleAlerts(root, params.trigger, now, plan.skippedUnknownCount, null); return { status: 'noop', trigger: params.trigger, plan }; }

    const claimRes = withStateDb(root, (db) => db.claimLifecycleAction({
      actionKey: action.actionKey, actionKind: action.kind, targetRef: action.targetRef, triggerSource: params.trigger, evidenceJson: JSON.stringify(action.evidence), now,
    }));
    if (!claimRes.claimed) {
      persistLifecycleAlerts(root, params.trigger, now, plan.skippedUnknownCount, { actionKey: action.actionKey, actionKind: action.kind, targetRef: action.targetRef, status: 'CONFLICT', detail: claimRes.conflict.claimId });
      return { status: 'conflict', trigger: params.trigger, reason: 'claim_conflict', action, claim: claimRes.conflict, plan };
    }

    let claim = claimRes.claim, mutationStarted = false;
    try {
      let detail = '';
      if (action.kind === 'cleanup-orphan-worktree') {
        if (!params.withRepoLock || !params.removeWorktreeSafely) throw new Error('Missing withRepoLock or removeWorktreeSafely callback for orphan worktree cleanup.');
        const removeFn = params.removeWorktreeSafely;
        detail = await params.withRepoLock(root, async () => {
          const baseDir = path.join(root, '.crucible-runtime', action.dirKind);
          if (probeRealpathContained(baseDir, action.worktreePath, action.targetRef, action.dirKind) !== 'confirmed') throw new Error(`Re-verify failed: containment check failed for "${action.targetRef}".`);
          if (probeOptionalPath(path.join(action.worktreePath, '.git')) !== 'absent') throw new Error(`Re-verify failed: .git present or unknown for "${action.targetRef}".`);
          const [wtRes, brRes] = await Promise.all([runGit(root, ['worktree', 'list', '--porcelain']), runGit(root, ['branch', '--list'])]);
          if (wtRes.exitCode !== 0 || brRes.exitCode !== 0) throw new Error('Re-verify failed: git worktree/branch probe failed.');
          const regSlugs = new Set(parseRegisteredWorktreeSlugs(wtRes.stdout, collectRepoRootCandidates(root)));
          if (isDirEntryRegistered(action.worktreePath, action.targetRef, action.dirKind, regSlugs, parsePorcelainWorktreePaths(wtRes.stdout))) throw new Error(`Re-verify failed: "${action.targetRef}" is registered in git worktree list.`);
          if (action.dirKind === 'worktrees' && parseLocalBranchNames(brRes.stdout).has(`crucible/${action.targetRef}`)) throw new Error(`Re-verify failed: branch "crucible/${action.targetRef}" exists.`);
          if (probeLegacyStatusFile(root, action.targetRef) !== 'absent') throw new Error(`Re-verify failed: legacy status file present or unknown for "${action.targetRef}".`);
          if (fs.existsSync(getStateDbPath(root))) {
            withStateDb(root, (db) => {
              if (db.listOrchestratorSessions({ status: 'RUNNING' }).some((s) => matchesReverifySlug(action.dirKind, action.targetRef, s.slug))) throw new Error(`Re-verify failed: active orchestrator session exists for "${action.targetRef}".`);
              const statuses = db.listTaskStatuses();
              if (statuses.some((st) => st.slug === action.targetRef || (action.dirKind === 'reverify' && st.phase === 'REVIEW_RUNNING' && action.targetRef.startsWith(`${st.slug}-`)))) throw new Error(`Re-verify failed: task_status exists for "${action.targetRef}".`);
            }, { readonly: true });
          }
          mutationStarted = true;
          await removeFn(root, action.worktreePath);
          return `Removed orphan ${action.dirKind}/${action.targetRef}`;
        });
      } else if (action.kind === 'reconcile-dead-session') {
        if (action.source === 'orchestrator-session' && action.sessionId) {
          const session = withStateDb(root, (db) => db.getOrchestratorSession(action.sessionId!), { readonly: true });
          if (!session || session.status !== 'RUNNING') throw new Error(`Re-verify failed: session "${action.sessionId}" is no longer RUNNING.`);
          if (probePid(session.workerRef) !== false) throw new Error(`Re-verify failed: worker "${session.workerRef}" is not confirmed dead.`);
          mutationStarted = true;
          const res = reconcileStaleOrchestratorSessions(root, { deadOnly: true, sessionId: session.id, now, isWorkerAlive: (ref) => probePid(ref) !== false });
          detail = `Reconciled ${res.reconciled.length} dead orchestrator session(s)`;
        } else {
          detail = withStateDb(root, (db) => db.runInTransaction(() => {
            const st = db.getTaskStatus(action.targetRef);
            if (!st || (st.phase !== 'WORKER_RUNNING' && st.phase !== 'REVIEW_RUNNING') || (action.phase && st.phase !== action.phase)) throw new Error(`Re-verify failed: task_status "${action.targetRef}" changed phase.`);
            if (db.listOrchestratorSessions({ status: 'RUNNING' }).some((s) => s.slug === action.targetRef)) throw new Error(`Re-verify failed: active orchestrator session owns "${action.targetRef}".`);
            const workerRef = extractTaskWorkerRef(db, st);
            if (probePid(workerRef) !== false) throw new Error(`Re-verify failed: worker "${workerRef}" is not confirmed dead.`);
            mutationStarted = true;
            const nextPhase = st.phase === 'WORKER_RUNNING' ? 'VERIFY_FAILED' : 'REVIEW_ACTION_NEEDED';
            db.upsertTaskStatus({ ...st, phase: nextPhase, ...(nextPhase === 'VERIFY_FAILED' ? { lastExitReason: 'crash' as const } : {}), note: `Reconciled dead worker (${workerRef ?? 'unknown'})`, updatedAt: now },
              { eventType: 'lifecycle_reconcile', phase: nextPhase, detail: `${st.phase} -> ${nextPhase} worker=${workerRef}`, timestamp: now });
            return `Reconciled standalone task_status ${action.targetRef} -> ${nextPhase}`;
          }));
        }
      } else {
        const evalCfg = resolveEvalCacheConfig(evalCacheConfig), nowMs = Date.parse(now);
        if (!Number.isFinite(nowMs)) throw new Error('Invalid timestamp for eval cache pruning.');
        const pruned = withStateDb(root, (db) => db.runInTransaction(() => {
          let count = 0;
          for (const key of action.keys) {
            const raw = db.getCache(key);
            if (raw === null || !isEvalCacheValueExpiredOrInvalid(raw, evalCfg.ttlHours, nowMs)) continue;
            mutationStarted = true;
            if (db.deleteCache(key)) count += 1;
          }
          return count;
        }));
        detail = `Pruned ${pruned} expired/invalid eval cache entr${pruned === 1 ? 'y' : 'ies'}`;
      }
      claim = withStateDb(root, (db) => db.finalizeLifecycleActionClaim(claim.claimId, 'COMPLETED', detail, now)) ?? claim;
      persistLifecycleAlerts(root, params.trigger, now, plan.skippedUnknownCount, { actionKey: action.actionKey, actionKind: action.kind, targetRef: action.targetRef, status: 'COMPLETED', detail });
      return { status: 'completed', trigger: params.trigger, action, claim, plan };
    } catch (err: unknown) {
      const error = err instanceof Error ? err.message : String(err), finalStatus = mutationStarted ? 'UNCERTAIN' : 'FAILED';
      try { claim = withStateDb(root, (db) => db.finalizeLifecycleActionClaim(claim.claimId, finalStatus, error, now)) ?? claim; } catch { /* retain original */ }
      persistLifecycleAlerts(root, params.trigger, now, plan.skippedUnknownCount, { actionKey: action.actionKey, actionKind: action.kind, targetRef: action.targetRef, status: finalStatus, detail: error });
      if (params.throwOnError) throw err;
      return { status: finalStatus === 'UNCERTAIN' ? 'uncertain' : 'failed', trigger: params.trigger, action, claim, error, plan };
    }
  } catch (err: unknown) {
    if (params.throwOnError) throw err;
    const error = err instanceof Error ? err.message : String(err);
    persistLifecycleAlerts(root, params.trigger, now, 1, null);
    return { status: 'error', trigger: params.trigger, error };
  } finally {
    activeMaintenanceRepos.delete(guardKey);
  }
}
