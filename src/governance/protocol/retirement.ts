import { SAFE_SLUG_PATTERN } from '../../config.js';
import type { ProtocolMessageRecord, StateDbHandle } from '../../infrastructure/database/state-db.js';

export function messageScope(message: ProtocolMessageRecord) {
  try {
    const p = JSON.parse(message.payloadJson) as Record<string, unknown>;
    const valid = (ids: unknown): ids is string[] =>
      Array.isArray(ids) && ids.every(id => typeof id === 'string' && SAFE_SLUG_PATTERN.test(id));
    if (!valid(p.affectedWorkOrders) || !p.affectedWorkOrders.includes(message.workOrderId)) return null;
    if (p.affectedDomains !== undefined && !valid(p.affectedDomains)) return null;
    return {
      ids: [...new Set(p.affectedWorkOrders)],
      domains: p.affectedDomains ?? [],
      batch: p.integrationBatchId != null || p.batchPhase != null,
    };
  } catch { return null; }
}

/** A missing owner, a retained batch decision or an unresolved shared hold needs human review. */
export function retiredOnly(db: StateDbHandle, m: ProtocolMessageRecord): boolean {
  if (m.status !== 'OPEN' || (m.kind !== 'product_quality_alert' && m.kind !== 'human_decision_request')) return false;
  const scope = messageScope(m);
  if (!scope || scope.batch || scope.ids.includes('workspace')) return false;
  const domains = new Set<string>();
  for (const id of scope.ids) {
    const wo = db.getWorkOrder(id);
    const item = db.getOrchestratorItemBySlug(id);
    if (!wo || wo.status !== 'CANCELLED' || (item && (item.stage !== 'DISCARDED' || item.activeSessionId))) return false;
    if (id === m.workOrderId && m.revision > wo.revision) return false;
    for (const d of wo.domainIds) domains.add(d);
  }
  return scope.domains.every(d => domains.has(d));
}

export function retiredMessages(db: StateDbHandle, slug?: string) {
  return db.listProtocolMessages({ status: 'OPEN' }).filter(m =>
    (m.kind === 'product_quality_alert' || m.kind === 'human_decision_request')
    && (!slug || messageScope(m)?.ids.includes(slug)) && retiredOnly(db, m));
}

export function supersedeRetired(db: StateDbHandle, messages: ProtocolMessageRecord[], now: string) {
  for (const m of messages) {
    db.upsertProtocolMessage({ ...m, status: 'SUPERSEDED', updatedAt: now });
    db.appendTaskEvent({ slug: m.workOrderId, eventType: 'retired_message_superseded', detail: m.kind + ' ' + m.id, timestamp: now });
  }
}

/** Run in the same transaction as the last owner's cancellation, before reissue, or on late delivery. */
export function settleRetiredInTx(db: StateDbHandle, slug: string, now: string) {
  supersedeRetired(db, retiredMessages(db, slug), now);
}
