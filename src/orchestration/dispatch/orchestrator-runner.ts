import { consultProductManager, recordRecoverySignal } from '../triage/product-ledger.js';
import { productAdvisor } from '../triage/product-advisor.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { detectHarnessPayloadTruncation, formatTrialVerdictSummary } from '../../verification/blind/blind-decision.js';
import { runBlindTrial } from '../../verification/blind/blind-engine.js';
import { parseSpecForPlan } from '../../intelligence/indexing/code-index-spec.js';
import { assertSafeSlug, getSpecRelPath, loadConfig, normalizeWinPath, resolveForgeConfig, resolveProjectPaths } from '../../config.js';
import { finishExecutionSpanSafe, startExecutionSpanSafe } from '../../observability/telemetry/execution-telemetry.js';
import {
  ForgeBaseOriginMismatchError,
  ForgeCircuitBreakerError,
  ForgeLaunchStoppedError,
  ForgeWorkerBlockedError,
  ForgeWriteScopeError,
  ForgeProtectedPathsOnlyError,
  ForgeProtectedTargetScopeError,
  ForgeSpecLintError,
  runForgeTask,
} from '../../execution/forge/forge.js';
import { runLifecycleMaintenanceHook } from '../../governance/protocol/lifecycle.js';
import {
  claimNextOrchestratorDispatches,
  completeOrchestratorSession,
  getOrchestratorSnapshot,
  normalizeScopeGlobs,
  planStoredDispatches,
  reconcileStaleOrchestratorSessions,
  type ClaimedOrchestratorDispatch,
  type DeathSpiralDetection,
  type DeferredDispatch,
  type OrchestratorActiveCounts,
  type OrchestratorLimits,
  type OrchestratorSnapshot,
} from '../queue/orchestrator.js';
import {
  evaluateIntegrationEligibility,
  getEvaluationBaseline,
  getOpenAlertsAndEscalationsForWorkOrder,
  hasPendingZeroContextReviewRequest,
  recordIntegrationOutcome,
  recordProductQualityAlert,
  getOrchestratorLogicalView,
  recordScopeEscalation,
  requestHumanDecision,
  sanitizeTextForOrchestrator,
} from '../../governance/protocol/protocol-ledger.js';
import {
  DEFAULT_AUTO_TRIAGE_TIMEOUT_MS,
  listPendingTriageTriggers,
  runAutonomousOrchestratorTriage,
  type AutonomousTriageOutcome,
} from '../triage/orchestrator-triage.js';
import {
  deriveBatchFailureKey,
  integrateChatWorker,
  isChatScopedSessionId,
  MAX_BATCH_INTEGRATION_TRIAGE_ATTEMPTS,
  resetBatchTriageAttemptsIfContextChanged,
  resolveWorkerBaseRef,
  runDeferredChatIntegrationCheck,
  writeBatchTriageState,
} from '../integration/integration-batch.js';
import { withStateDb, type OrchestratorItemRecord, type OrchestratorLane, type OrchestratorSessionRecord, type OrchestratorStage } from '../../infrastructure/database/state-db.js';
import { readTaskStatus } from '../../infrastructure/database/state-snapshot.js';
import type { ArchitecturalTransitionStatus, ArchitecturalTransitionWaiver, TaskKind } from '../../types.js';
import { acceptWorktree, getWorktreePath, listWorktreeChangedFiles, removeWorktreeSafely, resolveDefaultBaseRef, runGit, withRepoLock } from '../../execution/worktree/worktree.js';
import { GitIdentityError } from '../../execution/worktree/git-client.js';
import { evaluateTransitionWaiverEligibility, parseSpecHeaderKindAndTransition } from '../../governance/write-guard/write-guard.js';

export const DEFAULT_ORCHESTRATOR_MAX_TICKS = 20;
export const TRANSITION_CACHE_PREFIX = 'orchestrator:transition:';
export const DEFAULT_TRANSITION_MAX_STEPS = 3;
export const DEFAULT_TRANSITION_MAX_TEMP_NET_LINES = 500;
export const DEFAULT_TRANSITION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface DeclareArchitecturalTransitionInput {
  id: string; title?: string; reason: string; scopeGlobs: readonly string[];
  allowedHubs?: readonly string[]; allowedSlugs?: readonly string[]; retireSlug?: string;
  maxTemporaryNetLines?: number; maxSteps?: number; allowTemporaryCycles?: boolean;
  expiresAt?: string; now?: string;
}

const assertSafeGlobList = (globs: readonly string[], label: string): string[] => {
  const norm = normalizeScopeGlobs(globs);
  for (const g of norm) {
    if (g.includes('\0') || path.isAbsolute(g) || /^[A-Za-z]:/.test(g) || g === '.git' || g.startsWith('.git/') || /(?:^|\/)\.\.(?:\/|$)/.test(g)) {
      throw new Error(`Unsafe ${label} entry: "${g}".`);
    }
  }
  return norm;
};

const parseWaiver = (raw: string): ArchitecturalTransitionWaiver | null => {
  try {
    const p = JSON.parse(raw) as ArchitecturalTransitionWaiver;
    return p && typeof p.id === 'string' && Array.isArray(p.scopeGlobs) && Array.isArray(p.appliedSlugs) ? p : null;
  } catch { return null; }
};

/** Persists a bounded Architectural Transition waiver in SQLite runtime state. */
export function declareArchitecturalTransition(repoRoot: string, input: DeclareArchitecturalTransitionInput): ArchitecturalTransitionWaiver {
  const id = assertSafeSlug(input.id, 'transition id');
  const reason = input.reason.trim();
  if (!reason) throw new Error('Transition waiver reason is required.');
  const scopeGlobs = assertSafeGlobList(input.scopeGlobs, 'scopeGlobs');
  if (scopeGlobs.length === 0) throw new Error('Transition waiver requires at least one scopeGlob.');
  const allowedHubs = input.allowedHubs ? assertSafeGlobList(input.allowedHubs, 'allowedHubs') : undefined;
  const allowedSlugs = input.allowedSlugs?.length ? [...new Set(input.allowedSlugs.map((s) => assertSafeSlug(s, 'allowedSlug')))] : undefined;
  const retireSlug = input.retireSlug ? assertSafeSlug(input.retireSlug, 'retireSlug') : undefined;
  const maxSteps = input.maxSteps ?? DEFAULT_TRANSITION_MAX_STEPS;
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 10) throw new Error('maxSteps must be an integer between 1 and 10.');
  const maxTemporaryNetLines = input.maxTemporaryNetLines ?? DEFAULT_TRANSITION_MAX_TEMP_NET_LINES;
  if (!Number.isInteger(maxTemporaryNetLines) || maxTemporaryNetLines < 1 || maxTemporaryNetLines > 2000) {
    throw new Error('maxTemporaryNetLines must be an integer between 1 and 2000.');
  }
  const nowIso = input.now ?? new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) throw new Error(`Invalid timestamp: "${nowIso}".`);
  const expiresAt = input.expiresAt ?? new Date(nowMs + DEFAULT_TRANSITION_TTL_MS).toISOString();
  if (!Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= nowMs) {
    throw new Error(`Transition expiresAt must be in the future: "${expiresAt}".`);
  }
  const waiver: ArchitecturalTransitionWaiver = {
    id, reason, scopeGlobs, appliedSlugs: [], status: 'active', createdAt: nowIso, expiresAt, maxSteps, maxTemporaryNetLines,
    ...(input.title?.trim() ? { title: input.title.trim() } : {}),
    ...(allowedHubs?.length ? { allowedHubs } : {}),
    ...(allowedSlugs?.length ? { allowedSlugs } : {}),
    ...(retireSlug ? { retireSlug } : {}),
    ...(input.allowTemporaryCycles ? { allowTemporaryCycles: true } : {}),
  };
  withStateDb(normalizeWinPath(repoRoot), (db) => { db.setCache(`${TRANSITION_CACHE_PREFIX}${id}`, JSON.stringify(waiver), nowIso); });
  return waiver;
}

export function getArchitecturalTransition(repoRoot: string, id: string): ArchitecturalTransitionWaiver | null {
  const safeId = assertSafeSlug(id, 'transition id');
  return withStateDb(normalizeWinPath(repoRoot), (db) => {
    const raw = db.getCache(`${TRANSITION_CACHE_PREFIX}${safeId}`);
    return raw ? parseWaiver(raw) : null;
  });
}

export function listArchitecturalTransitions(
  repoRoot: string,
  opts?: { status?: ArchitecturalTransitionStatus },
): ArchitecturalTransitionWaiver[] {
  return withStateDb(normalizeWinPath(repoRoot), (db) => db.listCacheByPrefix(TRANSITION_CACHE_PREFIX)
    .map((e) => parseWaiver(e.value))
    .filter((w): w is ArchitecturalTransitionWaiver => w !== null && (!opts?.status || w.status === opts.status))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)));
}

export function resolveActiveTransitionForTask(
  repoRoot: string,
  params: { slug: string; transitionId?: string; specMarkdown?: string; now?: string },
): ArchitecturalTransitionWaiver | null {
  const requestedId = params.transitionId ?? (params.specMarkdown ? parseSpecHeaderKindAndTransition(params.specMarkdown).transitionId : undefined);
  if (!requestedId) return null;
  const waiver = getArchitecturalTransition(repoRoot, requestedId);
  return evaluateTransitionWaiverEligibility(waiver, { slug: params.slug, ...(params.now ? { now: params.now } : {}) }).active ? waiver : null;
}

export function recordTransitionWaiverApplication(repoRoot: string, id: string, slug: string, now?: string): ArchitecturalTransitionWaiver | null {
  const safeId = assertSafeSlug(id, 'transition id'), safeSlug = assertSafeSlug(slug, 'slug');
  return withStateDb(normalizeWinPath(repoRoot), (db) => db.runInTransaction(() => {
    const raw = db.getCache(`${TRANSITION_CACHE_PREFIX}${safeId}`);
    const w = raw ? parseWaiver(raw) : null;
    if (!w || w.status !== 'active') return w;
    if (!w.appliedSlugs.includes(safeSlug)) w.appliedSlugs.push(safeSlug);
    db.setCache(`${TRANSITION_CACHE_PREFIX}${safeId}`, JSON.stringify(w), now ?? new Date().toISOString());
    return w;
  }));
}

/** Reconciles expired waivers and closes active waivers satisfied by a retireSlug merge or subtractive consolidate merge. */
export function reconcileArchitecturalTransitions(
  repoRoot: string,
  opts?: { mergedSlug?: string; mergedTaskKind?: TaskKind; mergedNetLines?: number; now?: string },
): { reconciled: ArchitecturalTransitionWaiver[]; expired: ArchitecturalTransitionWaiver[] } {
  const nowIso = opts?.now ?? new Date().toISOString(), nowMs = Date.parse(nowIso);
  const reconciled: ArchitecturalTransitionWaiver[] = [], expired: ArchitecturalTransitionWaiver[] = [];
  withStateDb(normalizeWinPath(repoRoot), (db) => db.runInTransaction(() => {
    for (const entry of db.listCacheByPrefix(TRANSITION_CACHE_PREFIX)) {
      const w = parseWaiver(entry.value);
      if (!w || w.status !== 'active') continue;
      if (w.expiresAt && Number.isFinite(Date.parse(w.expiresAt)) && Date.parse(w.expiresAt) <= nowMs) {
        const next: ArchitecturalTransitionWaiver = { ...w, status: 'expired', reconciledAt: nowIso };
        db.setCache(entry.key, JSON.stringify(next), nowIso); expired.push(next); continue;
      }
      const matchesRetire = opts?.mergedSlug !== undefined && w.retireSlug === opts.mergedSlug;
      const matchesSubtractive = opts?.mergedSlug !== undefined && opts.mergedTaskKind === 'consolidate'
        && (opts.mergedNetLines === undefined || opts.mergedNetLines <= 0)
        && (w.appliedSlugs.includes(opts.mergedSlug) || (w.allowedSlugs?.includes(opts.mergedSlug) ?? false));
      if (matchesRetire || matchesSubtractive) {
        const next: ArchitecturalTransitionWaiver = { ...w, status: 'reconciled', reconciledAt: nowIso, reconciledBySlug: opts.mergedSlug! };
        db.setCache(entry.key, JSON.stringify(next), nowIso); reconciled.push(next);
      }
    }
  }));
  return { reconciled, expired };
}

export function cancelArchitecturalTransition(repoRoot: string, id: string, now?: string): ArchitecturalTransitionWaiver | null {
  const safeId = assertSafeSlug(id, 'transition id'), nowIso = now ?? new Date().toISOString();
  return withStateDb(normalizeWinPath(repoRoot), (db) => db.runInTransaction(() => {
    const raw = db.getCache(`${TRANSITION_CACHE_PREFIX}${safeId}`);
    const w = raw ? parseWaiver(raw) : null;
    if (!w) return null;
    const next: ArchitecturalTransitionWaiver = { ...w, status: 'cancelled', reconciledAt: nowIso };
    db.setCache(`${TRANSITION_CACHE_PREFIX}${safeId}`, JSON.stringify(next), nowIso);
    return next;
  }));
}

/** Resolves task kind and eligible active transition waiver to pass into `verifyWorkspace` / `evaluateSpecWriteGuard`. */
export function buildOrchestratorVerifyContext(
  repoRoot: string,
  params: { slug: string; specMarkdown?: string; transitionId?: string; now?: string },
): { taskKind?: TaskKind; transitionWaiver: ArchitecturalTransitionWaiver | null } {
  const header = params.specMarkdown ? parseSpecHeaderKindAndTransition(params.specMarkdown) : {};
  const transitionWaiver = resolveActiveTransitionForTask(repoRoot, {
    slug: params.slug,
    ...(params.transitionId ?? header.transitionId ? { transitionId: (params.transitionId ?? header.transitionId)! } : {}),
    ...(params.now ? { now: params.now } : {}),
  });
  return { ...(header.taskKind ? { taskKind: header.taskKind } : {}), transitionWaiver };
}

export type OrchestratorRunMode = 'once' | 'drain';

export interface OrchestratorWorkerOutcome {
  outcome: 'COMPLETED' | 'FAILED';
  specPath?: string | null;
  scopeGlobs?: readonly string[];
  blockedReason?: string | null;
  note?: string | null;
  recoverable?: boolean;
  nextStage?: OrchestratorStage;
  launchInterrupted?: boolean;
}

export interface OrchestratorWorkerContext {
  repoRoot: string;
  workerRef: string;
  signal?: AbortSignal;
  activeTransition?: ArchitecturalTransitionWaiver | null;
  decoupleReview?: boolean;
}

export type OrchestratorWorkerFn = (
  dispatch: ClaimedOrchestratorDispatch,
  ctx: OrchestratorWorkerContext,
) => Promise<OrchestratorWorkerOutcome>;

export interface OrchestratorWorkerAdapters {
  runDesign?: OrchestratorWorkerFn;
  runImpl?: OrchestratorWorkerFn;
  runReview?: OrchestratorWorkerFn;
  runMerge?: OrchestratorWorkerFn;
}

export interface OrchestratorTickOptions {
  limits?: OrchestratorLimits;
  hotspots?: readonly string[];
  skipMerge?: boolean;
  workerRef?: string;
  now?: string;
  signal?: AbortSignal;
  adapters?: OrchestratorWorkerAdapters;
  autoRecover?: boolean;
  maxAutoRecoveries?: number;
  autoTriage?: boolean;
  decoupleReview?: boolean;
  triageFn?: typeof runAutonomousOrchestratorTriage;
}

export interface OrchestratorTickItemResult {
  item: OrchestratorItemRecord;
  session: OrchestratorSessionRecord;
  lane: OrchestratorLane;
  outcome: 'COMPLETED' | 'FAILED';
  recovered?: boolean;
  deathSpiral?: DeathSpiralDetection;
  error?: string;
}

export interface OrchestratorTickResult {
  claimedCount: number;
  results: OrchestratorTickItemResult[];
  deferred: DeferredDispatch[];
  activeCounts: OrchestratorActiveCounts;
  triaged?: AutonomousTriageOutcome[];
}

export interface OrchestratorLoopOptions extends Omit<OrchestratorTickOptions, 'now'> {
  mode?: OrchestratorRunMode;
  maxTicks?: number;
  now?: string | (() => string);
}

export interface OrchestratorLoopResult {
  mode: OrchestratorRunMode;
  ticksExecuted: number;
  claimedCount: number;
  completed: OrchestratorTickItemResult[];
  failed: OrchestratorTickItemResult[];
  stoppedByLimit: boolean;
  snapshot: OrchestratorSnapshot;
  triaged?: AutonomousTriageOutcome[];
}

const NON_RECOVERABLE_IMPL_ERROR_NAMES = new Set<string>([
  'ForgeBaseOriginMismatchError',
  'ForgeCircuitBreakerError',
  'ForgeSpecLintError',
  'ForgeWriteScopeError',
  'ForgeProtectedPathsOnlyError',
  'ForgeProtectedTargetScopeError',
]);

/** Returns true when an impl-lane error is a deterministic non-recoverable Forge error. */
export function isNonRecoverableImplError(err: unknown): boolean {
  return (
    err instanceof ForgeBaseOriginMismatchError ||
    err instanceof ForgeCircuitBreakerError ||
    err instanceof ForgeSpecLintError ||
    err instanceof ForgeProtectedPathsOnlyError ||
    err instanceof ForgeProtectedTargetScopeError ||
    (err instanceof Error && NON_RECOVERABLE_IMPL_ERROR_NAMES.has(err.name))
  );
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function resolveContainedSpecPath(repoRoot: string, specRel: string): string {
  const root = normalizeWinPath(repoRoot);
  const abs = path.resolve(root, specRel);
  const rel = path.relative(root, abs);
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Refusing to access spec path outside repository root: "${specRel}".`);
  }
  return abs;
}

function renderInitialSpecDraft(item: OrchestratorItemRecord): string {
  const lines: string[] = [
    `# ${item.title} (\`${item.slug}\`)`,
    '',
    `- **Complexity:** \`${item.complexity}\``,
  ];
  if (item.scopeGlobs.length > 0) {
    lines.push(`- **Target Scope:** ${item.scopeGlobs.map((g) => `\`${g}\``).join(', ')}`);
  }
  lines.push('', '## Request', '', item.requestText.trim() || item.title, '');
  return lines.join('\n');
}

/** Default design lane worker: resolves existing spec (extracting Target Scope) or creates an initial draft. */
export async function defaultDesignWorker(
  dispatch: ClaimedOrchestratorDispatch,
  ctx: OrchestratorWorkerContext,
): Promise<OrchestratorWorkerOutcome> {
  const root = normalizeWinPath(ctx.repoRoot);
  const rawSpecRel = dispatch.item.specPath?.trim() || getSpecRelPath(resolveProjectPaths(root), dispatch.item.slug);
  const specRel = rawSpecRel.replace(/\\/g, '/');
  const specAbs = resolveContainedSpecPath(root, specRel);

  if (fs.existsSync(specAbs)) {
    const markdown = fs.readFileSync(specAbs, 'utf8');
    let scopeGlobs: readonly string[] | undefined;
    if (dispatch.item.scopeGlobs.length === 0) {
      const parsed = parseSpecForPlan(markdown, specRel);
      const extracted = normalizeScopeGlobs([...parsed.allowedFiles, ...parsed.allowedGlobs]);
      if (extracted.length > 0) scopeGlobs = extracted;
    } else {
      scopeGlobs = dispatch.item.scopeGlobs;
    }
    return {
      outcome: 'COMPLETED',
      specPath: specRel,
      ...(scopeGlobs !== undefined ? { scopeGlobs } : {}),
      note: `Resolved existing spec at ${specRel}`,
    };
  }

  fs.mkdirSync(path.dirname(specAbs), { recursive: true });
  fs.writeFileSync(specAbs, renderInitialSpecDraft(dispatch.item), 'utf8');
  return {
    outcome: 'COMPLETED',
    specPath: specRel,
    ...(dispatch.item.scopeGlobs.length > 0 ? { scopeGlobs: dispatch.item.scopeGlobs } : {}),
    note: `Created initial spec draft at ${specRel}`,
  };
}

/** Default implementation lane worker: runs `runForgeTask` in quiet mode and emits C7 on scope blocks. */
export async function defaultImplWorker(
  dispatch: ClaimedOrchestratorDispatch,
  ctx: OrchestratorWorkerContext,
  deps?: { runForge?: typeof runForgeTask; runBlind?: typeof runBlindTrial },
): Promise<OrchestratorWorkerOutcome> {
  const root = normalizeWinPath(ctx.repoRoot);
  const config = loadConfig(root);
  const forgeCfg = resolveForgeConfig(config);
  const wantsZeroContext = hasPendingZeroContextReviewRequest(root, dispatch.item.slug);
  if (wantsZeroContext) {
    const wtPath = getWorktreePath(root, dispatch.item.slug);
    const prevStatus = readTaskStatus(root, dispatch.item.slug);
    if (fs.existsSync(path.join(wtPath, '.git')) && prevStatus?.phase !== 'VERIFY_FAILED') {
      const zcTrial = await (deps?.runBlind ?? runBlindTrial)({
        repoRoot: root,
        slug: dispatch.item.slug,
        config,
        zeroContext: true,
        noCache: true,
      });
      if (zcTrial.canMerge) {
        return { outcome: 'COMPLETED', note: `Zero-context review passed (${dispatch.item.slug})` };
      }
      if (zcTrial.deterministicPassed) {
        const verdictSummary = formatTrialVerdictSummary(zcTrial, config.minBlockingSeverity);
        return {
          outcome: 'FAILED',
          blockedReason: `Zero-context review requested action (${verdictSummary})`,
          note: `Zero-context review: ${verdictSummary}`,
        };
      }
      // Deterministic verification failed: fall through to runForgeTask so Surgeon can fix it first.
    }
  }
  let result: Awaited<ReturnType<typeof runForgeTask>>;
  const workerBaseRef = dispatch.item.integrationBatchId && isChatScopedSessionId(dispatch.item.sourceChatId)
    ? await resolveWorkerBaseRef(root, dispatch.item, config)
    : undefined;
  const shouldDecoupleReview = ctx.decoupleReview === true && forgeCfg.defaultReview && !wantsZeroContext;
  try {
    result = await (deps?.runForge ?? runForgeTask)({
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      repoRoot: root,
      slug: dispatch.item.slug,
      ...(workerBaseRef ? { baseRef: workerBaseRef } : {}),
      config,
      complexity: dispatch.item.complexity,
      ...(dispatch.item.workerProfile ? { profile: dispatch.item.workerProfile } : {}),
      autoMerge: false,
      runBlind: shouldDecoupleReview ? false : forgeCfg.defaultReview,
      ...(wantsZeroContext ? { zeroContext: true } : {}),
      ...(forgeCfg.reviewEvaluators ? { evaluatorIds: forgeCfg.reviewEvaluators } : {}),
      progressMode: 'quiet',
    });
  } catch (err: unknown) {
    if (err instanceof ForgeLaunchStoppedError || err instanceof ForgeWorkerBlockedError || err instanceof GitIdentityError) {
      return { launchInterrupted: err instanceof ForgeLaunchStoppedError, outcome: 'FAILED', blockedReason: err.message, recoverable: false, nextStage: 'BLOCKED' };
    }
    if (ctx.signal?.aborted && err === ctx.signal.reason) {
      return { outcome: 'FAILED', blockedReason: 'Context preparation cancelled', recoverable: false };
    }
    if (err instanceof ForgeWriteScopeError || err instanceof ForgeProtectedPathsOnlyError || err instanceof ForgeProtectedTargetScopeError) {
      try {
        if (getEvaluationBaseline(root, dispatch.item.slug, config)) {
          recordScopeEscalation(root, {
            workOrderId: dispatch.item.slug,
            blockerKind: 'governance-protected',
            rawBlockedPaths: err instanceof ForgeWriteScopeError ? [] : err.restoredPaths,
            summary: err instanceof ForgeWriteScopeError ? err.message : `Implementation attempted edits outside permitted domain scope for "${dispatch.item.slug}".`,
            options: ['Approve governance boundary change (Tier 3)', 'Revise WorkOrder scope'],
            config,
          });
        }
      } catch { /* fail-safe escalation recording */ }
    }
    throw err;
  }
  if (result.canMerge) {
    return {
      outcome: 'COMPLETED',
      ...(shouldDecoupleReview && result.outcome !== 'NO_CHANGE_NEEDED' ? { nextStage: 'REVIEW_QUEUED' as const } : {}),
      note: result.surgeonSummary.trim() || `Verification passed (${dispatch.item.slug})`,
    };
  }
  const harnessFailure = result.nonRetryableHarnessFailure
    ?? (result.trial ? detectHarnessPayloadTruncation(result.trial, config.minBlockingSeverity) : null);
  if (harnessFailure) {
    const blockedReason = `Harness payload/truncation (${harnessFailure.code}): ${harnessFailure.reason}`;
    return {
      outcome: 'FAILED',
      blockedReason,
      note: result.digest.trim() || blockedReason,
      recoverable: false,
    };
  }
  const failedStep = result.verification.steps.find((s) => !s.passed);
  const blockedReason = failedStep
    ? `Verification failed [${failedStep.step}]: ${failedStep.detail}`
    : (result.digest.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() || `Verification failed for "${dispatch.item.slug}"`);
  const openTriggers = getOpenAlertsAndEscalationsForWorkOrder(root, dispatch.item.slug);
  const hasOpenTrigger = openTriggers.alerts.length > 0 || openTriggers.escalations.length > 0;
  return {
    outcome: 'FAILED',
    blockedReason,
    note: result.digest.trim() || blockedReason,
    ...(hasOpenTrigger || result.outcome === 'NO_CHANGE_NEEDED' ? { recoverable: false } : {}),
  };
}

/** Default review lane worker: runs blind audit independently after `impl` releases its scope lock. */
export async function defaultReviewWorker(
  dispatch: ClaimedOrchestratorDispatch,
  ctx: OrchestratorWorkerContext,
  deps?: { runBlind?: typeof runBlindTrial },
): Promise<OrchestratorWorkerOutcome> {
  const root = normalizeWinPath(ctx.repoRoot);
  const config = loadConfig(root);
  const forgeCfg = resolveForgeConfig(config);
  const wantsZeroContext = hasPendingZeroContextReviewRequest(root, dispatch.item.slug);
  const workerBaseRef = dispatch.item.integrationBatchId && isChatScopedSessionId(dispatch.item.sourceChatId)
    ? await resolveWorkerBaseRef(root, dispatch.item, config)
    : undefined;
  const trial = await (deps?.runBlind ?? runBlindTrial)({
    repoRoot: root,
    slug: dispatch.item.slug,
    ...(workerBaseRef ? { baseRefOverride: workerBaseRef } : {}),
    config,
    complexity: dispatch.item.complexity,
    ...(wantsZeroContext ? { zeroContext: true, noCache: true } : {}),
    ...(forgeCfg.reviewEvaluators ? { evaluatorIds: forgeCfg.reviewEvaluators } : {}),
  });
  if (trial.canMerge) {
    return { outcome: 'COMPLETED', note: `Review approved (${dispatch.item.slug})` };
  }
  const harnessFailure = detectHarnessPayloadTruncation(trial, config.minBlockingSeverity);
  if (harnessFailure) {
    const blockedReason = `Harness payload/truncation (${harnessFailure.code}): ${harnessFailure.reason}`;
    return {
      outcome: 'FAILED',
      blockedReason,
      note: blockedReason,
      recoverable: false,
    };
  }
  const verdictSummary = formatTrialVerdictSummary(trial, config.minBlockingSeverity);
  const openTriggers = getOpenAlertsAndEscalationsForWorkOrder(root, dispatch.item.slug);
  const hasOpenTrigger = openTriggers.alerts.length > 0 || openTriggers.escalations.length > 0;
  if (!trial.deterministicPassed) {
    const failedVerifySteps = (readTaskStatus(root, dispatch.item.slug)?.verification?.steps ?? [])
      .filter((s) => !s.passed && !s.skipped);
    const detail = failedVerifySteps.length > 0
      ? `Review pre-verify failed [${failedVerifySteps.map((s) => s.step).join(', ')}]: ${failedVerifySteps[0]!.detail.replace(/\s+/g, ' ').trim().slice(0, 200)}`
      : `Review pre-verify failed (${verdictSummary})`;
    return {
      outcome: 'FAILED',
      blockedReason: detail,
      note: detail,
      ...(hasOpenTrigger ? { recoverable: false } : {}),
    };
  }
  return {
    outcome: 'FAILED',
    blockedReason: `Review requested action (${verdictSummary})`,
    note: `Review: ${verdictSummary}`,
    ...(hasOpenTrigger ? { recoverable: false } : {}),
  };
}

/** Default merge lane worker: enforces C9 integration eligibility for managed WorkOrders before `acceptWorktree`. */
export async function defaultMergeWorker(
  dispatch: ClaimedOrchestratorDispatch,
  ctx: OrchestratorWorkerContext,
): Promise<OrchestratorWorkerOutcome> {
  const root = normalizeWinPath(ctx.repoRoot);
  const config = loadConfig(root);
  const managed = (() => {
    try { return getEvaluationBaseline(root, dispatch.item.slug, config); } catch { return null; }
  })();
  const ownerSessionId = managed?.workOrder.sessionId?.trim() || null;
  const itemChatId = dispatch.item.sourceChatId?.trim() || null;
  if (isChatScopedSessionId(ownerSessionId) && itemChatId && ownerSessionId !== itemChatId) {
    const msg = `Chat ownership mismatch for "${dispatch.item.slug}": WorkOrder owner="${ownerSessionId}", queue sourceChatId="${itemChatId}".`;
    return { outcome: 'FAILED', blockedReason: msg, note: msg, recoverable: false };
  }
  const isChatScoped = isChatScopedSessionId(ownerSessionId) || isChatScopedSessionId(itemChatId);
  if (isChatScoped && !dispatch.item.integrationBatchId) {
    const msg = `Chat-scoped task "${dispatch.item.slug}" cannot auto-merge into main without an integration batch.`;
    return { outcome: 'FAILED', blockedReason: msg, note: msg, recoverable: false };
  }
  if (managed) {
    try {
      const wtPath = getWorktreePath(root, dispatch.item.slug);
      const baseRef = dispatch.item.integrationBatchId && isChatScopedSessionId(itemChatId)
        ? await resolveWorkerBaseRef(root, dispatch.item, config)
        : await resolveDefaultBaseRef(root);
      const candidateSha = await runGit(wtPath, ['rev-parse', 'HEAD']).catch(() => '');
      const changedFiles = await listWorktreeChangedFiles(wtPath, baseRef).catch(() => [] as string[]);
      const check = evaluateIntegrationEligibility(root, {
        workOrderId: dispatch.item.slug,
        candidateSha,
        changedFiles,
        expectedOwnerChatId: isChatScoped ? (ownerSessionId ?? itemChatId) : null,
        targetBranch: dispatch.item.targetBranch ?? baseRef,
        minBlockingSeverity: config.minBlockingSeverity,
      });
      if (check.status === 'AWAITING_HUMAN_APPROVAL') {
        const msg = check.reasons.join(' ');
        recordIntegrationOutcome(root, {
          workOrderId: dispatch.item.slug,
          outcome: 'AWAITING_HUMAN_APPROVAL',
          summary: msg,
        });
        return { outcome: 'FAILED', blockedReason: msg, note: msg, recoverable: false };
      }
      if (!check.eligible) {
        const msg = `Integration gate blocked: ${check.reasons.join('; ')}`;
        return { outcome: 'FAILED', blockedReason: msg, note: msg, recoverable: false };
      }
    } catch (err: unknown) {
      const msg = errorMessage(err);
      return { outcome: 'FAILED', blockedReason: msg, note: msg, recoverable: false };
    }
  }
  if (dispatch.item.integrationBatchId && isChatScopedSessionId(itemChatId)) {
    const batchRes = await integrateChatWorker({ repoRoot: root, item: dispatch.item, config });
    if (batchRes.outcome === 'STAGED') {
      return {
        outcome: 'COMPLETED',
        nextStage: 'STAGED',
        note: `Staged into ${batchRes.stagingSlug} (${batchRes.stagedCount}/${batchRes.totalCount})`,
      };
    }
    if (batchRes.outcome === 'PROMOTED') {
      return {
        outcome: 'COMPLETED',
        nextStage: 'MERGED',
        note: batchRes.deferredIntegrationPending
          ? `Stream-integrated into session worktree ${batchRes.batch.chatWorktreeSlug} (${batchRes.mergedCommitSha.slice(0, 7)}) [${batchRes.promotedCount ?? 1}/${batchRes.totalCount ?? 1}; deferred integration pending]`
          : `Integrated into session worktree ${batchRes.batch.chatWorktreeSlug} (${batchRes.mergedCommitSha.slice(0, 7)})`,
      };
    }
    if (batchRes.outcome === 'READY_TO_PROMOTE') {
      if (batchRes.batch.stagingSlug === null && batchRes.batch.stagedSlugs.includes(dispatch.item.slug)) {
        return {
          outcome: 'COMPLETED',
          nextStage: 'MERGED',
          note: `Integrated into session worktree ${batchRes.batch.chatWorktreeSlug}; deferred integration paused: ${batchRes.error}`,
        };
      }
      return {
        outcome: 'COMPLETED',
        nextStage: 'AWAITING_MERGE_APPROVAL',
        blockedReason: batchRes.error,
        note: batchRes.error,
      };
    }
    if (batchRes.outcome === 'INTEGRATION_FAILED') {
      if (batchRes.batch.stagingSlug === null && batchRes.batch.stagedSlugs.includes(dispatch.item.slug)) {
        return {
          outcome: 'COMPLETED',
          nextStage: 'MERGED',
          note: `Integrated into session worktree ${batchRes.batch.chatWorktreeSlug}; deferred integration ${batchRes.phase} failed: ${batchRes.failureReason}`,
        };
      }
      return {
        outcome: 'FAILED',
        blockedReason: batchRes.failureReason,
        note: batchRes.failureReason,
        recoverable: false,
      };
    }
    return {
      outcome: 'FAILED',
      blockedReason: batchRes.error,
      note: batchRes.error,
      ...(batchRes.recoverable !== undefined ? { recoverable: batchRes.recoverable } : {}),
    };
  }
  const mergeStart = Date.now();
  const mergeSpanId = startExecutionSpanSafe(root, {
    workOrderId: dispatch.item.slug,
    chatSessionId: dispatch.item.sourceChatId ?? null,
    actor: 'M',
    stage: 'merge',
    detailSummary: `merge ${dispatch.item.slug}`,
  });
  try {
    const res = await acceptWorktree({ repoRoot: root, slug: dispatch.item.slug });
    finishExecutionSpanSafe(root, mergeSpanId, {
      status: 'PASSED',
      durationMs: Math.max(0, Date.now() - mergeStart),
      detailSummary: `Merged ${res.mergedCommitSha}`,
    });
    if (managed) {
      try {
        recordIntegrationOutcome(root, {
          workOrderId: dispatch.item.slug,
          outcome: 'MERGED',
          mergedCommitSha: res.mergedCommitSha,
          summary: `Merged ${dispatch.item.slug} successfully.`,
        });
      } catch { /* best-effort outcome log */ }
    }
    return {
      outcome: 'COMPLETED',
      note: `Merged ${res.mergedCommitSha}`,
    };
  } catch (err: unknown) {
    const msg = errorMessage(err);
    finishExecutionSpanSafe(root, mergeSpanId, {
      status: 'FAILED',
      durationMs: Math.max(0, Date.now() - mergeStart),
      detailSummary: msg.slice(0, 140),
    });
    if (managed) {
      try {
        const kind = err instanceof Error ? err.message : msg;
        recordIntegrationOutcome(root, {
          workOrderId: dispatch.item.slug,
          outcome: !/^Rebase failed /i.test(kind) && /rebase conflict|after rebasing/i.test(kind) ? 'REBASE_OR_VERIFY_FAILED' : 'ESCALATED_FAILED',
          summary: msg,
        });
      } catch { /* best-effort outcome log */ }
    }
    return {
      outcome: 'FAILED',
      blockedReason: msg,
      note: msg,
    };
  }
}

interface AutoRecoverParams {
  autoRecover: boolean;
  maxAutoRecoveries?: number;
}

function resolveAutoRecoverParams(opts?: Pick<OrchestratorTickOptions, 'autoRecover' | 'maxAutoRecoveries'>): AutoRecoverParams {
  const explicitMax = opts?.maxAutoRecoveries !== undefined && Number.isFinite(opts.maxAutoRecoveries)
    ? Math.max(0, Math.trunc(opts.maxAutoRecoveries))
    : undefined;
  const autoRecover = opts?.autoRecover !== false && (explicitMax === undefined || explicitMax > 0);
  return {
    autoRecover,
    ...(explicitMax !== undefined ? { maxAutoRecoveries: explicitMax } : {}),
  };
}

async function executeDispatchedWorker(
  repoRoot: string,
  dispatch: ClaimedOrchestratorDispatch,
  adapters: OrchestratorWorkerAdapters | undefined,
  ctx: OrchestratorWorkerContext,
  recovery: AutoRecoverParams,
  now?: string,
): Promise<OrchestratorTickItemResult> {
  const lane = dispatch.session.lane;
  const worker: OrchestratorWorkerFn = lane === 'design'
    ? (adapters?.runDesign ?? defaultDesignWorker)
    : lane === 'impl'
      ? (adapters?.runImpl ?? defaultImplWorker)
      : lane === 'review'
        ? (adapters?.runReview ?? defaultReviewWorker)
        : (adapters?.runMerge ?? defaultMergeWorker);

  let outcome: OrchestratorWorkerOutcome;
  let caughtError: string | undefined;
  const specRel = dispatch.item.specPath?.trim() || getSpecRelPath(resolveProjectPaths(repoRoot), dispatch.item.slug);
  let specMd: string | undefined;
  try {
    const abs = resolveContainedSpecPath(repoRoot, specRel);
    if (fs.existsSync(abs)) specMd = fs.readFileSync(abs, 'utf8');
  } catch { /* ignore unreadable spec */ }
  const verifyCtx = buildOrchestratorVerifyContext(repoRoot, {
    slug: dispatch.item.slug,
    ...(specMd ? { specMarkdown: specMd } : {}),
    ...(now ? { now } : {}),
  });
  const workerCtx: OrchestratorWorkerContext = { ...ctx, activeTransition: verifyCtx.transitionWaiver };
  try {
    outcome = await worker(dispatch, workerCtx);
  } catch (err: unknown) {
    const msg = errorMessage(err);
    caughtError = msg;
    outcome = {
      outcome: 'FAILED',
      blockedReason: msg,
      note: msg,
      ...(lane === 'impl' && isNonRecoverableImplError(err) ? { recoverable: false } : {}),
    };
  }
  if (outcome.outcome === 'COMPLETED') {
    if (lane === 'impl' && verifyCtx.transitionWaiver) {
      recordTransitionWaiverApplication(repoRoot, verifyCtx.transitionWaiver.id, dispatch.item.slug, now);
    } else if (lane === 'merge') {
      reconcileArchitecturalTransitions(repoRoot, {
        mergedSlug: dispatch.item.slug,
        ...(verifyCtx.taskKind ? { mergedTaskKind: verifyCtx.taskKind } : {}),
        ...(now ? { now } : {}),
      });
    }
  }

  const completed = completeOrchestratorSession(repoRoot, {
    sessionId: dispatch.session.id,
    outcome: outcome.outcome,
    ...(outcome.specPath !== undefined ? { specPath: outcome.specPath } : {}),
    ...(outcome.scopeGlobs !== undefined ? { scopeGlobs: outcome.scopeGlobs } : {}),
    ...(outcome.blockedReason !== undefined ? { blockedReason: outcome.blockedReason } : {}),
    ...(outcome.note !== undefined ? { note: outcome.note } : {}),
    autoRecover: recovery.autoRecover,
    ...(recovery.maxAutoRecoveries !== undefined ? { maxAutoRecoveries: recovery.maxAutoRecoveries } : {}),
    ...(outcome.recoverable !== undefined ? { recoverable: outcome.recoverable } : {}),
    ...(outcome.nextStage ? { nextStageOverride: outcome.nextStage } : {}),
    ...(outcome.launchInterrupted ? { launchInterrupted: true } : {}),
    ...(now ? { now } : {}),
  });

  if (outcome.outcome === 'COMPLETED' && (lane === 'review' || lane === 'impl')) {
    recordRecoverySignal(repoRoot, { id: completed.session.id, workOrderId: completed.item.slug,
      at: completed.session.endedAt ?? now ?? new Date().toISOString(), stage: lane === 'impl' ? 'implementation' : 'review',
      outcome: 'pass', summary: 'Completed' });
  }
  const errorText = caughtError ?? (outcome.outcome === 'FAILED' ? (outcome.blockedReason ?? outcome.note ?? `${lane}_failed`) : undefined);
  return {
    item: completed.item,
    session: completed.session,
    lane,
    outcome: outcome.outcome,
    ...(completed.recovered ? { recovered: true } : {}),
    ...(completed.deathSpiral ? { deathSpiral: completed.deathSpiral } : {}),
    ...(errorText ? { error: errorText } : {}),
  };
}

async function executeDispatchedWorkerWithFallback(
  repoRoot: string,
  dispatch: ClaimedOrchestratorDispatch,
  adapters: OrchestratorWorkerAdapters | undefined,
  ctx: OrchestratorWorkerContext,
  recovery: AutoRecoverParams,
  now?: string,
): Promise<OrchestratorTickItemResult> {
  try {
    return await executeDispatchedWorker(repoRoot, dispatch, adapters, ctx, recovery, now);
  } catch (err: unknown) {
    const msg = errorMessage(err);
    try {
      const fallback = completeOrchestratorSession(repoRoot, {
        sessionId: dispatch.session.id,
        outcome: 'FAILED',
        blockedReason: msg,
        note: msg,
        autoRecover: recovery.autoRecover,
        ...(recovery.maxAutoRecoveries !== undefined ? { maxAutoRecoveries: recovery.maxAutoRecoveries } : {}),
        ...(dispatch.session.lane === 'impl' && isNonRecoverableImplError(err) ? { recoverable: false } : {}),
        ...(now ? { now } : {}),
      });
      return {
        item: fallback.item,
        session: fallback.session,
        lane: dispatch.session.lane,
        outcome: 'FAILED',
        ...(fallback.recovered ? { recovered: true } : {}),
        ...(fallback.deathSpiral ? { deathSpiral: fallback.deathSpiral } : {}),
        error: msg,
      };
    } catch (fallbackErr: unknown) {
      const fallbackMsg = errorMessage(fallbackErr);
      const combinedError = fallbackMsg === msg ? msg : `${msg} (fallback finalize failed: ${fallbackMsg})`;
      const nowTs = now ?? new Date().toISOString();
      let latestItem: OrchestratorItemRecord | null = null;
      let latestSession: OrchestratorSessionRecord | null = null;
      try {
        const latest = withStateDb(repoRoot, (db) => ({
          item: db.getOrchestratorItem(dispatch.item.id),
          session: db.getOrchestratorSession(dispatch.session.id),
        }));
        latestItem = latest.item;
        latestSession = latest.session;
      } catch { /* keep synthetic fallback records when DB is unreadable */ }
      return {
        item: latestItem ?? {
          ...dispatch.item,
          stage: 'BLOCKED',
          blockedReason: combinedError,
          activeSessionId: null,
          updatedAt: nowTs,
        },
        session: latestSession ?? {
          ...dispatch.session,
          status: 'FAILED',
          endedAt: nowTs,
          note: combinedError,
        },
        lane: dispatch.session.lane,
        outcome: 'FAILED',
        error: combinedError,
      };
    }
  }
}

async function runPostCompletionTriage(params: {
  root: string;
  results: readonly OrchestratorTickItemResult[];
  autoTriage: boolean;
  triageFn?: typeof runAutonomousOrchestratorTriage;
  now?: string;
  activeBatchIds?: ReadonlySet<string>;
  includePendingTriggers?: boolean;
}): Promise<AutonomousTriageOutcome[]> {
  const { root, results, autoTriage } = params;
  const recordTriageErrorEvent = (slug: string, detail: string, ts: string): void => {
    try {
      withStateDb(root, (db) => {
        db.appendTaskEvent({
          slug,
          eventType: 'orchestrator_triage_error',
          detail: detail.slice(0, 320),
          timestamp: ts,
        });
      });
    } catch { /* ignore telemetry write failure */ }
  };

  const triaged: AutonomousTriageOutcome[] = [];
  const deathSpiralSlugs = new Set<string>();
  for (const r of results) {
    if (r.outcome !== 'FAILED' || !r.deathSpiral) continue;
    deathSpiralSlugs.add(r.item.slug);
    const lastErr = (r.error ?? r.item.blockedReason ?? 'unknown').slice(0, 180);
    const summary = `Death-spiral guard tripped for "${r.item.slug}" (${r.deathSpiral.reason}: ${r.deathSpiral.totalFailures} failures, ${r.deathSpiral.consecutiveIdentical} consecutive identical). Last error: ${lastErr}`;
    try {
      const hreq = requestHumanDecision(root, {
        workOrderId: r.item.slug,
        affectedWorkOrders: [r.item.slug],
        reason: 'death_spiral_detected',
        summary,
        options: [
          `Investigate root cause and retry (/queue retry ${r.item.slug})`,
          'Revise WorkOrder requirements or scope',
          `Cancel task (/queue cancel ${r.item.slug})`,
        ],
        preserveItemStage: true,
        ...(params.now ? { now: params.now } : {}),
      });
      triaged.push({
        workOrderId: r.item.slug,
        triggerId: hreq.id,
        triggerKind: 'product_quality_alert',
        status: 'escalated_human',
        attempt: r.deathSpiral.totalFailures,
        summary,
      });
    } catch (err: unknown) {
      recordTriageErrorEvent(r.item.slug, `death-spiral escalation failed: ${errorMessage(err)}`, params.now ?? new Date().toISOString());
    }
  }

  if (!autoTriage) return triaged;

  for (const r of results) {
    if (r.outcome !== 'FAILED' || (r.lane !== 'impl' && r.lane !== 'review') || r.deathSpiral || deathSpiralSlugs.has(r.item.slug)) continue;
    if (/Domain write scope blocked implementation/i.test(r.item.blockedReason ?? '')) continue;
    try {
      // A verdict or C5 feedback already observed in this review is the authoritative sample.
      if (r.lane === 'review' && withStateDb(root, db =>
        db.listProtocolMessages({ kind: 'pm_progress', workOrderId: r.item.slug, limit: 24 }).some(m =>
          m.createdAt >= r.session.startedAt && JSON.parse(m.payloadJson).stage === 'review'))) continue;
      const at = r.session.endedAt ?? params.now ?? new Date().toISOString();
      const signal = recordRecoverySignal(root, { id: r.session.id, workOrderId: r.item.slug, at,
        stage: r.lane === 'impl' ? 'implementation' : 'review', outcome: 'fail', summary: r.error ?? r.session.note ?? r.outcome }, Boolean(r.recovered));
      if (!signal || !r.recovered) continue;
      // Custom triage adapters own their provider. Never launch a live model behind them.
      const config = loadConfig(root);
      const advisor = params.triageFn ? undefined : productAdvisor({ root, workOrderId: r.item.slug,
        revision: signal.wo.revision, sessionId: signal.wo.sessionId,
        essential: getOrchestratorLogicalView(root, config).essentialPurpose,
        timeoutMs: DEFAULT_AUTO_TRIAGE_TIMEOUT_MS, env: process.env, config });
      await consultProductManager(root, signal.id, at, advisor);
    } catch (err) {
      recordTriageErrorEvent(r.item.slug, errorMessage(err), params.now ?? new Date().toISOString());
    }
  }

  for (const r of results) {
    if (
      r.outcome !== 'FAILED'
      || r.recovered
      || r.deathSpiral
      || deathSpiralSlugs.has(r.item.slug)
      || !(r.lane === 'review' || (r.lane === 'impl' && r.item.stage === 'VERIFY_FAILED'))
    ) {
      continue;
    }
    try {
      const open = getOpenAlertsAndEscalationsForWorkOrder(root, r.item.slug);
      if (open.alerts.length > 0 || open.escalations.length > 0) continue;
      if (/Domain write scope blocked implementation/i.test(r.item.blockedReason ?? '')) continue;
      const autoAlertCtx = withStateDb(root, (db) => {
        const wo = db.getWorkOrder(r.item.slug);
        if (!wo || wo.status === 'MERGED' || wo.status === 'CANCELLED' || wo.status === 'PAUSED' || wo.status === 'AWAITING_HUMAN_APPROVAL') {
          return null;
        }
        const openHreq = db.listProtocolMessages({ kind: 'human_decision_request', status: 'OPEN' }).find((m) => {
          if (m.workOrderId === r.item.slug) return true;
          try {
            const p = JSON.parse(m.payloadJson) as Record<string, unknown>;
            return Array.isArray(p['affectedWorkOrders']) && p['affectedWorkOrders'].includes(r.item.slug);
          } catch {
            return false;
          }
        });
        if (openHreq) return null;
        const latestFeedback = db.listProtocolMessages({
          kind: 'code_review_feedback',
          workOrderId: r.item.slug,
        })
          .filter((m) => m.revision === wo.revision)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))[0];
        let findingsSummary: Array<{ id: string; severity: 1 | 2 | 3 | 4 | 5; category?: string; summary: string }> = [];
        if (latestFeedback) {
          try {
            const parsed = JSON.parse(latestFeedback.payloadJson) as { findings?: unknown };
            if (Array.isArray(parsed.findings)) {
              findingsSummary = parsed.findings
                .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === 'object'))
                .slice(0, 12)
                .map((f) => {
                  const rawSev = typeof f['severity'] === 'number' && f['severity'] >= 1 && f['severity'] <= 5
                    ? Math.trunc(f['severity'])
                    : 4;
                  const severity = rawSev as 1 | 2 | 3 | 4 | 5;
                  const category = typeof f['category'] === 'string' && f['category'].trim() ? f['category'].trim() : undefined;
                  return {
                    id: sanitizeTextForOrchestrator(typeof f['id'] === 'string' ? f['id'] : 'finding') || 'finding',
                    severity,
                    ...(category ? { category } : {}),
                    summary: sanitizeTextForOrchestrator(typeof f['summary'] === 'string' ? f['summary'] : '').slice(0, 240),
                  };
                })
                .filter((f) => f.summary.length > 0);
            }
          } catch { /* ignore malformed feedback payload */ }
        }
        return { wo, findingsSummary };
      });
      if (!autoAlertCtx) continue;
      recordProductQualityAlert(root, {
        workOrderId: r.item.slug,
        affectedWorkOrders: [r.item.slug],
        affectedDomains: autoAlertCtx.wo.domainIds,
        category: 'non-convergence',
        productImpactSummary: sanitizeTextForOrchestrator(
          `Decoupled ${r.lane} loop exhausted automatic recovery for "${r.item.slug}" (v${autoAlertCtx.wo.revision}): ${(r.error ?? r.item.blockedReason ?? 'unknown failure').slice(0, 260)}`,
        ),
        contractGap: 'Automatic implementation/review-fix recovery retries are exhausted; requires Coordinator (O) triage (inspect via R, revise WorkOrder, waive out-of-ontology findings, or escalate Tier 3 to Human).',
        options: [
          'Investigate root cause via coord_inspect (R) and revise WorkOrder via coord_record_decision',
          'Waive excessive/out-of-ontology findings via coord_record_decision (waivedFindings, approveWaivedCandidate)',
          'Escalate purpose/contract/non-convergence trade-off to Human via coord_request_human_decision',
        ],
        ...(autoAlertCtx.findingsSummary.length > 0 ? { findingsSummary: autoAlertCtx.findingsSummary } : {}),
        ...(params.now ? { now: params.now } : {}),
      });
    } catch (err: unknown) {
      recordTriageErrorEvent(r.item.slug, `auto non-convergence alert emission failed: ${errorMessage(err)}`, params.now ?? new Date().toISOString());
    }
  }

  const isBatchFailed = (batchId: string | null | undefined): boolean => {
    if (!batchId) return false;
    try {
      return withStateDb(root, (db) => db.getIntegrationBatch(batchId)?.status === 'FAILED');
    } catch {
      return false;
    }
  };

  const candidateSlugs = new Set<string>();
  for (const r of results) {
    if (r.outcome === 'FAILED') candidateSlugs.add(r.item.slug);
    else if (r.lane === 'merge' && isBatchFailed(r.item.integrationBatchId)) candidateSlugs.add(r.item.slug);
  }
  if (params.includePendingTriggers !== false) {
    for (const trig of listPendingTriageTriggers(root)) {
      candidateSlugs.add(trig.workOrderId);
    }
  }
  const triageExec = params.triageFn ?? runAutonomousOrchestratorTriage;
  const processedBatchIds = new Set<string>();
  const isBatchAlreadyEscalated = (batchId: string, headSha: string | null, failureKey: string): boolean => {
    try {
      return withStateDb(root, (db) => {
        const raw = db.getCache(`batch_escalation_state:${batchId}`);
        if (!raw) return false;
        const parsed = JSON.parse(raw) as { headSha?: unknown; failureKey?: unknown; hreqId?: unknown };
        const cachedHead = typeof parsed.headSha === 'string' ? parsed.headSha : null;
        const cachedKey = typeof parsed.failureKey === 'string' ? parsed.failureKey : '';
        const hreqId = typeof parsed.hreqId === 'string' ? parsed.hreqId : '';
        if (!hreqId || cachedHead !== headSha || cachedKey !== failureKey) return false;
        return db.getProtocolMessage(hreqId)?.status === 'OPEN';
      });
    } catch {
      return false;
    }
  };
  const escalateBatchNonConvergence = (ep: {
    batch: { batchId: string; stagedSlugs: string[]; integrationHeadSha: string | null; failureReason: string | null };
    targetSlug: string;
    affectedWorkOrders: string[];
    attempts: number;
    alertImpactSummary?: string;
    coordinatorDiagnosis?: string;
  }): void => {
    const failureKey = deriveBatchFailureKey(ep.batch.failureReason);
    const rootCause = sanitizeTextForOrchestrator(
      ep.batch.failureReason || ep.alertImpactSummary || 'Unknown batch integration failure',
    ).slice(0, 320);
    const diagText = ep.coordinatorDiagnosis
      ? ` Coordinator diagnosis: ${sanitizeTextForOrchestrator(ep.coordinatorDiagnosis).slice(0, 240)}`
      : '';
    const summary = `Integration batch "${ep.batch.batchId}" exhausted ${ep.attempts}/${MAX_BATCH_INTEGRATION_TRIAGE_ATTEMPTS} automatic triage attempt(s) for "${ep.targetSlug}". Root cause: ${rootCause}${diagText}`;
    const options = failureKey === 'orphaned_cancelled_commits'
      ? [
          'Discard integration batch and re-run active tasks cleanly',
          'Cancel affected tasks',
        ]
      : failureKey === 'payload_truncated'
        ? [
            'Split oversized tasks into smaller vertical slices or run sequentially',
            'Discard integration batch and re-run tasks',
            'Cancel affected tasks',
          ]
        : [
            'Inspect batch failure and retry/waive',
            'Discard integration batch and re-run tasks',
            'Cancel affected tasks',
          ];
    const nowTs = params.now ?? new Date().toISOString();
    try {
      const hreq = requestHumanDecision(root, {
        workOrderId: ep.targetSlug,
        affectedWorkOrders: ep.affectedWorkOrders,
        reason: 'batch_integration_non_convergence',
        summary,
        options,
        preserveItemStage: true,
        ...(params.now ? { now: params.now } : {}),
      });
      try {
        withStateDb(root, (db) => {
          db.setCache(
            `batch_escalation_state:${ep.batch.batchId}`,
            JSON.stringify({
              headSha: ep.batch.integrationHeadSha ?? null,
              failureKey,
              hreqId: hreq.id,
            }),
            nowTs,
          );
        });
      } catch { /* non-fatal cache write */ }
      triaged.push({
        workOrderId: ep.targetSlug,
        triggerId: hreq.id,
        triggerKind: 'product_quality_alert',
        status: 'escalated_human',
        attempt: ep.attempts,
        summary,
      });
    } catch (err: unknown) {
      recordTriageErrorEvent(ep.targetSlug, `batch escalation failed (${ep.batch.batchId}): ${errorMessage(err)}`, nowTs);
    }
  };

  for (const slug of candidateSlugs) {
    if (deathSpiralSlugs.has(slug)) continue;
    const open = getOpenAlertsAndEscalationsForWorkOrder(root, slug);
    if (open.alerts.length === 0 && open.escalations.length === 0) continue;
    const rawFailedBatch = withStateDb(root, (db) => {
      const it = db.getOrchestratorItemBySlug(slug);
      if (!it?.integrationBatchId) return null;
      const b = db.getIntegrationBatch(it.integrationBatchId);
      return b && b.status === 'FAILED' ? b : null;
    });
    if (rawFailedBatch && (processedBatchIds.has(rawFailedBatch.batchId) || params.activeBatchIds?.has(rawFailedBatch.batchId))) {
      continue;
    }
    const nowTs = params.now ?? new Date().toISOString();
    const failedBatch = rawFailedBatch
      ? resetBatchTriageAttemptsIfContextChanged(root, rawFailedBatch, nowTs)
      : null;
    if (failedBatch) processedBatchIds.add(failedBatch.batchId);

    const batchMemberSlugs = failedBatch
      ? withStateDb(root, (db) =>
          db.listOrchestratorItems({ includeTerminal: true })
            .filter((it) => it.integrationBatchId === failedBatch.batchId && it.stage !== 'DISCARDED')
            .map((it) => it.slug),
        )
      : [];
    const primaryAlertWoId = open.alerts[0]?.workOrderId;
    const targetSlug = failedBatch
      ? (primaryAlertWoId && batchMemberSlugs.includes(primaryAlertWoId)
          ? primaryAlertWoId
          : (failedBatch.stagedSlugs[0] ?? slug))
      : slug;
    const affectedWorkOrders = failedBatch
      ? [...new Set([targetSlug, ...failedBatch.stagedSlugs, ...batchMemberSlugs])]
      : [slug];
    const alertImpactSummary = (() => {
      const raw = open.alerts[0]?.payloadJson;
      if (!raw) return undefined;
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        return typeof parsed['productImpactSummary'] === 'string' ? parsed['productImpactSummary'] : undefined;
      } catch {
        return undefined;
      }
    })();

    if (failedBatch && failedBatch.triageAttempts >= MAX_BATCH_INTEGRATION_TRIAGE_ATTEMPTS) {
      const failureKey = deriveBatchFailureKey(failedBatch.failureReason);
      if (isBatchAlreadyEscalated(failedBatch.batchId, failedBatch.integrationHeadSha, failureKey)) {
        continue;
      }
      escalateBatchNonConvergence({
        batch: failedBatch,
        targetSlug,
        affectedWorkOrders,
        attempts: failedBatch.triageAttempts,
        ...(alertImpactSummary ? { alertImpactSummary } : {}),
      });
      continue;
    }

    const initialHeadSha = failedBatch?.integrationHeadSha ?? null;
    const initialFailureKey = failedBatch ? deriveBatchFailureKey(failedBatch.failureReason) : null;
    let batchLockClaimId: string | null = null;
    if (failedBatch && initialFailureKey !== null) {
      const lockRes = withStateDb(root, (db) =>
        db.claimLifecycleAction({
          actionKey: `batch-triage:${failedBatch.batchId}:${initialHeadSha ?? 'none'}:${initialFailureKey}`,
          actionKind: 'batch-auto-triage',
          targetRef: failedBatch.batchId,
          triggerSource: 'orchestrate',
          initialStatus: 'CLAIMED',
          evidenceJson: JSON.stringify({ headSha: initialHeadSha, failureKey: initialFailureKey }),
          detail: `batch triage ${failedBatch.batchId}`,
          now: nowTs,
        }),
      );
      if (!lockRes.claimed) continue;
      batchLockClaimId = lockRes.claim.claimId;
    }

    let batchLockStatus: 'COMPLETED' | 'FAILED' = 'FAILED';
    try {
      const outcome = await triageExec(root, {
        workOrderId: targetSlug,
        ...(params.now ? { now: params.now } : {}),
      });
      batchLockStatus = 'COMPLETED';
      let updatedBatchAttempts = 0;
      let latestBatch = failedBatch;
      let batchStateUnchanged = false;
      if (failedBatch && initialFailureKey !== null) {
        withStateDb(root, (db) => {
          const cur = db.getIntegrationBatch(failedBatch.batchId);
          if (!cur) return;
          latestBatch = cur;
          const curFailureKey = deriveBatchFailureKey(cur.failureReason);
          batchStateUnchanged =
            outcome.status !== 'resolved_tier2' &&
            cur.status === 'FAILED' &&
            cur.integrationHeadSha === initialHeadSha &&
            curFailureKey === initialFailureKey;
          if (!batchStateUnchanged) return;
          updatedBatchAttempts = cur.triageAttempts + 1;
          latestBatch = {
            ...cur,
            triageAttempts: updatedBatchAttempts,
            updatedAt: nowTs,
          };
          db.upsertIntegrationBatch(latestBatch);
        });
        if (batchStateUnchanged && latestBatch) {
          writeBatchTriageState(
            root,
            failedBatch.batchId,
            {
              headSha: latestBatch.integrationHeadSha,
              failureKey: deriveBatchFailureKey(latestBatch.failureReason),
            },
            nowTs,
          );
        }
      }
      triaged.push(outcome);
      if (
        failedBatch &&
        latestBatch &&
        batchStateUnchanged &&
        outcome.status === 'unresolved' &&
        updatedBatchAttempts >= MAX_BATCH_INTEGRATION_TRIAGE_ATTEMPTS
      ) {
        escalateBatchNonConvergence({
          batch: latestBatch,
          targetSlug,
          affectedWorkOrders,
          attempts: updatedBatchAttempts,
          ...(alertImpactSummary ? { alertImpactSummary } : {}),
          coordinatorDiagnosis: outcome.summary,
        });
      }
    } catch (err: unknown) {
      recordTriageErrorEvent(targetSlug, `auto-triage failed: ${errorMessage(err)}`, nowTs);
    } finally {
      if (batchLockClaimId) {
        try {
          withStateDb(root, (db) => {
            db.finalizeLifecycleActionClaim(batchLockClaimId!, batchLockStatus, `batch triage ${batchLockStatus}`, nowTs);
          });
        } catch { /* ignore claim finalize error */ }
      }
    }
  }

  return triaged;
}

async function runPendingDeferredIntegrationChecks(root: string): Promise<string[]> {
  let pendingBatchIds: string[] = [];
  try {
    pendingBatchIds = withStateDb(root, (db) => {
      const batches = db.listIntegrationBatches({ includeTerminal: false });
      const items = db.listOrchestratorItems({ includeTerminal: true });
      return batches
        .filter((b) =>
          b.stagingSlug === null
          && b.status === 'READY_TO_PROMOTE'
          && !b.failureReason
          && b.stagedSlugs.length >= 2
          && items
            .filter((m) => m.integrationBatchId === b.batchId && m.stage !== 'DISCARDED')
            .every((m) => m.stage === 'MERGED'),
        )
        .map((b) => b.batchId);
    });
  } catch {
    return [];
  }
  const executed: string[] = [];
  for (const batchId of pendingBatchIds) {
    try {
      await runDeferredChatIntegrationCheck({ repoRoot: root, batchId });
      executed.push(batchId);
    } catch { /* fail-safe: individual check errors are recorded inside runDeferredChatIntegrationCheck */ }
  }
  return executed;
}

/** Claims all currently eligible dispatches and executes them concurrently, finalizing every session. */
export async function runOrchestratorTick(
  repoRoot: string,
  opts?: OrchestratorTickOptions,
): Promise<OrchestratorTickResult> {
  const root = normalizeWinPath(repoRoot);
  reconcileStaleOrchestratorSessions(root, {
    deadOnly: true,
    ...(opts?.now ? { now: opts.now } : {}),
  });
  await runLifecycleMaintenanceHook({
    repoRoot: root,
    trigger: 'orchestrate',
    ...(opts?.now ? { now: opts.now } : {}),
    withRepoLock,
    removeWorktreeSafely,
  });
  reconcileArchitecturalTransitions(root, { ...(opts?.now ? { now: opts.now } : {}) });
  const workerRef = opts?.workerRef ?? `pid:${process.pid}`;
  const claim = claimNextOrchestratorDispatches(root, {
    ...(opts?.limits ? { limits: opts.limits } : {}),
    ...(opts?.hotspots ? { hotspots: opts.hotspots } : {}),
    ...(opts?.skipMerge ? { skipMerge: true } : {}),
    workerRef,
    ...(opts?.now ? { now: opts.now } : {}),
  });

  if (claim.claimed.length === 0 && opts?.autoTriage !== true) {
    await runPendingDeferredIntegrationChecks(root);
    return {
      claimedCount: 0,
      results: [],
      deferred: claim.deferred,
      activeCounts: claim.activeCounts,
    };
  }

  const activeCounts: OrchestratorActiveCounts = { ...claim.activeCounts };
  const results: OrchestratorTickItemResult[] = [];
  if (claim.claimed.length > 0) {
    const decoupleReview = opts?.decoupleReview ?? (!opts?.adapters?.runImpl);
    const ctx: OrchestratorWorkerContext = {
      repoRoot: root,
      workerRef,
      decoupleReview,
      ...(opts?.signal ? { signal: opts.signal } : {}),
    };
    const recovery = resolveAutoRecoverParams(opts);
    const settled = await Promise.all(
      claim.claimed.map((dispatch) => executeDispatchedWorkerWithFallback(root, dispatch, opts?.adapters, ctx, recovery, opts?.now)),
    );
    for (const r of settled) {
      results.push(r);
      activeCounts[r.lane] = Math.max(0, (activeCounts[r.lane] ?? 0) - 1);
    }
  }

  await runPendingDeferredIntegrationChecks(root);

  const triaged = await runPostCompletionTriage({
    root,
    results,
    autoTriage: opts?.autoTriage === true,
    ...(opts?.triageFn ? { triageFn: opts.triageFn } : {}),
    ...(opts?.now ? { now: opts.now } : {}),
    includePendingTriggers: true,
  });

  return {
    claimedCount: claim.claimed.length,
    results,
    deferred: claim.deferred,
    activeCounts,
    ...(triaged.length > 0 ? { triaged } : {}),
  };
}

function isItemStillStopped(stage: OrchestratorStage | undefined): boolean {
  return stage === 'BLOCKED' || stage === 'VERIFY_FAILED';
}

type DrainEvent =
  | { kind: 'worker'; key: string; result: OrchestratorTickItemResult }
  | { kind: 'triage'; outcomes: AutonomousTriageOutcome[] }
  | { kind: 'error'; error: unknown };

// Subscribe once per job. Racing every pending Promise against every timeout
// would accumulate listeners for the entire lifetime of a slow worker.
function createDrainInbox() {
  const ready: DrainEvent[] = [];
  let wake: (() => void) | undefined;
  return {
    push(event: DrainEvent): void {
      ready.push(event);
      wake?.();
    },
    async next(poll: boolean): Promise<DrainEvent | undefined> {
      if (!ready.length) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await new Promise<void>((resolve) => {
            wake = resolve;
            if (poll) timer = setTimeout(resolve, 1_000);
          });
        } finally {
          if (timer) clearTimeout(timer);
          wake = undefined;
        }
      }
      return ready.shift();
    },
  };
}

/** Runs the orchestrator pipeline for a single tick (`once`) or an event-driven worker pool (`drain`). */
export async function runOrchestratorLoop(
  repoRoot: string,
  opts?: OrchestratorLoopOptions,
): Promise<OrchestratorLoopResult> {
  const root = normalizeWinPath(repoRoot);
  const mode: OrchestratorRunMode = opts?.mode ?? 'once';
  const maxTicks = opts?.maxTicks ?? DEFAULT_ORCHESTRATOR_MAX_TICKS;
  if (!Number.isInteger(maxTicks) || maxTicks < 1) {
    throw new Error('maxTicks must be an integer >= 1.');
  }

  const completed: OrchestratorTickItemResult[] = [];
  let failed: OrchestratorTickItemResult[] = [];
  const triaged: AutonomousTriageOutcome[] = [];
  let ticksExecuted = 0;
  let claimedCount = 0;
  let lastClaimedCount = 0;

  if (mode === 'once') {
    if (!opts?.signal?.aborted) {
      const nowValue = typeof opts?.now === 'function' ? opts.now() : opts?.now;
      const tick = await runOrchestratorTick(root, {
        ...(opts?.limits ? { limits: opts.limits } : {}),
        ...(opts?.hotspots ? { hotspots: opts.hotspots } : {}),
        ...(opts?.skipMerge ? { skipMerge: true } : {}),
        ...(opts?.workerRef ? { workerRef: opts.workerRef } : {}),
        ...(nowValue ? { now: nowValue } : {}),
        ...(opts?.signal ? { signal: opts.signal } : {}),
        ...(opts?.adapters ? { adapters: opts.adapters } : {}),
        ...(opts?.autoRecover !== undefined ? { autoRecover: opts.autoRecover } : {}),
        ...(opts?.maxAutoRecoveries !== undefined ? { maxAutoRecoveries: opts.maxAutoRecoveries } : {}),
        ...(opts?.autoTriage !== undefined ? { autoTriage: opts.autoTriage } : {}),
        ...(opts?.decoupleReview !== undefined ? { decoupleReview: opts.decoupleReview } : {}),
        ...(opts?.triageFn ? { triageFn: opts.triageFn } : {}),
      });
      ticksExecuted = 1;
      claimedCount = tick.claimedCount;
      lastClaimedCount = tick.claimedCount;
      for (const r of tick.results) {
        if (r.outcome === 'COMPLETED') completed.push(r);
        else if (!r.recovered) failed.push(r);
      }
      if (tick.triaged?.length) triaged.push(...tick.triaged);
    }
  } else {
    const resolveNow = (): string | undefined => (typeof opts?.now === 'function' ? opts.now() : opts?.now);
    const initialNow = resolveNow();
    reconcileStaleOrchestratorSessions(root, {
      deadOnly: true,
      ...(initialNow ? { now: initialNow } : {}),
    });
    await runLifecycleMaintenanceHook({
      repoRoot: root,
      trigger: 'orchestrate',
      ...(initialNow ? { now: initialNow } : {}),
      withRepoLock,
      removeWorktreeSafely,
    });
    reconcileArchitecturalTransitions(root, { ...(initialNow ? { now: initialNow } : {}) });

    const workerRef = opts?.workerRef ?? `pid:${process.pid}`;
    const recovery = resolveAutoRecoverParams(opts);
    const decoupleReview = opts?.decoupleReview ?? (!opts?.adapters?.runImpl);
    const ctx: OrchestratorWorkerContext = {
      repoRoot: root,
      workerRef,
      decoupleReview,
      ...(opts?.signal ? { signal: opts.signal } : {}),
    };
    const events = createDrainInbox();
    const inFlight = new Map<string, {
      dispatch: ClaimedOrchestratorDispatch;
      promise: Promise<OrchestratorTickItemResult>;
    }>();
    const pendingTriage: OrchestratorTickItemResult[] = [];
    let triaging = false;
    let idleHolds: OrchestratorItemRecord[] = [];
    const canClaim = () => ticksExecuted < maxTicks && !opts?.signal?.aborted;
    const onError = (error: unknown) => events.push({ kind: 'error', error });

    const startTriage = (): void => {
      // Keep the head in the queue until the decision is final, including if
      // the coordinator has already written a revised queue entry.
      const head = pendingTriage[0];
      if (!head) {
        const triggers = listPendingTriageTriggers(root);
        idleHolds = withStateDb(root, (db) => triggers.flatMap(({ workOrderId }) =>
          db.getOrchestratorItemBySlug(workOrderId) ?? []));
      }
      const activeBatchIds = new Set<string>();
      for (const { dispatch } of inFlight.values()) {
        if (dispatch.item.integrationBatchId) activeBatchIds.add(dispatch.item.integrationBatchId);
      }
      triaging = true;
      const nowValue = resolveNow();
      void runPostCompletionTriage({
        root,
        results: head ? [head] : [],
        autoTriage: opts?.autoTriage === true,
        ...(opts?.triageFn ? { triageFn: opts.triageFn } : {}),
        ...(nowValue ? { now: nowValue } : {}),
        activeBatchIds,
        includePendingTriggers: !head,
      }).then((outcomes) => events.push({ kind: 'triage', outcomes }), onError);
    };

    const refillPool = (poll: boolean): void => {
      const holdItemIds = new Set([...inFlight.values()].map(({ dispatch }) => dispatch.item.id));
      const holdBatchIds = new Set<string>();
      for (const item of [...idleHolds, ...pendingTriage.map((r) => r.item)]) {
        holdItemIds.add(item.id);
        if (item.integrationBatchId) holdBatchIds.add(item.integrationBatchId);
      }
      const policy = {
        ...(opts?.limits ? { limits: opts.limits } : {}),
        ...(opts?.hotspots ? { hotspots: opts.hotspots } : {}),
        ...(opts?.skipMerge ? { skipMerge: true } : {}),
        holdItemIds,
        holdBatchIds,
      };
      // Late submissions come from other processes. Avoid repeatedly taking
      // SQLite's write lock while all queued work is still blocked.
      if (poll) {
        const ready = withStateDb(root, (db) => {
          const active = db.listOrchestratorItems();
          if (!active.some((i) => i.stage.endsWith('_QUEUED'))) return false;
          const items = active.some((i) => i.stage === 'IMPL_QUEUED' && i.dependsOn.length)
            ? db.listOrchestratorItems({ includeTerminal: true }) : active;
          const sessions = db.listOrchestratorSessions({ status: 'RUNNING' });
          return planStoredDispatches(root, db, { items, sessions, ...policy }).launchable.length > 0;
        }, { readonly: true, busyTimeoutMs: 100 });
        if (!ready) return;
      }

      const nowValue = resolveNow();
      const claim = claimNextOrchestratorDispatches(root, {
        ...policy, workerRef,
        ...(nowValue ? { now: nowValue } : {}),
      });
      if (claim.claimed.length > 0 || (!poll && inFlight.size === 0 && !triaging)) {
        ticksExecuted += 1;
        lastClaimedCount = claim.claimed.length;
      }
      claimedCount += claim.claimed.length;
      for (const dispatch of claim.claimed) {
        const key = dispatch.session.id;
        const promise = executeDispatchedWorkerWithFallback(root, dispatch, opts?.adapters, ctx, recovery, nowValue);
        inFlight.set(key, { dispatch, promise });
        void promise.then((result) => events.push({ kind: 'worker', key, result }), onError);
      }
    };

    let poll = false;
    let idleTriageAt: number | undefined;
    while (true) {
      if (!triaging && pendingTriage.length) startTriage();
      if (canClaim()) {
        // Background probing is advisory. A busy DB must not abandon live
        // sessions. A normal dispatch after completion still surfaces errors.
        if (poll) {
          try { refillPool(true); } catch { /* retry after the next wakeup */ }
        } else {
          refillPool(false);
        }
      } else if (!triaging) break;

      if (!inFlight.size && !triaging) {
        await runPendingDeferredIntegrationChecks(root);
        if (!opts?.autoTriage) break;
        idleTriageAt = claimedCount;
        startTriage();
      }

      const event = await events.next(canClaim());
      poll = !event;
      if (!event) continue;
      if (event.kind === 'error') throw event.error;
      if (event.kind === 'triage') {
        triaging = false;
        triaged.push(...event.outcomes);
        if (idleTriageAt !== undefined) {
          idleHolds = [];
          const stillIdle = idleTriageAt === claimedCount;
          idleTriageAt = undefined;
          if (stillIdle && !event.outcomes.some((t) => t.status === 'resolved_tier2')) break;
        } else {
          const r = pendingTriage.shift()!;
          if (r.outcome === 'FAILED' && !r.recovered) {
            const resolved = event.outcomes.some((t) => t.status === 'resolved_tier2' && t.workOrderId === r.item.slug);
            const selfHealed = resolved && withStateDb(root, (db) => {
              const cur = db.getOrchestratorItem(r.item.id);
              return !isItemStillStopped(cur?.stage);
            });
            if (!selfHealed) failed.push(r);
          }
        }
        continue;
      }

      inFlight.delete(event.key);
      const r = event.result;
      if (r.outcome === 'COMPLETED') {
        completed.push(r);
        const batchId = r.item.integrationBatchId;
        if (r.lane === 'merge' && batchId && opts?.autoTriage
            && withStateDb(root, (db) => db.getIntegrationBatch(batchId)?.status === 'FAILED')) {
          pendingTriage.push(r);
        }
      } else {
        pendingTriage.push(r);
      }
    }

    if (inFlight.size > 0) {
      const remaining = await Promise.allSettled([...inFlight.values()].map((entry) => entry.promise));
      inFlight.clear();
      const tailFailed: OrchestratorTickItemResult[] = [];
      for (const entry of remaining) {
        if (entry.status !== 'fulfilled') continue;
        const r = entry.value;
        if (r.outcome === 'COMPLETED') completed.push(r);
        else if (r.outcome === 'FAILED') tailFailed.push(r);
      }
      let tailTriaged: AutonomousTriageOutcome[] = [];
      if (tailFailed.length > 0 || opts?.autoTriage === true) {
        const nowValue = resolveNow();
        tailTriaged = await runPostCompletionTriage({
          root,
          results: tailFailed,
          autoTriage: opts?.autoTriage === true,
          ...(opts?.triageFn ? { triageFn: opts.triageFn } : {}),
          ...(nowValue ? { now: nowValue } : {}),
          includePendingTriggers: opts?.autoTriage === true,
        });
        if (tailTriaged.length > 0) triaged.push(...tailTriaged);
      }
      for (const r of tailFailed) {
        if (r.recovered) continue;
        const resolvedForItem = tailTriaged.some(
          (t) => t.status === 'resolved_tier2' && t.workOrderId === r.item.slug,
        );
        const selfHealed = resolvedForItem && withStateDb(root, (db) => {
          const cur = db.getOrchestratorItem(r.item.id);
          return !isItemStillStopped(cur?.stage);
        });
        if (!selfHealed) failed.push(r);
      }
    }
  }

  const stoppedByLimit = mode === 'drain' && ticksExecuted >= maxTicks && lastClaimedCount > 0;
  const snapshot = getOrchestratorSnapshot(root, {
    ...(opts?.limits ? { limits: opts.limits } : {}),
    ...(opts?.hotspots ? { hotspots: opts.hotspots } : {}),
    ...(opts?.skipMerge ? { skipMerge: true } : {}),
  });
  if (failed.length > 0) {
    const latestStageById = new Map(snapshot.items.map((it) => [it.id, it.stage]));
    failed = failed.filter((entry) => {
      const latestStage = latestStageById.get(entry.item.id)
        ?? withStateDb(root, (db) => db.getOrchestratorItem(entry.item.id)?.stage);
      return latestStage === undefined || isItemStillStopped(latestStage);
    });
  }

  return {
    mode,
    ticksExecuted,
    claimedCount,
    completed,
    failed,
    stoppedByLimit,
    snapshot,
    ...(triaged.length > 0 ? { triaged } : {}),
  };
}
