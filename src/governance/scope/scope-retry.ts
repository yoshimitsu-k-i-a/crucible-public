import { createHash, randomUUID } from 'node:crypto';
import { deriveChatWorktreeSlug } from '../../execution/worktree/chat-worktree-id.js';
import { globToRegExp, loadConfig } from '../../config.js';
import { resolvePhysicalScopeForDomains } from '../ontology/ontology-catalog.js';
import { relayViaPdm } from '../protocol/pdm-relay.js';
import { recordHumanDecisionInTx, requeueRevisedOrderInTx } from '../protocol/protocol-ledger.js';
import { syncTaskStatusMirrorIfPresent, type ActiveTaskStatus } from '../../infrastructure/database/state-snapshot.js';
import { withStateDb, type StateDbHandle, type ProtocolMessageRecord } from '../../infrastructure/database/state-db.js';

function inspectTasks(db: StateDbHandle, sessionId: string, slugs: string[], domain: string) {
  const selected = new Set(slugs);
  if (!selected.size || selected.size !== slugs.length) throw new Error('Select distinct blocked tasks.');
  const chat = deriveChatWorktreeSlug(sessionId);
  const tasks = [...selected].sort().map(id => {
    const wo = db.getWorkOrder(id);
    const item = db.getOrchestratorItemBySlug(id);
    if (!wo || !item || wo.sessionId !== sessionId || item.sourceChatId !== sessionId ||
        !wo.domainIds.includes(domain) || item.targetBranch !== `crucible/${chat}`) {
      throw new Error(`Task ${id} does not match the chat owner or domain.`);
    }
    const batch = item.integrationBatchId && db.getIntegrationBatch(item.integrationBatchId);
    if (!batch || batch.chatSessionId !== sessionId || batch.chatWorktreeSlug !== chat ||
        batch.status !== 'COLLECTING' || batch.stagingBranch || batch.stagingSlug ||
        batch.stagedSlugs.some(s => db.getOrchestratorItemBySlug(s)?.stage !== 'MERGED')) {
      throw new Error(`Unsafe integration batch for ${id}.`);
    }
    if (!['AWAITING_HUMAN_APPROVAL', 'BLOCKED_ON_RULING', 'PAUSED', 'ACTIVE'].includes(wo.status) ||
        !['BLOCKED', 'VERIFY_FAILED', 'AWAITING_MERGE_APPROVAL'].includes(item.stage) ||
        item.activeSessionId || db.listOrchestratorSessions({ itemId: item.id, status: 'RUNNING' }).length) {
      throw new Error(`Task ${id} must be idle and blocked.`);
    }
    return { wo, item, batch };
  });
  for (const wo of db.listWorkOrders({ includeTerminal: false })) {
    if (!selected.has(wo.id) && wo.domainIds.includes(domain)) throw new Error(`Other active task uses ${domain}: ${wo.id}`);
  }
  const requests: ProtocolMessageRecord[] = [];
  const holds: ProtocolMessageRecord[] = [];
  const covered = new Set<string>();
  const open = db.listProtocolMessages({ status: 'OPEN' });
  for (const msg of open) {
    if (!['human_decision_request', 'product_quality_alert', 'scope_escalation'].includes(msg.kind)) continue;
    const p = JSON.parse(msg.payloadJson);
    const affected: string[] = [...new Set<string>([msg.workOrderId, ...(p.affectedWorkOrders ?? [])])];
    if (!affected.some(id => selected.has(id))) continue;
    const owner = tasks.find(t => t.wo.id === msg.workOrderId)?.wo;
    if (!owner || owner.revision !== msg.revision || owner.baselineHash !== msg.baselineHash ||
        affected.some(id => !selected.has(id))) throw new Error(`Stale or shared hold: ${msg.id}`);
    const scopeTriage = p.reason === 'orchestrator_non_convergence' &&
      open.some(trigger => trigger.kind === 'scope_escalation' && trigger.workOrderId === owner.id &&
        p.summary?.includes(`without resolving scope_escalation "${trigger.id}"`));
    if (msg.kind === 'human_decision_request' &&
        (scopeTriage || /^(?:domain[ _-])?write[ _-]scope\b|^scope_escalation$/i.test(p.reason))) {
      requests.push(msg);
      affected.forEach(id => covered.add(id));
    } else if (msg.kind === 'scope_escalation' && ['governance-protected', 'unmapped-area'].includes(p.blockerKind)) {
      holds.push(msg);
      covered.add(owner.id);
    } else if (msg.kind === 'product_quality_alert' && p.category === 'non-convergence' &&
               !p.integrationBatchId && /forge-resume circuit breaker/i.test(p.productImpactSummary)) {
      holds.push(msg);
    } else {
      throw new Error(`Unrelated open decision or hold: ${msg.id}`);
    }
  }
  for (const { wo, item } of tasks) {
    if (!covered.has(wo.id) && (item.stage === 'AWAITING_MERGE_APPROVAL' ||
        !/write[ -]scope|outside permitted domain scope|protected target scope/i.test(item.blockedReason ?? ''))) {
      throw new Error(`No write scope blocker for ${wo.id}.`);
    }
  }
  const fingerprint = createHash('sha256').update(JSON.stringify({ domain, tasks, requests, holds })).digest('hex');
  return { tasks, requests, holds, fingerprint };
}

export function scopeTaskFingerprint(root: string, sessionId: string, slugs: string[], domain: string): string {
  return withStateDb(root, db => inspectTasks(db, sessionId, slugs, domain).fingerprint, { readonly: true });
}

function resolveScope(root: string, domainIds: string[], config: ReturnType<typeof loadConfig>, subscope: string) {
  const scope = resolvePhysicalScopeForDomains({
    repoRoot: root, domainIds,
    ...(config.rules ? { config: config.rules } : {}),
    ...(config.subsystems ? { subsystems: config.subsystems } : {}),
    ...(subscope ? { subscopeIds: [subscope] } : {}),
  });
  if (scope.unknownSubscopes?.length || scope.unknownDomains.length || scope.emptyScopeDomains.length) throw new Error('Invalid domain scope.');
  return scope.allowedGlobs;
}

export function validateScopeTasks(root: string, sessionId: string, slugs: string[], domain: string, subscope = ''): void {
  const config = loadConfig(root);
  withStateDb(root, db => {
    for (const { wo } of inspectTasks(db, sessionId, slugs, domain).tasks) {
      if (wo.fileScopeGrants) throw new Error('Cannot expand explicit target files. Replan first.');
      const scope = resolveScope(root, wo.domainIds, config, subscope);
      if (scope.length !== wo.physicalScopeGlobs.length || scope.some(g => !wo.physicalScopeGlobs.includes(g))) {
        throw new Error(`Task ${wo.id} has stale scope or a narrower subscope. Replan first.`);
      }
    }
  }, { readonly: true });
}

export function resumeScopeTasks(root: string, sessionId: string, slugs: string[], domain: string, paths: string[], expected?: string, subscope = '', approvalId?: string): void {
  const now = new Date().toISOString();
  const config = loadConfig(root);
  withStateDb(root, db => db.runInTransaction(() => {
    const { tasks, requests, holds, fingerprint } = inspectTasks(db, sessionId, slugs, domain);
    if (expected && expected !== fingerprint) throw new Error('Tasks changed since approval.');
    const rulingRef = `rule_${randomUUID()}`;
    const decisionSummary = `Expand ${domain} write scope and re-evaluate implementation. No merge approval.`;
    const domainScope = resolveScope(root, [domain], config, subscope);
    for (const { wo } of tasks) {
      const scope = resolveScope(root, wo.domainIds, config, subscope);
      if (wo.fileScopeGrants) throw new Error('Cannot expand explicit target files. Replan first.');
      const covered = (g: string) => wo.physicalScopeGlobs.some(old => globToRegExp(old.toLowerCase()).test(g.toLowerCase()));
      const added = scope.filter(g => !wo.physicalScopeGlobs.includes(g));
      if (!added.length || added.some(g => !paths.includes(g) || covered(g)) || paths.some(g => !covered(g) && (!added.includes(g) || !domainScope.includes(g))) ||
          wo.physicalScopeGlobs.some(g => !scope.includes(g))) throw new Error(`Unexpected or unchanged scope for ${wo.id}.`);
      // Activate the new revision before recording decisions so no previous verdict can queue a merge.
      db.upsertWorkOrder({ ...wo, revision: wo.revision + 1, physicalScopeGlobs: scope, status: 'ACTIVE', rulingRef, updatedAt: now });
    }
    if (!requests.length) {
      if (!approvalId) throw new Error('Missing scope approval reference.');
      const approval = db.getProtocolMessage(approvalId);
      if (approval?.kind !== 'scope_change' || approval.status !== 'APPLYING' ||
          approval.workOrderId !== 'scope:' + sessionId || JSON.parse(approval.payloadJson).fingerprint !== fingerprint) {
        throw new Error('Invalid scope approval reference.');
      }
      const wo = tasks[0]!.wo;
      const request: ProtocolMessageRecord = {
        id: 'hreq_' + randomUUID(), workOrderId: wo.id, revision: wo.revision,
        baselineHash: wo.baselineHash, headSha: null, status: 'OPEN', kind: 'human_decision_request',
        payloadJson: JSON.stringify({ reason: 'write_scope', affectedWorkOrders: slugs, approvalId, summary: decisionSummary }),
        createdAt: now, updatedAt: now,
      };
      requests.push(relayViaPdm(db, request));
    }
    const decisions = requests.map(req => recordHumanDecisionInTx(db, {
      requestId: req.id, approved: true, decisionSummary,
    }, now).decision);
    for (const hold of holds) db.upsertProtocolMessage({ ...hold, status: 'RESOLVED', updatedAt: now });
    db.insertProductRuling({
      id: rulingRef, authorityTier: 'tier3_human', affectedWorkOrders: slugs, decisionSummary,
      rationale: `Approved additive scope change ${approvalId ?? ''}. Resolved: ${[...requests, ...holds].map(m => m.id).join(', ')}`,
      humanDecisionRef: decisions[0]?.id ?? null, criteriaUpdates: [], createdAt: now,
      triggerKind: holds[0]?.kind ?? 'manual', triggerId: holds[0]?.id ?? null,
    });
    const settled = db.listWorkOrders({ includeTerminal: true });
    const rulings = db.listProductRulings();
    for (const { wo, item } of tasks) {
      requeueRevisedOrderInTx(db, root, db.getWorkOrder(wo.id)!, settled, rulings, now, config, item.gatePolicy.mergeApproval);
      const prior = db.getTaskStatus(wo.id);
      if (prior) {
        const status: ActiveTaskStatus = {
          slug: wo.id, phase: 'STARTED', headSha: prior.headSha, verifiedSha: null, verifyPassed: null,
          verifyAttempts: 0, lastConversationId: null, resumeCount: 0, note: decisionSummary, updatedAt: now,
          ...(prior.baseRef ? { baseRef: prior.baseRef } : {}),
        };
        db.upsertTaskStatus(status, false);
        syncTaskStatusMirrorIfPresent(root, status);
      }
      db.appendTaskEvent({ slug: wo.id, eventType: 'work_order_revised', detail: `v${wo.revision + 1} ${rulingRef} added ${JSON.stringify(paths)}`, timestamp: now });
    }
  }));
}
