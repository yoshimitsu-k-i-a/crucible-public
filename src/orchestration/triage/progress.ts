import type { StateDbHandle, WorkOrderRecord } from '../../infrastructure/database/state-db.js';
import { sanitizeTextForOrchestrator } from '../../governance/protocol/payload-filter.js';
import { detectDrift, type ProgressEvent, type DriftSignal } from './drift.js';

export function progressHistory(db: StateDbHandle, workOrderId: string): ProgressEvent[] {
  return db.listProtocolMessages({ kind: 'pm_progress', workOrderId, limit: 24 })
    .reverse().map(m => JSON.parse(m.payloadJson) as ProgressEvent);
}

export function saveProgress(db: StateDbHandle, wo: WorkOrderRecord, event: ProgressEvent): DriftSignal | null {
  const id = 'progress_' + event.id;
  if (db.getProtocolMessage(id)) return null;
  const history = progressHistory(db, wo.id);
  const entry = { ...event, summary: sanitizeTextForOrchestrator(event.summary).slice(0, 480) };
  const previous = history.at(-1);
  const ts = new Date(Math.max(Date.parse(event.at), previous ? Date.parse(previous.at) + 1 : 0)).toISOString();
  db.upsertProtocolMessage({ id, kind: 'pm_progress', workOrderId: wo.id, revision: wo.revision,
    headSha: null, baselineHash: wo.baselineHash, status: 'RECORDED',
    payloadJson: JSON.stringify({ ...entry, at: ts }), createdAt: ts, updatedAt: ts });
  return detectDrift([...history, entry]);
}
