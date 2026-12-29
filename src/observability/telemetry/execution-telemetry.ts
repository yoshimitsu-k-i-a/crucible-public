import { SAFE_SLUG_PATTERN } from '../../config.js';
import { randomBytes } from 'node:crypto';
import {
  withStateDb,
  type ExecutionActor,
  type ExecutionSpanFilter,
  type ExecutionSpanRecord,
  type ExecutionSpanStatus,
  type ExecutionStage,
  type FinishExecutionSpanPatch,
  type IntegrationBatchRecord,
  type IntegrationBatchStatus,
  type OrchestratorItemRecord,
  type ProductRulingRecord,
  type ProtocolMessageRecord,
  type SessionAttachmentRecord,
  type WorkOrderRecord,
} from '../../infrastructure/database/state-db.js';
import type { CrucibleConfig, TokenUsage } from '../../types.js';
import { computeUsageCostUsd, DEFAULT_USD_TO_JPY } from '../cost/usage-cost.js';

export interface SpanUsageMetrics {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  costJpy: number;
}

export interface ActiveBallHolderView {
  spanId: string;
  workOrderId: string;
  actor: ExecutionActor;
  stage: ExecutionStage;
  startedAt: string;
  elapsedMs: number;
  attemptNo: number;
  model: string | null;
  detailSummary: string | null;
}

export interface StageTelemetrySummary {
  stage: ExecutionStage;
  actor: ExecutionActor;
  count: number;
  runningCount: number;
  passedCount: number;
  failedCount: number;
  totalDurationMs: number;
  avgDurationMs: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  totalTokens: number;
  costJpy: number;
}

export type ExecutionProcessCategory = '環境構築' | '調査' | '実装' | '調査・実装' | 'コードテスト' | 'レビュー単体' | 'レビュー全体' | '統合';

export const SUB_SPAN_STAGES: ReadonlySet<ExecutionStage> = new Set<ExecutionStage>([
  'context_pack',
  'agy_boot',
  'investigate_plan',
  'implement_edit',
  'self_check',
  'review_blackbox_gen',
  'review_blackbox_exec',
  'review_audit',
]);

export function isSubSpanStage(stage: ExecutionStage): boolean {
  return SUB_SPAN_STAGES.has(stage);
}

// A successful verification can finish before the implementation session releases
// its claim. Only the latest top-level stage of this claim describes that gap.
export function verifiedImplementations(
  claims: readonly { slug: string; startedAt: string }[],
  spans: readonly Pick<ExecutionSpanRecord, 'workOrderId' | 'parentSpanId' | 'startedAt' | 'endedAt' | 'stage' | 'status'>[],
  untilMs: number,
): Set<string> {
  const since = new Map<string, number>();
  for (const claim of claims) {
    const at = Date.parse(claim.startedAt);
    if (at <= untilMs && at > (since.get(claim.slug) ?? -Infinity)) since.set(claim.slug, at);
  }
  const verified = new Set<string>();
  if (!since.size) return verified;
  for (const s of spans) {
    const id = s.workOrderId, start = since.get(id);
    if (start === undefined || s.parentSpanId || isSubSpanStage(s.stage)) continue;
    const at = Date.parse(s.startedAt);
    if (!(at >= start && at <= untilMs)) continue;
    since.set(id, at);
    if (s.stage === 'verify_unit' && s.status === 'PASSED' && s.endedAt && Date.parse(s.endedAt) <= untilMs) verified.add(id);
    else verified.delete(id);
  }
  return verified;
}

export function stageToProcessCategory(stage: ExecutionStage): ExecutionProcessCategory {
  if (stage === 'environment') return '環境構築';
  if (stage === 'coord_inspect' || stage === 'coord_turn' || stage === 'scout' || stage === 'context_pack' || stage === 'agy_boot' || stage === 'investigate_plan') return '調査';
  if (stage === 'run' || stage === 'run_fix' || stage === 'run_review_fix' || stage === 'implement_edit' || stage === 'self_check') return '実装';
  if (stage === 'verify_unit' || stage === 'verify_integration' || stage === 'e2e') return 'コードテスト';
  if (stage === 'review_diff' || stage === 'review_blackbox_gen' || stage === 'review_blackbox_exec' || stage === 'review_audit') return 'レビュー単体';
  if (stage === 'review_product') return 'レビュー全体';
  return '統合';
}

export interface TaskProcessTelemetrySummary {
  workOrderId: string;
  category: ExecutionProcessCategory;
  actor: ExecutionActor;
  status: ExecutionSpanStatus;
  count: number;
  totalDurationMs: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  totalTokens: number;
  costJpy: number;
  firstStartedAt: string;
  lastUpdatedAt: string;
}

export interface TaskTelemetrySummary {
  workOrderId: string;
  chatSessionId: string | null;
  currentActor: ExecutionActor | 'H';
  currentStage: string;
  status: string;
  spanCount: number;
  totalDurationMs: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  totalTokens: number;
  costJpy: number;
  stageCounts: Record<string, number>;
  firstStartedAt: string;
  lastUpdatedAt: string;
}

export interface ExecutionTelemetryTotals {
  spanCount: number;
  totalDurationMs: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  totalTokens: number;
  costJpy: number;
}

export interface OrchestratorGovernanceTelemetry {
  escalationCount: number;
  openEscalationCount: number;
  alertCount: number;
  openAlertCount: number;
  decisionCount: number;
  tier2DecisionCount: number;
  tier3DecisionCount: number;
  humanDecisionRequestCount: number;
  pendingHumanDecisionCount: number;
  inspectCount: number;
  escalationsByWorkOrder: Record<string, number>;
}

export interface TaskInteractionSummary {
  workOrderId: string;
  directivesFromO: number;
  requestsToO: number;
  openRequestsToO: number;
  reworkCount: number;
  reviewFeedbackCount: number;
  hotspotScore: number;
  isHotspot: boolean;
}

export interface IntegrationInteractionSummary {
  productReviewCount: number;
  integrationOutcomeCount: number;
  alertCount: number;
  openAlertCount: number;
  rejectedCount: number;
  exchangesByWorkOrder: Record<string, number>;
}

export type ExecutionTimelineEventCategory = 'decision' | 'log';
export type ExecutionTimelineEventSeverity = 'info' | 'success' | 'warn' | 'error';

export interface ExecutionTimelineEvent {
  id: string;
  timestamp: string;
  category: ExecutionTimelineEventCategory;
  kind: string;
  actor: string;
  workOrderId: string | null;
  status: string;
  severity: ExecutionTimelineEventSeverity;
  title: string;
  detail: string | null;
  durationMs?: number;
}

export interface ExecutionHourlyTaskBucket {
  inferMs: number;
  localMs: number;
  spans: number;
  failCount: number;
}

export interface ExecutionHourlyBucket {
  hourKey: string;
  label: string;
  spans: number;
  failCount: number;
  inferMs: number;
  localMs: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  costJpy: number;
  attachmentBytes: number;
  attachmentCount: number;
  byTask: Record<string, ExecutionHourlyTaskBucket>;
}

export interface ExecutionAttachmentSummary {
  id: string;
  mediaType: string;
  sizeBytes: number;
  createdAt: string;
  hourKey: string;
}

export interface ActorTelemetrySummary {
  actor: ExecutionActor;
  count: number;
  failedCount: number;
  totalDurationMs: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  totalTokens: number;
  costJpy: number;
}

export interface IntegrationBatchTelemetrySummary {
  batchId: string;
  status: IntegrationBatchStatus;
  stagedSlugs: string[];
  triageAttempts: number;
  failureReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ExecutionTelemetryReport {
  verifiedImplementations?: string[];
  sidebar?: { running: string[]; scopePending: string[] };
  generatedAt: string;
  chatSessionId?: string | null;
  activeBallHolders: ActiveBallHolderView[];
  workerFanOut: {
    totalTasks: number;
    activeWorkers: number;
    activeByActor: Record<string, number>;
  };
  governance: OrchestratorGovernanceTelemetry;
  taskInteractions: Record<string, TaskInteractionSummary>;
  integrationInteractions: IntegrationInteractionSummary;
  timelineEvents: ExecutionTimelineEvent[];
  stageSummary: StageTelemetrySummary[];
  subStageSummary: StageTelemetrySummary[];
  subStagesByTask: Record<string, StageTelemetrySummary[]>;
  processSummaries: TaskProcessTelemetrySummary[];
  taskSummaries: TaskTelemetrySummary[];
  hourlyBuckets?: ExecutionHourlyBucket[];
  attachments?: ExecutionAttachmentSummary[];
  actorSummaries?: ActorTelemetrySummary[];
  batches?: IntegrationBatchTelemetrySummary[];
  totals: ExecutionTelemetryTotals;
  mermaid: string;
}

export interface StartExecutionSpanInput {
  handoff?: 'forge_verify_requested' | 'forge_fix_requested';
  workOrderId: string;
  actor: ExecutionActor;
  stage: ExecutionStage;
  chatSessionId?: string | null;
  revision?: number;
  parentSpanId?: string | null;
  model?: string | null;
  detailSummary?: string | null;
  startedAt?: string;
}

export interface RecordCompletedSpanInput extends StartExecutionSpanInput {
  status: Exclude<ExecutionSpanStatus, 'RUNNING'>;
  durationMs: number;
  inputTokens?: number;
  cachedTokens?: number;
  outputTokens?: number;
  costJpy?: number;
  endedAt?: string;
}

function roundCost(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * 100) / 100;
}

function generateSpanId(): string {
  return `span_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
}

function sanitizeMermaidId(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned || 'node';
}

function sanitizeMermaidLabel(raw: string, maxLen = 36): string {
  const stripped = raw
    .replace(/["`\[\]{}<>]/g, '')
    .replace(/[A-Za-z]:\\[^\s]+/g, '[path]')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (stripped.length <= maxLen) return stripped;
  return `${stripped.slice(0, Math.max(0, maxLen - 1))}…`;
}

export function sanitizeTelemetryText(raw: string, maxLen = 160): string {
  const stripped = raw
    .replace(/[A-Za-z]:\\[^\s"')]+/g, '[path]')
    .replace(/(?:^|[\s"'(:])\/(?:Users|home|tmp|var|etc|opt|mnt|c|d)\/[^\s"')]+/gi, (m) => {
      const lead = m.startsWith('/') ? '' : m[0]!;
      return `${lead}[path]`;
    })
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (stripped.length <= maxLen) return stripped;
  return `${stripped.slice(0, Math.max(0, maxLen - 1))}…`;
}

export function extractProtocolDetail(payloadJson: string): string | null {
  if (!payloadJson || !payloadJson.trim()) return null;
  try {
    const parsed = JSON.parse(payloadJson) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    for (const key of [
      'reason',
      'productImpactSummary',
      'decisionSummary',
      'summary',
      'contractGap',
      'decision',
      'feedback',
      'verdict',
      'message',
      'error',
    ] as const) {
      const val = obj[key];
      if (typeof val === 'string' && val.trim()) {
        return sanitizeTelemetryText(val, 260);
      }
    }
    const findings = obj['findings'];
    if (Array.isArray(findings) && findings.length > 0) {
      const summaries: string[] = [];
      for (const item of findings) {
        if (summaries.length >= 2) break;
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          const fSummary = (item as Record<string, unknown>)['summary'];
          if (typeof fSummary === 'string' && fSummary.trim()) {
            summaries.push(fSummary.trim());
          }
        }
      }
      if (summaries.length > 0) {
        const round = obj['roundNumber'];
        const maxRounds = obj['maxRounds'];
        const prefix = typeof round === 'number' && typeof maxRounds === 'number'
          ? `round ${round}/${maxRounds}: `
          : '';
        return sanitizeTelemetryText(`${prefix}${summaries.join(' / ')}`, 260);
      }
    }
    return null;
  } catch {
    return null;
  }
}

function computeElapsedMs(startedAt: string, nowMs: number): number {
  const sMs = Date.parse(startedAt);
  if (!Number.isFinite(sMs) || nowMs < sMs) return 0;
  return Math.round(nowMs - sMs);
}

/** Converts a `TokenUsage` snapshot into integer token counts and rounded JPY cost. */
export function computeSpanUsage(
  model: string | undefined,
  usage: TokenUsage | undefined,
  config?: CrucibleConfig,
): SpanUsageMetrics {
  if (!usage) {
    return { inputTokens: 0, cachedTokens: 0, outputTokens: 0, costJpy: 0 };
  }
  const inputTokens = Math.max(0, Math.trunc(usage.inputTokens));
  const cachedTokens = Math.max(0, Math.trunc(usage.cachedInputTokens + (usage.cacheCreationTokens ?? 0)));
  const outputTokens = Math.max(0, Math.trunc(usage.outputTokens));
  let costJpy = 0;
  if (model && model.trim() && config) {
    try {
      const rate = config.cost?.usdToJpy ?? DEFAULT_USD_TO_JPY;
      costJpy = roundCost(computeUsageCostUsd(model, usage, config) * rate);
    } catch {
      costJpy = 0;
    }
  } else if (usage.reportedCostUsd !== undefined && Number.isFinite(usage.reportedCostUsd)) {
    const rate = config?.cost?.usdToJpy ?? DEFAULT_USD_TO_JPY;
    costJpy = roundCost(usage.reportedCostUsd * rate);
  }
  return { inputTokens, cachedTokens, outputTokens, costJpy };
}

function resolveSpanIdentity(
  db: { getWorkOrder: (id: string) => WorkOrderRecord | null; getOrchestratorItemBySlug: (slug: string) => OrchestratorItemRecord | null },
  input: StartExecutionSpanInput,
): { chatSessionId: string | null; revision: number } {
  const id = input.workOrderId;
  const scoped = id && id !== 'repo-main' && SAFE_SLUG_PATTERN.test(id);
  const order = scoped ? db.getWorkOrder(id) : null;
  const chatSessionId = input.chatSessionId?.trim() || order?.sessionId?.trim()
    || (scoped && db.getOrchestratorItemBySlug(id)?.sourceChatId?.trim()) || null;
  return { chatSessionId, revision: Math.max(1, Math.trunc(input.revision ?? order?.revision ?? 1)) };
}

/** Starts a `RUNNING` span in `crucible.db`; returns `null` if recording fails so execution is never disrupted. */
export function startExecutionSpanSafe(repoRoot: string, input: StartExecutionSpanInput): string | null {
  try {
    const spanId = generateSpanId();
    const startedAt = input.startedAt ?? new Date().toISOString();
    withStateDb(repoRoot, (db) => {
      const attemptNo = db.getNextExecutionAttempt(input.workOrderId, input.stage);
      const { chatSessionId, revision } = resolveSpanIdentity(db, input);
      const record: ExecutionSpanRecord = {
        spanId,
        chatSessionId,
        workOrderId: input.workOrderId,
        revision,
        parentSpanId: input.parentSpanId ?? null,
        actor: input.actor,
        stage: input.stage,
        status: 'RUNNING',
        startedAt,
        endedAt: null,
        durationMs: null,
        inputTokens: 0,
        cachedTokens: 0,
        outputTokens: 0,
        costJpy: 0,
        attemptNo,
        model: input.model ?? null,
        detailSummary: input.detailSummary ? input.detailSummary.slice(0, 200) : null,
      };
      db.insertExecutionSpan(record);
      db.setCache(`span_pid:${spanId}`, `pid:${process.pid}`, startedAt);
      if (input.handoff) {
        try {
          db.appendTaskEvent({ slug: input.workOrderId, eventType: input.handoff, detail: spanId, timestamp: startedAt });
        } catch { /* A failed observation must not orphan the running span. */ }
      }
    });
    return spanId;
  } catch {
    return null;
  }
}

/** Finishes a previously started span; silently ignores errors and missing/null span IDs. */
export function finishExecutionSpanSafe(
  repoRoot: string,
  spanId: string | null | undefined,
  patch: FinishExecutionSpanPatch,
): void {
  if (!spanId) return;
  try {
    const safePatch: FinishExecutionSpanPatch = {
      ...patch,
      ...(patch.detailSummary !== undefined && patch.detailSummary !== null
        ? { detailSummary: patch.detailSummary.slice(0, 200) }
        : {}),
    };
    withStateDb(repoRoot, (db) => {
      db.finishExecutionSpan(spanId, safePatch);
      db.deleteCache(`span_pid:${spanId}`);
    });
  } catch {
    /* fail-safe telemetry */
  }
}

/** Inserts an already-completed span atomically (e.g. deterministic verify steps). */
export function recordCompletedSpanSafe(repoRoot: string, input: RecordCompletedSpanInput): string | null {
  try {
    const spanId = generateSpanId();
    const durationMs = Math.max(0, Math.round(input.durationMs));
    const endedAt = input.endedAt ?? new Date().toISOString();
    const endMs = Date.parse(endedAt);
    const startedAt = input.startedAt ?? (Number.isFinite(endMs) ? new Date(endMs - durationMs).toISOString() : endedAt);
    withStateDb(repoRoot, (db) => {
      const attemptNo = db.getNextExecutionAttempt(input.workOrderId, input.stage);
      const { chatSessionId, revision } = resolveSpanIdentity(db, input);
      db.insertExecutionSpan({
        spanId,
        chatSessionId,
        workOrderId: input.workOrderId,
        revision,
        parentSpanId: input.parentSpanId ?? null,
        actor: input.actor,
        stage: input.stage,
        status: input.status,
        startedAt,
        endedAt,
        durationMs,
        inputTokens: Math.max(0, Math.trunc(input.inputTokens ?? 0)),
        cachedTokens: Math.max(0, Math.trunc(input.cachedTokens ?? 0)),
        outputTokens: Math.max(0, Math.trunc(input.outputTokens ?? 0)),
        costJpy: roundCost(input.costJpy ?? 0),
        attemptNo,
        model: input.model ?? null,
        detailSummary: input.detailSummary ? input.detailSummary.slice(0, 200) : null,
      });
    });
    return spanId;
  } catch {
    return null;
  }
}

type NodeStateClass = 'active' | 'done' | 'failed' | 'blocked' | 'idle';

function resolveBucketState(spans: readonly ExecutionSpanRecord[]): NodeStateClass {
  if (spans.length === 0) return 'idle';
  if (spans.some((s) => s.status === 'RUNNING')) return 'active';
  const latest = spans[spans.length - 1]!;
  if (latest.status === 'FAILED' || latest.status === 'HALTED') return 'failed';
  if (latest.status === 'BLOCKED') return 'blocked';
  if (latest.status === 'PASSED') return 'done';
  return 'idle';
}

type PipelinePhase = 'impl' | 'verify' | 'audit' | 'merge';

function stageToPhase(stage: ExecutionStage): PipelinePhase | null {
  if (stage === 'run' || stage === 'run_fix' || stage === 'run_review_fix') return 'impl';
  if (stage === 'verify_unit' || stage === 'verify_integration' || stage === 'e2e') return 'verify';
  if (stage === 'review_diff' || stage === 'review_product') return 'audit';
  if (stage === 'merge') return 'merge';
  return null;
}

const PHASE_META: ReadonlyArray<{ phase: PipelinePhase; label: string }> = [
  { phase: 'impl', label: 'A: impl' },
  { phase: 'verify', label: 'M: verify' },
  { phase: 'audit', label: 'Q: audit' },
  { phase: 'merge', label: 'M: merge' },
];

/** Builds a compact, CSP-safe Mermaid `flowchart LR` reflecting live ball-holders and stage counts. */
export function buildSwarmMermaidDiagram(
  spans: readonly ExecutionSpanRecord[],
  activeItems: readonly OrchestratorItemRecord[] = [],
): string {
  if (spans.length === 0 && activeItems.length === 0) {
    return [
      'flowchart LR',
      '  H(["H: Human"]) --> O["O: Orchestrator (idle)"]:::idle',
    ].join('\n');
  }

  const lines: string[] = ['flowchart LR'];
  const hasActiveO = spans.some((s) => s.stage === 'coord_turn' && s.status === 'RUNNING');
  const oTurnCount = spans.filter((s) => s.stage === 'coord_turn').length;
  const oLabel = oTurnCount > 0 ? `O: Orchestrator ×${oTurnCount}` : 'O: Orchestrator';
  lines.push(`  H(["H: Human"]) --> O["${oLabel}"]:::${hasActiveO ? 'active' : 'done'}`);

  const inspectSpans = spans.filter((s) => s.stage === 'coord_inspect');
  if (inspectSpans.length > 0) {
    const rState = resolveBucketState(inspectSpans);
    lines.push(`  O --> R["R: Inspect ×${inspectSpans.length}"]:::${rState}`);
  }

  const spansByTask = new Map<string, ExecutionSpanRecord[]>();
  const latestByTask = new Map<string, string>();
  for (const s of spans) {
    if (s.stage === 'coord_inspect' || s.stage === 'coord_turn') continue;
    const list = spansByTask.get(s.workOrderId) ?? [];
    list.push(s);
    spansByTask.set(s.workOrderId, list);
    const ts = s.endedAt ?? s.startedAt;
    const prev = latestByTask.get(s.workOrderId) ?? '';
    if (ts >= prev) latestByTask.set(s.workOrderId, ts);
  }

  for (const item of activeItems) {
    if (item.stage === 'MERGED' || item.stage === 'DISCARDED') continue;
    if (!spansByTask.has(item.slug)) {
      spansByTask.set(item.slug, []);
      latestByTask.set(item.slug, item.updatedAt);
    }
  }

  const orderedTasks = [...spansByTask.keys()]
    .sort((a, b) => (latestByTask.get(b) ?? '').localeCompare(latestByTask.get(a) ?? '') || a.localeCompare(b))
    .slice(0, 6);

  orderedTasks.forEach((taskId, idx) => {
    const taskSpans = spansByTask.get(taskId) ?? [];
    const prefix = `W${idx}_${sanitizeMermaidId(taskId).slice(0, 12)}`;
    const shortSlug = sanitizeMermaidLabel(taskId, 20);

    const byPhase = new Map<PipelinePhase, ExecutionSpanRecord[]>();
    for (const s of taskSpans) {
      const p = stageToPhase(s.stage);
      if (!p) continue;
      const list = byPhase.get(p) ?? [];
      list.push(s);
      byPhase.set(p, list);
    }

    const activePhases = PHASE_META.filter((m) => (byPhase.get(m.phase)?.length ?? 0) > 0);
    if (activePhases.length === 0) {
      const item = activeItems.find((i) => i.slug === taskId);
      const cls: NodeStateClass = item?.stage === 'BLOCKED' ? 'blocked'
        : item?.stage === 'VERIFY_FAILED' ? 'failed'
        : 'idle';
      const stageTag = item ? sanitizeMermaidLabel(item.stage, 18) : 'QUEUED';
      lines.push(`  O --> ${prefix}_q["${shortSlug}\\n${stageTag}"]:::${cls}`);
      return;
    }

    let prevNode = 'O';
    activePhases.forEach((meta, pIdx) => {
      const bucket = byPhase.get(meta.phase) ?? [];
      const cls = resolveBucketState(bucket);
      const nodeId = `${prefix}_${meta.phase}`;
      const label = pIdx === 0
        ? `${shortSlug}\\n${meta.label} ×${bucket.length}`
        : `${meta.label} ×${bucket.length}`;
      lines.push(`  ${prevNode} --> ${nodeId}["${label}"]:::${cls}`);
      prevNode = nodeId;
    });
  });

  return lines.join('\n');
}

/** Queries `execution_spans` and produces STATSPACK rollups plus a live swarm Mermaid diagram. */
export function queryExecutionTelemetry(
  repoRoot: string,
  opts?: { includeSidebar?: boolean; slug?: string; chatSessionId?: string; sinceIso?: string; limitTasks?: number; nowMs?: number },
): ExecutionTelemetryReport {
  const nowMs = opts?.nowMs ?? Date.now();
  const limitTasks = Math.max(1, Math.min(100, Math.trunc(opts?.limitTasks ?? 20)));
  const chatSessionId = opts?.chatSessionId?.trim() || undefined;
  const filter: ExecutionSpanFilter = {
    ...(opts?.slug ? { workOrderId: opts.slug } : {}),
    ...(opts?.sinceIso ? { sinceIso: opts.sinceIso } : {}),
  };

  let sidebar: ExecutionTelemetryReport["sidebar"];
  let allSpans: ExecutionSpanRecord[] = [];
  let allItems: OrchestratorItemRecord[] = [];
  let rulings: ProductRulingRecord[] = [];
  let protocolMessages: ProtocolMessageRecord[] = [];
  let workOrders: WorkOrderRecord[] = [];
  let sessionAttachments: SessionAttachmentRecord[] = [];
  let integrationBatches: IntegrationBatchRecord[] = [];
  try {
    withStateDb(
      repoRoot,
      (db) => {
        allSpans = db.listExecutionSpans(filter);
        allItems = db.listOrchestratorItems({ includeTerminal: true });
        rulings = db.listProductRulings({ limit: 500 });
        protocolMessages = db.listProtocolMessages({ limit: 1000 });
        workOrders = db.listWorkOrders({ includeTerminal: true });
        if (opts?.includeSidebar) {
          const owners = new Map(workOrders.map(w => [w.id, w.sessionId]));
          for (const item of allItems) if (item.sourceChatId) owners.set(item.slug, item.sourceChatId);
          const running = new Set<string>();
          for (const span of allSpans) {
            if (span.status !== 'RUNNING' || span.parentSpanId || isSubSpanStage(span.stage)) continue;
            const sid = span.chatSessionId || owners.get(span.workOrderId) ||
              (span.workOrderId.startsWith('chat-') ? span.workOrderId.slice(5) : '');
            if (sid) running.add(sid);
          }
          const pending = db.listProtocolMessages({ kind: 'scope_change', status: 'PENDING' })
            .filter(m => m.workOrderId.startsWith('scope:')).map(m => m.workOrderId.slice(6));
          sidebar = { running: [...running], scopePending: [...new Set(pending)] };
        }
        try {
          sessionAttachments = chatSessionId ? db.listSessionAttachments(chatSessionId) : [];
        } catch {
          sessionAttachments = [];
        }
        try {
          integrationBatches = db.listIntegrationBatches({
            ...(chatSessionId ? { chatSessionId } : {}),
            includeTerminal: true,
          });
        } catch {
          integrationBatches = [];
        }
      },
      { readonly: true },
    );
  } catch {
    allSpans = [];
    allItems = [];
    rulings = [];
    protocolMessages = [];
    workOrders = [];
    sessionAttachments = [];
    integrationBatches = [];
  }

  const orchItems = allItems.filter((i) => i.stage !== 'MERGED' && i.stage !== 'DISCARDED');
  const ownedWorkOrderIds = new Set<string>();
  if (chatSessionId) {
    for (const i of allItems) {
      if (i.sourceChatId === chatSessionId) ownedWorkOrderIds.add(i.slug);
    }
    for (const w of workOrders) {
      if (w.sessionId === chatSessionId) ownedWorkOrderIds.add(w.id);
    }
    for (const s of allSpans) {
      if (s.chatSessionId === chatSessionId && s.workOrderId && s.workOrderId !== 'repo-main') {
        ownedWorkOrderIds.add(s.workOrderId);
      }
    }
    const cleanedChatSlug = chatSessionId
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (cleanedChatSlug) {
      const chatSlug = cleanedChatSlug.startsWith('chat-') ? cleanedChatSlug : `chat-${cleanedChatSlug}`;
      if (
        allItems.some((i) => i.slug === chatSlug)
        || workOrders.some((w) => w.id === chatSlug)
        || allSpans.some((s) => s.workOrderId === chatSlug)
      ) {
        ownedWorkOrderIds.add(chatSlug);
      }
    }
  }

  const scopedSpans = chatSessionId
    ? allSpans.filter(
        (s) =>
          s.chatSessionId === chatSessionId
          || (s.chatSessionId === null && ownedWorkOrderIds.has(s.workOrderId)),
      )
    : allSpans;
  const spans = scopedSpans.filter((s) => !s.parentSpanId && !isSubSpanStage(s.stage));
  // Claiming the implementation sets updatedAt. Keep this independent of the
  // display limit on taskSummaries, including when many tasks run in parallel.
  const verified = verifiedImplementations(orchItems.filter(i => i.stage === 'IMPLEMENTING')
    .map(i => ({ slug: i.slug, startedAt: i.updatedAt })), spans, nowMs);
  const childSpans = scopedSpans.filter((s) => Boolean(s.parentSpanId) || isSubSpanStage(s.stage));

  const governance: OrchestratorGovernanceTelemetry = {
    escalationCount: 0,
    openEscalationCount: 0,
    alertCount: 0,
    openAlertCount: 0,
    decisionCount: 0,
    tier2DecisionCount: 0,
    tier3DecisionCount: 0,
    humanDecisionRequestCount: 0,
    pendingHumanDecisionCount: 0,
    inspectCount: 0,
    escalationsByWorkOrder: {},
  };
  for (const s of spans) {
    if (s.actor === 'R' || s.stage === 'coord_inspect' || s.stage === 'scout') governance.inspectCount += 1;
  }
  const relevantMessages = protocolMessages.filter((m) => {
    if (opts?.slug && m.workOrderId !== opts.slug) return false;
    if (chatSessionId && !ownedWorkOrderIds.has(m.workOrderId)) return false;
    return true;
  });
  for (const m of relevantMessages) {
    const st = m.status.toLowerCase();
    if (m.kind === 'scope_escalation') {
      governance.escalationCount += 1;
      if (st === 'open') governance.openEscalationCount += 1;
      governance.escalationsByWorkOrder[m.workOrderId] = (governance.escalationsByWorkOrder[m.workOrderId] ?? 0) + 1;
    } else if (m.kind === 'product_quality_alert') {
      governance.alertCount += 1;
      if (st === 'open') governance.openAlertCount += 1;
    } else if (m.kind === 'human_decision_request') {
      governance.humanDecisionRequestCount += 1;
      if (st === 'open' || st === 'pending') governance.pendingHumanDecisionCount += 1;
    }
  }
  const relevantRulings = rulings.filter((r) => {
    if (opts?.slug && !r.affectedWorkOrders.includes(opts.slug)) return false;
    if (chatSessionId && !r.affectedWorkOrders.some((id) => ownedWorkOrderIds.has(id))) return false;
    return true;
  });
  for (const r of relevantRulings) {
    governance.decisionCount += 1;
    if (r.authorityTier === 'tier2_orchestrator') governance.tier2DecisionCount += 1;
    else if (r.authorityTier === 'tier3_human') governance.tier3DecisionCount += 1;
  }

  const activeItems = opts?.slug
    ? orchItems.filter((i) => i.slug === opts.slug && (!chatSessionId || i.sourceChatId === chatSessionId || ownedWorkOrderIds.has(i.slug)))
    : chatSessionId
      ? orchItems.filter((i) => i.sourceChatId === chatSessionId || ownedWorkOrderIds.has(i.slug))
      : orchItems;

  const relevantWorkOrders = workOrders.filter((w) => {
    if (opts?.slug && w.id !== opts.slug) return false;
    if (chatSessionId && w.sessionId !== chatSessionId && !ownedWorkOrderIds.has(w.id)) return false;
    return true;
  });

  const workOrderById = new Map<string, WorkOrderRecord>();
  for (const w of relevantWorkOrders) workOrderById.set(w.id, w);

  const itemSlugSet = new Set<string>(activeItems.map((i) => i.slug));

  const interactionIds = new Set<string>();
  const addInteractionId = (id: string | null | undefined): void => {
    if (!id || id === 'repo-main') return;
    if (opts?.slug && id !== opts.slug) return;
    interactionIds.add(id);
  };
  for (const s of spans) addInteractionId(s.workOrderId);
  for (const i of activeItems) addInteractionId(i.slug);
  for (const w of relevantWorkOrders) addInteractionId(w.id);
  for (const m of relevantMessages) addInteractionId(m.workOrderId);
  for (const r of relevantRulings) {
    for (const woId of r.affectedWorkOrders) addInteractionId(woId);
  }

  const rulingCountByWo = new Map<string, number>();
  for (const r of relevantRulings) {
    for (const woId of r.affectedWorkOrders) {
      if (opts?.slug && woId !== opts.slug) continue;
      rulingCountByWo.set(woId, (rulingCountByWo.get(woId) ?? 0) + 1);
    }
  }

  const messagesByWo = new Map<string, ProtocolMessageRecord[]>();
  for (const m of relevantMessages) {
    const list = messagesByWo.get(m.workOrderId) ?? [];
    list.push(m);
    messagesByWo.set(m.workOrderId, list);
  }

  const spansByWo = new Map<string, ExecutionSpanRecord[]>();
  for (const s of spans) {
    const list = spansByWo.get(s.workOrderId) ?? [];
    list.push(s);
    spansByWo.set(s.workOrderId, list);
  }

  const taskInteractions: Record<string, TaskInteractionSummary> = {};
  for (const woId of [...interactionIds].sort()) {
    const wo = workOrderById.get(woId);
    const woSpans = spansByWo.get(woId) ?? [];
    const woMsgs = messagesByWo.get(woId) ?? [];
    const hasItem = itemSlugSet.has(woId);
    const hasWorkerSpan = woSpans.some((s) => s.stage !== 'coord_inspect' && s.stage !== 'coord_turn');
    const baseDirectives = wo ? Math.max(1, wo.revision) : (hasItem || hasWorkerSpan ? 1 : 0);
    const directivesFromO = baseDirectives + (rulingCountByWo.get(woId) ?? 0);

    let requestsToO = 0;
    let openRequestsToO = 0;
    let reviewFeedbackCount = 0;
    for (const m of woMsgs) {
      const st = m.status.toLowerCase();
      if (m.kind === 'scope_escalation' || m.kind === 'product_quality_alert' || m.kind === 'human_decision_request') {
        requestsToO += 1;
        if (st === 'open' || st === 'pending') openRequestsToO += 1;
      } else if (m.kind === 'code_review_feedback') {
        reviewFeedbackCount += 1;
      }
    }

    let forgeCount = 0;
    let forgeFixCount = 0;
    let forgeBlindFixCount = 0;
    for (const s of woSpans) {
      if (s.stage === 'run') forgeCount += 1;
      else if (s.stage === 'run_fix') forgeFixCount += 1;
      else if (s.stage === 'run_review_fix') forgeBlindFixCount += 1;
    }
    const reworkCount = Math.max(0, forgeCount - 1) + forgeFixCount + Math.max(forgeBlindFixCount, reviewFeedbackCount);
    const hotspotScore = requestsToO + reworkCount + Math.max(0, directivesFromO - 1);
    const isHotspot = hotspotScore >= 2 || openRequestsToO > 0;

    taskInteractions[woId] = {
      workOrderId: woId,
      directivesFromO,
      requestsToO,
      openRequestsToO,
      reworkCount,
      reviewFeedbackCount,
      hotspotScore,
      isHotspot,
    };
  }

  const integrationInteractions: IntegrationInteractionSummary = {
    productReviewCount: 0,
    integrationOutcomeCount: 0,
    alertCount: 0,
    openAlertCount: 0,
    rejectedCount: 0,
    exchangesByWorkOrder: {},
  };
  for (const s of spans) {
    if (s.stage === 'review_product') {
      integrationInteractions.productReviewCount += 1;
      integrationInteractions.exchangesByWorkOrder[s.workOrderId] = (integrationInteractions.exchangesByWorkOrder[s.workOrderId] ?? 0) + 1;
    } else if (s.stage === 'merge') {
      integrationInteractions.exchangesByWorkOrder[s.workOrderId] = (integrationInteractions.exchangesByWorkOrder[s.workOrderId] ?? 0) + 1;
    }
  }
  for (const m of relevantMessages) {
    const st = m.status.toLowerCase();
    if (m.kind === 'review_result') {
      integrationInteractions.productReviewCount += 1;
      if (/reject|fail|block|conflict|error/.test(st)) integrationInteractions.rejectedCount += 1;
      integrationInteractions.exchangesByWorkOrder[m.workOrderId] = (integrationInteractions.exchangesByWorkOrder[m.workOrderId] ?? 0) + 1;
    } else if (m.kind === 'integration_outcome') {
      integrationInteractions.integrationOutcomeCount += 1;
      if (/reject|fail|block|conflict|error/.test(st)) integrationInteractions.rejectedCount += 1;
      integrationInteractions.exchangesByWorkOrder[m.workOrderId] = (integrationInteractions.exchangesByWorkOrder[m.workOrderId] ?? 0) + 1;
    } else if (m.kind === 'product_quality_alert') {
      integrationInteractions.alertCount += 1;
      if (st === 'open') integrationInteractions.openAlertCount += 1;
      integrationInteractions.exchangesByWorkOrder[m.workOrderId] = (integrationInteractions.exchangesByWorkOrder[m.workOrderId] ?? 0) + 1;
    } else if (m.kind === 'review_submission') {
      integrationInteractions.exchangesByWorkOrder[m.workOrderId] = (integrationInteractions.exchangesByWorkOrder[m.workOrderId] ?? 0) + 1;
    }
  }

  const rawTimelineEvents: ExecutionTimelineEvent[] = [];
  for (const r of relevantRulings) {
    const isHuman = r.authorityTier === 'tier3_human';
    const prefix = isHuman ? '[人間裁定]' : '[O裁定]';
    const affectedExtra = r.affectedWorkOrders.length > 1 ? ` (${r.affectedWorkOrders.join(', ')})` : '';
    const rationale = sanitizeTelemetryText(r.rationale, 160);
    const detail = sanitizeTelemetryText(`${rationale}${affectedExtra}`.trim(), 160) || null;
    rawTimelineEvents.push({
      id: `ruling:${r.id}`,
      timestamp: r.createdAt,
      category: 'decision',
      kind: r.triggerKind || 'product_ruling',
      actor: isHuman ? 'H' : 'O',
      workOrderId: r.affectedWorkOrders[0] ?? null,
      status: r.authorityTier,
      severity: 'info',
      title: sanitizeTelemetryText(`${prefix} ${r.decisionSummary}`, 120),
      detail,
    });
  }
  for (const m of relevantMessages) {
    const stLower = m.status.toLowerCase();
    const isOpenOrPending = stLower === 'open' || stLower === 'pending';
    let category: ExecutionTimelineEventCategory = 'decision';
    let actor = 'O';
    let title: string = m.kind;
    let severity: ExecutionTimelineEventSeverity = 'info';
    if (m.kind === 'scope_escalation') {
      actor = 'A';
      title = 'エスカレーション';
      severity = stLower === 'open' ? 'warn' : 'info';
    } else if (m.kind === 'product_quality_alert') {
      actor = 'Q';
      title = '品質アラート';
      severity = stLower === 'open' ? 'error' : 'warn';
    } else if (m.kind === 'human_decision_request') {
      actor = 'O';
      title = '人間判断リクエスト';
      severity = isOpenOrPending ? 'warn' : 'info';
    } else if (m.kind === 'human_decision') {
      actor = 'H';
      title = '人間判断';
      severity = 'success';
    } else if (m.kind === 'code_review_feedback') {
      actor = 'Q';
      title = 'レビュー指摘';
      severity = 'warn';
    } else if (m.kind === 'review_result') {
      actor = 'Q';
      title = '品質判定';
      severity = /reject|fail/i.test(m.status) ? 'error' : 'success';
    } else if (m.kind === 'integration_outcome') {
      actor = 'M';
      title = '統合結果';
      severity = /fail|conflict|error/i.test(m.status) ? 'error' : 'success';
    } else if (m.kind === 'review_submission') {
      category = 'log';
      actor = 'A';
      title = 'レビュー提出';
      severity = 'info';
    } else if (m.kind === 'evaluation_baseline') {
      category = 'log';
      actor = 'M';
      title = '評価ベースライン';
      severity = 'info';
    }
    rawTimelineEvents.push({
      id: `msg:${m.id}`,
      timestamp: m.createdAt,
      category,
      kind: m.kind,
      actor,
      workOrderId: m.workOrderId || null,
      status: m.status,
      severity,
      title,
      detail: extractProtocolDetail(m.payloadJson),
    });
  }
  for (const s of spans) {
    const dur = s.status === 'RUNNING'
      ? computeElapsedMs(s.startedAt, nowMs)
      : Math.max(0, s.durationMs ?? 0);
    const severity: ExecutionTimelineEventSeverity =
      s.status === 'PASSED' ? 'success'
      : (s.status === 'FAILED' || s.status === 'HALTED') ? 'error'
      : s.status === 'BLOCKED' ? 'warn'
      : 'info';
    rawTimelineEvents.push({
      id: `span:${s.spanId}`,
      timestamp: s.endedAt ?? s.startedAt,
      category: 'log',
      kind: s.stage,
      actor: s.actor,
      workOrderId: s.workOrderId || null,
      status: s.status,
      severity,
      title: `${stageToProcessCategory(s.stage)} (${s.stage} #${s.attemptNo})`,
      detail: s.detailSummary ? sanitizeTelemetryText(s.detailSummary, 160) : null,
      durationMs: dur,
    });
  }

  const sinceIso = opts?.sinceIso;
  const timelineEvents = rawTimelineEvents
    .filter((ev) => !sinceIso || ev.timestamp >= sinceIso)
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.id.localeCompare(b.id))
    .slice(-200);

  const activeBallHolders: ActiveBallHolderView[] = spans
    .filter((s) => s.status === 'RUNNING')
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    .map((s) => ({
      spanId: s.spanId,
      workOrderId: s.workOrderId,
      actor: s.actor,
      stage: s.stage,
      startedAt: s.startedAt,
      elapsedMs: computeElapsedMs(s.startedAt, nowMs),
      attemptNo: s.attemptNo,
      model: s.model,
      detailSummary: s.detailSummary,
    }));

  const activeByActor: Record<string, number> = {};
  for (const h of activeBallHolders) {
    activeByActor[h.actor] = (activeByActor[h.actor] ?? 0) + 1;
  }

  const stageBuckets = new Map<string, StageTelemetrySummary>();
  const processBuckets = new Map<string, {
    summary: TaskProcessTelemetrySummary;
    hasRunning: boolean;
    latestStatus: ExecutionSpanStatus;
  }>();
  const taskBuckets = new Map<string, {
    summary: TaskTelemetrySummary;
    hasRunning: boolean;
    runningActor: ExecutionActor | null;
    runningStage: string | null;
    latestActor: ExecutionActor;
    latestStage: string;
    latestStatus: ExecutionSpanStatus;
  }>();

  let totalDurationMs = 0;
  let totalInput = 0;
  let totalCached = 0;
  let totalOutput = 0;
  let totalCost = 0;

  for (const s of spans) {
    const dur = s.status === 'RUNNING'
      ? computeElapsedMs(s.startedAt, nowMs)
      : Math.max(0, s.durationMs ?? 0);
    const tokSum = s.inputTokens + s.cachedTokens + s.outputTokens;
    const updatedAt = s.endedAt ?? s.startedAt;

    totalDurationMs += dur;
    totalInput += s.inputTokens;
    totalCached += s.cachedTokens;
    totalOutput += s.outputTokens;
    totalCost += s.costJpy;

    const stageKey = `${s.stage}::${s.actor}`;
    const sb = stageBuckets.get(stageKey) ?? {
      stage: s.stage,
      actor: s.actor,
      count: 0,
      runningCount: 0,
      passedCount: 0,
      failedCount: 0,
      totalDurationMs: 0,
      avgDurationMs: 0,
      inputTokens: 0,
      cachedTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costJpy: 0,
    };
    sb.count += 1;
    if (s.status === 'RUNNING') sb.runningCount += 1;
    else if (s.status === 'PASSED') sb.passedCount += 1;
    else sb.failedCount += 1;
    sb.totalDurationMs += dur;
    sb.inputTokens += s.inputTokens;
    sb.cachedTokens += s.cachedTokens;
    sb.outputTokens += s.outputTokens;
    sb.totalTokens += tokSum;
    sb.costJpy = roundCost(sb.costJpy + s.costJpy);
    stageBuckets.set(stageKey, sb);

    const category = stageToProcessCategory(s.stage);
    const procKey = `${s.workOrderId}::${category}`;
    const pb = processBuckets.get(procKey) ?? {
      summary: {
        workOrderId: s.workOrderId,
        category,
        actor: s.actor,
        status: s.status,
        count: 0,
        totalDurationMs: 0,
        inputTokens: 0,
        cachedTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        costJpy: 0,
        firstStartedAt: s.startedAt,
        lastUpdatedAt: updatedAt,
      },
      hasRunning: false,
      latestStatus: s.status,
    };
    pb.summary.count += 1;
    pb.summary.totalDurationMs += dur;
    pb.summary.inputTokens += s.inputTokens;
    pb.summary.cachedTokens += s.cachedTokens;
    pb.summary.outputTokens += s.outputTokens;
    pb.summary.totalTokens += tokSum;
    pb.summary.costJpy = roundCost(pb.summary.costJpy + s.costJpy);
    if (s.startedAt < pb.summary.firstStartedAt) pb.summary.firstStartedAt = s.startedAt;
    if (s.status === 'RUNNING') {
      pb.hasRunning = true;
      pb.summary.actor = s.actor;
    }
    if (updatedAt >= pb.summary.lastUpdatedAt) {
      pb.summary.lastUpdatedAt = updatedAt;
      pb.latestStatus = s.status;
      if (!pb.hasRunning) pb.summary.actor = s.actor;
    }
    processBuckets.set(procKey, pb);

    const tb = taskBuckets.get(s.workOrderId) ?? {
      summary: {
        workOrderId: s.workOrderId,
        chatSessionId: s.chatSessionId,
        currentActor: s.actor,
        currentStage: s.stage,
        status: s.status,
        spanCount: 0,
        totalDurationMs: 0,
        inputTokens: 0,
        cachedTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        costJpy: 0,
        stageCounts: {},
        firstStartedAt: s.startedAt,
        lastUpdatedAt: updatedAt,
      },
      hasRunning: false,
      runningActor: null,
      runningStage: null,
      latestActor: s.actor,
      latestStage: s.stage,
      latestStatus: s.status,
    };
    tb.summary.spanCount += 1;
    tb.summary.totalDurationMs += dur;
    tb.summary.inputTokens += s.inputTokens;
    tb.summary.cachedTokens += s.cachedTokens;
    tb.summary.outputTokens += s.outputTokens;
    tb.summary.totalTokens += tokSum;
    tb.summary.costJpy = roundCost(tb.summary.costJpy + s.costJpy);
    tb.summary.stageCounts[s.stage] = (tb.summary.stageCounts[s.stage] ?? 0) + 1;
    if (!tb.summary.chatSessionId && s.chatSessionId) tb.summary.chatSessionId = s.chatSessionId;
    if (s.startedAt < tb.summary.firstStartedAt) tb.summary.firstStartedAt = s.startedAt;
    if (s.status === 'RUNNING') {
      tb.hasRunning = true;
      tb.runningActor = s.actor;
      tb.runningStage = s.stage;
    }
    if (updatedAt >= tb.summary.lastUpdatedAt) {
      tb.summary.lastUpdatedAt = updatedAt;
      tb.latestActor = s.actor;
      tb.latestStage = s.stage;
      tb.latestStatus = s.status;
    }
    taskBuckets.set(s.workOrderId, tb);
  }

  for (const sb of stageBuckets.values()) {
    sb.avgDurationMs = sb.count > 0 ? Math.round(sb.totalDurationMs / sb.count) : 0;
  }

  const processSummaries: TaskProcessTelemetrySummary[] = [...processBuckets.values()]
    .map((pb) => {
      pb.summary.status = pb.hasRunning ? 'RUNNING' : pb.latestStatus;
      return pb.summary;
    })
    .sort((a, b) =>
      a.firstStartedAt.localeCompare(b.firstStartedAt)
      || a.lastUpdatedAt.localeCompare(b.lastUpdatedAt)
      || a.workOrderId.localeCompare(b.workOrderId)
      || a.category.localeCompare(b.category),
    );

  // Select the most recent `limitTasks` tasks, then present them chronologically (oldest top -> newest bottom).
  const taskSummaries: TaskTelemetrySummary[] = [...taskBuckets.values()]
    .map((tb) => {
      const s = tb.summary;
      s.currentActor = tb.hasRunning && tb.runningActor ? tb.runningActor : tb.latestActor;
      s.currentStage = tb.hasRunning && tb.runningStage ? tb.runningStage : tb.latestStage;
      s.status = tb.hasRunning ? 'RUNNING' : tb.latestStatus;
      return s;
    })
    .sort((a, b) => b.lastUpdatedAt.localeCompare(a.lastUpdatedAt) || a.workOrderId.localeCompare(b.workOrderId))
    .slice(0, limitTasks)
    .sort((a, b) =>
      a.firstStartedAt.localeCompare(b.firstStartedAt)
      || a.lastUpdatedAt.localeCompare(b.lastUpdatedAt)
      || a.workOrderId.localeCompare(b.workOrderId),
    );

  const stageSummary = [...stageBuckets.values()].sort(
    (a, b) => b.totalDurationMs - a.totalDurationMs || a.stage.localeCompare(b.stage),
  );

  const buildSubStageRollup = (rows: readonly ExecutionSpanRecord[]): StageTelemetrySummary[] => {
    const map = new Map<string, StageTelemetrySummary>();
    for (const s of rows) {
      const dur = s.status === 'RUNNING'
        ? computeElapsedMs(s.startedAt, nowMs)
        : Math.max(0, s.durationMs ?? 0);
      const tokSum = s.inputTokens + s.cachedTokens + s.outputTokens;
      const key = `${s.stage}::${s.actor}`;
      const bucket = map.get(key) ?? {
        stage: s.stage,
        actor: s.actor,
        count: 0,
        runningCount: 0,
        passedCount: 0,
        failedCount: 0,
        totalDurationMs: 0,
        avgDurationMs: 0,
        inputTokens: 0,
        cachedTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        costJpy: 0,
      };
      bucket.count += 1;
      if (s.status === 'RUNNING') bucket.runningCount += 1;
      else if (s.status === 'PASSED') bucket.passedCount += 1;
      else bucket.failedCount += 1;
      bucket.totalDurationMs += dur;
      bucket.inputTokens += s.inputTokens;
      bucket.cachedTokens += s.cachedTokens;
      bucket.outputTokens += s.outputTokens;
      bucket.totalTokens += tokSum;
      bucket.costJpy = roundCost(bucket.costJpy + s.costJpy);
      map.set(key, bucket);
    }
    const list = [...map.values()];
    for (const b of list) b.avgDurationMs = b.count > 0 ? Math.round(b.totalDurationMs / b.count) : 0;
    return list.sort((a, b) => b.totalDurationMs - a.totalDurationMs || a.stage.localeCompare(b.stage));
  };
  const subStageSummary = buildSubStageRollup(childSpans);
  const childSpansByTask = new Map<string, ExecutionSpanRecord[]>();
  for (const s of childSpans) {
    const list = childSpansByTask.get(s.workOrderId) ?? [];
    list.push(s);
    childSpansByTask.set(s.workOrderId, list);
  }
  const subStagesByTask: Record<string, StageTelemetrySummary[]> = {};
  for (const [woId, rows] of childSpansByTask.entries()) {
    subStagesByTask[woId] = buildSubStageRollup(rows);
  }

  const toLocalHourBucket = (iso: string): { hourKey: string; label: string } | null => {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return null;
    const d = new Date(ms);
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    return { hourKey: `${mm}-${dd} ${hh}:00`, label: `${hh}時` };
  };
  const isLocalExecutionStage = (stage: ExecutionStage, costJpy: number): boolean => (
    stage === 'verify_unit'
    || stage === 'merge'
    || stage === 'context_pack'
    || ((stage === 'verify_integration' || stage === 'e2e') && costJpy === 0)
  );

  const hourlyMap = new Map<string, ExecutionHourlyBucket>();
  const ensureHourly = (iso: string): ExecutionHourlyBucket | null => {
    const info = toLocalHourBucket(iso);
    if (!info) return null;
    let bucket = hourlyMap.get(info.hourKey);
    if (!bucket) {
      bucket = {
        hourKey: info.hourKey,
        label: info.label,
        spans: 0,
        failCount: 0,
        inferMs: 0,
        localMs: 0,
        inputTokens: 0,
        cachedTokens: 0,
        outputTokens: 0,
        costJpy: 0,
        attachmentBytes: 0,
        attachmentCount: 0,
        byTask: {},
      };
      hourlyMap.set(info.hourKey, bucket);
    }
    return bucket;
  };

  const actorMap = new Map<ExecutionActor, ActorTelemetrySummary>();
  for (const s of spans) {
    const dur = s.status === 'RUNNING'
      ? computeElapsedMs(s.startedAt, nowMs)
      : Math.max(0, s.durationMs ?? 0);
    const isFail = s.status === 'FAILED' || s.status === 'HALTED' || s.status === 'BLOCKED';
    const isLocal = isLocalExecutionStage(s.stage, s.costJpy);
    const tokSum = s.inputTokens + s.cachedTokens + s.outputTokens;

    const hb = ensureHourly(s.startedAt);
    if (hb) {
      hb.spans += 1;
      if (isFail) hb.failCount += 1;
      if (isLocal) hb.localMs += dur;
      else hb.inferMs += dur;
      hb.inputTokens += s.inputTokens;
      hb.cachedTokens += s.cachedTokens;
      hb.outputTokens += s.outputTokens;
      hb.costJpy = roundCost(hb.costJpy + s.costJpy);
      const taskKey = s.workOrderId || 'repo-main';
      const tb = hb.byTask[taskKey] ?? { inferMs: 0, localMs: 0, spans: 0, failCount: 0 };
      tb.spans += 1;
      if (isFail) tb.failCount += 1;
      if (isLocal) tb.localMs += dur;
      else tb.inferMs += dur;
      hb.byTask[taskKey] = tb;
    }

    const ab = actorMap.get(s.actor) ?? {
      actor: s.actor,
      count: 0,
      failedCount: 0,
      totalDurationMs: 0,
      inputTokens: 0,
      cachedTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costJpy: 0,
    };
    ab.count += 1;
    if (isFail) ab.failedCount += 1;
    ab.totalDurationMs += dur;
    ab.inputTokens += s.inputTokens;
    ab.cachedTokens += s.cachedTokens;
    ab.outputTokens += s.outputTokens;
    ab.totalTokens += tokSum;
    ab.costJpy = roundCost(ab.costJpy + s.costJpy);
    actorMap.set(s.actor, ab);
  }

  const attachments: ExecutionAttachmentSummary[] = [];
  for (const att of sessionAttachments) {
    const info = toLocalHourBucket(att.createdAt);
    const hourKey = info?.hourKey ?? '';
    attachments.push({
      id: att.id,
      mediaType: att.mediaType,
      sizeBytes: Math.max(0, Math.trunc(att.sizeBytes)),
      createdAt: att.createdAt,
      hourKey,
    });
    const hb = ensureHourly(att.createdAt);
    if (hb) {
      hb.attachmentBytes += Math.max(0, Math.trunc(att.sizeBytes));
      hb.attachmentCount += 1;
    }
  }

  const hourlyBuckets = [...hourlyMap.values()]
    .sort((a, b) => a.hourKey.localeCompare(b.hourKey))
    .slice(-24);

  const actorSummaries = [...actorMap.values()].sort(
    (a, b) => b.totalDurationMs - a.totalDurationMs || a.actor.localeCompare(b.actor),
  );

  const batches: IntegrationBatchTelemetrySummary[] = [...integrationBatches]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.createdAt.localeCompare(a.createdAt))
    .slice(0, 20)
    .map((b) => ({
      batchId: b.batchId,
      status: b.status,
      stagedSlugs: [...b.stagedSlugs],
      triageAttempts: Math.max(0, Math.trunc(b.triageAttempts)),
      failureReason: b.failureReason ? sanitizeTelemetryText(b.failureReason, 220) : null,
      createdAt: b.createdAt,
      updatedAt: b.updatedAt,
    }));

  return {
    generatedAt: new Date(nowMs).toISOString(),
    chatSessionId: chatSessionId ?? null,
    ...(sidebar ? { sidebar } : {}),
    ...(verified.size ? { verifiedImplementations: [...verified] } : {}),
    activeBallHolders,
    workerFanOut: {
      totalTasks: taskBuckets.size,
      activeWorkers: activeBallHolders.length,
      activeByActor,
    },
    governance,
    taskInteractions,
    integrationInteractions,
    timelineEvents,
    stageSummary,
    subStageSummary,
    subStagesByTask,
    processSummaries,
    taskSummaries,
    hourlyBuckets,
    attachments,
    actorSummaries,
    batches,
    totals: {
      spanCount: spans.length,
      totalDurationMs,
      inputTokens: totalInput,
      cachedTokens: totalCached,
      outputTokens: totalOutput,
      totalTokens: totalInput + totalCached + totalOutput,
      costJpy: roundCost(totalCost),
    },
    mermaid: buildSwarmMermaidDiagram(spans, activeItems),
  };
}

function fmtDuration(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  if (safe < 1000) return `${safe}ms`;
  const sec = safe / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const totalSec = Math.round(sec);
  const mins = Math.floor(totalSec / 60);
  const rem = totalSec % 60;
  return `${mins}m ${String(rem).padStart(2, '0')}s`;
}

function fmtTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2)}M`;
  if (count >= 1000) return `${(count / 1000).toFixed(1)}k`;
  return String(Math.max(0, Math.trunc(count)));
}

function fmtCost(jpy: number): string {
  return `¥${roundCost(jpy).toFixed(1)}`;
}

/** Renders a human-readable Markdown STATSPACK report with Mermaid diagram and summary tables. */
export function renderExecutionTelemetryMarkdown(report: ExecutionTelemetryReport): string {
  const processLabels: Record<ExecutionProcessCategory, string> = {
    '環境構築': 'Setup', '調査': 'Research', '実装': 'Implementation',
    '調査・実装': 'Research and implementation', 'コードテスト': 'Code tests',
    'レビュー単体': 'Unit review', 'レビュー全体': 'Full review', '統合': 'Integration',
  };
  const holders = report.activeBallHolders.length > 0
    ? report.activeBallHolders.map((h) => `${h.actor}:${h.stage}(${h.workOrderId} #${h.attemptNo})`).join(', ')
    : 'None (idle)';

  const g = report.governance;
  const govParts: string[] = [];
  if (g.escalationCount > 0) govParts.push(`Escalations: ${g.escalationCount}${g.openEscalationCount > 0 ? ` (open: ${g.openEscalationCount})` : ''}`);
  if (g.decisionCount > 0) govParts.push(`Decisions: ${g.decisionCount} (O:${g.tier2DecisionCount} / H:${g.tier3DecisionCount})`);
  if (g.alertCount > 0) govParts.push(`Alerts: ${g.alertCount}${g.openAlertCount > 0 ? ` (open: ${g.openAlertCount})` : ''}`);
  if (g.humanDecisionRequestCount > 0) govParts.push(`Human decisions: ${g.humanDecisionRequestCount}${g.pendingHumanDecisionCount > 0 ? ` (pending: ${g.pendingHumanDecisionCount})` : ''}`);
  if (g.inspectCount > 0) govParts.push(`Inspections: ${g.inspectCount}`);

  const hotspots = Object.values(report.taskInteractions)
    .filter((ix) => ix.isHotspot)
    .sort((a, b) => b.hotspotScore - a.hotspotScore || a.workOrderId.localeCompare(b.workOrderId));

  const lines: string[] = [
    '### 📊 Execution flow & STATSPACK',
    `- **Owner:** ${holders} | **Active workers:** ${report.workerFanOut.activeWorkers} / **Tasks:** ${report.workerFanOut.totalTasks}`,
    `- **Totals:** ${report.totals.spanCount} | Duration ${fmtDuration(report.totals.totalDurationMs)} | Tokens ${fmtTokens(report.totals.totalTokens)} | Cost ${fmtCost(report.totals.costJpy)}`,
    ...(govParts.length > 0 ? [`- **Orchestrator decisions:** ${govParts.join(' | ')}`] : []),
    ...(hotspots.length > 0
      ? [`- **Hotspots:** ${hotspots.map((h) => `\`${h.workOrderId}\` (directives: ${h.directivesFromO}/requests: ${h.requestsToO}/rework: ${h.reworkCount})`).join(', ')}`]
      : []),
    '',
    '```mermaid',
    report.mermaid,
    '```',
  ];

  if (report.processSummaries.length > 0) {
    lines.push(
      '',
      '#### Tasks and processes in execution order',
      '| Task | Process | Status | Runs | Duration | Tokens (In / Cache / Out) | Cost |',
      '| :--- | :--- | :--- | ---: | ---: | ---: | ---: |',
    );
    for (const p of report.processSummaries) {
      lines.push(
        `| \`${p.workOrderId}\` | ${processLabels[p.category]} | \`${p.status}\` | ${p.count} | ${fmtDuration(p.totalDurationMs)} | ${fmtTokens(p.inputTokens)} / ${fmtTokens(p.cachedTokens)} / ${fmtTokens(p.outputTokens)} | ${fmtCost(p.costJpy)} |`,
      );
    }
  } else if (report.taskSummaries.length > 0) {
    lines.push(
      '',
      '#### Tasks in execution order',
      '| Task | Owner | Status | Runs | Duration | Tokens (In / Cache / Out) | Cost |',
      '| :--- | :--- | :--- | ---: | ---: | ---: | ---: |',
    );
    for (const t of report.taskSummaries) {
      lines.push(
        `| \`${t.workOrderId}\` | \`${t.currentActor}:${t.currentStage}\` | \`${t.status}\` | ${t.spanCount} | ${fmtDuration(t.totalDurationMs)} | ${fmtTokens(t.inputTokens)} / ${fmtTokens(t.cachedTokens)} / ${fmtTokens(t.outputTokens)} | ${fmtCost(t.costJpy)} |`,
      );
    }
  } else {
    lines.push('', '_No execution spans recorded yet._');
  }

  if (report.stageSummary.length > 0) {
    lines.push(
      '',
      '#### Stage totals',
      '| Stage | Owner | Runs | Pass/fail | Total time | Mean time | Tokens | Cost |',
      '| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: |',
    );
    for (const s of report.stageSummary) {
      lines.push(
        `| \`${s.stage}\` | \`${s.actor}\` | ${s.count} | ${s.passedCount}/${s.failedCount} | ${fmtDuration(s.totalDurationMs)} | ${fmtDuration(s.avgDurationMs)} | ${fmtTokens(s.totalTokens)} | ${fmtCost(s.costJpy)} |`,
      );
    }
  }

  if (report.subStageSummary.length > 0) {
    lines.push(
      '',
      '#### Bottlenecks by phase',
      '| Phase | Owner | Runs | Total time | Mean time | Tokens | Cost |',
      '| :--- | :--- | ---: | ---: | ---: | ---: | ---: |',
    );
    for (const s of report.subStageSummary) {
      lines.push(
        `| \`${s.stage}\` | \`${s.actor}\` | ${s.count} | ${fmtDuration(s.totalDurationMs)} | ${fmtDuration(s.avgDurationMs)} | ${fmtTokens(s.totalTokens)} | ${fmtCost(s.costJpy)} |`,
      );
    }
  }

  return lines.join('\n');
}
