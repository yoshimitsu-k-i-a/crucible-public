import { recordHumanDecisionInTx } from '../../governance/protocol/protocol-ledger.js';
import { createHash } from 'node:crypto';
import { deriveChatWorktreeSlug } from './chat-worktree-id.js';
import { hasPendingHumanApprovalInTx } from '../../orchestration/queue/orchestrator.js';
import { withStateDb } from '../../infrastructure/database/state-db.js';

// Only the trusted extension can restore files. This gate records decisions and
// requeues the exact held items after the host verifies the restored tree.
export function restoreGate(root: string, action: string, sid: string, digest = '', snapshot = '', claim = '') {
  if (!/^s-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(sid)) throw Error('チャット ID が不正です。');
  const slug = deriveChatWorktreeSlug(sid);
  const actionKey = 'restore:' + sid;
  return withStateDb(root, db => db.runInTransaction(() => {
    const active = db.listLifecycleActionClaims({ actionKey, status: 'CLAIMED' })[0];
    const evidenceJson = JSON.stringify({ digest, snapshot });
    const matches = active && active.claimId === claim && active.evidenceJson === evidenceJson;
    if (action === 'fail') {
      if (!matches) throw Error('対象の申請がありません。');
      return db.finalizeLifecycleActionClaim(claim, 'FAILED', '復元または再投入を確認できません。');
    }
    const items = db.listOrchestratorItems().filter(i => i.sourceChatId === sid);
    // Legacy requests overwrote the merge note and downstream stages.
    const requests = db.listProtocolMessages({ kind: 'human_decision_request', status: 'OPEN' }).map(req => {
      const payload = JSON.parse(req.payloadJson);
      const ids = [...new Set<string>(payload.affectedWorkOrders ?? [])].filter(id => id !== 'workspace');
      return { req, ids, summary: String(payload.summary ?? '') };
    }).filter(r => items.some(i => r.ids.includes(i.slug) || r.req.workOrderId === i.slug));
    const request = requests.find(r => r.summary.includes('未コミット') && r.summary.includes('権限昇格依頼') && r.summary.includes('復元'));
    const affected = items.filter(i => request?.ids.includes(i.slug));
    const retry: string[] = [];
    const evidence = affected.map(i => {
      const wo = db.getWorkOrder(i.slug);
      const last = db.listOrchestratorSessions({ itemId: i.id }).at(-1);
      const reviewed = wo && db.listProtocolMessages({ kind: 'review_result', workOrderId: i.slug })
        .some(v => v.status === 'APPROVED' && v.revision === wo.revision && v.baselineHash === wo.baselineHash);
      if (!request || requests.length !== 1 || affected.length !== request.ids.length ||
          !request.ids.includes(request.req.workOrderId) || db.getWorkOrder('workspace') ||
          i.stage !== 'AWAITING_MERGE_APPROVAL' || i.targetBranch !== 'crucible/' + slug ||
          i.blockedReason !== request.summary || wo?.status !== 'AWAITING_HUMAN_APPROVAL' ||
          (reviewed ? last?.lane !== 'merge' || last.status !== 'COMPLETED' : !!last || !i.dependsOn.length)) {
        throw Error('別の判断依頼または工程があります。対象を個別に確認してください。');
      }
      if (reviewed) retry.push(i.slug);
      return { i, wo, last };
    });
    const held = items.map(i => request?.ids.includes(i.slug)
      ? { ...i, blockedReason: evidence.find(e => e.i.id === i.id)?.last?.note ?? null } : i).filter(i => i.stage === 'AWAITING_MERGE_APPROVAL' &&
      (i.blockedReason?.startsWith('Target branch "crucible/' + slug + '" has uncommitted changes: ') ||
       i.blockedReason?.startsWith('Dedicated chat worktree "' + slug + '" has uncommitted changes: ')) &&
      (!i.targetBranch || i.targetBranch === 'crucible/' + slug)).sort((a,b) => a.id.localeCompare(b.id));
    if (request && (!retry.length || held.length !== retry.length || held.some(i => !retry.includes(i.slug)))) {
      throw Error('直近の統合履歴から対象ファイルを確認できません。');
    }
    if (!held.length) throw Error('このチャットに未コミット変更による統合保留はありません。');
    if (items.some(i => i.activeSessionId || db.listOrchestratorSessions({ itemId: i.id, status: 'RUNNING' }).length)
        || !request && held.some(i => hasPendingHumanApprovalInTx(db, i.slug))) {
      throw Error('実行中の工程または未回答の判断依頼があります。完了後に再確認してください。');
    }
    const current = createHash('sha256').update(JSON.stringify({ held, request, evidence })).digest('hex');
    const tasks = held.map(i => i.slug);
    const files = [...new Set(held.map(i => i.blockedReason!.split('has uncommitted changes: ')[1]))];
    if (action === 'preview') return { digest: current, tasks, slug, files, ...(request ? {
      decision: request.summary, waiting: affected.filter(i => !retry.includes(i.slug)).map(i => i.slug),
    } : {}) };
    if (digest !== current || !/^[a-f0-9]{64}$/.test(snapshot)) throw Error('対象が変わりました。再確認してください。');
    const now = new Date().toISOString();
    if (action === 'claim' || action === 'reject') {
      const result = db.claimLifecycleAction({ actionKey, actionKind: 'chat-restore', targetRef: sid,
        evidenceJson, triggerSource: 'vscode', detail: action === 'reject' ? '却下' : '復元・再投入を承認',
        initialStatus: action === 'reject' ? 'COMPLETED' : 'CLAIMED' });
      if (!result.claimed) throw Error('別の復元が処理中です。');
      for (const i of held) db.appendTaskEvent({ slug: i.slug, eventType: 'restore_' + action, detail: result.claim.claimId });
      return { claim: result.claim.claimId };
    }
    if (action !== 'finish' || !matches) throw Error('有効な承認がありません。');
    if (request) recordHumanDecisionInTx(db, { requestId: request.req.id, approved: true, decisionSummary: '復元確認済み。統合再試行 ' + claim }, now);
    for (const i of held) {
      db.upsertOrchestratorItem({ ...i, stage: 'MERGE_QUEUED', blockedReason: null, updatedAt: now });
      db.appendTaskEvent({ slug: i.slug, eventType: 'restore_requeued', detail: claim });
    }
    db.finalizeLifecycleActionClaim(claim, 'COMPLETED', '復元確認・統合キューに再投入');
    return { tasks };
  }));
}
