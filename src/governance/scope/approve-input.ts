import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig, workOrderSpecPath } from '../../config.js';
import { domainWorker, inspectionHash } from '../../execution/workers/domain-worker.js';
import { workerPromptBudget } from '../../execution/workers/domain-selection.js';
import { deriveChatWorktreeSlug } from '../../execution/worktree/chat-worktree-id.js';
import { getBranchName } from '../../execution/worktree/worktree-paths.js';
import { withRepoLock } from '../../execution/worktree/worktree-locks.js';
import { withStateDb, type StateDbHandle } from '../../infrastructure/database/state-db.js';
import { syncTaskStatusMirrorIfPresent, writeFileAtomic, type ActiveTaskStatus } from '../../infrastructure/database/state-snapshot.js';
import { computeEvaluationBaselineHash, findOpenBlockingAlertsInTx, recordHumanDecisionInTx,
  renderWorkOrderSpec, requeueRevisedOrderInTx } from '../protocol/protocol-ledger.js';
import { resolveInspectionInput } from './inspection-input.js';

function preview(root: string, db: StateDbHandle, args: Record<string, unknown>) {
  const { task, session, inspectionId, instruction } = args;
  if (typeof task !== 'string' || typeof session !== 'string' || !session || typeof inspectionId !== 'string' ||
      typeof instruction !== 'string' || !instruction.trim() || instruction.length > 2000) throw Error('Invalid input proposal.');
  const wo = db.getWorkOrder(task), item = db.getOrchestratorItemBySlug(task);
  if (!wo || wo.sessionId !== session || wo.status !== 'AWAITING_HUMAN_APPROVAL' || wo.domainIds.length !== 1 ||
      !item || item.activeSessionId || item.sourceChatId !== session || !['AWAITING_MERGE_APPROVAL','BLOCKED'].includes(item.stage) ||
      db.listOrchestratorSessions({ itemId: item.id, status: 'RUNNING' }).length ||
      db.listProtocolMessages({ kind: 'scope_escalation', workOrderId: task, status: 'OPEN' }).length)
    throw Error('対象が変更されたか別の承認が必要です。再確認してください。');
  const chat = deriveChatWorktreeSlug(session);
  const batch = item.integrationBatchId && db.getIntegrationBatch(item.integrationBatchId);
  if (item.targetBranch !== getBranchName(chat) || !batch || batch.chatSessionId !== session ||
      batch.chatWorktreeSlug !== chat || batch.status !== 'COLLECTING' || batch.stagingBranch ||
      batch.stagingSlug || batch.stagedSlugs.includes(task)) throw Error('統合中のタスクは改訂できません。');
  const alerts = findOpenBlockingAlertsInTx(db, wo);
  const alert = alerts[0];
  if (alert) {
    const a = JSON.parse(alert.payloadJson);
    if (alerts.length !== 1 || alert.workOrderId !== task || alert.revision !== wo.revision ||
        alert.baselineHash !== wo.baselineHash || a.category !== 'non-convergence' || a.integrationBatchId ||
        a.affectedWorkOrders?.length !== 1 || a.affectedWorkOrders[0] !== task ||
        a.affectedDomains?.some((d: string) => !wo.domainIds.includes(d)))
      throw Error('別の品質判断が必要です。品質アラートを先に確認してください。');
  }
  const requests = db.listProtocolMessages({ kind: 'human_decision_request', status: 'OPEN' }).filter(r => {
    const payload = JSON.parse(r.payloadJson);
    const affected = payload.affectedWorkOrders ?? [r.workOrderId];
    if (r.workOrderId !== task && !affected.includes(task)) return false;
    if (/^(?:domain[ _-])?write[ _-]scope\b|^scope_escalation$|^batch_integration/i.test(payload.reason) ||
        payload.integrationBatchId) throw Error('別途承認が必要な判断依頼です。');
    if (r.workOrderId !== task || affected.length !== 1 || affected[0] !== task ||
        r.baselineHash !== wo.baselineHash || r.revision !== wo.revision)
      throw Error('別の版または複数タスクの判断依頼を先に確認してください。');
    return true;
  }).sort((a,b) => a.id.localeCompare(b.id));
  if (!requests.length) throw Error('No open decision for this task.');
  const config = loadConfig(root);
  if (config.autoDomainWorkers === false) throw Error('Automatic domain workers are disabled.');
  const siblings = db.listWorkOrders({ includeTerminal: true }), rulings = db.listProductRulings();
  const current = computeEvaluationBaselineHash({ repoRoot: root, target: wo, siblings, rulings, config, db });
  if (current.baselineHash !== wo.baselineHash) throw Error('WorkOrder baseline changed. Refresh the task.');
  const { plan, bytes, missing, changed, proposedEdits, legacy, reportHash, cwd, chatHead } = resolveInspectionInput(root, wo, inspectionId);
  plan.instruction = instruction.trim();
  const revised = { ...wo, revision: plan.revision, inspectionInput: plan, status: 'ACTIVE' as const };
  const spec = renderWorkOrderSpec(revised, rulings);
  // Reserve room for escaped private memory (4096 UTF-16 units), fixed instructions and failures.
  const provider = (wo.workerProfile && config.models?.workerProfiles?.[wo.workerProfile]?.provider) || config.models?.workerProfiles?.[wo.complexity ?? 'standard']?.provider || config.worker.provider;
  const limit = workerPromptBudget(provider);
  if (Buffer.byteLength(JSON.stringify(spec)) + Buffer.byteLength(JSON.stringify(plan)) + 32768 > limit)
    throw Error('Worker入力上限を超えます。対象を絞って再調査してください。');
  if (!missing.length) domainWorker(cwd, spec, task, undefined, true, plan);
  const token = inspectionHash(JSON.stringify({ item, batch, wo, plan, requests, alert, reportHash, chatHead, missing, changed, legacy }));
  return { revised, requests, siblings, rulings, item, config, alert, view: { token, revision: wo.revision, proposedEdits,
    ...(alert ? { alert: { id: alert.id, summary: JSON.parse(alert.payloadJson).productImpactSummary } } : {}), bytes, missing, changed, legacy,
    files: plan.files.map(({path, writable}) => ({ path, writable })),
    requests: requests.map(r => {
      const { summary, options, guaranteesLost } = JSON.parse(r.payloadJson);
      return { id: r.id, updatedAt: r.updatedAt, summary, options, guaranteesLost };
    }) } };
}

export async function reviewInspectionInput(root: string, args: Record<string, unknown>, approve: boolean) {
  if (!approve) return withStateDb(root, db => preview(root, db, args).view, { readonly: true });
  return withRepoLock(root, async () => {
    const pendingMirrors: ActiveTaskStatus[] = [];
    let rollback: (() => void) | undefined;
    try {
      const result = withStateDb(root, db => db.runInTransaction(() => {
        const { revised, requests, siblings, rulings, item, config, alert, view } = preview(root, db, args);
        if (args.token !== view.token) throw Error('STALE_INPUT: 入力・依頼・権限が変更されました。再確認してください。');
        if (args.approved !== true || view.missing.length) throw Error('書き込み権限または承認が不足しています。');
        if (view.proposedEdits && JSON.stringify(args.confirmedEdits) !== JSON.stringify(view.proposedEdits))
          throw Error('編集候補の確認が必要です。');
        const now = new Date().toISOString();
        const decisions = requests.map(req => recordHumanDecisionInTx(db, { requestId: req.id, sourceChatId: item.sourceChatId!,
          expectedUpdatedAt: req.updatedAt, approved: true, decisionSummary: revised.inspectionInput.instruction }, now));
        if (alert) {
          if (args.resolveAlert !== alert.id) throw Error('連続失敗の解除には明示的な判断が必要です。');
          const id = 'rule_' + randomUUID();
          db.insertProductRuling({ id, authorityTier: 'tier3_human', triggerKind: 'product_quality_alert',
            triggerId: alert.id, humanDecisionRef: decisions[0]!.decision.id, affectedWorkOrders: [revised.id],
            decisionSummary: 'Retry with human-confirmed inspection inputs.',
            rationale: 'Revised worker inputs after non-convergence. No scope changes or gate waivers.',
            criteriaUpdates: [], createdAt: now });
          db.upsertProtocolMessage({ ...alert, status: 'RESOLVED', updatedAt: now });
          revised.rulingRef = id;
        }
        const next = requeueRevisedOrderInTx(db, root, revised, siblings.map(s => s.id === revised.id ? revised : s),
          alert ? db.listProductRulings() : rulings, now, config, item.gatePolicy.mergeApproval, { pendingMirrors, project: (repo, order, rules) => {
            const rel = workOrderSpecPath(repo, order.id), file = join(repo, rel);
            const before = existsSync(file) ? readFileSync(file, 'utf8') : null;
            rollback = () => before === null ? rmSync(file, { force: true }) : writeFileAtomic(file, before);
            writeFileAtomic(file, renderWorkOrderSpec(order, rules));
            return rel;
          } });
        db.appendTaskEvent({ slug: next.id, eventType: 'work_order_revised', timestamp: now,
          detail: JSON.stringify({ revision: next.revision, inspectionId: args.inspectionId, fingerprint: view.token, requests: view.requests.map(r => r.id) }) });
        return { applied: true, revision: next.revision };
      }));
      for (const mirror of pendingMirrors) {
        try { syncTaskStatusMirrorIfPresent(root, mirror); } catch { /* SQLite is authoritative. */ }
      }
      return result;
    } catch (err) {
      rollback?.();
      throw err;
    }
  });
}
