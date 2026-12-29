import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import type { SQLInputValue, StatementSync } from 'node:sqlite';
import { assertSafeSlug, isPlainObject, normalizeWinPath, SAFE_SLUG_PATTERN } from '../../config.js';
import type { ActiveTaskStatus, TaskPhase } from './task-status-reader.js';
import type { TaskComplexity, TrialRecord, VerificationResult } from '../../types.js';
import type { ForgeExitReason, LedgerEntry } from '../../observability/cost/usage-cost.js';

// Load node:sqlite via createRequire because Vitest 2.1 / vite-node strips "node:" from static ESM imports.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

export const STATE_DB_REL_PATH = '.crucible-runtime/crucible.db';
export const STATE_DB_SCHEMA_VERSION = 19;
export const DEFAULT_BUSY_TIMEOUT_MS = 5000;
export const MAX_TASK_EVENTS = 1000;

export interface TaskEventRecord {
  id: number; timestamp: string; slug: string; eventType: string; phase?: TaskPhase; detail?: string;
}
export interface TaskEventInput {
  slug: string; eventType: string; phase?: TaskPhase; detail?: string; timestamp?: string;
}
export interface TaskStatusEventOption {
  eventType?: string; phase?: TaskPhase; detail?: string; timestamp?: string;
}
export interface LedgerFilter { kind?: 'usage' | 'lifecycle'; slug?: string; feature?: string; }
export interface SeedLegacyOptions { usageLedgerRel?: string; includeStatusJson?: boolean; force?: boolean; }
export interface SeedLegacyResult { importedLedgerCount: number; importedStatusCount: number; skippedUnchanged: boolean; }
export interface RebuildStateDbOptions { usageJsonlPath?: string; usageLedgerRel?: string; includeStatusJson?: boolean; force?: boolean; }
export interface RebuildStateDbResult { dbPath: string; importedStatusCount: number; importedLedgerCount: number; }
export interface StateChangeMarker {
  maxEventId: number; latestStatusUpdatedAt: string | null; ledgerCount: number; latestCacheUpdatedAt: string | null;
}
export interface OpenStateDbOptions { busyTimeoutMs?: number; readonly?: boolean; }
export interface CacheBatchEntry { key: string; value: string; updatedAt?: string; }

export type OrchestratorStage =
  | 'DESIGN_QUEUED' | 'DESIGNING' | 'AWAITING_DESIGN_APPROVAL'
  | 'IMPL_QUEUED' | 'IMPLEMENTING' | 'REVIEW_QUEUED' | 'REVIEWING' | 'VERIFY_FAILED'
  | 'MERGE_QUEUED' | 'AWAITING_MERGE_APPROVAL' | 'MERGING' | 'STAGED'
  | 'MERGED' | 'DISCARDED' | 'BLOCKED';
export type OrchestratorLane = 'design' | 'impl' | 'review' | 'merge';
export type OrchestratorSessionStatus = 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
export type OrchestratorGateMode = 'auto' | 'manual';
export interface OrchestratorGatePolicy {
  designApproval: OrchestratorGateMode;
  mergeApproval: OrchestratorGateMode;
}
export interface OrchestratorItemRecord {
  id: string;
  slug: string;
  title: string;
  requestText: string;
  sourceChatId: string | null;
  complexity: TaskComplexity;
  stage: OrchestratorStage;
  scopeGlobs: string[];
  dependsOn: string[];
  gatePolicy: OrchestratorGatePolicy;
  priority: number;
  activeSessionId: string | null;
  specPath: string | null;
  blockedReason: string | null;
  integrationBatchId?: string | null;
  targetBranch?: string | null;
  workerProfile?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type IntegrationBatchStatus =
  | 'COLLECTING'
  | 'STAGING'
  | 'INTEGRATION_VERIFYING'
  | 'INTEGRATION_REVIEWING'
  | 'READY_TO_PROMOTE'
  | 'PROMOTED'
  | 'FAILED'
  | 'DISCARDED';

export interface IntegrationBatchRecord {
  batchId: string;
  chatSessionId: string;
  chatWorktreeSlug: string;
  stagingSlug: string | null;
  stagingBranch: string | null;
  baseCommitSha: string | null;
  status: IntegrationBatchStatus;
  stagedSlugs: string[];
  integrationHeadSha: string | null;
  verifiedChatHeadSha?: string | null;
  verifiedStagingHeadSha?: string | null;
  triageAttempts: number;
  failureReason: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface OrchestratorSessionRecord {
  id: string;
  itemId: string;
  slug: string;
  lane: OrchestratorLane;
  status: OrchestratorSessionStatus;
  claimedScopes: string[];
  workerRef: string | null;
  startedAt: string;
  endedAt: string | null;
  note: string | null;
}
export type LifecycleClaimStatus = 'CLAIMED' | 'COMPLETED' | 'FAILED' | 'UNCERTAIN';
export interface LifecycleActionClaimRecord {
  claimId: string; actionKey: string; actionKind: string; targetRef: string; triggerSource: string; status: LifecycleClaimStatus;
  evidenceJson: string; detail: string | null; createdAt: string; updatedAt: string; completedAt: string | null;
}
export interface ClaimLifecycleActionInput {
  claimId?: string; actionKey: string; actionKind: string; targetRef: string; triggerSource: string;
  initialStatus?: 'CLAIMED' | 'COMPLETED'; evidenceJson?: string; detail?: string | null; now?: string;
}
export type ClaimLifecycleActionResult = { claimed: true; claim: LifecycleActionClaimRecord } | { claimed: false; claim: LifecycleActionClaimRecord; conflict: LifecycleActionClaimRecord };

export type WorkOrderStatus = 'ACTIVE' | 'PAUSED' | 'BLOCKED_ON_RULING' | 'APPROVED' | 'AWAITING_HUMAN_APPROVAL' | 'MERGED' | 'CANCELLED';
export interface InspectionInput {
  inspectionId: string;
  revision: number;
  files: { path: string; hash: string; writable: boolean }[];
  instruction: string;
}

export interface WorkOrderRecord {
  id: string;
  revision: number;
  title: string;
  purpose: string;
  acceptanceCriteria: string[];
  domainIds: string[];
  publicContracts: string[];
  dependsOn: string[];
  nonGoals: string[];
  status: WorkOrderStatus;
  rulingRef: string | null;
  baselineHash: string;
  physicalScopeGlobs: string[];
  /** Ontology grants before an explicit file restriction. */
  fileScopeGrants?: string[];
  inspectionInput?: InspectionInput;
  complexity: TaskComplexity;
  attachmentIds: string[];
  sessionId: string | null;
  workerProfile?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SessionAttachmentRecord {
  id: string;
  sessionId: string;
  orderIndex: number;
  mediaType: string;
  sizeBytes: number;
  sha256: string;
  physicalPath: string;
  createdAt: string;
}

export type ProductRulingAuthorityTier = 'tier2_orchestrator' | 'tier3_human';
export interface ProductRulingRecord {
  id: string;
  authorityTier: ProductRulingAuthorityTier;
  triggerKind: string;
  triggerId: string | null;
  affectedWorkOrders: string[];
  decisionSummary: string;
  rationale: string;
  criteriaUpdates: string[];
  humanDecisionRef: string | null;
  createdAt: string;
}

export type ProtocolMessageKind =
  | 'pdm_relay'
  | 'pm_goal'
  | 'pm_plan'
  | 'pm_progress'
  | 'pm_signal'
  | 'pm_direction'
  | 'pm_correction'
  | 'maintenance_session'
  | 'quality_change'
  | 'scope_change'
  | 'human_decision_request'
  | 'human_decision'
  | 'evaluation_baseline'
  | 'review_submission'
  | 'code_review_feedback'
  | 'product_quality_alert'
  | 'scope_escalation'
  | 'review_result'
  | 'integration_outcome';

export interface ProtocolMessageRecord {
  id: string;
  kind: ProtocolMessageKind;
  workOrderId: string;
  revision: number;
  baselineHash: string | null;
  headSha: string | null;
  status: string;
  payloadJson: string;
  createdAt: string;
  updatedAt: string;
}

export interface KnowledgeFtsRow {
  docId: string;
  audience: 'orchestrator' | 'implementation';
  sourceKind: 'knowledge_card' | 'product_ruling' | 'work_order';
  title: string;
  body: string;
  tags: string;
}

export interface KnowledgeFtsSearchHit {
  docId: string;
  audience: 'orchestrator' | 'implementation';
  sourceKind: 'knowledge_card' | 'product_ruling' | 'work_order';
  rank: number;
}

export type ExecutionActor = 'E' | 'H' | 'O' | 'M' | 'A' | 'Q' | 'R';
export type ExecutionStage =
  | 'environment'
  | 'coord_turn'
  | 'coord_inspect'
  | 'scout'
  | 'run'
  | 'run_fix'
  | 'run_review_fix'
  | 'verify_unit'
  | 'verify_integration'
  | 'e2e'
  | 'review_diff'
  | 'review_product'
  | 'merge'
  | 'context_pack'
  | 'agy_boot'
  | 'investigate_plan'
  | 'implement_edit'
  | 'self_check'
  | 'review_blackbox_gen'
  | 'review_blackbox_exec'
  | 'review_audit';
export type ExecutionSpanStatus = 'RUNNING' | 'PASSED' | 'FAILED' | 'BLOCKED' | 'HALTED';

export interface ExecutionSpanRecord {
  spanId: string;
  chatSessionId: string | null;
  workOrderId: string;
  revision: number;
  parentSpanId: string | null;
  actor: ExecutionActor;
  stage: ExecutionStage;
  status: ExecutionSpanStatus;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  costJpy: number;
  attemptNo: number;
  model: string | null;
  detailSummary: string | null;
}

export interface FinishExecutionSpanPatch {
  status: Exclude<ExecutionSpanStatus, 'RUNNING'>;
  endedAt?: string;
  durationMs?: number;
  inputTokens?: number;
  cachedTokens?: number;
  outputTokens?: number;
  costJpy?: number;
  model?: string | null;
  detailSummary?: string | null;
}

/** One human assessment per candidate. Empty candidateSha means a manually identified result. */
export interface ProjectAssessment {
  workOrderId: string;
  candidateSha: string;
  decidedAt: string;
  aiApproved: boolean | null;
  decision: 'accepted' | 'rejected' | 'pending';
  repeatFeedback: number | null;
  repeatApproach: number | null;
  handoff: 'matched' | 'missed' | null;
  minutes: number | null;
  revision: number;
}

export interface ObservationFilter {
  ownerIds: readonly string[];
  fromIso: string;
  untilIso: string;
}

function observationWhere(filter: ObservationFilter | undefined, clauses: string[], params: SQLInputValue[],
  owner: 'slug' | 'work_order_id', time: 'started_at' | 'timestamp' | 'created_at', overlap = false): void {
  if (!filter) return;
  clauses.push(`${owner} IN (SELECT value FROM json_each(?))`, `${time} < ?`,
    overlap ? '(ended_at IS NULL OR ended_at >= ?)' : `${time} >= ?`);
  params.push(JSON.stringify(filter.ownerIds), filter.untilIso, filter.fromIso);
}

export interface ExecutionSpanFilter {
  historyFor?: { chatIds: readonly string[]; ownerIds: readonly string[] };
  overlap?: { fromIso: string; untilIso: string };
  observation?: ObservationFilter;
  workOrderId?: string;
  chatSessionId?: string;
  status?: ExecutionSpanStatus;
  stage?: ExecutionStage;
  sinceIso?: string;
  limit?: number;
  topLevelOnly?: boolean;
}

export interface OntologyPlaybookDbRecord {
  domainId: string;
  kind: 'WORKED' | 'DEAD_END';
  ref: string;
  summary: string;
  updatedAt: string;
}

export interface TrialDbRecord {
  slug: string;
  overallRecommendation: string;
  mergedCommitSha: string | null;
  pendingEvaluators: string[];
  trial: TrialRecord;
  reportMd: string;
  createdAt: string;
  updatedAt: string;
}

export interface DiscardDbRecord {
  id: string;
  slug: string;
  kind: 'discard' | 'revert';
  reason: string;
  changedFiles: string[];
  feature: string | null;
  subsystem: string | null;
  candidateCommitSha: string | null;
  revertedCommitSha: string | null;
  reportPath: string | null;
  reportMd: string;
  createdAt: string;
}

export interface ChatMemoryEntryRecord {
  entryId: string;
  sessionId: string;
  messageId: string;
  turnIndex: number;
  role: 'user' | 'assistant';
  rawText: string;
  sanitizedText: string;
  createdAt: string;
}

export interface ChatMemoryFtsRow {
  entryId: string;
  sessionId: string;
  role: 'user' | 'assistant';
  turnIndex: number;
  tokens: string;
}

export interface ChatMemoryFtsHit {
  entryId: string;
  sessionId: string;
  role: 'user' | 'assistant';
  turnIndex: number;
  rank: number;
}

export interface ChatSessionSummaryRecord {
  sessionId: string;
  summaryMd: string;
  messageCount: number;
  lastMessageId: string | null;
  updatedAt: string;
}

export interface StateDbHandle {
  observationMembership(): {
    items: (Pick<OrchestratorItemRecord, 'slug' | 'stage' | 'createdAt' | 'sourceChatId'> & Partial<Pick<OrchestratorItemRecord, 'blockedReason' | 'dependsOn'>>)[];
    orders: Pick<WorkOrderRecord, 'id' | 'status' | 'sessionId' | 'createdAt'>[];
    batches: Pick<IntegrationBatchRecord, 'chatSessionId' | 'chatWorktreeSlug' | 'status' | 'stagedSlugs' | 'createdAt' | 'updatedAt'>[];
  };
  close(): void;
  getMeta(key: string): string | null;
  setMeta(key: string, value: string): void;
  getTaskStatus(slug: string): ActiveTaskStatus | null;
  listTaskStatuses(): ActiveTaskStatus[];
  upsertTaskStatus(status: ActiveTaskStatus, event?: TaskStatusEventOption | false | null): void;
  deleteTaskStatus(slug: string, event?: TaskStatusEventOption): boolean;
  appendTaskEvent(input: TaskEventInput): TaskEventRecord;
  listTaskEvents(opts?: { observation?: ObservationFilter; slug?: string; afterId?: number; limit?: number; order?: 'asc' | 'desc'; stream?: 'task' | 'measurements'; eventTypes?: readonly string[] }): TaskEventRecord[];
  listLedgerEntries(filter?: LedgerFilter): LedgerEntry[];
  getLedgerEntry(id: string): LedgerEntry | null;
  hasUsageEntries(): boolean;
  insertLedgerEntries(entries: readonly LedgerEntry[]): number;
  updateLedgerEntry(entry: LedgerEntry): boolean;
  replaceLedgerEntries(entries: readonly LedgerEntry[]): number;
  getCache(key: string): string | null;
  setCache(key: string, value: string, updatedAt?: string): void;
  setCacheBatch(entries: ReadonlyArray<CacheBatchEntry>): void;
  runInTransaction<T>(fn: () => T): T;
  deleteCache(key: string): boolean;
  listCacheByPrefix(prefix: string): Array<{ key: string; value: string; updatedAt: string }>;
  deleteCacheByPrefix(prefix: string): number;
  seedLegacyState(opts?: SeedLegacyOptions): SeedLegacyResult;
  getLatestChangeMarker(): StateChangeMarker;
  getOrchestratorItem(id: string): OrchestratorItemRecord | null;
  getOrchestratorItemBySlug(slug: string): OrchestratorItemRecord | null;
  listOrchestratorItems(filter?: { stage?: string; slug?: string; includeTerminal?: boolean }): OrchestratorItemRecord[];
  upsertOrchestratorItem(item: OrchestratorItemRecord): void;
  getOrchestratorSession(id: string): OrchestratorSessionRecord | null;
  listOrchestratorSessions(filter?: { observation?: ObservationFilter; status?: string; lane?: string; itemId?: string }): OrchestratorSessionRecord[];
  upsertOrchestratorSession(session: OrchestratorSessionRecord): void;
  upsertIntegrationBatch(batch: IntegrationBatchRecord): void;
  getIntegrationBatch(batchId: string): IntegrationBatchRecord | null;
  getActiveIntegrationBatchForChat(chatSessionId: string): IntegrationBatchRecord | null;
  listIntegrationBatches(filter?: { chatSessionId?: string; includeTerminal?: boolean; promotedSince?: string }): IntegrationBatchRecord[];
  claimLifecycleAction(input: ClaimLifecycleActionInput): ClaimLifecycleActionResult;
  finalizeLifecycleActionClaim(claimId: string, status: 'COMPLETED' | 'FAILED' | 'UNCERTAIN', detail?: string, now?: string): LifecycleActionClaimRecord | null;
  listLifecycleActionClaims(filter?: { actionKey?: string; actionKind?: string; targetRef?: string; status?: LifecycleClaimStatus; limit?: number }): LifecycleActionClaimRecord[];
  getWorkOrder(id: string): WorkOrderRecord | null;
  listWorkOrders(filter?: { status?: WorkOrderStatus; includeTerminal?: boolean }): WorkOrderRecord[];
  upsertWorkOrder(record: WorkOrderRecord): void;
  insertSessionAttachment(record: SessionAttachmentRecord): void;
  getSessionAttachment(id: string): SessionAttachmentRecord | null;
  listSessionAttachments(sessionId: string): SessionAttachmentRecord[];
  getNextSessionAttachmentOrder(sessionId: string): number;
  getProductRuling(id: string): ProductRulingRecord | null;
  listProductRulings(filter?: { limit?: number }): ProductRulingRecord[];
  insertProductRuling(record: ProductRulingRecord): void;
  listProjectAssessments(): ProjectAssessment[];
  saveProjectAssessment(record: ProjectAssessment): void;
  getProtocolMessage(id: string): ProtocolMessageRecord | null;
  listProtocolMessages(filter?: { observation?: ObservationFilter; kind?: ProtocolMessageKind; workOrderId?: string; status?: string; limit?: number }): ProtocolMessageRecord[];
  upsertProtocolMessage(record: ProtocolMessageRecord): void;
  hasKnowledgeFts(): boolean;
  replaceKnowledgeFtsRows(rows: readonly KnowledgeFtsRow[]): void;
  searchKnowledgeFts(queryTokens: readonly string[], opts?: { audience?: 'orchestrator' | 'implementation'; limit?: number }): KnowledgeFtsSearchHit[];
  insertExecutionSpan(record: ExecutionSpanRecord): void;
  finishExecutionSpan(spanId: string, patch: FinishExecutionSpanPatch): ExecutionSpanRecord | null;
  listExecutionSpans(filter?: ExecutionSpanFilter): ExecutionSpanRecord[];
  getNextExecutionAttempt(workOrderId: string, stage: ExecutionStage): number;
  upsertOntologyPlaybookEntry(entry: { domainId: string; kind: 'WORKED' | 'DEAD_END'; ref: string; summary: string; updatedAt?: string }): boolean;
  removeOntologyPlaybookEntries(params: { domainId?: string; ref: string; kind?: 'WORKED' | 'DEAD_END' }): number;
  listOntologyPlaybookEntries(filter?: { domainId?: string; kind?: 'WORKED' | 'DEAD_END' }): OntologyPlaybookDbRecord[];
  upsertTrialRecord(record: { slug: string; overallRecommendation: string; mergedCommitSha: string | null; pendingEvaluators: readonly string[]; payloadJson: string; reportMd: string; createdAt: string; updatedAt: string }): void;
  getTrialRecord(slug: string): TrialDbRecord | null;
  listTrialRecords(): TrialDbRecord[];
  listTrialSummaries(filter: { fromIso: string; untilIso: string } | { slug: string }): Array<{
    slug: string; updatedAt: string; candidateSha: string; recommendation: string;
    canMerge: boolean; deterministicPassed: boolean; complete: boolean;
  }>;
  deleteTrialRecord(slug: string): boolean;
  insertDiscardRecord(record: Omit<DiscardDbRecord, 'id'> & { id?: string }): DiscardDbRecord;
  listDiscardRecords(filter?: { slug?: string; kind?: 'discard' | 'revert'; limit?: number }): DiscardDbRecord[];
  hasChatMemoryFts(): boolean;
  replaceSessionChatMemory(sessionId: string, entries: readonly ChatMemoryEntryRecord[], ftsRows: readonly ChatMemoryFtsRow[]): void;
  listChatMemoryEntries(sessionId: string): ChatMemoryEntryRecord[];
  deleteChatMemoryForSession(sessionId: string): void;
  searchChatMemoryFts(sessionId: string, queryTokens: readonly string[], opts?: { limit?: number }): ChatMemoryFtsHit[];
  getChatSessionSummary(sessionId: string): ChatSessionSummaryRecord | null;
  upsertChatSessionSummary(record: ChatSessionSummaryRecord): void;
}

const VALID_TASK_PHASES = new Set<TaskPhase>([
  'STARTED', 'WORKER_RUNNING', 'VERIFIED_READY', 'VERIFY_FAILED',
  'REVIEW_RUNNING', 'REVIEW_PASSED', 'REVIEW_ACTION_NEEDED',
]);
const VALID_EXIT_REASONS = new Set<ForgeExitReason>(['completed', 'timeout', 'verify_failed', 'quota', 'breaker', 'crash']);

const measurementTypes = new Set(['forge_input', 'review_timing']);
const measurementFilter = `event_type IN (${[...measurementTypes].map(type => `'${type}'`).join(', ')})`;
// Only pre-release databases can contain these rows in the decision stream.
const MOVE_MEASUREMENTS_SQL = `
INSERT INTO forge_measurements (timestamp, slug, event_type, phase, detail)
  SELECT timestamp, slug, event_type, phase, detail FROM task_events WHERE ${measurementFilter} ORDER BY id;
DELETE FROM task_events WHERE ${measurementFilter};`;
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS task_status (
  slug TEXT PRIMARY KEY, phase TEXT NOT NULL, base_ref TEXT, head_sha TEXT, verified_sha TEXT,
  verify_passed INTEGER, verify_attempts INTEGER NOT NULL DEFAULT 0, effort_excluded_failures INTEGER NOT NULL DEFAULT 0, last_conversation_id TEXT,
  initial_head_sha TEXT, resume_count INTEGER NOT NULL DEFAULT 0, last_exit_reason TEXT, last_log_path TEXT,
  verification_json TEXT, note TEXT NOT NULL, started_at TEXT, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ledger_entries (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, timestamp TEXT NOT NULL, slug TEXT NOT NULL, feature TEXT NOT NULL,
  role TEXT, provider TEXT, model TEXT, billing TEXT, rework INTEGER, event TEXT, payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ledger_kind_ts ON ledger_entries(kind, timestamp);
CREATE INDEX IF NOT EXISTS idx_ledger_slug_kind ON ledger_entries(slug, kind);
CREATE INDEX IF NOT EXISTS idx_ledger_feature_kind ON ledger_entries(feature, kind);
CREATE TABLE IF NOT EXISTS task_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL, slug TEXT NOT NULL,
  event_type TEXT NOT NULL, phase TEXT, detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_task_events_slug_id ON task_events(slug, id);
CREATE TABLE IF NOT EXISTS forge_measurements (
  id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL, slug TEXT NOT NULL,
  event_type TEXT NOT NULL, phase TEXT, detail TEXT
);
SAVEPOINT move_measurements;
${MOVE_MEASUREMENTS_SQL}
RELEASE move_measurements;
CREATE TABLE IF NOT EXISTS runtime_cache (key TEXT PRIMARY KEY, value_text TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS orchestrator_items (
  id TEXT PRIMARY KEY, slug TEXT NOT NULL, title TEXT NOT NULL, request_text TEXT NOT NULL,
  source_chat_id TEXT, complexity TEXT NOT NULL, stage TEXT NOT NULL,
  scope_globs_json TEXT NOT NULL, depends_on_json TEXT NOT NULL, gate_policy_json TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0, active_session_id TEXT, spec_path TEXT, blocked_reason TEXT,
  integration_batch_id TEXT, target_branch TEXT, worker_profile TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orch_items_stage_prio ON orchestrator_items(stage, priority DESC, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_orch_items_slug ON orchestrator_items(slug);
CREATE TABLE IF NOT EXISTS integration_batches (
  batch_id TEXT PRIMARY KEY,
  chat_session_id TEXT NOT NULL,
  chat_worktree_slug TEXT NOT NULL,
  staging_slug TEXT,
  staging_branch TEXT,
  base_commit_sha TEXT,
  status TEXT NOT NULL,
  staged_slugs_json TEXT NOT NULL DEFAULT '[]',
  integration_head_sha TEXT,
  verified_chat_head_sha TEXT,
  verified_staging_head_sha TEXT,
  triage_attempts INTEGER NOT NULL DEFAULT 0,
  failure_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_integ_batches_chat_status ON integration_batches(chat_session_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_integ_batches_promoted ON integration_batches(updated_at DESC, created_at DESC, batch_id DESC) WHERE status = 'PROMOTED';
CREATE TABLE IF NOT EXISTS orchestrator_sessions (
  id TEXT PRIMARY KEY, item_id TEXT NOT NULL, slug TEXT NOT NULL, lane TEXT NOT NULL,
  status TEXT NOT NULL, claimed_scopes_json TEXT NOT NULL, worker_ref TEXT,
  started_at TEXT NOT NULL, ended_at TEXT, note TEXT
);
CREATE INDEX IF NOT EXISTS idx_orch_sessions_status_lane ON orchestrator_sessions(status, lane);
CREATE INDEX IF NOT EXISTS idx_orch_sessions_item_id ON orchestrator_sessions(item_id);
CREATE TABLE IF NOT EXISTS lifecycle_action_claims (
  claim_id TEXT PRIMARY KEY, action_key TEXT NOT NULL, action_kind TEXT NOT NULL, target_ref TEXT NOT NULL, trigger_source TEXT NOT NULL,
  status TEXT NOT NULL, evidence_json TEXT NOT NULL, detail TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_lifecycle_claims_key_status ON lifecycle_action_claims(action_key, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_lifecycle_claims_target ON lifecycle_action_claims(target_ref, created_at ASC);
CREATE TABLE IF NOT EXISTS work_orders (
  id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 1, title TEXT NOT NULL, purpose TEXT NOT NULL,
  acceptance_criteria_json TEXT NOT NULL, domain_ids_json TEXT NOT NULL, public_contracts_json TEXT NOT NULL,
  depends_on_json TEXT NOT NULL, non_goals_json TEXT NOT NULL, status TEXT NOT NULL, ruling_ref TEXT,
  baseline_hash TEXT NOT NULL, physical_scope_json TEXT NOT NULL, file_scope_grants_json TEXT, inspection_input_json TEXT, complexity TEXT NOT NULL DEFAULT 'standard',
  attachment_ids_json TEXT NOT NULL DEFAULT '[]', session_id TEXT, worker_profile TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_work_orders_status ON work_orders(status, updated_at DESC);
CREATE TABLE IF NOT EXISTS session_attachments (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, order_index INTEGER NOT NULL,
  media_type TEXT NOT NULL, size_bytes INTEGER NOT NULL, sha256 TEXT NOT NULL,
  physical_path TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_attachments_session ON session_attachments(session_id, order_index ASC);
CREATE TABLE IF NOT EXISTS product_rulings (
  id TEXT PRIMARY KEY, authority_tier TEXT NOT NULL, trigger_kind TEXT NOT NULL, trigger_id TEXT,
  affected_work_orders_json TEXT NOT NULL, decision_summary TEXT NOT NULL, rationale TEXT NOT NULL,
  criteria_updates_json TEXT NOT NULL, human_decision_ref TEXT, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rulings_created ON product_rulings(created_at DESC);
CREATE TABLE IF NOT EXISTS project_assessments (
  work_order_id TEXT NOT NULL, candidate_sha TEXT NOT NULL, decided_at TEXT NOT NULL,
  ai_approved INTEGER CHECK (ai_approved IN (0, 1)),
  decision TEXT NOT NULL CHECK (decision IN ('accepted', 'rejected', 'pending')),
  repeat_feedback INTEGER CHECK (repeat_feedback >= 0), repeat_approach INTEGER CHECK (repeat_approach >= 0),
  handoff TEXT CHECK (handoff IN ('matched', 'missed')), minutes REAL CHECK (minutes >= 0),
  revision INTEGER NOT NULL CHECK (revision > 0),
  PRIMARY KEY (work_order_id, candidate_sha)
);
CREATE TABLE IF NOT EXISTS protocol_messages (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, work_order_id TEXT NOT NULL, revision INTEGER NOT NULL,
  baseline_hash TEXT, head_sha TEXT, status TEXT NOT NULL, payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_proto_msg_wo_kind ON protocol_messages(work_order_id, kind, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_proto_msg_kind_status ON protocol_messages(kind, status, created_at DESC);
CREATE TABLE IF NOT EXISTS execution_spans (
  span_id TEXT PRIMARY KEY,
  chat_session_id TEXT,
  work_order_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  parent_span_id TEXT,
  actor TEXT NOT NULL,
  stage TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  duration_ms INTEGER,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_jpy REAL NOT NULL DEFAULT 0,
  attempt_no INTEGER NOT NULL DEFAULT 1,
  model TEXT,
  detail_summary TEXT
);
CREATE INDEX IF NOT EXISTS idx_exec_spans_wo_started ON execution_spans(work_order_id, started_at ASC);
CREATE INDEX IF NOT EXISTS idx_exec_spans_chat_started ON execution_spans(chat_session_id, started_at ASC);
CREATE INDEX IF NOT EXISTS idx_exec_spans_status ON execution_spans(status, started_at DESC);
CREATE TABLE IF NOT EXISTS ontology_playbook_entries (
  domain_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  summary TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (domain_id, kind, ref)
);
CREATE INDEX IF NOT EXISTS idx_ont_playbook_domain_updated ON ontology_playbook_entries(domain_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS trial_records (
  slug TEXT PRIMARY KEY,
  overall_recommendation TEXT NOT NULL,
  merged_commit_sha TEXT,
  pending_evaluators_json TEXT NOT NULL DEFAULT '[]',
  payload_json TEXT NOT NULL,
  report_md TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_trial_records_updated ON trial_records(updated_at DESC);
CREATE TABLE IF NOT EXISTS discard_records (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL,
  kind TEXT NOT NULL,
  reason TEXT NOT NULL,
  changed_files_json TEXT NOT NULL DEFAULT '[]',
  feature TEXT,
  subsystem TEXT,
  candidate_commit_sha TEXT,
  reverted_commit_sha TEXT,
  report_path TEXT,
  report_md TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_discard_records_slug_created ON discard_records(slug, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_discard_records_created ON discard_records(created_at DESC);
CREATE TABLE IF NOT EXISTS chat_memory_entries (
  entry_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  turn_index INTEGER NOT NULL,
  role TEXT NOT NULL,
  raw_text TEXT NOT NULL,
  sanitized_text TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_mem_session_turn ON chat_memory_entries(session_id, turn_index ASC, created_at ASC);
CREATE TABLE IF NOT EXISTS chat_session_summaries (
  session_id TEXT PRIMARY KEY,
  summary_md TEXT NOT NULL,
  message_count INTEGER NOT NULL DEFAULT 0,
  last_message_id TEXT,
  updated_at TEXT NOT NULL
);
`;

const INSERT_LEDGER_SQL = `INSERT OR IGNORE INTO ledger_entries
  (id, kind, timestamp, slug, feature, role, provider, model, billing, rework, event, payload_json)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const UPDATE_LEDGER_SQL = `UPDATE ledger_entries
  SET kind = ?, timestamp = ?, slug = ?, feature = ?, role = ?, provider = ?, model = ?, billing = ?, rework = ?, event = ?, payload_json = ?
  WHERE id = ?`;

const UPSERT_STATUS_SQL = `INSERT INTO task_status (
  slug, phase, base_ref, head_sha, verified_sha, verify_passed, verify_attempts, effort_excluded_failures,
  last_conversation_id, initial_head_sha, resume_count, last_exit_reason, last_log_path,
  verification_json, note, started_at, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(slug) DO UPDATE SET
  phase = excluded.phase, base_ref = excluded.base_ref, head_sha = excluded.head_sha,
  verified_sha = excluded.verified_sha, verify_passed = excluded.verify_passed,
  effort_excluded_failures = excluded.effort_excluded_failures,
  verify_attempts = excluded.verify_attempts, last_conversation_id = excluded.last_conversation_id,
  initial_head_sha = excluded.initial_head_sha, resume_count = excluded.resume_count,
  last_exit_reason = excluded.last_exit_reason, last_log_path = excluded.last_log_path,
  verification_json = excluded.verification_json, note = excluded.note, started_at = excluded.started_at, updated_at = excluded.updated_at`;

const SET_META_SQL = `INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?)
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`;
const SET_CACHE_SQL = `INSERT INTO runtime_cache (key, value_text, updated_at) VALUES (?, ?, ?)
  ON CONFLICT(key) DO UPDATE SET value_text = excluded.value_text, updated_at = excluded.updated_at`;

const UPSERT_ORCH_ITEM_SQL = `INSERT INTO orchestrator_items (
  id, slug, title, request_text, source_chat_id, complexity, stage,
  scope_globs_json, depends_on_json, gate_policy_json, priority,
  active_session_id, spec_path, blocked_reason, integration_batch_id, target_branch, worker_profile,
  created_at, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
  slug = excluded.slug, title = excluded.title, request_text = excluded.request_text,
  source_chat_id = excluded.source_chat_id, complexity = excluded.complexity, stage = excluded.stage,
  scope_globs_json = excluded.scope_globs_json, depends_on_json = excluded.depends_on_json,
  gate_policy_json = excluded.gate_policy_json, priority = excluded.priority,
  active_session_id = excluded.active_session_id, spec_path = excluded.spec_path,
  blocked_reason = excluded.blocked_reason,
  integration_batch_id = excluded.integration_batch_id, target_branch = excluded.target_branch,
  worker_profile = excluded.worker_profile,
  created_at = excluded.created_at, updated_at = excluded.updated_at`;

const UPSERT_INTEGRATION_BATCH_SQL = `INSERT INTO integration_batches (
  batch_id, chat_session_id, chat_worktree_slug, staging_slug, staging_branch,
  base_commit_sha, status, staged_slugs_json, integration_head_sha,
  verified_chat_head_sha, verified_staging_head_sha,
  triage_attempts, failure_reason, created_at, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(batch_id) DO UPDATE SET
  chat_session_id = excluded.chat_session_id,
  chat_worktree_slug = excluded.chat_worktree_slug,
  staging_slug = excluded.staging_slug,
  staging_branch = excluded.staging_branch,
  base_commit_sha = excluded.base_commit_sha,
  status = excluded.status,
  staged_slugs_json = excluded.staged_slugs_json,
  integration_head_sha = excluded.integration_head_sha,
  verified_chat_head_sha = excluded.verified_chat_head_sha,
  verified_staging_head_sha = excluded.verified_staging_head_sha,
  triage_attempts = excluded.triage_attempts,
  failure_reason = excluded.failure_reason,
  created_at = excluded.created_at,
  updated_at = excluded.updated_at`;

const UPSERT_ORCH_SESSION_SQL = `INSERT INTO orchestrator_sessions (
  id, item_id, slug, lane, status, claimed_scopes_json, worker_ref, started_at, ended_at, note
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
  item_id = excluded.item_id, slug = excluded.slug, lane = excluded.lane, status = excluded.status,
  claimed_scopes_json = excluded.claimed_scopes_json, worker_ref = excluded.worker_ref,
  started_at = excluded.started_at, ended_at = excluded.ended_at, note = excluded.note`;
const INSERT_CLAIM_SQL = `INSERT INTO lifecycle_action_claims (claim_id, action_key, action_kind, target_ref, trigger_source, status, evidence_json, detail, created_at, updated_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
const UPDATE_CLAIM_SQL = 'UPDATE lifecycle_action_claims SET status = ?, detail = ?, updated_at = ?, completed_at = ? WHERE claim_id = ?';
const UPSERT_WORK_ORDER_SQL = `INSERT INTO work_orders (
  id, revision, title, purpose, acceptance_criteria_json, domain_ids_json, public_contracts_json,
  depends_on_json, non_goals_json, status, ruling_ref, baseline_hash, physical_scope_json, file_scope_grants_json, inspection_input_json,
  complexity, attachment_ids_json, session_id, worker_profile, created_at, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
  revision = excluded.revision, title = excluded.title, purpose = excluded.purpose,
  acceptance_criteria_json = excluded.acceptance_criteria_json, domain_ids_json = excluded.domain_ids_json,
  public_contracts_json = excluded.public_contracts_json, depends_on_json = excluded.depends_on_json,
  non_goals_json = excluded.non_goals_json, status = excluded.status, ruling_ref = excluded.ruling_ref,
  baseline_hash = excluded.baseline_hash, physical_scope_json = excluded.physical_scope_json,
  file_scope_grants_json = excluded.file_scope_grants_json,
  inspection_input_json = excluded.inspection_input_json,
  complexity = excluded.complexity, attachment_ids_json = excluded.attachment_ids_json,
  session_id = excluded.session_id, worker_profile = excluded.worker_profile,
  created_at = excluded.created_at, updated_at = excluded.updated_at`;
const INSERT_SESSION_ATTACHMENT_SQL = `INSERT INTO session_attachments (
  id, session_id, order_index, media_type, size_bytes, sha256, physical_path, created_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;
const INSERT_RULING_SQL = `INSERT OR REPLACE INTO product_rulings (
  id, authority_tier, trigger_kind, trigger_id, affected_work_orders_json,
  decision_summary, rationale, criteria_updates_json, human_decision_ref, created_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
const UPSERT_ASSESSMENT_SQL = `INSERT INTO project_assessments (
  work_order_id, candidate_sha, decided_at, ai_approved, decision, repeat_feedback, repeat_approach, handoff, minutes, revision
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(work_order_id, candidate_sha) DO UPDATE SET
  decided_at = excluded.decided_at, ai_approved = excluded.ai_approved, decision = excluded.decision,
  repeat_feedback = excluded.repeat_feedback, repeat_approach = excluded.repeat_approach,
  handoff = excluded.handoff, minutes = excluded.minutes, revision = excluded.revision`;
const UPSERT_PROTO_MSG_SQL = `INSERT INTO protocol_messages (
  id, kind, work_order_id, revision, baseline_hash, head_sha, status, payload_json, created_at, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
  kind = excluded.kind, work_order_id = excluded.work_order_id, revision = excluded.revision,
  baseline_hash = excluded.baseline_hash, head_sha = excluded.head_sha, status = excluded.status,
  payload_json = excluded.payload_json, created_at = excluded.created_at, updated_at = excluded.updated_at`;
const CREATE_FTS_SQL = `CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(
  doc_id UNINDEXED, audience UNINDEXED, source_kind UNINDEXED,
  title, body, tags, tokenize = 'unicode61'
)`;

const CREATE_CHAT_MEMORY_FTS_SQL = `CREATE VIRTUAL TABLE IF NOT EXISTS chat_memory_fts USING fts5(
  entry_id UNINDEXED, session_id UNINDEXED, role UNINDEXED, turn_index UNINDEXED,
  tokens, tokenize = 'unicode61'
)`;

const INSERT_CHAT_MEMORY_ENTRY_SQL = `INSERT INTO chat_memory_entries (
  entry_id, session_id, message_id, turn_index, role, raw_text, sanitized_text, created_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;

const UPSERT_CHAT_SESSION_SUMMARY_SQL = `INSERT INTO chat_session_summaries (
  session_id, summary_md, message_count, last_message_id, updated_at
) VALUES (?, ?, ?, ?, ?)
ON CONFLICT(session_id) DO UPDATE SET
  summary_md = excluded.summary_md,
  message_count = excluded.message_count,
  last_message_id = excluded.last_message_id,
  updated_at = excluded.updated_at`;

const INSERT_EXEC_SPAN_SQL = `INSERT INTO execution_spans (
  span_id, chat_session_id, work_order_id, revision, parent_span_id,
  actor, stage, status, started_at, ended_at, duration_ms,
  input_tokens, cached_tokens, output_tokens, cost_jpy, attempt_no,
  model, detail_summary
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const FINISH_EXEC_SPAN_SQL = `UPDATE execution_spans SET
  status = ?, ended_at = ?, duration_ms = ?,
  input_tokens = ?, cached_tokens = ?, output_tokens = ?, cost_jpy = ?,
  model = ?, detail_summary = ?
WHERE span_id = ?`;

const UPSERT_ONT_PLAYBOOK_SQL = `INSERT INTO ontology_playbook_entries (
  domain_id, kind, ref, summary, updated_at
) VALUES (?, ?, ?, ?, ?)
ON CONFLICT(domain_id, kind, ref) DO UPDATE SET
  summary = excluded.summary,
  updated_at = excluded.updated_at`;

const UPSERT_TRIAL_RECORD_SQL = `INSERT INTO trial_records (
  slug, overall_recommendation, merged_commit_sha, pending_evaluators_json,
  payload_json, report_md, created_at, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(slug) DO UPDATE SET
  overall_recommendation = excluded.overall_recommendation,
  merged_commit_sha = excluded.merged_commit_sha,
  pending_evaluators_json = excluded.pending_evaluators_json,
  payload_json = excluded.payload_json,
  report_md = excluded.report_md,
  created_at = excluded.created_at,
  updated_at = excluded.updated_at`;

const INSERT_DISCARD_RECORD_SQL = `INSERT INTO discard_records (
  id, slug, kind, reason, changed_files_json, feature, subsystem,
  candidate_commit_sha, reverted_commit_sha, report_path, report_md, created_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

/** Resolves the gitignored SQLite runtime database path inside `repoRoot`. */
export function getStateDbPath(repoRoot: string): string {
  return path.join(normalizeWinPath(repoRoot), STATE_DB_REL_PATH);
}

const asStr = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const asNum = (v: unknown): number => (typeof v === 'number' ? v : Number(v ?? 0));

const LEGACY_PHASE_MAP: Record<string, TaskPhase> = {
  SURGEON_RUNNING: 'WORKER_RUNNING',
  BLIND_RUNNING: 'REVIEW_RUNNING',
  BLIND_PASSED: 'REVIEW_PASSED',
  BLIND_ACTION_NEEDED: 'REVIEW_ACTION_NEEDED',
};
const LEGACY_STAGE_MAP: Record<string, ExecutionStage> = {
  o_turn: 'coord_turn',
  o_inspect: 'coord_inspect',
  forge: 'run',
  forge_fix: 'run_fix',
  forge_blind_fix: 'run_review_fix',
  blind_diff: 'review_diff',
  blind_product: 'review_product',
};
const LEGACY_WORK_ORDER_STATUS_MAP: Record<string, WorkOrderStatus> = {
  HOLD: 'PAUSED',
};
const LEGACY_LEDGER_ROLE_MAP: Record<string, string> = {
  forge: 'run',
  'forge-fix': 'run-fix',
  'forge-resume': 'run-resume',
  blind: 'review',
  reverify: 'recheck',
  consultation: 'plan',
  surgeon: 'worker',
  triage: 'quick',
};
const LEGACY_LEDGER_EVENT_MAP: Record<string, string> = {
  accept: 'merge',
  discard: 'cancel',
};
const normalizeTaskPhaseRead = (raw: string): TaskPhase => LEGACY_PHASE_MAP[raw] ?? (raw as TaskPhase);
const normalizeExecutionStageRead = (raw: string): ExecutionStage => LEGACY_STAGE_MAP[raw] ?? (raw as ExecutionStage);
const normalizeWorkOrderStatusRead = (raw: string): WorkOrderStatus => LEGACY_WORK_ORDER_STATUS_MAP[raw] ?? (raw as WorkOrderStatus);
function normalizeLedgerEntryRead(entry: LedgerEntry): LedgerEntry {
  const rec = entry as unknown as Record<string, unknown>;
  const role = typeof rec['role'] === 'string' && rec['role'] in LEGACY_LEDGER_ROLE_MAP
    ? LEGACY_LEDGER_ROLE_MAP[rec['role']]
    : undefined;
  const event = typeof rec['event'] === 'string' && rec['event'] in LEGACY_LEDGER_EVENT_MAP
    ? LEGACY_LEDGER_EVENT_MAP[rec['event']]
    : undefined;
  if (role === undefined && event === undefined) return entry;
  return {
    ...rec,
    ...(role !== undefined ? { role } : {}),
    ...(event !== undefined ? { event } : {}),
  } as unknown as LedgerEntry;
}

function mapTaskStatusRow(row: Record<string, unknown>): ActiveTaskStatus {
  const verifyRaw = row['verify_passed'];
  const baseRef = asStr(row['base_ref']), lastConversationId = asStr(row['last_conversation_id']);
  const initialHeadSha = asStr(row['initial_head_sha']), startedAt = asStr(row['started_at']);
  const resumeCountRaw = row['resume_count'] !== undefined && row['resume_count'] !== null ? Math.max(0, Math.trunc(asNum(row['resume_count']))) : 0;
  const lastExitRaw = asStr(row['last_exit_reason']);
  const lastExitReason = lastExitRaw && VALID_EXIT_REASONS.has(lastExitRaw as ForgeExitReason) ? (lastExitRaw as ForgeExitReason) : undefined;
  const lastLogPath = asStr(row['last_log_path']);
  const verJson = asStr(row['verification_json']);
  let verification: VerificationResult | undefined;
  if (verJson) { try { verification = JSON.parse(verJson) as VerificationResult; } catch { /* ignore */ } }
  return {
    slug: String(row['slug']),
    phase: normalizeTaskPhaseRead(String(row['phase'])),
    ...(baseRef !== null ? { baseRef } : {}),
    headSha: asStr(row['head_sha']),
    verifiedSha: asStr(row['verified_sha']),
    verifyPassed: verifyRaw === null || verifyRaw === undefined ? null : Number(verifyRaw) !== 0,
    verifyAttempts: asNum(row['verify_attempts']),
    ...(asNum(row['effort_excluded_failures']) > 0 ? { effortExcludedFailures: asNum(row['effort_excluded_failures']) } : {}),
    ...(lastConversationId !== null ? { lastConversationId } : {}),
    ...(initialHeadSha !== null ? { initialHeadSha } : {}),
    ...(resumeCountRaw > 0 ? { resumeCount: resumeCountRaw } : {}),
    ...(lastExitReason ? { lastExitReason } : {}),
    ...(lastLogPath ? { lastLogPath } : {}),
    ...(verification !== undefined ? { verification } : {}),
    note: String(row['note'] ?? ''),
    ...(startedAt !== null ? { startedAt } : {}),
    updatedAt: String(row['updated_at']),
  };
}

function mapTaskEventRow(row: Record<string, unknown>): TaskEventRecord {
  const phase = asStr(row['phase']), detail = asStr(row['detail']);
  return {
    id: asNum(row['id']),
    timestamp: String(row['timestamp']),
    slug: String(row['slug']),
    eventType: String(row['event_type']),
    ...(phase !== null ? { phase: normalizeTaskPhaseRead(phase) } : {}),
    ...(detail !== null ? { detail } : {}),
  };
}

function parseJsonStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch { return []; }
}

function parseGatePolicyJson(raw: unknown): OrchestratorGatePolicy {
  if (typeof raw === 'string') {
    try {
      const p = JSON.parse(raw) as unknown;
      if (isPlainObject(p)) {
        return {
          designApproval: p['designApproval'] === 'auto' ? 'auto' : 'manual',
          mergeApproval: p['mergeApproval'] === 'auto' ? 'auto' : 'manual',
        };
      }
    } catch { /* fallback */ }
  }
  return { designApproval: 'manual', mergeApproval: 'manual' };
}

function mapOrchestratorItemRow(row: Record<string, unknown>): OrchestratorItemRecord {
  const integrationBatchId = asStr(row['integration_batch_id']);
  const targetBranch = asStr(row['target_branch']);
  const workerProfile = asStr(row['worker_profile']);
  return {
    id: String(row['id']),
    slug: String(row['slug']),
    title: String(row['title']),
    requestText: String(row['request_text'] ?? ''),
    sourceChatId: asStr(row['source_chat_id']),
    complexity: String(row['complexity']) as TaskComplexity,
    stage: String(row['stage']) as OrchestratorStage,
    scopeGlobs: parseJsonStringArray(row['scope_globs_json']),
    dependsOn: parseJsonStringArray(row['depends_on_json']),
    gatePolicy: parseGatePolicyJson(row['gate_policy_json']),
    priority: Math.trunc(asNum(row['priority'])),
    activeSessionId: asStr(row['active_session_id']),
    specPath: asStr(row['spec_path']),
    blockedReason: asStr(row['blocked_reason']),
    ...(integrationBatchId ? { integrationBatchId } : {}),
    ...(targetBranch ? { targetBranch } : {}),
    ...(workerProfile ? { workerProfile } : {}),
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at']),
  };
}

function mapIntegrationBatchRow(row: Record<string, unknown>): IntegrationBatchRecord {
  return {
    batchId: String(row['batch_id']),
    chatSessionId: String(row['chat_session_id']),
    chatWorktreeSlug: String(row['chat_worktree_slug']),
    stagingSlug: asStr(row['staging_slug']),
    stagingBranch: asStr(row['staging_branch']),
    baseCommitSha: asStr(row['base_commit_sha']),
    status: String(row['status']) as IntegrationBatchStatus,
    stagedSlugs: parseJsonStringArray(row['staged_slugs_json']),
    integrationHeadSha: asStr(row['integration_head_sha']),
    verifiedChatHeadSha: asStr(row['verified_chat_head_sha']),
    verifiedStagingHeadSha: asStr(row['verified_staging_head_sha']),
    triageAttempts: Math.max(0, Math.trunc(asNum(row['triage_attempts']))),
    failureReason: asStr(row['failure_reason']),
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at']),
  };
}

function mapOrchestratorSessionRow(row: Record<string, unknown>): OrchestratorSessionRecord {
  return {
    id: String(row['id']),
    itemId: String(row['item_id']),
    slug: String(row['slug']),
    lane: String(row['lane']) as OrchestratorLane,
    status: String(row['status']) as OrchestratorSessionStatus,
    claimedScopes: parseJsonStringArray(row['claimed_scopes_json']),
    workerRef: asStr(row['worker_ref']),
    startedAt: String(row['started_at']),
    endedAt: asStr(row['ended_at']),
    note: asStr(row['note']),
  };
}
const mapLifecycleClaimRow = (row: Record<string, unknown>): LifecycleActionClaimRecord => ({
  claimId: String(row['claim_id']), actionKey: String(row['action_key']), actionKind: String(row['action_kind']),
  targetRef: String(row['target_ref']), triggerSource: String(row['trigger_source']), status: String(row['status']) as LifecycleClaimStatus,
  evidenceJson: String(row['evidence_json'] ?? '{}'), detail: asStr(row['detail']),
  createdAt: String(row['created_at']), updatedAt: String(row['updated_at']), completedAt: asStr(row['completed_at']),
});

function mapWorkOrderRow(row: Record<string, unknown>): WorkOrderRecord {
  return {
    id: String(row['id']),
    revision: Math.max(1, Math.trunc(asNum(row['revision']))),
    title: String(row['title'] ?? ''),
    purpose: String(row['purpose'] ?? ''),
    acceptanceCriteria: parseJsonStringArray(row['acceptance_criteria_json']),
    domainIds: parseJsonStringArray(row['domain_ids_json']),
    publicContracts: parseJsonStringArray(row['public_contracts_json']),
    dependsOn: parseJsonStringArray(row['depends_on_json']),
    nonGoals: parseJsonStringArray(row['non_goals_json']),
    status: normalizeWorkOrderStatusRead(String(row['status'])),
    rulingRef: asStr(row['ruling_ref']),
    baselineHash: String(row['baseline_hash'] ?? ''),
    physicalScopeGlobs: parseJsonStringArray(row['physical_scope_json']),
    ...(row['inspection_input_json'] != null ? { inspectionInput: JSON.parse(String(row['inspection_input_json'])) as InspectionInput } : {}),
    ...(row['file_scope_grants_json'] != null ? { fileScopeGrants: parseJsonStringArray(row['file_scope_grants_json']) } : {}),
    complexity: (asStr(row['complexity']) ?? 'standard') as TaskComplexity,
    attachmentIds: parseJsonStringArray(row['attachment_ids_json']),
    sessionId: asStr(row['session_id']),
    workerProfile: asStr(row['worker_profile']),
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at']),
  };
}

function mapSessionAttachmentRow(row: Record<string, unknown>): SessionAttachmentRecord {
  return {
    id: String(row['id']),
    sessionId: String(row['session_id']),
    orderIndex: Math.max(1, Math.trunc(asNum(row['order_index']))),
    mediaType: String(row['media_type']),
    sizeBytes: Math.max(0, Math.trunc(asNum(row['size_bytes']))),
    sha256: String(row['sha256']),
    physicalPath: String(row['physical_path']),
    createdAt: String(row['created_at']),
  };
}

function mapProductRulingRow(row: Record<string, unknown>): ProductRulingRecord {
  return {
    id: String(row['id']),
    authorityTier: String(row['authority_tier']) as ProductRulingAuthorityTier,
    triggerKind: String(row['trigger_kind'] ?? ''),
    triggerId: asStr(row['trigger_id']),
    affectedWorkOrders: parseJsonStringArray(row['affected_work_orders_json']),
    decisionSummary: String(row['decision_summary'] ?? ''),
    rationale: String(row['rationale'] ?? ''),
    criteriaUpdates: parseJsonStringArray(row['criteria_updates_json']),
    humanDecisionRef: asStr(row['human_decision_ref']),
    createdAt: String(row['created_at']),
  };
}

function mapProjectAssessmentRow(row: Record<string, unknown>): ProjectAssessment {
  return {
    workOrderId: String(row['work_order_id']),
    candidateSha: String(row['candidate_sha']),
    decidedAt: String(row['decided_at']),
    aiApproved: row['ai_approved'] == null ? null : row['ai_approved'] === 1,
    decision: row['decision'] as ProjectAssessment['decision'],
    repeatFeedback: row['repeat_feedback'] == null ? null : asNum(row['repeat_feedback']),
    repeatApproach: row['repeat_approach'] == null ? null : asNum(row['repeat_approach']),
    handoff: row['handoff'] as ProjectAssessment['handoff'],
    minutes: row['minutes'] == null ? null : asNum(row['minutes']),
    revision: asNum(row['revision']),
  };
}

function mapProtocolMessageRow(row: Record<string, unknown>): ProtocolMessageRecord {
  return {
    id: String(row['id']),
    kind: String(row['kind']) as ProtocolMessageKind,
    workOrderId: String(row['work_order_id']),
    revision: Math.trunc(asNum(row['revision'])),
    baselineHash: asStr(row['baseline_hash']),
    headSha: asStr(row['head_sha']),
    status: String(row['status']),
    payloadJson: String(row['payload_json'] ?? '{}'),
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at']),
  };
}

function mapExecutionSpanRow(row: Record<string, unknown>): ExecutionSpanRecord {
  const durationRaw = row['duration_ms'];
  const costRaw = asNum(row['cost_jpy']);
  return {
    spanId: String(row['span_id']),
    chatSessionId: asStr(row['chat_session_id']),
    workOrderId: String(row['work_order_id']),
    revision: Math.max(1, Math.trunc(asNum(row['revision']))),
    parentSpanId: asStr(row['parent_span_id']),
    actor: String(row['actor']) as ExecutionActor,
    stage: normalizeExecutionStageRead(String(row['stage'])),
    status: String(row['status']) as ExecutionSpanStatus,
    startedAt: String(row['started_at']),
    endedAt: asStr(row['ended_at']),
    durationMs: durationRaw === null || durationRaw === undefined ? null : Math.max(0, Math.round(asNum(durationRaw))),
    inputTokens: Math.max(0, Math.trunc(asNum(row['input_tokens']))),
    cachedTokens: Math.max(0, Math.trunc(asNum(row['cached_tokens']))),
    outputTokens: Math.max(0, Math.trunc(asNum(row['output_tokens']))),
    costJpy: Number.isFinite(costRaw) ? Math.max(0, costRaw) : 0,
    attemptNo: Math.max(1, Math.trunc(asNum(row['attempt_no']))),
    model: asStr(row['model']),
    detailSummary: asStr(row['detail_summary']),
  };
}

function mapOntologyPlaybookRow(row: Record<string, unknown>): OntologyPlaybookDbRecord {
  const rawKind = String(row['kind']);
  return {
    domainId: String(row['domain_id']),
    kind: rawKind === 'WORKED' ? 'WORKED' : 'DEAD_END',
    ref: String(row['ref']),
    summary: String(row['summary']),
    updatedAt: String(row['updated_at']),
  };
}

function mapTrialRecordRow(row: Record<string, unknown>): TrialDbRecord | null {
  const payloadJson = asStr(row['payload_json']);
  if (!payloadJson) return null;
  let trial: TrialRecord;
  try {
    const parsed = JSON.parse(payloadJson) as unknown;
    if (!isPlainObject(parsed) || typeof parsed['slug'] !== 'string') return null;
    trial = parsed as unknown as TrialRecord;
  } catch {
    return null;
  }
  return {
    slug: String(row['slug']),
    overallRecommendation: String(row['overall_recommendation']),
    mergedCommitSha: asStr(row['merged_commit_sha']),
    pendingEvaluators: parseJsonStringArray(row['pending_evaluators_json']),
    trial,
    reportMd: String(row['report_md'] ?? ''),
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at']),
  };
}

function mapDiscardRecordRow(row: Record<string, unknown>): DiscardDbRecord {
  const rawKind = String(row['kind']);
  return {
    id: String(row['id']),
    slug: String(row['slug']),
    kind: rawKind === 'revert' ? 'revert' : 'discard',
    reason: String(row['reason'] ?? ''),
    changedFiles: parseJsonStringArray(row['changed_files_json']),
    feature: asStr(row['feature']),
    subsystem: asStr(row['subsystem']),
    candidateCommitSha: asStr(row['candidate_commit_sha']),
    revertedCommitSha: asStr(row['reverted_commit_sha']),
    reportPath: asStr(row['report_path']),
    reportMd: String(row['report_md'] ?? ''),
    createdAt: String(row['created_at']),
  };
}

function mapChatMemoryEntryRow(row: Record<string, unknown>): ChatMemoryEntryRecord {
  return {
    entryId: String(row['entry_id']),
    sessionId: String(row['session_id']),
    messageId: String(row['message_id']),
    turnIndex: asNum(row['turn_index']),
    role: String(row['role']) === 'assistant' ? 'assistant' : 'user',
    rawText: String(row['raw_text'] ?? ''),
    sanitizedText: String(row['sanitized_text'] ?? ''),
    createdAt: String(row['created_at']),
  };
}

function mapChatSessionSummaryRow(row: Record<string, unknown>): ChatSessionSummaryRecord {
  return {
    sessionId: String(row['session_id']),
    summaryMd: String(row['summary_md'] ?? ''),
    messageCount: asNum(row['message_count']),
    lastMessageId: asStr(row['last_message_id']),
    updatedAt: String(row['updated_at']),
  };
}

function parseLedgerJsonlFile(filePath: string): LedgerEntry[] {
  let raw: string;
  try { raw = fs.readFileSync(filePath, 'utf8'); } catch { return []; }
  const out: LedgerEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const p = JSON.parse(trimmed) as unknown;
      if (!isPlainObject(p)) continue;
      if ((p['kind'] !== 'usage' && p['kind'] !== 'lifecycle') || typeof p['id'] !== 'string' || !p['id'].trim()) continue;
      if (typeof p['timestamp'] !== 'string' || typeof p['slug'] !== 'string' || typeof p['feature'] !== 'string') continue;
      out.push(p as unknown as LedgerEntry);
    } catch { /* skip corrupt JSONL line */ }
  }
  return out;
}

function parseLegacyStatusFiles(repoRoot: string): ActiveTaskStatus[] {
  const statusDir = path.join(repoRoot, '.crucible-runtime', 'status');
  if (!fs.existsSync(statusDir)) return [];
  let files: string[];
  try { files = fs.readdirSync(statusDir).filter((f) => f.endsWith('.json')).sort(); } catch { return []; }
  const out: ActiveTaskStatus[] = [];
  for (const file of files) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(statusDir, file), 'utf8')) as unknown;
      if (!isPlainObject(raw)) continue;
      const slug = raw['slug'], phase = raw['phase'], note = raw['note'], updatedAt = raw['updatedAt'];
      if (typeof slug !== 'string' || !SAFE_SLUG_PATTERN.test(slug.trim())) continue;
      if (typeof phase !== 'string' || !VALID_TASK_PHASES.has(phase as TaskPhase)) continue;
      if (typeof note !== 'string' || typeof updatedAt !== 'string' || !updatedAt.trim()) continue;
      const verification = isPlainObject(raw['verification']) ? (raw['verification'] as unknown as VerificationResult) : undefined;
      const resumeCountRaw = typeof raw['resumeCount'] === 'number' && Number.isFinite(raw['resumeCount']) ? Math.max(0, Math.trunc(raw['resumeCount'])) : 0;
      const lastExitRaw = typeof raw['lastExitReason'] === 'string' ? raw['lastExitReason'] : '';
      const lastExitReason = VALID_EXIT_REASONS.has(lastExitRaw as ForgeExitReason) ? (lastExitRaw as ForgeExitReason) : undefined;
      const lastLogPath = typeof raw['lastLogPath'] === 'string' && raw['lastLogPath'] ? raw['lastLogPath'] : undefined;
      const verifyAttempts = typeof raw['verifyAttempts'] === 'number' && Number.isFinite(raw['verifyAttempts']) ? Math.max(0, Math.trunc(raw['verifyAttempts'])) : 0;
      const excluded = raw['effortExcludedFailures'];
      out.push({
        slug: slug.trim(),
        phase: phase as TaskPhase,
        ...(typeof raw['baseRef'] === 'string' && raw['baseRef'] ? { baseRef: raw['baseRef'] } : {}),
        headSha: typeof raw['headSha'] === 'string' ? raw['headSha'] : null,
        verifiedSha: typeof raw['verifiedSha'] === 'string' ? raw['verifiedSha'] : null,
        verifyPassed: typeof raw['verifyPassed'] === 'boolean' ? raw['verifyPassed'] : null,
        verifyAttempts,
        ...(typeof excluded === 'number' && Number.isInteger(excluded) && excluded > 0 && excluded <= verifyAttempts ? { effortExcludedFailures: excluded } : {}),
        ...(typeof raw['lastConversationId'] === 'string' ? { lastConversationId: raw['lastConversationId'] } : {}),
        ...(typeof raw['initialHeadSha'] === 'string' ? { initialHeadSha: raw['initialHeadSha'] } : {}),
        ...(resumeCountRaw > 0 ? { resumeCount: resumeCountRaw } : {}),
        ...(lastExitReason ? { lastExitReason } : {}),
        ...(lastLogPath ? { lastLogPath } : {}),
        ...(verification ? { verification } : {}),
        note,
        ...(typeof raw['startedAt'] === 'string' && raw['startedAt'] ? { startedAt: raw['startedAt'] } : {}),
        updatedAt,
      });
    } catch { /* skip corrupt status JSON */ }
  }
  return out;
}

function isStrictlyNewerTimestamp(candidate: string, existing: string): boolean {
  const cMs = Date.parse(candidate), eMs = Date.parse(existing);
  return Number.isFinite(cMs) && Number.isFinite(eMs) ? cMs > eMs : candidate > existing;
}

/** Opens (and initializes if writable) `.crucible-runtime/crucible.db` in WAL mode. */
export function openStateDb(repoRoot: string, opts?: OpenStateDbOptions): StateDbHandle {
  const root = normalizeWinPath(repoRoot);
  const dbPath = getStateDbPath(root);
  const readonly = opts?.readonly === true;
  const busyTimeoutMs = opts?.busyTimeoutMs !== undefined && Number.isFinite(opts.busyTimeoutMs)
    ? Math.max(0, Math.trunc(opts.busyTimeoutMs)) : DEFAULT_BUSY_TIMEOUT_MS;

  if (!readonly) fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const rawDb = new DatabaseSync(dbPath, readonly ? { timeout: busyTimeoutMs, readOnly: true } : { timeout: busyTimeoutMs });

  let ftsAvailable = false;
  let chatMemoryFtsAvailable = false;
  let executionSpansAvailable = true;
  let ontologyPlaybookAvailable = true;
  let trialRecordsAvailable = true;
  let discardRecordsAvailable = true;
  let integrationBatchesAvailable = true;
  let projectAssessmentsAvailable = true;
  let measurementsAvailable = true;
  try {
    rawDb.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}; PRAGMA foreign_keys = ON;`);
    if (!readonly) {
      const uvRow = rawDb.prepare('PRAGMA user_version').get() as { user_version?: unknown } | undefined;
      const currentUserVersion = typeof uvRow?.user_version === 'number' ? uvRow.user_version : 0;
      let fastPathReady = false;
      if (currentUserVersion === STATE_DB_SCHEMA_VERSION) {
        const existingTables = new Set(
          (rawDb.prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('knowledge_fts', 'chat_memory_fts', 'integration_batches', 'project_assessments', 'forge_measurements')",
          ).all() as Array<{ name?: unknown }>)
            .map((r) => (typeof r.name === 'string' ? r.name : '')),
        );
        // Early v18 migrations could publish the version before adding the column.
        if (existingTables.has('integration_batches') && existingTables.has('project_assessments') && existingTables.has('forge_measurements')
            && rawDb.prepare("SELECT 1 FROM pragma_table_info('task_status') WHERE name = 'effort_excluded_failures'").get()) {
          rawDb.exec('PRAGMA synchronous = NORMAL;');
          ftsAvailable = existingTables.has('knowledge_fts');
          chatMemoryFtsAvailable = existingTables.has('chat_memory_fts');
          fastPathReady = true;
        }
      }
      if (!fastPathReady) {
        rawDb.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
        // Closing the connection on failure rolls back both DDL and the version.
        rawDb.exec('BEGIN IMMEDIATE');
        rawDb.exec(SCHEMA_SQL);
        const cols = new Set(
          (rawDb.prepare('PRAGMA table_info(task_status)').all() as Array<{ name?: unknown }>)
            .map((r) => (typeof r.name === 'string' ? r.name : '')),
        );
        if (!cols.has('effort_excluded_failures')) rawDb.exec('ALTER TABLE task_status ADD COLUMN effort_excluded_failures INTEGER NOT NULL DEFAULT 0');
        if (!cols.has('resume_count')) rawDb.exec('ALTER TABLE task_status ADD COLUMN resume_count INTEGER NOT NULL DEFAULT 0');
        if (!cols.has('last_exit_reason')) rawDb.exec('ALTER TABLE task_status ADD COLUMN last_exit_reason TEXT');
        if (!cols.has('last_log_path')) rawDb.exec('ALTER TABLE task_status ADD COLUMN last_log_path TEXT');
        const woCols = new Set(
          (rawDb.prepare('PRAGMA table_info(work_orders)').all() as Array<{ name?: unknown }>)
            .map((r) => (typeof r.name === 'string' ? r.name : '')),
        );
        if (!woCols.has('attachment_ids_json')) rawDb.exec("ALTER TABLE work_orders ADD COLUMN attachment_ids_json TEXT NOT NULL DEFAULT '[]'");
        if (!woCols.has('session_id')) rawDb.exec('ALTER TABLE work_orders ADD COLUMN session_id TEXT');
        if (!woCols.has('inspection_input_json')) rawDb.exec('ALTER TABLE work_orders ADD COLUMN inspection_input_json TEXT');
        if (!woCols.has('file_scope_grants_json')) rawDb.exec('ALTER TABLE work_orders ADD COLUMN file_scope_grants_json TEXT');
        if (!woCols.has('worker_profile')) rawDb.exec('ALTER TABLE work_orders ADD COLUMN worker_profile TEXT');
        const orchItemCols = new Set(
          (rawDb.prepare('PRAGMA table_info(orchestrator_items)').all() as Array<{ name?: unknown }>)
            .map((r) => (typeof r.name === 'string' ? r.name : '')),
        );
        if (!orchItemCols.has('integration_batch_id')) rawDb.exec('ALTER TABLE orchestrator_items ADD COLUMN integration_batch_id TEXT');
        if (!orchItemCols.has('target_branch')) rawDb.exec('ALTER TABLE orchestrator_items ADD COLUMN target_branch TEXT');
        if (!orchItemCols.has('worker_profile')) rawDb.exec('ALTER TABLE orchestrator_items ADD COLUMN worker_profile TEXT');
        const integBatchCols = new Set(
          (rawDb.prepare('PRAGMA table_info(integration_batches)').all() as Array<{ name?: unknown }>)
            .map((r) => (typeof r.name === 'string' ? r.name : '')),
        );
        if (!integBatchCols.has('verified_chat_head_sha')) rawDb.exec('ALTER TABLE integration_batches ADD COLUMN verified_chat_head_sha TEXT');
        if (!integBatchCols.has('verified_staging_head_sha')) rawDb.exec('ALTER TABLE integration_batches ADD COLUMN verified_staging_head_sha TEXT');
        // Idempotent v6 -> v7 terminology migration for persisted runtime rows.
        rawDb.exec(`
          UPDATE task_status SET phase = 'WORKER_RUNNING' WHERE phase = 'SURGEON_RUNNING';
          UPDATE task_status SET phase = 'REVIEW_RUNNING' WHERE phase = 'BLIND_RUNNING';
          UPDATE task_status SET phase = 'REVIEW_PASSED' WHERE phase = 'BLIND_PASSED';
          UPDATE task_status SET phase = 'REVIEW_ACTION_NEEDED' WHERE phase = 'BLIND_ACTION_NEEDED';
          UPDATE task_events SET phase = 'WORKER_RUNNING' WHERE phase = 'SURGEON_RUNNING';
          UPDATE task_events SET phase = 'REVIEW_RUNNING' WHERE phase = 'BLIND_RUNNING';
          UPDATE task_events SET phase = 'REVIEW_PASSED' WHERE phase = 'BLIND_PASSED';
          UPDATE task_events SET phase = 'REVIEW_ACTION_NEEDED' WHERE phase = 'BLIND_ACTION_NEEDED';
          UPDATE execution_spans SET stage = 'coord_turn' WHERE stage = 'o_turn';
          UPDATE execution_spans SET stage = 'coord_inspect' WHERE stage = 'o_inspect';
          UPDATE execution_spans SET stage = 'run' WHERE stage = 'forge';
          UPDATE execution_spans SET stage = 'run_fix' WHERE stage = 'forge_fix';
          UPDATE execution_spans SET stage = 'run_review_fix' WHERE stage = 'forge_blind_fix';
          UPDATE execution_spans SET stage = 'review_diff' WHERE stage = 'blind_diff';
          UPDATE execution_spans SET stage = 'review_product' WHERE stage = 'blind_product';
          UPDATE work_orders SET status = 'PAUSED' WHERE status = 'HOLD';
          UPDATE protocol_messages SET kind = 'review_submission' WHERE kind = 'candidate_submission';
          UPDATE protocol_messages SET kind = 'review_result' WHERE kind = 'quality_verdict';
        `);
        const legacyRoleMap = LEGACY_LEDGER_ROLE_MAP;
        const legacyEventMap = LEGACY_LEDGER_EVENT_MAP;
        const ledgerToMigrate = rawDb.prepare(
          `SELECT id, kind, role, event, payload_json FROM ledger_entries
           WHERE role IN ('forge','forge-fix','forge-resume','blind','reverify','consultation','surgeon','triage')
              OR event IN ('accept','discard')`,
        ).all() as Array<{ id: string; kind: string; role: string | null; event: string | null; payload_json: string }>;
        if (ledgerToMigrate.length > 0) {
          const updateMigrated = rawDb.prepare('UPDATE ledger_entries SET role = ?, event = ?, payload_json = ? WHERE id = ?');
          for (const row of ledgerToMigrate) {
            const nextRole = row.role ? (legacyRoleMap[row.role] ?? row.role) : row.role;
            const nextEvent = row.event ? (legacyEventMap[row.event] ?? row.event) : row.event;
            let nextPayload = row.payload_json;
            try {
              const parsed = JSON.parse(row.payload_json) as Record<string, unknown>;
              if (typeof parsed['role'] === 'string' && parsed['role'] in legacyRoleMap) {
                parsed['role'] = legacyRoleMap[parsed['role']];
              }
              if (typeof parsed['event'] === 'string' && parsed['event'] in legacyEventMap) {
                parsed['event'] = legacyEventMap[parsed['event']];
              }
              nextPayload = JSON.stringify(parsed);
            } catch { /* keep raw payload_json if unparseable */ }
            updateMigrated.run(nextRole, nextEvent, nextPayload, row.id);
          }
        }
        try {
          rawDb.exec(CREATE_FTS_SQL);
          ftsAvailable = true;
        } catch {
          ftsAvailable = false;
        }
        try {
          rawDb.exec(CREATE_CHAT_MEMORY_FTS_SQL);
          chatMemoryFtsAvailable = true;
        } catch {
          chatMemoryFtsAvailable = false;
        }
        rawDb.exec(`PRAGMA user_version = ${STATE_DB_SCHEMA_VERSION}; COMMIT;`);
      }
    } else {
      const ftsRow = rawDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'knowledge_fts'").get();
      ftsAvailable = Boolean(ftsRow);
      const chatMemFtsRow = rawDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'chat_memory_fts'").get();
      chatMemoryFtsAvailable = Boolean(chatMemFtsRow);
      const spansRow = rawDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'execution_spans'").get();
      executionSpansAvailable = Boolean(spansRow);
      const ontPbRow = rawDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ontology_playbook_entries'").get();
      ontologyPlaybookAvailable = Boolean(ontPbRow);
      const trialRow = rawDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'trial_records'").get();
      trialRecordsAvailable = Boolean(trialRow);
      const discardRow = rawDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'discard_records'").get();
      discardRecordsAvailable = Boolean(discardRow);
      const integBatchRow = rawDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'integration_batches'").get();
      integrationBatchesAvailable = Boolean(integBatchRow);
      projectAssessmentsAvailable = Boolean(rawDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'project_assessments'").get());
      measurementsAvailable = Boolean(rawDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'forge_measurements'").get());
    }
  } catch (err) {
    try { if (rawDb.isOpen) rawDb.close(); } catch { /* ignore */ }
    throw err;
  }

  let closed = false;
  const stmts = new Map<string, StatementSync>();
  const prep = (sql: string): StatementSync => {
    let s = stmts.get(sql);
    if (!s) { s = rawDb.prepare(sql); stmts.set(sql, s); }
    return s;
  };
  const runTx = <T>(fn: () => T): T => {
    if (rawDb.isTransaction) return fn();
    rawDb.exec(readonly ? 'BEGIN' : 'BEGIN IMMEDIATE');
    try { const res = fn(); rawDb.exec('COMMIT'); return res; }
    catch (err) { if (rawDb.isTransaction) { try { rawDb.exec('ROLLBACK'); } catch { /* ignore */ } } throw err; }
  };

  const insertLedgerBatchInTx = (entries: readonly LedgerEntry[]): number => {
    const stmt = prep(INSERT_LEDGER_SQL);
    let inserted = 0;
    for (const e of entries) {
      const res = stmt.run(
        e.id, e.kind, e.timestamp, e.slug, e.feature,
        e.kind === 'usage' ? (e.role ?? null) : null,
        e.kind === 'usage' ? (e.provider ?? null) : null,
        e.kind === 'usage' ? (e.model ?? null) : null,
        e.kind === 'usage' ? (e.billing ?? null) : null,
        e.kind === 'usage' ? (e.rework ? 1 : 0) : null,
        e.kind === 'lifecycle' ? (e.event ?? null) : null,
        JSON.stringify(e),
      );
      inserted += Number(res.changes);
    }
    return inserted;
  };

  const upsertStatusRowInTx = (s: ActiveTaskStatus, safeSlug: string): void => {
    prep(UPSERT_STATUS_SQL).run(
      safeSlug, s.phase, s.baseRef ?? null, s.headSha ?? null, s.verifiedSha ?? null,
      s.verifyPassed === null ? null : (s.verifyPassed ? 1 : 0), s.verifyAttempts ?? 0,
      s.verifyAttempts > 0 ? (s.effortExcludedFailures ?? 0) : 0,
      s.lastConversationId ?? null, s.initialHeadSha ?? null,
      s.resumeCount !== undefined && Number.isFinite(s.resumeCount) && s.resumeCount > 0 ? Math.trunc(s.resumeCount) : 0,
      s.lastExitReason ?? null, s.lastLogPath ?? null,
      s.verification ? JSON.stringify(s.verification) : null, s.note, s.startedAt ?? null, s.updatedAt,
    );
  };

  const insertEventInTx = (input: TaskEventInput, safeSlug: string): TaskEventRecord => {
    const timestamp = input.timestamp ?? new Date().toISOString();
    // Independent IDs and retention prevent measurements from displacing task history.
    const table = measurementTypes.has(input.eventType) ? 'forge_measurements' : 'task_events';
    const id = Number(prep(`INSERT INTO ${table} (timestamp, slug, event_type, phase, detail) VALUES (?, ?, ?, ?, ?)`)
      .run(timestamp, safeSlug, input.eventType, input.phase ?? null, input.detail ?? null).lastInsertRowid);
    if (asNum(prep(`SELECT COUNT(*) AS cnt FROM ${table}`).get()?.['cnt']) > MAX_TASK_EVENTS * 2) {
      prep(`DELETE FROM ${table} WHERE id < COALESCE((SELECT id FROM ${table} ORDER BY id DESC LIMIT 1 OFFSET ?), -1)`).run(MAX_TASK_EVENTS - 1);
    }
    return {
      id, timestamp, slug: safeSlug, eventType: input.eventType,
      ...(input.phase !== undefined ? { phase: input.phase } : {}),
      ...(input.detail !== undefined ? { detail: input.detail } : {}),
    };
  };

  const getStatusRaw = (safeSlug: string): ActiveTaskStatus | null => {
    const row = prep('SELECT * FROM task_status WHERE slug = ?').get(safeSlug);
    return row ? mapTaskStatusRow(row) : null;
  };

  const handle: StateDbHandle = {
    close() {
      if (closed) return;
      closed = true;
      stmts.clear();
      if (rawDb.isOpen) rawDb.close();
    },
    observationMembership() {
      // Avoid loading prompts, specifications, evidence and acceptance criteria on refresh.
      const sessionColumn = !readonly || prep("SELECT 1 FROM pragma_table_info('work_orders') WHERE name='session_id'").get()
        ? 'session_id' : 'NULL AS session_id';
      return {
        items: prep('SELECT slug, stage, created_at, source_chat_id, blocked_reason, depends_on_json FROM orchestrator_items').all().map(r => ({
          sourceChatId: asStr(r['source_chat_id']),
          blockedReason: asStr(r['blocked_reason']), dependsOn: parseJsonStringArray(r['depends_on_json']),
          slug: String(r['slug']), stage: String(r['stage']) as OrchestratorStage, createdAt: String(r['created_at']),
        })),
        orders: prep(`SELECT id, status, created_at, ${sessionColumn} FROM work_orders`).all().map(r => ({
          id: String(r['id']), status: String(r['status']) as WorkOrderStatus, sessionId: asStr(r['session_id']), createdAt: String(r['created_at']),
        })),
        batches: integrationBatchesAvailable ? prep('SELECT chat_session_id, chat_worktree_slug, status, staged_slugs_json, created_at, updated_at FROM integration_batches').all().map(r => ({
          chatSessionId: String(r['chat_session_id']),
          createdAt: String(r['created_at']), updatedAt: String(r['updated_at']),
          chatWorktreeSlug: String(r['chat_worktree_slug']), status: String(r['status']) as IntegrationBatchStatus,
          stagedSlugs: parseJsonStringArray(r['staged_slugs_json']),
        })) : [],
      };
    },
    getMeta(key) {
      const row = prep('SELECT value FROM meta WHERE key = ?').get(key);
      return row ? asStr(row['value']) : null;
    },
    setMeta(key, value) { prep(SET_META_SQL).run(key, value, new Date().toISOString()); },
    getTaskStatus(slug) { return getStatusRaw(assertSafeSlug(slug)); },
    listTaskStatuses() { return prep('SELECT * FROM task_status ORDER BY updated_at DESC, slug ASC').all().map(mapTaskStatusRow); },
    upsertTaskStatus(status, event) {
      const safeSlug = assertSafeSlug(status.slug);
      runTx(() => {
        upsertStatusRowInTx(status, safeSlug);
        if (event !== false && event !== null) {
          insertEventInTx({
            slug: safeSlug,
            eventType: event?.eventType ?? 'status_update',
            phase: event?.phase ?? status.phase,
            detail: event?.detail ?? status.note,
            timestamp: event?.timestamp ?? (status.updatedAt || new Date().toISOString()),
          }, safeSlug);
        }
      });
    },
    deleteTaskStatus(slug, event) {
      const safeSlug = assertSafeSlug(slug);
      return runTx(() => {
        const deleted = Number(prep('DELETE FROM task_status WHERE slug = ?').run(safeSlug).changes) > 0;
        if (deleted && event) {
          insertEventInTx({
            slug: safeSlug, eventType: event.eventType ?? 'status_delete',
            ...(event.phase !== undefined ? { phase: event.phase } : {}),
            ...(event.detail !== undefined ? { detail: event.detail } : {}),
            ...(event.timestamp !== undefined ? { timestamp: event.timestamp } : {}),
          }, safeSlug);
        }
        return deleted;
      });
    },
    appendTaskEvent(input) {
      const safeSlug = assertSafeSlug(input.slug);
      return runTx(() => insertEventInTx(input, safeSlug));
    },
    listTaskEvents(opts) {
      if (opts?.limit !== undefined && opts.limit <= 0) return [];
      const clauses: string[] = [], params: SQLInputValue[] = [];
      const measurements = opts?.stream === 'measurements';
      const table = measurements && measurementsAvailable ? 'forge_measurements' : 'task_events';
      if (!measurementsAvailable) clauses.push(measurements ? measurementFilter : `NOT (${measurementFilter})`);
      if (opts?.eventTypes) {
        if (!opts.eventTypes.length) return [];
        clauses.push(`event_type IN (${opts.eventTypes.map(() => '?').join(',')})`);
        params.push(...opts.eventTypes);
      }
      observationWhere(opts?.observation, clauses, params, 'slug', 'timestamp');
      if (opts?.slug !== undefined) { clauses.push('slug = ?'); params.push(assertSafeSlug(opts.slug)); }
      if (opts?.afterId !== undefined) { clauses.push('id > ?'); params.push(opts.afterId); }
      const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
      const orderDir = opts?.order === 'desc' ? 'DESC' : 'ASC';
      const limitSql = opts?.limit !== undefined ? ' LIMIT ?' : '';
      if (opts?.limit !== undefined) params.push(Math.trunc(opts.limit));
      return rawDb.prepare(`SELECT id, timestamp, slug, event_type, phase, detail FROM ${table}${where} ORDER BY id ${orderDir}${limitSql}`).all(...params).map(mapTaskEventRow);
    },
    listLedgerEntries(filter) {
      const clauses: string[] = [], params: SQLInputValue[] = [];
      if (filter?.kind !== undefined) { clauses.push('kind = ?'); params.push(filter.kind); }
      if (filter?.slug !== undefined) { clauses.push('slug = ?'); params.push(filter.slug); }
      if (filter?.feature !== undefined) { clauses.push('feature = ?'); params.push(filter.feature); }
      const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
      const out: LedgerEntry[] = [];
      for (const row of rawDb.prepare(`SELECT payload_json FROM ledger_entries${where} ORDER BY timestamp ASC, rowid ASC`).all(...params)) {
        const json = asStr(row['payload_json']);
        if (!json) continue;
        try { out.push(normalizeLedgerEntryRead(JSON.parse(json) as LedgerEntry)); } catch { /* ignore */ }
      }
      return out;
    },
    getLedgerEntry(id) {
      const row = prep('SELECT payload_json FROM ledger_entries WHERE id = ?').get(id);
      const json = row ? asStr(row['payload_json']) : null;
      if (!json) return null;
      try { return JSON.parse(json) as LedgerEntry; } catch { return null; }
    },
    hasUsageEntries() { return prep("SELECT 1 FROM ledger_entries WHERE kind = 'usage' LIMIT 1").get() !== undefined; },
    insertLedgerEntries(entries) { return entries.length === 0 ? 0 : runTx(() => insertLedgerBatchInTx(entries)); },
    updateLedgerEntry(entry) {
      return runTx(() => {
        const res = prep(UPDATE_LEDGER_SQL).run(
          entry.kind, entry.timestamp, entry.slug, entry.feature,
          entry.kind === 'usage' ? (entry.role ?? null) : null,
          entry.kind === 'usage' ? (entry.provider ?? null) : null,
          entry.kind === 'usage' ? (entry.model ?? null) : null,
          entry.kind === 'usage' ? (entry.billing ?? null) : null,
          entry.kind === 'usage' ? (entry.rework ? 1 : 0) : null,
          entry.kind === 'lifecycle' ? (entry.event ?? null) : null,
          JSON.stringify(entry),
          entry.id,
        );
        return Number(res.changes) > 0;
      });
    },
    replaceLedgerEntries(entries) { return runTx(() => { prep('DELETE FROM ledger_entries').run(); return insertLedgerBatchInTx(entries); }); },
    getCache(key) { const row = prep('SELECT value_text FROM runtime_cache WHERE key = ?').get(key); return row ? asStr(row['value_text']) : null; },
    setCache(key, value, updatedAt) { prep(SET_CACHE_SQL).run(key, value, updatedAt ?? new Date().toISOString()); },
    setCacheBatch(entries) {
      if (entries.length === 0) return;
      runTx(() => {
        const stmt = prep(SET_CACHE_SQL);
        const fallbackNow = new Date().toISOString();
        for (const entry of entries) {
          stmt.run(entry.key, entry.value, entry.updatedAt ?? fallbackNow);
        }
      });
    },
    runInTransaction(fn) { return runTx(fn); },
    deleteCache(key) { return Number(prep('DELETE FROM runtime_cache WHERE key = ?').run(key).changes) > 0; },
    listCacheByPrefix(prefix) {
      return prep('SELECT key, value_text, updated_at FROM runtime_cache WHERE substr(key, 1, ?) = ? ORDER BY updated_at ASC, key ASC')
        .all(prefix.length, prefix)
        .map((r) => ({ key: String(r['key']), value: String(r['value_text']), updatedAt: String(r['updated_at']) }));
    },
    deleteCacheByPrefix(prefix) {
      return Number(prep('DELETE FROM runtime_cache WHERE substr(key, 1, ?) = ?').run(prefix.length, prefix).changes);
    },
    seedLegacyState(opts) {
      const usageRel = opts?.usageLedgerRel ?? 'docs/usage.jsonl';
      const usagePath = path.isAbsolute(usageRel) ? normalizeWinPath(usageRel) : path.join(root, usageRel);
      const force = opts?.force === true, includeStatus = opts?.includeStatusJson !== false;
      let usageStat: fs.Stats | null = null;
      try { const st = fs.statSync(usagePath); if (st.isFile()) usageStat = st; } catch { /* missing */ }
      const currentSig = usageStat ? `${usageStat.mtimeMs}:${usageStat.size}` : null;
      const ledgerUnchanged = currentSig === null || (!force && handle.getMeta('legacy_usage_sig') === currentSig);
      const parsedLedger = !ledgerUnchanged ? parseLedgerJsonlFile(usagePath) : [];
      const parsedStatuses = includeStatus ? parseLegacyStatusFiles(root) : [];
      const hasStatusUpdates = parsedStatuses.some((st) => {
        const existing = getStatusRaw(st.slug);
        return !existing || isStrictlyNewerTimestamp(st.updatedAt, existing.updatedAt);
      });
      if (ledgerUnchanged && !hasStatusUpdates) {
        return { importedLedgerCount: 0, importedStatusCount: 0, skippedUnchanged: !force };
      }
      return runTx(() => {
        let importedLedgerCount = 0;
        if (!ledgerUnchanged) {
          importedLedgerCount = insertLedgerBatchInTx(parsedLedger);
          prep(SET_META_SQL).run('legacy_usage_sig', currentSig, new Date().toISOString());
        }
        let importedStatusCount = 0;
        for (const st of parsedStatuses) {
          const existing = getStatusRaw(st.slug);
          if (!existing || isStrictlyNewerTimestamp(st.updatedAt, existing.updatedAt)) {
            upsertStatusRowInTx(st, st.slug);
            importedStatusCount += 1;
          }
        }
        return { importedLedgerCount, importedStatusCount, skippedUnchanged: !force && ledgerUnchanged && importedStatusCount === 0 };
      });
    },
    getLatestChangeMarker() {
      const row = prep(`SELECT COALESCE((SELECT MAX(id) FROM task_events), 0) AS max_event_id,
        (SELECT MAX(updated_at) FROM task_status) AS latest_status_updated_at,
        (SELECT COUNT(*) FROM ledger_entries) AS ledger_count,
        (SELECT MAX(updated_at) FROM runtime_cache) AS latest_cache_updated_at`).get();
      return {
        maxEventId: asNum(row?.['max_event_id']),
        latestStatusUpdatedAt: asStr(row?.['latest_status_updated_at']),
        ledgerCount: asNum(row?.['ledger_count']),
        latestCacheUpdatedAt: asStr(row?.['latest_cache_updated_at']),
      };
    },
    getOrchestratorItem(id) {
      const row = prep('SELECT * FROM orchestrator_items WHERE id = ?').get(id);
      return row ? mapOrchestratorItemRow(row) : null;
    },
    getOrchestratorItemBySlug(slug) {
      const safeSlug = assertSafeSlug(slug);
      const row = prep(
        `SELECT * FROM orchestrator_items WHERE slug = ?
         ORDER BY CASE WHEN stage IN ('MERGED', 'DISCARDED') THEN 1 ELSE 0 END ASC, updated_at DESC, created_at DESC, id DESC LIMIT 1`,
      ).get(safeSlug);
      return row ? mapOrchestratorItemRow(row) : null;
    },
    listOrchestratorItems(filter) {
      const clauses: string[] = [], params: SQLInputValue[] = [];
      if (filter?.stage !== undefined) { clauses.push('stage = ?'); params.push(filter.stage); }
      if (filter?.slug !== undefined) { clauses.push('slug = ?'); params.push(assertSafeSlug(filter.slug)); }
      if (filter?.includeTerminal !== true && filter?.stage === undefined) {
        clauses.push("stage NOT IN ('MERGED', 'DISCARDED')");
      }
      const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
      return rawDb.prepare(`SELECT * FROM orchestrator_items${where} ORDER BY priority DESC, created_at ASC, id ASC`).all(...params).map(mapOrchestratorItemRow);
    },
    upsertOrchestratorItem(item) {
      const safeSlug = assertSafeSlug(item.slug);
      prep(UPSERT_ORCH_ITEM_SQL).run(
        item.id, safeSlug, item.title, item.requestText, item.sourceChatId ?? null, item.complexity, item.stage,
        JSON.stringify(item.scopeGlobs), JSON.stringify(item.dependsOn), JSON.stringify(item.gatePolicy),
        Math.trunc(item.priority), item.activeSessionId ?? null, item.specPath ?? null, item.blockedReason ?? null,
        item.integrationBatchId ?? null, item.targetBranch ?? null, item.workerProfile ?? null,
        item.createdAt, item.updatedAt,
      );
    },
    upsertIntegrationBatch(batch) {
      const safeChatWtSlug = assertSafeSlug(batch.chatWorktreeSlug, 'chatWorktreeSlug');
      const safeStagingSlug = batch.stagingSlug ? assertSafeSlug(batch.stagingSlug, 'stagingSlug') : null;
      prep(UPSERT_INTEGRATION_BATCH_SQL).run(
        batch.batchId,
        batch.chatSessionId,
        safeChatWtSlug,
        safeStagingSlug,
        batch.stagingBranch ?? null,
        batch.baseCommitSha ?? null,
        batch.status,
        JSON.stringify(batch.stagedSlugs),
        batch.integrationHeadSha ?? null,
        batch.verifiedChatHeadSha ?? null,
        batch.verifiedStagingHeadSha ?? null,
        Math.max(0, Math.trunc(batch.triageAttempts)),
        batch.failureReason ?? null,
        batch.createdAt,
        batch.updatedAt,
      );
    },
    getIntegrationBatch(batchId) {
      if (!integrationBatchesAvailable) return null;
      const row = prep('SELECT * FROM integration_batches WHERE batch_id = ?').get(batchId);
      return row ? mapIntegrationBatchRow(row) : null;
    },
    getActiveIntegrationBatchForChat(chatSessionId) {
      if (!integrationBatchesAvailable) return null;
      const row = prep(
        `SELECT * FROM integration_batches
         WHERE chat_session_id = ? AND status NOT IN ('PROMOTED', 'DISCARDED')
         ORDER BY updated_at DESC, created_at DESC, batch_id DESC LIMIT 1`,
      ).get(chatSessionId);
      return row ? mapIntegrationBatchRow(row) : null;
    },
    listIntegrationBatches(filter) {
      if (!integrationBatchesAvailable) return [];
      const clauses: string[] = [], params: SQLInputValue[] = [];
      if (filter?.chatSessionId !== undefined) {
        clauses.push('chat_session_id = ?');
        params.push(filter.chatSessionId);
      }
      if (filter?.promotedSince !== undefined) {
        clauses.push("status = 'PROMOTED' AND updated_at >= ?");
        params.push(filter.promotedSince);
      } else if (filter?.includeTerminal !== true) {
        clauses.push("status NOT IN ('PROMOTED', 'DISCARDED')");
      }
      const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
      return rawDb.prepare(`SELECT * FROM integration_batches${where} ORDER BY updated_at DESC, created_at DESC, batch_id DESC`).all(...params).map(mapIntegrationBatchRow);
    },
    getOrchestratorSession(id) {
      const row = prep('SELECT * FROM orchestrator_sessions WHERE id = ?').get(id);
      return row ? mapOrchestratorSessionRow(row) : null;
    },
    listOrchestratorSessions(filter) {
      const clauses: string[] = [], params: SQLInputValue[] = [];
      observationWhere(filter?.observation, clauses, params, 'slug', 'started_at', true);
      if (filter?.status !== undefined) { clauses.push('status = ?'); params.push(filter.status); }
      if (filter?.lane !== undefined) { clauses.push('lane = ?'); params.push(filter.lane); }
      if (filter?.itemId !== undefined) { clauses.push('item_id = ?'); params.push(filter.itemId); }
      const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
      return rawDb.prepare(`SELECT * FROM orchestrator_sessions${where} ORDER BY started_at ASC, id ASC`).all(...params).map(mapOrchestratorSessionRow);
    },
    upsertOrchestratorSession(session) {
      const safeSlug = assertSafeSlug(session.slug);
      prep(UPSERT_ORCH_SESSION_SQL).run(
        session.id, session.itemId, safeSlug, session.lane, session.status,
        JSON.stringify(session.claimedScopes), session.workerRef ?? null,
        session.startedAt, session.endedAt ?? null, session.note ?? null,
      );
    },
    claimLifecycleAction(input) {
      return runTx(() => {
        const hit = prep("SELECT * FROM lifecycle_action_claims WHERE action_key = ? AND status IN ('CLAIMED', 'UNCERTAIN') ORDER BY created_at DESC, rowid DESC LIMIT 1").get(input.actionKey);
        if (hit) { const conflict = mapLifecycleClaimRow(hit); return { claimed: false, claim: conflict, conflict }; }
        const ts = input.now ?? new Date().toISOString(), status = input.initialStatus ?? 'CLAIMED';
        const claim: LifecycleActionClaimRecord = {
          claimId: input.claimId?.trim() || `lclm_${randomUUID()}`, actionKey: input.actionKey, actionKind: input.actionKind, targetRef: input.targetRef, triggerSource: input.triggerSource,
          status, evidenceJson: input.evidenceJson ?? '{}', detail: input.detail ?? null, createdAt: ts, updatedAt: ts, completedAt: status === 'COMPLETED' ? ts : null,
        };
        prep(INSERT_CLAIM_SQL).run(claim.claimId, claim.actionKey, claim.actionKind, claim.targetRef, claim.triggerSource, claim.status, claim.evidenceJson, claim.detail, claim.createdAt, claim.updatedAt, claim.completedAt);
        return { claimed: true, claim };
      });
    },
    finalizeLifecycleActionClaim(claimId, status, detail, now) {
      return runTx(() => {
        const row = prep('SELECT * FROM lifecycle_action_claims WHERE claim_id = ?').get(claimId);
        if (!row) return null;
        const existing = mapLifecycleClaimRow(row), ts = now ?? new Date().toISOString();
        const completedAt = status === 'COMPLETED' || status === 'FAILED' ? ts : null, nextDetail = detail !== undefined ? detail : existing.detail;
        prep(UPDATE_CLAIM_SQL).run(status, nextDetail, ts, completedAt, claimId);
        return { ...existing, status, detail: nextDetail, updatedAt: ts, completedAt };
      });
    },
    listLifecycleActionClaims(filter) {
      if (filter?.limit !== undefined && filter.limit <= 0) return [];
      const clauses: string[] = [], params: SQLInputValue[] = [];
      for (const [col, val] of [['action_key', filter?.actionKey], ['action_kind', filter?.actionKind], ['target_ref', filter?.targetRef], ['status', filter?.status]] as const) {
        if (val !== undefined) { clauses.push(`${col} = ?`); params.push(val); }
      }
      if (filter?.limit !== undefined) params.push(Math.trunc(filter.limit));
      const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
      return rawDb.prepare(`SELECT * FROM lifecycle_action_claims${where} ORDER BY created_at ASC, rowid ASC${filter?.limit !== undefined ? ' LIMIT ?' : ''}`).all(...params).map(mapLifecycleClaimRow);
    },
    getWorkOrder(id) {
      const safeId = assertSafeSlug(id, 'workOrderId');
      const row = prep('SELECT * FROM work_orders WHERE id = ?').get(safeId);
      return row ? mapWorkOrderRow(row) : null;
    },
    listWorkOrders(filter) {
      const clauses: string[] = [], params: SQLInputValue[] = [];
      if (filter?.status !== undefined) {
        clauses.push('status = ?');
        params.push(filter.status);
      } else if (filter?.includeTerminal === false) {
        clauses.push("status NOT IN ('MERGED', 'CANCELLED')");
      }
      const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
      return rawDb.prepare(`SELECT * FROM work_orders${where} ORDER BY updated_at DESC, id ASC`).all(...params).map(mapWorkOrderRow);
    },
    upsertWorkOrder(record) {
      const safeId = assertSafeSlug(record.id, 'workOrderId');
      prep(UPSERT_WORK_ORDER_SQL).run(
        safeId, Math.max(1, Math.trunc(record.revision)), record.title, record.purpose,
        JSON.stringify(record.acceptanceCriteria), JSON.stringify(record.domainIds),
        JSON.stringify(record.publicContracts), JSON.stringify(record.dependsOn),
        JSON.stringify(record.nonGoals), record.status, record.rulingRef ?? null,
        record.baselineHash, JSON.stringify(record.physicalScopeGlobs),
        record.fileScopeGrants ? JSON.stringify(record.fileScopeGrants) : null,
        record.inspectionInput?.revision === record.revision ? JSON.stringify(record.inspectionInput) : null,
        record.complexity, JSON.stringify(record.attachmentIds ?? []), record.sessionId ?? null, record.workerProfile ?? null,
        record.createdAt, record.updatedAt,
      );
    },
    insertSessionAttachment(record) {
      prep(INSERT_SESSION_ATTACHMENT_SQL).run(
        record.id, record.sessionId, Math.max(1, Math.trunc(record.orderIndex)),
        record.mediaType, Math.max(0, Math.trunc(record.sizeBytes)), record.sha256,
        record.physicalPath, record.createdAt,
      );
    },
    getSessionAttachment(id) {
      const row = prep('SELECT * FROM session_attachments WHERE id = ?').get(id);
      return row ? mapSessionAttachmentRow(row) : null;
    },
    listSessionAttachments(sessionId) {
      return rawDb
        .prepare('SELECT * FROM session_attachments WHERE session_id = ? ORDER BY order_index ASC, created_at ASC, id ASC')
        .all(sessionId)
        .map(mapSessionAttachmentRow);
    },
    getNextSessionAttachmentOrder(sessionId) {
      const row = prep('SELECT COALESCE(MAX(order_index), 0) AS max_order FROM session_attachments WHERE session_id = ?').get(sessionId);
      return Math.max(0, Math.trunc(asNum(row?.['max_order']))) + 1;
    },
    getProductRuling(id) {
      const row = prep('SELECT * FROM product_rulings WHERE id = ?').get(id);
      return row ? mapProductRulingRow(row) : null;
    },
    listProductRulings(filter) {
      if (filter?.limit !== undefined && filter.limit <= 0) return [];
      const limitSql = filter?.limit !== undefined ? ' LIMIT ?' : '';
      const params: SQLInputValue[] = filter?.limit !== undefined ? [Math.trunc(filter.limit)] : [];
      return rawDb.prepare(`SELECT * FROM product_rulings ORDER BY created_at DESC, id DESC${limitSql}`).all(...params).map(mapProductRulingRow);
    },
    insertProductRuling(record) {
      prep(INSERT_RULING_SQL).run(
        record.id, record.authorityTier, record.triggerKind, record.triggerId ?? null,
        JSON.stringify(record.affectedWorkOrders), record.decisionSummary, record.rationale,
        JSON.stringify(record.criteriaUpdates), record.humanDecisionRef ?? null, record.createdAt,
      );
    },
    listProjectAssessments() {
      if (!projectAssessmentsAvailable) return [];
      return prep('SELECT * FROM project_assessments ORDER BY decided_at DESC, work_order_id, candidate_sha').all().map(mapProjectAssessmentRow);
    },
    saveProjectAssessment(record) {
      prep(UPSERT_ASSESSMENT_SQL).run(
        record.workOrderId, record.candidateSha, record.decidedAt, record.aiApproved == null ? null : Number(record.aiApproved),
        record.decision, record.repeatFeedback, record.repeatApproach, record.handoff, record.minutes, record.revision,
      );
    },
    getProtocolMessage(id) {
      const row = prep('SELECT * FROM protocol_messages WHERE id = ?').get(id);
      return row ? mapProtocolMessageRow(row) : null;
    },
    listProtocolMessages(filter) {
      if (filter?.limit !== undefined && filter.limit <= 0) return [];
      const clauses: string[] = [], params: SQLInputValue[] = [];
      observationWhere(filter?.observation, clauses, params, 'work_order_id', 'created_at');
      // Actionable requests must match the revision accepted by human-decide.
      // Unfiltered history and direct ID lookups still expose the original record.
      if (filter?.kind === 'human_decision_request' && filter.status === 'OPEN') {
        clauses.push('NOT EXISTS (SELECT 1 FROM work_orders w WHERE w.id = protocol_messages.work_order_id AND w.revision > protocol_messages.revision)');
      }
      for (const [col, val] of [['kind', filter?.kind], ['work_order_id', filter?.workOrderId], ['status', filter?.status]] as const) {
        if (val !== undefined) { clauses.push(`${col} = ?`); params.push(val); }
      }
      const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
      const limitSql = filter?.limit !== undefined ? ' LIMIT ?' : '';
      if (filter?.limit !== undefined) params.push(Math.trunc(filter.limit));
      return rawDb.prepare(`SELECT * FROM protocol_messages${where} ORDER BY created_at DESC, id DESC${limitSql}`).all(...params).map(mapProtocolMessageRow);
    },
    upsertProtocolMessage(record) {
      prep(UPSERT_PROTO_MSG_SQL).run(
        record.id, record.kind, record.workOrderId, Math.trunc(record.revision),
        record.baselineHash ?? null, record.headSha ?? null, record.status,
        record.payloadJson, record.createdAt, record.updatedAt,
      );
    },
    hasKnowledgeFts() { return ftsAvailable; },
    replaceKnowledgeFtsRows(rows) {
      if (!ftsAvailable) return;
      runTx(() => {
        rawDb.exec('DELETE FROM knowledge_fts');
        const ins = prep('INSERT INTO knowledge_fts (doc_id, audience, source_kind, title, body, tags) VALUES (?, ?, ?, ?, ?, ?)');
        for (const r of rows) {
          ins.run(r.docId, r.audience, r.sourceKind, r.title, r.body, r.tags);
        }
      });
    },
    searchKnowledgeFts(queryTokens, opts) {
      if (!ftsAvailable) return [];
      const cleanTokens = [...new Set(queryTokens.map((t) => t.replace(/["'()*^:\\]/g, '').trim()).filter((t) => t.length >= 1))];
      if (cleanTokens.length === 0) return [];
      const matchExpr = cleanTokens.map((t) => `"${t}"`).join(' OR ');
      const limit = Math.max(1, Math.min(100, Math.trunc(opts?.limit ?? 10)));
      const clauses = ['knowledge_fts MATCH ?'];
      const params: SQLInputValue[] = [matchExpr];
      if (opts?.audience) {
        clauses.push('audience = ?');
        params.push(opts.audience);
      }
      params.push(limit);
      try {
        const rows = rawDb.prepare(
          `SELECT doc_id, audience, source_kind, bm25(knowledge_fts) AS rank FROM knowledge_fts WHERE ${clauses.join(' AND ')} ORDER BY rank ASC LIMIT ?`,
        ).all(...params);
        return rows.map((r) => ({
          docId: String(r['doc_id']),
          audience: String(r['audience']) as 'orchestrator' | 'implementation',
          sourceKind: String(r['source_kind']) as 'knowledge_card' | 'product_ruling' | 'work_order',
          rank: asNum(r['rank']),
        }));
      } catch {
        return [];
      }
    },
    hasChatMemoryFts() { return chatMemoryFtsAvailable; },
    replaceSessionChatMemory(sessionId, entries, ftsRows) {
      runTx(() => {
        prep('DELETE FROM chat_memory_entries WHERE session_id = ?').run(sessionId);
        const ins = prep(INSERT_CHAT_MEMORY_ENTRY_SQL);
        for (const e of entries) {
          ins.run(
            e.entryId,
            e.sessionId,
            e.messageId,
            Math.max(1, Math.trunc(e.turnIndex)),
            e.role,
            e.rawText,
            e.sanitizedText,
            e.createdAt,
          );
        }
        if (chatMemoryFtsAvailable) {
          prep('DELETE FROM chat_memory_fts WHERE session_id = ?').run(sessionId);
          const insFts = prep('INSERT INTO chat_memory_fts (entry_id, session_id, role, turn_index, tokens) VALUES (?, ?, ?, ?, ?)');
          for (const r of ftsRows) {
            insFts.run(r.entryId, r.sessionId, r.role, Math.max(1, Math.trunc(r.turnIndex)), r.tokens);
          }
        }
      });
    },
    listChatMemoryEntries(sessionId) {
      return (rawDb.prepare(
        'SELECT * FROM chat_memory_entries WHERE session_id = ? ORDER BY turn_index ASC, created_at ASC, entry_id ASC',
      ).all(sessionId) as Array<Record<string, unknown>>).map(mapChatMemoryEntryRow);
    },
    deleteChatMemoryForSession(sessionId) {
      runTx(() => {
        prep('DELETE FROM chat_memory_entries WHERE session_id = ?').run(sessionId);
        prep('DELETE FROM chat_session_summaries WHERE session_id = ?').run(sessionId);
        if (chatMemoryFtsAvailable) {
          prep('DELETE FROM chat_memory_fts WHERE session_id = ?').run(sessionId);
        }
      });
    },
    searchChatMemoryFts(sessionId, queryTokens, opts) {
      if (!chatMemoryFtsAvailable) return [];
      const cleanTokens = [...new Set(queryTokens.map((t) => t.replace(/["'()*^:\\]/g, '').trim()).filter((t) => t.length >= 1))];
      if (cleanTokens.length === 0) return [];
      const matchExpr = cleanTokens.map((t) => `"${t}"`).join(' OR ');
      const limit = Math.max(1, Math.min(100, Math.trunc(opts?.limit ?? 10)));
      try {
        const rows = rawDb.prepare(
          'SELECT entry_id, session_id, role, turn_index, bm25(chat_memory_fts) AS rank FROM chat_memory_fts WHERE chat_memory_fts MATCH ? AND session_id = ? ORDER BY rank ASC LIMIT ?',
        ).all(matchExpr, sessionId, limit);
        return rows.map((r) => ({
          entryId: String(r['entry_id']),
          sessionId: String(r['session_id']),
          role: String(r['role']) === 'assistant' ? 'assistant' : 'user',
          turnIndex: asNum(r['turn_index']),
          rank: asNum(r['rank']),
        }));
      } catch {
        return [];
      }
    },
    getChatSessionSummary(sessionId) {
      const row = rawDb.prepare('SELECT * FROM chat_session_summaries WHERE session_id = ?').get(sessionId) as Record<string, unknown> | undefined;
      return row ? mapChatSessionSummaryRow(row) : null;
    },
    upsertChatSessionSummary(record) {
      prep(UPSERT_CHAT_SESSION_SUMMARY_SQL).run(
        record.sessionId,
        record.summaryMd,
        Math.max(0, Math.trunc(record.messageCount)),
        record.lastMessageId ?? null,
        record.updatedAt,
      );
    },
    insertExecutionSpan(record) {
      prep(INSERT_EXEC_SPAN_SQL).run(
        record.spanId,
        record.chatSessionId ?? null,
        record.workOrderId,
        Math.max(1, Math.trunc(record.revision)),
        record.parentSpanId ?? null,
        record.actor,
        record.stage,
        record.status,
        record.startedAt,
        record.endedAt ?? null,
        record.durationMs !== null && Number.isFinite(record.durationMs) ? Math.max(0, Math.round(record.durationMs)) : null,
        Math.max(0, Math.trunc(record.inputTokens)),
        Math.max(0, Math.trunc(record.cachedTokens)),
        Math.max(0, Math.trunc(record.outputTokens)),
        Number.isFinite(record.costJpy) ? Math.max(0, record.costJpy) : 0,
        Math.max(1, Math.trunc(record.attemptNo)),
        record.model ?? null,
        record.detailSummary ?? null,
      );
    },
    finishExecutionSpan(spanId, patch) {
      return runTx(() => {
        const row = prep('SELECT * FROM execution_spans WHERE span_id = ?').get(spanId);
        if (!row) return null;
        const existing = mapExecutionSpanRow(row);
        const endedAt = patch.endedAt ?? new Date().toISOString();
        let durationMs: number;
        if (patch.durationMs !== undefined && Number.isFinite(patch.durationMs)) {
          durationMs = Math.max(0, Math.round(patch.durationMs));
        } else {
          const sMs = Date.parse(existing.startedAt);
          const eMs = Date.parse(endedAt);
          durationMs = Number.isFinite(sMs) && Number.isFinite(eMs) && eMs >= sMs ? Math.round(eMs - sMs) : 0;
        }
        const inputTokens = patch.inputTokens !== undefined && Number.isFinite(patch.inputTokens) ? Math.max(0, Math.trunc(patch.inputTokens)) : existing.inputTokens;
        const cachedTokens = patch.cachedTokens !== undefined && Number.isFinite(patch.cachedTokens) ? Math.max(0, Math.trunc(patch.cachedTokens)) : existing.cachedTokens;
        const outputTokens = patch.outputTokens !== undefined && Number.isFinite(patch.outputTokens) ? Math.max(0, Math.trunc(patch.outputTokens)) : existing.outputTokens;
        const costJpy = patch.costJpy !== undefined && Number.isFinite(patch.costJpy) ? Math.max(0, patch.costJpy) : existing.costJpy;
        const model = patch.model !== undefined ? patch.model : existing.model;
        const detailSummary = patch.detailSummary !== undefined ? patch.detailSummary : existing.detailSummary;
        prep(FINISH_EXEC_SPAN_SQL).run(
          patch.status,
          endedAt,
          durationMs,
          inputTokens,
          cachedTokens,
          outputTokens,
          costJpy,
          model,
          detailSummary,
          spanId,
        );
        return {
          ...existing,
          status: patch.status,
          endedAt,
          durationMs,
          inputTokens,
          cachedTokens,
          outputTokens,
          costJpy,
          model,
          detailSummary,
        };
      });
    },
    listExecutionSpans(filter) {
      if (filter?.observation && !executionSpansAvailable) throw new Error('Execution spans unavailable');
      if (!executionSpansAvailable) return [];
      if (filter?.limit !== undefined && filter.limit <= 0) return [];
      const clauses: string[] = [];
      const params: SQLInputValue[] = [];
      observationWhere(filter?.observation, clauses, params, 'work_order_id', 'started_at', true);
      if (filter?.historyFor) {
        clauses.push('(chat_session_id IN (SELECT value FROM json_each(?)) OR work_order_id IN (SELECT value FROM json_each(?)))');
        params.push(JSON.stringify(filter.historyFor.chatIds), JSON.stringify(filter.historyFor.ownerIds));
      }
      if (filter?.workOrderId !== undefined) { clauses.push('work_order_id = ?'); params.push(filter.workOrderId); }
      if (filter?.chatSessionId !== undefined) { clauses.push('chat_session_id = ?'); params.push(filter.chatSessionId); }
      if (filter?.status !== undefined) { clauses.push('status = ?'); params.push(filter.status); }
      if (filter?.stage !== undefined) { clauses.push('stage = ?'); params.push(filter.stage); }
      if (filter?.sinceIso !== undefined) { clauses.push('started_at >= ?'); params.push(filter.sinceIso); }
      if (filter?.overlap) {
        clauses.push('started_at < ? AND (ended_at IS NULL OR ended_at >= ?)');
        params.push(filter.overlap.untilIso, filter.overlap.fromIso);
      }
      if (filter?.topLevelOnly) { clauses.push('parent_span_id IS NULL'); }
      const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
      if (filter?.limit !== undefined) {
        const limit = Math.trunc(filter.limit);
        const rows = rawDb.prepare(`SELECT * FROM execution_spans${where} ORDER BY started_at DESC, rowid DESC LIMIT ?`).all(...params, limit);
        return rows.reverse().map(mapExecutionSpanRow);
      }
      return rawDb.prepare(`SELECT * FROM execution_spans${where} ORDER BY started_at ASC, rowid ASC`).all(...params).map(mapExecutionSpanRow);
    },
    getNextExecutionAttempt(workOrderId, stage) {
      if (!executionSpansAvailable) return 1;
      const row = prep('SELECT COALESCE(MAX(attempt_no), 0) + 1 AS next_attempt FROM execution_spans WHERE work_order_id = ? AND stage = ?').get(workOrderId, stage);
      return Math.max(1, Math.trunc(asNum(row?.['next_attempt'] ?? 1)));
    },
    upsertOntologyPlaybookEntry(entry) {
      const domainId = assertSafeSlug(entry.domainId, 'ontology domainId');
      if (entry.kind !== 'WORKED' && entry.kind !== 'DEAD_END') {
        throw new Error(`Invalid ontology playbook kind "${String(entry.kind)}": expected WORKED or DEAD_END.`);
      }
      const ref = entry.ref.trim();
      const summary = entry.summary.trim();
      if (!ref) throw new Error('Ontology playbook ref must be non-empty.');
      if (!summary) throw new Error('Ontology playbook summary must be non-empty.');
      const updatedAt = entry.updatedAt ?? new Date().toISOString();
      prep(UPSERT_ONT_PLAYBOOK_SQL).run(domainId, entry.kind, ref, summary, updatedAt);
      return true;
    },
    removeOntologyPlaybookEntries(params) {
      if (!ontologyPlaybookAvailable) return 0;
      const ref = params.ref.trim();
      if (!ref) throw new Error('Ontology playbook ref must be non-empty.');
      if (params.kind !== undefined && params.kind !== 'WORKED' && params.kind !== 'DEAD_END') {
        throw new Error(`Invalid ontology playbook kind "${String(params.kind)}": expected WORKED or DEAD_END.`);
      }
      const clauses: string[] = ['ref = ?'];
      const sqlParams: SQLInputValue[] = [ref];
      if (params.domainId !== undefined) {
        clauses.push('domain_id = ?');
        sqlParams.push(assertSafeSlug(params.domainId, 'ontology domainId'));
      }
      if (params.kind !== undefined) {
        clauses.push('kind = ?');
        sqlParams.push(params.kind);
      }
      const res = rawDb.prepare(`DELETE FROM ontology_playbook_entries WHERE ${clauses.join(' AND ')}`).run(...sqlParams);
      return Number(res.changes ?? 0);
    },
    listOntologyPlaybookEntries(filter) {
      if (!ontologyPlaybookAvailable) return [];
      const clauses: string[] = [];
      const sqlParams: SQLInputValue[] = [];
      if (filter?.domainId !== undefined) {
        clauses.push('domain_id = ?');
        sqlParams.push(assertSafeSlug(filter.domainId, 'ontology domainId'));
      }
      if (filter?.kind !== undefined) {
        if (filter.kind !== 'WORKED' && filter.kind !== 'DEAD_END') {
          throw new Error(`Invalid ontology playbook kind "${String(filter.kind)}": expected WORKED or DEAD_END.`);
        }
        clauses.push('kind = ?');
        sqlParams.push(filter.kind);
      }
      const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
      return rawDb.prepare(`SELECT * FROM ontology_playbook_entries${where} ORDER BY updated_at DESC, domain_id ASC, ref ASC`).all(...sqlParams).map(mapOntologyPlaybookRow);
    },
    upsertTrialRecord(record) {
      const slug = assertSafeSlug(record.slug, 'trial slug');
      prep(UPSERT_TRIAL_RECORD_SQL).run(
        slug,
        record.overallRecommendation,
        record.mergedCommitSha ?? null,
        JSON.stringify(record.pendingEvaluators),
        record.payloadJson,
        record.reportMd,
        record.createdAt,
        record.updatedAt,
      );
    },
    getTrialRecord(slug) {
      if (!trialRecordsAvailable) return null;
      const safeSlug = assertSafeSlug(slug, 'trial slug');
      const row = prep('SELECT * FROM trial_records WHERE slug = ?').get(safeSlug);
      return row ? mapTrialRecordRow(row) : null;
    },
    listTrialRecords() {
      if (!trialRecordsAvailable) return [];
      const rows = rawDb.prepare('SELECT * FROM trial_records ORDER BY updated_at DESC, slug ASC').all();
      const out: TrialDbRecord[] = [];
      for (const row of rows) {
        const mapped = mapTrialRecordRow(row);
        if (mapped) out.push(mapped);
      }
      return out;
    },
    listTrialSummaries(filter) {
      if (!trialRecordsAvailable) return [];
      // Keep the full reports, findings and black-box test payloads inside SQLite.
      const bySlug = 'slug' in filter;
      const rows = prep(`SELECT slug, updated_at, overall_recommendation,
        json_extract(payload_json, '$.candidateCommitSha') AS sha,
        json_type(payload_json, '$.canMerge') AS can_merge,
        json_type(payload_json, '$.deterministicPassed') AS passed,
        (json_extract(payload_json, '$.overallRecommendation') = overall_recommendation
          AND json_extract(payload_json, '$.quickOnly') IS NOT 1
          AND json_extract(payload_json, '$.requiredDiffTruncated') IS NOT 1
          AND json_extract(payload_json, '$.visualEvaluationStatus') IS NOT 'unavailable'
          AND json_array_length(payload_json, '$.pendingEvaluators') = 0
          AND json_array_length(payload_json, '$.evaluatorResults') > 0
          AND NOT EXISTS (SELECT 1 FROM json_each(payload_json, '$.evaluatorResults') AS ev
            WHERE CASE WHEN ev.type = 'object' THEN json_extract(ev.value, '$.status') END IS NOT 'COMPLETED')
        ) AS complete
        FROM trial_records
        WHERE ${bySlug ? 'slug = ?' : 'updated_at >= ? AND updated_at < ?'}
          AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.slug') = slug ELSE 0 END
        ORDER BY updated_at DESC, slug`).all(...(bySlug ? [filter.slug] : [filter.fromIso, filter.untilIso]));
      return rows.map(r => ({
        slug: String(r['slug']), updatedAt: String(r['updated_at']), candidateSha: String(r['sha'] ?? ''),
        recommendation: String(r['overall_recommendation']), canMerge: r['can_merge'] === 'true',
        deterministicPassed: r['passed'] === 'true', complete: r['complete'] === 1,
      }));
    },
    deleteTrialRecord(slug) {
      if (!trialRecordsAvailable) return false;
      const safeSlug = assertSafeSlug(slug, 'trial slug');
      const res = prep('DELETE FROM trial_records WHERE slug = ?').run(safeSlug);
      return Number(res.changes ?? 0) > 0;
    },
    insertDiscardRecord(record) {
      const slug = assertSafeSlug(record.slug, 'discard slug');
      const kind: 'discard' | 'revert' = record.kind === 'revert' ? 'revert' : 'discard';
      const id = record.id?.trim() || `${record.createdAt.replace(/[^0-9]/g, '').slice(0, 14)}-${slug}-${randomUUID().slice(0, 8)}`;
      const saved: DiscardDbRecord = {
        id,
        slug,
        kind,
        reason: record.reason,
        changedFiles: [...record.changedFiles],
        feature: record.feature ?? null,
        subsystem: record.subsystem ?? null,
        candidateCommitSha: record.candidateCommitSha ?? null,
        revertedCommitSha: record.revertedCommitSha ?? null,
        reportPath: record.reportPath ?? null,
        reportMd: record.reportMd,
        createdAt: record.createdAt,
      };
      prep(INSERT_DISCARD_RECORD_SQL).run(
        saved.id,
        saved.slug,
        saved.kind,
        saved.reason,
        JSON.stringify(saved.changedFiles),
        saved.feature,
        saved.subsystem,
        saved.candidateCommitSha,
        saved.revertedCommitSha,
        saved.reportPath,
        saved.reportMd,
        saved.createdAt,
      );
      return saved;
    },
    listDiscardRecords(filter) {
      if (!discardRecordsAvailable) return [];
      if (filter?.limit !== undefined && filter.limit <= 0) return [];
      const clauses: string[] = [];
      const sqlParams: SQLInputValue[] = [];
      if (filter?.slug !== undefined) {
        clauses.push('slug = ?');
        sqlParams.push(assertSafeSlug(filter.slug, 'discard slug'));
      }
      if (filter?.kind !== undefined) {
        clauses.push('kind = ?');
        sqlParams.push(filter.kind);
      }
      const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
      const limitSql = filter?.limit !== undefined ? ` LIMIT ?` : '';
      if (filter?.limit !== undefined) sqlParams.push(Math.trunc(filter.limit));
      return rawDb.prepare(`SELECT * FROM discard_records${where} ORDER BY created_at DESC, rowid DESC${limitSql}`).all(...sqlParams).map(mapDiscardRecordRow);
    },
  };
  return handle;
}

/** Runs `fn` with an open `StateDbHandle` and always closes it (preventing Windows WAL locks). */
export function withStateDb<T>(repoRoot: string, fn: (db: StateDbHandle) => T, opts?: OpenStateDbOptions): T {
  const db = openStateDb(repoRoot, opts);
  try { return fn(db); } finally { db.close(); }
}

const DURABLE_REBUILD_TABLES = [
  'project_assessments',
  'trial_records',
  'discard_records',
  'work_orders',
  'protocol_messages',
  'product_rulings',
  'orchestrator_items',
  'orchestrator_sessions',
  'integration_batches',
  'session_attachments',
  'execution_spans',
  'ontology_playbook_entries',
  'lifecycle_action_claims',
  'task_events',
  'forge_measurements',
  'chat_memory_entries',
  'chat_session_summaries',
] as const;

interface TableSnapshot {
  table: string;
  columns: string[];
  rows: Array<Record<string, unknown>>;
}

function snapshotReadableTables(dbPath: string, includeTaskStatus: boolean): TableSnapshot[] {
  if (!fs.existsSync(dbPath)) return [];
  let src: InstanceType<typeof DatabaseSync> | null = null;
  try {
    src = new DatabaseSync(dbPath, { timeout: DEFAULT_BUSY_TIMEOUT_MS, readOnly: true });
    const existingTables = new Set(
      (src.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name?: unknown }>)
        .map((r) => (typeof r.name === 'string' ? r.name : '')),
    );
    const tablesToCopy: string[] = [...DURABLE_REBUILD_TABLES];
    if (includeTaskStatus) tablesToCopy.push('task_status');
    const snapshots: TableSnapshot[] = [];
    for (const table of tablesToCopy) {
      if (!existingTables.has(table)) continue;
      const rows = src.prepare(`SELECT * FROM "${table}"`).all() as Array<Record<string, unknown>>;
      if (rows.length === 0) continue;
      const colInfo = src.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name?: unknown }>;
      const columns = colInfo.map((c) => (typeof c.name === 'string' ? c.name : '')).filter(Boolean);
      if (columns.length === 0) continue;
      snapshots.push({ table, columns, rows });
    }
    return snapshots;
  } catch {
    return [];
  } finally {
    try { if (src && src.isOpen) src.close(); } catch { /* ignore */ }
  }
}

function restoreTableSnapshots(dbPath: string, snapshots: readonly TableSnapshot[]): void {
  if (snapshots.length === 0) return;
  const dst = new DatabaseSync(dbPath, { timeout: DEFAULT_BUSY_TIMEOUT_MS });
  try {
    dst.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE');
    try {
      for (const snap of snapshots) {
        const targetCols = new Set(
          (dst.prepare(`PRAGMA table_info("${snap.table}")`).all() as Array<{ name?: unknown }>)
            .map((c) => (typeof c.name === 'string' ? c.name : '')),
        );
        const cols = snap.columns.filter((c) => targetCols.has(c));
        if (cols.length === 0) continue;
        const colList = cols.map((c) => `"${c}"`).join(', ');
        const placeholders = cols.map(() => '?').join(', ');
        const stmt = dst.prepare(`INSERT OR REPLACE INTO "${snap.table}" (${colList}) VALUES (${placeholders})`);
        for (const row of snap.rows) {
          const values = cols.map((c) => {
            const v = row[c];
            if (v === undefined) return null;
            return v as SQLInputValue;
          });
          stmt.run(...values);
        }
      }
      dst.exec(MOVE_MEASUREMENTS_SQL);
      dst.exec('COMMIT');
    } catch (err) {
      if (dst.isTransaction) { try { dst.exec('ROLLBACK'); } catch { /* ignore */ } }
      throw err;
    }
  } finally {
    try { if (dst.isOpen) dst.close(); } catch { /* ignore */ }
  }
}

/** Rebuilds `.crucible-runtime/crucible.db` from `usageJsonlPath` (or legacy `docs/usage.jsonl` + status JSONs) while preserving readable durable judgment tables. */
export function rebuildStateDb(repoRoot: string, opts?: RebuildStateDbOptions): RebuildStateDbResult {
  const root = normalizeWinPath(repoRoot), dbPath = getStateDbPath(root);
  const explicitJsonl = opts?.usageJsonlPath !== undefined
    ? (path.isAbsolute(opts.usageJsonlPath) ? normalizeWinPath(opts.usageJsonlPath) : path.resolve(root, opts.usageJsonlPath))
    : undefined;
  let explicitEntries: LedgerEntry[] = [];
  if (explicitJsonl !== undefined) {
    if (!fs.statSync(explicitJsonl).isFile()) throw new Error(`Ledger source is not a file: "${explicitJsonl}".`);
    fs.accessSync(explicitJsonl, fs.constants.R_OK);
    explicitEntries = parseLedgerJsonlFile(explicitJsonl);
  } else if (fs.existsSync(dbPath) && opts?.force !== true) {
    const usageRel = opts?.usageLedgerRel ?? 'docs/usage.jsonl';
    const legacyUsagePath = path.isAbsolute(usageRel) ? normalizeWinPath(usageRel) : path.join(root, usageRel);
    let hasLegacyUsage = false;
    try { hasLegacyUsage = fs.statSync(legacyUsagePath).isFile(); } catch { /* missing */ }
    const hasLegacyStatus = opts?.includeStatusJson !== false && parseLegacyStatusFiles(root).length > 0;
    let existingLedgerCount: number | null = null;
    try {
      existingLedgerCount = withStateDb(root, (db) => db.listLedgerEntries().length, { readonly: true });
    } catch { /* genuinely corrupted or unreadable DB; allow rebuild */ }
    if (existingLedgerCount !== null) {
      const hint = 'Run "crucible cost export --out <backup.jsonl>" then "crucible state rebuild --from-jsonl <backup.jsonl>", or pass --force.';
      if (!hasLegacyUsage && existingLedgerCount > 0) {
        throw new Error(`Refusing to wipe SQLite-only ledger data (${existingLedgerCount} entry(s)) in "${dbPath}" because "${legacyUsagePath}" does not exist. ${hint}`);
      }
      if (!hasLegacyUsage && !hasLegacyStatus) {
        throw new Error(`Refusing to wipe existing state DB "${dbPath}" because no legacy restore source exists. ${hint}`);
      }
    }
  }
  const preservedSnapshots = snapshotReadableTables(dbPath, opts?.includeStatusJson !== false);
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${dbPath}${suffix}`, { force: true });
  const rebuilt = withStateDb(root, (db) => {
    if (explicitJsonl !== undefined) {
      const importedLedgerCount = db.insertLedgerEntries(explicitEntries);
      let importedStatusCount = 0;
      if (opts?.includeStatusJson !== false) {
        for (const st of parseLegacyStatusFiles(root)) { db.upsertTaskStatus(st, false); importedStatusCount += 1; }
      }
      return { dbPath, importedStatusCount, importedLedgerCount };
    }
    const res = db.seedLegacyState({
      force: true,
      ...(opts?.usageLedgerRel !== undefined ? { usageLedgerRel: opts.usageLedgerRel } : {}),
      ...(opts?.includeStatusJson !== undefined ? { includeStatusJson: opts.includeStatusJson } : {}),
    });
    return { dbPath, importedStatusCount: res.importedStatusCount, importedLedgerCount: res.importedLedgerCount };
  });
  if (preservedSnapshots.length > 0) {
    // Preserve readable SQLite-primary judgment tables (and task_status when newer than legacy JSON).
    const taskStatusSnap = preservedSnapshots.filter((s) => s.table === 'task_status');
    const nonStatusSnaps = preservedSnapshots.filter((s) => s.table !== 'task_status');
    restoreTableSnapshots(dbPath, nonStatusSnaps);
    if (taskStatusSnap.length > 0) {
      withStateDb(root, (db) => db.runInTransaction(() => {
        for (const row of taskStatusSnap[0]!.rows) {
          const st = mapTaskStatusRow(row);
          const cur = db.getTaskStatus(st.slug);
          if (!cur || isStrictlyNewerTimestamp(st.updatedAt, cur.updatedAt)) {
            db.upsertTaskStatus(st, false);
          }
        }
      }));
    }
  }
  return rebuilt;
}

/** Exports ledger entries ordered by `(timestamp ASC, rowid ASC)` in NDJSON format. */
export function exportLedgerJsonl(repoRoot: string, opts?: { filter?: LedgerFilter; usageLedgerRel?: string }): string {
  return withStateDb(repoRoot, (db) => {
    db.seedLegacyState({ includeStatusJson: false, ...(opts?.usageLedgerRel !== undefined ? { usageLedgerRel: opts.usageLedgerRel } : {}) });
    const entries = db.listLedgerEntries(opts?.filter);
    return entries.length === 0 ? '' : `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`;
  });
}

/**
 * Settles a streaming (`stagingSlug === null`) COLLECTING batch inside an existing DB transaction
 * when one of its member tasks is cancelled/discarded.
 */
export function settleStreamingBatchOnMemberRemovedInTx(
  db: StateDbHandle,
  batchId: string,
  now: string,
): IntegrationBatchRecord | null {
  const batch = db.getIntegrationBatch(batchId);
  if (!batch || batch.stagingSlug !== null || batch.status !== 'COLLECTING') {
    return null;
  }
  const activeMembers = db.listOrchestratorItems({ includeTerminal: true }).filter(
    (m) => m.integrationBatchId === batchId && m.stage !== 'DISCARDED',
  );
  if (activeMembers.some((m) => m.stage !== 'MERGED')) {
    return null;
  }
  const updated: IntegrationBatchRecord = batch.stagedSlugs.length === 0
    ? {
        ...batch,
        status: 'DISCARDED',
        failureReason: 'All tasks in batch were cancelled.',
        updatedAt: now,
      }
    : batch.stagedSlugs.length === 1
      ? {
          ...batch,
          status: 'PROMOTED',
          failureReason: null,
          updatedAt: now,
        }
      : {
          ...batch,
          status: 'READY_TO_PROMOTE',
          failureReason: null,
          updatedAt: now,
        };
  db.upsertIntegrationBatch(updated);
  return updated;
}
