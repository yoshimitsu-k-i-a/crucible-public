import { randomUUID } from 'node:crypto';
import type { ProtocolMessageRecord, StateDbHandle } from '../../infrastructure/database/state-db.js';

/** Exact control selections need no model interpretation. Persist the addressed
 * item and stage before releasing the transition to the queue in this transaction. */
export function relayPdmControl(db: StateDbHandle, item: { slug: string; id: string; stage: string; sourceChatId: string | null },
  action: 'approve' | 'cancel' | 'retry', nextStage: string, now: string): void {
  const wo = db.getWorkOrder(item.slug);
  db.upsertProtocolMessage({
    id: 'pdm_' + randomUUID(), kind: 'pdm_relay', workOrderId: item.slug, status: 'RECORDED',
    revision: wo?.revision ?? 0, baselineHash: wo?.baselineHash ?? null, headSha: null,
    createdAt: now, updatedAt: now, payloadJson: JSON.stringify({
      route: 'PdM-O', action, itemId: item.id, sourceChatId: item.sourceChatId, stage: item.stage, nextStage,
    }),
  });
}

/** PdM relays human authority without model interpretation. Record every version,
 * including updated requests, before publishing within the same transaction. */
export function relayViaPdm(db: StateDbHandle, message: ProtocolMessageRecord): ProtocolMessageRecord {
  const request = message.kind === 'human_decision_request';
  if (!request && message.kind !== 'human_decision') throw new Error('Expected a human decision or request.');
  const pdmRelayId = 'pdm_' + randomUUID();
  const payload = { ...JSON.parse(message.payloadJson), pdmRelayId };
  const published = { ...message, payloadJson: JSON.stringify(payload) };
  db.upsertProtocolMessage({
    ...message, kind: 'pdm_relay', id: pdmRelayId, status: 'RECORDED', createdAt: message.updatedAt,
    payloadJson: JSON.stringify({ route: request ? 'O-PdM-H' : 'H-PdM-O', messageId: message.id, payload }),
  });
  db.upsertProtocolMessage(published);
  return published;
}

/** An answer that cannot be traced back to this exchange cannot instruct O. */
export function hasPdmReceipt(db: StateDbHandle, message: ProtocolMessageRecord): boolean {
  const payload = JSON.parse(message.payloadJson);
  if (typeof payload.pdmRelayId !== 'string') return false;
  const relay = db.getProtocolMessage(payload.pdmRelayId);
  if (relay?.kind !== 'pdm_relay' || relay.workOrderId !== message.workOrderId ||
      relay.revision !== message.revision || relay.baselineHash !== message.baselineHash || relay.headSha !== message.headSha) return false;
  const receipt = JSON.parse(relay.payloadJson);
  return receipt.messageId === message.id && receipt.route === (message.kind === 'human_decision_request' ? 'O-PdM-H' : 'H-PdM-O')
    && JSON.stringify(receipt.payload) === message.payloadJson;
}
