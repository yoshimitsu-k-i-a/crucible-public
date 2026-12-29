import { settleRetiredInTx } from '../../governance/protocol/retirement.js';
import { relayPdmControl } from '../../governance/protocol/pdm-relay.js';
import * as crypto from 'node:crypto';
import { assertSafeSlug, isPlainObject, normalizeWinPath, SAFE_SLUG_PATTERN } from '../../config.js';
import { resolveImplementationTargets, type ImplementationTarget } from './implementation-targets.js';
import { runChildProcess } from '../../execution/runners/process-runner.js';
import {
  settleStreamingBatchOnMemberRemovedInTx,
  withStateDb,
  type ExecutionSpanRecord,
  type OrchestratorGatePolicy,
  type OrchestratorItemRecord,
  type OrchestratorLane,
  type OrchestratorSessionRecord,
  type OrchestratorStage,
  type StateDbHandle,
} from '../../infrastructure/database/state-db.js';
import {
  hasTaskStatusMirror,
  removeTaskStatus,
  syncTaskStatusMirrorIfPresent,
  type ActiveTaskStatus,
} from '../../infrastructure/database/state-snapshot.js';
import type { TaskComplexity } from '../../types.js';

export const ORCHESTRATOR_SHARED_HOTSPOTS = [
  'package.json',
  'crucible.config.json',
  'src/types.ts',
  'src/cli.ts',
  'vscode-extension/package.json',
] as const;

export const DEFAULT_ORCHESTRATOR_LIMITS: Required<OrchestratorLimits> = {
  maxConcurrentDesign: Number.POSITIVE_INFINITY,
  maxConcurrentImpl: Number.POSITIVE_INFINITY,
  maxConcurrentReview: Number.POSITIVE_INFINITY,
  maxConcurrentMerge: 1,
  serial: false,
};

export const DEFAULT_MAX_AUTO_RECOVERIES = 2;
export const DEFAULT_MAX_AUTO_RETRY_DEAD = 2;
export const DEFAULT_DEATH_SPIRAL_MAX_FAILURES = 4;
export const DEFAULT_DEATH_SPIRAL_CONSECUTIVE_IDENTICAL = 3;

export interface DeathSpiralDetection {
  reason: 'total_failures' | 'consecutive_identical';
  totalFailures: number;
  consecutiveIdentical: number;
  normalizedError: string;
}

export interface PendingHumanDecisionSummary {
  terminalTargetsOnly?: boolean;
  guaranteesLost?: string;
  revision?: number;
  headSha?: string;
  id: string;
  workOrderId: string;
  affectedWorkOrders: string[];
  sourceChatId: string | null;
  reason: string;
  summary: string;
  options: string[];
  occurrenceCount: number;
  createdAt: string;
  updatedAt: string;
}

/** Normalizes a failure reason into a stable signature for death-spiral comparison. */
export function normalizeFailureSignature(reason: string | null | undefined): string {
  const raw = (reason ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!raw) return '';
  return raw
    .replace(/\b\d{4}-\d{2}-\d{2}t\d{2}:\d{2}:\d{2}(?:\.\d+)?z\b/g, '<ts>')
    .replace(/\b(?:alert|esc|hreq|hdec|sess|orch|b)[-_][a-z0-9_-]+\b/g, '<id>')
    .replace(/\b[0-9a-f]{7,40}\b/g, '<sha>')
    .slice(0, 200);
}

export type MergeFailureKind =
  | 'requalification'
  | 'rebase_conflict'
  | 'post_rebase_verify'
  | 'blind_required'
  | 'fatal';

const RECOVERABLE_MERGE_FAILURE_KINDS = new Set<MergeFailureKind>([
  'requalification',
  'rebase_conflict',
  'post_rebase_verify',
]);

/** Classifies a merge-lane failure message into a deterministic recovery category. */
export function classifyMergeFailure(reason: string | null | undefined): MergeFailureKind {
  const text = (reason ?? '').trim();
  if (!text) return 'fatal';
  if (/^Rebase failed /i.test(text)) return 'fatal';
  if (/Rebase conflict for "[^"]+" onto "[^"]+"/i.test(text)) return 'rebase_conflict';
  if (/Verification failed for "[^"]+" after rebasing onto "[^"]+"/i.test(text)) return 'post_rebase_verify';
  if (/['"]crucible blind\s+\S+/i.test(text)) return 'blind_required';
  if (
    /requires requalification of\b.+\bverification\b/i.test(text) ||
    /requires\b.+\bgate requalification\b/i.test(text)
  ) {
    return 'requalification';
  }
  return 'fatal';
}

export type ImplFailureKind =
  | 'recoverable'
  | 'harness_payload_truncation'
  | 'circuit_breaker'
  | 'spec_lint'
  | 'protected_paths_only'
  | 'protected_target_scope';

/** Classifies an impl-lane failure message into a deterministic recovery category. */
export function classifyImplFailure(reason: string | null | undefined): ImplFailureKind {
  const text = (reason ?? '').trim();
  if (!text) return 'recoverable';
  if (/\bDomain worker: packet too large\b/i.test(text) ||
      /AUDIT_PAYLOAD_TOO_LARGE|HARNESS_PAYLOAD_TRUNCATED|INPUT_TOO_LARGE|DOWNSTREAM_TRUNCATED|REQUIRED_DIFF_TRUNCATED|input_too_large|Input exceeds the maximum length|required-diff-truncated|payload-too-large|Harness payload\/truncation/i.test(text)) {
    return 'harness_payload_truncation';
  }
  if (/^Worker blocked:|^Domain write scope blocked implementation for "|\bDomain worker: no suitable files selected\b/i.test(text)) return 'protected_target_scope';
  if (/forge-resume circuit breaker tripped for "[^"]+"/i.test(text)) return 'circuit_breaker';
  if (/Spec lint failed for "[^"]+" \(\d+ error\(s\)\)/i.test(text)) return 'spec_lint';
  if (/Protected paths only \(.*\) were edited and reverted for "[^"]+"/i.test(text)) return 'protected_paths_only';
  if (/Protected Target Scope path\(s\) \(.*\) were edited and reverted for "[^"]+"/i.test(text)) return 'protected_target_scope';
  return 'recoverable';
}

const TERMINAL_STAGES = new Set<OrchestratorStage>(['MERGED', 'DISCARDED']);

export interface OrchestratorLimits {
  maxConcurrentDesign?: number;
  maxConcurrentImpl?: number;
  maxConcurrentReview?: number;
  maxConcurrentMerge?: number;
  serial?: boolean;
}
interface DispatchHolds {
  /** Temporarily excluded from pickup while post-completion processing is still active. */
  holdItemIds?: ReadonlySet<string>;
  holdBatchIds?: ReadonlySet<string>;
}
export interface ScopeConflictResult { conflicts: boolean; reasons: string[]; }
export interface PlannedDispatch {
  itemId: string; slug: string; lane: OrchestratorLane; priority: number; claimedScopes: string[];
}
export interface DeferredDispatch {
  itemId: string; slug: string; lane: OrchestratorLane; reason: string; details?: string[];
}
export interface OrchestratorActiveCounts { design: number; impl: number; review?: number; merge: number; }
export interface OrchestratorDispatchPlan {
  launchable: PlannedDispatch[]; deferred: DeferredDispatch[]; activeCounts: OrchestratorActiveCounts;
}
export interface SubmitOrchestratorRequestInput {
  slug: string; title: string; requestText?: string; sourceChatId?: string | null;
  complexity?: TaskComplexity; scopeGlobs?: readonly string[]; dependsOn?: readonly string[];
  gatePolicy?: Partial<OrchestratorGatePolicy>; priority?: number;
  specPath?: string | null; skipDesign?: boolean;
  integrationBatchId?: string | null; targetBranch?: string | null; workerProfile?: string | null; now?: string;
}
export interface ClaimedOrchestratorDispatch {
  item: OrchestratorItemRecord; session: OrchestratorSessionRecord;
}
export interface CompleteOrchestratorSessionResult extends ClaimedOrchestratorDispatch {
  recovered?: boolean;
  deathSpiral?: DeathSpiralDetection;
}
export interface ClaimOrchestratorDispatchesResult {
  claimed: ClaimedOrchestratorDispatch[]; deferred: DeferredDispatch[]; activeCounts: OrchestratorActiveCounts;
}
export interface CompleteOrchestratorSessionInput {
  sessionId: string; outcome: 'COMPLETED' | 'FAILED'; specPath?: string | null;
  scopeGlobs?: readonly string[]; blockedReason?: string | null; note?: string | null; now?: string;
  autoRecover?: boolean; maxAutoRecoveries?: number; recoverable?: boolean;
  deathSpiralMaxFailures?: number; deathSpiralMaxConsecutiveIdentical?: number;
  nextStageOverride?: OrchestratorStage;
  launchInterrupted?: boolean;
}
export interface OrchestratorSnapshot {
  recentPromotions?: { batchId: string; chatSessionId: string; slugs: string[]; head: string }[];
  recentMerged?: Pick<OrchestratorItemRecord, 'id' | 'slug' | 'stage' | 'sourceChatId' | 'targetBranch'>[];
  items: OrchestratorItemRecord[]; activeSessions: OrchestratorSessionRecord[]; plan: OrchestratorDispatchPlan;
  pendingHumanDecisions?: PendingHumanDecisionSummary[];
}

/** Normalizes repo-relative scope globs/paths into deduplicated POSIX form. */
export function normalizeScopeGlobs(globs: readonly string[]): string[] {
  const seen = new Set<string>(), out: string[] = [];
  for (const raw of globs) {
    let s = raw.trim().replace(/\\/g, '/').replace(/\/+/g, '/');
    while (s.startsWith('./')) s = s.slice(2);
    while (s.startsWith('/')) s = s.slice(1);
    while (s.endsWith('/')) s = s.slice(0, -1);
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

const hasWildcard = (s: string): boolean => s.includes('*') || s.includes('?');

function charPatternsOverlap(a: string, b: string): boolean {
  const m = a.length, n = b.length;
  const dp: boolean[][] = Array.from({ length: m + 1 }, () => new Array<boolean>(n + 1).fill(false));
  dp[m]![n] = true;
  for (let i = m; i >= 0; i -= 1) {
    for (let j = n; j >= 0; j -= 1) {
      if (i === m && j === n) continue;
      if (i < m && a[i] === '*') dp[i]![j] = dp[i + 1]![j]! || (j < n && dp[i]![j + 1]!);
      else if (j < n && b[j] === '*') dp[i]![j] = dp[i]![j + 1]! || (i < m && dp[i + 1]![j]!);
      else if (i < m && j < n && (a[i] === '?' || b[j] === '?' || a[i] === b[j])) dp[i]![j] = dp[i + 1]![j + 1]!;
    }
  }
  return dp[0]![0]!;
}

function segmentsOverlap(s1: readonly string[], s2: readonly string[]): boolean {
  const m = s1.length, n = s2.length, memo = new Map<number, boolean>();
  const dp = (i: number, j: number): boolean => {
    const key = i * (n + 1) + j;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    let res = false;
    if (i === m && j === n) res = true;
    else if (i < m && s1[i] === '**') res = dp(i + 1, j) || (j < n && (dp(i, j + 1) || dp(i + 1, j + 1)));
    else if (j < n && s2[j] === '**') res = dp(i, j + 1) || (i < m && (dp(i + 1, j) || dp(i + 1, j + 1)));
    else if (i < m && j < n) res = charPatternsOverlap(s1[i]!, s2[j]!) && dp(i + 1, j + 1);
    memo.set(key, res);
    return res;
  };
  return dp(0, 0);
}

function patternsOverlap(p1: string, p2: string): boolean {
  // A casing difference does not give two workers separate files on Windows.
  if (process.platform === 'win32') { p1 = p1.toLowerCase(); p2 = p2.toLowerCase(); }
  if (p1 === p2) return true;
  const s1 = p1.split('/'), s2 = p2.split('/');
  if (segmentsOverlap(s1, s2)) return true;
  if (!hasWildcard(p1) && segmentsOverlap([...s1, '**'], s2)) return true;
  if (!hasWildcard(p2) && segmentsOverlap(s1, [...s2, '**'])) return true;
  return false;
}

/** Evaluates whether two implementation scope sets conflict (direct overlap, empty-scope, or shared hotspot). */
export function scopeGlobsConflict(
  a: readonly string[],
  b: readonly string[],
  hotspots: readonly string[] = ORCHESTRATOR_SHARED_HOTSPOTS,
): ScopeConflictResult {
  return compareImplementationScopes(normalizeScopeGlobs(a), normalizeScopeGlobs(b), hotspots);
}

function compareImplementationScopes(
  normA: readonly string[], normB: readonly string[], hotspots: readonly string[],
  targetA?: ImplementationTarget, targetB?: ImplementationTarget,
): ScopeConflictResult {
  if (normA.length === 0 || normB.length === 0) {
    return { conflicts: true, reasons: ['empty_scope_conservative_conflict'] };
  }
  const reasons = new Set<string>();
  const isolated = targetA && targetB && targetA.branch !== targetB.branch;
  // In separate destinations, broad grants do not reserve files against each
  // other. A concrete task still locks named files in the other chat's grant.
  const localA = isolated && targetA.domainWide;
  const localB = isolated && targetB.domainWide;
  const reservedA = localA ? (localB ? [] : normA.filter(g => !hasWildcard(g))) : normA;
  const reservedB = localB ? (localA ? [] : normB.filter(g => !hasWildcard(g))) : normB;
  for (const pa of reservedA) {
    for (const pb of reservedB) {
      if (patternsOverlap(pa, pb)) reasons.add(`overlap:${pa}<->${pb}`);
    }
  }
  for (const hotspot of normalizeScopeGlobs(hotspots)) {
    if (normA.some((pa) => patternsOverlap(pa, hotspot)) && normB.some((pb) => patternsOverlap(pb, hotspot))) {
      reasons.add(`hotspot:${hotspot}`);
    }
  }
  return { conflicts: reasons.size > 0, reasons: [...reasons] };
}

/** Resolves default human approval gates for a complexity tier with optional explicit overrides. */
export function resolveDefaultGatePolicy(
  complexity: TaskComplexity,
  overrides?: Partial<OrchestratorGatePolicy>,
): OrchestratorGatePolicy {
  const base: OrchestratorGatePolicy = complexity === 'simple'
    ? { designApproval: 'auto', mergeApproval: 'manual' }
    : { designApproval: 'manual', mergeApproval: 'manual' };
  return {
    designApproval: overrides?.designApproval ?? base.designApproval,
    mergeApproval: overrides?.mergeApproval ?? base.mergeApproval,
  };
}

const compareQueuedItems = (a: OrchestratorItemRecord, b: OrchestratorItemRecord): number =>
  (b.priority - a.priority) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

function buildLatestItemBySlug(items: readonly OrchestratorItemRecord[]): Map<string, OrchestratorItemRecord> {
  const map = new Map<string, OrchestratorItemRecord>();
  for (const item of items) {
    const prev = map.get(item.slug);
    if (!prev) { map.set(item.slug, item); continue; }
    const prevTerm = TERMINAL_STAGES.has(prev.stage), currTerm = TERMINAL_STAGES.has(item.stage);
    if (prevTerm && !currTerm) map.set(item.slug, item);
    else if (prevTerm === currTerm) {
      const cmp = item.updatedAt.localeCompare(prev.updatedAt) || item.createdAt.localeCompare(prev.createdAt) || item.id.localeCompare(prev.id);
      if (cmp > 0) map.set(item.slug, item);
    }
  }
  return map;
}

interface DispatchInput extends DispatchHolds {
  items: readonly OrchestratorItemRecord[];
  sessions: readonly OrchestratorSessionRecord[];
  limits?: OrchestratorLimits;
  hotspots?: readonly string[];
  skipMerge?: boolean;
}

/** Snapshots, live polling and atomic pickup must agree on worktree isolation. */
export function planStoredDispatches(root: string, db: StateDbHandle, input: DispatchInput): OrchestratorDispatchPlan {
  // A coordinator can publish its revision before its turn ends. Another
  // process polling the same repository must also wait for that decision.
  const holds = new Set(input.holdItemIds);
  const pending: DeferredDispatch[] = [];
  const queued = input.items.filter(i => i.stage.endsWith('_QUEUED'));
  if (queued.length) {
    for (const c of db.listLifecycleActionClaims({ actionKind: 'orchestrator-auto-triage', status: 'CLAIMED' })) {
      const slug = /^([a-z0-9-]+):v\d+$/.exec(c.targetRef)?.[1];
      if (!slug || checkPidWorkerAlive(parseTaskWorkerCacheValue(c.evidenceJson)) !== true) continue;
      const batchId = db.getOrchestratorItemBySlug(slug)?.integrationBatchId;
      for (const item of queued) {
        if (item.slug !== slug && !(batchId && item.integrationBatchId === batchId)) continue;
        if (holds.has(item.id)) continue;
        holds.add(item.id);
        const lane = item.stage === 'IMPL_QUEUED' ? 'impl' : item.stage === 'REVIEW_QUEUED' ? 'review'
          : item.stage === 'MERGE_QUEUED' ? 'merge' : 'design';
        pending.push({ itemId: item.id, slug: item.slug, lane, reason: 'triage_in_progress', details: [slug] });
      }
    }
  }
  const plan = planOrchestratorDispatch({ ...input, holdItemIds: holds }, resolveImplementationTargets(root, db, input.items));
  // The extension owns the short interval between a human claim and Git fast-forward.
  // Serialize pickup with that claim in the same ledger transaction.
  if (plan.launchable.length && db.listProtocolMessages({ kind: 'maintenance_session', status: 'APPLYING', limit: 1 }).length) {
    for (const { itemId, slug, lane } of plan.launchable) {
      pending.push({ itemId, slug, lane, reason: 'maintenance_applying' });
    }
    plan.launchable = [];
  }
  plan.deferred.push(...pending);
  return plan;
}

/** Without confirmed branch ownership the pure planner conservatively takes global locks. */
export function planOrchestratorDispatch(
  input: DispatchInput,
  implementationTargets?: ReadonlyMap<string, ImplementationTarget>,
): OrchestratorDispatchPlan {
  const serial = input.limits?.serial === true;
  const maxDesign = Math.max(0, Math.trunc(input.limits?.maxConcurrentDesign ?? DEFAULT_ORCHESTRATOR_LIMITS.maxConcurrentDesign));
  const rawMaxImpl = Math.max(0, Math.trunc(input.limits?.maxConcurrentImpl ?? DEFAULT_ORCHESTRATOR_LIMITS.maxConcurrentImpl));
  const maxImpl = serial ? Math.min(rawMaxImpl, 1) : rawMaxImpl;
  const rawMaxReview = Math.max(0, Math.trunc(input.limits?.maxConcurrentReview ?? DEFAULT_ORCHESTRATOR_LIMITS.maxConcurrentReview));
  const maxReview = serial ? Math.min(rawMaxReview, 1) : rawMaxReview;
  const maxMerge = Math.min(1, Math.max(0, Math.trunc(input.limits?.maxConcurrentMerge ?? DEFAULT_ORCHESTRATOR_LIMITS.maxConcurrentMerge)));
  const hotspots = input.hotspots ?? ORCHESTRATOR_SHARED_HOTSPOTS;

  const itemById = new Map(input.items.map((i) => [i.id, i]));
  const running = input.sessions.filter((s) => {
    if (s.status !== 'RUNNING') return false;
    const ownerItem = itemById.get(s.itemId);
    return !ownerItem || !TERMINAL_STAGES.has(ownerItem.stage);
  });
  const runningDesign = running.filter((s) => s.lane === 'design');
  const runningImpl = running.filter((s) => s.lane === 'impl');
  const runningReview = running.filter((s) => s.lane === 'review');
  const runningMerge = running.filter((s) => s.lane === 'merge');
  const activeCounts: OrchestratorActiveCounts = {
    design: runningDesign.length,
    impl: runningImpl.length,
    review: runningReview.length,
    merge: runningMerge.length,
  };
  const serialMergePending = serial && (
    activeCounts.merge > 0 ||
    input.items.some((i) => i.stage === 'MERGING') ||
    (!input.skipMerge && input.items.some((i) => i.stage === 'MERGE_QUEUED'))
  );
  const launchable: PlannedDispatch[] = [], deferred: DeferredDispatch[] = [];
  const latestBySlug = buildLatestItemBySlug(input.items);
  // Held items still participate in dependency resolution and existing session locks.
  const candidates = input.items.filter(item => !input.holdItemIds?.has(item.id)
    && !(item.integrationBatchId && input.holdBatchIds?.has(item.integrationBatchId)));

  // 1. Design lane
  const activeDesignSlugs = new Set<string>([...runningDesign.map((s) => s.slug), ...input.items.filter((i) => i.stage === 'DESIGNING').map((i) => i.slug)]);
  let designSlotsUsed = activeCounts.design;
  for (const item of candidates.filter((i) => i.stage === 'DESIGN_QUEUED').sort(compareQueuedItems)) {
    if (activeDesignSlugs.has(item.slug)) { deferred.push({ itemId: item.id, slug: item.slug, lane: 'design', reason: 'duplicate_design_slug' }); continue; }
    if (designSlotsUsed >= maxDesign) { deferred.push({ itemId: item.id, slug: item.slug, lane: 'design', reason: 'lane_capacity_reached' }); continue; }
    launchable.push({ itemId: item.id, slug: item.slug, lane: 'design', priority: item.priority, claimedScopes: normalizeScopeGlobs(item.scopeGlobs) });
    activeDesignSlugs.add(item.slug);
    designSlotsUsed += 1;
  }

  // 2. Impl lane
  const heldImplScopes = runningImpl.map(s => {
    const owner = itemById.get(s.itemId);
    const scopes = normalizeScopeGlobs(s.claimedScopes);
    const matches = owner?.slug === s.slug && owner.activeSessionId === s.id
      && owner.scopeGlobs.length === scopes.length && owner.scopeGlobs.every((g, i) => g === scopes[i]);
    return { slug: s.slug, scopes, target: matches ? implementationTargets?.get(s.itemId) : undefined };
  });
  let implSlotsUsed = activeCounts.impl;
  for (const item of candidates.filter((i) => i.stage === 'IMPL_QUEUED').sort(compareQueuedItems)) {
    const blockedDeps: string[] = [], unmetDeps: string[] = [];
    for (const depSlug of item.dependsOn) {
      const dep = latestBySlug.get(depSlug);
      const sameBatch = Boolean(
        item.integrationBatchId && dep?.integrationBatchId && item.integrationBatchId === dep.integrationBatchId,
      );
      const depSatisfied = dep?.stage === 'MERGED' || (sameBatch && dep?.stage === 'STAGED');
      if (dep?.stage === 'DISCARDED' || dep?.stage === 'BLOCKED') blockedDeps.push(`${depSlug}:${dep.stage}`);
      else if (!dep || !depSatisfied) unmetDeps.push(`${depSlug}:${dep?.stage ?? 'MISSING'}`);
    }
    if (blockedDeps.length > 0) { deferred.push({ itemId: item.id, slug: item.slug, lane: 'impl', reason: 'dependency_blocked', details: blockedDeps }); continue; }
    if (unmetDeps.length > 0) { deferred.push({ itemId: item.id, slug: item.slug, lane: 'impl', reason: 'dependency_unmet', details: unmetDeps }); continue; }
    if (serialMergePending) { deferred.push({ itemId: item.id, slug: item.slug, lane: 'impl', reason: 'serial_merge_pending' }); continue; }
    if (implSlotsUsed >= maxImpl) { deferred.push({ itemId: item.id, slug: item.slug, lane: 'impl', reason: 'lane_capacity_reached' }); continue; }
    const normalizedScopes = normalizeScopeGlobs(item.scopeGlobs);
    const target = implementationTargets?.get(item.id);
    const conflictDetails: string[] = [];
    for (const holder of heldImplScopes) {
      const check = compareImplementationScopes(normalizedScopes, holder.scopes, hotspots, target, holder.target);
      if (check.conflicts) conflictDetails.push(`${holder.slug}(${check.reasons.join(',')})`);
    }
    if (conflictDetails.length > 0) { deferred.push({ itemId: item.id, slug: item.slug, lane: 'impl', reason: 'scope_conflict', details: conflictDetails }); continue; }
    launchable.push({ itemId: item.id, slug: item.slug, lane: 'impl', priority: item.priority, claimedScopes: normalizedScopes });
    heldImplScopes.push({ slug: item.slug, scopes: normalizedScopes, target });
    implSlotsUsed += 1;
  }

  // 2.5. Review lane (read-only evaluation; no scope conflict locking required)
  let reviewSlotsUsed = activeCounts.review ?? 0;
  for (const item of candidates.filter((i) => i.stage === 'REVIEW_QUEUED').sort(compareQueuedItems)) {
    if (serialMergePending) { deferred.push({ itemId: item.id, slug: item.slug, lane: 'review', reason: 'serial_merge_pending' }); continue; }
    if (reviewSlotsUsed >= maxReview) { deferred.push({ itemId: item.id, slug: item.slug, lane: 'review', reason: 'lane_capacity_reached' }); continue; }
    launchable.push({ itemId: item.id, slug: item.slug, lane: 'review', priority: item.priority, claimedScopes: [] });
    reviewSlotsUsed += 1;
  }

  // 3. Merge lane (strictly serial = 1)
  let mergeSlotsUsed = activeCounts.merge;
  for (const item of candidates.filter((i) => i.stage === 'MERGE_QUEUED').sort(compareQueuedItems)) {
    if (input.skipMerge) { deferred.push({ itemId: item.id, slug: item.slug, lane: 'merge', reason: 'merge_disabled' }); continue; }
    if (mergeSlotsUsed >= maxMerge) { deferred.push({ itemId: item.id, slug: item.slug, lane: 'merge', reason: 'merge_lane_busy' }); continue; }
    launchable.push({ itemId: item.id, slug: item.slug, lane: 'merge', priority: item.priority, claimedScopes: normalizeScopeGlobs(item.scopeGlobs) });
    mergeSlotsUsed += 1;
  }

  return { launchable, deferred, activeCounts };
}

const makeOrchestratorId = (prefix: 'orch' | 'osess'): string =>
  `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;

function resolveItemByIdOrSlug(db: StateDbHandle, idOrSlug: string): OrchestratorItemRecord {
  const trimmed = idOrSlug.trim();
  if (!trimmed) throw new Error('Orchestrator item ID or slug is required.');
  const byId = db.getOrchestratorItem(trimmed);
  if (byId) return byId;
  if (SAFE_SLUG_PATTERN.test(trimmed)) {
    const bySlug = db.getOrchestratorItemBySlug(trimmed);
    if (bySlug) return bySlug;
  }
  throw new Error(`Orchestrator item not found: "${trimmed}".`);
}

/** Atomically submits a new orchestrator request into SQLite state. */
export function submitOrchestratorRequest(repoRoot: string, input: SubmitOrchestratorRequestInput): OrchestratorItemRecord {
  const slug = assertSafeSlug(input.slug);
  const title = input.title.trim();
  if (!title) throw new Error('Orchestrator request requires a non-empty title.');
  const complexity: TaskComplexity = input.complexity ?? 'standard';
  const specPath = input.specPath?.trim() ? input.specPath.trim() : null;
  if (input.skipDesign && !specPath) throw new Error('skipDesign requires a non-empty specPath.');
  const scopeGlobs = normalizeScopeGlobs(input.scopeGlobs ?? []);
  const dependsOn = [...new Set((input.dependsOn ?? []).map((d) => assertSafeSlug(d, 'dependency slug')))];
  const gatePolicy = resolveDefaultGatePolicy(complexity, input.gatePolicy);
  const priority = input.priority !== undefined && Number.isFinite(input.priority) ? Math.trunc(input.priority) : 0;
  const now = input.now ?? new Date().toISOString();

  return withStateDb(repoRoot, (db) => db.runInTransaction(() => {
    const existingActive = db.listOrchestratorItems({ slug, includeTerminal: false });
    if (existingActive.length > 0) {
      throw new Error(`Active orchestrator item already exists for slug "${slug}" (${existingActive[0]!.id}, stage=${existingActive[0]!.stage}).`);
    }
    const item: OrchestratorItemRecord = {
      id: makeOrchestratorId('orch'), slug, title,
      requestText: (input.requestText ?? title).trim(),
      sourceChatId: input.sourceChatId?.trim() || null,
      complexity, stage: input.skipDesign ? 'IMPL_QUEUED' : 'DESIGN_QUEUED',
      scopeGlobs, dependsOn, gatePolicy, priority,
      activeSessionId: null, specPath, blockedReason: null,
      ...(input.integrationBatchId ? { integrationBatchId: input.integrationBatchId } : {}),
      ...(input.targetBranch ? { targetBranch: input.targetBranch } : {}),
      ...(input.workerProfile?.trim() ? { workerProfile: input.workerProfile.trim() } : {}),
      createdAt: now, updatedAt: now,
    };
    db.upsertOrchestratorItem(item);
    db.appendTaskEvent({ slug, eventType: 'orchestrator_submit', detail: `${item.id} stage=${item.stage} complexity=${item.complexity}`, timestamp: now });
    return item;
  }));
}

/** Atomically claims all currently eligible dispatches inside a BEGIN IMMEDIATE transaction. */
export function claimNextOrchestratorDispatches(
  repoRoot: string,
  opts?: DispatchHolds & { limits?: OrchestratorLimits; hotspots?: readonly string[]; skipMerge?: boolean; workerRef?: string | null; now?: string },
): ClaimOrchestratorDispatchesResult {
  const now = opts?.now ?? new Date().toISOString();
  return withStateDb(repoRoot, (db) => db.runInTransaction(() => {
    const items = db.listOrchestratorItems({ includeTerminal: true });
    const runningSessions = db.listOrchestratorSessions({ status: 'RUNNING' });
    const plan = planStoredDispatches(repoRoot, db, {
      items, sessions: runningSessions,
      ...(opts?.holdItemIds ? { holdItemIds: opts.holdItemIds } : {}),
      ...(opts?.holdBatchIds ? { holdBatchIds: opts.holdBatchIds } : {}),
      ...(opts?.limits ? { limits: opts.limits } : {}),
      ...(opts?.hotspots ? { hotspots: opts.hotspots } : {}),
      ...(opts?.skipMerge ? { skipMerge: true } : {}),
    });
    const itemById = new Map(items.map((i) => [i.id, i]));
    const claimed: ClaimedOrchestratorDispatch[] = [];
    const activeCounts: OrchestratorActiveCounts = { ...plan.activeCounts };

    for (const dispatch of plan.launchable) {
      const current = itemById.get(dispatch.itemId);
      if (!current) continue;
      const nextStage: OrchestratorStage =
        dispatch.lane === 'design' ? 'DESIGNING'
          : dispatch.lane === 'impl' ? 'IMPLEMENTING'
            : dispatch.lane === 'review' ? 'REVIEWING'
              : 'MERGING';
      const session: OrchestratorSessionRecord = {
        id: makeOrchestratorId('osess'), itemId: current.id, slug: current.slug,
        lane: dispatch.lane, status: 'RUNNING', claimedScopes: dispatch.claimedScopes,
        workerRef: opts?.workerRef ?? null, startedAt: now, endedAt: null, note: null,
      };
      const updatedItem: OrchestratorItemRecord = {
        ...current, stage: nextStage, activeSessionId: session.id, blockedReason: null, updatedAt: now,
      };
      db.upsertOrchestratorSession(session);
      db.upsertOrchestratorItem(updatedItem);
      db.appendTaskEvent({ slug: current.slug, eventType: 'orchestrator_claim', detail: `${session.id} lane=${dispatch.lane} stage=${nextStage}`, timestamp: now });
      claimed.push({ item: updatedItem, session });
      activeCounts[dispatch.lane] = (activeCounts[dispatch.lane] ?? 0) + 1;
    }

    return { claimed, deferred: plan.deferred, activeCounts };
  }));
}

function countAutoRecoveriesSinceLastRetry(
  db: StateDbHandle,
  item: Pick<OrchestratorItemRecord, 'id' | 'slug'>,
): number {
  const durable = db.listLifecycleActionClaims({ targetRef: item.id })
    .filter((c) => c.actionKind === 'orchestrator-auto-recover' || c.actionKind === 'orchestrator-retry-reset');
  if (durable.length > 0) {
    let count = 0;
    for (const row of durable) {
      if (row.actionKind === 'orchestrator-retry-reset') count = 0;
      else if (row.status === 'COMPLETED') count += 1;
    }
    return count;
  }
  const prefix = `${item.id} `;
  let count = 0;
  for (const ev of db.listTaskEvents({ slug: item.slug, order: 'asc' })) {
    if (!ev.detail?.startsWith(prefix)) continue;
    if (ev.eventType === 'orchestrator_retry') count = 0;
    else if (ev.eventType === 'orchestrator_auto_recover') count += 1;
  }
  return count;
}
export { countAutoRecoveriesSinceLastRetry };

function summarizeRecoveryReason(reason: string, maxLen = 200): string {
  const singleLine = reason.replace(/\s+/g, ' ').trim();
  return singleLine.length > maxLen ? `${singleLine.slice(0, maxLen - 3)}...` : singleLine;
}

function hasPendingHoldInTx(db: StateDbHandle, slug: string): boolean {
  const wo = db.getWorkOrder(slug);
  if (!wo || wo.status !== 'PAUSED') return false;
  const openAlerts = db.listProtocolMessages({ kind: 'product_quality_alert', status: 'OPEN' });
  for (const alert of openAlerts) {
    if (alert.workOrderId === slug) return true;
    try {
      const parsed = JSON.parse(alert.payloadJson) as unknown;
      if (isPlainObject(parsed) && Array.isArray(parsed['affectedWorkOrders']) && parsed['affectedWorkOrders'].includes(slug)) {
        return true;
      }
    } catch { /* ignore malformed payload */ }
  }
  return false;
}

export function hasPendingHumanApprovalInTx(db: StateDbHandle, slug: string): boolean {
  if (db.getWorkOrder(slug)?.status === 'AWAITING_HUMAN_APPROVAL') return true;
  const openHreqs = db.listProtocolMessages({ kind: 'human_decision_request', status: 'OPEN' });
  for (const hreq of openHreqs) {
    if (hreq.workOrderId === slug) return true;
    try {
      const parsed = JSON.parse(hreq.payloadJson) as unknown;
      if (isPlainObject(parsed) && Array.isArray(parsed['affectedWorkOrders']) && parsed['affectedWorkOrders'].includes(slug)) {
        return true;
      }
    } catch { /* ignore malformed payload */ }
  }
  return false;
}

function evictStagedSlugFromBatchInTx(db: StateDbHandle, item: OrchestratorItemRecord, now: string): void {
  if (!item.integrationBatchId) return;
  const batch = db.getIntegrationBatch(item.integrationBatchId);
  if (!batch || batch.status === 'PROMOTED' || batch.status === 'DISCARDED') return;
  if (!batch.stagedSlugs.includes(item.slug)) return;
  db.upsertIntegrationBatch({
    ...batch,
    stagedSlugs: batch.stagedSlugs.filter((s) => s !== item.slug),
    updatedAt: now,
  });
  const cacheKey = `batch_ever_staged:${batch.batchId}`;
  let prevEver: string[] = [];
  try {
    const parsed = JSON.parse(db.getCache(cacheKey) ?? '[]') as unknown;
    if (Array.isArray(parsed)) prevEver = parsed.filter((x): x is string => typeof x === 'string' && x.length > 0);
  } catch { /* ignore malformed cache */ }
  if (!prevEver.includes(item.slug)) {
    db.setCache(cacheKey, JSON.stringify([...prevEver, item.slug]), now);
  }
}

const LANE_PROGRESSION_ORDER: Record<OrchestratorLane, number> = {
  design: 0,
  impl: 1,
  review: 2,
  merge: 3,
};

function detectDeathSpiralInTx(
  db: StateDbHandle,
  item: Pick<OrchestratorItemRecord, 'id' | 'slug'>,
  currentSessionId: string,
  currentLane: OrchestratorLane,
  failureReason: string,
  opts: { maxTotalFailures?: number; maxConsecutiveIdentical?: number },
): DeathSpiralDetection | null {
  const maxTotal = opts.maxTotalFailures !== undefined && Number.isFinite(opts.maxTotalFailures)
    ? Math.max(0, Math.trunc(opts.maxTotalFailures))
    : DEFAULT_DEATH_SPIRAL_MAX_FAILURES;
  const defaultConsec = currentLane === 'review'
    ? Math.max(DEFAULT_DEATH_SPIRAL_CONSECUTIVE_IDENTICAL + 1, 4)
    : DEFAULT_DEATH_SPIRAL_CONSECUTIVE_IDENTICAL;
  const maxConsec = opts.maxConsecutiveIdentical !== undefined && Number.isFinite(opts.maxConsecutiveIdentical)
    ? Math.max(0, Math.trunc(opts.maxConsecutiveIdentical))
    : defaultConsec;
  if (maxTotal === 0 && maxConsec === 0) return null;

  const clearedIds = new Set<string>();
  for (const claim of db.listLifecycleActionClaims({ targetRef: item.id })) {
    if (claim.actionKind !== 'orchestrator-retry-reset' || claim.triggerSource !== 'orchestrate') continue;
    try {
      const parsed = JSON.parse(claim.evidenceJson) as unknown;
      if (isPlainObject(parsed) && Array.isArray(parsed['clearedFailedSessionIds'])) {
        for (const id of parsed['clearedFailedSessionIds']) {
          if (typeof id === 'string' && id) clearedIds.add(id);
        }
      }
    } catch { /* ignore malformed evidence */ }
  }

  let latestHumanDecisionTs = '';
  for (const msg of db.listProtocolMessages({ kind: 'human_decision', workOrderId: item.slug })) {
    if (msg.createdAt > latestHumanDecisionTs) latestHumanDecisionTs = msg.createdAt;
  }

  let latestCompletedTs = '';
  const currentLaneOrder = LANE_PROGRESSION_ORDER[currentLane];
  for (const s of db.listOrchestratorSessions({ itemId: item.id, status: 'COMPLETED' })) {
    if (LANE_PROGRESSION_ORDER[s.lane] < currentLaneOrder) continue;
    const ts = s.endedAt ?? s.startedAt;
    if (ts > latestCompletedTs) latestCompletedTs = ts;
  }
  const cutoffTs = latestCompletedTs > latestHumanDecisionTs ? latestCompletedTs : latestHumanDecisionTs;

  const priorFailed = db.listOrchestratorSessions({ itemId: item.id, status: 'FAILED' })
    .filter((s) =>
      s.id !== currentSessionId &&
      !clearedIds.has(s.id) &&
      s.note !== 'Reconciled stale session' &&
      !s.note?.startsWith('Reconciled stale session') &&
      (!cutoffTs || (s.endedAt ?? s.startedAt) > cutoffTs),
    )
    .sort((a, b) =>
      (a.endedAt ?? a.startedAt).localeCompare(b.endedAt ?? b.startedAt) ||
      a.startedAt.localeCompare(b.startedAt) ||
      a.id.localeCompare(b.id),
    );

  const totalFailures = priorFailed.length + 1;
  const currentSig = normalizeFailureSignature(failureReason);
  let consecutiveIdentical = 0;
  if (currentSig) {
    consecutiveIdentical = 1;
    for (let i = priorFailed.length - 1; i >= 0; i -= 1) {
      if (normalizeFailureSignature(priorFailed[i]!.note) === currentSig) consecutiveIdentical += 1;
      else break;
    }
  }

  if (maxTotal > 0 && totalFailures >= maxTotal) {
    return { reason: 'total_failures', totalFailures, consecutiveIdentical, normalizedError: currentSig };
  }
  if (maxConsec > 0 && consecutiveIdentical >= maxConsec) {
    return { reason: 'consecutive_identical', totalFailures, consecutiveIdentical, normalizedError: currentSig };
  }
  return null;
}

/** Completes or fails a RUNNING orchestrator session and advances the item's lifecycle stage. */
export function completeOrchestratorSession(
  repoRoot: string,
  input: CompleteOrchestratorSessionInput,
): CompleteOrchestratorSessionResult {
  const now = input.now ?? new Date().toISOString();
  return withStateDb(repoRoot, (db) => db.runInTransaction(() => {
    const session = db.getOrchestratorSession(input.sessionId);
    if (!session) throw new Error(`Orchestrator session not found: "${input.sessionId}".`);
    const launchBlocked = session.lane === 'impl' && input.outcome === 'FAILED' && input.nextStageOverride === 'BLOCKED';
    const item = db.getOrchestratorItem(session.itemId);
    if (!item) throw new Error(`Orchestrator item not found for session "${input.sessionId}": "${session.itemId}".`);
    // cancelWorkOrder already finalized both records while the context worker was running.
    const interrupted = launchBlocked && input.launchInterrupted === true;
    if (launchBlocked && session.status === 'CANCELLED' && item.stage === 'DISCARDED') return { item, session };
    if (session.status !== 'RUNNING') throw new Error(`Orchestrator session "${input.sessionId}" is not RUNNING (status=${session.status}).`);

    const failureReason = input.blockedReason?.trim() || input.note?.trim() || `${session.lane}_failed`;
    const hasPendingHold = hasPendingHoldInTx(db, item.slug);
    const hasPendingHuman = hasPendingHumanApprovalInTx(db, item.slug);
    const deathSpiral = input.outcome === 'FAILED' && !launchBlocked
      ? detectDeathSpiralInTx(db, item, session.id, session.lane, failureReason, {
          ...(input.deathSpiralMaxFailures !== undefined ? { maxTotalFailures: input.deathSpiralMaxFailures } : {}),
          ...(input.deathSpiralMaxConsecutiveIdentical !== undefined ? { maxConsecutiveIdentical: input.deathSpiralMaxConsecutiveIdentical } : {}),
        })
      : null;
    let nextStage: OrchestratorStage;
    let recovered = false;
    let recoveryDetail: string | null = null;

    if (session.lane === 'design') {
      nextStage = input.outcome === 'COMPLETED' ? (item.gatePolicy.designApproval === 'auto' ? 'IMPL_QUEUED' : 'AWAITING_DESIGN_APPROVAL') : 'BLOCKED';
    } else if (session.lane === 'impl') {
      nextStage = input.outcome === 'COMPLETED'
        ? (input.nextStageOverride === 'REVIEW_QUEUED'
            ? 'REVIEW_QUEUED'
            : (item.gatePolicy.mergeApproval === 'auto' ? 'MERGE_QUEUED' : 'AWAITING_MERGE_APPROVAL'))
        : 'VERIFY_FAILED';
    } else if (session.lane === 'review') {
      nextStage = input.outcome === 'COMPLETED'
        ? (item.gatePolicy.mergeApproval === 'auto' ? 'MERGE_QUEUED' : 'AWAITING_MERGE_APPROVAL')
        : 'VERIFY_FAILED';
    } else {
      nextStage = input.outcome === 'COMPLETED' ? (input.nextStageOverride ?? 'MERGED') : 'BLOCKED';
    }

    if (launchBlocked) {
      // A human request can arrive while indexing. Keep its gate and the
      // decision summary persisted on the claimed item until the session ends.
      nextStage = interrupted && hasPendingHuman && !hasPendingHold ? 'AWAITING_MERGE_APPROVAL' : 'BLOCKED';
    } else if (hasPendingHold && input.outcome === 'COMPLETED') {
      nextStage = 'BLOCKED';
    } else if (hasPendingHuman && input.outcome === 'COMPLETED' && nextStage !== 'MERGED') {
      nextStage = 'AWAITING_MERGE_APPROVAL';
    }

    if (input.outcome === 'FAILED' && input.autoRecover === true && !launchBlocked && !hasPendingHold && !hasPendingHuman && !deathSpiral) {
      const rawMax = input.maxAutoRecoveries ?? DEFAULT_MAX_AUTO_RECOVERIES;
      const maxAutoRecoveries = Number.isFinite(rawMax) ? Math.max(0, Math.trunc(rawMax)) : 0;
      const mergeKind = session.lane === 'merge' ? classifyMergeFailure(failureReason) : null;
      const eligible = maxAutoRecoveries > 0 && input.recoverable !== false && (
        ((session.lane === 'impl' || session.lane === 'review') && classifyImplFailure(failureReason) === 'recoverable') ||
        (session.lane === 'merge' && mergeKind !== null && RECOVERABLE_MERGE_FAILURE_KINDS.has(mergeKind))
      );
      if (eligible) {
        const priorRecoveries = countAutoRecoveriesSinceLastRetry(db, item);
        if (priorRecoveries < maxAutoRecoveries) {
          recovered = true;
          nextStage = 'IMPL_QUEUED';
          const kindPart = mergeKind ? ` kind=${mergeKind}` : '';
          recoveryDetail = `${item.id} lane=${session.lane}${kindPart} attempt=${priorRecoveries + 1}/${maxAutoRecoveries} reason=${summarizeRecoveryReason(failureReason)}`;
        }
      }
    }

    const holdBlockedReason = hasPendingHold && input.outcome === 'COMPLETED'
      ? (item.blockedReason?.trim() || 'HOLD: open product quality alert pending orchestrator ruling.')
      : (hasPendingHuman && input.outcome === 'COMPLETED' && nextStage === 'AWAITING_MERGE_APPROVAL'
          ? (item.blockedReason?.trim() || 'Awaiting human decision.')
          : null);

    const updatedSession: OrchestratorSessionRecord = {
      ...session,
      status: input.outcome,
      endedAt: now,
      note: input.note !== undefined ? input.note : (input.outcome === 'FAILED' ? failureReason : session.note),
    };
    const updatedItem: OrchestratorItemRecord = {
      ...item,
      stage: nextStage,
      activeSessionId: null,
      specPath: session.lane === 'design' && input.outcome === 'COMPLETED' && input.specPath !== undefined ? (input.specPath?.trim() || null) : item.specPath,
      scopeGlobs: session.lane === 'design' && input.outcome === 'COMPLETED' && input.scopeGlobs !== undefined ? normalizeScopeGlobs(input.scopeGlobs) : item.scopeGlobs,
      blockedReason: launchBlocked ? ((interrupted && item.blockedReason?.trim()) || failureReason) : input.outcome === 'FAILED' && !recovered
        ? failureReason
        : (holdBlockedReason ?? (nextStage === 'AWAITING_MERGE_APPROVAL' ? (input.blockedReason?.trim() || null) : null)),
      updatedAt: now,
    };

    db.upsertOrchestratorSession(updatedSession);
    db.upsertOrchestratorItem(updatedItem);
    const wo = db.getWorkOrder(item.slug);
    if (nextStage === 'MERGED' && wo && wo.status !== 'MERGED' && wo.status !== 'CANCELLED') {
      db.upsertWorkOrder({ ...wo, status: 'MERGED', updatedAt: now });
    } else if (session.lane === 'merge' && input.outcome === 'FAILED' && wo && wo.status === 'APPROVED') {
      db.upsertWorkOrder({ ...wo, status: 'ACTIVE', updatedAt: now });
    }
    if (nextStage !== 'STAGED' && nextStage !== 'MERGED') {
      evictStagedSlugFromBatchInTx(db, updatedItem, now);
    }
    db.appendTaskEvent({ slug: item.slug, eventType: 'orchestrator_session_complete', detail: `${session.id} lane=${session.lane} outcome=${input.outcome} nextStage=${nextStage}`, timestamp: now });
    if (input.outcome === 'COMPLETED') {
      db.claimLifecycleAction({
        actionKey: `orch-complete:${item.id}:${session.id}`,
        actionKind: 'orchestrator-session-completed',
        targetRef: item.id,
        triggerSource: 'orchestrate',
        initialStatus: 'COMPLETED',
        evidenceJson: JSON.stringify({ sessionId: session.id, lane: session.lane, nextStage }),
        detail: `${item.id} completed lane=${session.lane} -> ${nextStage}`,
        now,
      });
    }
    if (recovered && recoveryDetail) {
      db.claimLifecycleAction({
        actionKey: `orch-recover:${item.id}:${session.id}`,
        actionKind: 'orchestrator-auto-recover',
        targetRef: item.id,
        triggerSource: 'orchestrate',
        initialStatus: 'COMPLETED',
        evidenceJson: JSON.stringify({ sessionId: session.id, lane: session.lane }),
        detail: recoveryDetail,
        now,
      });
      db.appendTaskEvent({ slug: item.slug, eventType: 'orchestrator_auto_recover', detail: recoveryDetail, timestamp: now });
    }
    if (deathSpiral) {
      db.appendTaskEvent({
        slug: item.slug,
        eventType: 'orchestrator_death_spiral',
        detail: `${item.id} reason=${deathSpiral.reason} total=${deathSpiral.totalFailures} consecutive=${deathSpiral.consecutiveIdentical}`,
        timestamp: now,
      });
    }
    return {
      item: updatedItem,
      session: updatedSession,
      ...(recovered ? { recovered: true } : {}),
      ...(deathSpiral ? { deathSpiral } : {}),
    };
  }));
}

// Legacy queue-only tasks have no WorkOrder. For governed tasks a human
// escalation alone is never evidence of a completed quality review.
function hasMergeEvidence(db: StateDbHandle, slug: string): boolean {
  const order = db.getWorkOrder(slug);
  if (!order) return true;
  if (order.status !== 'APPROVED' && order.status !== 'AWAITING_HUMAN_APPROVAL') return false;
  const verdict = db.listProtocolMessages({ kind: 'review_result', workOrderId: slug, status: 'APPROVED', limit: 1 })[0];
  return verdict?.revision === order.revision && verdict.baselineHash === order.baselineHash;
}

/** Approves a pending design or merge approval gate. */
export function approveOrchestratorGate(repoRoot: string, idOrSlug: string, opts?: { now?: string }): OrchestratorItemRecord {
  const now = opts?.now ?? new Date().toISOString();
  return withStateDb(repoRoot, (db) => db.runInTransaction(() => {
    const item = resolveItemByIdOrSlug(db, idOrSlug);
    if (item.stage === 'AWAITING_MERGE_APPROVAL' && !hasMergeEvidence(db, item.slug)) {
      throw Error('Cannot approve merge before quality approval for ' + item.slug);
    }
    if (item.stage === 'AWAITING_MERGE_APPROVAL' && /domain write scope|write-scope|scope boundary/i.test(item.blockedReason ?? '')) {
      throw Error('書き込み範囲の確認待ちです。元のチャットで開発体制変更を申請してください。');
    }
    const nextStage: OrchestratorStage | null = item.stage === 'AWAITING_DESIGN_APPROVAL'
      ? 'IMPL_QUEUED'
      : item.stage === 'AWAITING_MERGE_APPROVAL'
        ? 'MERGE_QUEUED'
        : null;
    if (!nextStage) {
      throw new Error(`Cannot approve gate for "${item.slug}" (${item.id}): stage is "${item.stage}" (expected AWAITING_DESIGN_APPROVAL or AWAITING_MERGE_APPROVAL).`);
    }
    const updated: OrchestratorItemRecord = { ...item, stage: nextStage, updatedAt: now };
    relayPdmControl(db, item, 'approve', nextStage, now);
    db.upsertOrchestratorItem(updated);
    db.appendTaskEvent({ slug: item.slug, eventType: 'orchestrator_gate_approved', detail: `${item.id} ${item.stage} -> ${nextStage}`, timestamp: now });
    return updated;
  }));
}

/** Cancels any active session(s) for an item and transitions it to DISCARDED, clearing spans, task_status, and active work order. */
export function cancelOrchestratorItem(
  repoRoot: string,
  idOrSlug: string,
  reason?: string,
  opts?: { now?: string },
): { item: OrchestratorItemRecord; cancelledSessions: OrchestratorSessionRecord[] } {
  const now = opts?.now ?? new Date().toISOString();
  const reasonText = reason?.trim() || 'Cancelled';
  const result = withStateDb(repoRoot, (db) => db.runInTransaction(() => {
    const item = resolveItemByIdOrSlug(db, idOrSlug);
    const running = db.listOrchestratorSessions({ itemId: item.id, status: 'RUNNING' });
    if (item.stage === 'MERGED' || db.getWorkOrder(item.slug)?.status === 'MERGED') {
      throw Error('Cannot cancel an already merged task: ' + item.slug);
    }
    relayPdmControl(db, item, 'cancel', 'DISCARDED', now);
    const cancelledSessions: OrchestratorSessionRecord[] = [];
    for (const s of running) {
      const cancelled: OrchestratorSessionRecord = { ...s, status: 'CANCELLED', endedAt: now, note: reasonText };
      db.upsertOrchestratorSession(cancelled);
      cancelledSessions.push(cancelled);
    }
    const updated: OrchestratorItemRecord = { ...item, stage: 'DISCARDED', activeSessionId: null, blockedReason: reasonText, updatedAt: now };
    db.upsertOrchestratorItem(updated);
    evictStagedSlugFromBatchInTx(db, updated, now);
    if (updated.integrationBatchId) {
      settleStreamingBatchOnMemberRemovedInTx(db, updated.integrationBatchId, now);
    }
    for (const sp of db.listExecutionSpans({ workOrderId: item.slug, status: 'RUNNING' })) {
      db.finishExecutionSpan(sp.spanId, { status: 'HALTED', endedAt: now, detailSummary: 'Cancelled orchestrator item' });
      db.deleteCache(`span_pid:${sp.spanId}`);
    }
    db.deleteTaskStatus(item.slug, { eventType: 'status_delete', detail: reasonText, timestamp: now });
    const wo = db.getWorkOrder(item.slug);
    if (wo && wo.status !== 'MERGED' && wo.status !== 'CANCELLED') {
      db.upsertWorkOrder({ ...wo, status: 'CANCELLED', updatedAt: now });
    }
    settleRetiredInTx(db, item.slug, now);
    db.appendTaskEvent({ slug: item.slug, eventType: 'orchestrator_cancel', detail: `${item.id} reason=${reasonText}`, timestamp: now });
    return { item: updated, cancelledSessions };
  }));
  removeTaskStatus(repoRoot, result.item.slug);
  return result;
}

export const DEFAULT_STALE_SESSION_MS = 1_800_000;

const laneToQueuedStage = (lane: OrchestratorLane): OrchestratorStage =>
  lane === 'design' ? 'DESIGN_QUEUED'
    : lane === 'review' ? 'REVIEW_QUEUED'
      : lane === 'merge' ? 'MERGE_QUEUED'
        : 'IMPL_QUEUED';

/** Re-queues a VERIFY_FAILED or BLOCKED orchestrator item into the appropriate queued lane. */
export function retryOrchestratorItem(
  repoRoot: string,
  idOrSlug: string,
  opts?: { stage?: OrchestratorLane; now?: string },
): OrchestratorItemRecord {
  const now = opts?.now ?? new Date().toISOString();
  let statusToSync: ActiveTaskStatus | null = null;
  const updated = withStateDb(repoRoot, (db) => db.runInTransaction(() => {
    const item = resolveItemByIdOrSlug(db, idOrSlug);
    if (item.stage !== 'VERIFY_FAILED' && item.stage !== 'BLOCKED') {
      throw new Error(`Cannot retry "${item.slug}" (${item.id}): stage is "${item.stage}" (expected VERIFY_FAILED or BLOCKED).`);
    }
    if (hasPendingHoldInTx(db, item.slug)) {
      throw new Error(`Cannot retry "${item.slug}" (${item.id}) while an OPEN ProductQualityAlert HOLD is active. Resolve the alert with a ruling first.`);
    }
    let nextStage: OrchestratorStage;
    if (opts?.stage) {
      nextStage = laneToQueuedStage(opts.stage);
    } else if (item.stage === 'VERIFY_FAILED') {
      nextStage = 'IMPL_QUEUED';
    } else {
      const failedSessions = db.listOrchestratorSessions({ itemId: item.id, status: 'FAILED' });
      failedSessions.sort((a, b) =>
        (b.endedAt ?? b.startedAt).localeCompare(a.endedAt ?? a.startedAt) ||
        b.startedAt.localeCompare(a.startedAt) ||
        b.id.localeCompare(a.id),
      );
      const latestFailed = failedSessions[0];
      if (!latestFailed) {
        nextStage = 'IMPL_QUEUED';
      } else if (
        latestFailed.lane === 'review' ||
        (latestFailed.lane === 'merge' &&
          RECOVERABLE_MERGE_FAILURE_KINDS.has(classifyMergeFailure(item.blockedReason?.trim() || latestFailed.note)))
      ) {
        nextStage = 'IMPL_QUEUED';
      } else {
        nextStage = laneToQueuedStage(latestFailed.lane);
      }
    }
    if (nextStage === 'MERGE_QUEUED' && !hasMergeEvidence(db, item.slug)) {
      if (opts?.stage || hasPendingHumanApprovalInTx(db, item.slug)) throw Error('Cannot retry merge before quality approval for ' + item.slug);
      nextStage = 'IMPL_QUEUED';
    }
    const updated: OrchestratorItemRecord = {
      ...item,
      stage: nextStage,
      activeSessionId: null,
      blockedReason: null,
      updatedAt: now,
    };
    const clearedFailedSessionIds = db.listOrchestratorSessions({ itemId: item.id, status: 'FAILED' }).map((s) => s.id);
    relayPdmControl(db, item, 'retry', nextStage, now);
    db.upsertOrchestratorItem(updated);
    db.claimLifecycleAction({
      actionKey: `orch-retry:${item.id}:${makeOrchestratorId('orch')}`,
      actionKind: 'orchestrator-retry-reset',
      targetRef: item.id,
      triggerSource: 'orchestrate',
      initialStatus: 'COMPLETED',
      evidenceJson: JSON.stringify({ fromStage: item.stage, nextStage, clearedFailedSessionIds }),
      detail: `${item.id} ${item.stage} -> ${nextStage}`,
      now,
    });
    if (nextStage === 'IMPL_QUEUED') {
      const wo = db.getWorkOrder(item.slug);
      if (wo && wo.status === 'APPROVED') {
        db.upsertWorkOrder({ ...wo, status: 'ACTIVE', updatedAt: now });
      }
      if (hasTaskStatusMirror(repoRoot, item.slug)) {
        db.seedLegacyState({ includeStatusJson: true });
      }
      const existingStatus = db.getTaskStatus(item.slug);
      if (existingStatus && ((existingStatus.resumeCount ?? 0) > 0 || existingStatus.lastExitReason === 'breaker')) {
        const { resumeCount: _omittedResumeCount, lastExitReason, ...rest } = existingStatus;
        const nextStatus: ActiveTaskStatus = {
          ...rest,
          ...(lastExitReason && lastExitReason !== 'breaker' ? { lastExitReason } : {}),
          updatedAt: now,
        };
        db.upsertTaskStatus(nextStatus, false);
        statusToSync = nextStatus;
      }
    }
    evictStagedSlugFromBatchInTx(db, updated, now);
    db.appendTaskEvent({
      slug: item.slug,
      eventType: 'orchestrator_retry',
      detail: `${item.id} ${item.stage} -> ${nextStage}`,
      timestamp: now,
    });
    return updated;
  }));
  if (statusToSync) {
    syncTaskStatusMirrorIfPresent(repoRoot, statusToSync);
  }
  return updated;
}

export const TASK_WORKER_CACHE_PREFIX = 'task_worker:';
export type PidAliveProbeFn = (workerRef: string | null) => boolean | null;
export type TerminateWorkerOutcome = 'terminated' | 'already_dead' | 'invalid_ref' | 'self_skipped' | 'failed';

export interface TerminateWorkerOptions {
  platform?: NodeJS.Platform;
  killProcess?: (pid: number, signal?: NodeJS.Signals | number) => void;
  runTaskkill?: (pid: number) => Promise<{ exitCode: number | null; stderr: string }>;
  probePidAlive?: PidAliveProbeFn;
  graceMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface TerminateWorkerResult {
  workerRef: string | null;
  pid: number | null;
  outcome: TerminateWorkerOutcome;
  detail?: string;
}

const MAX_SAFE_INT32_PID = 2_147_483_647;
const DEFAULT_POSIX_KILL_GRACE_MS = 150;
const TASKKILL_TIMEOUT_MS = 15_000;

/** Extracts a positive safe int32 PID from a `pid:<N>` workerRef, or returns `null`. */
export function parsePidWorkerRef(workerRef: string | null): number | null {
  if (!workerRef) return null;
  const match = /^pid:(\d+)$/.exec(workerRef);
  if (!match) return null;
  const pid = Number.parseInt(match[1]!, 10);
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > MAX_SAFE_INT32_PID) return null;
  return pid;
}

/** Parses a `task_worker:<slug>` runtime cache value (`pid:<N>` or JSON `{ workerRef | pid }`). */
export function parseTaskWorkerCacheValue(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/^pid:\d+$/.test(trimmed)) return trimmed;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isPlainObject(parsed)) {
      if (typeof parsed['workerRef'] === 'string' && parsed['workerRef'].trim()) return parsed['workerRef'].trim();
      if (typeof parsed['pid'] === 'number' && Number.isSafeInteger(parsed['pid']) && parsed['pid'] > 0) return `pid:${parsed['pid']}`;
    }
  } catch { /* fall through */ }
  return null;
}

/** Probes whether a `pid:<N>` workerRef is alive (`true`), dead (`false`), or not a valid PID ref (`null`). */
export function checkPidWorkerAlive(workerRef: string | null): boolean | null {
  const pid = parsePidWorkerRef(workerRef);
  if (pid === null) return null;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    return null;
  }
}

const defaultRunTaskkill = async (pid: number): Promise<{ exitCode: number | null; stderr: string }> => {
  try {
    const res = await runChildProcess({
      command: 'taskkill',
      args: ['/PID', String(pid), '/T', '/F'],
      cwd: process.cwd(),
      timeoutMs: TASKKILL_TIMEOUT_MS,
    });
    return { exitCode: res.exitCode, stderr: res.stderr };
  } catch (err: unknown) {
    return { exitCode: null, stderr: err instanceof Error ? err.message : String(err) };
  }
};

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

/** Safely terminates a `pid:<N>` worker process tree on Windows (`taskkill /T /F`) or POSIX (`SIGTERM` -> `SIGKILL`). */
export async function terminateWorkerProcessTree(
  workerRef: string | null,
  opts?: TerminateWorkerOptions,
): Promise<TerminateWorkerResult> {
  const pid = parsePidWorkerRef(workerRef);
  if (pid === null) {
    return { workerRef, pid: null, outcome: 'invalid_ref', detail: 'Invalid workerRef format (expected pid:<positive-int32>)' };
  }
  if (pid === process.pid) {
    return { workerRef, pid, outcome: 'self_skipped', detail: 'Refused to terminate current process PID' };
  }
  const probe = opts?.probePidAlive ?? checkPidWorkerAlive;
  if (probe(workerRef) === false) {
    return { workerRef, pid, outcome: 'already_dead' };
  }

  const platform = opts?.platform ?? process.platform;
  if (platform === 'win32') {
    const runTaskkill = opts?.runTaskkill ?? defaultRunTaskkill;
    let res: { exitCode: number | null; stderr: string };
    try {
      res = await runTaskkill(pid);
    } catch (err: unknown) {
      return { workerRef, pid, outcome: 'failed', detail: err instanceof Error ? err.message : String(err) };
    }
    const trimmedStderr = res.stderr.trim();
    if (res.exitCode === 0) {
      return { workerRef, pid, outcome: 'terminated', detail: 'taskkill /T /F' };
    }
    if (res.exitCode === 128 || /not found|no running instance/i.test(trimmedStderr) || probe(workerRef) === false) {
      return { workerRef, pid, outcome: 'already_dead', ...(trimmedStderr ? { detail: trimmedStderr } : {}) };
    }
    return {
      workerRef,
      pid,
      outcome: 'failed',
      detail: trimmedStderr || `taskkill exited with code ${String(res.exitCode)}`,
    };
  }

  const killProcess = opts?.killProcess ?? ((targetPid: number, signal?: NodeJS.Signals | number) => { process.kill(targetPid, signal); });
  const sendPosixSignal = (
    targetPid: number,
    signal: NodeJS.Signals,
  ): { status: 'sent'; target: 'group' | 'pid' } | { status: 'esrch' } | { status: 'error'; detail: string } => {
    try {
      killProcess(-targetPid, signal);
      return { status: 'sent', target: 'group' };
    } catch {
      try {
        killProcess(targetPid, signal);
        return { status: 'sent', target: 'pid' };
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code === 'ESRCH') return { status: 'esrch' };
        return { status: 'error', detail: err instanceof Error ? err.message : String(err) };
      }
    }
  };

  const termRes = sendPosixSignal(pid, 'SIGTERM');
  if (termRes.status === 'esrch') {
    return { workerRef, pid, outcome: 'already_dead' };
  }
  if (termRes.status === 'error') {
    return { workerRef, pid, outcome: 'failed', detail: termRes.detail };
  }
  if (probe(workerRef) === false) {
    return { workerRef, pid, outcome: 'terminated', detail: `SIGTERM (${termRes.target})` };
  }

  const graceMs = opts?.graceMs ?? DEFAULT_POSIX_KILL_GRACE_MS;
  await (opts?.sleep ?? defaultSleep)(graceMs);
  if (probe(workerRef) === false) {
    return { workerRef, pid, outcome: 'terminated', detail: `SIGTERM (${termRes.target})` };
  }

  const killRes = sendPosixSignal(pid, 'SIGKILL');
  if (killRes.status === 'esrch') {
    return { workerRef, pid, outcome: 'terminated', detail: `SIGTERM (${termRes.target}) exited before SIGKILL` };
  }
  if (killRes.status === 'error') {
    return { workerRef, pid, outcome: 'failed', detail: killRes.detail };
  }
  return { workerRef, pid, outcome: 'terminated', detail: `SIGTERM -> SIGKILL (${killRes.target})` };
}

/** Cancels active sessions atomically, clears `task_worker:<slug>`, and terminates live worker processes. */
export async function cancelOrchestratorItemWithTermination(
  repoRoot: string,
  idOrSlug: string,
  reason?: string,
  opts?: {
    now?: string;
    terminateWorker?: typeof terminateWorkerProcessTree;
    probePidAlive?: PidAliveProbeFn;
  },
): Promise<{
  item: OrchestratorItemRecord;
  cancelledSessions: OrchestratorSessionRecord[];
  terminations: TerminateWorkerResult[];
}> {
  const root = normalizeWinPath(repoRoot);
  const cancelled = cancelOrchestratorItem(root, idOrSlug, reason, opts?.now ? { now: opts.now } : undefined);
  const refs: string[] = [];
  const seen = new Set<string>();
  const pushRef = (ref: string | null | undefined): void => {
    const trimmed = ref?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    refs.push(trimmed);
  };

  for (const s of cancelled.cancelledSessions) pushRef(s.workerRef);
  if (cancelled.cancelledSessions.length > 0) {
    const cacheKey = `${TASK_WORKER_CACHE_PREFIX}${cancelled.item.slug}`;
    const cachedRef = withStateDb(root, (db) => {
      const raw = db.getCache(cacheKey);
      if (raw !== null) db.deleteCache(cacheKey);
      return parseTaskWorkerCacheValue(raw);
    });
    if (cachedRef) pushRef(cachedRef);
  }

  const terminateFn = opts?.terminateWorker ?? terminateWorkerProcessTree;
  const terminations: TerminateWorkerResult[] = [];
  for (const ref of refs) {
    const termRes = await terminateFn(ref, opts?.probePidAlive ? { probePidAlive: opts.probePidAlive } : undefined);
    terminations.push(termRes);
  }
  return { ...cancelled, terminations };
}

const ACTIVE_ITEM_STAGES = new Set<OrchestratorStage>(['DESIGNING', 'IMPLEMENTING', 'REVIEWING', 'MERGING']);

function countDeadWorkerRetriesSinceReset(db: StateDbHandle, itemId: string): number {
  const claims = db.listLifecycleActionClaims({ targetRef: itemId })
    .filter((c) =>
      c.actionKind === 'orchestrator-dead-worker-retry' ||
      c.actionKind === 'orchestrator-retry-reset' ||
      c.actionKind === 'orchestrator-session-completed');
  let count = 0;
  for (const row of claims) {
    if (row.actionKind === 'orchestrator-retry-reset' || row.actionKind === 'orchestrator-session-completed') {
      count = 0;
    } else if (row.status === 'COMPLETED') {
      count += 1;
    }
  }
  return count;
}

/** Reconciles stale or dead RUNNING orchestrator sessions (optionally auto-requeueing dead workers) and closes orphaned RUNNING spans. */
export function reconcileStaleOrchestratorSessions(
  repoRoot: string,
  opts?: {
    staleAfterMs?: number;
    now?: string;
    deadOnly?: boolean;
    sessionId?: string;
    autoRetryDeadWorkers?: boolean;
    maxAutoRetryDead?: number;
    reconcileOrphanSpans?: boolean;
    isWorkerAlive?: (workerRef: string | null) => boolean;
  },
): {
  reconciled: ClaimedOrchestratorDispatch[];
  reconciledSpans: ExecutionSpanRecord[];
  autoRetried: OrchestratorItemRecord[];
} {
  if (opts?.staleAfterMs !== undefined && (!Number.isFinite(opts.staleAfterMs) || opts.staleAfterMs < 0)) {
    throw new Error('staleAfterMs must be a non-negative finite number.');
  }
  const staleAfterMs = opts?.staleAfterMs !== undefined ? Math.trunc(opts.staleAfterMs) : DEFAULT_STALE_SESSION_MS;
  const deadOnly = opts?.deadOnly === true;
  const autoRetryDeadWorkers = opts?.autoRetryDeadWorkers === true;
  const rawMaxDead = opts?.maxAutoRetryDead ?? DEFAULT_MAX_AUTO_RETRY_DEAD;
  const maxAutoRetryDead = Number.isFinite(rawMaxDead) ? Math.max(0, Math.trunc(rawMaxDead)) : DEFAULT_MAX_AUTO_RETRY_DEAD;
  const reconcileOrphanSpans = opts?.reconcileOrphanSpans !== false;
  const now = opts?.now ?? new Date().toISOString();
  const nowMs = Date.parse(now);

  const clearedStatusSlugs: string[] = [];
  const res = withStateDb(repoRoot, (db) => db.runInTransaction(() => {
    const running = db.listOrchestratorSessions({ status: 'RUNNING' })
      .filter((s) => !opts?.sessionId || s.id === opts.sessionId);
    const reconciled: ClaimedOrchestratorDispatch[] = [];
    const autoRetried: OrchestratorItemRecord[] = [];
    const reconciledSlugs = new Set<string>();

    for (const session of running) {
      const item = db.getOrchestratorItem(session.itemId);
      const wo = db.getWorkOrder(item?.slug ?? session.slug);
      const isCancelledOrTerminal = Boolean((item && TERMINAL_STAGES.has(item.stage)) || wo?.status === 'CANCELLED');
      if (isCancelledOrTerminal) {
        const updatedSession: OrchestratorSessionRecord = {
          ...session,
          status: 'CANCELLED',
          endedAt: now,
          note: 'Reconciled orphaned session for cancelled/terminal item',
        };
        db.upsertOrchestratorSession(updatedSession);
        const slug = item?.slug ?? session.slug;
        reconciledSlugs.add(slug);
        if (db.getTaskStatus(slug)) {
          db.deleteTaskStatus(slug, { eventType: 'orchestrator_reconcile', detail: `${session.id} cleared stale task_status reason=cancelled_or_terminal`, timestamp: now });
          clearedStatusSlugs.push(slug);
        }
        let updatedItem = item;
        if (item) {
          const keepStage = TERMINAL_STAGES.has(item.stage) ? item.stage : 'DISCARDED';
          updatedItem = {
            ...item,
            stage: keepStage,
            activeSessionId: null,
            updatedAt: now,
          };
          db.upsertOrchestratorItem(updatedItem);
          reconciled.push({ item: updatedItem, session: updatedSession });
        }
        db.appendTaskEvent({
          slug,
          eventType: 'orchestrator_reconcile',
          detail: `${session.id} lane=${session.lane} nextStage=${updatedItem?.stage ?? 'DISCARDED'} reason=cancelled_or_terminal`,
          timestamp: now,
        });
        continue;
      }

      const startedMs = Date.parse(session.startedAt);
      const elapsedMs = Number.isFinite(nowMs) && Number.isFinite(startedMs) ? nowMs - startedMs : 0;

      let workerDead = false;
      let timedOut = false;
      if (opts?.isWorkerAlive) {
        workerDead = opts.isWorkerAlive(session.workerRef) === false;
        timedOut = !deadOnly && elapsedMs >= staleAfterMs;
      } else {
        const pidAlive = checkPidWorkerAlive(session.workerRef);
        if (pidAlive === false) {
          workerDead = true;
        } else if (pidAlive === true) {
          timedOut = !deadOnly && staleAfterMs === 0 && elapsedMs >= 0;
        } else {
          timedOut = !deadOnly && elapsedMs >= staleAfterMs;
        }
      }
      if (!workerDead && !timedOut) continue;

      const sessionNote = workerDead
        ? 'Reconciled stale session (worker not alive)'
        : 'Reconciled stale session (timeout)';
      const updatedSession: OrchestratorSessionRecord = {
        ...session,
        status: 'FAILED',
        endedAt: now,
        note: 'Reconciled stale session',
      };
      db.upsertOrchestratorSession(updatedSession);

      if (!item) continue;
      reconciledSlugs.add(item.slug);

      let willAutoRetry = false;
      let priorDeadRetries = 0;
      if (autoRetryDeadWorkers && workerDead) {
        priorDeadRetries = countDeadWorkerRetriesSinceReset(db, item.id);
        willAutoRetry = priorDeadRetries < maxAutoRetryDead;
      }

      const nextStage: OrchestratorStage = willAutoRetry
        ? laneToQueuedStage(session.lane)
        : (session.lane === 'impl' ? 'VERIFY_FAILED' : 'BLOCKED');
      const blockedReason = willAutoRetry
        ? null
        : workerDead
          ? (autoRetryDeadWorkers
            ? 'Reconciled stale session (worker not alive; auto-retry limit reached)'
            : 'Reconciled stale session (worker not alive)')
          : 'Reconciled stale session (timeout)';
      const updatedItem: OrchestratorItemRecord = {
        ...item,
        stage: nextStage,
        activeSessionId: null,
        blockedReason,
        updatedAt: now,
      };
      db.upsertOrchestratorItem(updatedItem);

      if (willAutoRetry) {
        db.claimLifecycleAction({
          actionKey: `orch-dead-retry:${item.id}:${session.id}`,
          actionKind: 'orchestrator-dead-worker-retry',
          targetRef: item.id,
          triggerSource: 'orchestrate',
          initialStatus: 'COMPLETED',
          evidenceJson: JSON.stringify({ sessionId: session.id, lane: session.lane, attempt: priorDeadRetries + 1, maxAutoRetryDead }),
          detail: `${item.id} lane=${session.lane} auto-requeued (${priorDeadRetries + 1}/${maxAutoRetryDead}) after worker_dead`,
          now,
        });
        if (session.lane === 'impl') {
          const taskStatus = db.getTaskStatus(item.slug);
          if (taskStatus?.phase === 'WORKER_RUNNING') {
            db.upsertTaskStatus(
              { ...taskStatus, phase: 'STARTED', note: 'Auto-requeued after interrupted worker process', updatedAt: now },
              {
                eventType: 'orchestrator_reconcile',
                phase: 'STARTED',
                detail: `${session.id} lane=impl auto-requeued task_status WORKER_RUNNING -> STARTED attempt=${priorDeadRetries + 1}/${maxAutoRetryDead}`,
                timestamp: now,
              },
            );
          }
        } else if (session.lane === 'merge' && item.integrationBatchId) {
          const batch = db.getIntegrationBatch(item.integrationBatchId);
          if (batch && (batch.status === 'INTEGRATION_VERIFYING' || batch.status === 'INTEGRATION_REVIEWING')) {
            db.upsertIntegrationBatch({
              ...batch,
              status: 'STAGING',
              failureReason: null,
              updatedAt: now,
            });
          }
        }
        autoRetried.push(updatedItem);
      } else {
        if (session.lane === 'impl') {
          const taskStatus = db.getTaskStatus(item.slug);
          if (taskStatus?.phase === 'WORKER_RUNNING') {
            db.upsertTaskStatus(
              { ...taskStatus, phase: 'VERIFY_FAILED', note: blockedReason ?? sessionNote, updatedAt: now },
              {
                eventType: 'orchestrator_reconcile',
                phase: 'VERIFY_FAILED',
                detail: `${session.id} lane=impl synced task_status WORKER_RUNNING -> VERIFY_FAILED reason=${workerDead ? 'worker_dead' : 'timeout'}`,
                timestamp: now,
              },
            );
          }
        } else if (session.lane === 'merge' && item.integrationBatchId) {
          const batch = db.getIntegrationBatch(item.integrationBatchId);
          if (batch && (batch.status === 'INTEGRATION_VERIFYING' || batch.status === 'INTEGRATION_REVIEWING')) {
            db.upsertIntegrationBatch({
              ...batch,
              status: 'FAILED',
              failureReason: 'Recovered orphaned integration verification/review after worker crash.',
              updatedAt: now,
            });
          }
        }
      }

      db.appendTaskEvent({
        slug: item.slug,
        eventType: 'orchestrator_reconcile',
        detail: willAutoRetry
          ? `${session.id} lane=${session.lane} nextStage=${nextStage} reason=worker_dead autoRetried=true attempt=${priorDeadRetries + 1}/${maxAutoRetryDead}`
          : `${session.id} lane=${session.lane} nextStage=${nextStage} reason=${workerDead ? 'worker_dead' : 'timeout'}`,
        timestamp: now,
      });
      reconciled.push({ item: updatedItem, session: updatedSession });
    }

    const reconciledSpans: ExecutionSpanRecord[] = [];
    if (reconcileOrphanSpans) {
      const remainingRunningSlugs = new Set(db.listOrchestratorSessions({ status: 'RUNNING' }).map((s) => s.slug));
      const itemBySlug = buildLatestItemBySlug(db.listOrchestratorItems({ includeTerminal: true }));
      const runningSpans = db.listExecutionSpans({ status: 'RUNNING' });
      for (const span of runningSpans) {
        if (remainingRunningSlugs.has(span.workOrderId)) continue;
        const cachedPidRef = db.getCache(`span_pid:${span.spanId}`);
        const spanPidAlive = opts?.isWorkerAlive && cachedPidRef
          ? opts.isWorkerAlive(cachedPidRef)
          : checkPidWorkerAlive(cachedPidRef);
        const spanStartedMs = Date.parse(span.startedAt);
        const spanElapsedMs = Number.isFinite(nowMs) && Number.isFinite(spanStartedMs) ? nowMs - spanStartedMs : 0;

        const fromReconciledSession = reconciledSlugs.has(span.workOrderId);
        const deadSpanPid = spanPidAlive === false;
        const item = itemBySlug.get(span.workOrderId);
        const inactiveItemPipelineSpan = Boolean(
          item &&
          !ACTIVE_ITEM_STAGES.has(item.stage) &&
          span.stage !== 'coord_inspect' &&
          span.stage !== 'coord_turn',
        );
        const timedOutSpan = !deadOnly && spanPidAlive !== true && spanElapsedMs >= staleAfterMs;

        if (!fromReconciledSession && !deadSpanPid && !inactiveItemPipelineSpan && !timedOutSpan) continue;
        const detailSummary = deadSpanPid || fromReconciledSession
          ? 'Recovered interrupted span (worker not alive)'
          : 'Recovered orphaned execution span';
        const finished = db.finishExecutionSpan(span.spanId, {
          status: 'HALTED',
          endedAt: now,
          detailSummary,
        });
        db.deleteCache(`span_pid:${span.spanId}`);
        if (finished) reconciledSpans.push(finished);
      }
    }

    for (const it of db.listOrchestratorItems({ includeTerminal: true })) {
      if (it.stage !== 'DISCARDED') continue;
      const st = db.getTaskStatus(it.slug);
      if (st?.phase === 'WORKER_RUNNING') {
        db.deleteTaskStatus(it.slug, { eventType: 'orchestrator_reconcile', detail: `${it.id} cleared stale WORKER_RUNNING for discarded item`, timestamp: now });
        clearedStatusSlugs.push(it.slug);
      }
    }

    return { reconciled, reconciledSpans, autoRetried };
  }));
  for (const slug of new Set(clearedStatusSlugs)) {
    removeTaskStatus(repoRoot, slug);
  }
  return res;
}

export function extractPendingHumanDecisionsFromDb(
  db: StateDbHandle,
  allItems: readonly OrchestratorItemRecord[],
): PendingHumanDecisionSummary[] {
  const latestItemBySlug = buildLatestItemBySlug(allItems);
  const openReqs = db.listProtocolMessages({ kind: 'human_decision_request', status: 'OPEN' });
  const out: PendingHumanDecisionSummary[] = [];
  for (const msg of openReqs) {
    let payload: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(msg.payloadJson) as unknown;
      if (isPlainObject(parsed)) payload = parsed;
    } catch { /* ignore malformed payload */ }
    const affectedWorkOrders = Array.isArray(payload['affectedWorkOrders'])
      ? payload['affectedWorkOrders'].filter((x): x is string => typeof x === 'string')
      : (msg.workOrderId && msg.workOrderId !== 'workspace' ? [msg.workOrderId] : []);
    // Keep OPEN requests in the ledger even when none of their tasks can act on them.
    const terminalTargetsOnly = msg.workOrderId !== 'workspace' &&
      [msg.workOrderId, ...affectedWorkOrders].every(id => {
        const item = latestItemBySlug.get(id);
        return item && TERMINAL_STAGES.has(item.stage);
      });
    let sourceChatId: string | null = latestItemBySlug.get(msg.workOrderId)?.sourceChatId ?? null;
    if (!sourceChatId) {
      for (const woId of affectedWorkOrders) {
        const candidateChat = latestItemBySlug.get(woId)?.sourceChatId ?? null;
        if (candidateChat) {
          sourceChatId = candidateChat;
          break;
        }
      }
    }
    sourceChatId ??= db.getWorkOrder(msg.workOrderId)?.sessionId ?? null;
    const rawCount = payload['occurrenceCount'];
    const occurrenceCount = typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount >= 1
      ? Math.trunc(rawCount)
      : 1;
    out.push({
      id: msg.id,
      workOrderId: msg.workOrderId,
      affectedWorkOrders,
      ...(terminalTargetsOnly ? { terminalTargetsOnly } : {}),
      sourceChatId,
      reason: typeof payload['reason'] === 'string' ? payload['reason'] : 'human_decision_required',
      summary: typeof payload['summary'] === 'string' ? payload['summary'] : '',
      options: Array.isArray(payload['options'])
        ? payload['options'].filter((x): x is string => typeof x === 'string')
        : [],
      revision: msg.revision,
      ...(msg.headSha ? { headSha: msg.headSha } : {}),
      ...(typeof payload['guaranteesLost'] === 'string' ? { guaranteesLost: payload['guaranteesLost'] } : {}),
      occurrenceCount,
      createdAt: msg.createdAt,
      updatedAt: msg.updatedAt,
    });
  }
  out.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  return out;
}

/** Returns a consistent read-only snapshot of orchestrator items, active sessions, and dispatch plan. */
export function getOrchestratorSnapshot(
  repoRoot: string,
  opts?: { mergedSince?: number; includeTerminal?: boolean; limits?: OrchestratorLimits; hotspots?: readonly string[]; skipMerge?: boolean },
): OrchestratorSnapshot {
  return withStateDb(repoRoot, (db) => {
    const allItems = db.listOrchestratorItems({ includeTerminal: true });
    const activeSessions = db.listOrchestratorSessions({ status: 'RUNNING' });
    const plan = planStoredDispatches(repoRoot, db, {
      items: allItems, sessions: activeSessions,
      ...(opts?.limits ? { limits: opts.limits } : {}),
      ...(opts?.hotspots ? { hotspots: opts.hotspots } : {}),
      ...(opts?.skipMerge ? { skipMerge: true } : {}),
    });
    const items = opts?.includeTerminal ? allItems : allItems.filter((i) => !TERMINAL_STAGES.has(i.stage));
    const pendingHumanDecisions = extractPendingHumanDecisionsFromDb(db, allItems);
    const since = opts?.mergedSince;
    // Stream merges mark individual items MERGED before the combined review.
    // Only the durable promotion can authorize a chat completion notice.
    const promoted = new Map(since === undefined ? [] : db.listIntegrationBatches({ promotedSince: new Date(since).toISOString() })
      .filter(b => b.integrationHeadSha)
      .map(b => [b.batchId, b] as const));
    const recentPromotions = [...promoted.values()].filter(b => b.stagedSlugs.length > 1)
      .map(b => ({ batchId: b.batchId, chatSessionId: b.chatSessionId, slugs: b.stagedSlugs, head: b.integrationHeadSha! }));
    const recentMerged = since === undefined ? undefined : allItems
      .filter(i => {
        if (i.stage !== 'MERGED' || !i.sourceChatId) return false;
        if (!i.integrationBatchId) return Date.parse(i.updatedAt) >= since;
        const batch = promoted.get(i.integrationBatchId);
        if (!batch || batch.chatSessionId !== i.sourceChatId || batch.stagedSlugs.length > 1) return false;
        // Legacy tasks working directly in their chat worktree never enter staging.
        return (batch.stagedSlugs[0] ?? batch.chatWorktreeSlug) === i.slug;
      })
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
      .map(({ id, slug, stage, sourceChatId, targetBranch, integrationBatchId }) => {
        // Legacy batch items can predate targetBranch. Their promotion is
        // always to the chat worktree, never evidence of a main merge.
        const branch = integrationBatchId
          ? targetBranch || `crucible/${promoted.get(integrationBatchId)!.chatWorktreeSlug}`
          : targetBranch;
        return { id, slug, stage, sourceChatId, ...(branch ? { targetBranch: branch } : {}) };
      });
    return { items, activeSessions, plan, pendingHumanDecisions, ...(recentMerged ? { recentMerged } : {}),
      ...(recentPromotions.length ? { recentPromotions } : {}) };
  });
}
