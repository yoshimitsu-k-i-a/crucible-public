import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { detectHarnessPayloadTruncation, resolveEffectiveTrialDisposition } from '../../verification/blind/blind-decision.js';
import { runBlindTrial } from '../../verification/blind/blind-engine.js';
import { deriveChatWorktreeSlug, ensureChatWorktree } from '../../execution/worktree/chat-worktree.js';
import { rebaseOnto } from '../../execution/worktree/git-client.js';
import { assertSafeSlug, loadConfig, normalizeWinPath } from '../../config.js';
import { finishExecutionSpanSafe, startExecutionSpanSafe } from '../../observability/telemetry/execution-telemetry.js';
import {
  cancelWorkOrder,
  evaluateIntegrationEligibility,
  getEvaluationBaseline,
  recordIntegrationOutcome,
  recordProductQualityAlert,
  sanitizeTextForOrchestrator,
} from '../../governance/protocol/protocol-ledger.js';
import {
  settleStreamingBatchOnMemberRemovedInTx,
  withStateDb,
  type IntegrationBatchRecord,
  type OrchestratorItemRecord,
  type ProductRulingRecord,
  type StateDbHandle,
  type WorkOrderRecord,
} from '../../infrastructure/database/state-db.js';
import type { CrucibleConfig, IntegrationMode, SeverityLevel, TrialRecord, VerificationResult } from '../../types.js';
import { verifyWorkspace } from '../../verification/evidence/verifier.js';
import {
  createBranchWorktree,
  getBranchName,
  getWorktreePath,
  listDirtyPaths,
  listWorktreeChangedFiles,
  mergeBranchIntoWorktree,
  type MergeBranchIntoWorktreeResult,
  removeWorktreeSafely,
  resolveDefaultBaseRef,
  runGit,
  withRepoLock,
  withVerifyLock,
} from '../../execution/worktree/worktree.js';

export const RUNTIME_STAGING_SPECS_DIR = '.crucible-runtime/staging-specs';
export const MAX_BATCH_INTEGRATION_TRIAGE_ATTEMPTS = 1;
const BATCH_EVER_STAGED_CACHE_PREFIX = 'batch_ever_staged:';
const BATCH_TRIAGE_STATE_CACHE_PREFIX = 'batch_triage_state:';

export interface BatchTriageState {
  headSha: string | null;
  failureKey: string;
}

function rebaseRecovery({ phase }: MergeBranchIntoWorktreeResult): { recoverable?: boolean } {
  if (phase === 'rebase-conflict') return { recoverable: true };
  if (phase === 'rebase-failed') return { recoverable: false };
  return {};
}

/** Classifies a batch failure reason into a stable category key for triage-attempt scoping. */
export function deriveBatchFailureKey(failureReason: string | null | undefined): string {
  const text = (failureReason ?? '').trim();
  if (/^Rebase failed /i.test(text)) return 'rebase_failed';
  if (/REQUIRED_DIFF_TRUNCATED|AUDIT_PAYLOAD_TOO_LARGE|INPUT_TOO_LARGE|DOWNSTREAM_TRUNCATED/i.test(text)) {
    return 'payload_truncated';
  }
  if (/still contains commits from cancelled task/i.test(text)) {
    return 'orphaned_cancelled_commits';
  }
  if (/rebase conflict/i.test(text)) {
    return 'rebase_conflict';
  }
  if (/Batch product review/i.test(text)) {
    return 'product_review_failed';
  }
  return 'verify_or_promote_failed';
}

export function readBatchTriageState(repoRoot: string, batchId: string): BatchTriageState | null {
  return withStateDb(repoRoot, (db) => {
    const raw = db.getCache(`${BATCH_TRIAGE_STATE_CACHE_PREFIX}${batchId}`);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<BatchTriageState>;
      if (typeof parsed.failureKey !== 'string') return null;
      return {
        headSha: typeof parsed.headSha === 'string' ? parsed.headSha : null,
        failureKey: parsed.failureKey,
      };
    } catch {
      return null;
    }
  });
}

export function writeBatchTriageState(
  repoRoot: string,
  batchId: string,
  state: BatchTriageState,
  now: string,
): void {
  withStateDb(repoRoot, (db) => {
    db.setCache(`${BATCH_TRIAGE_STATE_CACHE_PREFIX}${batchId}`, JSON.stringify(state), now);
  });
}

/**
 * Resets `triageAttempts` to 0 when cached triage context differs from the batch's current
 * `integrationHeadSha` or failure category. Leaves seeded batches without cached state untouched.
 */
export function resetBatchTriageAttemptsIfContextChanged(
  repoRoot: string,
  batch: IntegrationBatchRecord,
  now: string,
): IntegrationBatchRecord {
  if (batch.triageAttempts <= 0) return batch;
  const cached = readBatchTriageState(repoRoot, batch.batchId);
  if (!cached) return batch;
  const curKey = deriveBatchFailureKey(batch.failureReason);
  if (cached.headSha === batch.integrationHeadSha && cached.failureKey === curKey) {
    return batch;
  }
  const updated: IntegrationBatchRecord = {
    ...batch,
    triageAttempts: 0,
    updatedAt: now,
  };
  withStateDb(repoRoot, (db) => {
    db.upsertIntegrationBatch(updated);
  });
  return updated;
}

function readEverStagedSlugs(repoRoot: string, batchId: string): string[] {
  return withStateDb(repoRoot, (db) => {
    try {
      const parsed = JSON.parse(db.getCache(`${BATCH_EVER_STAGED_CACHE_PREFIX}${batchId}`) ?? '[]') as unknown;
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
    } catch {
      return [];
    }
  });
}

function recordEverStagedSlug(repoRoot: string, batchId: string, slug: string, now: string): void {
  withStateDb(repoRoot, (db) => {
    const key = `${BATCH_EVER_STAGED_CACHE_PREFIX}${batchId}`;
    let prev: string[] = [];
    try {
      const parsed = JSON.parse(db.getCache(key) ?? '[]') as unknown;
      if (Array.isArray(parsed)) prev = parsed.filter((x): x is string => typeof x === 'string' && x.length > 0);
    } catch { /* ignore malformed cache */ }
    if (!prev.includes(slug)) {
      db.setCache(key, JSON.stringify([...prev, slug]), now);
    }
  });
}

function clearEverStagedSlugs(repoRoot: string, batchId: string, now: string): void {
  withStateDb(repoRoot, (db) => {
    db.setCache(`${BATCH_EVER_STAGED_CACHE_PREFIX}${batchId}`, '[]', now);
  });
}

async function recreateCleanStagingWorktree(params: {
  repoRoot: string;
  stagingSlug: string;
  stagingBranch: string;
  chatBranch: string;
  config: CrucibleConfig;
}): Promise<{ branchName: string; baseCommitSha: string }> {
  const root = normalizeWinPath(params.repoRoot);
  await withRepoLock(root, async () => {
    await removeWorktreeSafely(root, getWorktreePath(root, params.stagingSlug)).catch(() => {});
    await runGit(root, ['branch', '-D', params.stagingBranch]).catch(() => '');
  });
  const created = await createBranchWorktree({
    repoRoot: root,
    slug: params.stagingSlug,
    baseRef: params.chatBranch,
    config: params.config,
  });
  return { branchName: created.branchName, baseCommitSha: created.baseCommitSha };
}

async function restageWorkerReplacingOwnCommits(params: {
  repoRoot: string;
  sourceSlug: string;
  stagingWorktreePath: string;
  stagingBranch: string;
  cleanupSource: boolean;
}): Promise<{ ok: true; mergedCommitSha: string; cleanupWarning?: string } | { ok: false; error: string }> {
  const root = normalizeWinPath(params.repoRoot);
  return withRepoLock(root, async () => {
    const sourceBranch = getBranchName(params.sourceSlug);
    try {
      try {
        await runGit(params.stagingWorktreePath, ['merge', '--no-commit', '--no-ff', '-X', 'theirs', sourceBranch]);
      } catch {
        // Modify/delete conflicts still leave MERGE_HEAD and unmerged entries to resolve below.
      }
      const unmergedRaw = await runGit(params.stagingWorktreePath, ['diff', '--name-only', '--diff-filter=U']).catch(() => '');
      const unmerged = unmergedRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      for (const rel of unmerged) {
        let existsInSource = true;
        try {
          await runGit(params.stagingWorktreePath, ['cat-file', '-e', `${sourceBranch}:${rel}`]);
        } catch {
          existsInSource = false;
        }
        if (existsInSource) {
          await runGit(params.stagingWorktreePath, ['checkout', sourceBranch, '--', rel]);
          await runGit(params.stagingWorktreePath, ['add', '--', rel]);
        } else {
          await runGit(params.stagingWorktreePath, ['rm', '-f', '--', rel]);
        }
      }
      const remainingRaw = await runGit(params.stagingWorktreePath, ['diff', '--name-only', '--diff-filter=U']).catch(() => '');
      const remaining = remainingRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (remaining.length > 0) {
        await runGit(params.stagingWorktreePath, ['merge', '--abort']).catch(() => {});
        return { ok: false, error: `Restage merge conflict remained unresolved for "${params.sourceSlug}": ${remaining.join(', ')}` };
      }
      let hasMergeHead = false;
      try {
        await runGit(params.stagingWorktreePath, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
        hasMergeHead = true;
      } catch {
        hasMergeHead = false;
      }
      const statusOut = await runGit(params.stagingWorktreePath, ['status', '--porcelain']).catch(() => '');
      if (hasMergeHead || statusOut.trim().length > 0) {
        await runGit(params.stagingWorktreePath, ['commit', '--no-edit', '-m', `merge(${params.sourceSlug}): restage updated candidate`]);
      }
      const mergedCommitSha = await runGit(params.stagingWorktreePath, ['rev-parse', 'HEAD']);
      let cleanupWarning: string | undefined;
      if (params.cleanupSource) {
        try {
          await removeWorktreeSafely(root, getWorktreePath(root, params.sourceSlug));
          await runGit(root, ['branch', '-D', sourceBranch]).catch(() => '');
        } catch (cleanupErr: unknown) {
          cleanupWarning = `Restaged "${params.sourceSlug}" but failed to clean up worker worktree: ${errorMessage(cleanupErr)}`;
        }
      }
      return { ok: true, mergedCommitSha, ...(cleanupWarning ? { cleanupWarning } : {}) };
    } catch (err: unknown) {
      await runGit(params.stagingWorktreePath, ['merge', '--abort']).catch(() => {});
      return { ok: false, error: `Failed to restage "${params.sourceSlug}" onto "${params.stagingBranch}": ${errorMessage(err)}` };
    }
  });
}

export interface BatchProductReviewResult {
  passed: boolean;
  summary: string;
  trial?: TrialRecord;
}

export type BatchProductReviewFn = (params: {
  repoRoot: string;
  batch: IntegrationBatchRecord;
  stagingWorktreePath: string;
  chatBranch: string;
  stagedWorkOrders: WorkOrderRecord[];
  verification: VerificationResult;
  config: CrucibleConfig;
  env?: NodeJS.ProcessEnv;
}) => Promise<BatchProductReviewResult>;

export type IntegrateChatWorkerResult =
  | {
      outcome: 'STAGED';
      batch: IntegrationBatchRecord;
      stagingSlug: string;
      stagingBranch: string;
      stagedCount: number;
      totalCount: number;
    }
  | {
      outcome: 'PROMOTED';
      batch: IntegrationBatchRecord;
      mergedCommitSha: string;
      targetBranch: string;
      promotedSlugs: string[];
      deferredIntegrationPending?: boolean;
      promotedCount?: number;
      totalCount?: number;
      cleanupWarning?: string;
    }
  | {
      outcome: 'READY_TO_PROMOTE';
      batch: IntegrationBatchRecord;
      dirtyFiles: string[];
      error: string;
    }
  | {
      outcome: 'INTEGRATION_FAILED';
      batch: IntegrationBatchRecord;
      phase: 'verify' | 'review' | 'promote';
      failureReason: string;
    }
  | {
      outcome: 'FAILED';
      batch: IntegrationBatchRecord | null;
      error: string;
      recoverable?: boolean;
    };

export interface DiscardBatchResult {
  ok: true;
  batchId: string;
  removedStagingWorktree: boolean;
  removedWorkerWorktrees: string[];
  discardedSlugs: string[];
  cleanupWarning?: string;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** True when `sourceChatId` identifies a real user chat session rather than a CLI/system sentinel. */
export function isChatScopedSessionId(sourceChatId: string | null | undefined): boolean {
  const trimmed = sourceChatId?.trim() ?? '';
  if (!trimmed || trimmed === 'orchestrator-main') return false;
  try {
    deriveChatWorktreeSlug(trimmed);
    return true;
  } catch {
    return false;
  }
}

export function deriveStagingSlug(batchId: string): string {
  const cleaned = batchId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!cleaned) throw new Error(`Invalid batchId for staging slug: "${batchId}".`);
  const prefixed = cleaned.startsWith('stage-') ? cleaned : `stage-${cleaned}`;
  return assertSafeSlug(prefixed, 'stagingSlug');
}

export function getStagingSpecAbsPath(repoRoot: string, stagingSlug: string): string {
  const safeSlug = assertSafeSlug(stagingSlug, 'stagingSlug');
  return path.join(normalizeWinPath(repoRoot), RUNTIME_STAGING_SPECS_DIR, `${safeSlug}.md`);
}

function cleanupStagingSpecFile(repoRoot: string, stagingSlug: string | null | undefined): void {
  if (!stagingSlug) return;
  try {
    const abs = getStagingSpecAbsPath(repoRoot, stagingSlug);
    if (fs.existsSync(abs)) fs.rmSync(abs, { force: true });
  } catch {
    /* best-effort */
  }
}

function makeBatchId(): string {
  return `b-${crypto.randomBytes(4).toString('hex')}`;
}

export { settleStreamingBatchOnMemberRemovedInTx };

/** Resolves the effective integration mode for a batch, keeping existing staged batches atomic. */
export function resolveEffectiveIntegrationMode(
  config: Pick<CrucibleConfig, 'integrationMode'>,
  batch: Pick<IntegrationBatchRecord, 'stagingSlug'>,
): IntegrationMode {
  if (batch.stagingSlug !== null) return 'atomic';
  return config.integrationMode === 'atomic' ? 'atomic' : 'streaming';
}

/** Transaction-internal helper: returns the active batch for `chatSessionId` or creates a new COLLECTING batch. */
export function resolveOrCreateActiveBatchForChatInTx(
  db: StateDbHandle,
  chatSessionId: string,
  opts?: { now?: string },
): IntegrationBatchRecord {
  const existing = db.getActiveIntegrationBatchForChat(chatSessionId);
  const now = opts?.now ?? new Date().toISOString();
  if (existing && (existing.status === 'COLLECTING' || existing.status === 'STAGING')) return existing;
  if (existing && existing.stagingSlug === null && (existing.status === 'FAILED' || existing.status === 'READY_TO_PROMOTE')) {
    const reactivated: IntegrationBatchRecord = {
      ...existing,
      status: 'COLLECTING',
      failureReason: null,
      triageAttempts: 0,
      updatedAt: now,
    };
    db.upsertIntegrationBatch(reactivated);
    return reactivated;
  }
  const batch: IntegrationBatchRecord = {
    batchId: makeBatchId(),
    chatSessionId,
    chatWorktreeSlug: deriveChatWorktreeSlug(chatSessionId),
    stagingSlug: null,
    stagingBranch: null,
    baseCommitSha: null,
    status: 'COLLECTING',
    stagedSlugs: [],
    integrationHeadSha: null,
    triageAttempts: 0,
    failureReason: null,
    createdAt: now,
    updatedAt: now,
  };
  db.upsertIntegrationBatch(batch);
  return batch;
}

/** Returns the existing active batch for a chat session or creates a new one. */
export function resolveOrCreateActiveBatchForChat(
  repoRoot: string,
  chatSessionId: string,
  opts?: { now?: string },
): IntegrationBatchRecord {
  return withStateDb(normalizeWinPath(repoRoot), (db) =>
    db.runInTransaction(() => resolveOrCreateActiveBatchForChatInTx(db, chatSessionId, opts)),
  );
}

/**
 * Returns slugs that were previously merged into this batch's staging branch (recorded in `batch_ever_staged`),
 * are no longer in `batch.stagedSlugs`, and whose latest task/WorkOrder is cancelled (`DISCARDED`/`CANCELLED`).
 */
export function findOrphanedStagedSlugs(
  repoRoot: string,
  batch: IntegrationBatchRecord,
): string[] {
  const root = normalizeWinPath(repoRoot);
  const everStaged = readEverStagedSlugs(root, batch.batchId);
  if (everStaged.length === 0) return [];
  const stagedSet = new Set(batch.stagedSlugs);
  const candidates = everStaged.filter((slug) => !stagedSet.has(slug));
  if (candidates.length === 0) return [];
  return withStateDb(root, (db) => {
    const orphaned = new Set<string>();
    for (const slug of candidates) {
      const it = db.getOrchestratorItemBySlug(slug);
      const wo = db.getWorkOrder(slug);
      if (it?.stage === 'DISCARDED' || wo?.status === 'CANCELLED') {
        orphaned.add(slug);
      }
    }
    return [...orphaned].sort((a, b) => a.localeCompare(b));
  });
}

/**
 * Resolves the Git branch a worker should branch from and diff against:
 * - Non-chat / legacy items: default base ref (`main`).
 * - Brand-new (never-staged) chat items with intra-batch staged dependencies or post-failure fix workers: `stagingBranch`.
 * - Previously staged chat items re-running (and all other chat items): dedicated chat worktree branch (`crucible/chat-<sessionId>`).
 */
export async function resolveWorkerBaseRef(
  repoRoot: string,
  item: Pick<OrchestratorItemRecord, 'slug' | 'sourceChatId' | 'dependsOn' | 'integrationBatchId'>,
  config?: CrucibleConfig,
): Promise<string> {
  const root = normalizeWinPath(repoRoot);
  if (!item.integrationBatchId || !isChatScopedSessionId(item.sourceChatId)) {
    return resolveDefaultBaseRef(root);
  }
  const batch = withStateDb(root, (db) => db.getIntegrationBatch(item.integrationBatchId!));
  if (!batch) {
    return resolveDefaultBaseRef(root);
  }
  await ensureChatWorktree({
    repoRoot: root,
    sessionId: item.sourceChatId!,
    ...(config ? { config } : {}),
  });
  const wasAlreadyStaged =
    batch.stagedSlugs.includes(item.slug)
    || readEverStagedSlugs(root, batch.batchId).includes(item.slug);
  if (batch.stagingBranch && !wasAlreadyStaged) {
    if (batch.stagedSlugs.length > 0) {
      const hasStagedDep = item.dependsOn.some((dep) => dep !== item.slug && batch.stagedSlugs.includes(dep));
      if (hasStagedDep) return batch.stagingBranch;
    }
    if (batch.status === 'FAILED') {
      return batch.stagingBranch;
    }
  }
  return getBranchName(batch.chatWorktreeSlug);
}

export function buildCombinedBatchSpecMarkdown(
  batch: IntegrationBatchRecord,
  stagedWorkOrders: readonly WorkOrderRecord[],
  activeRulings?: readonly ProductRulingRecord[],
): string {
  const combinedScopeGlobs = [...new Set(
    stagedWorkOrders.flatMap((wo) => wo.physicalScopeGlobs.map((g) => g.trim()).filter(Boolean)),
  )];
  const lines: string[] = [
    `# Batch Integration Review (\`${batch.batchId}\`)`,
    '',
    `- **Feature:** \`${batch.chatWorktreeSlug}\``,
    `- **Staged Workers:** ${batch.stagedSlugs.map((s) => `\`${s}\``).join(', ') || 'none'}`,
    '',
  ];
  if (combinedScopeGlobs.length > 0) {
    lines.push('## Target Scope', '');
    for (const glob of combinedScopeGlobs) {
      lines.push(`- \`${glob}\``);
    }
    lines.push('');
  }
  lines.push(
    '## Combined Purpose & Acceptance Criteria',
    '',
  );
  for (const wo of stagedWorkOrders) {
    lines.push(`### ${wo.title} (\`${wo.id}\` v${wo.revision})`);
    lines.push('');
    lines.push(wo.purpose);
    lines.push('');
    if (wo.acceptanceCriteria.length > 0) {
      for (const ac of wo.acceptanceCriteria) {
        lines.push(`- ${ac}`);
      }
      lines.push('');
    }
  }
  if (activeRulings && activeRulings.length > 0) {
    lines.push('## Active Coordinator Rulings', '');
    for (const r of activeRulings) {
      lines.push(`### ${r.id}: ${r.decisionSummary}`);
      for (const cu of r.criteriaUpdates) {
        lines.push(`- ${cu}`);
      }
      lines.push('');
    }
  }
  return lines.join('\n');
}

/** Formats a single-truth summary string for a batch product review trial, surfacing unevaluable/payload failures instead of a misleading `APPROVE`. */
export function formatBatchProductReviewSummary(
  trial: TrialRecord,
  minBlockingSeverity: SeverityLevel = 4,
): string {
  if (trial.canMerge) {
    return `Batch product review passed (${trial.overallRecommendation}).`;
  }
  const payloadFailure = detectHarnessPayloadTruncation(trial, minBlockingSeverity);
  if (payloadFailure) {
    return `Batch product review incomplete (${payloadFailure.code}): ${payloadFailure.reason}`;
  }
  const disposition = resolveEffectiveTrialDisposition(trial, minBlockingSeverity);
  if (
    disposition.unevaluableReasons.length > 0 &&
    (trial.overallRecommendation === 'APPROVE' ||
      disposition.unevaluableReasons.includes('no-completed-evaluators') ||
      disposition.unevaluableReasons.includes('evaluator-error') ||
      disposition.unevaluableReasons.includes('required-diff-truncated') ||
      disposition.unevaluableReasons.includes('visual-evaluation-unavailable'))
  ) {
    const firstDetail = trial.visualEvaluationReason?.trim() || trial.evaluatorResults
      .map((r) => r.errorMessage?.trim() || r.visualEvaluationReason?.trim() || '')
      .find(Boolean);
    const reasonText = disposition.unevaluableReasons.join(', ');
    if (firstDetail) {
      return `Batch product review incomplete (${reasonText}): ${firstDetail.replace(/[\r\n]+/g, ' ').slice(0, 220)}`;
    }
    return `Batch product review incomplete (${reasonText}).`;
  }
  return `Batch product review requested action (${trial.overallRecommendation}).`;
}

async function defaultRunBatchProductReview(params: {
  repoRoot: string;
  batch: IntegrationBatchRecord;
  stagingWorktreePath: string;
  chatBranch: string;
  stagedWorkOrders: WorkOrderRecord[];
  verification: VerificationResult;
  config: CrucibleConfig;
  env?: NodeJS.ProcessEnv;
}): Promise<BatchProductReviewResult> {
  const targetSlug = params.batch.stagingSlug ?? params.batch.chatWorktreeSlug;
  const specSlug = params.batch.stagingSlug ?? deriveStagingSlug(params.batch.batchId);
  const stagedIdSet = new Set(params.stagedWorkOrders.map((wo) => wo.id));
  const activeRulings = withStateDb(params.repoRoot, (db) =>
    db.listProductRulings({ limit: 25 })
      .filter((r) => r.affectedWorkOrders.some((id) => stagedIdSet.has(id)))
      .slice(0, 10),
  );
  const specMarkdown = buildCombinedBatchSpecMarkdown(params.batch, params.stagedWorkOrders, activeRulings);
  const specAbs = getStagingSpecAbsPath(params.repoRoot, specSlug);
  fs.mkdirSync(path.dirname(specAbs), { recursive: true });
  fs.writeFileSync(specAbs, specMarkdown, 'utf8');

  const trial = await runBlindTrial({
    repoRoot: params.repoRoot,
    slug: targetSlug,
    config: params.config,
    preVerified: params.verification,
    baseRefOverride: params.chatBranch,
    specContentOverride: specMarkdown,
    spanStage: 'review_product',
    spanWorkOrderId: params.batch.chatWorktreeSlug,
    chatSessionId: params.batch.chatSessionId,
    ...(params.env ? { env: params.env } : {}),
  });
  return {
    passed: trial.canMerge,
    summary: formatBatchProductReviewSummary(trial, params.config.minBlockingSeverity),
    trial,
  };
}

function listBatchMembers(repoRoot: string, batchId: string): OrchestratorItemRecord[] {
  return withStateDb(repoRoot, (db) =>
    db.listOrchestratorItems({ includeTerminal: true }).filter(
      (i) => i.integrationBatchId === batchId && i.stage !== 'DISCARDED',
    ),
  );
}

function markPromotedInDb(
  repoRoot: string,
  batch: IntegrationBatchRecord,
  promotedSlugs: readonly string[],
  mergedCommitSha: string,
  now: string,
): IntegrationBatchRecord {
  const updatedBatch: IntegrationBatchRecord = {
    ...batch,
    status: 'PROMOTED',
    integrationHeadSha: mergedCommitSha,
    failureReason: null,
    updatedAt: now,
  };
  withStateDb(repoRoot, (db) => db.runInTransaction(() => {
    db.upsertIntegrationBatch(updatedBatch);
    for (const slug of promotedSlugs) {
      const item = db.getOrchestratorItemBySlug(slug);
      if (item && item.stage !== 'MERGED' && item.stage !== 'DISCARDED') {
        db.upsertOrchestratorItem({
          ...item,
          stage: 'MERGED',
          activeSessionId: null,
          blockedReason: null,
          updatedAt: now,
        });
      }
      const wo = db.getWorkOrder(slug);
      if (wo && wo.status !== 'MERGED' && wo.status !== 'CANCELLED') {
        db.upsertWorkOrder({ ...wo, status: 'MERGED', updatedAt: now });
      }
    }
  }));
  for (const slug of promotedSlugs) {
    try {
      recordIntegrationOutcome(repoRoot, {
        workOrderId: slug,
        outcome: 'MERGED',
        mergedCommitSha,
        summary: `Integrated ${slug} into session worktree ${batch.chatWorktreeSlug}.`,
        now,
      });
    } catch { /* best-effort when no WorkOrder exists */ }
  }
  return updatedBatch;
}

function emitBatchFailureAlertBestEffort(
  repoRoot: string,
  batch: IntegrationBatchRecord,
  phase: 'verify' | 'review' | 'promote',
  failureReason: string,
  now: string,
  verificationSpanId?: string | null,
): void {
  const memberSlugs = listBatchMembers(repoRoot, batch.batchId).map((m) => m.slug);
  const affectedWorkOrders = [...new Set([...batch.stagedSlugs, ...memberSlugs])];
  const primaryWoId = batch.stagedSlugs[0] ?? affectedWorkOrders[0];
  if (!primaryWoId) return;
  const safeReason = sanitizeTextForOrchestrator(failureReason).slice(0, 400);
  const isStreaming = batch.stagingSlug === null;
  try {
    recordProductQualityAlert(repoRoot, {
      workOrderId: primaryWoId,
      affectedWorkOrders,
      category: phase === 'review' ? 'contract-gap' : 'non-convergence',
      productImpactSummary: isStreaming
        ? `Deferred integration ${phase} failed for session worktree "${batch.chatWorktreeSlug}": ${safeReason}`
        : `Batch integration ${phase} failed for session worktree "${batch.chatWorktreeSlug}": ${safeReason}`,
      contractGap: isStreaming
        ? 'Combined worker changes in session worktree did not pass deferred integration gate; main branch remains untouched.'
        : 'Combined worker changes did not pass batch integration gate; dedicated session worktree remains untouched.',
      options: isStreaming
        ? [
            'Retry deferred integration after resolving the alert (coord_record_decision with retryBatchOnly: true, then coord_retry_batch)',
            'Issue a targeted fix task against the session worktree to resolve the integration issue',
            'Escalate to Human if resolving requires changing product purpose or contracts',
          ]
        : [
            'Retry batch integration after resolving the alert (coord_record_decision with retryBatchOnly: true, then coord_retry_batch)',
            'Issue a targeted fix task against the staging state (auto-triage attempts limited to 1)',
            'Discard this integration batch while keeping the dedicated session worktree intact',
          ],
      integrationBatchId: batch.batchId,
      batchPhase: phase,
      ...(verificationSpanId ? { verificationSpanId } : {}),
      now,
    });
  } catch { /* fail-safe: alert requires valid WorkOrder and clean text */ }
}

function saveBatch(repoRoot: string, batch: IntegrationBatchRecord): IntegrationBatchRecord {
  withStateDb(repoRoot, (db) => { db.upsertIntegrationBatch(batch); });
  return batch;
}

function findUnstagedBatchMembers(
  root: string,
  batch: IntegrationBatchRecord,
  justStagedSlug?: string,
): OrchestratorItemRecord[] {
  const stagedSet = new Set(batch.stagedSlugs);
  return listBatchMembers(root, batch.batchId).filter((m) => {
    if (m.stage === 'MERGED' || m.stage === 'DISCARDED') return false;
    if (m.stage === 'STAGED') return false;
    if (justStagedSlug && m.slug === justStagedSlug) return false;
    if (m.stage === 'MERGING' && stagedSet.has(m.slug)) return false;
    return true;
  });
}

/**
 * Executes Step A (`verify_integration`), Step B (`review_product`), and Step C (`promote` staging -> chat worktree).
 * On failure at any step, the dedicated chat worktree remains completely untouched.
 */
export async function runBatchIntegrationAndPromote(params: {
  repoRoot: string;
  batchId: string;
  config?: CrucibleConfig;
  env?: NodeJS.ProcessEnv;
  verifyFn?: typeof verifyWorkspace;
  reviewFn?: BatchProductReviewFn;
  skipVerifyAndReview?: boolean;
  justStagedSlug?: string;
}): Promise<IntegrateChatWorkerResult> {
  const root = normalizeWinPath(params.repoRoot);
  const config = params.config ?? loadConfig(root, params.env);
  let batch = withStateDb(root, (db) => db.getIntegrationBatch(params.batchId));
  if (!batch) {
    return { outcome: 'FAILED', batch: null, error: `Integration batch not found: "${params.batchId}".`, recoverable: false };
  }
  const stagingSlug = batch.stagingSlug;
  const stagingBranch = batch.stagingBranch;
  if (!stagingSlug || !stagingBranch) {
    return { outcome: 'FAILED', batch, error: `Integration batch "${batch.batchId}" has no staging worktree.`, recoverable: false };
  }
  const stagingWtPath = getWorktreePath(root, stagingSlug);
  if (!fs.existsSync(path.join(stagingWtPath, '.git'))) {
    return { outcome: 'FAILED', batch, error: `Staging worktree missing: ${stagingWtPath}`, recoverable: false };
  }

  const entryUnstaged = findUnstagedBatchMembers(root, batch, params.justStagedSlug);
  if (entryUnstaged.length > 0) {
    return {
      outcome: 'FAILED',
      batch,
      error: `Cannot verify/promote batch "${batch.batchId}" while member(s) are not staged: ${entryUnstaged.map((m) => `${m.slug}(${m.stage})`).join(', ')}.`,
      recoverable: false,
    };
  }
  const orphanedSlugs = findOrphanedStagedSlugs(root, batch);
  if (orphanedSlugs.length > 0) {
    const ts = new Date().toISOString();
    const failureReason = `Staging branch "${stagingBranch}" still contains commits from cancelled task(s): ${orphanedSlugs.join(', ')}. Discard and re-run the batch (crucible chat-wt batch-discard ${batch.batchId}) so the staging diff matches active WorkOrders.`;
    batch = saveBatch(root, { ...batch, status: 'FAILED', failureReason, updatedAt: ts });
    emitBatchFailureAlertBestEffort(root, batch, 'verify', failureReason, ts);
    return { outcome: 'FAILED', batch, error: failureReason, recoverable: false };
  }
  if (batch.stagedSlugs.length === 0) {
    return {
      outcome: 'FAILED',
      batch,
      error: `Integration batch "${batch.batchId}" has no staged tasks remaining to promote.`,
      recoverable: false,
    };
  }

  const chatInit = await ensureChatWorktree({ repoRoot: root, sessionId: batch.chatSessionId, config });
  const chatWtPath = chatInit.worktreePath;
  const chatBranch = chatInit.branchName;
  const now = () => new Date().toISOString();

  const liveChatHead = await runGit(chatWtPath, ['rev-parse', 'HEAD']);
  const liveStagingHead = await runGit(stagingWtPath, ['rev-parse', 'HEAD']);
  const canSkipVerifyAndReview = Boolean(
    params.skipVerifyAndReview
    && batch.verifiedChatHeadSha
    && batch.verifiedStagingHeadSha
    && liveChatHead === batch.verifiedChatHeadSha
    && liveStagingHead === batch.verifiedStagingHeadSha,
  );

  if (!canSkipVerifyAndReview) {
    const dirtyStaging = (await listDirtyPaths(stagingWtPath)).filter(
      (p) => !(p.replace(/\\/g, '/') === '.crucible-runtime' || p.replace(/\\/g, '/').startsWith('.crucible-runtime/')),
    );
    if (dirtyStaging.length > 0) {
      const ts = now();
      const failureReason = `Staging worktree "${stagingSlug}" has uncommitted changes: ${dirtyStaging.slice(0, 8).join(', ')}`;
      batch = saveBatch(root, { ...batch, status: 'FAILED', failureReason, updatedAt: ts });
      emitBatchFailureAlertBestEffort(root, batch, 'verify', failureReason, ts);
      return { outcome: 'INTEGRATION_FAILED', batch, phase: 'verify', failureReason };
    }

    // Rebase staging onto live chat branch BEFORE verify_integration so verification & review pin to the exact promoted SHA.
    const mergeBase = await runGit(stagingWtPath, ['merge-base', chatBranch, 'HEAD']).catch(() => '');
    if (mergeBase !== liveChatHead) {
      const failure = await rebaseOnto(stagingWtPath, chatBranch);
      if (failure) {
        const ts = now();
        const failureReason = `${failure.label} staging "${stagingSlug}" onto "${chatBranch}": ${failure.detail}`;
        batch = saveBatch(root, { ...batch, status: 'FAILED', failureReason, updatedAt: ts });
        emitBatchFailureAlertBestEffort(root, batch, 'verify', failureReason, ts);
        return { outcome: 'INTEGRATION_FAILED', batch, phase: 'verify', failureReason };
      }
    }
    const verifiedChatHeadSha = await runGit(chatWtPath, ['rev-parse', 'HEAD']);
    const verifiedStagingHeadSha = await runGit(stagingWtPath, ['rev-parse', 'HEAD']);

    // Step A: verify_integration
    const headChanged = batch.integrationHeadSha !== verifiedStagingHeadSha;
    batch = saveBatch(root, {
      ...batch,
      status: 'INTEGRATION_VERIFYING',
      integrationHeadSha: verifiedStagingHeadSha,
      verifiedChatHeadSha: null,
      verifiedStagingHeadSha: null,
      triageAttempts: headChanged ? 0 : batch.triageAttempts,
      failureReason: null,
      updatedAt: now(),
    });
    const verifyStart = Date.now();
    const verifySpanId = startExecutionSpanSafe(root, {
      workOrderId: batch.chatWorktreeSlug,
      chatSessionId: batch.chatSessionId,
      actor: 'M',
      stage: 'verify_integration',
      detailSummary: `integration verify (${batch.stagedSlugs.length} workers)`,
    });
    let verification: VerificationResult;
    let changedFiles: string[] = [];
    try {
      changedFiles = await listWorktreeChangedFiles(stagingWtPath, chatBranch).catch(() => [] as string[]);
      const stepLock = <T>(lockGroup: string, fn: () => Promise<T>, lockOpts?: { lockScope?: 'repo' | 'worktree'; maxConcurrency?: number }): Promise<T> =>
        withVerifyLock(root, fn, {
          lockGroup,
          worktreePath: stagingWtPath,
          ...(lockOpts?.lockScope ? { lockScope: lockOpts.lockScope } : {}),
          ...(lockOpts?.maxConcurrency ?? config.verifyLockLimits?.[lockGroup]
            ? { maxConcurrency: lockOpts?.maxConcurrency ?? config.verifyLockLimits?.[lockGroup]! }
            : {}),
          timeoutMs: Math.max(config.evaluatorTimeoutMs * 2, 300_000),
          ...(params.env ? { env: params.env } : {}),
        });
      verification = await (params.verifyFn ?? verifyWorkspace)(stagingWtPath, config, {
        tier: 'full',
        baseRef: chatBranch,
        changedFiles,
        disableWriteGuard: true,
        withStepLock: stepLock,
      });
    } catch (err: unknown) {
      const failureReason = errorMessage(err);
      finishExecutionSpanSafe(root, verifySpanId, {
        status: 'FAILED',
        durationMs: Math.max(0, Date.now() - verifyStart),
        detailSummary: failureReason.slice(0, 140),
      });
      const ts = now();
      batch = saveBatch(root, { ...batch, status: 'FAILED', failureReason, updatedAt: ts });
      emitBatchFailureAlertBestEffort(root, batch, 'verify', failureReason, ts, verifySpanId);
      return { outcome: 'INTEGRATION_FAILED', batch, phase: 'verify', failureReason };
    }
    if (!verification.passed) {
      const failedSteps = verification.steps.filter((s) => !s.passed);
      const failureReason = failedSteps.map((s) => `[${s.step}] ${s.detail}`).join('; ') || 'Integration verification failed.';
      finishExecutionSpanSafe(root, verifySpanId, {
        status: 'FAILED',
        durationMs: Math.max(0, Date.now() - verifyStart),
        detailSummary: failureReason.slice(0, 140),
      });
      const ts = now();
      batch = saveBatch(root, { ...batch, status: 'FAILED', failureReason, updatedAt: ts });
      emitBatchFailureAlertBestEffort(root, batch, 'verify', failureReason, ts, verifySpanId);
      return { outcome: 'INTEGRATION_FAILED', batch, phase: 'verify', failureReason };
    }
    finishExecutionSpanSafe(root, verifySpanId, {
      status: 'PASSED',
      durationMs: Math.max(0, Date.now() - verifyStart),
      detailSummary: `verified ${changedFiles.length} changed file(s)`,
    });

    // Step B: review_product
    batch = saveBatch(root, { ...batch, status: 'INTEGRATION_REVIEWING', updatedAt: now() });
    const stagedWorkOrders = withStateDb(root, (db) =>
      batch!.stagedSlugs
        .map((s) => db.getWorkOrder(s))
        .filter((w): w is WorkOrderRecord => w !== null),
    );
    const usesDefaultReview = params.reviewFn === undefined;
    const reviewStart = Date.now();
    const reviewSpanId = usesDefaultReview
      ? null
      : startExecutionSpanSafe(root, {
          workOrderId: batch.chatWorktreeSlug,
          chatSessionId: batch.chatSessionId,
          actor: 'Q',
          stage: 'review_product',
          detailSummary: `batch product review (${batch.stagedSlugs.length} workers)`,
        });
    let reviewRes: BatchProductReviewResult;
    try {
      reviewRes = await (params.reviewFn ?? defaultRunBatchProductReview)({
        repoRoot: root,
        batch,
        stagingWorktreePath: stagingWtPath,
        chatBranch,
        stagedWorkOrders,
        verification,
        config,
        ...(params.env ? { env: params.env } : {}),
      });
    } catch (err: unknown) {
      const failureReason = errorMessage(err);
      if (reviewSpanId) {
        finishExecutionSpanSafe(root, reviewSpanId, {
          status: 'FAILED',
          durationMs: Math.max(0, Date.now() - reviewStart),
          detailSummary: failureReason.slice(0, 140),
        });
      }
      const ts = now();
      batch = saveBatch(root, { ...batch, status: 'FAILED', failureReason, updatedAt: ts });
      emitBatchFailureAlertBestEffort(root, batch, 'review', failureReason, ts);
      return { outcome: 'INTEGRATION_FAILED', batch, phase: 'review', failureReason };
    }
    if (reviewSpanId) {
      finishExecutionSpanSafe(root, reviewSpanId, {
        status: reviewRes.passed ? 'PASSED' : 'FAILED',
        durationMs: Math.max(0, Date.now() - reviewStart),
        detailSummary: reviewRes.summary.slice(0, 140),
      });
    }
    if (!reviewRes.passed) {
      const ts = now();
      const failureReason = reviewRes.summary || 'Batch product review failed.';
      batch = saveBatch(root, { ...batch, status: 'FAILED', failureReason, updatedAt: ts });
      emitBatchFailureAlertBestEffort(root, batch, 'review', failureReason, ts);
      return { outcome: 'INTEGRATION_FAILED', batch, phase: 'review', failureReason };
    }
    batch = saveBatch(root, {
      ...batch,
      verifiedChatHeadSha,
      verifiedStagingHeadSha,
      integrationHeadSha: verifiedStagingHeadSha,
      updatedAt: now(),
    });
  }

  // Re-verify member completeness before Step C promotion.
  const prePromoteUnstaged = findUnstagedBatchMembers(root, batch, params.justStagedSlug);
  if (prePromoteUnstaged.length > 0) {
    return {
      outcome: 'FAILED',
      batch,
      error: `Cannot promote batch "${batch.batchId}" while member(s) are not staged: ${prePromoteUnstaged.map((m) => `${m.slug}(${m.stage})`).join(', ')}.`,
      recoverable: false,
    };
  }

  // Step C: Promote staging -> dedicated chat worktree (single FF merge; NO silent rebase)
  const mergeStart = Date.now();
  const mergeSpanId = startExecutionSpanSafe(root, {
    workOrderId: batch.chatWorktreeSlug,
    chatSessionId: batch.chatSessionId,
    actor: 'M',
    stage: 'merge',
    detailSummary: `promote ${stagingSlug} -> ${batch.chatWorktreeSlug}`,
  });
  const promoteRes = await mergeBranchIntoWorktree({
    repoRoot: root,
    sourceSlug: stagingSlug,
    targetWorktreePath: chatWtPath,
    targetBranch: chatBranch,
    cleanupSource: true,
    allowRebase: false,
  });
  if (!promoteRes.ok) {
    const ts = now();
    if (promoteRes.phase === 'target-dirty') {
      const errMsg = promoteRes.error ?? `Dedicated chat worktree "${batch.chatWorktreeSlug}" has uncommitted changes.`;
      finishExecutionSpanSafe(root, mergeSpanId, {
        status: 'BLOCKED',
        durationMs: Math.max(0, Date.now() - mergeStart),
        detailSummary: 'chat worktree dirty; awaiting save/commit',
      });
      batch = saveBatch(root, { ...batch, status: 'READY_TO_PROMOTE', failureReason: errMsg, updatedAt: ts });
      return {
        outcome: 'READY_TO_PROMOTE',
        batch,
        dirtyFiles: promoteRes.dirtyFiles ?? [],
        error: errMsg,
      };
    }
    const failureReason = promoteRes.error ?? `Failed to promote "${stagingSlug}" into "${chatBranch}".`;
    finishExecutionSpanSafe(root, mergeSpanId, {
      status: 'FAILED',
      durationMs: Math.max(0, Date.now() - mergeStart),
      detailSummary: failureReason.slice(0, 140),
    });
    batch = saveBatch(root, { ...batch, status: 'FAILED', failureReason, updatedAt: ts });
    emitBatchFailureAlertBestEffort(root, batch, 'promote', failureReason, ts);
    return { outcome: 'INTEGRATION_FAILED', batch, phase: 'promote', failureReason };
  }

  finishExecutionSpanSafe(root, mergeSpanId, {
    status: 'PASSED',
    durationMs: Math.max(0, Date.now() - mergeStart),
    detailSummary: `Promoted ${promoteRes.mergedCommitSha ?? ''} -> ${batch.chatWorktreeSlug}`,
  });
  cleanupStagingSpecFile(root, stagingSlug);
  const promotedSlugs = [...batch.stagedSlugs];
  const updatedBatch = markPromotedInDb(root, batch, promotedSlugs, promoteRes.mergedCommitSha!, now());
  return {
    outcome: 'PROMOTED',
    batch: updatedBatch,
    mergedCommitSha: promoteRes.mergedCommitSha!,
    targetBranch: chatBranch,
    promotedSlugs,
    ...(promoteRes.cleanupWarning ? { cleanupWarning: promoteRes.cleanupWarning } : {}),
  };
}

/**
 * Runs the deferred integration check (`verify_integration` + optional `review_product`)
 * directly on the dedicated session worktree after all streaming batch members have merged.
 */
export async function runDeferredChatIntegrationCheck(params: {
  repoRoot: string;
  batchId: string;
  config?: CrucibleConfig;
  env?: NodeJS.ProcessEnv;
  verifyFn?: typeof verifyWorkspace;
  reviewFn?: BatchProductReviewFn;
  justPromotedSlug?: string;
}): Promise<IntegrateChatWorkerResult> {
  const root = normalizeWinPath(params.repoRoot);
  const config = params.config ?? loadConfig(root, params.env);
  let batch = withStateDb(root, (db) => db.getIntegrationBatch(params.batchId));
  if (!batch) {
    return { outcome: 'FAILED', batch: null, error: `Integration batch not found: "${params.batchId}".`, recoverable: false };
  }
  if (batch.stagingSlug !== null) {
    return { outcome: 'FAILED', batch, error: `Integration batch "${batch.batchId}" is an atomic staging batch, not a streaming batch.`, recoverable: false };
  }
  const unmerged = listBatchMembers(root, batch.batchId).filter((m) => {
    if (m.stage === 'MERGED' || m.stage === 'DISCARDED') return false;
    if (params.justPromotedSlug && m.slug === params.justPromotedSlug) return false;
    return true;
  });
  if (unmerged.length > 0) {
    return {
      outcome: 'FAILED',
      batch,
      error: `Cannot run deferred integration check for batch "${batch.batchId}" while member(s) remain unmerged: ${unmerged.map((m) => `${m.slug}(${m.stage})`).join(', ')}.`,
      recoverable: false,
    };
  }
  if (batch.stagedSlugs.length === 0) {
    return {
      outcome: 'FAILED',
      batch,
      error: `Integration batch "${batch.batchId}" has no promoted tasks to verify.`,
      recoverable: false,
    };
  }

  const chatInit = await ensureChatWorktree({ repoRoot: root, sessionId: batch.chatSessionId, config });
  const chatWtPath = chatInit.worktreePath;
  const chatBranch = chatInit.branchName;
  const now = () => new Date().toISOString();
  const currentChatHeadSha = await runGit(chatWtPath, ['rev-parse', 'HEAD']);

  if (batch.stagedSlugs.length <= 1) {
    batch = saveBatch(root, {
      ...batch,
      status: 'PROMOTED',
      integrationHeadSha: currentChatHeadSha,
      verifiedChatHeadSha: currentChatHeadSha,
      failureReason: null,
      updatedAt: now(),
    });
    return {
      outcome: 'PROMOTED',
      batch,
      mergedCommitSha: currentChatHeadSha,
      targetBranch: chatBranch,
      promotedSlugs: [...batch.stagedSlugs],
    };
  }

  const dirtyChat = (await listDirtyPaths(chatWtPath)).filter(
    (p) => !(p.replace(/\\/g, '/') === '.crucible-runtime' || p.replace(/\\/g, '/').startsWith('.crucible-runtime/')),
  );
  if (dirtyChat.length > 0) {
    const errMsg = `Dedicated chat worktree "${batch.chatWorktreeSlug}" has uncommitted changes: ${dirtyChat.slice(0, 8).join(', ')}`;
    batch = saveBatch(root, {
      ...batch,
      status: 'READY_TO_PROMOTE',
      failureReason: errMsg,
      updatedAt: now(),
    });
    return {
      outcome: 'READY_TO_PROMOTE',
      batch,
      dirtyFiles: dirtyChat,
      error: errMsg,
    };
  }

  let baseRef = await resolveDefaultBaseRef(root);
  if (batch.baseCommitSha) {
    const isAncestor = await runGit(chatWtPath, ['merge-base', '--is-ancestor', batch.baseCommitSha, 'HEAD'])
      .then(() => true, () => false);
    if (isAncestor) {
      baseRef = batch.baseCommitSha;
    }
  }

  const headChanged = batch.integrationHeadSha !== currentChatHeadSha;
  batch = saveBatch(root, {
    ...batch,
    status: 'INTEGRATION_VERIFYING',
    integrationHeadSha: currentChatHeadSha,
    verifiedChatHeadSha: null,
    triageAttempts: headChanged ? 0 : batch.triageAttempts,
    failureReason: null,
    updatedAt: now(),
  });

  // Step A: deferred verify_integration
  const verifyStart = Date.now();
  const verifySpanId = startExecutionSpanSafe(root, {
    workOrderId: batch.chatWorktreeSlug,
    chatSessionId: batch.chatSessionId,
    actor: 'M',
    stage: 'verify_integration',
    detailSummary: `deferred integration verify (${batch.stagedSlugs.length} workers)`,
  });
  let verification: VerificationResult;
  let changedFiles: string[] = [];
  try {
    changedFiles = await listWorktreeChangedFiles(chatWtPath, baseRef).catch(() => [] as string[]);
    const stepLock = <T>(lockGroup: string, fn: () => Promise<T>, lockOpts?: { lockScope?: 'repo' | 'worktree'; maxConcurrency?: number }): Promise<T> =>
      withVerifyLock(root, fn, {
        lockGroup,
        worktreePath: chatWtPath,
        ...(lockOpts?.lockScope ? { lockScope: lockOpts.lockScope } : {}),
        ...(lockOpts?.maxConcurrency ?? config.verifyLockLimits?.[lockGroup]
          ? { maxConcurrency: lockOpts?.maxConcurrency ?? config.verifyLockLimits?.[lockGroup]! }
          : {}),
        timeoutMs: Math.max(config.evaluatorTimeoutMs * 2, 300_000),
        ...(params.env ? { env: params.env } : {}),
      });
    verification = await (params.verifyFn ?? verifyWorkspace)(chatWtPath, config, {
      tier: 'full',
      baseRef,
      changedFiles,
      disableWriteGuard: true,
      withStepLock: stepLock,
    });
  } catch (err: unknown) {
    const failureReason = errorMessage(err);
    finishExecutionSpanSafe(root, verifySpanId, {
      status: 'FAILED',
      durationMs: Math.max(0, Date.now() - verifyStart),
      detailSummary: failureReason.slice(0, 140),
    });
    const ts = now();
    batch = saveBatch(root, { ...batch, status: 'FAILED', failureReason, updatedAt: ts });
    emitBatchFailureAlertBestEffort(root, batch, 'verify', failureReason, ts, verifySpanId);
    return { outcome: 'INTEGRATION_FAILED', batch, phase: 'verify', failureReason };
  }
  if (!verification.passed) {
    const failedSteps = verification.steps.filter((s) => !s.passed);
    const failureReason = failedSteps.map((s) => `[${s.step}] ${s.detail}`).join('; ') || 'Deferred integration verification failed.';
    finishExecutionSpanSafe(root, verifySpanId, {
      status: 'FAILED',
      durationMs: Math.max(0, Date.now() - verifyStart),
      detailSummary: failureReason.slice(0, 140),
    });
    const ts = now();
    batch = saveBatch(root, { ...batch, status: 'FAILED', failureReason, updatedAt: ts });
    emitBatchFailureAlertBestEffort(root, batch, 'verify', failureReason, ts, verifySpanId);
    return { outcome: 'INTEGRATION_FAILED', batch, phase: 'verify', failureReason };
  }
  finishExecutionSpanSafe(root, verifySpanId, {
    status: 'PASSED',
    durationMs: Math.max(0, Date.now() - verifyStart),
    detailSummary: `deferred verified ${changedFiles.length} changed file(s)`,
  });

  // Step B: deferred review_product (unless deferredIntegrationReview === false)
  if (config.deferredIntegrationReview !== false) {
    batch = saveBatch(root, { ...batch, status: 'INTEGRATION_REVIEWING', updatedAt: now() });
    const stagedWorkOrders = withStateDb(root, (db) =>
      batch!.stagedSlugs
        .map((s) => db.getWorkOrder(s))
        .filter((w): w is WorkOrderRecord => w !== null),
    );
    const usesDefaultReview = params.reviewFn === undefined;
    const reviewStart = Date.now();
    const reviewSpanId = usesDefaultReview
      ? null
      : startExecutionSpanSafe(root, {
          workOrderId: batch.chatWorktreeSlug,
          chatSessionId: batch.chatSessionId,
          actor: 'Q',
          stage: 'review_product',
          detailSummary: `deferred batch product review (${batch.stagedSlugs.length} workers)`,
        });
    let reviewRes: BatchProductReviewResult;
    const tempSpecSlug = deriveStagingSlug(batch.batchId);
    try {
      reviewRes = await (params.reviewFn ?? defaultRunBatchProductReview)({
        repoRoot: root,
        batch,
        stagingWorktreePath: chatWtPath,
        chatBranch: baseRef,
        stagedWorkOrders,
        verification,
        config,
        ...(params.env ? { env: params.env } : {}),
      });
    } catch (err: unknown) {
      const failureReason = errorMessage(err);
      if (reviewSpanId) {
        finishExecutionSpanSafe(root, reviewSpanId, {
          status: 'FAILED',
          durationMs: Math.max(0, Date.now() - reviewStart),
          detailSummary: failureReason.slice(0, 140),
        });
      }
      const ts = now();
      batch = saveBatch(root, { ...batch, status: 'FAILED', failureReason, updatedAt: ts });
      emitBatchFailureAlertBestEffort(root, batch, 'review', failureReason, ts);
      return { outcome: 'INTEGRATION_FAILED', batch, phase: 'review', failureReason };
    } finally {
      cleanupStagingSpecFile(root, tempSpecSlug);
    }
    if (reviewSpanId) {
      finishExecutionSpanSafe(root, reviewSpanId, {
        status: reviewRes.passed ? 'PASSED' : 'FAILED',
        durationMs: Math.max(0, Date.now() - reviewStart),
        detailSummary: reviewRes.summary.slice(0, 140),
      });
    }
    if (!reviewRes.passed) {
      const ts = now();
      const failureReason = reviewRes.summary || 'Deferred batch product review failed.';
      batch = saveBatch(root, { ...batch, status: 'FAILED', failureReason, updatedAt: ts });
      emitBatchFailureAlertBestEffort(root, batch, 'review', failureReason, ts);
      return { outcome: 'INTEGRATION_FAILED', batch, phase: 'review', failureReason };
    }
  }

  batch = saveBatch(root, {
    ...batch,
    status: 'PROMOTED',
    verifiedChatHeadSha: currentChatHeadSha,
    integrationHeadSha: currentChatHeadSha,
    failureReason: null,
    updatedAt: now(),
  });
  return {
    outcome: 'PROMOTED',
    batch,
    mergedCommitSha: currentChatHeadSha,
    targetBranch: chatBranch,
    promotedSlugs: [...batch.stagedSlugs],
  };
}

/**
 * Integrates a verified chat-scoped worker:
 * - Streaming mode (default): merges each approved worker immediately into the dedicated chat worktree
 *   and runs deferred `verify_integration` + optional `review_product` once all batch members complete.
 * - Atomic mode (`integrationMode: "atomic"` or existing `stagingSlug !== null`): uses 2-layer fast path
 *   for single workers and 3-layer lazy staging for multi-worker batches.
 */
export async function integrateChatWorker(params: {
  repoRoot: string;
  item: OrchestratorItemRecord;
  config?: CrucibleConfig;
  env?: NodeJS.ProcessEnv;
  verifyFn?: typeof verifyWorkspace;
  reviewFn?: BatchProductReviewFn;
}): Promise<IntegrateChatWorkerResult> {
  const root = normalizeWinPath(params.repoRoot);
  const config = params.config ?? loadConfig(root, params.env);
  const batchId = params.item.integrationBatchId;
  const chatSessionId = params.item.sourceChatId;
  if (!batchId || !isChatScopedSessionId(chatSessionId)) {
    return { outcome: 'FAILED', batch: null, error: `Item "${params.item.slug}" is not attached to a chat integration batch.`, recoverable: false };
  }

  let batch = withStateDb(root, (db) => db.getIntegrationBatch(batchId));
  if (!batch) {
    batch = resolveOrCreateActiveBatchForChat(root, chatSessionId!);
  }
  const chatInit = await ensureChatWorktree({ repoRoot: root, sessionId: chatSessionId!, config });
  const chatWtPath = chatInit.worktreePath;
  const chatBranch = chatInit.branchName;
  const now = () => new Date().toISOString();

  // Legacy self-worktree reuse: task IS the chat worktree itself.
  if (params.item.slug === batch.chatWorktreeSlug) {
    const headSha = await runGit(chatWtPath, ['rev-parse', 'HEAD']).catch(() => '');
    const updatedBatch = markPromotedInDb(root, batch, [params.item.slug], headSha, now());
    return {
      outcome: 'PROMOTED',
      batch: updatedBatch,
      mergedCommitSha: headSha,
      targetBranch: chatBranch,
      promotedSlugs: [params.item.slug],
    };
  }

  // Unified approval basis check for managed WorkOrders before merging into chat or staging.
  const managedBaseline = (() => {
    try { return getEvaluationBaseline(root, params.item.slug, config); } catch { return null; }
  })();
  if (managedBaseline) {
    const workerWtPath = getWorktreePath(root, params.item.slug);
    const workerHeadSha = await runGit(workerWtPath, ['rev-parse', 'HEAD']).catch(() => '');
    const workerBaseRef = await resolveWorkerBaseRef(root, params.item, config);
    const workerChangedFiles = await listWorktreeChangedFiles(workerWtPath, workerBaseRef).catch(() => [] as string[]);
    const eligibility = evaluateIntegrationEligibility(root, {
      workOrderId: params.item.slug,
      candidateSha: workerHeadSha,
      changedFiles: workerChangedFiles,
      expectedOwnerChatId: chatSessionId,
      targetBranch: batch.stagingBranch ?? chatBranch,
      minBlockingSeverity: config.minBlockingSeverity,
    });
    if (!eligibility.eligible) {
      return {
        outcome: 'FAILED',
        batch,
        error: `Integration gate blocked (${eligibility.status}): ${eligibility.reasons.join('; ')}`,
        recoverable: false,
      };
    }
  }

  const integrationMode = resolveEffectiveIntegrationMode(config, batch);

  if (integrationMode === 'streaming') {
    const chatHeadBefore = await runGit(chatWtPath, ['rev-parse', 'HEAD']).catch(() => '');
    const mergeStart = Date.now();
    const mergeSpanId = startExecutionSpanSafe(root, {
      workOrderId: params.item.slug,
      chatSessionId: chatSessionId!,
      actor: 'M',
      stage: 'merge',
      detailSummary: `direct stream merge ${params.item.slug} -> ${batch.chatWorktreeSlug}`,
    });
    const mergeRes = await mergeBranchIntoWorktree({
      repoRoot: root,
      sourceSlug: params.item.slug,
      targetWorktreePath: chatWtPath,
      targetBranch: chatBranch,
      cleanupSource: true,
    });
    if (!mergeRes.ok) {
      if (mergeRes.phase === 'target-dirty') {
        const errMsg = mergeRes.error ?? `Dedicated chat worktree "${batch.chatWorktreeSlug}" has uncommitted changes.`;
        finishExecutionSpanSafe(root, mergeSpanId, {
          status: 'BLOCKED',
          durationMs: Math.max(0, Date.now() - mergeStart),
          detailSummary: 'chat worktree dirty; awaiting save/commit',
        });
        batch = saveBatch(root, { ...batch, status: 'READY_TO_PROMOTE', failureReason: errMsg, updatedAt: now() });
        return {
          outcome: 'READY_TO_PROMOTE',
          batch,
          dirtyFiles: mergeRes.dirtyFiles ?? [],
          error: errMsg,
        };
      }
      const errMsg = mergeRes.error ?? `Failed to merge "${params.item.slug}" into "${chatBranch}".`;
      finishExecutionSpanSafe(root, mergeSpanId, {
        status: 'FAILED',
        durationMs: Math.max(0, Date.now() - mergeStart),
        detailSummary: errMsg.slice(0, 140),
      });
      return {
        outcome: 'FAILED',
        batch,
        error: errMsg,
        ...rebaseRecovery(mergeRes),
      };
    }

    finishExecutionSpanSafe(root, mergeSpanId, {
      status: 'PASSED',
      durationMs: Math.max(0, Date.now() - mergeStart),
      detailSummary: `Stream-merged ${mergeRes.mergedCommitSha ?? ''} -> ${batch.chatWorktreeSlug}`,
    });

    const ts = now();
    const mergedSha = mergeRes.mergedCommitSha!;
    const settled = withStateDb(root, (db) => db.runInTransaction(() => {
      const itemRow = db.getOrchestratorItemBySlug(params.item.slug);
      if (itemRow && itemRow.stage !== 'MERGED' && itemRow.stage !== 'DISCARDED') {
        db.upsertOrchestratorItem({
          ...itemRow,
          stage: 'MERGED',
          activeSessionId: null,
          blockedReason: null,
          updatedAt: ts,
        });
      }
      const wo = db.getWorkOrder(params.item.slug);
      if (wo && wo.status !== 'MERGED' && wo.status !== 'CANCELLED') {
        db.upsertWorkOrder({ ...wo, status: 'MERGED', updatedAt: ts });
      }
      const latestBatch = db.getIntegrationBatch(batch!.batchId) ?? batch!;
      const nextStagedSlugs = [...new Set([...latestBatch.stagedSlugs, params.item.slug])];
      const currentMembers = db.listOrchestratorItems({ includeTerminal: true }).filter(
        (m) => m.integrationBatchId === latestBatch.batchId && m.stage !== 'DISCARDED',
      );
      const remaining = currentMembers.filter((m) => m.id !== params.item.id && m.stage !== 'MERGED');
      const nextStatus = remaining.length === 0 && nextStagedSlugs.length <= 1 ? 'PROMOTED' : 'COLLECTING';
      const updatedBatch: IntegrationBatchRecord = {
        ...latestBatch,
        baseCommitSha: latestBatch.baseCommitSha || chatHeadBefore || null,
        stagedSlugs: nextStagedSlugs,
        integrationHeadSha: mergedSha,
        ...(nextStatus === 'PROMOTED' ? { verifiedChatHeadSha: mergedSha } : {}),
        triageAttempts: 0,
        failureReason: null,
        status: nextStatus,
        updatedAt: ts,
      };
      db.upsertIntegrationBatch(updatedBatch);
      const promotedCount = currentMembers.filter((m) => m.id === params.item.id || m.stage === 'MERGED').length;
      return {
        updatedBatch,
        remainingCount: remaining.length,
        promotedCount,
        totalCount: currentMembers.length,
      };
    }));

    try {
      recordIntegrationOutcome(root, {
        workOrderId: params.item.slug,
        outcome: 'MERGED',
        mergedCommitSha: mergedSha,
        summary: `Stream-integrated ${params.item.slug} into session worktree ${settled.updatedBatch.chatWorktreeSlug}.`,
        now: ts,
      });
    } catch { /* best-effort when no WorkOrder exists */ }

    if (settled.remainingCount > 0) {
      return {
        outcome: 'PROMOTED',
        batch: settled.updatedBatch,
        mergedCommitSha: mergedSha,
        targetBranch: chatBranch,
        promotedSlugs: [params.item.slug],
        deferredIntegrationPending: true,
        promotedCount: settled.promotedCount,
        totalCount: settled.totalCount,
        ...(mergeRes.cleanupWarning ? { cleanupWarning: mergeRes.cleanupWarning } : {}),
      };
    }

    if (settled.updatedBatch.stagedSlugs.length <= 1) {
      return {
        outcome: 'PROMOTED',
        batch: settled.updatedBatch,
        mergedCommitSha: mergedSha,
        targetBranch: chatBranch,
        promotedSlugs: [params.item.slug],
        promotedCount: 1,
        totalCount: 1,
        ...(mergeRes.cleanupWarning ? { cleanupWarning: mergeRes.cleanupWarning } : {}),
      };
    }

    const deferred = await runDeferredChatIntegrationCheck({
      repoRoot: root,
      batchId: settled.updatedBatch.batchId,
      config,
      justPromotedSlug: params.item.slug,
      ...(params.env ? { env: params.env } : {}),
      ...(params.verifyFn ? { verifyFn: params.verifyFn } : {}),
      ...(params.reviewFn ? { reviewFn: params.reviewFn } : {}),
    });
    if (deferred.outcome === 'PROMOTED' && mergeRes.cleanupWarning) {
      return {
        ...deferred,
        cleanupWarning: deferred.cleanupWarning
          ? `${mergeRes.cleanupWarning} ${deferred.cleanupWarning}`
          : mergeRes.cleanupWarning,
      };
    }
    return deferred;
  }

  const members = listBatchMembers(root, batch.batchId);
  const isSingleWorkerFastPath = members.length <= 1 && batch.stagingSlug === null;

  if (isSingleWorkerFastPath) {
    const mergeStart = Date.now();
    const mergeSpanId = startExecutionSpanSafe(root, {
      workOrderId: params.item.slug,
      chatSessionId: chatSessionId!,
      actor: 'M',
      stage: 'merge',
      detailSummary: `direct merge ${params.item.slug} -> ${batch.chatWorktreeSlug}`,
    });
    const mergeRes = await mergeBranchIntoWorktree({
      repoRoot: root,
      sourceSlug: params.item.slug,
      targetWorktreePath: chatWtPath,
      targetBranch: chatBranch,
      cleanupSource: true,
    });
    if (!mergeRes.ok) {
      if (mergeRes.phase === 'target-dirty') {
        const errMsg = mergeRes.error ?? `Dedicated chat worktree "${batch.chatWorktreeSlug}" has uncommitted changes.`;
        finishExecutionSpanSafe(root, mergeSpanId, {
          status: 'BLOCKED',
          durationMs: Math.max(0, Date.now() - mergeStart),
          detailSummary: 'chat worktree dirty; awaiting save/commit',
        });
        batch = saveBatch(root, { ...batch, status: 'READY_TO_PROMOTE', failureReason: errMsg, updatedAt: now() });
        return {
          outcome: 'READY_TO_PROMOTE',
          batch,
          dirtyFiles: mergeRes.dirtyFiles ?? [],
          error: errMsg,
        };
      }
      const errMsg = mergeRes.error ?? `Failed to merge "${params.item.slug}" into "${chatBranch}".`;
      finishExecutionSpanSafe(root, mergeSpanId, {
        status: 'FAILED',
        durationMs: Math.max(0, Date.now() - mergeStart),
        detailSummary: errMsg.slice(0, 140),
      });
      return {
        outcome: 'FAILED',
        batch,
        error: errMsg,
        ...rebaseRecovery(mergeRes),
      };
    }

    finishExecutionSpanSafe(root, mergeSpanId, {
      status: 'PASSED',
      durationMs: Math.max(0, Date.now() - mergeStart),
      detailSummary: `Merged ${mergeRes.mergedCommitSha ?? ''} -> ${batch.chatWorktreeSlug}`,
    });
    const ts = now();
    const updatedBatch = markPromotedInDb(
      root,
      { ...batch, stagedSlugs: [...new Set([...batch.stagedSlugs, params.item.slug])] },
      [params.item.slug],
      mergeRes.mergedCommitSha!,
      ts,
    );
    return {
      outcome: 'PROMOTED',
      batch: updatedBatch,
      mergedCommitSha: mergeRes.mergedCommitSha!,
      targetBranch: chatBranch,
      promotedSlugs: [params.item.slug],
      ...(mergeRes.cleanupWarning ? { cleanupWarning: mergeRes.cleanupWarning } : {}),
    };
  }

  // Lazy Staging Path (3-layer: 2+ workers)
  let stagingSlug = batch.stagingSlug;
  let stagingBranch = batch.stagingBranch;
  if (!stagingSlug || !stagingBranch) {
    stagingSlug = deriveStagingSlug(batch.batchId);
    const created = await createBranchWorktree({
      repoRoot: root,
      slug: stagingSlug,
      baseRef: chatBranch,
      config,
    });
    stagingBranch = created.branchName;
    batch = saveBatch(root, {
      ...batch,
      stagingSlug,
      stagingBranch,
      baseCommitSha: created.baseCommitSha || null,
      status: 'STAGING',
      failureReason: null,
      updatedAt: now(),
    });
  } else {
    const existingWt = getWorktreePath(root, stagingSlug);
    if (!fs.existsSync(path.join(existingWt, '.git'))) {
      const recreated = await createBranchWorktree({
        repoRoot: root,
        slug: stagingSlug,
        baseRef: chatBranch,
        config,
      });
      stagingBranch = recreated.branchName;
    }
  }

  const everStaged = readEverStagedSlugs(root, batch.batchId);
  const wasPreviouslyStaged = batch.stagedSlugs.includes(params.item.slug) || everStaged.includes(params.item.slug);
  const otherStagedSlugs = batch.stagedSlugs.filter((s) => s !== params.item.slug);
  if (otherStagedSlugs.length === 0 && (wasPreviouslyStaged || everStaged.length > 0)) {
    const clean = await recreateCleanStagingWorktree({
      repoRoot: root,
      stagingSlug,
      stagingBranch,
      chatBranch,
      config,
    });
    stagingBranch = clean.branchName;
    clearEverStagedSlugs(root, batch.batchId, now());
    batch = saveBatch(root, {
      ...batch,
      stagingSlug,
      stagingBranch,
      baseCommitSha: clean.baseCommitSha || null,
      status: 'STAGING',
      stagedSlugs: [],
      failureReason: null,
      updatedAt: now(),
    });
  }

  const stagingWtPath = getWorktreePath(root, stagingSlug);
  const stageMergeStart = Date.now();
  const stageSpanId = startExecutionSpanSafe(root, {
    workOrderId: params.item.slug,
    chatSessionId: chatSessionId!,
    actor: 'M',
    stage: 'merge',
    detailSummary: `stage ${params.item.slug} -> ${stagingSlug}`,
  });
  let stageRes = await mergeBranchIntoWorktree({
    repoRoot: root,
    sourceSlug: params.item.slug,
    targetWorktreePath: stagingWtPath,
    targetBranch: stagingBranch,
    cleanupSource: true,
  });
  if (!stageRes.ok && stageRes.phase === 'rebase-conflict' && wasPreviouslyStaged && otherStagedSlugs.length > 0) {
    const restaged = await restageWorkerReplacingOwnCommits({
      repoRoot: root,
      sourceSlug: params.item.slug,
      stagingWorktreePath: stagingWtPath,
      stagingBranch,
      cleanupSource: true,
    });
    if (!restaged.ok) {
      const ts = now();
      finishExecutionSpanSafe(root, stageSpanId, {
        status: 'FAILED',
        durationMs: Math.max(0, Date.now() - stageMergeStart),
        detailSummary: restaged.error.slice(0, 140),
      });
      batch = saveBatch(root, { ...batch, status: 'FAILED', failureReason: restaged.error, updatedAt: ts });
      emitBatchFailureAlertBestEffort(root, batch, 'verify', restaged.error, ts);
      return {
        outcome: 'FAILED',
        batch,
        error: restaged.error,
        recoverable: false,
      };
    }
    stageRes = { ok: true, merged: true, mergedCommitSha: restaged.mergedCommitSha };
  }
  if (!stageRes.ok) {
    const errMsg = stageRes.error ?? `Failed to stage "${params.item.slug}" into "${stagingBranch}".`;
    finishExecutionSpanSafe(root, stageSpanId, {
      status: 'FAILED',
      durationMs: Math.max(0, Date.now() - stageMergeStart),
      detailSummary: errMsg.slice(0, 140),
    });
    return {
      outcome: 'FAILED',
      batch,
      error: errMsg,
      ...rebaseRecovery(stageRes),
    };
  }
  finishExecutionSpanSafe(root, stageSpanId, {
    status: 'PASSED',
    durationMs: Math.max(0, Date.now() - stageMergeStart),
    detailSummary: `Staged ${stageRes.mergedCommitSha ?? ''} -> ${stagingSlug}`,
  });
  recordEverStagedSlug(root, batch.batchId, params.item.slug, now());

  const stagedSlugs = [...new Set([...batch.stagedSlugs, params.item.slug])];
  const nextHeadSha = stageRes.mergedCommitSha ?? batch.integrationHeadSha;
  const headAdvanced = Boolean(stageRes.mergedCommitSha && stageRes.mergedCommitSha !== batch.integrationHeadSha);
  batch = saveBatch(root, {
    ...batch,
    status: 'STAGING',
    stagedSlugs,
    integrationHeadSha: nextHeadSha,
    triageAttempts: headAdvanced ? 0 : batch.triageAttempts,
    failureReason: null,
    updatedAt: now(),
  });

  const currentMembers = listBatchMembers(root, batch.batchId);
  const allReady = currentMembers.every(
    (m) => m.id === params.item.id || m.stage === 'STAGED' || m.stage === 'MERGED',
  );
  if (!allReady) {
    const stagedCount = currentMembers.filter(
      (m) => m.id === params.item.id || m.stage === 'STAGED' || m.stage === 'MERGED',
    ).length;
    return {
      outcome: 'STAGED',
      batch,
      stagingSlug,
      stagingBranch,
      stagedCount,
      totalCount: currentMembers.length,
    };
  }

  return runBatchIntegrationAndPromote({
    repoRoot: root,
    batchId: batch.batchId,
    config,
    justStagedSlug: params.item.slug,
    ...(params.env ? { env: params.env } : {}),
    ...(params.verifyFn ? { verifyFn: params.verifyFn } : {}),
    ...(params.reviewFn ? { reviewFn: params.reviewFn } : {}),
  });
}

async function removeWorktreeAndBranchQuiet(
  root: string,
  slug: string,
  warnings: string[],
): Promise<boolean> {
  const safeSlug = assertSafeSlug(slug);
  const branchName = getBranchName(safeSlug);
  const wtPath = getWorktreePath(root, safeSlug);
  let removed = false;
  if (fs.existsSync(wtPath)) {
    try {
      await removeWorktreeSafely(root, wtPath);
      removed = !fs.existsSync(wtPath);
      if (!removed) warnings.push(`Worktree directory still exists (possibly locked): ${wtPath}`);
    } catch (err: unknown) {
      warnings.push(`Failed to remove worktree "${wtPath}": ${errorMessage(err)}`);
    }
  }
  try {
    const exists = Boolean(await runGit(root, ['branch', '--list', branchName]));
    if (exists) await runGit(root, ['branch', '-D', branchName]);
  } catch (err: unknown) {
    warnings.push(`Failed to delete branch "${branchName}": ${errorMessage(err)}`);
  }
  return removed;
}

/**
 * Discards an integration batch (staging worktree/branch + un-staged worker worktrees/branches),
 * leaving the dedicated chat worktree (`chat-<sessionId>`) completely untouched.
 */
export async function discardIntegrationBatch(
  repoRoot: string,
  batchId: string,
  reason?: string,
): Promise<DiscardBatchResult> {
  const root = normalizeWinPath(repoRoot);
  const reasonText = reason?.trim() || 'Integration batch discarded by user.';
  const now = new Date().toISOString();

  const { batch, members } = withStateDb(root, (db) => ({
    batch: db.getIntegrationBatch(batchId),
    members: db.listOrchestratorItems({ includeTerminal: true }).filter((i) => i.integrationBatchId === batchId),
  }));
  if (!batch) {
    throw new Error(`Integration batch not found: "${batchId}".`);
  }

  const warnings: string[] = [];
  const removedWorkerWorktrees: string[] = [];
  let removedStagingWorktree = false;

  await withRepoLock(root, async () => {
    if (batch.stagingSlug) {
      removedStagingWorktree = await removeWorktreeAndBranchQuiet(root, batch.stagingSlug, warnings);
      cleanupStagingSpecFile(root, batch.stagingSlug);
    }
    for (const member of members) {
      if (member.slug === batch.chatWorktreeSlug) continue;
      if (member.stage === 'MERGED') continue;
      const wtPath = getWorktreePath(root, member.slug);
      if (fs.existsSync(wtPath)) {
        const removed = await removeWorktreeAndBranchQuiet(root, member.slug, warnings);
        if (removed) removedWorkerWorktrees.push(member.slug);
      } else {
        try {
          const branchName = getBranchName(member.slug);
          if (await runGit(root, ['branch', '--list', branchName])) {
            await runGit(root, ['branch', '-D', branchName]);
          }
        } catch (err: unknown) {
          warnings.push(`Failed to delete branch for "${member.slug}": ${errorMessage(err)}`);
        }
      }
    }
  });

  const discardedSlugs: string[] = [];
  for (const member of members) {
    if (member.stage === 'MERGED' || member.stage === 'DISCARDED') continue;
    discardedSlugs.push(member.slug);
    try {
      cancelWorkOrder(root, member.slug, reasonText, { now });
    } catch { /* no managed WorkOrder or already terminal */ }
  }

  withStateDb(root, (db) => db.runInTransaction(() => {
    db.upsertIntegrationBatch({
      ...batch,
      status: 'DISCARDED',
      failureReason: reasonText,
      updatedAt: now,
    });
    for (const member of members) {
      if (member.stage === 'MERGED' || member.stage === 'DISCARDED') continue;
      db.upsertOrchestratorItem({
        ...member,
        stage: 'DISCARDED',
        activeSessionId: null,
        blockedReason: reasonText,
        updatedAt: now,
      });
    }
  }));

  return {
    ok: true,
    batchId: batch.batchId,
    removedStagingWorktree,
    removedWorkerWorktrees,
    discardedSlugs,
    ...(warnings.length > 0 ? { cleanupWarning: warnings.join(' ') } : {}),
  };
}

/** Retries promoting a `READY_TO_PROMOTE` batch, or re-runs verify+review+promote for a `FAILED` batch. */
export async function retryPromoteIntegrationBatch(
  repoRoot: string,
  batchId: string,
  opts?: {
    config?: CrucibleConfig;
    env?: NodeJS.ProcessEnv;
    verifyFn?: typeof verifyWorkspace;
    reviewFn?: BatchProductReviewFn;
  },
): Promise<IntegrateChatWorkerResult> {
  const root = normalizeWinPath(repoRoot);
  const batch = withStateDb(root, (db) => db.getIntegrationBatch(batchId));
  if (!batch) {
    return { outcome: 'FAILED', batch: null, error: `Integration batch not found: "${batchId}".`, recoverable: false };
  }
  if (batch.status !== 'READY_TO_PROMOTE' && batch.status !== 'FAILED') {
    return {
      outcome: 'FAILED',
      batch,
      error: `Integration batch "${batchId}" cannot be retried from status "${batch.status}" (expected READY_TO_PROMOTE or FAILED).`,
      recoverable: false,
    };
  }
  if (batch.status === 'READY_TO_PROMOTE' && batch.stagingSlug) {
    return runBatchIntegrationAndPromote({
      repoRoot: root,
      batchId,
      skipVerifyAndReview: true,
      ...(opts?.config ? { config: opts.config } : {}),
      ...(opts?.env ? { env: opts.env } : {}),
      ...(opts?.verifyFn ? { verifyFn: opts.verifyFn } : {}),
      ...(opts?.reviewFn ? { reviewFn: opts.reviewFn } : {}),
    });
  }
  if (batch.status === 'READY_TO_PROMOTE' && !batch.stagingSlug) {
    const members = listBatchMembers(root, batchId);
    const pendingMerge = members.find((m) => m.stage === 'AWAITING_MERGE_APPROVAL' || m.stage === 'MERGE_QUEUED');
    const fallbackSingle = !pendingMerge && batch.stagedSlugs.length === 0 && members.length === 1 ? members[0] : undefined;
    const targetMember = pendingMerge ?? fallbackSingle;
    if (targetMember) {
      return integrateChatWorker({
        repoRoot: root,
        item: targetMember,
        ...(opts?.config ? { config: opts.config } : {}),
        ...(opts?.env ? { env: opts.env } : {}),
        ...(opts?.verifyFn ? { verifyFn: opts.verifyFn } : {}),
        ...(opts?.reviewFn ? { reviewFn: opts.reviewFn } : {}),
      });
    }
    if (batch.stagedSlugs.length > 0) {
      return runDeferredChatIntegrationCheck({
        repoRoot: root,
        batchId,
        ...(opts?.config ? { config: opts.config } : {}),
        ...(opts?.env ? { env: opts.env } : {}),
        ...(opts?.verifyFn ? { verifyFn: opts.verifyFn } : {}),
        ...(opts?.reviewFn ? { reviewFn: opts.reviewFn } : {}),
      });
    }
  }
  if (batch.status === 'FAILED' && !batch.stagingSlug && batch.stagedSlugs.length > 0) {
    return runDeferredChatIntegrationCheck({
      repoRoot: root,
      batchId,
      ...(opts?.config ? { config: opts.config } : {}),
      ...(opts?.env ? { env: opts.env } : {}),
      ...(opts?.verifyFn ? { verifyFn: opts.verifyFn } : {}),
      ...(opts?.reviewFn ? { reviewFn: opts.reviewFn } : {}),
    });
  }
  if (batch.status === 'FAILED' && batch.stagingSlug) {
    return runBatchIntegrationAndPromote({
      repoRoot: root,
      batchId,
      ...(opts?.config ? { config: opts.config } : {}),
      ...(opts?.env ? { env: opts.env } : {}),
      ...(opts?.verifyFn ? { verifyFn: opts.verifyFn } : {}),
      ...(opts?.reviewFn ? { reviewFn: opts.reviewFn } : {}),
    });
  }
  return {
    outcome: 'FAILED',
    batch,
    error: `Integration batch "${batchId}" cannot be retried from status "${batch.status}".`,
    recoverable: false,
  };
}
