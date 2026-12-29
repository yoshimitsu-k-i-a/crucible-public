import { messageScope, retiredOnly, settleRetiredInTx } from './retirement.js';
import { scopeGlobsConflict } from '../../orchestration/queue/orchestrator.js';
import { relayViaPdm, hasPdmReceipt } from './pdm-relay.js';
import { saveProgress } from '../../orchestration/triage/progress.js';
import type { ProgressEvent } from '../../orchestration/triage/drift.js';
import { assertOrchestratorPayloadClean, containsPhysicalPathLeak, sanitizeTextForOrchestrator } from './payload-filter.js';
export { assertOrchestratorPayloadClean, containsPhysicalPathLeak, sanitizeTextForOrchestrator };
import { execFileSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { deriveChatWorktreeSlug } from '../../execution/worktree/chat-worktree-id.js';
import {
  assertSafeSlug,
  DEFAULT_CONFIG,
  getDefaultEvaluators,
  workOrderSpecPath,
  isTier3ProtectedPath,
  loadConfig,
  normalizeWinPath,
  resolveProjectPaths,
  SAFE_SLUG_PATTERN,
} from '../../config.js';
import { ESSENTIAL_DOC_FILE_NAME, loadProjectEssential } from '../../intelligence/context/crucible-guidance.js';
import {
  computeGranularityFeedback,
  type GranularityFeedbackInput,
  type GranularityFeedbackSummary,
  type GranularitySignal,
  type GranularitySignalKind,
} from '../../execution/forge/granularity-feedback.js';
export {
  computeGranularityFeedback,
  type GranularityFeedbackInput,
  type GranularityFeedbackSummary,
  type GranularitySignal,
  type GranularitySignalKind,
};
import {
  mapPhysicalPathsToDomains,
  projectLogicalOntologyForOrchestrator,
  resolvePhysicalScopeForDomains,
  type LogicalOntologyDomainView,
} from '../ontology/ontology-catalog.js';
import { chatTargetFiles, restrictToFiles } from '../scope/explicit-files.js';
import { ownershipPreflight } from '../scope/ownership-preflight.js';
import { hasOrderContent } from './work-order-requirements.js';
import { requiresUnitTestChanges } from '../scope/unit-test-intent.js';
import { countTrackedScopeFiles } from '../scope/scope-inspection.js';
import {
  listSessionAttachmentsForOrchestrator,
  resolveOwnedSessionAttachments,
  type LogicalAttachmentRef,
  type ResolvedWorkOrderAttachment,
} from '../../intelligence/context/session-attachments.js';
import {
  settleStreamingBatchOnMemberRemovedInTx,
  withStateDb,
  type IntegrationBatchRecord,
  type IntegrationBatchStatus,
  type OrchestratorItemRecord,
  type ProductRulingAuthorityTier,
  type ProductRulingRecord,
  type ProtocolMessageRecord,
  type StateDbHandle,
  type WorkOrderRecord,
  type WorkOrderStatus,
} from '../../infrastructure/database/state-db.js';
import { removeTaskStatusMirror, syncTaskStatusMirrorIfPresent, writeFileAtomic, type ActiveTaskStatus } from '../../infrastructure/database/state-snapshot.js';
import type { CrucibleConfig, ProductQualityAlertCategory, ProviderKind, SeverityLevel, TaskComplexity, TrialRecord } from '../../types.js';

export const DEFAULT_MAX_FEEDBACK_ROUNDS = 3;
export const EXCESSIVE_REVIEW_FINDINGS_THRESHOLD = 5;
export const MICRO_WORK_ORDER_MAX_RECOMMENDED_DOMAINS = 1;
export const MICRO_WORK_ORDER_MAX_RECOMMENDED_CRITERIA = 3;

export interface WaivedFindingInput {
  findingId?: string;
  reason: string;
}

export interface SanitizedReviewFindingSummary {
  id: string;
  severity: number;
  category?: string;
  summary: string;
}

export interface OrchestratorAuditBudgetPolicy {
  maxRecommendedDomainsPerWorkOrder: number;
  maxRecommendedCriteriaPerWorkOrder: number;
  maxBundleBytes: number;
  defaultEvaluatorCount: number;
  recommendedComplexity: 'simple';
}

/** Evaluates whether a WorkOrder exceeds recommended micro-scope limits for single-model audit budgets. */
export function evaluateWorkOrderMicroScopeAdvisory(
  wo: Pick<WorkOrderRecord, 'domainIds' | 'acceptanceCriteria' | 'complexity'>,
): string | null {
  const reasons: string[] = [];
  if (wo.domainIds.length > MICRO_WORK_ORDER_MAX_RECOMMENDED_DOMAINS) {
    reasons.push(`${wo.domainIds.length} domains (recommended <= ${MICRO_WORK_ORDER_MAX_RECOMMENDED_DOMAINS})`);
  }
  if (wo.acceptanceCriteria.length > MICRO_WORK_ORDER_MAX_RECOMMENDED_CRITERIA) {
    reasons.push(`${wo.acceptanceCriteria.length} acceptance criteria (recommended <= ${MICRO_WORK_ORDER_MAX_RECOMMENDED_CRITERIA})`);
  }
  if (wo.complexity === 'complex') {
    reasons.push('complexity=complex (recommended simple/standard)');
  }
  if (reasons.length === 0) return null;
  return `Micro-WorkOrder advisory: this WorkOrder has ${reasons.join(', ')}. To stay well below the single-model evaluator input ceiling and avoid non-retryable truncation halts, split future or revised work into smaller vertical slices (1-3 acceptance criteria, simple preferred) with distinct IDs and optional dependsOn ordering. Avoid horizontal splits across tightly coupled modules; keep cohesive changes independently buildable and verifiable in one slice.`;
}

const makeProtoId = (prefix: string): string =>
  `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;

const sha256Hex = (input: string): string =>
  crypto.createHash('sha256').update(input, 'utf8').digest('hex');

const uniqueSorted = (items: readonly string[]): string[] =>
  [...new Set(items.map((s) => s.trim()).filter(Boolean))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

export interface AuthorityTierInput {
  changesProductPurpose?: boolean;
  changesGovernanceOrDomainBoundary?: boolean;
  breakingContractOrGateWaiver?: boolean;
  orchestratorNonConvergence?: boolean;
  escalationTouchesGovernance?: boolean;
}

/** Unified 3-tier autonomy boundary: Tier 2 (O) resolves within delegated intent; Tier 3 (H) requires human approval. */
export function evaluateAuthorityTier(input: AuthorityTierInput): ProductRulingAuthorityTier {
  if (
    input.changesProductPurpose === true ||
    input.changesGovernanceOrDomainBoundary === true ||
    input.breakingContractOrGateWaiver === true ||
    input.orchestratorNonConvergence === true ||
    input.escalationTouchesGovernance === true
  ) {
    return 'tier3_human';
  }
  return 'tier2_orchestrator';
}

export class HumanDecisionRequiredError extends Error {
  readonly code = 'HUMAN_DECISION_REQUIRED' as const;
  readonly reason: string;
  readonly requestId?: string;
  constructor(message: string, reason: string, requestId?: string) {
    super(message);
    this.name = 'HumanDecisionRequiredError';
    this.reason = reason;
    if (requestId) this.requestId = requestId;
  }
}

function assertValidDomainIds(domainIds: readonly string[]): string[] {
  const unique = uniqueSorted(domainIds);
  if (unique.length === 0) throw new Error('WorkOrder requires at least one logical domainId.');
  for (const d of unique) {
    if (!SAFE_SLUG_PATTERN.test(d)) {
      throw new Error(`Invalid logical domainId "${d}": expected lowercase kebab-case identifier without paths or globs.`);
    }
  }
  return unique;
}

function isRelevantBaselineSibling(
  target: Pick<WorkOrderRecord, 'id' | 'publicContracts' | 'dependsOn'>,
  candidate: Pick<WorkOrderRecord, 'id' | 'publicContracts' | 'status'>,
): boolean {
  if (candidate.id === target.id || candidate.status === 'CANCELLED') return false;
  return (
    target.dependsOn.includes(candidate.id) ||
    hasSharedContract(target.publicContracts, candidate.publicContracts)
  );
}

function computeBaselineHashInternal(params: {
  essentialHash: string;
  logicalOntologyHash: string;
  target: Pick<WorkOrderRecord, 'id' | 'revision' | 'title' | 'purpose' | 'acceptanceCriteria' | 'domainIds' | 'publicContracts' | 'dependsOn' | 'nonGoals' | 'fileScopeGrants' | 'inspectionInput'> & { physicalScopeGlobs?: readonly string[]; attachmentIds?: readonly string[] };
  attachmentRefs?: readonly Pick<ResolvedWorkOrderAttachment, 'id' | 'orderIndex' | 'mediaType' | 'sha256'>[];
  siblings: readonly WorkOrderRecord[];
  rulings: readonly ProductRulingRecord[];
}): string {
  const sortedSiblings = [...params.siblings]
    .filter((s) => isRelevantBaselineSibling(params.target, s))
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((s) => ({
      id: s.id,
      revision: s.revision,
      domainIds: [...s.domainIds].sort(),
      publicContracts: [...s.publicContracts].sort(),
      acceptanceCriteria: [...s.acceptanceCriteria],
    }));
  const relevantRulings = [...params.rulings]
    .filter((r) => r.affectedWorkOrders.includes(params.target.id))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    .map((r) => ({
      id: r.id,
      authorityTier: r.authorityTier,
      decisionSummary: r.decisionSummary,
      criteriaUpdates: [...r.criteriaUpdates],
      affectedWorkOrders: [...r.affectedWorkOrders].sort(),
    }));
  return sha256Hex(JSON.stringify({
    essentialHash: params.essentialHash,
    logicalOntologyHash: params.logicalOntologyHash,
    target: {
      id: params.target.id,
      revision: params.target.revision,
      title: params.target.title,
      purpose: params.target.purpose,
      acceptanceCriteria: params.target.acceptanceCriteria,
      domainIds: [...params.target.domainIds].sort(),
      publicContracts: [...params.target.publicContracts].sort(),
      dependsOn: [...params.target.dependsOn].sort(),
      nonGoals: params.target.nonGoals,
      ...(params.target.inspectionInput?.revision === params.target.revision ? { inspectionInput: params.target.inspectionInput } : {}),
      ...(params.target.fileScopeGrants ? { targetFiles: params.target.physicalScopeGlobs } : {}),
      ...(params.attachmentRefs && params.attachmentRefs.length > 0
        ? {
            attachmentRefs: params.attachmentRefs.map((a) => ({
              id: a.id,
              orderIndex: a.orderIndex,
              mediaType: a.mediaType,
              sha256: a.sha256,
            })),
          }
        : {}),
    },
    siblings: sortedSiblings,
    rulings: relevantRulings,
  }));
}

/** Computes a deterministic EvaluationBaseline hash over ESSENTIAL.md, logical ontology, target, siblings, and rulings. */
export function computeEvaluationBaselineHash(params: {
  repoRoot: string;
  target: Pick<WorkOrderRecord, 'id' | 'revision' | 'title' | 'purpose' | 'acceptanceCriteria' | 'domainIds' | 'publicContracts' | 'dependsOn' | 'nonGoals' | 'fileScopeGrants' | 'inspectionInput'> & { physicalScopeGlobs?: readonly string[]; attachmentIds?: readonly string[]; sessionId?: string | null };
  siblings: readonly WorkOrderRecord[];
  rulings: readonly ProductRulingRecord[];
  config?: Pick<CrucibleConfig, 'rules'>;
  db?: StateDbHandle;
}): { baselineHash: string; essentialContent: string; essentialHash: string; logicalOntology: { domains: LogicalOntologyDomainView[]; logicalHash: string }; resolvedAttachments: ResolvedWorkOrderAttachment[] } {
  const essential = loadProjectEssential(params.repoRoot);
  const logicalOntology = projectLogicalOntologyForOrchestrator({
    repoRoot: params.repoRoot,
    ...(params.config?.rules ? { config: params.config.rules } : {}),
  });
  const targetAttachmentIds = params.target.attachmentIds ?? [];
  const resolvedAttachments = targetAttachmentIds.length > 0 && params.target.sessionId
    ? resolveOwnedSessionAttachments(params.repoRoot, {
        sessionId: params.target.sessionId,
        attachmentIds: targetAttachmentIds,
        ...(params.db ? { db: params.db } : {}),
      })
    : [];
  const baselineHash = computeBaselineHashInternal({
    essentialHash: essential.contentHash,
    logicalOntologyHash: logicalOntology.logicalHash,
    target: params.target,
    ...(resolvedAttachments.length > 0 ? { attachmentRefs: resolvedAttachments } : {}),
    siblings: params.siblings,
    rulings: params.rulings,
  });
  return {
    baselineHash,
    essentialContent: essential.content,
    essentialHash: essential.contentHash,
    logicalOntology,
    resolvedAttachments,
  };
}

/** Materializes a WorkOrder into ignored runtime storage atomically so forge/spec-write-guard consume M-derived physical scope. */
export function materializeWorkOrderSpec(
  repoRoot: string,
  workOrder: WorkOrderRecord,
  rulings: readonly ProductRulingRecord[],
  _config?: Pick<CrucibleConfig, 'paths'>,
): string {
  const root = normalizeWinPath(repoRoot);
  const specRel = workOrderSpecPath(root, workOrder.id);
  const specAbs = path.join(root, ...specRel.split('/'));

  writeFileAtomic(specAbs, renderWorkOrderSpec(workOrder, rulings));
  return specRel;
}

export function renderWorkOrderSpec(workOrder: WorkOrderRecord, rulings: readonly ProductRulingRecord[]): string {
  const matchingRulings = rulings.filter((r) => r.affectedWorkOrders.includes(workOrder.id) || r.id === workOrder.rulingRef);
  const lines: string[] = [
    `# ${workOrder.title} (\`${workOrder.id}\`)`,
    '',
    `- **Complexity:** \`${workOrder.complexity}\``,
    ...(workOrder.workerProfile ? [`- **Worker Profile:** \`${workOrder.workerProfile}\``] : []),
    `- **WorkOrder Revision:** \`v${workOrder.revision}\``,
    ...(workOrder.inspectionInput?.revision === workOrder.revision
      ? ['- **Approved input inspection:** ' + workOrder.inspectionInput.inspectionId,
        '- **Human instruction:** ' + JSON.stringify(workOrder.inspectionInput.instruction)] : []),
    ...(workOrder.fileScopeGrants ? ['- **Explicit files only:** ' + JSON.stringify(workOrder.physicalScopeGlobs)] : []),
    `- **Baseline Hash:** \`${workOrder.baselineHash.slice(0, 16)}\``,
    `- **Domains:** ${workOrder.domainIds.map((d) => `\`${d}\``).join(', ')}`,
    ...(workOrder.publicContracts.length > 0 ? [`- **Public Contracts:** ${workOrder.publicContracts.map((c) => `\`${c}\``).join(', ')}`] : []),
    ...(workOrder.dependsOn.length > 0 ? [`- **Depends On:** ${workOrder.dependsOn.map((d) => `\`${d}\``).join(', ')}`] : []),
    ...(workOrder.attachmentIds.length > 0 ? [`- **Visual Attachments:** ${workOrder.attachmentIds.map((a) => `\`${a}\``).join(', ')}`] : []),
    ...(workOrder.rulingRef ? [`- **Ruling Ref:** \`${workOrder.rulingRef}\``] : []),
    '',
    '## Purpose',
    '',
    workOrder.purpose,
    '',
    '## Target Scope',
    '',
    ...workOrder.physicalScopeGlobs.map((g) => `- \`${g}\``),
    '',
    '## Acceptance Criteria',
    '',
    ...workOrder.acceptanceCriteria.map((ac) => `- ${ac}`),
  ];
  if (workOrder.nonGoals.length > 0) {
    lines.push('', '## Non-Goals', '', ...workOrder.nonGoals.map((ng) => `- ${ng}`));
  }
  if (matchingRulings.length > 0) {
    lines.push('', '## Active Rulings', '');
    for (const r of matchingRulings) {
      lines.push(`- \`${r.id}\` (${r.authorityTier}): ${r.decisionSummary}`);
      for (const cu of r.criteriaUpdates) {
        lines.push(`  - Criteria Update: ${cu}`);
      }
    }
  }
  lines.push('');
  return lines.join('\n');
}

function parseJsonPayload<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function hasSharedContract(a: readonly string[], b: readonly string[]): boolean {
  const setA = new Set(a);
  return b.some((c) => setA.has(c));
}

function deriveChatWorktreeSlugLocal(sessionId: string): string | null {
  try { return deriveChatWorktreeSlug(sessionId); } catch { return null; }
}

function resolveOrCreateActiveBatchInTx(
  db: StateDbHandle,
  chatSessionId: string,
  now: string,
): IntegrationBatchRecord | null {
  const trimmed = chatSessionId.trim();
  if (!trimmed || trimmed === 'orchestrator-main') return null;
  const chatWorktreeSlug = deriveChatWorktreeSlugLocal(trimmed);
  if (!chatWorktreeSlug) return null;
  const existing = db.getActiveIntegrationBatchForChat(trimmed);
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
    batchId: `b-${crypto.randomBytes(4).toString('hex')}`,
    chatSessionId: trimmed,
    chatWorktreeSlug,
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

function readEverStagedSlugsInTx(db: StateDbHandle, batchId: string): string[] {
  try {
    const parsed = JSON.parse(db.getCache(`batch_ever_staged:${batchId}`) ?? '[]') as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
  } catch {
    return [];
  }
}

function evictStagedSlugFromBatchInTx(db: StateDbHandle, item: OrchestratorItemRecord, now: string): void {
  if (!item.integrationBatchId) return;
  const b = db.getIntegrationBatch(item.integrationBatchId);
  if (!b || b.status === 'PROMOTED' || b.status === 'DISCARDED') return;
  if (!b.stagedSlugs.includes(item.slug)) return;
  db.upsertIntegrationBatch({
    ...b,
    stagedSlugs: b.stagedSlugs.filter((s) => s !== item.slug),
    updatedAt: now,
  });
  const cacheKey = `batch_ever_staged:${b.batchId}`;
  const prevEver = readEverStagedSlugsInTx(db, b.batchId);
  if (!prevEver.includes(item.slug)) {
    db.setCache(cacheKey, JSON.stringify([...prevEver, item.slug]), now);
  }
}

function syncOrchestratorItemForWorkOrderInTx(
  db: StateDbHandle,
  wo: WorkOrderRecord,
  specRel: string,
  now: string,
  opts?: {
    repoRoot?: string;
    pendingMirrors?: ActiveTaskStatus[];
    forceStage?: OrchestratorItemRecord['stage'];
    explicitIssue?: boolean;
    blockedReason?: string | null;
    sourceChatId?: string;
    mergeApproval?: 'auto' | 'manual';
  },
): void {
  const existing = db.getOrchestratorItemBySlug(wo.id);
  // Only a fresh issue request may reactivate a cancelled queue entry.
  const reissue = opts?.explicitIssue && existing?.stage === 'DISCARDED';
  const existingChatId = existing?.sourceChatId?.trim() || null;
  const resolvedSourceChatId = opts?.sourceChatId?.trim() || wo.sessionId?.trim() || existingChatId || 'orchestrator-main';
  if (existingChatId && existingChatId !== 'orchestrator-main' && deriveChatWorktreeSlugLocal(existingChatId) !== null && resolvedSourceChatId !== existingChatId) {
    throw new Error(`WorkOrder "${wo.id}" belongs to chat session "${existingChatId}" and cannot be reassigned to "${resolvedSourceChatId}".`);
  }
  const isChatScoped = resolvedSourceChatId !== 'orchestrator-main' && deriveChatWorktreeSlugLocal(resolvedSourceChatId) !== null;
  // Legacy `chat-*` self-worktree orders stay manual; distinct chat-scoped micro-tasks auto-integrate into the dedicated chat Worktree (never main).
  const resolvedMergeApproval: 'auto' | 'manual' =
    opts?.mergeApproval ?? (reissue ? existing?.gatePolicy.mergeApproval : undefined) ?? (wo.id.startsWith('chat-') ? 'manual' : (isChatScoped ? 'auto' : (existing?.gatePolicy.mergeApproval ?? 'auto')));
  const batch = isChatScoped
    ? (!reissue && existing?.integrationBatchId ? db.getIntegrationBatch(existing.integrationBatchId) : null)
      ?? resolveOrCreateActiveBatchInTx(db, resolvedSourceChatId, now)
    : null;
  const resolvedBatchId = batch?.batchId ?? existing?.integrationBatchId ?? null;
  const resolvedTargetBranch = batch ? `crucible/${batch.chatWorktreeSlug}` : (existing?.targetBranch ?? null);
  const desiredStage: OrchestratorItemRecord['stage'] = opts?.forceStage ?? (
    wo.status === 'CANCELLED' ? 'DISCARDED'
      : wo.status === 'MERGED' ? 'MERGED'
        : wo.status === 'PAUSED' || wo.status === 'BLOCKED_ON_RULING' ? 'BLOCKED'
          : wo.status === 'AWAITING_HUMAN_APPROVAL' ? 'AWAITING_MERGE_APPROVAL'
            : wo.status === 'APPROVED' ? 'MERGE_QUEUED'
              : 'IMPL_QUEUED'
  );
  if (existing && existing.stage !== 'MERGED' && (existing.stage !== 'DISCARDED' || reissue)) {
    const isRunning = hasRunningOrchestratorSessionInTx(db, existing);
    const nextStage: OrchestratorItemRecord['stage'] = (
      isRunning && desiredStage !== 'DISCARDED' && desiredStage !== 'MERGED'
        ? existing.stage
        : desiredStage
    );
    db.upsertOrchestratorItem({
      ...existing,
      title: wo.title,
      requestText: wo.purpose,
      sourceChatId: resolvedSourceChatId,
      complexity: wo.complexity,
      stage: nextStage,
      ...(reissue ? { activeSessionId: null, workerProfile: wo.workerProfile ?? null } : {}),
      scopeGlobs: wo.physicalScopeGlobs,
      dependsOn: wo.dependsOn,
      gatePolicy: { designApproval: 'auto', mergeApproval: resolvedMergeApproval },
      specPath: specRel,
      blockedReason: opts?.blockedReason !== undefined ? opts.blockedReason : existing.blockedReason,
      ...(resolvedBatchId ? { integrationBatchId: resolvedBatchId } : {}),
      ...(resolvedTargetBranch ? { targetBranch: resolvedTargetBranch } : {}),
      ...(wo.workerProfile ? { workerProfile: wo.workerProfile } : {}),
      updatedAt: now,
    });
    if (nextStage !== 'STAGED' && nextStage !== 'MERGED') {
      evictStagedSlugFromBatchInTx(db, existing, now);
    }
    const shouldResetRetry = !isRunning && desiredStage === 'IMPL_QUEUED' && (
      opts?.forceStage === 'IMPL_QUEUED' || existing.stage === 'VERIFY_FAILED' || existing.stage === 'BLOCKED'
    );
    if (shouldResetRetry) {
      const clearedFailedSessionIds = db.listOrchestratorSessions({ itemId: existing.id, status: 'FAILED' }).map((s) => s.id);
      db.claimLifecycleAction({
        actionKey: `orch-ruling-reset:${existing.id}:${makeProtoId('rst')}`,
        actionKind: 'orchestrator-retry-reset',
        targetRef: existing.id,
        triggerSource: 'orchestrate',
        initialStatus: 'COMPLETED',
        evidenceJson: JSON.stringify({ fromStage: existing.stage, nextStage: desiredStage, rulingRef: wo.rulingRef, clearedFailedSessionIds }),
        detail: `${existing.id} ${existing.stage} -> ${desiredStage} (ruling ${wo.rulingRef ?? 'none'})`,
        now,
      });
      const existingStatus = db.getTaskStatus(wo.id);
      if (existingStatus && ((existingStatus.resumeCount ?? 0) > 0 || existingStatus.lastExitReason === 'breaker')) {
        const { resumeCount: _omittedResumeCount, lastExitReason, ...rest } = existingStatus;
        const nextStatus: ActiveTaskStatus = {
          ...rest,
          ...(lastExitReason && lastExitReason !== 'breaker' ? { lastExitReason } : {}),
          updatedAt: now,
        };
        db.upsertTaskStatus(nextStatus, false);
        if (opts?.pendingMirrors) opts.pendingMirrors.push(nextStatus);
        else if (opts?.repoRoot) {
          try { syncTaskStatusMirrorIfPresent(opts.repoRoot, nextStatus); } catch { /* best-effort mirror sync */ }
        }
      }
    }
    return;
  }
  if (!existing && wo.status === 'ACTIVE') {
    db.upsertOrchestratorItem({
      id: `orch_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`,
      slug: wo.id,
      title: wo.title,
      requestText: wo.purpose,
      sourceChatId: resolvedSourceChatId,
      complexity: wo.complexity,
      stage: 'IMPL_QUEUED',
      scopeGlobs: wo.physicalScopeGlobs,
      dependsOn: wo.dependsOn,
      gatePolicy: { designApproval: 'auto', mergeApproval: resolvedMergeApproval },
      priority: 0,
      activeSessionId: null,
      specPath: specRel,
      blockedReason: null,
      ...(resolvedBatchId ? { integrationBatchId: resolvedBatchId } : {}),
      ...(resolvedTargetBranch ? { targetBranch: resolvedTargetBranch } : {}),
      ...(wo.workerProfile ? { workerProfile: wo.workerProfile } : {}),
      createdAt: now,
      updatedAt: now,
    });
  }
}

/** Only prompts issued for an obsolete reviewed candidate can be closed automatically. */
export function settleObsoleteGovernanceRequestsInTx(db: StateDbHandle, id: string, now: string): void {
  const reviews = db.listProtocolMessages({ kind: 'review_result', workOrderId: id });
  // OPEN queries hide earlier revisions. Inspect the full history to settle them.
  for (const request of db.listProtocolMessages({ kind: 'human_decision_request', workOrderId: id })) {
    if (request.status !== 'OPEN') continue;
    const scope = messageScope(request);
    if (!request.headSha || !scope || scope.batch || scope.domains.length || scope.ids.length !== 1 ||
        JSON.parse(request.payloadJson).reason !== 'governance_path_change') continue;
    const matching = reviews.filter(m => m.revision === request.revision && m.baselineHash === request.baselineHash &&
      m.headSha === request.headSha);
    if (!matching.length || matching.some(m => m.status !== 'SUPERSEDED') ||
        !matching.some(m => parseJsonPayload<{touchesGovernance?: boolean}>(m.payloadJson, {}).touchesGovernance === true)) continue;
    db.upsertProtocolMessage({ ...request, status: 'SUPERSEDED', updatedAt: now });
    db.appendTaskEvent({ slug: id, eventType: 'obsolete_governance_request', detail: request.id, timestamp: now });
  }
}

function supersedeMessagesInTx(
  db: StateDbHandle,
  workOrderId: string,
  kinds: readonly ProtocolMessageRecord['kind'][],
  keepRevision: number,
  keepBaselineHash: string | null,
  now: string,
): number {
  let count = 0;
  for (const kind of kinds) {
    const msgs = db.listProtocolMessages({ kind, workOrderId });
    for (const m of msgs) {
      if (m.status === 'SUPERSEDED' || m.status === 'RESOLVED') continue;
      if (m.revision === keepRevision && (keepBaselineHash === null || m.baselineHash === keepBaselineHash)) continue;
      db.upsertProtocolMessage({ ...m, status: 'SUPERSEDED', updatedAt: now });
      count += 1;
    }
  }
  if (count && kinds.includes('review_result')) settleObsoleteGovernanceRequestsInTx(db, workOrderId, now);
  return count;
}

function emitEvaluationBaselineInTx(
  db: StateDbHandle,
  repoRoot: string,
  wo: WorkOrderRecord,
  allWorkOrders: readonly WorkOrderRecord[],
  rulings: readonly ProductRulingRecord[],
  now: string,
  config?: Pick<CrucibleConfig, 'rules'>,
): ProtocolMessageRecord {
  const computed = computeEvaluationBaselineHash({
    repoRoot,
    target: wo,
    siblings: allWorkOrders,
    rulings,
    ...(config ? { config } : {}),
    db,
  });
  const payload = {
    workOrderId: wo.id,
    revision: wo.revision,
    baselineHash: computed.baselineHash,
    essentialHash: computed.essentialHash,
    logicalOntologyHash: computed.logicalOntology.logicalHash,
    targetWorkOrder: {
      id: wo.id,
      revision: wo.revision,
      title: wo.title,
      purpose: wo.purpose,
      acceptanceCriteria: wo.acceptanceCriteria,
      domainIds: wo.domainIds,
      publicContracts: wo.publicContracts,
      dependsOn: wo.dependsOn,
      nonGoals: wo.nonGoals,
      ...(wo.attachmentIds.length > 0 ? { attachmentIds: wo.attachmentIds } : {}),
      rulingRef: wo.rulingRef,
    },
    relatedWorkOrders: allWorkOrders
      .filter((s) => s.id !== wo.id && s.status !== 'CANCELLED')
      .map((s) => ({
        id: s.id,
        revision: s.revision,
        status: s.status,
        title: s.title,
        domainIds: s.domainIds,
        publicContracts: s.publicContracts,
        acceptanceCriteria: s.acceptanceCriteria,
      })),
    activeRulings: rulings.map((r) => ({
      id: r.id,
      authorityTier: r.authorityTier,
      triggerKind: r.triggerKind,
      affectedWorkOrders: r.affectedWorkOrders,
      decisionSummary: r.decisionSummary,
      criteriaUpdates: r.criteriaUpdates,
    })),
    domains: computed.logicalOntology.domains,
  };
  const msg: ProtocolMessageRecord = {
    id: makeProtoId('base'),
    kind: 'evaluation_baseline',
    workOrderId: wo.id,
    revision: wo.revision,
    baselineHash: computed.baselineHash,
    headSha: null,
    status: 'ACTIVE',
    payloadJson: JSON.stringify(payload),
    createdAt: now,
    updatedAt: now,
  };
  supersedeMessagesInTx(db, wo.id, ['evaluation_baseline'], wo.revision, computed.baselineHash, now);
  db.upsertProtocolMessage(msg);
  return msg;
}

function invalidateAffectedSiblingsInTx(
  db: StateDbHandle,
  repoRoot: string,
  changedWorkOrder: WorkOrderRecord,
  explicitAffectedIds: readonly string[],
  now: string,
  project: typeof materializeWorkOrderSpec,
  pendingMirrors?: ActiveTaskStatus[],
  config?: Pick<CrucibleConfig, 'rules' | 'paths'>,
): string[] {
  const allWorkOrders = db.listWorkOrders({ includeTerminal: true });
  const rulings = db.listProductRulings();
  const invalidated: string[] = [];

  for (const sib of allWorkOrders) {
    if (sib.id === changedWorkOrder.id) continue;
    if (sib.status === 'CANCELLED' || sib.status === 'MERGED') continue;
    const isAffected =
      explicitAffectedIds.includes(sib.id) ||
      hasSharedContract(sib.publicContracts, changedWorkOrder.publicContracts) ||
      sib.dependsOn.includes(changedWorkOrder.id);
    if (!isAffected) continue;

    const recomputed = computeEvaluationBaselineHash({
      repoRoot,
      target: sib,
      siblings: allWorkOrders,
      rulings,
      ...(config ? { config } : {}),
      db,
    });
    if (recomputed.baselineHash !== sib.baselineHash) {
      const nextStatus: WorkOrderStatus =
        sib.status === 'APPROVED' || sib.status === 'AWAITING_HUMAN_APPROVAL'
          ? 'ACTIVE'
          : sib.status;
      const updatedSib: WorkOrderRecord = {
        ...sib,
        baselineHash: recomputed.baselineHash,
        status: nextStatus,
        updatedAt: now,
      };
      db.upsertWorkOrder(updatedSib);
      supersedeMessagesInTx(db, sib.id, ['review_submission', 'review_result'], sib.revision, recomputed.baselineHash, now);
      emitEvaluationBaselineInTx(db, repoRoot, updatedSib, db.listWorkOrders({ includeTerminal: true }), rulings, now, config);
      if (sib.status !== nextStatus) {
        const specRel = project(repoRoot, updatedSib, rulings, config);
        syncOrchestratorItemForWorkOrderInTx(db, updatedSib, specRel, now, {
          repoRoot,
          ...(pendingMirrors ? { pendingMirrors } : {}),
          forceStage: 'IMPL_QUEUED',
          blockedReason: null,
        });
      }
      invalidated.push(sib.id);
    }
  }
  return invalidated;
}

export interface IssueOrReviseWorkOrderInput {
  id: string;
  title: string;
  purpose: string;
  acceptanceCriteria: readonly string[];
  domainIds: readonly string[];
  subscopeIds?: readonly string[];
  targetFiles?: readonly string[];
  coordinatorScope?: { fullDomainReason: string };
  publicContracts?: readonly string[];
  dependsOn?: readonly string[];
  nonGoals?: readonly string[];
  complexity?: TaskComplexity;
  workerProfile?: string | null;
  rulingRef?: string | null;
  affectedWorkOrders?: readonly string[];
  attachmentIds?: readonly string[];
  sessionId?: string;
  sourceChatId?: string;
  mergeApproval?: 'auto' | 'manual';
  now?: string;
  config?: Pick<CrucibleConfig, 'rules' | 'paths'> & Partial<Pick<CrucibleConfig, 'models' | 'subsystems' | 'verifyCommands'>>;
}

const WORKER_PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const TIER_PROFILE_KEYS = new Set(['simple', 'standard', 'complex']);

function resolveConfiguredWorkerProfiles(
  repoRoot: string,
  config?: Partial<Pick<CrucibleConfig, 'models'>>,
): Record<string, { provider: ProviderKind; model: string; effort: string }> {
  if (config?.models?.workerProfiles) return config.models.workerProfiles;
  try {
    return loadConfig(repoRoot).models?.workerProfiles ?? {};
  } catch {
    return {};
  }
}

function validateRequestedWorkerProfile(
  repoRoot: string,
  rawProfile: string | null | undefined,
  existingProfile: string | null | undefined,
  config?: Partial<Pick<CrucibleConfig, 'models'>>,
): string | null {
  if (rawProfile === undefined) return existingProfile ?? null;
  if (rawProfile === null) return null;
  const trimmed = rawProfile.trim();
  if (!trimmed || trimmed.toLowerCase() === 'default') return null;
  if (!WORKER_PROFILE_NAME_RE.test(trimmed)) {
    throw new Error(`Invalid workerProfile "${trimmed}": expected alphanumeric identifier (e.g. "astra", "opus").`);
  }
  const profiles = resolveConfiguredWorkerProfiles(repoRoot, config);
  if (!Object.prototype.hasOwnProperty.call(profiles, trimmed)) {
    const available = Object.keys(profiles).sort().join(', ') || 'none';
    throw new Error(`Unknown workerProfile "${trimmed}". Configured workerProfiles: ${available}.`);
  }
  return trimmed;
}

export interface IssueOrReviseWorkOrderResult {
  workOrder: WorkOrderRecord;
  baselineMessage: ProtocolMessageRecord;
  specPath: string;
  invalidatedSiblings: string[];
}

function resolveValidatedWorkOrderAttachments(
  repoRoot: string,
  params: {
    existing: WorkOrderRecord | null;
    requestedAttachmentIds?: readonly string[];
    callerSessionId?: string;
    db?: StateDbHandle;
  },
): { attachmentIds: string[]; sessionId: string | null } {
  const callerSessionId = params.callerSessionId?.trim() || undefined;
  const existing = params.existing;

  if (existing && existing.attachmentIds.length > 0 && existing.sessionId) {
    if (!callerSessionId || callerSessionId !== existing.sessionId) {
      throw new Error(`WorkOrder "${existing.id}" belongs to a different session and cannot be modified without the owning sessionId.`);
    }
  }

  if (params.requestedAttachmentIds === undefined) {
    if (existing && existing.attachmentIds.length > 0 && existing.sessionId) {
      resolveOwnedSessionAttachments(repoRoot, {
        sessionId: existing.sessionId,
        attachmentIds: existing.attachmentIds,
        ...(params.db ? { db: params.db } : {}),
      });
    }
    return {
      attachmentIds: existing ? [...existing.attachmentIds] : [],
      sessionId: existing?.sessionId ?? callerSessionId ?? null,
    };
  }

  if (params.requestedAttachmentIds.length === 0) {
    return {
      attachmentIds: [],
      sessionId: existing?.sessionId ?? callerSessionId ?? null,
    };
  }

  if (!callerSessionId) {
    throw new Error('Binding visual attachmentIds to a WorkOrder requires a trusted sessionId.');
  }
  if (existing?.sessionId && existing.sessionId !== callerSessionId) {
    throw new Error(`WorkOrder "${existing.id}" belongs to a different session and cannot bind attachments from this session.`);
  }
  const owned = resolveOwnedSessionAttachments(repoRoot, {
    sessionId: callerSessionId,
    attachmentIds: params.requestedAttachmentIds,
    ...(params.db ? { db: params.db } : {}),
  });
  return {
    attachmentIds: owned.map((a) => a.id),
    sessionId: callerSessionId,
  };
}

// Revisions after review often specify only the new acceptance criteria. Preserve
// the existing write grants and predecessors when the logical domains are unchanged.
function resolveWorkOrderScope(
  root: string,
  input: Pick<IssueOrReviseWorkOrderInput, 'domainIds' | 'subscopeIds' | 'targetFiles' | 'sessionId' | 'id' | 'dependsOn' | 'coordinatorScope' | 'acceptanceCriteria'>,
  existing: WorkOrderRecord | null,
  config: IssueOrReviseWorkOrderInput['config'],
  issued?: (id: string) => boolean,
) {
  const domainIds = assertValidDomainIds(input.domainIds);
  const prior = existing && existing.status !== 'CANCELLED' && domainIds.length === existing.domainIds.length &&
    domainIds.every(d => existing.domainIds.includes(d)) ? existing : null;
  const dependsOn = uniqueSorted((input.dependsOn ?? prior?.dependsOn ?? []).map(d => assertSafeSlug(d, 'dependsOn')));
  const subscopeIds = uniqueSorted(input.subscopeIds ?? []);
  const needsTests = !!input.coordinatorScope && requiresUnitTestChanges(input.acceptanceCriteria);
  const resolvedScope = resolvePhysicalScopeForDomains({
    repoRoot: root,
    domainIds,
    ...(subscopeIds.length ? { subscopeIds } : prior ? { preserveGlobs: prior.fileScopeGrants ?? prior.physicalScopeGlobs } : {}),
    needsUnitTestChanges: needsTests,
    ...(input.coordinatorScope ? { fullDomainReason: input.coordinatorScope.fullDomainReason } : {}),
    ...(config?.rules ? { config: config.rules } : {}),
    ...(config?.subsystems ? { subsystems: config.subsystems } : {}),
    ...(config?.paths?.tests ? { testsDir: config.paths.tests } : {}),
  });
  if (resolvedScope.unknownDomains.length > 0) {
    throw new Error(`Unknown or inactive ontology domain(s): ${resolvedScope.unknownDomains.join(', ')}.`);
  }
  if (resolvedScope.unknownSubscopes && resolvedScope.unknownSubscopes.length > 0) {
    throw new Error(`Unknown or out-of-domain logical subscope(s): ${resolvedScope.unknownSubscopes.join(', ')}. Check each target with coord_get_state({section:"domains",domainId:"<id>"}).`);
  }
  if (resolvedScope.emptyScopeDomains.length > 0 || resolvedScope.allowedGlobs.length === 0) {
    throw new Error(`Ontology domain(s) have no physical AppliesTo scope: ${resolvedScope.emptyScopeDomains.join(', ') || domainIds.join(', ')}.`);
  }
  const previous = existing?.fileScopeGrants && existing.status !== 'CANCELLED' ? existing.physicalScopeGlobs : undefined;
  const requested = input.sessionId ? chatTargetFiles(root, input.sessionId.trim(), input.id.trim(), issued) : undefined;
  const grants = resolvedScope.allowedGlobs;
  const files = input.targetFiles ?? requested ?? previous;
  const physicalScopeGlobs = files === undefined ? grants : restrictToFiles(root, files, grants);
  // A test grant alone cannot make an omitted explicit test path writable.
  const tests = config?.paths?.tests?.replaceAll('\\', '/').replace(/\/+$/, '');
  if (needsTests && files && tests && grants.includes(tests + '/**') &&
      !physicalScopeGlobs.some(file => file.startsWith(tests + '/'))) {
    throw new Error('Unit test changes require a test file in the explicit target list. Request a corrected list including a test file. Do not widen the existing grant.');
  }
  for (const limit of [previous, requested]) {
    if (!limit || limit === files) continue;
    const allowed = new Set(limit === previous ? previous : restrictToFiles(root, limit, grants));
    if (physicalScopeGlobs.some(file => !allowed.has(file))) throw new Error('Cannot widen explicit target files.');
  }
  if (files) {
    const issues = ownershipPreflight(root, physicalScopeGlobs, config ?? loadConfig(root));
    if (issues.length) throw new Error(issues.map(issue => issue.message).join('\n'));
  }
  return {
    domainIds, dependsOn, physicalScopeGlobs, fileScopeGrants: files ? grants : undefined, subscopeIds,
    preserved: !!prior && !subscopeIds.length && !requested && !input.targetFiles,
  };
}

/** C2 + C3 (atomic): Issues a new v1 WorkOrder or revises vN -> vN+1 with M-derived physical scope and baseline pinning. */
export function issueOrReviseWorkOrder(
  repoRoot: string,
  input: IssueOrReviseWorkOrderInput,
): IssueOrReviseWorkOrderResult {
  const root = normalizeWinPath(repoRoot);
  return withStateDb(root, db => db.runInTransaction(() => issueInTx(db, root, input, materializeWorkOrderSpec)));
}

// Match the explicit scope of an implementation hold. Domain overlap alone
// does not by itself make a sibling part of a hold.
function directProductHoldInTx(db: StateDbHandle, id: string): string | null {
  const hold = db.listProtocolMessages({ kind: 'product_quality_alert', status: 'OPEN' }).find((a) => {
    if (a.workOrderId === id) return true;
    const p = parseJsonPayload<{ affectedWorkOrders?: string[] }>(a.payloadJson, {});
    return Array.isArray(p.affectedWorkOrders) && p.affectedWorkOrders.includes(id);
  });
  return hold ? `HOLD (${hold.id}): open product quality alert pending ruling.` : null;
}

function issueInTx(
  db: StateDbHandle, root: string, input: IssueOrReviseWorkOrderInput, project: typeof materializeWorkOrderSpec,
  pendingMirrors?: ActiveTaskStatus[],
): IssueOrReviseWorkOrderResult {
  const id = assertSafeSlug(input.id, 'workOrderId');
  const title = input.title.trim();
  const purpose = input.purpose.trim();
  if (!title) throw new Error('WorkOrder title is required.');
  if (!hasOrderContent(purpose)) throw new Error('WorkOrder purpose is required. Describe the goal before issuing it.');
  assertOrchestratorPayloadClean(title, 'title');
  assertOrchestratorPayloadClean(purpose, 'purpose');
  const acceptanceCriteria = input.acceptanceCriteria.map((s) => s.trim()).filter(Boolean);
  if (acceptanceCriteria.length === 0 || acceptanceCriteria.some(ac => !hasOrderContent(ac))) {
    throw new Error('WorkOrder requires at least one acceptance criterion. Replace placeholder criteria with observable outcomes.');
  }
  for (const ac of acceptanceCriteria) assertOrchestratorPayloadClean(ac, 'acceptanceCriteria');
  const nonGoals = (input.nonGoals ?? []).map((s) => s.trim()).filter(Boolean);
  for (const ng of nonGoals) assertOrchestratorPayloadClean(ng, 'nonGoals');
  const publicContracts = uniqueSorted(input.publicContracts ?? []);
  const complexity: TaskComplexity = input.complexity ?? 'standard';
  const now = input.now ?? new Date().toISOString();

  const inputSessionId = input.sessionId?.trim() || '';
  const inputSourceChatId = input.sourceChatId?.trim() || '';
  if (inputSessionId && inputSourceChatId && inputSessionId !== inputSourceChatId) {
    throw new Error(`WorkOrder "${id}" sourceChatId "${inputSourceChatId}" does not match owning sessionId "${inputSessionId}".`);
  }

  const existing = db.getWorkOrder(id);
  const queued = db.getOrchestratorItemBySlug(id);
  if (existing?.status === 'CANCELLED') settleRetiredInTx(db, id, now);
  if (queued?.stage === 'MERGED' || existing?.status === 'MERGED') {
    throw new Error('Already merged. Issue a new WorkOrder ID for follow-up work: ' + id);
  }
  if (queued?.stage === 'DISCARDED' && hasRunningOrchestratorSessionInTx(db, queued)) {
    throw new Error('Cancelled task still has a running session: ' + id);
  }
  if (existing?.sessionId && inputSourceChatId && inputSourceChatId !== existing.sessionId) {
    throw new Error(`WorkOrder "${id}" sourceChatId "${inputSourceChatId}" does not match existing owning sessionId "${existing.sessionId}".`);
  }
  const { domainIds, dependsOn, physicalScopeGlobs, fileScopeGrants, subscopeIds, preserved } = resolveWorkOrderScope(
    root, input, existing, input.config,
    !existing && input.coordinatorScope && inputSessionId
      ? predecessor => db.getWorkOrder(predecessor)?.sessionId === inputSessionId
      : undefined,
  );
  const boundAttachments = resolveValidatedWorkOrderAttachments(root, {
    existing,
    ...(input.attachmentIds !== undefined ? { requestedAttachmentIds: input.attachmentIds } : {}),
    ...(input.sessionId !== undefined ? { callerSessionId: input.sessionId } : {}),
    db,
  });
  const effectiveSourceChatId = inputSourceChatId || boundAttachments.sessionId || existing?.sessionId || undefined;
  const resolvedWorkerProfile = validateRequestedWorkerProfile(
    root,
    input.workerProfile,
    existing?.workerProfile ?? null,
    input.config,
  );
  const revision = existing ? existing.revision + 1 : 1;
  const hold = directProductHoldInTx(db, id);
  const draftWo: WorkOrderRecord = {
    id,
    revision,
    title,
    purpose,
    acceptanceCriteria,
    domainIds,
    publicContracts,
    dependsOn,
    nonGoals,
    status: hold ? 'PAUSED' : 'ACTIVE',
    rulingRef: input.rulingRef ?? existing?.rulingRef ?? null,
    baselineHash: '',
    physicalScopeGlobs,
    ...(fileScopeGrants ? { fileScopeGrants } : {}),
    complexity,
    attachmentIds: boundAttachments.attachmentIds,
    sessionId: boundAttachments.sessionId,
    ...(resolvedWorkerProfile ? { workerProfile: resolvedWorkerProfile } : {}),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  const allWorkOrders = [...db.listWorkOrders({ includeTerminal: true }).filter((w) => w.id !== id), draftWo];
  const rulings = db.listProductRulings();
  const computed = computeEvaluationBaselineHash({
    repoRoot: root,
    target: draftWo,
    siblings: allWorkOrders,
    rulings,
    ...(input.config ? { config: input.config } : {}),
    db,
  });
  const workOrder: WorkOrderRecord = { ...draftWo, baselineHash: computed.baselineHash };
  db.upsertWorkOrder(workOrder);
  supersedeMessagesInTx(db, id, ['review_submission', 'review_result'], revision, workOrder.baselineHash, now);
  const baselineMessage = emitEvaluationBaselineInTx(db, root, workOrder, allWorkOrders, rulings, now, input.config);
  const specPath = project(root, workOrder, rulings, input.config);
  syncOrchestratorItemForWorkOrderInTx(db, workOrder, specPath, now, {
    repoRoot: root,
    explicitIssue: true,
    ...(pendingMirrors ? { pendingMirrors } : {}),
    forceStage: hold ? 'BLOCKED' : 'IMPL_QUEUED',
    blockedReason: hold,
    ...(effectiveSourceChatId ? { sourceChatId: effectiveSourceChatId } : {}),
    ...(input.mergeApproval ? { mergeApproval: input.mergeApproval } : {}),
  });
  const invalidatedSiblings = invalidateAffectedSiblingsInTx(db, root, workOrder, input.affectedWorkOrders ?? [], now, project, pendingMirrors, input.config);
  db.appendTaskEvent({
    slug: id,
    eventType: existing ? 'work_order_revised' : 'work_order_issued',
    detail: `v${revision} domains=[${domainIds.join(',')}] baseline=${workOrder.baselineHash.slice(0, 12)}` +
      (input.coordinatorScope ? ' scope=' + JSON.stringify({
        subscopeIds, preserved, trackedFiles: countTrackedScopeFiles(root, physicalScopeGlobs),
        ...(input.coordinatorScope.fullDomainReason ? { fullDomainReason: input.coordinatorScope.fullDomainReason } : {}),
      }) : ''),
    timestamp: now,
  });
  const signal = saveProgress(db, workOrder, { id: baselineMessage.id, workOrderId: id, at: now,
    stage: 'plan', outcome: 'pending', summary: [purpose, ...acceptanceCriteria].join(' / ') });
  if (signal && !hold && !pendingMirrors) {
    alertInTx(db, { workOrderId: id, category: 'non-convergence', productImpactSummary: signal.reason,
      contractGap: 'PM plan reversal', now });
    return { workOrder: db.getWorkOrder(id)!, baselineMessage, specPath, invalidatedSiblings };
  }
  return { workOrder, baselineMessage, specPath, invalidatedSiblings };
}

/** Cancels a WorkOrder, supersedes pending submissions/verdicts, and marks its queue item DISCARDED. */
export function cancelWorkOrder(
  repoRoot: string,
  workOrderId: string,
  reason: string,
  opts?: { now?: string },
): WorkOrderRecord {
  const root = normalizeWinPath(repoRoot);
  const id = assertSafeSlug(workOrderId, 'workOrderId');
  const now = opts?.now ?? new Date().toISOString();
  const result = withStateDb(root, db => db.runInTransaction(() => cancelInTx(db, id, reason, now)));
  removeTaskStatusMirror(root, id);
  return result;
}

function cancelInTx(db: StateDbHandle, id: string, reason: string, now: string): WorkOrderRecord {
  const safeReason = sanitizeTextForOrchestrator(reason) || 'Cancelled by orchestrator';

  const existing = db.getWorkOrder(id);
  if (!existing) throw new Error(`WorkOrder not found: "${id}".`);
  if (existing.status === 'MERGED' || db.getOrchestratorItemBySlug(id)?.stage === 'MERGED') {
    throw Error('Cannot cancel an already merged work order: ' + id);
  }
  const next: WorkOrderRecord = { ...existing, status: 'CANCELLED', updatedAt: now };
  db.upsertWorkOrder(next);
  supersedeMessagesInTx(db, id, ['review_submission', 'review_result', 'evaluation_baseline'], existing.revision + 1, null, now);
  const cancelledSessionIds = new Set<string>();
  const item = db.getOrchestratorItemBySlug(id);
  if (item) {
    for (const s of db.listOrchestratorSessions({ itemId: item.id, status: 'RUNNING' })) {
      db.upsertOrchestratorSession({ ...s, status: 'CANCELLED', endedAt: now, note: safeReason });
      cancelledSessionIds.add(s.id);
    }
    if (item.stage !== 'MERGED' && item.stage !== 'DISCARDED') {
      db.upsertOrchestratorItem({ ...item, stage: 'DISCARDED', activeSessionId: null, blockedReason: safeReason, updatedAt: now });
    } else if (item.activeSessionId !== null) {
      db.upsertOrchestratorItem({ ...item, activeSessionId: null, updatedAt: now });
    }
    evictStagedSlugFromBatchInTx(db, item, now);
    if (item.integrationBatchId) {
      settleStreamingBatchOnMemberRemovedInTx(db, item.integrationBatchId, now);
    }
  }
  for (const s of db.listOrchestratorSessions({ status: 'RUNNING' })) {
    if (s.slug !== id || cancelledSessionIds.has(s.id)) continue;
    db.upsertOrchestratorSession({ ...s, status: 'CANCELLED', endedAt: now, note: safeReason });
    cancelledSessionIds.add(s.id);
  }
  for (const sp of db.listExecutionSpans({ workOrderId: id, status: 'RUNNING' })) {
    db.finishExecutionSpan(sp.spanId, { status: 'HALTED', endedAt: now, detailSummary: 'Cancelled work order' });
    db.deleteCache(`span_pid:${sp.spanId}`);
  }
  db.deleteTaskStatus(id, { eventType: 'status_delete', detail: safeReason, timestamp: now });
  db.deleteCache(`task_worker:${id}`);
  settleRetiredInTx(db, id, now);
  db.appendTaskEvent({ slug: id, eventType: 'work_order_cancelled', detail: safeReason, timestamp: now });
  return next;
}

export interface EvaluationBaselineView {
  workOrder: WorkOrderRecord;
  baselineHash: string;
  essentialContent: string;
  domains: LogicalOntologyDomainView[];
  relatedWorkOrders: WorkOrderRecord[];
  activeRulings: ProductRulingRecord[];
  attachments: ResolvedWorkOrderAttachment[];
}

/** C3 Read: Independently resolves the canonical EvaluationBaseline for Q directly from source-of-truth records. */
export function getEvaluationBaseline(
  repoRoot: string,
  workOrderId: string,
  config?: Pick<CrucibleConfig, 'rules'>,
): EvaluationBaselineView | null {
  const root = normalizeWinPath(repoRoot);
  if (!SAFE_SLUG_PATTERN.test(workOrderId)) return null;
  return withStateDb(root, (db) => {
    const wo = db.getWorkOrder(workOrderId);
    if (!wo) return null;
    const allWorkOrders = db.listWorkOrders({ includeTerminal: true });
    const rulings = db.listProductRulings();
    const computed = computeEvaluationBaselineHash({
      repoRoot: root,
      target: wo,
      siblings: allWorkOrders,
      rulings,
      ...(config ? { config } : {}),
      db,
    });
    return {
      workOrder: wo,
      baselineHash: computed.baselineHash,
      essentialContent: computed.essentialContent,
      domains: computed.logicalOntology.domains,
      relatedWorkOrders: allWorkOrders.filter((w) => w.id !== wo.id && w.status !== 'CANCELLED'),
      activeRulings: rulings,
      attachments: computed.resolvedAttachments,
    };
  });
}

/** Formats a pre-captured EvaluationBaselineView as a canonical prompt section for Q. */
export function formatEvaluationBaselinePromptBlock(
  baseline: EvaluationBaselineView,
): { markdown: string; baselineHash: string; revision: number } {
  const wo = baseline.workOrder;
  const lines: string[] = [
    `## Canonical Evaluation Baseline (\`${wo.id}\` v${wo.revision}, hash=\`${baseline.baselineHash}\`)`,
    'This baseline is loaded independently from repository truth and orchestrator rulings — never from the implementer.',
    '',
    '### Target WorkOrder',
    `- **Title:** ${wo.title}`,
    `- **Purpose:** ${wo.purpose}`,
    `- **Domains:** ${wo.domainIds.join(', ')}`,
    ...(wo.publicContracts.length > 0 ? [`- **Public Contracts:** ${wo.publicContracts.join(', ')}`] : []),
    ...(baseline.attachments.length > 0
      ? [
          `- **Bound Visual Attachments (${baseline.attachments.length}):** ${baseline.attachments.map((a) => `\`${a.id}\` (#${a.orderIndex}, ${a.mediaType}, ${a.sizeBytes}B, sha256=${a.sha256.slice(0, 12)})`).join(', ')}`,
        ]
      : []),
    ...(wo.acceptanceCriteria.length > 0 ? ['- **Acceptance Criteria:**', ...wo.acceptanceCriteria.map((ac) => `  - ${ac}`)] : []),
    ...(wo.nonGoals.length > 0 ? ['- **Non-Goals:**', ...wo.nonGoals.map((ng) => `  - ${ng}`)] : []),
  ];
  if (baseline.essentialContent.trim()) {
    lines.push('', `### Product Purpose & Invariants (${ESSENTIAL_DOC_FILE_NAME})`, '', baseline.essentialContent.trim());
  }
  if (baseline.relatedWorkOrders.length > 0) {
    lines.push('', '### Related / Concurrent WorkOrders (Check for Cross-Requirement Contradictions)');
    for (const rel of baseline.relatedWorkOrders) {
      lines.push(`- \`${rel.id}\` (${rel.title}, v${rel.revision}, ${rel.status}) | domains=[${rel.domainIds.join(', ')}] | contracts=[${rel.publicContracts.join(', ') || 'none'}]: ${rel.purpose}`);
      for (const ac of rel.acceptanceCriteria) {
        lines.push(`  - AC: ${ac}`);
      }
    }
  }
  if (baseline.domains.length > 0) {
    lines.push('', '### Domain Public Contracts & Product Invariants');
    for (const d of baseline.domains) {
      lines.push(`- Domain \`${d.id}\`: ${d.responsibility || d.title}`);
      for (const pc of d.publicContracts) lines.push(`  - Contract \`${pc.id}\`: ${pc.description}`);
      for (const pi of d.productInvariants) lines.push(`  - [${pi.blocking ? 'blocking' : 'advisory'}] \`${pi.id}\`: ${pi.rule}`);
    }
  }
  if (baseline.activeRulings.length > 0) {
    lines.push('', '### Active Product Rulings (Updated Evaluation Criteria)');
    for (const r of baseline.activeRulings) {
      lines.push(`- \`${r.id}\` (${r.authorityTier}): ${r.decisionSummary}`);
      for (const cu of r.criteriaUpdates) lines.push(`  - Updated Criterion: ${cu}`);
    }
  }
  return {
    markdown: lines.join('\n'),
    baselineHash: baseline.baselineHash,
    revision: wo.revision,
  };
}

/** Formats the independent EvaluationBaseline as a pre-diff canonical prompt section for Q. */
export function buildEvaluationBaselinePromptBlock(
  repoRoot: string,
  workOrderId: string,
  config?: Pick<CrucibleConfig, 'rules'>,
): { markdown: string; baselineHash: string; revision: number } | null {
  const baseline = getEvaluationBaseline(repoRoot, workOrderId, config);
  return baseline ? formatEvaluationBaselinePromptBlock(baseline) : null;
}

export interface RequestHumanDecisionInput {
  pmDecisionId?: string;
  workOrderId?: string;
  affectedWorkOrders?: readonly string[];
  reason: string;
  summary: string;
  options: readonly string[];
  guaranteesLost?: string;
  preserveItemStage?: boolean;
  now?: string;
}

/** C1: Creates (or updates/deduplicates) an OPEN HumanDecisionRequest and pauses affected WorkOrders at AWAITING_HUMAN_APPROVAL. */
export function requestHumanDecision(
  repoRoot: string,
  input: RequestHumanDecisionInput,
): ProtocolMessageRecord {
  const root = normalizeWinPath(repoRoot);
  const now = input.now ?? new Date().toISOString();
  const safeReason = sanitizeTextForOrchestrator(input.reason);
  const safeSummary = sanitizeTextForOrchestrator(input.summary);
  const options = input.options.map((o) => sanitizeTextForOrchestrator(o)).filter(Boolean);
  if (!safeSummary) throw new Error('HumanDecisionRequest requires a non-empty summary.');
  const affected = uniqueSorted([
    ...(input.workOrderId ? [assertSafeSlug(input.workOrderId, 'workOrderId')] : []),
    ...(input.affectedWorkOrders ?? []).map((id) => assertSafeSlug(id, 'workOrderId')),
  ]);
  const primaryWoId = affected[0] ?? 'workspace';

  return withStateDb(root, (db) => db.runInTransaction(() => {
    const primaryWo = primaryWoId !== 'workspace' ? db.getWorkOrder(primaryWoId) : null;
    const openReqs = db.listProtocolMessages({ kind: 'human_decision_request', status: 'OPEN' });
    let existing: ProtocolMessageRecord | null = null;
    let existingAffected: string[] = [];
    let existingOccurrenceCount = 1;
    for (const candidate of openReqs) {
      let payload: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(candidate.payloadJson) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          payload = parsed as Record<string, unknown>;
        }
      } catch {
        continue;
      }
      const candidateReason = typeof payload['reason'] === 'string' ? payload['reason'] : '';
      if (candidateReason !== safeReason) continue;
      const candAffected = Array.isArray(payload['affectedWorkOrders'])
        ? payload['affectedWorkOrders'].filter((x): x is string => typeof x === 'string')
        : [];
      const matchesTarget =
        candidate.workOrderId === primaryWoId ||
        (affected.length > 0 && affected.every((id) => candAffected.includes(id))) ||
        (primaryWoId !== 'workspace' && candAffected.includes(primaryWoId));
      if (!matchesTarget) continue;
      existing = candidate;
      existingAffected = candAffected;
      existingOccurrenceCount =
        typeof payload['occurrenceCount'] === 'number' && Number.isFinite(payload['occurrenceCount']) && payload['occurrenceCount'] >= 1
          ? Math.trunc(payload['occurrenceCount'])
          : 1;
      break;
    }

    const mergedAffected = existing ? uniqueSorted([...existingAffected, ...affected]) : affected;
    const safeGuaranteesLost = input.guaranteesLost ? sanitizeTextForOrchestrator(input.guaranteesLost) : undefined;
    const msg: ProtocolMessageRecord = existing
      ? {
          ...existing,
          revision: primaryWo?.revision ?? existing.revision,
          baselineHash: primaryWo?.baselineHash ?? existing.baselineHash,
          payloadJson: JSON.stringify({
            reason: safeReason,
            summary: safeSummary,
            options,
            ...(safeGuaranteesLost ? { guaranteesLost: safeGuaranteesLost } : {}),
            affectedWorkOrders: mergedAffected,
            ...(input.pmDecisionId ? { pmDecisionId: input.pmDecisionId } : {}),
            occurrenceCount: existingOccurrenceCount + 1,
          }),
          updatedAt: now,
        }
      : {
          id: makeProtoId('hreq'),
          kind: 'human_decision_request',
          workOrderId: primaryWoId,
          revision: primaryWo?.revision ?? 0,
          baselineHash: primaryWo?.baselineHash ?? null,
          headSha: null,
          status: 'OPEN',
          payloadJson: JSON.stringify({
            reason: safeReason,
            summary: safeSummary,
            options,
            ...(safeGuaranteesLost ? { guaranteesLost: safeGuaranteesLost } : {}),
            affectedWorkOrders: mergedAffected,
            ...(input.pmDecisionId ? { pmDecisionId: input.pmDecisionId } : {}),
            occurrenceCount: 1,
          }),
          createdAt: now,
          updatedAt: now,
        };
    const delivered = relayViaPdm(db, msg);
    for (const woId of mergedAffected) {
      const wo = db.getWorkOrder(woId);
      if (!wo || wo.status === 'MERGED' || wo.status === 'CANCELLED') continue;
      db.upsertWorkOrder({ ...wo, status: 'AWAITING_HUMAN_APPROVAL', updatedAt: now });
      const item = db.getOrchestratorItemBySlug(woId);
      if (item && item.stage !== 'MERGED' && item.stage !== 'DISCARDED') {
        if (hasRunningOrchestratorSessionInTx(db, item)) {
          db.upsertOrchestratorItem({ ...item, blockedReason: safeSummary, updatedAt: now });
          continue;
        }
        if (input.preserveItemStage === true && (item.stage === 'VERIFY_FAILED' || item.stage === 'BLOCKED')) {
          continue;
        }
        db.upsertOrchestratorItem({ ...item, stage: 'AWAITING_MERGE_APPROVAL', blockedReason: safeSummary, updatedAt: now });
      }
    }
    if (retiredOnly(db, delivered)) {
      settleRetiredInTx(db, delivered.workOrderId, now);
      return { ...delivered, status: 'SUPERSEDED' };
    }
    return delivered;
  }));
}

export interface RecordHumanDecisionInput {
  sourceChatId?: string | null;
  expectedUpdatedAt?: string;
  requestId: string;
  approved: boolean;
  decisionSummary: string;
  candidateSha?: string;
  now?: string;
}

/** C1: Records a human decision resolving an OPEN HumanDecisionRequest. */
export function recordHumanDecision(
  repoRoot: string,
  input: RecordHumanDecisionInput,
): { request: ProtocolMessageRecord; decision: ProtocolMessageRecord } {
  const root = normalizeWinPath(repoRoot);
  const now = input.now ?? new Date().toISOString();
  return withStateDb(root, db => db.runInTransaction(() => recordHumanDecisionInTx(db, input, now)));
}

export function recordHumanDecisionInTx(db: StateDbHandle, input: RecordHumanDecisionInput, now: string) {
    let req = db.getProtocolMessage(input.requestId);
    if (!req || req.kind !== 'human_decision_request') {
      throw new Error(`HumanDecisionRequest not found: "${input.requestId}".`);
    }
    if (req.status !== 'OPEN') throw new Error('HumanDecisionRequest is no longer open.');
    if (typeof input.approved !== 'boolean') throw new Error('An explicit boolean decision is required.');
    if (input.expectedUpdatedAt !== undefined && input.expectedUpdatedAt !== req.updatedAt)
      throw new Error('HumanDecisionRequest changed. Refresh before answering.');
    const payload = parseJsonPayload<{ affectedWorkOrders?: string[]; pdmRelayId?: string }>(req.payloadJson, {});
    const affected = payload.affectedWorkOrders ?? (req.workOrderId !== 'workspace' ? [req.workOrderId] : []);
    if (input.sourceChatId !== undefined) {
      const targets = affected.filter(id => id !== 'workspace');
      if ((!targets.length && input.sourceChatId !== null) || targets.some(id =>
        (db.getOrchestratorItemBySlug(id)?.sourceChatId ?? db.getWorkOrder(id)?.sessionId ?? null) !== input.sourceChatId))
        throw new Error('HumanDecisionRequest does not belong to this chat.');
      const current = db.getWorkOrder(req.workOrderId);
      if (current && (current.revision !== req.revision || current.baselineHash !== req.baselineHash))
        throw new Error('HumanDecisionRequest targets an outdated revision.');
    }
    // Adopt open requests from older ledgers when the first human reply arrives.
    if (payload.pdmRelayId === undefined) req = relayViaPdm(db, { ...req, updatedAt: now });
    if (!hasPdmReceipt(db, req)) throw new Error('Invalid PdM request receipt.');
    const updatedReq: ProtocolMessageRecord = {
      ...req,
      status: input.approved ? 'APPROVED' : 'REJECTED',
      updatedAt: now,
    };
    db.upsertProtocolMessage(updatedReq);

    const decision: ProtocolMessageRecord = {
      id: makeProtoId('hdec'),
      kind: 'human_decision',
      workOrderId: req.workOrderId,
      revision: req.revision,
      baselineHash: req.baselineHash,
      headSha: input.candidateSha ?? req.headSha ?? null,
      status: input.approved ? 'APPROVED' : 'REJECTED',
      payloadJson: JSON.stringify({
        requestId: req.id,
        requestRelayId: JSON.parse(req.payloadJson).pdmRelayId,
        approved: input.approved,
        decisionSummary: input.decisionSummary.trim(),
        ...(input.candidateSha ? { candidateSha: input.candidateSha } : {}),
      }),
      createdAt: now,
      updatedAt: now,
    };
    const delivered = relayViaPdm(db, decision);
    for (const woId of affected) {
      const wo = db.getWorkOrder(woId);
      if (!wo || wo.status === 'MERGED' || wo.status === 'CANCELLED') continue;
      if (input.approved && wo.status === 'AWAITING_HUMAN_APPROVAL') {
        // Approval authorizes a ruling. Only the ruling transaction can publish its revised scope.
        const escalation = db.listProtocolMessages({ kind: 'scope_escalation', workOrderId: woId, status: 'OPEN' })[0];
        const hold = directProductHoldInTx(db, woId);
        if (hold || escalation) {
          db.upsertWorkOrder({ ...wo, status: hold ? 'PAUSED' : 'BLOCKED_ON_RULING', updatedAt: now });
          const pending = db.getOrchestratorItemBySlug(woId);
          if (pending && (pending.stage === 'AWAITING_MERGE_APPROVAL' || pending.stage === 'BLOCKED')
              && !hasRunningOrchestratorSessionInTx(db, pending)) {
            db.upsertOrchestratorItem({ ...pending, stage: 'BLOCKED',
              blockedReason: hold ?? `BLOCKED_ON_RULING (${escalation!.id})`, updatedAt: now });
          }
          continue;
        }
        const hasApprovedVerdict = db.listProtocolMessages({ kind: 'review_result', workOrderId: woId })
          .some((v) => v.status === 'APPROVED' && v.revision === wo.revision && v.baselineHash === wo.baselineHash);
        const nextStatus: WorkOrderStatus = hasApprovedVerdict ? 'APPROVED' : 'ACTIVE';
        db.upsertWorkOrder({ ...wo, status: nextStatus, updatedAt: now });
        const item = db.getOrchestratorItemBySlug(woId);
        if (item && (item.stage === 'AWAITING_MERGE_APPROVAL' || item.stage === 'BLOCKED')) {
          db.upsertOrchestratorItem({
            ...item,
            stage: hasApprovedVerdict ? 'MERGE_QUEUED' : 'IMPL_QUEUED',
            blockedReason: null,
            updatedAt: now,
          });
        }
      } else if (!input.approved && wo.status === 'AWAITING_HUMAN_APPROVAL') {
        // Indirect conflicts gate approval dynamically. Only an owned hold can persist a pause.
        const hasOpenHold = directProductHoldInTx(db, woId) !== null
          || db.listProtocolMessages({ kind: 'scope_escalation', workOrderId: woId, status: 'OPEN' }).length > 0;
        db.upsertWorkOrder({ ...wo, status: hasOpenHold ? 'PAUSED' : 'ACTIVE', updatedAt: now });
        const item = db.getOrchestratorItemBySlug(woId);
        const blockedReason = `Human decision rejected: ${sanitizeTextForOrchestrator(input.decisionSummary) || 'revision required'}`;
        if (item?.stage === 'IMPLEMENTING' && item.activeSessionId && hasRunningOrchestratorSessionInTx(db, item)) {
          // Keep the running session's claim until it settles. A later retry gets a new session ID.
          db.appendTaskEvent({ slug: woId, eventType: 'impl_launch_rejected', detail: item.activeSessionId, timestamp: now });
          db.upsertOrchestratorItem({ ...item, blockedReason, updatedAt: now });
        } else if (item && item.stage === 'AWAITING_MERGE_APPROVAL' && !hasRunningOrchestratorSessionInTx(db, item)) {
          db.upsertOrchestratorItem({
            ...item,
            stage: 'BLOCKED',
            blockedReason,
            updatedAt: now,
          });
        }
      }
    }
    return { request: updatedReq, decision: delivered };
}

export interface SubmitForQualityReviewInput {
  workOrderId: string;
  revision: number;
  headSha: string;
  verificationPassed: boolean;
  writeGuardPassed: boolean;
  receiptHash?: string;
  now?: string;
}

/** C4 (A -> M -> Q): Submits a verified candidate pinned to (workOrderId, revision, baselineHash, headSha). */
export function submitForQualityReview(
  repoRoot: string,
  input: SubmitForQualityReviewInput,
): ProtocolMessageRecord {
  const root = normalizeWinPath(repoRoot);
  const id = assertSafeSlug(input.workOrderId, 'workOrderId');
  const now = input.now ?? new Date().toISOString();
  if (!input.verificationPassed || !input.writeGuardPassed) {
    throw new Error(`ReviewSubmission rejected for "${id}": deterministic verification and write-guard must both pass.`);
  }
  return withStateDb(root, (db) => db.runInTransaction(() => {
    const wo = db.getWorkOrder(id);
    if (!wo) throw new Error(`WorkOrder not found: "${id}".`);
    if (wo.revision !== input.revision) {
      throw new Error(`Stale ReviewSubmission rejected for "${id}": submitted v${input.revision}, current is v${wo.revision}.`);
    }
    if (wo.status === 'PAUSED' || wo.status === 'BLOCKED_ON_RULING' || wo.status === 'CANCELLED' || wo.status === 'MERGED') {
      throw new Error(`ReviewSubmission rejected for "${id}": status is "${wo.status}".`);
    }
    const msg: ProtocolMessageRecord = {
      id: makeProtoId('sub'),
      kind: 'review_submission',
      workOrderId: id,
      revision: wo.revision,
      baselineHash: wo.baselineHash,
      headSha: input.headSha,
      status: 'SUBMITTED',
      payloadJson: JSON.stringify({
        verificationPassed: true,
        writeGuardPassed: true,
        ...(input.receiptHash ? { receiptHash: input.receiptHash } : {}),
      }),
      createdAt: now,
      updatedAt: now,
    };
    db.upsertProtocolMessage(msg);
    return msg;
  }));
}

export interface RecordCodeReviewFeedbackInput {
  workOrderId: string;
  revision: number;
  baselineHash?: string;
  headSha: string;
  findings: ReadonlyArray<{ id: string; severity: number; summary: string; action: string; filePath?: string; category?: string }>;
  maxFeedbackRounds?: number;
  now?: string;
}

/** C5 (Q -> A): Records Axis 1 scope-local code defects; auto-escalates to C6 when rounds hit limit. */
export function recordCodeReviewFeedback(
  repoRoot: string,
  input: RecordCodeReviewFeedbackInput,
): { feedback: ProtocolMessageRecord; escalatedAlert?: ProtocolMessageRecord } {
  const root = normalizeWinPath(repoRoot);
  const id = assertSafeSlug(input.workOrderId, 'workOrderId');
  const maxRounds = Math.max(1, input.maxFeedbackRounds ?? DEFAULT_MAX_FEEDBACK_ROUNDS);
  const now = input.now ?? new Date().toISOString();

  const result = withStateDb(root, (db) => db.runInTransaction(() => {
    const wo = db.getWorkOrder(id);
    if (!wo) throw new Error(`WorkOrder not found: "${id}".`);
    if (wo.revision !== input.revision) {
      throw new Error(`Stale code_review_feedback rejected for "${id}": v${input.revision} != current v${wo.revision}.`);
    }
    if (input.baselineHash && wo.baselineHash !== input.baselineHash) {
      throw new Error(`Stale code_review_feedback rejected for "${id}": baselineHash mismatch.`);
    }
    const priorRounds = db.listProtocolMessages({ kind: 'code_review_feedback', workOrderId: id })
      .filter((m) => m.revision === input.revision && m.status !== 'SUPERSEDED').length;
    const roundNumber = priorRounds + 1;
    const feedback: ProtocolMessageRecord = {
      id: makeProtoId('fb'),
      kind: 'code_review_feedback',
      workOrderId: id,
      revision: input.revision,
      baselineHash: wo.baselineHash,
      headSha: input.headSha,
      status: 'OPEN',
      payloadJson: JSON.stringify({
        roundNumber,
        maxRounds,
        findings: input.findings,
      }),
      createdAt: now,
      updatedAt: now,
    };
    db.upsertProtocolMessage(feedback);
    const signal = saveProgress(db, wo, { id: feedback.id, workOrderId: id, at: now, stage: 'review',
      outcome: 'fail', summary: input.findings.map(f => f.summary).join(' / ') });
    return { feedback, roundNumber, signal, domainIds: wo.domainIds };
  }));

  if (result.signal || result.roundNumber >= maxRounds) {
    const findingsSummary: SanitizedReviewFindingSummary[] = input.findings.slice(0, 12).map((f) => ({
      id: sanitizeTextForOrchestrator(f.id) || 'finding',
      severity: f.severity,
      ...(f.category ? { category: f.category } : {}),
      summary: sanitizeTextForOrchestrator(f.summary).slice(0, 240),
    }));
    const escalatedAlert = recordProductQualityAlert(root, {
      workOrderId: id,
      affectedWorkOrders: [id],
      affectedDomains: result.domainIds,
      category: 'non-convergence',
      productImpactSummary: result.signal?.reason ?? `WorkOrder "${id}" (v${input.revision}) reached ${result.roundNumber}/${maxRounds} review feedback rounds without converging.`,
      contractGap: result.signal ? 'PM observation: ' + result.signal.signal : 'Scope-local defect loop exceeded bounded retry limit; requires orchestrator triage (waive non-essential findings, revise/spawn alternative worker, or escalate to human).',
      options: [
        'Waive excessive/out-of-ontology findings via coord_record_decision (waivedFindings, approveWaivedCandidate)',
        'Revise WorkOrder or spawn an alternative worker via coord_record_decision',
        'Escalate trade-off to Human via coord_request_human_decision',
      ],
      ...(findingsSummary.length > 0 ? { findingsSummary } : {}),
      now,
    });
    return { feedback: result.feedback, escalatedAlert };
  }
  return { feedback: result.feedback };
}

export interface RecordProductQualityAlertInput {
  workOrderId: string;
  affectedWorkOrders?: readonly string[];
  affectedDomains?: readonly string[];
  category: ProductQualityAlertCategory;
  productImpactSummary: string;
  contractGap: string;
  options?: readonly string[];
  findingsSummary?: readonly SanitizedReviewFindingSummary[];
  integrationBatchId?: string;
  batchPhase?: 'verify' | 'review' | 'promote';
  verificationSpanId?: string;
  now?: string;
}

function hasRunningOrchestratorSessionInTx(db: StateDbHandle, item: OrchestratorItemRecord): boolean {
  if (!item.activeSessionId) return false;
  return db.getOrchestratorSession(item.activeSessionId)?.status === 'RUNNING';
}

/** C6 (Q -> O & A): Emits a sanitized ProductQualityAlert to O and places all affected WorkOrders on HOLD. */
export function recordProductQualityAlert(
  repoRoot: string,
  input: RecordProductQualityAlertInput,
): ProtocolMessageRecord {
  return withStateDb(normalizeWinPath(repoRoot), db => db.runInTransaction(() => alertInTx(db, input)));
}

export function observeExecutionProgress(root: string, event: ProgressEvent, revision?: number): boolean {
  return withStateDb(root, db => db.runInTransaction(() => {
    const wo = db.getWorkOrder(event.workOrderId);
    if (!wo || (revision !== undefined && revision !== wo.revision) || wo.status === 'MERGED' || wo.status === 'CANCELLED') return false;
    const signal = saveProgress(db, wo, event);
    if (!signal || wo.status !== 'ACTIVE' || findOpenBlockingAlertsInTx(db, wo).length) return false;
    alertInTx(db, { workOrderId: wo.id, category: 'non-convergence', productImpactSummary: signal.reason,
      contractGap: 'PM observation: ' + signal.signal, now: event.at });
    return true;
  }));
}

/** A recoverable session is not a hold until PM explicitly requests intervention. */
export function promotePmSignal(db: StateDbHandle, signal: ProtocolMessageRecord, now: string) {
  if (signal.kind !== 'pm_signal' || signal.status !== 'OPEN') throw new Error('Not a pending PM signal');
  const wo = db.getWorkOrder(signal.workOrderId);
  if (!wo || wo.status !== 'ACTIVE' || wo.revision !== signal.revision || findOpenBlockingAlertsInTx(db, wo).length)
    throw new Error('Stale PM signal');
  const data = JSON.parse(signal.payloadJson) as { productImpactSummary: string };
  return alertInTx(db, { workOrderId: wo.id, category: 'non-convergence', productImpactSummary: data.productImpactSummary,
    contractGap: 'PM observation: recovery', now });
}

// The provenance link is private to the blind engine. A model-supplied
// product alert, even with the same category and text, must remain a hold.
export function recordFindingCountAlert(repoRoot: string, feedbackId: string): void {
  withStateDb(normalizeWinPath(repoRoot), db => db.runInTransaction(() => {
    const feedback = db.getProtocolMessage(feedbackId);
    const wo = feedback && db.getWorkOrder(feedback.workOrderId);
    if (!wo || feedback?.kind !== 'code_review_feedback' || feedback.status !== 'OPEN'
        || feedback.workOrderId !== wo.id || feedback.revision !== wo.revision
        || feedback.baselineHash !== wo.baselineHash || !feedback.headSha) {
      throw new Error('Stale finding-count alert: review feedback no longer matches the WorkOrder.');
    }
    const { findings } = parseJsonPayload<{ findings?: SanitizedReviewFindingSummary[] }>(feedback.payloadJson, {});
    if (!Array.isArray(findings) || findings.length < EXCESSIVE_REVIEW_FINDINGS_THRESHOLD) {
      throw new Error('A finding-count alert requires excessive blocking feedback.');
    }
    alertInTx(db, {
      workOrderId: wo.id,
      category: 'non-convergence',
      productImpactSummary: `Review produced ${findings.length} blocking findings (threshold ${EXCESSIVE_REVIEW_FINDINGS_THRESHOLD}) for "${wo.id}" (v${wo.revision}).`,
      contractGap: 'Excessive review findings may indicate out-of-ontology over-critique or an underspecified/oversized WorkOrder; requires orchestrator triage.',
      options: [
        'Waive excessive/out-of-ontology findings via coord_record_decision (waivedFindings, approveWaivedCandidate)',
        'Revise WorkOrder or spawn an alternative worker via coord_record_decision',
        'Escalate trade-off to Human via coord_request_human_decision',
      ],
      findingsSummary: findings.slice(0, 12),
      now: feedback.createdAt,
    }, feedback);
  }));
}

function alertInTx(db: StateDbHandle, input: RecordProductQualityAlertInput, countFeedback?: ProtocolMessageRecord): ProtocolMessageRecord {
  const primaryId = assertSafeSlug(input.workOrderId, 'workOrderId');
  const now = input.now ?? new Date().toISOString();
  const affected = uniqueSorted([primaryId, ...(input.affectedWorkOrders ?? []).map((id) => assertSafeSlug(id, 'workOrderId'))]);
  const safeImpact = sanitizeTextForOrchestrator(input.productImpactSummary);
  const safeGap = sanitizeTextForOrchestrator(input.contractGap);
  const safeOptions = (input.options ?? []).map((o) => sanitizeTextForOrchestrator(o)).filter(Boolean);
  assertOrchestratorPayloadClean(safeImpact, 'productImpactSummary');
  assertOrchestratorPayloadClean(safeGap, 'contractGap');
  const safeFindingsSummary = (input.findingsSummary ?? []).map((f) => {
    const safeId = sanitizeTextForOrchestrator(f.id) || 'finding';
    const safeSummary = sanitizeTextForOrchestrator(f.summary).slice(0, 240);
    assertOrchestratorPayloadClean(safeId, 'findingsSummary.id');
    assertOrchestratorPayloadClean(safeSummary, 'findingsSummary.summary');
    return {
      id: safeId,
      severity: f.severity,
      ...(f.category ? { category: f.category } : {}),
      summary: safeSummary,
    };
  });

    const primaryWo = db.getWorkOrder(primaryId);
    const domains = uniqueSorted([
      ...(input.affectedDomains ?? []),
      ...(primaryWo?.domainIds ?? []),
    ]).filter((d) => SAFE_SLUG_PATTERN.test(d));
    const alert: ProtocolMessageRecord = {
      id: makeProtoId('alert'),
      kind: 'product_quality_alert',
      workOrderId: primaryId,
      revision: primaryWo?.revision ?? 1,
      baselineHash: primaryWo?.baselineHash ?? null,
      headSha: countFeedback?.headSha ?? null,
      status: 'OPEN',
      payloadJson: JSON.stringify({
        ...(countFeedback ? { findingCountFeedbackId: countFeedback.id } : {}),
        category: input.category,
        affectedWorkOrders: affected,
        affectedDomains: domains,
        productImpactSummary: safeImpact,
        contractGap: safeGap,
        options: safeOptions,
        ...(safeFindingsSummary.length > 0 ? { findingsSummary: safeFindingsSummary } : {}),
        ...(input.integrationBatchId ? { integrationBatchId: input.integrationBatchId } : {}),
        ...(input.batchPhase ? { batchPhase: input.batchPhase } : {}),
        ...(input.verificationSpanId ? { verificationSpanId: input.verificationSpanId } : {}),
      }),
      createdAt: now,
      updatedAt: now,
    };
    db.upsertProtocolMessage(alert);
    if (retiredOnly(db, alert)) {
      settleRetiredInTx(db, primaryId, now);
      return { ...alert, status: 'SUPERSEDED' };
    }
    for (const woId of affected) {
      const wo = db.getWorkOrder(woId);
      if (!wo || wo.status === 'MERGED' || wo.status === 'CANCELLED') continue;
      db.upsertWorkOrder({ ...wo, status: 'PAUSED', updatedAt: now });
      if (!input.integrationBatchId) {
        supersedeMessagesInTx(db, woId, ['review_result'], wo.revision + 1, null, now);
      }
      const item = db.getOrchestratorItemBySlug(woId);
      if (item && item.stage !== 'MERGED' && item.stage !== 'DISCARDED') {
        const nextStage = hasRunningOrchestratorSessionInTx(db, item) ? item.stage : 'BLOCKED';
        db.upsertOrchestratorItem({ ...item, stage: nextStage, blockedReason: `HOLD (${alert.id}): ${safeImpact}`, updatedAt: now });
        if (nextStage === 'BLOCKED') {
          evictStagedSlugFromBatchInTx(db, item, now);
        }
      }
    }
    return alert;
}

export interface RecordScopeEscalationInput {
  workOrderId: string;
  blockerKind: 'cross-domain-dependency' | 'contract-gap' | 'unmapped-area' | 'governance-protected';
  rawBlockedPaths: readonly string[];
  summary: string;
  options?: readonly string[];
  now?: string;
  config?: Pick<CrucibleConfig, 'rules'>;
}

/** C7 (A -> M -> O): Reverse-maps physical paths into logical domains (stripping paths) and sets BLOCKED_ON_RULING. */
export function recordScopeEscalation(
  repoRoot: string,
  input: RecordScopeEscalationInput,
): ProtocolMessageRecord {
  const root = normalizeWinPath(repoRoot);
  const id = assertSafeSlug(input.workOrderId, 'workOrderId');
  const now = input.now ?? new Date().toISOString();
  const mapped = mapPhysicalPathsToDomains({
    repoRoot: root,
    paths: input.rawBlockedPaths,
    ...(input.config?.rules ? { config: input.config.rules } : {}),
  });
  const safeSummary = sanitizeTextForOrchestrator(input.summary);
  const safeOptions = (input.options ?? []).map((o) => sanitizeTextForOrchestrator(o)).filter(Boolean);
  const requiresHumanDecision = mapped.touchesGovernance || input.blockerKind === 'governance-protected';

  return withStateDb(root, (db) => db.runInTransaction(() => {
    const wo = db.getWorkOrder(id);
    if (!wo) throw new Error(`WorkOrder not found: "${id}".`);
    const msg: ProtocolMessageRecord = {
      id: makeProtoId('esc'),
      kind: 'scope_escalation',
      workOrderId: id,
      revision: wo.revision,
      baselineHash: wo.baselineHash,
      headSha: null,
      status: 'OPEN',
      payloadJson: JSON.stringify({
        blockerKind: input.blockerKind,
        involvedDomainIds: mapped.domainIds,
        unmappedCount: mapped.unmappedCount,
        touchesGovernance: mapped.touchesGovernance,
        requiresHumanDecision,
        summary: safeSummary,
        options: safeOptions,
      }),
      createdAt: now,
      updatedAt: now,
    };
    db.upsertProtocolMessage(msg);
    if (wo.status !== 'MERGED' && wo.status !== 'CANCELLED') {
      db.upsertWorkOrder({ ...wo, status: 'BLOCKED_ON_RULING', updatedAt: now });
      const item = db.getOrchestratorItemBySlug(id);
      if (item && item.stage !== 'MERGED' && item.stage !== 'DISCARDED') {
        db.upsertOrchestratorItem({ ...item, stage: 'BLOCKED', blockedReason: `BLOCKED_ON_RULING (${msg.id}): ${safeSummary}`, updatedAt: now });
      }
    }
    return msg;
  }));
}

export interface RecordProductRulingInput {
  triggerKind: 'product_quality_alert' | 'scope_escalation' | 'manual';
  triggerId?: string | null;
  affectedWorkOrders: readonly string[];
  decisionSummary: string;
  rationale: string;
  criteriaUpdates?: readonly string[];
  waivedFindings?: readonly WaivedFindingInput[];
  approveWaivedCandidate?: boolean;
  requestZeroContextReview?: boolean;
  retryBatchOnly?: boolean;
  workOrderRevisions?: ReadonlyArray<Omit<IssueOrReviseWorkOrderInput, 'rulingRef' | 'now' | 'config'>>;
  cancelWorkOrderIds?: readonly string[];
  changesProductPurpose?: boolean;
  changesGovernanceOrDomainBoundary?: boolean;
  breakingContractOrGateWaiver?: boolean;
  orchestratorNonConvergence?: boolean;
  humanDecisionRef?: string | null;
  autoRequestHuman?: boolean;
  sessionId?: string;
  now?: string;
  config?: Pick<CrucibleConfig, 'rules' | 'paths'> & Partial<Pick<CrucibleConfig, 'minBlockingSeverity' | 'models' | 'subsystems' | 'verifyCommands'>>;
}

export interface RecordProductRulingResult {
  ruling: ProductRulingRecord;
  revisedWorkOrders: WorkOrderRecord[];
  cancelledWorkOrders: string[];
  resolvedTriggerId: string | null;
  preservedStagedWorkOrders?: string[];
  retryableBatchIds?: string[];
  cancelledStagedWarnings?: string[];
}

/** Refresh after all sibling revisions have settled, preserving the existing merge gate when supplied. */
export function requeueRevisedOrderInTx(
  db: StateDbHandle, root: string, wo: WorkOrderRecord, settledWorkOrders: readonly WorkOrderRecord[],
  rulings: readonly ProductRulingRecord[], now: string, config?: RecordProductRulingInput['config'],
  mergeApproval?: 'auto' | 'manual',
  projections?: { project: typeof materializeWorkOrderSpec; pendingMirrors: ActiveTaskStatus[] },
): WorkOrderRecord {
  const computed = computeEvaluationBaselineHash({
    repoRoot: root,
    target: wo,
    siblings: settledWorkOrders,
    rulings,
    ...(config ? { config } : {}),
    db,
  });
  const hold = directProductHoldInTx(db, wo.id);
  const updatedWo: WorkOrderRecord = {
    ...wo,
    status: hold ? 'PAUSED' : wo.status,
    baselineHash: computed.baselineHash,
    updatedAt: now,
  };
  db.upsertWorkOrder(updatedWo);
  supersedeMessagesInTx(db, wo.id, ['review_submission', 'review_result'], updatedWo.revision, updatedWo.baselineHash, now);
  emitEvaluationBaselineInTx(db, root, updatedWo, settledWorkOrders, rulings, now, config);
  const specRel = (projections?.project ?? materializeWorkOrderSpec)(root, updatedWo, rulings, config);
  syncOrchestratorItemForWorkOrderInTx(db, updatedWo, specRel, now, {
    repoRoot: root, forceStage: hold ? 'BLOCKED' : 'IMPL_QUEUED',
    blockedReason: hold,
    ...(mergeApproval ? { mergeApproval } : {}),
    ...(projections ? { pendingMirrors: projections.pendingMirrors } : {}),
  });
  return updatedWo;
}

/** O Ruling loop: Validates 3-tier authority, resolves C6/C7, records ProductRuling, and atomically updates C2+C3. */
export function recordProductRuling(
  repoRoot: string,
  input: RecordProductRulingInput,
): RecordProductRulingResult {
  const root = normalizeWinPath(repoRoot);
  const now = input.now ?? new Date().toISOString();
  const safeSummary = input.decisionSummary.trim();
  const safeRationale = input.rationale.trim();
  if (!safeSummary) throw new Error('ProductRuling requires decisionSummary.');
  assertOrchestratorPayloadClean(safeSummary, 'decisionSummary');
  assertOrchestratorPayloadClean(safeRationale, 'rationale');
  const criteriaUpdates = (input.criteriaUpdates ?? []).map((c) => c.trim()).filter(Boolean);
  for (const cu of criteriaUpdates) assertOrchestratorPayloadClean(cu, 'criteriaUpdates');
  const waivedFindings = input.waivedFindings ?? [];
  for (const wf of waivedFindings) {
    const reason = wf.reason.trim();
    if (!reason) throw new Error('waivedFindings entries require a non-empty reason.');
    assertOrchestratorPayloadClean(reason, 'waivedFindings.reason');
    const fid = wf.findingId?.trim();
    if (fid) assertOrchestratorPayloadClean(fid, 'waivedFindings.findingId');
    criteriaUpdates.push(`[WAIVED: ${fid || 'review-finding'}] ${reason}`);
  }
  if (input.requestZeroContextReview === true) {
    criteriaUpdates.push('[ZERO_CONTEXT_REVIEW_REQUESTED] Re-evaluate artifact with fresh zero-context free review.');
  }
  const affected = uniqueSorted(input.affectedWorkOrders.map((id) => assertSafeSlug(id, 'workOrderId')));
  const cancelIds = uniqueSorted((input.cancelWorkOrderIds ?? []).map((id) => assertSafeSlug(id, 'workOrderId')));

  // Pre-validate all revisions and cancellations before mutating ruling/trigger state.
  const revisions = (input.workOrderRevisions ?? []).map(rev => {
    if (rev.sessionId?.trim() && rev.sessionId.trim() !== (input.sessionId?.trim() ?? '')) {
      throw new Error(`WorkOrder revision "${rev.id}" cannot override trusted sessionId.`);
    }
    return { ...rev, ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}) };
  });
  for (const rev of revisions) {
    assertSafeSlug(rev.id, 'workOrderId');
    if (cancelIds.includes(rev.id.trim())) throw new Error('Cannot cancel and revise the same WorkOrder.');
    const revTitle = rev.title.trim();
    const revPurpose = rev.purpose.trim();
    if (!revTitle) throw new Error('WorkOrder revision title is required.');
    if (!hasOrderContent(revPurpose)) throw new Error('WorkOrder revision purpose is required. Describe the goal before issuing it.');
    assertOrchestratorPayloadClean(revTitle, 'title');
    assertOrchestratorPayloadClean(revPurpose, 'purpose');
    const revAcs = rev.acceptanceCriteria.map((s) => s.trim()).filter(Boolean);
    if (revAcs.length === 0 || revAcs.some(ac => !hasOrderContent(ac))) {
      throw new Error('WorkOrder revision requires at least one acceptance criterion. Replace placeholder criteria with observable outcomes.');
    }
    for (const ac of revAcs) assertOrchestratorPayloadClean(ac, 'acceptanceCriteria');
    for (const ng of (rev.nonGoals ?? []).map((s) => s.trim()).filter(Boolean)) assertOrchestratorPayloadClean(ng, 'nonGoals');
  }
  if ((input.workOrderRevisions?.length ?? 0) > 0 || cancelIds.length > 0) {
    withStateDb(root, (db) => {
      for (const rev of revisions) {
        const existingRevWo = db.getWorkOrder(rev.id);
        const scope = resolveWorkOrderScope(root, rev, existingRevWo, input.config);
        // Pin the validated limit even if the chat advances before the write transaction.
        if (scope.fileScopeGrants) rev.targetFiles = scope.physicalScopeGlobs;
        validateRequestedWorkerProfile(root, rev.workerProfile, existingRevWo?.workerProfile ?? null, input.config);
        resolveValidatedWorkOrderAttachments(root, {
          existing: existingRevWo,
          ...(rev.attachmentIds !== undefined ? { requestedAttachmentIds: rev.attachmentIds } : {}),
          ...(input.sessionId !== undefined ? { callerSessionId: input.sessionId } : {}),
          db,
        });
      }
      for (const cid of cancelIds) {
        if (!db.getWorkOrder(cid)) throw new Error(`WorkOrder not found for cancellation: "${cid}".`);
      }
    });
  }

  let escalationTouchesGovernance = false;
  let triggerBatchId: string | null = null;
  if (input.triggerId) {
    withStateDb(root, (db) => {
      const triggerMsg = db.getProtocolMessage(input.triggerId!);
      if (!triggerMsg) return;
      if (triggerMsg.kind === 'scope_escalation') {
        const p = parseJsonPayload<{ touchesGovernance?: boolean; requiresHumanDecision?: boolean }>(triggerMsg.payloadJson, {});
        escalationTouchesGovernance = Boolean(p.touchesGovernance || p.requiresHumanDecision);
      } else if (triggerMsg.kind === 'product_quality_alert') {
        const p = parseJsonPayload<{ integrationBatchId?: unknown; productImpactSummary?: unknown; affectedWorkOrders?: unknown }>(triggerMsg.payloadJson, {});
        if (typeof p.integrationBatchId === 'string' && p.integrationBatchId.trim()) {
          triggerBatchId = p.integrationBatchId.trim();
        } else if (typeof p.productImpactSummary === 'string' && p.productImpactSummary.startsWith('Batch integration ')) {
          const candidateIds = new Set<string>(affected);
          if (SAFE_SLUG_PATTERN.test(triggerMsg.workOrderId)) candidateIds.add(triggerMsg.workOrderId);
          if (Array.isArray(p.affectedWorkOrders)) {
            for (const rawId of p.affectedWorkOrders) {
              if (typeof rawId === 'string' && SAFE_SLUG_PATTERN.test(rawId.trim())) candidateIds.add(rawId.trim());
            }
          }
          const batchIds = new Set<string>();
          for (const cid of candidateIds) {
            const it = db.getOrchestratorItemBySlug(cid);
            if (!it?.integrationBatchId) continue;
            const b = db.getIntegrationBatch(it.integrationBatchId);
            if (b && (b.stagingBranch !== null || b.stagedSlugs.length > 0) && b.status !== 'PROMOTED' && b.status !== 'DISCARDED') {
              batchIds.add(b.batchId);
            }
          }
          if (batchIds.size === 1) {
            triggerBatchId = [...batchIds][0]!;
          }
        }
      }
    });
  }
  let preserveBatchId: string | null = triggerBatchId;
  if (input.retryBatchOnly === true) {
    if (!preserveBatchId) {
      preserveBatchId = withStateDb(root, (db) => {
        const batchIds = new Set<string>();
        for (const woId of affected) {
          const it = db.getOrchestratorItemBySlug(woId);
          if (!it?.integrationBatchId) continue;
          const b = db.getIntegrationBatch(it.integrationBatchId);
          if (b && (b.stagingBranch !== null || b.stagedSlugs.length > 0) && b.status !== 'PROMOTED' && b.status !== 'DISCARDED') {
            batchIds.add(b.batchId);
          }
        }
        return batchIds.size === 1 ? [...batchIds][0]! : null;
      });
    }
    const validRetryBatch = preserveBatchId
      ? withStateDb(root, (db) => {
          const b = db.getIntegrationBatch(preserveBatchId!);
          return Boolean(b && (b.stagingBranch !== null || b.stagedSlugs.length > 0) && b.status !== 'PROMOTED' && b.status !== 'DISCARDED');
        })
      : false;
    if (!validRetryBatch) {
      throw new Error('retryBatchOnly requires an active or failed integration batch with staged work.');
    }
  }

  const authorityTier = evaluateAuthorityTier({
    ...(input.changesProductPurpose !== undefined ? { changesProductPurpose: input.changesProductPurpose } : {}),
    ...(input.changesGovernanceOrDomainBoundary !== undefined ? { changesGovernanceOrDomainBoundary: input.changesGovernanceOrDomainBoundary } : {}),
    ...(input.breakingContractOrGateWaiver !== undefined ? { breakingContractOrGateWaiver: input.breakingContractOrGateWaiver } : {}),
    ...(input.orchestratorNonConvergence !== undefined ? { orchestratorNonConvergence: input.orchestratorNonConvergence } : {}),
    escalationTouchesGovernance,
  });

  if (authorityTier === 'tier3_human') {
    const approvedDecision = input.humanDecisionRef
      ? withStateDb(root, (db) => db.getProtocolMessage(input.humanDecisionRef!))
      : null;
    if (!approvedDecision || approvedDecision.kind !== 'human_decision' || approvedDecision.status !== 'APPROVED') {
      let reqId: string | undefined;
      if (input.autoRequestHuman) {
        const req = requestHumanDecision(root, {
          affectedWorkOrders: affected,
          reason: escalationTouchesGovernance ? 'governance_boundary_change' : 'tier3_authority_required',
          summary: safeSummary,
          options: ['Approve proposed ruling', 'Reject and revise direction'],
          now,
        });
        reqId = req.id;
      }
      throw new HumanDecisionRequiredError(
        `Ruling requires Tier 3 human approval (no approved human_decision supplied).${reqId ? ` Created request ${reqId}.` : ''}`,
        escalationTouchesGovernance ? 'governance_boundary_change' : 'tier3_authority_required',
        reqId,
      );
    }
  }

  // Pre-validate waiver coverage BEFORE mutating ruling/trigger/WO state when approveWaivedCandidate is requested.
  const prevalidatedWaivers = new Map<string, WaiverCoverageEvaluation>();
  if (input.approveWaivedCandidate === true) {
    if (authorityTier !== 'tier2_orchestrator') {
      throw new Error(`approveWaivedCandidate requires Tier 2 authority (got ${authorityTier}).`);
    }
    if (waivedFindings.length === 0) {
      throw new Error('approveWaivedCandidate requires at least one waivedFindings entry with an explicit findingId.');
    }
    const revIdSet = new Set((input.workOrderRevisions ?? []).map((r) => r.id));
    const cancelIdSet = new Set(cancelIds);
    const minBlockingSeverity = input.config?.minBlockingSeverity ?? 4;
    withStateDb(root, (db) => {
      for (const woId of affected) {
        if (revIdSet.has(woId) || cancelIdSet.has(woId)) continue;
        const wo = db.getWorkOrder(woId);
        if (!wo || wo.status === 'MERGED' || wo.status === 'CANCELLED') continue;
        const coverage = evaluateWaiverCoverageForCandidate(db, {
          workOrderId: woId,
          revision: wo.revision,
          waivedFindings,
          minBlockingSeverity,
        });
        if (!coverage.ok) {
          throw new Error(coverage.reason ?? `Waiver coverage check failed for "${woId}".`);
        }
        prevalidatedWaivers.set(woId, coverage);
      }
    });
  }

  const rulingId = makeProtoId('rule');
  const ruling: ProductRulingRecord = {
    id: rulingId,
    authorityTier,
    triggerKind: input.triggerKind,
    triggerId: input.triggerId ?? null,
    affectedWorkOrders: affected,
    decisionSummary: safeSummary,
    rationale: safeRationale,
    criteriaUpdates,
    humanDecisionRef: input.humanDecisionRef ?? null,
    createdAt: now,
  };

  const triggerHeldIds = new Set<string>();
  const cancelledWorkOrders = cancelIds;
  const revisedWorkOrders: WorkOrderRecord[] = [];
  // Publish projections only after every revision succeeds. Restore prior files on write or commit failure.
  const pendingMirrors: ActiveTaskStatus[] = [];
  const pending = new Map<string, string>();
  const originals = new Map<string, string | null>();
  const project: typeof materializeWorkOrderSpec = (repo, wo, rulings) => {
    const rel = workOrderSpecPath(repo, wo.id);
    pending.set(wo.id, renderWorkOrderSpec(wo, rulings));
    return rel;
  };
  const cancelledStagedWarnings: string[] = [];
  const preservedStagedWorkOrders: string[] = [];
  const retryableBatchIds: string[] = [];

  function settleInTx(db: StateDbHandle): void {
    if (cancelledWorkOrders.length > 0) {
      const byBatch = new Map<string, string[]>();
      const allItems = db.listOrchestratorItems({ includeTerminal: true });
      for (const cid of cancelledWorkOrders) {
        const it = db.getOrchestratorItemBySlug(cid);
        if (!it?.integrationBatchId) continue;
        const b = db.getIntegrationBatch(it.integrationBatchId);
        if (!b || b.stagingBranch === null || b.status === 'PROMOTED' || b.status === 'DISCARDED') continue;
        if (!readEverStagedSlugsInTx(db, b.batchId).includes(cid)) continue;
        const hasOtherActive = allItems.some(
          (m) => m.integrationBatchId === b.batchId && m.slug !== cid && m.stage !== 'DISCARDED',
        );
        if (!hasOtherActive) continue;
        const list = byBatch.get(b.batchId);
        if (list) list.push(cid);
        else byBatch.set(b.batchId, [cid]);
      }
      for (const [batchId, slugs] of byBatch.entries()) {
        cancelledStagedWarnings.push(
          `Integration batch "${batchId}" still holds staged commits from cancelled task(s): ${uniqueSorted(slugs).join(', ')}. Discard and re-run the batch before promotion so the staging diff matches active WorkOrders.`,
        );
      }
    }

    // Phase 1: Transition any non-revised, non-cancelled affected WorkOrder back to ACTIVE with the rulingRef
    // (or preserve it as APPROVED/STAGED when resolving a batch integration failure alert without revising it).
    // Phase 2: Recompute baselineHash for all non-preserved affected WorkOrders against the final settled state so
    // sibling statuses match `getEvaluationBaseline` deterministically with zero order dependency.
    const revisedSet = new Set(revisedWorkOrders.map((w) => w.id));
    const cancelledSet = new Set(cancelledWorkOrders);
    const updatedBaselines = new Map<string, { revision: number; baselineHash: string }>();
    const releasedSiblingIds = new Set<string>();
    const affectedSet = new Set(affected);
    const targetPreserveBatch = preserveBatchId ? db.getIntegrationBatch(preserveBatchId) : null;
    const preserveEverStaged = targetPreserveBatch ? new Set(readEverStagedSlugsInTx(db, targetPreserveBatch.batchId)) : null;
    const canPreserveInBatch = Boolean(
      targetPreserveBatch
      && targetPreserveBatch.stagingBranch !== null
      && targetPreserveBatch.status !== 'PROMOTED'
      && targetPreserveBatch.status !== 'DISCARDED'
      && input.requestZeroContextReview !== true
      && input.approveWaivedCandidate !== true,
    );
    const shouldPreserveStagedInTx = (wo: WorkOrderRecord): boolean => {
      if (!canPreserveInBatch || !targetPreserveBatch || !preserveEverStaged) return false;
      if (revisedSet.has(wo.id) || cancelledSet.has(wo.id)) return false;
      const existingItem = db.getOrchestratorItemBySlug(wo.id);
      if (!existingItem || existingItem.integrationBatchId !== targetPreserveBatch.batchId) return false;
      if (existingItem.stage !== 'STAGED' && existingItem.stage !== 'BLOCKED') return false;
      const wasStaged = targetPreserveBatch.stagedSlugs.includes(wo.id) || preserveEverStaged.has(wo.id);
      if (!wasStaged) return false;
      if (findOpenBlockingAlertsInTx(db, wo).length > 0) return false;
      if (db.listProtocolMessages({ kind: 'scope_escalation', workOrderId: wo.id, status: 'OPEN' }).length > 0) return false;
      return true;
    };

    const preservedSet = new Set<string>();
    const restoredBatchSlugs = new Map<string, Set<string>>();
    for (const woId of affected) {
      if (revisedSet.has(woId) || cancelledSet.has(woId)) continue;
      const wo = db.getWorkOrder(woId);
      if (!wo || wo.status === 'MERGED' || wo.status === 'CANCELLED') continue;
      if (directProductHoldInTx(db, woId)) {
        db.upsertWorkOrder({ ...wo, status: 'PAUSED', rulingRef: rulingId, updatedAt: now });
      } else if (shouldPreserveStagedInTx(wo) && targetPreserveBatch) {
        preservedSet.add(woId);
        const set = restoredBatchSlugs.get(targetPreserveBatch.batchId);
        if (set) set.add(woId);
        else restoredBatchSlugs.set(targetPreserveBatch.batchId, new Set([woId]));
        db.upsertWorkOrder({ ...wo, status: 'APPROVED', rulingRef: rulingId, updatedAt: now });
      } else {
        db.upsertWorkOrder({ ...wo, status: 'ACTIVE', rulingRef: rulingId, updatedAt: now });
      }
    }
    const allCandidatePauseIds = uniqueSorted([
      ...triggerHeldIds,
      ...db.listWorkOrders()
        .filter((w) => w.status === 'PAUSED' || w.status === 'BLOCKED_ON_RULING')
        .map((w) => w.id),
    ]);
    for (const woId of allCandidatePauseIds) {
      if (affectedSet.has(woId) || revisedSet.has(woId) || cancelledSet.has(woId)) continue;
      const wo = db.getWorkOrder(woId);
      if (!wo || (wo.status !== 'PAUSED' && wo.status !== 'BLOCKED_ON_RULING')) continue;
      if (findOpenBlockingAlertsInTx(db, wo).length > 0) continue;
      const openEsc = db.listProtocolMessages({ kind: 'scope_escalation', workOrderId: woId, status: 'OPEN' });
      if (openEsc.length > 0) continue;
      if (shouldPreserveStagedInTx(wo) && targetPreserveBatch) {
        preservedSet.add(woId);
        const set = restoredBatchSlugs.get(targetPreserveBatch.batchId);
        if (set) set.add(woId);
        else restoredBatchSlugs.set(targetPreserveBatch.batchId, new Set([woId]));
        db.upsertWorkOrder({ ...wo, status: 'APPROVED', rulingRef: rulingId, updatedAt: now });
      } else {
        db.upsertWorkOrder({ ...wo, status: 'ACTIVE', rulingRef: rulingId, updatedAt: now });
      }
      releasedSiblingIds.add(woId);
    }
    const settledWorkOrders = db.listWorkOrders({ includeTerminal: true });
    const rulings = db.listProductRulings();
    for (const woId of uniqueSorted([...affected, ...revisedSet, ...releasedSiblingIds])) {
      if (cancelledSet.has(woId)) continue;
      const wo = db.getWorkOrder(woId);
      if (!wo || wo.status === 'MERGED' || wo.status === 'CANCELLED') continue;
      if (preservedSet.has(woId)) {
        const existingItem = db.getOrchestratorItemBySlug(woId);
        if (existingItem) {
          db.upsertOrchestratorItem({
            ...existingItem,
            stage: 'STAGED',
            activeSessionId: null,
            blockedReason: null,
            updatedAt: now,
          });
        }
        preservedStagedWorkOrders.push(woId);
        continue;
      }
      const updatedWo = requeueRevisedOrderInTx(db, root, wo, settledWorkOrders, rulings, now, input.config,
        undefined, { project, pendingMirrors });
      const index = revisedWorkOrders.findIndex(rev => rev.id === woId);
      if (index >= 0) revisedWorkOrders[index] = updatedWo;
      updatedBaselines.set(woId, { revision: updatedWo.revision, baselineHash: updatedWo.baselineHash });
    }
    if (restoredBatchSlugs.size > 0) {
      const allBatchItems = db.listOrchestratorItems({ includeTerminal: true });
      for (const [batchId, slugSet] of restoredBatchSlugs.entries()) {
        const b = db.getIntegrationBatch(batchId);
        if (!b || b.status === 'PROMOTED' || b.status === 'DISCARDED') continue;
        const mergedStaged = uniqueSorted([...b.stagedSlugs, ...slugSet]);
        const nonTerminalMembers = allBatchItems.filter(
          (m) => m.integrationBatchId === batchId && m.stage !== 'DISCARDED' && m.stage !== 'MERGED',
        );
        const allMembersStaged = nonTerminalMembers.length > 0 && nonTerminalMembers.every((m) => m.stage === 'STAGED');
        if (allMembersStaged) {
          db.upsertIntegrationBatch({
            ...b,
            stagedSlugs: mergedStaged,
            status: b.status === 'READY_TO_PROMOTE' ? 'READY_TO_PROMOTE' : 'FAILED',
            triageAttempts: 0,
            updatedAt: now,
          });
          retryableBatchIds.push(batchId);
        } else {
          db.upsertIntegrationBatch({
            ...b,
            stagedSlugs: mergedStaged,
            status: 'STAGING',
            failureReason: null,
            triageAttempts: 0,
            updatedAt: now,
          });
        }
      }
    }
    if (
      targetPreserveBatch
      && targetPreserveBatch.stagingBranch === null
      && targetPreserveBatch.stagedSlugs.length > 0
      && (targetPreserveBatch.status === 'FAILED' || targetPreserveBatch.status === 'READY_TO_PROMOTE')
    ) {
      const streamingMembers = db.listOrchestratorItems({ includeTerminal: true }).filter(
        (m) => m.integrationBatchId === targetPreserveBatch.batchId && m.stage !== 'DISCARDED',
      );
      if (streamingMembers.length > 0 && streamingMembers.every((m) => m.stage === 'MERGED')) {
        db.upsertIntegrationBatch({
          ...targetPreserveBatch,
          triageAttempts: 0,
          updatedAt: now,
        });
        if (!retryableBatchIds.includes(targetPreserveBatch.batchId)) {
          retryableBatchIds.push(targetPreserveBatch.batchId);
        }
      }
    }

    if (input.approveWaivedCandidate === true && authorityTier === 'tier2_orchestrator' && waivedFindings.length > 0) {
      for (const woId of affected) {
        if (revisedSet.has(woId) || cancelledSet.has(woId)) continue;
        const base = updatedBaselines.get(woId);
        const coverage = prevalidatedWaivers.get(woId);
        if (!base || !coverage?.ok || !coverage.headSha) continue;
        const wo = db.getWorkOrder(woId);
        if (wo?.status === 'ACTIVE' && !findOpenBlockingAlertsInTx(db, wo).length) {
          const candidateChangedFiles = listChangedFilesForCandidateBestEffort(root, woId);
          recordQualityVerdictInTx(db, root, {
            workOrderId: woId,
            revision: base.revision,
            baselineHash: base.baselineHash,
            headSha: coverage.headSha,
            ...(candidateChangedFiles.length > 0 ? { changedFiles: candidateChangedFiles } : {}),
            waivedFindingIds: coverage.coveredWaivedIds,
            summary: `Approved under Tier 2 Coordinator ruling ${rulingId} (waived all ${coverage.coveredWaivedIds.length} blocking finding(s): ${coverage.coveredWaivedIds.join(', ')}): ${safeSummary}`,
            now,
          });
        }
      }
    }
  }

  withStateDb(root, db => {
    try {
      db.runInTransaction(() => {
        db.insertProductRuling(ruling);
        if (input.triggerId) {
          const trig = db.getProtocolMessage(input.triggerId);
          if (trig && trig.status === 'OPEN') {
            if (SAFE_SLUG_PATTERN.test(trig.workOrderId)) triggerHeldIds.add(trig.workOrderId);
            const trigPayload = parseJsonPayload<{ affectedWorkOrders?: unknown }>(trig.payloadJson, {});
            if (Array.isArray(trigPayload.affectedWorkOrders)) {
              for (const rawId of trigPayload.affectedWorkOrders) {
                if (typeof rawId === 'string' && SAFE_SLUG_PATTERN.test(rawId.trim())) {
                  triggerHeldIds.add(rawId.trim());
                }
              }
            }
            db.upsertProtocolMessage({ ...trig, status: 'RESOLVED', updatedAt: now });
          }
        }
        for (const cid of cancelledWorkOrders) {
          cancelInTx(db, cid, `Cancelled by ruling ${rulingId}: ${safeSummary}`, now);
        }
        for (const rev of revisions) {
          const res = issueInTx(db, root, {
            ...rev, rulingRef: rulingId, affectedWorkOrders: affected, now,
            ...(input.config ? { config: input.config } : {}),
          }, project, pendingMirrors);
          revisedWorkOrders.push(res.workOrder);
        }
        settleInTx(db);
        for (const [id, content] of pending) {
          const file = path.join(root, workOrderSpecPath(root, id));
          const original = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
          if (original === content) continue;
          originals.set(id, original);
          writeFileAtomic(file, content);
        }
      });
    } catch (error) {
      // A failed write/COMMIT rolls SQLite back. Attempt every file even if one restore fails.
      const failures: unknown[] = [];
      for (const [id, content] of originals) {
        try {
          const file = path.join(root, workOrderSpecPath(root, id));
          if (content === null) fs.rmSync(file, { force: true });
          else if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== content) writeFileAtomic(file, content);
        } catch (restoreError) { failures.push(restoreError); }
      }
      if (failures.length) throw new AggregateError([error, ...failures], 'Ruling rolled back but WorkOrder file restoration failed.');
      throw error;
    }
  });
  for (const status of pendingMirrors) {
    try { syncTaskStatusMirrorIfPresent(root, status); } catch { /* best-effort mirror sync */ }
  }
  for (const cid of cancelledWorkOrders) removeTaskStatusMirror(root, cid);

  return {
    ruling,
    revisedWorkOrders,
    cancelledWorkOrders,
    resolvedTriggerId: input.triggerId ?? null,
    ...(preservedStagedWorkOrders.length > 0 ? { preservedStagedWorkOrders: uniqueSorted(preservedStagedWorkOrders) } : {}),
    ...(retryableBatchIds.length > 0 ? { retryableBatchIds: uniqueSorted(retryableBatchIds) } : {}),
    ...(cancelledStagedWarnings.length > 0 ? { cancelledStagedWarnings } : {}),
  };
}

/** Returns all OPEN product quality alerts and scope escalations affecting a WorkOrder. */
export function getOpenAlertsAndEscalationsForWorkOrder(
  repoRoot: string,
  workOrderId: string,
): { alerts: ProtocolMessageRecord[]; escalations: ProtocolMessageRecord[] } {
  const root = normalizeWinPath(repoRoot);
  if (!SAFE_SLUG_PATTERN.test(workOrderId)) return { alerts: [], escalations: [] };
  return withStateDb(root, (db) => {
    const wo = db.getWorkOrder(workOrderId);
    const alerts = wo ? findOpenBlockingAlertsInTx(db, wo) : [];
    const escalations = db.listProtocolMessages({ kind: 'scope_escalation', workOrderId, status: 'OPEN' });
    return { alerts, escalations };
  });
}

export function findOpenBlockingAlertsInTx(db: StateDbHandle, wo: WorkOrderRecord): ProtocolMessageRecord[] {
  const openAlerts = db.listProtocolMessages({ kind: 'product_quality_alert', status: 'OPEN' });
  if (!openAlerts.length) return [];
  const dependencies = new Set<string>();
  const pending = [...wo.dependsOn];
  while (pending.length) {
    const id = pending.pop()!;
    if (dependencies.has(id)) continue;
    dependencies.add(id);
    pending.push(...(db.getWorkOrder(id)?.dependsOn ?? []));
  }
  return openAlerts.filter(a => {
    if (retiredOnly(db, a)) return false;
    const scope = messageScope(a);
    if (!scope) {
      // Legacy domain-only records have no reliable file boundary.
      const p = parseJsonPayload<{ affectedDomains?: unknown; affectedWorkOrders?: unknown }>(a.payloadJson, {});
      return a.workOrderId === wo.id || (Array.isArray(p?.affectedWorkOrders) && p.affectedWorkOrders.includes(wo.id))
        || !Array.isArray(p?.affectedDomains) || p.affectedDomains.some(d => wo.domainIds.includes(d));
    }
    if (scope.ids.includes(wo.id)) return true;
    const sharedDomain = scope.domains.some(d => wo.domainIds.includes(d));
    const owners = scope.ids.map(id => db.getWorkOrder(id));
    if (sharedDomain && (scope.batch || scope.domains.some(d =>
      wo.domainIds.includes(d) && !owners.some(owner => owner?.domainIds.includes(d))))) return true;
    return owners.some((owner, i) => {
      if (dependencies.has(scope.ids[i]!)) return true;
      if (!owner) return sharedDomain;
      if (owner.dependsOn.includes(wo.id) || hasSharedContract(wo.publicContracts, owner.publicContracts)) return true;
      if (!owner.physicalScopeGlobs.length || !wo.physicalScopeGlobs.length) return sharedDomain;
      return scopeGlobsConflict(owner.physicalScopeGlobs, wo.physicalScopeGlobs, []).conflicts;
    });
  });
}

interface BlockingFindingRef {
  id: string;
  severity: number;
  summary: string;
  filePath?: string;
}

function collectCandidateBlockingFindingsInTx(
  db: StateDbHandle,
  workOrderId: string,
  revision: number,
  headSha: string,
  minBlockingSeverity: number,
): BlockingFindingRef[] {
  const byId = new Map<string, BlockingFindingRef>();
  const feedbacks = db.listProtocolMessages({ kind: 'code_review_feedback', workOrderId })
    .filter((m) => m.revision === revision && m.status !== 'SUPERSEDED' && m.headSha === headSha);
  const latestFb = feedbacks[0];
  if (latestFb) {
    const payload = parseJsonPayload<{ findings?: Array<{ id?: string; severity?: number; summary?: string; filePath?: string }> }>(latestFb.payloadJson, {});
    for (const f of payload.findings ?? []) {
      const sev = Number(f.severity ?? 0);
      const fid = typeof f.id === 'string' ? f.id.trim() : '';
      if (fid && sev >= minBlockingSeverity) {
        byId.set(fid, {
          id: fid,
          severity: sev,
          summary: typeof f.summary === 'string' ? f.summary : '',
          ...(typeof f.filePath === 'string' ? { filePath: f.filePath } : {}),
        });
      }
    }
  }
  if (byId.size === 0) {
    const trialRow = db.getTrialRecord(workOrderId);
    if (trialRow && trialRow.trial.candidateCommitSha === headSha && !trialRow.trial.canMerge) {
      for (const ev of trialRow.trial.evaluatorResults ?? []) {
        if (ev.status !== 'COMPLETED' || !ev.audit?.findings?.length) continue;
        for (const f of ev.audit.findings) {
          const fid = f.id?.trim() ?? '';
          if (fid && f.severity >= minBlockingSeverity) {
            byId.set(fid, { id: fid, severity: f.severity, summary: f.summary, filePath: f.filePath });
          }
        }
      }
    }
  }
  return [...byId.values()];
}

function collectPreviouslyWaivedFindingIdsInTx(
  db: StateDbHandle,
  workOrderId: string,
  revision: number,
  headSha: string,
): Set<string> {
  const waived = new Set<string>();
  const verdicts = db.listProtocolMessages({ kind: 'review_result', workOrderId });
  for (const v of verdicts) {
    if (v.revision !== revision || v.headSha !== headSha) continue;
    const p = parseJsonPayload<{ waivedFindingIds?: string[] }>(v.payloadJson, {});
    for (const id of p.waivedFindingIds ?? []) {
      if (typeof id === 'string' && id.trim()) waived.add(id.trim());
    }
  }
  return waived;
}

export interface WaiverCoverageEvaluation {
  ok: boolean;
  headSha: string | null;
  blockingFindings: BlockingFindingRef[];
  unknownWaivedIds: string[];
  remainingBlocking: BlockingFindingRef[];
  coveredWaivedIds: string[];
  reason?: string;
}

/** Validates that a Tier 2 waiver set explicitly covers every blocking finding on the active candidate. */
export function evaluateWaiverCoverageForCandidate(
  db: StateDbHandle,
  params: {
    workOrderId: string;
    revision: number;
    waivedFindings: readonly WaivedFindingInput[];
    minBlockingSeverity?: number;
  },
): WaiverCoverageEvaluation {
  const minSev = params.minBlockingSeverity ?? 4;
  const fbHead = db.listProtocolMessages({ kind: 'code_review_feedback', workOrderId: params.workOrderId })
    .find((m) => m.revision === params.revision && m.status !== 'SUPERSEDED' && Boolean(m.headSha))?.headSha ?? null;
  const trialRow = db.getTrialRecord(params.workOrderId);
  const trialHead = trialRow && !trialRow.trial.canMerge ? (trialRow.trial.candidateCommitSha || null) : null;
  const headSha = fbHead ?? trialHead;
  if (!headSha) {
    return {
      ok: false,
      headSha: null,
      blockingFindings: [],
      unknownWaivedIds: [],
      remainingBlocking: [],
      coveredWaivedIds: [],
      reason: `No reviewed candidate with blocking findings found for "${params.workOrderId}" (v${params.revision}).`,
    };
  }
  const missingId = params.waivedFindings.some((w) => !w.findingId?.trim());
  if (missingId) {
    return {
      ok: false,
      headSha,
      blockingFindings: [],
      unknownWaivedIds: [],
      remainingBlocking: [],
      coveredWaivedIds: [],
      reason: `Each waivedFindings entry must specify an exact findingId when approveWaivedCandidate is true.`,
    };
  }
  const blockingFindings = collectCandidateBlockingFindingsInTx(db, params.workOrderId, params.revision, headSha, minSev);
  if (blockingFindings.length === 0) {
    return {
      ok: false,
      headSha,
      blockingFindings: [],
      unknownWaivedIds: [],
      remainingBlocking: [],
      coveredWaivedIds: [],
      reason: `No blocking findings (severity >= L${minSev}) recorded on candidate ${headSha.slice(0, 7)} for "${params.workOrderId}" (v${params.revision}).`,
    };
  }
  const blockingIdSet = new Set(blockingFindings.map((f) => f.id));
  const requestedIds = [...new Set(params.waivedFindings.map((w) => w.findingId!.trim()))];
  const unknownWaivedIds = requestedIds.filter((id) => !blockingIdSet.has(id));
  if (unknownWaivedIds.length > 0) {
    return {
      ok: false,
      headSha,
      blockingFindings,
      unknownWaivedIds,
      remainingBlocking: blockingFindings,
      coveredWaivedIds: [],
      reason: `Cannot waive unknown or non-matching findingId(s) on "${params.workOrderId}" (${headSha.slice(0, 7)}): ${unknownWaivedIds.join(', ')}.`,
    };
  }
  const priorWaived = collectPreviouslyWaivedFindingIdsInTx(db, params.workOrderId, params.revision, headSha);
  const allWaivedIds = new Set<string>([...priorWaived, ...requestedIds]);
  const remainingBlocking = blockingFindings.filter((f) => !allWaivedIds.has(f.id));
  if (remainingBlocking.length > 0) {
    const desc = remainingBlocking.map((f) => `${f.id} (L${f.severity})`).join(', ');
    return {
      ok: false,
      headSha,
      blockingFindings,
      unknownWaivedIds: [],
      remainingBlocking,
      coveredWaivedIds: [...allWaivedIds],
      reason: `Cannot approve waived candidate "${params.workOrderId}" (${headSha.slice(0, 7)}): unresolved blocking finding(s) remain: ${desc}.`,
    };
  }
  return {
    ok: true,
    headSha,
    blockingFindings,
    unknownWaivedIds: [],
    remainingBlocking: [],
    coveredWaivedIds: [...allWaivedIds].sort(),
  };
}

/** Returns true when a `[ZERO_CONTEXT_REVIEW_REQUESTED]` ruling is newer than the latest zero-context trial. */
export function hasPendingZeroContextReviewRequest(
  repoRoot: string,
  workOrderId: string,
): boolean {
  const root = normalizeWinPath(repoRoot);
  if (!SAFE_SLUG_PATTERN.test(workOrderId)) return false;
  return withStateDb(root, (db) => {
    const rulings = db.listProductRulings();
    const latestReq = rulings.find((r) =>
      r.affectedWorkOrders.includes(workOrderId)
      && r.criteriaUpdates.some((cu) => cu.includes('[ZERO_CONTEXT_REVIEW_REQUESTED]')),
    );
    if (!latestReq) return false;
    const trialRow = db.getTrialRecord(workOrderId);
    if (!trialRow || trialRow.trial.zeroContext !== true) return true;
    const reqMs = Date.parse(latestReq.createdAt);
    const trialMs = Date.parse(trialRow.updatedAt);
    if (Number.isFinite(reqMs) && Number.isFinite(trialMs)) return reqMs > trialMs;
    return latestReq.createdAt > trialRow.updatedAt;
  });
}

function listChangedFilesForCandidateBestEffort(repoRoot: string, workOrderId: string): string[] {
  const root = normalizeWinPath(repoRoot);
  const wtPath = path.join(root, '.crucible-runtime', 'worktrees', workOrderId);
  if (!fs.existsSync(path.join(wtPath, '.git'))) return [];
  try {
    const raw = execFileSync('git', ['-c', 'core.quotepath=false', 'diff', '--no-renames', '--name-only', 'main..HEAD'], {
      cwd: wtPath,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return raw ? raw.split(/\r?\n/).map((l) => l.trim().replace(/\\/g, '/')).filter(Boolean) : [];
  } catch {
    return [];
  }
}

export interface RecordQualityVerdictInput {
  workOrderId: string;
  revision: number;
  baselineHash: string;
  headSha: string;
  receiptHash?: string;
  changedFiles?: readonly string[];
  waivedFindingIds?: readonly string[];
  summary: string;
  advisoryNotes?: readonly string[];
  now?: string;
}

/** C8 (Q -> M & O): Records APPROVED QualityVerdict pinned to (revision, baselineHash, headSha); routes governance touches to C1. */
export function recordQualityVerdict(
  repoRoot: string,
  input: RecordQualityVerdictInput,
): { verdict: ProtocolMessageRecord; workOrder: WorkOrderRecord; humanRequest?: ProtocolMessageRecord } {
  const root = normalizeWinPath(repoRoot);
  return withStateDb(root, db => db.runInTransaction(() => recordQualityVerdictInTx(db, root, input)));
}

/** Reconcile a blind panel's prior count warning and its new verdict atomically.
 * A normal verdict (including a coordinator waiver) has no such authority. */
export function recordRecheckedVerdict(
  repoRoot: string, input: RecordQualityVerdictInput, reviewedAlertIds: readonly string[],
): ReturnType<typeof recordQualityVerdict> {
  const root = normalizeWinPath(repoRoot);
  return withStateDb(root, db => db.runInTransaction(() => {
    const wo = db.getWorkOrder(input.workOrderId);
    const now = input.now ?? new Date().toISOString();
    const record = () => recordQualityVerdictInTx(db, root, input);
    if (!wo || wo.status !== 'PAUSED' || !input.receiptHash || input.waivedFindingIds?.length
        || !input.changedFiles?.length || !input.headSha || wo.revision !== input.revision
        || wo.baselineHash !== input.baselineHash) return record();
    const alerts = findOpenBlockingAlertsInTx(db, wo);
    const paths = resolveProjectPaths(root);
    if (!alerts.length || alerts.length !== reviewedAlertIds.length
        || input.changedFiles.some(f => isTier3ProtectedPath(f, paths))
        || db.listProtocolMessages({ workOrderId: wo.id, kind: 'scope_escalation', status: 'OPEN' }).length
        || db.listProtocolMessages({ kind: 'human_decision_request' }).some(request => {
          if (request.status !== 'OPEN' && request.status !== 'REJECTED') return false;
          const body = parseJsonPayload<{ affectedWorkOrders?: string[] }>(request.payloadJson, {});
          return request.workOrderId === wo.id || body.affectedWorkOrders?.includes(wo.id);
        })) return record();

    for (const alert of alerts) {
      const payload = parseJsonPayload<Record<string, unknown>>(alert.payloadJson, {});
      const ref = payload['findingCountFeedbackId'];
      const feedback = typeof ref === 'string' ? db.getProtocolMessage(ref) : null;
      const affected = payload['affectedWorkOrders'];
      if (!reviewedAlertIds.includes(alert.id) || alert.workOrderId !== wo.id
          || alert.revision !== wo.revision || alert.baselineHash !== wo.baselineHash
          || !alert.headSha || alert.headSha === input.headSha || payload['category'] !== 'non-convergence'
          || payload['integrationBatchId'] || !Array.isArray(affected) || affected.length !== 1 || affected[0] !== wo.id
          || feedback?.kind !== 'code_review_feedback' || feedback.status !== 'OPEN'
          || feedback.workOrderId !== wo.id || feedback.headSha !== alert.headSha
          || feedback.revision !== wo.revision || feedback.baselineHash !== wo.baselineHash) return record();
    }
    for (const alert of alerts) {
      db.upsertProtocolMessage({ ...alert, status: 'SUPERSEDED', updatedAt: now });
    }
    db.upsertWorkOrder({ ...wo, status: 'ACTIVE', updatedAt: now });
    const result = record();
    db.appendTaskEvent({ slug: wo.id, eventType: 'finding_count_superseded',
      detail: JSON.stringify({ alerts: reviewedAlertIds, verdict: result.verdict.id }), timestamp: now });
    return result;
  }));
}

function recordQualityVerdictInTx(db: StateDbHandle, root: string, input: RecordQualityVerdictInput): ReturnType<typeof recordQualityVerdict> {
  const id = assertSafeSlug(input.workOrderId, 'workOrderId');
  const now = input.now ?? new Date().toISOString();
  const safeSummary = sanitizeTextForOrchestrator(input.summary);
  const projectPaths = resolveProjectPaths(root);
  const touchesGovernance = (input.changedFiles ?? []).some((f) => isTier3ProtectedPath(f, projectPaths));

  const wo = db.getWorkOrder(id);
  if (!wo) throw new Error(`WorkOrder not found: "${id}".`);
  if (wo.revision !== input.revision) {
    throw new Error(`Stale QualityVerdict rejected for "${id}": v${input.revision} != current v${wo.revision}.`);
  }
  if (wo.baselineHash !== input.baselineHash) {
    throw new Error(`Stale QualityVerdict rejected for "${id}": baselineHash mismatch.`);
  }
  const openAlerts = findOpenBlockingAlertsInTx(db, wo);
  if (openAlerts.length > 0) {
    throw new Error(`Cannot record APPROVED verdict for "${id}": open ProductQualityAlert(s) [${openAlerts.map((a) => a.id).join(', ')}].`);
  }
  if (wo.status === 'PAUSED' || wo.status === 'BLOCKED_ON_RULING' || wo.status === 'CANCELLED' || wo.status === 'MERGED') {
    throw new Error(`Cannot record APPROVED verdict for "${id}": status is "${wo.status}".`);
  }

  const verdict: ProtocolMessageRecord = {
    id: makeProtoId('verd'),
    kind: 'review_result',
    workOrderId: id,
    revision: wo.revision,
    baselineHash: wo.baselineHash,
    headSha: input.headSha,
    status: 'APPROVED',
    payloadJson: JSON.stringify({
      verdict: 'APPROVED',
      receiptHash: input.receiptHash ?? '',
      summary: safeSummary,
      advisoryNotes: (input.advisoryNotes ?? []).map((n) => sanitizeTextForOrchestrator(n)).filter(Boolean),
      touchesGovernance,
      ...(input.waivedFindingIds?.length ? { waivedFindingIds: uniqueSorted(input.waivedFindingIds) } : {}),
    }),
    createdAt: now,
    updatedAt: now,
  };
  supersedeMessagesInTx(db, id, ['review_result'], -1, null, now);
  db.upsertProtocolMessage(verdict);
  saveProgress(db, wo, { id: verdict.id, workOrderId: id, at: now, stage: 'review', outcome: 'pass', summary: safeSummary });

  const nextStatus: WorkOrderStatus = touchesGovernance ? 'AWAITING_HUMAN_APPROVAL' : 'APPROVED';
  const updatedWo: WorkOrderRecord = { ...wo, status: nextStatus, updatedAt: now };
  db.upsertWorkOrder(updatedWo);

  let humanRequest: ProtocolMessageRecord | undefined;
  if (touchesGovernance) {
    humanRequest = {
      id: makeProtoId('hreq'),
      kind: 'human_decision_request',
      workOrderId: id,
      revision: wo.revision,
      baselineHash: wo.baselineHash,
      headSha: input.headSha,
      status: 'OPEN',
      payloadJson: JSON.stringify({
        reason: 'governance_path_change',
        summary: `WorkOrder "${id}" modifies governance-protected paths and requires human approval before merge.`,
        options: ['Approve merge', 'Reject and revise'],
        affectedWorkOrders: [id],
      }),
      createdAt: now,
      updatedAt: now,
    };
    humanRequest = relayViaPdm(db, humanRequest);
  }

  const item = db.getOrchestratorItemBySlug(id);
  if (item && item.stage !== 'MERGED' && item.stage !== 'DISCARDED') {
    const manualGate = touchesGovernance || item.gatePolicy.mergeApproval === 'manual';
    db.upsertOrchestratorItem({
      ...item,
      stage: manualGate ? 'AWAITING_MERGE_APPROVAL' : 'MERGE_QUEUED',
      blockedReason: touchesGovernance ? 'Governance change awaiting Tier 3 human approval' : null,
      updatedAt: now,
    });
  }
  return { verdict, workOrder: updatedWo, ...(humanRequest ? { humanRequest } : {}) };
}

export interface IntegrationEligibilityResult {
  eligible: boolean;
  status: 'READY' | 'AWAITING_HUMAN_APPROVAL' | 'BLOCKED';
  reasons: string[];
  workOrder?: WorkOrderRecord;
  verdict?: ProtocolMessageRecord;
}

/** C9 Pre-Check (M): Enforces unified integration eligibility invariants before merging a WorkOrder. */
export function evaluateIntegrationEligibility(
  repoRoot: string,
  params: {
    workOrderId: string;
    candidateSha: string;
    changedFiles?: readonly string[];
    expectedOwnerChatId?: string | null;
    targetBranch?: string | null;
    minBlockingSeverity?: SeverityLevel;
    allowDisjointRebase?: boolean;
  },
): IntegrationEligibilityResult {
  return withStateDb(normalizeWinPath(repoRoot), db => evaluateIntegrationEligibilityInTx(db, repoRoot, params));
}

export function evaluateIntegrationEligibilityInTx(
  db: StateDbHandle, repoRoot: string, params: Parameters<typeof evaluateIntegrationEligibility>[1],
  acceptedMainlineSha?: string,
): IntegrationEligibilityResult {
  const root = normalizeWinPath(repoRoot);
  const id = assertSafeSlug(params.workOrderId, 'workOrderId');
  const projectPaths = resolveProjectPaths(root);
  const touchesGovernance = (params.changedFiles ?? []).some((f) => isTier3ProtectedPath(f, projectPaths));
  const minBlockingSeverity = params.minBlockingSeverity ?? 4;

  const wo = db.getWorkOrder(id);
  if (!wo) return { eligible: false, status: 'BLOCKED', reasons: [`WorkOrder "${id}" not found.`] };
  const reasons: string[] = [];

  // 0. Chat ownership & target branch isolation
  const ownerSession = wo.sessionId?.trim() || null;
  const ownerChatSlug = ownerSession ? deriveChatWorktreeSlugLocal(ownerSession) : null;
  if (ownerSession && ownerChatSlug) {
    if (params.expectedOwnerChatId !== undefined && params.expectedOwnerChatId !== null && params.expectedOwnerChatId.trim() !== ownerSession) {
      reasons.push(`WorkOrder "${id}" belongs to chat session "${ownerSession}" (caller="${params.expectedOwnerChatId}").`);
    }
    if (params.targetBranch && !params.targetBranch.startsWith(`crucible/${ownerChatSlug}`) && !params.targetBranch.startsWith('crucible/stage-')) {
      reasons.push(`Chat-scoped WorkOrder "${id}" cannot auto-integrate into "${params.targetBranch}" (expected "crucible/${ownerChatSlug}").`);
    }
  }

  // 1. WorkOrder lifecycle status
  // A recorded, independently proven historical landing may have lost its terminal transition.
  // This exception is never supplied by live integration callers. All other gates still apply.
  const historical = acceptedMainlineSha && wo.status === 'ACTIVE' &&
    db.getTrialRecord(id)?.trial.mergedCommitSha === acceptedMainlineSha;
  if (!historical && wo.status !== 'APPROVED' && wo.status !== 'AWAITING_HUMAN_APPROVAL') {
    reasons.push(`WorkOrder status is "${wo.status}" (must be APPROVED).`);
  }

  // 2. Latest APPROVED QualityVerdict pinned to (revision, baselineHash, headSha)
  const latestVerdict = db.listProtocolMessages({ kind: 'review_result', workOrderId: id, status: 'APPROVED' })[0];
  if (!latestVerdict) {
    reasons.push('No APPROVED QualityVerdict found.');
  } else {
    if (latestVerdict.revision !== wo.revision) {
      reasons.push(`QualityVerdict revision v${latestVerdict.revision} does not match current v${wo.revision}.`);
    }
    if (latestVerdict.baselineHash !== wo.baselineHash) {
      reasons.push('QualityVerdict baselineHash is stale.');
    }
    if (!params.allowDisjointRebase && latestVerdict.headSha && latestVerdict.headSha !== params.candidateSha) {
      reasons.push(`QualityVerdict headSha (${latestVerdict.headSha.slice(0, 7)}) does not match candidateSha (${params.candidateSha.slice(0, 7)}).`);
    }
  }

  // 2b. Unresolved blocking findings check against trial / code_review_feedback (unless fully waived)
  const verdictPayload = latestVerdict
    ? parseJsonPayload<{ touchesGovernance?: boolean; waivedFindingIds?: string[] }>(latestVerdict.payloadJson, {})
    : {};
  const waivedIds = new Set((verdictPayload.waivedFindingIds ?? []).filter((x): x is string => typeof x === 'string' && x.trim().length > 0));
  const pinSha = latestVerdict?.headSha || params.candidateSha;
  if (latestVerdict && pinSha) {
    const blockingFindings = collectCandidateBlockingFindingsInTx(db, id, wo.revision, pinSha, minBlockingSeverity);
    const trialRow = db.getTrialRecord(id);
    const hasFreshPassingTrial = Boolean(
      trialRow
      && trialRow.trial.candidateCommitSha === pinSha
      && trialRow.trial.canMerge
      && !trialRow.trial.quickOnly
      && trialRow.trial.overallRecommendation === 'APPROVE',
    );
    if (blockingFindings.length > 0 && !hasFreshPassingTrial) {
      const remaining = blockingFindings.filter((f) => !waivedIds.has(f.id));
      if (remaining.length > 0) {
        reasons.push(`Unresolved blocking finding(s) remain on ${pinSha.slice(0, 7)}: ${remaining.map((f) => `${f.id} (L${f.severity})`).join(', ')}.`);
      }
    }
  }

  // 3. No open ProductQualityAlert affecting this WorkOrder or its domains
  const openAlerts = findOpenBlockingAlertsInTx(db, wo);
  if (openAlerts.length > 0) {
    reasons.push(`Open ProductQualityAlert(s): ${openAlerts.map((a) => a.id).join(', ')}.`);
  }

  // 4. All dependencies MERGED (or STAGED within the same integration batch)
  const targetItem = db.getOrchestratorItemBySlug(id);
  for (const depId of wo.dependsOn) {
    const dep = db.getWorkOrder(depId);
    const depItem = db.getOrchestratorItemBySlug(depId);
    const sameBatchStaged = Boolean(
      targetItem?.integrationBatchId
      && depItem?.integrationBatchId
      && targetItem.integrationBatchId === depItem.integrationBatchId
      && depItem.stage === 'STAGED',
    );
    if (!sameBatchStaged && (!dep || dep.status !== 'MERGED')) {
      reasons.push(`Dependency "${depId}" is not MERGED (status=${dep?.status ?? 'MISSING'}).`);
    }
  }

  if (reasons.length > 0) {
    return { eligible: false, status: 'BLOCKED', reasons, workOrder: wo, ...(latestVerdict ? { verdict: latestVerdict } : {}) };
  }

  // 5. Tier 3 governance approval check
  if (touchesGovernance || verdictPayload.touchesGovernance || wo.status === 'AWAITING_HUMAN_APPROVAL') {
    const approvedHuman = db.listProtocolMessages({ kind: 'human_decision', workOrderId: id, status: 'APPROVED' })
      .some((d) => d.revision === wo.revision && (!d.headSha || d.headSha === params.candidateSha));
    if (!approvedHuman) {
      return {
        eligible: false,
        status: 'AWAITING_HUMAN_APPROVAL',
        reasons: ['Governance-protected change requires explicit Tier 3 human approval before merge.'],
        workOrder: wo,
        ...(latestVerdict ? { verdict: latestVerdict } : {}),
      };
    }
  }

  return {
    eligible: true,
    status: 'READY',
    reasons: [],
    workOrder: wo,
    ...(latestVerdict ? { verdict: latestVerdict } : {}),
  };
}

export type IntegrationOutcomeKind = 'MERGED' | 'AWAITING_HUMAN_APPROVAL' | 'REBASE_OR_VERIFY_FAILED' | 'ESCALATED_FAILED';

export interface RecordIntegrationOutcomeInput {
  workOrderId: string;
  outcome: IntegrationOutcomeKind;
  mergedCommitSha?: string;
  summary: string;
  now?: string;
}

/** C9 (M -> O & A): Persists integration outcome and transitions WorkOrder lifecycle accordingly. */
export function recordIntegrationOutcome(
  repoRoot: string,
  input: RecordIntegrationOutcomeInput,
): ProtocolMessageRecord {
  return withStateDb(normalizeWinPath(repoRoot), db => db.runInTransaction(() => recordIntegrationOutcomeInTx(db, input)));
}

export function recordIntegrationOutcomeInTx(db: StateDbHandle, input: RecordIntegrationOutcomeInput): ProtocolMessageRecord {
  const id = assertSafeSlug(input.workOrderId, 'workOrderId');
  const now = input.now ?? new Date().toISOString();
  const safeSummary = sanitizeTextForOrchestrator(input.summary);

  const wo = db.getWorkOrder(id);
  if (!wo) throw new Error(`WorkOrder not found: "${id}".`);
  const msg: ProtocolMessageRecord = {
    id: makeProtoId('int'),
    kind: 'integration_outcome',
    workOrderId: id,
    revision: wo.revision,
    baselineHash: wo.baselineHash,
    headSha: input.mergedCommitSha ?? null,
    status: input.outcome,
    payloadJson: JSON.stringify({
      outcome: input.outcome,
      summary: safeSummary,
      ...(input.mergedCommitSha ? { mergedCommitSha: input.mergedCommitSha } : {}),
    }),
    createdAt: now,
    updatedAt: now,
  };
  db.upsertProtocolMessage(msg);
  if (input.outcome === 'MERGED') {
    settleObsoleteGovernanceRequestsInTx(db, id, now);
    db.upsertWorkOrder({ ...wo, status: 'MERGED', updatedAt: now });
  } else if (input.outcome === 'AWAITING_HUMAN_APPROVAL') {
    db.upsertWorkOrder({ ...wo, status: 'AWAITING_HUMAN_APPROVAL', updatedAt: now });
  } else if (input.outcome === 'REBASE_OR_VERIFY_FAILED') {
    // Force re-verification / re-approval on the new post-rebase commit.
    db.upsertWorkOrder({ ...wo, status: 'ACTIVE', updatedAt: now });
    supersedeMessagesInTx(db, id, ['review_result'], -1, null, now);
  } else if (input.outcome === 'ESCALATED_FAILED') {
    db.upsertWorkOrder({ ...wo, status: 'PAUSED', updatedAt: now });
  }
  return msg;
}

export interface OrchestratorLogicalWorkOrderView {
  id: string;
  revision: number;
  title: string;
  purpose: string;
  acceptanceCriteria: string[];
  domainIds: string[];
  publicContracts: string[];
  dependsOn: string[];
  nonGoals: string[];
  attachmentIds: string[];
  status: WorkOrderStatus;
  queueStage?: OrchestratorItemRecord['stage'];
  queueBlockedReason?: string;
  rulingRef: string | null;
  complexity: TaskComplexity;
  workerProfile?: string | null;
  updatedAt: string;
}

export interface LogicalWorkerProfileView {
  id: string;
  provider: ProviderKind;
  model: string;
  startingEffort: string;
}

export interface LogicalChatWorktreeView {
  worktreeId: string;
  sessionId: string;
  provisioned: true;
  dirtyCount: number;
  aheadCount: number;
  behindMainCount: number;
  hasChanges: boolean;
  conflictCount: number;
}

function runGitSyncQuiet(cwd: string, args: readonly string[]): string | null {
  try {
    return execFileSync('git', [...args], {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

function resolveBaseRefSync(cwd: string): string | null {
  if (runGitSyncQuiet(cwd, ['show-ref', '--verify', '--quiet', 'refs/heads/main']) !== null) return 'main';
  if (runGitSyncQuiet(cwd, ['show-ref', '--verify', '--quiet', 'refs/heads/master']) !== null) return 'master';
  if (runGitSyncQuiet(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']) !== null) return 'HEAD';
  return null;
}

function parseNonEmptyLines(raw: string | null): string[] {
  if (!raw) return [];
  return raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function isIgnoredRuntimeDirtyPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/');
  return norm === '.crucible-runtime' || norm.startsWith('.crucible-runtime/');
}

/**
 * Lists provisioned chat session worktrees with strictly logical counts only.
 * Never exposes physical filesystem paths, branch names, or changed file names (Orchestrator Blindness).
 */
export function listLogicalChatWorktrees(repoRoot: string): LogicalChatWorktreeView[] {
  const root = normalizeWinPath(repoRoot);
  const worktreesDir = path.join(root, '.crucible-runtime', 'worktrees');
  let entries: fs.Dirent[];
  try {
    const dirStat = fs.lstatSync(worktreesDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return [];
    entries = fs.readdirSync(worktreesDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const results: LogicalChatWorktreeView[] = [];
  for (const entry of entries) {
    if (!entry.name.startsWith('chat-')) continue;
    const sessionId = entry.name.slice('chat-'.length);
    if (!sessionId) continue;
    const wtPath = path.join(worktreesDir, entry.name);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(wtPath);
    } catch {
      continue;
    }
    if (!st.isDirectory() || st.isSymbolicLink()) continue;
    if (!fs.existsSync(path.join(wtPath, '.git'))) continue;

    const baseRef = resolveBaseRefSync(wtPath);
    const porcelainRaw = runGitSyncQuiet(wtPath, ['-c', 'core.quotepath=false', 'status', '--porcelain']);
    const dirtyCount = parseNonEmptyLines(porcelainRaw).filter((line) => {
      const pathPart = line.slice(3).trim();
      const targetPath = pathPart.includes(' -> ') ? (pathPart.split(' -> ').at(-1) ?? pathPart) : pathPart;
      const unquoted = targetPath.replace(/^"|"$/g, '');
      return !isIgnoredRuntimeDirtyPath(unquoted);
    }).length;
    const aheadRaw = baseRef ? runGitSyncQuiet(wtPath, ['rev-list', '--count', `${baseRef}..HEAD`]) : null;
    const behindRaw = baseRef ? runGitSyncQuiet(wtPath, ['rev-list', '--count', `HEAD..${baseRef}`]) : null;
    const aheadNum = aheadRaw ? Number.parseInt(aheadRaw, 10) : 0;
    const behindNum = behindRaw ? Number.parseInt(behindRaw, 10) : 0;
    const aheadCount = Number.isFinite(aheadNum) && aheadNum >= 0 ? aheadNum : 0;
    const behindMainCount = Number.isFinite(behindNum) && behindNum >= 0 ? behindNum : 0;
    const conflictCount = parseNonEmptyLines(
      runGitSyncQuiet(wtPath, ['-c', 'core.quotepath=false', 'diff', '--name-only', '--diff-filter=U']),
    ).length;

    results.push({
      worktreeId: entry.name,
      sessionId,
      provisioned: true,
      dirtyCount,
      aheadCount,
      behindMainCount,
      hasChanges: dirtyCount > 0 || aheadCount > 0,
      conflictCount,
    });
  }

  return results.sort((a, b) => a.worktreeId.localeCompare(b.worktreeId));
}

export interface LogicalIntegrationBatchView {
  batchId: string;
  chatSessionId: string;
  status: IntegrationBatchStatus;
  stagedCount: number;
  totalCount: number;
  runningCount: number;
  blockedCount: number;
  failedCount: number;
  nonStagedMembers?: Array<{ workOrderId: string; stage: OrchestratorItemRecord['stage'] }>;
  orphanedStagedSlugs?: string[];
  triageAttempts: number;
  failureSummary: string | null;
}

const DEFAULT_COMPACT_TERMINAL_WORK_ORDERS = 10;
const DEFAULT_COMPACT_RULINGS_LIMIT = 10;
const DEFAULT_COMPACT_VERDICTS_LIMIT = 8;
const DEFAULT_COMPACT_INTEGRATIONS_LIMIT = 8;

export interface LogicalCapturePresetView {
  id: string;
  label?: string;
  description?: string;
  domains?: string[];
}

export interface OrchestratorLogicalView {
  openAlerts: Array<{ id: string; workOrderId: string; revision: number; payload: Record<string, unknown>; createdAt: string }>;
  openEscalations: Array<{ id: string; workOrderId: string; revision: number; payload: Record<string, unknown>; createdAt: string }>;
  pendingHumanDecisions: Array<{ id: string; workOrderId: string; revision: number; payload: Record<string, unknown>; createdAt: string }>;
  integrationBatches?: LogicalIntegrationBatchView[];
  chatWorktrees: LogicalChatWorktreeView[];
  workOrders: OrchestratorLogicalWorkOrderView[];
  sessionAttachments?: LogicalAttachmentRef[];
  auditBudgetPolicy: OrchestratorAuditBudgetPolicy;
  granularityFeedback?: GranularityFeedbackSummary;
  availableWorkerProfiles?: LogicalWorkerProfileView[];
  availableCapturePresets?: LogicalCapturePresetView[];
  inspectorCanCapture?: boolean;
  essentialPurpose: string;
  logicalDomains: LogicalOntologyDomainView[];
  activeRulings: ProductRulingRecord[];
  recentVerdicts: Array<{ id: string; workOrderId: string; revision: number; status: string; payload: Record<string, unknown>; createdAt: string }>;
  recentIntegrations: Array<{ id: string; workOrderId: string; revision: number; status: string; payload: Record<string, unknown>; createdAt: string }>;
}

function resolveAuditBudgetPolicy(
  repoRoot: string,
  config?: Partial<Pick<CrucibleConfig, 'maxBundleBytes' | 'evaluators'>>,
): OrchestratorAuditBudgetPolicy {
  const loaded = (config?.maxBundleBytes !== undefined && config?.evaluators !== undefined)
    ? undefined
    : (() => {
        try { return loadConfig(repoRoot); } catch { return undefined; }
      })();
  const maxBundleBytes = config?.maxBundleBytes ?? loaded?.maxBundleBytes ?? DEFAULT_CONFIG.maxBundleBytes;
  const evaluators = config?.evaluators ?? loaded?.evaluators ?? DEFAULT_CONFIG.evaluators;
  const defaultEvaluators = getDefaultEvaluators(evaluators);
  return {
    maxRecommendedDomainsPerWorkOrder: MICRO_WORK_ORDER_MAX_RECOMMENDED_DOMAINS,
    maxRecommendedCriteriaPerWorkOrder: MICRO_WORK_ORDER_MAX_RECOMMENDED_CRITERIA,
    maxBundleBytes,
    defaultEvaluatorCount: defaultEvaluators.length,
    recommendedComplexity: 'simple',
  };
}

/** Projects the strictly implementation-blind world state for Orchestrator (O). Zero physical paths or code. */
export function getOrchestratorLogicalView(
  repoRoot: string,
  config?: Partial<Pick<CrucibleConfig, 'rules' | 'maxBundleBytes' | 'evaluators' | 'models' | 'subsystems' | 'paths' | 'inspector'>>,
  opts?: { sessionId?: string; includeHistory?: boolean },
): OrchestratorLogicalView {
  const root = normalizeWinPath(repoRoot);
  const essential = loadProjectEssential(root);
  const logicalOntology = projectLogicalOntologyForOrchestrator({
    repoRoot: root,
    ...(config?.rules ? { config: config.rules } : {}),
    ...(config?.subsystems ? { subsystems: config.subsystems } : {}),
    ...(config?.paths?.tests ? { testsDir: config.paths.tests } : {}),
  });
  const auditBudgetPolicy = resolveAuditBudgetPolicy(root, config);
  const configuredProfiles = resolveConfiguredWorkerProfiles(root, config);
  const availableWorkerProfiles: LogicalWorkerProfileView[] = Object.keys(configuredProfiles)
    .filter((key) => !TIER_PROFILE_KEYS.has(key))
    .sort()
    .map((id) => ({
      id,
      provider: configuredProfiles[id]!.provider,
      model: configuredProfiles[id]!.model,
      startingEffort: configuredProfiles[id]!.effort,
    }));
  const inspectorCfg = config?.inspector ?? (() => {
    try { return loadConfig(root).inspector; } catch { return undefined; }
  })();
  const availableCapturePresets: LogicalCapturePresetView[] = (inspectorCfg?.capturePresets ?? []).map((p) => ({
    id: p.id,
    ...(p.label ? { label: p.label } : {}),
    ...(p.description ? { description: p.description } : {}),
    ...(p.domains && p.domains.length > 0 ? { domains: [...p.domains] } : {}),
  }));
  const inspectorCanCapture = (inspectorCfg?.allowMcpTools?.length ?? 0) > 0 || availableCapturePresets.length > 0;
  const sessionAttachments = opts?.sessionId
    ? listSessionAttachmentsForOrchestrator(root, opts.sessionId)
    : undefined;

  const includeHistory = opts?.includeHistory === true;
  const rulingsLimit = includeHistory ? 30 : DEFAULT_COMPACT_RULINGS_LIMIT;
  const verdictsLimit = includeHistory ? 30 : DEFAULT_COMPACT_VERDICTS_LIMIT;
  const integrationsLimit = includeHistory ? 30 : DEFAULT_COMPACT_INTEGRATIONS_LIMIT;

  return withStateDb(root, (db) => {
    const rawWorkOrders = db.listWorkOrders({ includeTerminal: true });
    const projectedWorkOrders = includeHistory
      ? rawWorkOrders
      : (() => {
          const active = rawWorkOrders.filter((w) => w.status !== 'MERGED' && w.status !== 'CANCELLED');
          const terminal = rawWorkOrders
            .filter((w) => w.status === 'MERGED' || w.status === 'CANCELLED')
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
            .slice(0, DEFAULT_COMPACT_TERMINAL_WORK_ORDERS);
          return [...active, ...terminal];
        })();
    const allItems = db.listOrchestratorItems({ includeTerminal: true });
    const latestItemBySlug = new Map<string, OrchestratorItemRecord>();
    for (const item of allItems) {
      const prev = latestItemBySlug.get(item.slug);
      if (!prev || item.updatedAt > prev.updatedAt || (item.updatedAt === prev.updatedAt && item.id > prev.id)) {
        latestItemBySlug.set(item.slug, item);
      }
    }
    const workOrders: OrchestratorLogicalWorkOrderView[] = projectedWorkOrders.map((w) => {
      const queueItem = latestItemBySlug.get(w.id);
      return {
        id: w.id,
        revision: w.revision,
        title: w.title,
        purpose: w.purpose,
        acceptanceCriteria: w.acceptanceCriteria,
        domainIds: w.domainIds,
        publicContracts: w.publicContracts,
        dependsOn: w.dependsOn,
        nonGoals: w.nonGoals,
        attachmentIds: w.attachmentIds,
        status: w.status,
        ...(queueItem ? { queueStage: queueItem.stage } : {}),
        ...(queueItem?.blockedReason?.trim() ? { queueBlockedReason: sanitizeTextForOrchestrator(queueItem.blockedReason).slice(0, 300) } : {}),
        rulingRef: w.rulingRef,
        complexity: w.complexity,
        ...(w.workerProfile ? { workerProfile: w.workerProfile } : {}),
        updatedAt: w.updatedAt,
      };
    });

    const projectMsg = (m: ProtocolMessageRecord) => ({
      id: m.id,
      workOrderId: m.workOrderId,
      revision: m.revision,
      payload: parseJsonPayload<Record<string, unknown>>(m.payloadJson, {}),
      createdAt: m.createdAt,
    });

    const allBatches = db.listIntegrationBatches({ includeTerminal: true });
    const RUNNING_QUEUE_STAGES = new Set<OrchestratorItemRecord['stage']>([
      'DESIGN_QUEUED',
      'DESIGNING',
      'IMPL_QUEUED',
      'IMPLEMENTING',
      'MERGE_QUEUED',
      'MERGING',
    ]);
    const integrationBatches: LogicalIntegrationBatchView[] = allBatches
      .filter((b) => b.status !== 'PROMOTED' && b.status !== 'DISCARDED')
      .map((b) => {
        const members = allItems.filter((i) => i.integrationBatchId === b.batchId && i.stage !== 'DISCARDED');
        const liveStagedCount = members.filter((m) => m.stage === 'STAGED' || m.stage === 'MERGED').length;
        const runningCount = members.filter((m) => RUNNING_QUEUE_STAGES.has(m.stage)).length;
        const blockedCount = members.filter((m) => m.stage === 'BLOCKED').length;
        const failedCount = members.filter((m) => m.stage === 'VERIFY_FAILED').length;
        const nonStagedMembers = members
          .filter((m) => m.stage !== 'STAGED' && m.stage !== 'MERGED')
          .map((m) => ({ workOrderId: m.slug, stage: m.stage }));
        const stagedSet = new Set(b.stagedSlugs);
        const orphanedStagedSlugs = uniqueSorted(
          readEverStagedSlugsInTx(db, b.batchId).filter((slug) => {
            if (stagedSet.has(slug)) return false;
            const it = db.getOrchestratorItemBySlug(slug);
            const wo = db.getWorkOrder(slug);
            return it?.stage === 'DISCARDED' || wo?.status === 'CANCELLED';
          }),
        );
        return {
          batchId: b.batchId,
          chatSessionId: b.chatSessionId,
          status: b.status,
          stagedCount: members.length > 0 ? liveStagedCount : b.stagedSlugs.length,
          totalCount: members.length > 0 ? members.length : b.stagedSlugs.length,
          runningCount,
          blockedCount,
          failedCount,
          ...(nonStagedMembers.length > 0 ? { nonStagedMembers } : {}),
          ...(orphanedStagedSlugs.length > 0 ? { orphanedStagedSlugs } : {}),
          triageAttempts: b.triageAttempts,
          failureSummary: b.failureReason ? sanitizeTextForOrchestrator(b.failureReason).slice(0, 240) : null,
        };
      });
    const topSpans = db.listExecutionSpans({ limit: 500, topLevelOnly: true });
    const feedbackMessages = db.listProtocolMessages({ limit: 200 });
    const granularityFeedback = computeGranularityFeedback({
      workOrders: rawWorkOrders,
      items: allItems,
      spans: topSpans,
      batches: allBatches,
      messages: feedbackMessages,
      ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
    });

    return {
      openAlerts: db.listProtocolMessages({ kind: 'product_quality_alert', status: 'OPEN', limit: 50 }).map(projectMsg),
      openEscalations: db.listProtocolMessages({ kind: 'scope_escalation', status: 'OPEN', limit: 50 }).map(projectMsg),
      pendingHumanDecisions: db.listProtocolMessages({ kind: 'human_decision_request', status: 'OPEN', limit: 50 }).map(projectMsg),
      ...(integrationBatches.length > 0 ? { integrationBatches } : {}),
      chatWorktrees: listLogicalChatWorktrees(root),
      workOrders,
      ...(sessionAttachments !== undefined ? { sessionAttachments } : {}),
      auditBudgetPolicy,
      ...(granularityFeedback ? { granularityFeedback } : {}),
      ...(availableWorkerProfiles.length > 0 ? { availableWorkerProfiles } : {}),
      ...(availableCapturePresets.length > 0 ? { availableCapturePresets } : {}),
      ...(inspectorCanCapture ? { inspectorCanCapture: true } : {}),
      essentialPurpose: essential.content.trim(),
      logicalDomains: logicalOntology.domains,
      activeRulings: db.listProductRulings({ limit: rulingsLimit }),
      recentVerdicts: db.listProtocolMessages({ kind: 'review_result', limit: verdictsLimit }).map((m) => ({
        ...projectMsg(m),
        status: m.status,
      })),
      recentIntegrations: db.listProtocolMessages({ kind: 'integration_outcome', limit: integrationsLimit }).map((m) => ({
        ...projectMsg(m),
        status: m.status,
      })),
    };
  });
}
