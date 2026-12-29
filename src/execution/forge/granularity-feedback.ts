import { isSubSpanStage } from '../../observability/telemetry/execution-telemetry.js';
import type {
  ExecutionSpanRecord,
  ExecutionStage,
  IntegrationBatchRecord,
  OrchestratorItemRecord,
  ProtocolMessageRecord,
  WorkOrderRecord,
} from '../../infrastructure/database/state-db.js';

export const OVER_SPLIT_OVERHEAD_RATIO_THRESHOLD = 0.30;
export const OVER_SPLIT_MIN_LOW_FIRST_PASS_RATE = 0.80;
export const UNDER_SPLIT_REWORK_RATE_THRESHOLD = 0.40;
export const DEFAULT_GRANULARITY_MAX_WORK_ORDERS = 20;

export type GranularitySignalKind =
  | 'healthy_sweet_spot'
  | 'over_split_high_overhead'
  | 'under_split_effort_escalation'
  | 'under_split_high_rework'
  | 'boundary_mismatch_integration_failure';

export interface GranularitySignal {
  kind: GranularitySignalKind;
  severity: 'info' | 'warn';
  summary: string;
  recommendation: string;
  workOrderIds?: string[];
}

export interface GranularityFeedbackSummary {
  scope: 'session' | 'repository';
  evaluatedWorkOrderCount: number;
  mergedWorkOrderCount: number;
  lowFirstPassCount: number;
  lowFirstPassRate: number;
  effortEscalatedWorkOrderCount: number;
  reworkWorkOrderCount: number;
  totalReworkSpans: number;
  integrationFailureCount: number;
  avgOverheadRatio: number;
  singleWorkerBatchCount: number;
  multiWorkerBatchCount: number;
  totalCostJpy: number;
  signals: GranularitySignal[];
}

export interface GranularityFeedbackInput {
  workOrders: readonly WorkOrderRecord[];
  items: readonly OrchestratorItemRecord[];
  spans: readonly ExecutionSpanRecord[];
  batches: readonly IntegrationBatchRecord[];
  messages: readonly ProtocolMessageRecord[];
  sessionId?: string;
  maxWorkOrders?: number;
}

const PIPELINE_STAGES: ReadonlySet<ExecutionStage> = new Set<ExecutionStage>([
  'scout',
  'run',
  'run_fix',
  'run_review_fix',
  'verify_unit',
  'e2e',
  'review_diff',
  'verify_integration',
  'review_product',
  'merge',
]);

const WORK_ORDER_ACTIVITY_STAGES: ReadonlySet<ExecutionStage> = new Set<ExecutionStage>([
  'run',
  'run_fix',
  'run_review_fix',
  'verify_unit',
  'review_diff',
]);

const OVERHEAD_STAGES: ReadonlySet<ExecutionStage> = new Set<ExecutionStage>([
  'verify_unit',
  'e2e',
  'review_diff',
  'verify_integration',
  'review_product',
  'merge',
]);

const INTEGRATION_STAGES: ReadonlySet<ExecutionStage> = new Set<ExecutionStage>([
  'verify_integration',
  'review_product',
  'merge',
]);

const ESCALATED_MODEL_RE = /-(medium|high|xhigh|ultra)$/i;

function isEscalatedImplModel(model: string | null | undefined): boolean {
  return typeof model === 'string' && ESCALATED_MODEL_RE.test(model.trim());
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function sortUnique(ids: Iterable<string>): string[] {
  return [...new Set(ids)].sort((a, b) => a.localeCompare(b));
}

function compareSpansAsc(a: ExecutionSpanRecord, b: ExecutionSpanRecord): number {
  if (a.startedAt !== b.startedAt) return a.startedAt.localeCompare(b.startedAt);
  if (a.attemptNo !== b.attemptNo) return a.attemptNo - b.attemptNo;
  return a.spanId.localeCompare(b.spanId);
}

/**
 * Computes outcome-based granularity feedback from execution spans, batches, and ledger records.
 * Strictly implementation-blind: emits only logical counts, ratios, workOrder IDs, and recommendations.
 */
export function computeGranularityFeedback(
  input: GranularityFeedbackInput,
): GranularityFeedbackSummary | undefined {
  const maxWorkOrders = Math.max(1, Math.trunc(input.maxWorkOrders ?? DEFAULT_GRANULARITY_MAX_WORK_ORDERS));
  const sessionId = input.sessionId?.trim() || undefined;

  const pipelineSpans = input.spans.filter(
    (s) => !isSubSpanStage(s.stage) && PIPELINE_STAGES.has(s.stage),
  );
  if (pipelineSpans.length === 0) return undefined;

  const itemBySlug = new Map<string, OrchestratorItemRecord>();
  for (const item of input.items) {
    itemBySlug.set(item.slug, item);
  }

  const woIdsWithActivity = new Set<string>();
  const latestSpanAtByWo = new Map<string, string>();
  const spansByWo = new Map<string, ExecutionSpanRecord[]>();

  for (const span of pipelineSpans) {
    const existing = spansByWo.get(span.workOrderId);
    if (existing) existing.push(span);
    else spansByWo.set(span.workOrderId, [span]);
    if (WORK_ORDER_ACTIVITY_STAGES.has(span.stage)) {
      woIdsWithActivity.add(span.workOrderId);
      const prev = latestSpanAtByWo.get(span.workOrderId);
      if (!prev || span.startedAt > prev) latestSpanAtByWo.set(span.workOrderId, span.startedAt);
    }
  }

  const executedWorkOrders = input.workOrders
    .filter((wo) => woIdsWithActivity.has(wo.id))
    .sort((a, b) => {
      const ta = latestSpanAtByWo.get(a.id) ?? a.updatedAt;
      const tb = latestSpanAtByWo.get(b.id) ?? b.updatedAt;
      if (ta !== tb) return tb.localeCompare(ta);
      return a.id.localeCompare(b.id);
    });

  if (executedWorkOrders.length === 0) return undefined;

  let scope: 'session' | 'repository' = 'repository';
  let selectedWorkOrders = executedWorkOrders;
  if (sessionId) {
    const sessionOwned = executedWorkOrders.filter((wo) => {
      const item = itemBySlug.get(wo.id);
      return wo.sessionId === sessionId || item?.sourceChatId === sessionId;
    });
    if (sessionOwned.length > 0) {
      scope = 'session';
      selectedWorkOrders = sessionOwned;
    }
  }
  selectedWorkOrders = selectedWorkOrders.slice(0, maxWorkOrders);

  const selectedWoIds = new Set(selectedWorkOrders.map((wo) => wo.id));
  const selectedBatchIds = new Set<string>();
  const selectedChatIds = new Set<string>();
  if (scope === 'session' && sessionId) selectedChatIds.add(sessionId);

  let mergedWorkOrderCount = 0;
  let lowFirstPassCount = 0;
  let totalReworkSpans = 0;
  const escalatedWoIds: string[] = [];
  const reworkWoIds: string[] = [];

  for (const wo of selectedWorkOrders) {
    const item = itemBySlug.get(wo.id);
    if (item?.integrationBatchId) selectedBatchIds.add(item.integrationBatchId);
    if (wo.sessionId?.trim()) selectedChatIds.add(wo.sessionId.trim());
    if (item?.sourceChatId?.trim()) selectedChatIds.add(item.sourceChatId.trim());

    const isMerged = wo.status === 'MERGED' || item?.stage === 'MERGED';
    if (isMerged) mergedWorkOrderCount += 1;

    const woSpans = (spansByWo.get(wo.id) ?? []).slice().sort(compareSpansAsc);
    const runSpans = woSpans.filter((s) => s.stage === 'run');
    const fixSpans = woSpans.filter((s) => s.stage === 'run_fix' || s.stage === 'run_review_fix');
    const implSpans = woSpans.filter(
      (s) => s.stage === 'run' || s.stage === 'run_fix' || s.stage === 'run_review_fix',
    );

    const effortEscalated = implSpans.some((s) => isEscalatedImplModel(s.model));
    if (effortEscalated) escalatedWoIds.push(wo.id);

    if (fixSpans.length > 0) {
      reworkWoIds.push(wo.id);
      totalReworkSpans += fixSpans.length;
    }

    const firstRunIsLow = runSpans.length > 0 && !isEscalatedImplModel(runSpans[0]!.model);
    if (isMerged && firstRunIsLow && fixSpans.length === 0 && !effortEscalated) {
      lowFirstPassCount += 1;
    }
  }

  const relatedBatches = input.batches.filter(
    (b) =>
      selectedBatchIds.has(b.batchId) ||
      (scope === 'session' && sessionId !== undefined && b.chatSessionId === sessionId),
  );
  const batchWorktreeSlugs = new Set<string>();
  let singleWorkerBatchCount = 0;
  let multiWorkerBatchCount = 0;
  for (const batch of relatedBatches) {
    if (batch.chatWorktreeSlug) batchWorktreeSlugs.add(batch.chatWorktreeSlug);
    if (batch.stagingSlug) batchWorktreeSlugs.add(batch.stagingSlug);
    const memberCount = input.items.filter(
      (it) => it.integrationBatchId === batch.batchId && it.stage !== 'DISCARDED',
    ).length;
    const effectiveSize = Math.max(memberCount, batch.stagedSlugs.length);
    if (effectiveSize >= 2) multiWorkerBatchCount += 1;
    else singleWorkerBatchCount += 1;
  }

  const countedSpans = pipelineSpans.filter((s) => {
    if (selectedWoIds.has(s.workOrderId)) return true;
    if (!INTEGRATION_STAGES.has(s.stage)) return false;
    if (s.chatSessionId && selectedChatIds.has(s.chatSessionId)) return true;
    return batchWorktreeSlugs.has(s.workOrderId);
  });

  let totalPipelineMs = 0;
  let overheadMs = 0;
  let totalCostJpy = 0;
  let failedIntegrationSpans = 0;
  for (const span of countedSpans) {
    const dur = Math.max(0, span.durationMs ?? 0);
    totalPipelineMs += dur;
    if (OVERHEAD_STAGES.has(span.stage)) overheadMs += dur;
    totalCostJpy += Number.isFinite(span.costJpy) ? Math.max(0, span.costJpy) : 0;
    if ((span.stage === 'verify_integration' || span.stage === 'review_product') && span.status === 'FAILED') {
      failedIntegrationSpans += 1;
    }
  }

  const truncationWoIds = new Set<string>();
  let failedIntegrationOutcomes = 0;
  for (const msg of input.messages) {
    if (!selectedWoIds.has(msg.workOrderId)) continue;
    if (msg.kind === 'product_quality_alert') {
      const payload = parseJsonObject(msg.payloadJson);
      if (payload['category'] === 'integrity-anomaly') truncationWoIds.add(msg.workOrderId);
    } else if (msg.kind === 'integration_outcome' && msg.status === 'REBASE_OR_VERIFY_FAILED') {
      failedIntegrationOutcomes += 1;
    }
  }

  const failedBatches = relatedBatches.filter(
    (b) => b.status === 'FAILED',
  ).length;
  const integrationFailureCount = failedBatches + failedIntegrationSpans + failedIntegrationOutcomes;

  const evaluatedWorkOrderCount = selectedWorkOrders.length;
  const lowFirstPassRate = round3(lowFirstPassCount / evaluatedWorkOrderCount);
  const avgOverheadRatio = totalPipelineMs > 0 ? round3(overheadMs / totalPipelineMs) : 0;
  const effortEscalatedWorkOrderCount = escalatedWoIds.length;
  const reworkWorkOrderCount = reworkWoIds.length;

  const signals: GranularitySignal[] = [];

  if (integrationFailureCount > 0) {
    signals.push({
      kind: 'boundary_mismatch_integration_failure',
      severity: 'warn',
      summary: `Detected ${integrationFailureCount} integration/boundary failure(s) across ${evaluatedWorkOrderCount} evaluated Task(s).`,
      recommendation: 'Avoid horizontal splits across tightly coupled modules; group interdependent contract changes into a single cohesive vertical slice or declare explicit dependsOn ordering.',
    });
  }

  const underSplitIds = sortUnique([...escalatedWoIds, ...truncationWoIds]);
  if (underSplitIds.length > 0) {
    signals.push({
      kind: 'under_split_effort_escalation',
      severity: 'warn',
      summary: `${effortEscalatedWorkOrderCount} Task(s) escalated worker effort above Low and ${truncationWoIds.size} Task(s) hit payload/truncation alerts.`,
      recommendation: 'Split oversized or ambiguous Tasks into smaller, independently verifiable vertical slices (1-3 acceptance criteria each) so workers can succeed at Low effort without hitting evaluator limits.',
      workOrderIds: underSplitIds,
    });
  }

  if (
    reworkWorkOrderCount > 0 &&
    (reworkWorkOrderCount / evaluatedWorkOrderCount >= UNDER_SPLIT_REWORK_RATE_THRESHOLD || totalReworkSpans >= 2)
  ) {
    signals.push({
      kind: 'under_split_high_rework',
      severity: 'warn',
      summary: `${reworkWorkOrderCount}/${evaluatedWorkOrderCount} Task(s) required rework (${totalReworkSpans} fix span(s)).`,
      recommendation: 'Clarify acceptance criteria and public contracts upfront, or split broad multi-concern Tasks into cohesive vertical slices with isolated test verification.',
      workOrderIds: sortUnique(reworkWoIds),
    });
  }

  if (
    (multiWorkerBatchCount > 0 || evaluatedWorkOrderCount >= 3) &&
    lowFirstPassRate >= OVER_SPLIT_MIN_LOW_FIRST_PASS_RATE &&
    avgOverheadRatio >= OVER_SPLIT_OVERHEAD_RATIO_THRESHOLD
  ) {
    signals.push({
      kind: 'over_split_high_overhead',
      severity: 'warn',
      summary: `Low first-pass rate is ${(lowFirstPassRate * 100).toFixed(1)}% (${lowFirstPassCount}/${evaluatedWorkOrderCount}), while verification/review/staging overhead reached ${(avgOverheadRatio * 100).toFixed(1)}%.`,
      recommendation: 'Tasks may be over-split; keep cohesive small-to-medium work in a single Task to use the 1-worker fast path and avoid redundant review and staging overhead.',
    });
  }

  if (signals.length === 0 && mergedWorkOrderCount > 0) {
    signals.push({
      kind: 'healthy_sweet_spot',
      severity: 'info',
      summary: `Healthy granularity: ${mergedWorkOrderCount}/${evaluatedWorkOrderCount} merged, Low first-pass ${(lowFirstPassRate * 100).toFixed(1)}%, overhead ${(avgOverheadRatio * 100).toFixed(1)}%.`,
      recommendation: 'Keep sizing cohesive tasks as single independently verifiable vertical slices; split only when approaching audit budget limits, escalation, or independent parallel domains.',
    });
  }

  return {
    scope,
    evaluatedWorkOrderCount,
    mergedWorkOrderCount,
    lowFirstPassCount,
    lowFirstPassRate,
    effortEscalatedWorkOrderCount,
    reworkWorkOrderCount,
    totalReworkSpans,
    integrationFailureCount,
    avgOverheadRatio,
    singleWorkerBatchCount,
    multiWorkerBatchCount,
    totalCostJpy: round2(totalCostJpy),
    signals,
  };
}
