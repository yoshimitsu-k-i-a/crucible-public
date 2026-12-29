import * as fs from 'node:fs';
import * as path from 'node:path';
import { isPlainObject, normalizeWinPath } from '../../config.js';
import { getOrchestratorSnapshot } from '../../orchestration/queue/orchestrator.js';
import { getOrchestratorLogicalView } from '../../governance/protocol/protocol-ledger.js';
import {
  withStateDb,
  type OrchestratorItemRecord,
  type OrchestratorLane,
  type OrchestratorSessionRecord,
  type OrchestratorStage,
  type ProtocolMessageRecord,
  type StateDbHandle,
} from './state-db.js';

export type StateInvariantCode =
  | 'ACTIVE_STAGE_MISSING_SESSION'
  | 'INACTIVE_STAGE_HAS_ACTIVE_SESSION'
  | 'RUNNING_SESSION_STAGE_MISMATCH'
  | 'DUPLICATE_RUNNING_SESSIONS'
  | 'TERMINAL_ITEM_WORKER_RUNNING'
  | 'CANCELLED_WORKORDER_DESYNC'
  | 'MERGED_WORKORDER_DESYNC'
  | 'BLOCKED_OR_FAILED_MISSING_REASON'
  | 'APPROVED_REGRESSED_TO_IMPL'
  | 'APPROVED_SILENTLY_BLOCKED'
  | 'PAUSED_WITHOUT_OPEN_HOLD'
  | 'AWAITING_HUMAN_WITHOUT_REASON'
  | 'OPEN_HOLD_NOT_BLOCKING_QUEUED_ITEM'
  | 'PROMOTED_BATCH_HAS_UNMERGED_MEMBER'
  | 'DISCARDED_BATCH_HAS_STAGED_MEMBER'
  | 'STAGED_ITEM_BATCH_MISMATCH'
  | 'STALE_STAGED_SLUG_REENTRY'
  | 'DUPLICATE_OPEN_HREQ'
  | 'OPEN_HREQ_MISSING_FROM_SNAPSHOT'
  | 'LOGICAL_VIEW_MISSING_BLOCKED_REASON';

export interface StateInvariantViolation {
  code: StateInvariantCode;
  slug: string | null;
  detail: string;
}

const ACTIVE_STAGE_TO_LANE: Partial<Record<OrchestratorStage, OrchestratorLane>> = {
  DESIGNING: 'design',
  IMPLEMENTING: 'impl',
  REVIEWING: 'review',
  MERGING: 'merge',
};

const APPROVED_REGRESSION_STAGES = new Set<OrchestratorStage>([
  'DESIGN_QUEUED',
  'DESIGNING',
  'IMPL_QUEUED',
  'IMPLEMENTING',
  'VERIFY_FAILED',
]);

const QUEUED_STAGES = new Set<OrchestratorStage>([
  'DESIGN_QUEUED',
  'IMPL_QUEUED',
  'REVIEW_QUEUED',
  'MERGE_QUEUED',
]);

const STALE_STAGED_REENTRY_STAGES = new Set<OrchestratorStage>([
  'IMPL_QUEUED',
  'IMPLEMENTING',
  'REVIEW_QUEUED',
  'REVIEWING',
  'MERGE_QUEUED',
  'MERGING',
  'VERIFY_FAILED',
  'BLOCKED',
]);

function parsePayload(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function getAffectedWorkOrders(msg: ProtocolMessageRecord): string[] {
  const out = new Set<string>();
  if (msg.workOrderId && msg.workOrderId !== 'workspace') {
    out.add(msg.workOrderId);
  }
  const payload = parsePayload(msg.payloadJson);
  if (Array.isArray(payload['affectedWorkOrders'])) {
    for (const id of payload['affectedWorkOrders']) {
      if (typeof id === 'string' && id && id !== 'workspace') out.add(id);
    }
  }
  return [...out];
}

function buildLatestItemBySlug(items: readonly OrchestratorItemRecord[]): Map<string, OrchestratorItemRecord> {
  const map = new Map<string, OrchestratorItemRecord>();
  for (const it of items) {
    const prev = map.get(it.slug);
    if (!prev || it.updatedAt > prev.updatedAt || (it.updatedAt === prev.updatedAt && it.id > prev.id)) {
      map.set(it.slug, it);
    }
  }
  return map;
}

/** Validates cross-table runtime state invariants directly against an open StateDbHandle. */
export function checkStateInvariantsInDb(db: StateDbHandle): StateInvariantViolation[] {
  const violations: StateInvariantViolation[] = [];
  const items = db.listOrchestratorItems({ includeTerminal: true });
  const latestItemBySlug = buildLatestItemBySlug(items);
  const itemById = new Map<string, OrchestratorItemRecord>(items.map((i) => [i.id, i]));
  const runningSessions = db.listOrchestratorSessions({ status: 'RUNNING' });
  const workOrders = db.listWorkOrders({ includeTerminal: true });
  const batches = db.listIntegrationBatches({ includeTerminal: true });
  const batchById = new Map(batches.map((b) => [b.batchId, b]));
  const statusBySlug = new Map(db.listTaskStatuses().map((s) => [s.slug, s]));
  const openAlerts = db.listProtocolMessages({ kind: 'product_quality_alert', status: 'OPEN' });
  const openEscalations = db.listProtocolMessages({ kind: 'scope_escalation', status: 'OPEN' });
  const openHreqs = db.listProtocolMessages({ kind: 'human_decision_request', status: 'OPEN' });
  const approvedVerdicts = db.listProtocolMessages({ kind: 'review_result', status: 'APPROVED' });

  // 1. Session / Active-Stage Coherence
  const runningByItemId = new Map<string, OrchestratorSessionRecord[]>();
  for (const s of runningSessions) {
    const list = runningByItemId.get(s.itemId);
    if (list) list.push(s);
    else runningByItemId.set(s.itemId, [s]);
  }
  for (const [itemId, sessions] of runningByItemId.entries()) {
    if (sessions.length > 1) {
      const slug = itemById.get(itemId)?.slug ?? sessions[0]?.slug ?? null;
      violations.push({
        code: 'DUPLICATE_RUNNING_SESSIONS',
        slug,
        detail: `Item "${itemId}" has ${sessions.length} concurrent RUNNING sessions: [${sessions.map((s) => s.id).join(', ')}].`,
      });
    }
  }
  for (const item of items) {
    const expectedLane = ACTIVE_STAGE_TO_LANE[item.stage];
    const itemRunning = runningByItemId.get(item.id) ?? [];
    if (expectedLane) {
      const matching = item.activeSessionId
        ? itemRunning.find((s) => s.id === item.activeSessionId && s.lane === expectedLane)
        : undefined;
      if (!matching) {
        violations.push({
          code: 'ACTIVE_STAGE_MISSING_SESSION',
          slug: item.slug,
          detail: `Item "${item.id}" (${item.slug}) is ${item.stage} (expected lane=${expectedLane}) with activeSessionId=${String(item.activeSessionId)} and running=[${itemRunning.map((s) => `${s.id}:${s.lane}`).join(', ')}].`,
        });
      }
    } else if (item.activeSessionId !== null || itemRunning.length > 0) {
      violations.push({
        code: 'INACTIVE_STAGE_HAS_ACTIVE_SESSION',
        slug: item.slug,
        detail: `Item "${item.id}" (${item.slug}) is inactive stage ${item.stage} but activeSessionId=${String(item.activeSessionId)} and running=[${itemRunning.map((s) => s.id).join(', ')}].`,
      });
    }
  }
  for (const s of runningSessions) {
    const item = itemById.get(s.itemId);
    const expectedLane = item ? ACTIVE_STAGE_TO_LANE[item.stage] : undefined;
    if (!item || expectedLane !== s.lane || item.activeSessionId !== s.id) {
      violations.push({
        code: 'RUNNING_SESSION_STAGE_MISMATCH',
        slug: s.slug,
        detail: `RUNNING session "${s.id}" (lane=${s.lane}, itemId=${s.itemId}) mismatches item stage=${item?.stage ?? 'MISSING'} activeSessionId=${String(item?.activeSessionId ?? null)}.`,
      });
    }
  }

  // 2. Terminal / TaskStatus / WorkOrder Sync
  for (const item of items) {
    if (item.stage === 'DISCARDED' || item.stage === 'MERGED') {
      const st = statusBySlug.get(item.slug);
      if (st?.phase === 'WORKER_RUNNING' && latestItemBySlug.get(item.slug)?.id === item.id) {
        violations.push({
          code: 'TERMINAL_ITEM_WORKER_RUNNING',
          slug: item.slug,
          detail: `Terminal item "${item.id}" (${item.stage}) still has task_status.phase=WORKER_RUNNING.`,
        });
      }
    }
    if ((item.stage === 'BLOCKED' || item.stage === 'VERIFY_FAILED') && !(item.blockedReason?.trim())) {
      violations.push({
        code: 'BLOCKED_OR_FAILED_MISSING_REASON',
        slug: item.slug,
        detail: `Item "${item.id}" (${item.slug}) is ${item.stage} with empty blockedReason.`,
      });
    }
  }

  const openAlertWoSet = new Set<string>();
  const openHoldWoSet = new Set<string>();
  const openHoldDomains = new Set<string>();
  for (const msg of openAlerts) {
    for (const woId of getAffectedWorkOrders(msg)) {
      openAlertWoSet.add(woId);
      openHoldWoSet.add(woId);
    }
    const payload = parsePayload(msg.payloadJson);
    if (Array.isArray(payload['affectedDomains'])) {
      for (const d of payload['affectedDomains']) {
        if (typeof d === 'string' && d) openHoldDomains.add(d);
      }
    }
  }
  for (const msg of openEscalations) {
    for (const woId of getAffectedWorkOrders(msg)) {
      openHoldWoSet.add(woId);
    }
  }
  const openHreqWoSet = new Set<string>();
  const seenHreqKeys = new Set<string>();
  for (const msg of openHreqs) {
    for (const woId of getAffectedWorkOrders(msg)) {
      openHreqWoSet.add(woId);
    }
    const payload = parsePayload(msg.payloadJson);
    const reason = typeof payload['reason'] === 'string' ? payload['reason'] : '';
    const key = `${msg.workOrderId}\0${reason}`;
    if (seenHreqKeys.has(key)) {
      violations.push({
        code: 'DUPLICATE_OPEN_HREQ',
        slug: msg.workOrderId === 'workspace' ? null : msg.workOrderId,
        detail: `Duplicate OPEN human_decision_request for workOrderId="${msg.workOrderId}" reason="${reason}".`,
      });
    } else {
      seenHreqKeys.add(key);
    }
  }

  // 3. WorkOrder Status vs Queue Stage Coherence
  for (const wo of workOrders) {
    const item = latestItemBySlug.get(wo.id);
    if (item) {
      if ((wo.status === 'CANCELLED') !== (item.stage === 'DISCARDED')) {
        violations.push({
          code: 'CANCELLED_WORKORDER_DESYNC',
          slug: wo.id,
          detail: `WorkOrder "${wo.id}" status=${wo.status} desynced from queue stage=${item.stage}.`,
        });
      }
      if ((wo.status === 'MERGED') !== (item.stage === 'MERGED')) {
        violations.push({
          code: 'MERGED_WORKORDER_DESYNC',
          slug: wo.id,
          detail: `WorkOrder "${wo.id}" status=${wo.status} desynced from queue stage=${item.stage}.`,
        });
      }
      if (wo.status === 'APPROVED' && APPROVED_REGRESSION_STAGES.has(item.stage)) {
        violations.push({
          code: 'APPROVED_REGRESSED_TO_IMPL',
          slug: wo.id,
          detail: `WorkOrder "${wo.id}" remains APPROVED while queue stage regressed to ${item.stage}.`,
        });
      }
      if (wo.status === 'APPROVED' && item.stage === 'BLOCKED') {
        violations.push({
          code: 'APPROVED_SILENTLY_BLOCKED',
          slug: wo.id,
          detail: `WorkOrder "${wo.id}" remains APPROVED while queue stage is BLOCKED (${item.blockedReason?.slice(0, 100) ?? 'no reason'}).`,
        });
      }
      if (openAlertWoSet.has(wo.id) && wo.status !== 'MERGED' && wo.status !== 'CANCELLED' && QUEUED_STAGES.has(item.stage)) {
        violations.push({
          code: 'OPEN_HOLD_NOT_BLOCKING_QUEUED_ITEM',
          slug: wo.id,
          detail: `WorkOrder "${wo.id}" has OPEN product_quality_alert while queue stage is still ${item.stage}.`,
        });
      }
    }
    if (wo.status === 'PAUSED' && !openHoldWoSet.has(wo.id) && !wo.domainIds.some((d) => openHoldDomains.has(d))) {
      violations.push({
        code: 'PAUSED_WITHOUT_OPEN_HOLD',
        slug: wo.id,
        detail: `WorkOrder "${wo.id}" is PAUSED with no OPEN product_quality_alert or scope_escalation.`,
      });
    }
    if (wo.status === 'AWAITING_HUMAN_APPROVAL') {
      const hasOpenHreq = openHreqWoSet.has(wo.id);
      const hasGovVerdict = approvedVerdicts.some((v) => {
        if (v.workOrderId !== wo.id || v.revision !== wo.revision) return false;
        const payload = parsePayload(v.payloadJson);
        return payload['touchesGovernance'] === true;
      });
      if (!hasOpenHreq && !hasGovVerdict) {
        violations.push({
          code: 'AWAITING_HUMAN_WITHOUT_REASON',
          slug: wo.id,
          detail: `WorkOrder "${wo.id}" is AWAITING_HUMAN_APPROVAL with neither an OPEN hreq nor a governance-touching APPROVED verdict.`,
        });
      }
    }
  }

  // 4. Integration Batch Coherence
  for (const batch of batches) {
    const members = items.filter((i) => i.integrationBatchId === batch.batchId);
    if (batch.status === 'PROMOTED') {
      for (const m of members) {
        if (m.stage !== 'MERGED' && m.stage !== 'DISCARDED') {
          violations.push({
            code: 'PROMOTED_BATCH_HAS_UNMERGED_MEMBER',
            slug: m.slug,
            detail: `Batch "${batch.batchId}" is PROMOTED but member "${m.slug}" is ${m.stage}.`,
          });
        }
      }
    } else if (batch.status === 'DISCARDED') {
      for (const m of members) {
        if (m.stage === 'STAGED') {
          violations.push({
            code: 'DISCARDED_BATCH_HAS_STAGED_MEMBER',
            slug: m.slug,
            detail: `Batch "${batch.batchId}" is DISCARDED but member "${m.slug}" is still STAGED.`,
          });
        }
      }
    } else {
      for (const stagedSlug of batch.stagedSlugs) {
        const it = latestItemBySlug.get(stagedSlug);
        if (it && it.integrationBatchId === batch.batchId && STALE_STAGED_REENTRY_STAGES.has(it.stage)) {
          violations.push({
            code: 'STALE_STAGED_SLUG_REENTRY',
            slug: stagedSlug,
            detail: `Slug "${stagedSlug}" is still listed in batch "${batch.batchId}".stagedSlugs (status=${batch.status}) while item stage is ${it.stage}.`,
          });
        }
      }
    }
  }

  for (const item of items) {
    if (item.stage === 'STAGED' && item.integrationBatchId) {
      const batch = batchById.get(item.integrationBatchId);
      if (!batch || batch.status === 'PROMOTED' || batch.status === 'DISCARDED' || !batch.stagedSlugs.includes(item.slug)) {
        violations.push({
          code: 'STAGED_ITEM_BATCH_MISMATCH',
          slug: item.slug,
          detail: `Item "${item.slug}" is STAGED in batch "${item.integrationBatchId}" (status=${batch?.status ?? 'MISSING'}, inStagedSlugs=${String(batch?.stagedSlugs.includes(item.slug) ?? false)}).`,
        });
      }
    }
  }

  return violations;
}

/** Validates runtime state invariants across SQLite, orchestrator snapshot, and optional logical view. */
export function checkStateInvariants(
  repoRoot: string,
  opts?: { includeLogicalView?: boolean },
): StateInvariantViolation[] {
  const root = normalizeWinPath(repoRoot);
  const { violations, openHreqIds } = withStateDb(root, (db) => ({
    violations: checkStateInvariantsInDb(db),
    openHreqIds: db.listProtocolMessages({ kind: 'human_decision_request', status: 'OPEN' }).map((m) => m.id),
  }));

  const snapshot = getOrchestratorSnapshot(root);
  const snapHreqIds = new Set((snapshot.pendingHumanDecisions ?? []).map((h) => h.id));
  for (const id of openHreqIds) {
    if (!snapHreqIds.has(id)) {
      violations.push({
        code: 'OPEN_HREQ_MISSING_FROM_SNAPSHOT',
        slug: null,
        detail: `OPEN human_decision_request "${id}" is missing from getOrchestratorSnapshot().pendingHumanDecisions.`,
      });
    }
  }

  const includeLogicalView = opts?.includeLogicalView !== false;
  if (includeLogicalView && fs.existsSync(path.join(root, 'ESSENTIAL.md'))) {
    const view = getOrchestratorLogicalView(root);
    for (const wo of view.workOrders) {
      if (wo.queueStage === 'BLOCKED' || wo.queueStage === 'VERIFY_FAILED') {
        const raw = (wo as unknown as Record<string, unknown>)['queueBlockedReason'];
        if (typeof raw !== 'string' || !raw.trim()) {
          violations.push({
            code: 'LOGICAL_VIEW_MISSING_BLOCKED_REASON',
            slug: wo.id,
            detail: `Logical view WorkOrder "${wo.id}" has queueStage=${wo.queueStage} without non-empty queueBlockedReason.`,
          });
        }
      }
    }
  }

  return violations;
}
