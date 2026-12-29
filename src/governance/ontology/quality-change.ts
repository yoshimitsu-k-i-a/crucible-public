import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { materializeQualityDraft } from './quality-draft.js';
import { assertSafeSessionId } from '../../intelligence/context/session-attachments.js';
import { getStateDbPath, withStateDb, type ProtocolMessageRecord, type StateDbHandle } from '../../infrastructure/database/state-db.js';

const kind = 'quality_change';
const owner = (sessionId: string) => 'quality:' + assertSafeSessionId(sessionId);
const git = (root: string, ...args: string[]) => execFileSync('git', args, {
  cwd: root, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
}).trim();

export function qualityBase(root: string): string {
  if (git(root, 'rev-parse', '--show-prefix') || git(root, 'branch', '--show-current') !== 'main') {
    throw Error('品質改善の対象は main を開いたプロジェクトルートです。');
  }
  return git(root, 'rev-parse', 'HEAD');
}

interface RequestData {
  summary: string;
  edits: unknown;
  inspectionId: string;
  commit?: string;
}

function planFor(root: string, sessionId: string, id: string, head: string, data: RequestData) {
  const plan = { id, sessionId, head, summary: data.summary, ...materializeQualityDraft(root, data.edits) };
  const digest = createHash('sha256').update(JSON.stringify([realpathSync(root), plan])).digest('hex');
  return { ...plan, digest };
}

// A proposal is never a human_decision. No approval reference usable by workers is issued.
export function proposeQualityChange(root: string, sessionId: string, head: string, data: RequestData) {
  const workOrderId = owner(sessionId);
  const id = 'qc_' + randomBytes(16).toString('hex');
  if (qualityBase(root) !== head) throw Error('作成中に main が更新されました。再申請してください。');
  const { digest } = planFor(root, sessionId, id, head, data);
  const now = new Date().toISOString();
  withStateDb(root, db => db.upsertProtocolMessage({
    id, kind, workOrderId, revision: 1, baselineHash: digest, headSha: head,
    status: 'PENDING', payloadJson: JSON.stringify(data), createdAt: now, updatedAt: now,
  }));
  return id;
}

export function logicalQualityChanges(root: string, sessionId: string) {
  if (!existsSync(getStateDbPath(root))) return [];
  return withStateDb(root, db => db.listProtocolMessages({ kind, workOrderId: owner(sessionId), limit: 30 })
    .map(({ id, status, updatedAt }) => ({ id, status, updatedAt })), { readonly: true });
}

export function checkReviewState(db: StateDbHandle) {
  if (db.listProtocolMessages({ kind: 'maintenance_session', status: 'APPLYING', limit: 1 }).length ||
      db.listProtocolMessages({ kind: 'quality_change', status: 'APPLYING', limit: 1 }).length) {
    throw Error('保守または品質改善の反映が進行中です。完了後にもう一度確認してください。');
  }
  // A gate that is running, already passed, or staged must not silently change its criteria.
  const item = db.listOrchestratorItems().find(i => i.activeSessionId ||
    ['DESIGNING', 'IMPLEMENTING', 'REVIEWING', 'MERGE_QUEUED', 'AWAITING_MERGE_APPROVAL', 'MERGING', 'STAGED'].includes(i.stage));
  const order = db.listWorkOrders({ includeTerminal: false }).find(w => ['APPROVED','AWAITING_HUMAN_APPROVAL'].includes(w.status));
  const batch = db.listIntegrationBatches({ includeTerminal: false }).find(b =>
    b.stagedSlugs.length || ['STAGING','INTEGRATION_VERIFYING','INTEGRATION_REVIEWING','READY_TO_PROMOTE'].includes(b.status));
  const busy = item?.slug ?? order?.id ?? batch?.batchId;
  if (busy) throw Error('実行中または統合待ちの作業があります。完了後にもう一度申請を開いてください。対象 ' + busy);
}

function verifiedCommit(root: string, row: ProtocolMessageRecord): string | undefined {
  const head = git(root, 'rev-parse', 'refs/heads/main');
  if (head === row.headSha) return;
  const message = git(root, 'show', '-s', '--format=%P%n%B', head).split(/\r?\n/);
  if (message[0] === row.headSha && message.includes('Crucible-Quality: ' + row.id + ' ' + row.baselineHash)) return head;
  return;
}

// Only the extension can perform the approved Git operation. These CLI actions update the ledger only.
export function qualityChangeAction(root: string, sessionId: string, action: string,
  id = '', digest = '', claim = ''): unknown {
  const workOrderId = owner(sessionId);
  if (action === 'list' && !existsSync(getStateDbPath(root))) return [];
  return withStateDb(root, db => db.runInTransaction(() => {
    function update(row: ProtocolMessageRecord, status: string, extra: Record<string, unknown> = {}) {
      const data = JSON.parse(row.payloadJson) as RequestData;
      const next = { ...row, status, updatedAt: new Date().toISOString(),
        payloadJson: JSON.stringify({ ...data, claim: undefined, ...extra }) };
      db.upsertProtocolMessage(next);
      return next;
    }
    if (action === 'list') {
      return db.listProtocolMessages({ kind, workOrderId }).map(row => {
        if (row.status === 'APPLYING' && Date.now() - Date.parse(row.updatedAt) > 300_000) {
          // Recover an interrupted extension between fast-forward and receipt.
          const commit = verifiedCommit(root, row);
          row = commit ? update(row, 'APPLIED', { commit }) : update(row, 'PENDING');
        }
        const data = JSON.parse(row.payloadJson) as RequestData;
        return { id: row.id, status: row.status, summary: data.summary.slice(0, 200), digest: row.baselineHash,
          createdAt: row.createdAt, commit: data.commit };
      });
    }
    const row = db.getProtocolMessage(id);
    if (!row || row.kind !== kind || row.workOrderId !== workOrderId || !row.headSha || row.baselineHash !== digest) {
      throw Error('このチャットに一致する品質改善申請がありません。');
    }
    const data = JSON.parse(row.payloadJson) as RequestData & { claim?: string };
    if (action === 'finish' || action === 'release') {
      if (row.status !== 'APPLYING' || !claim || claim !== data.claim) throw Error('申請の処理状態が変わりました。');
      const commit = verifiedCommit(root, row);
      if (!commit && action === 'finish') throw Error('承認内容に一致するコミットを確認できません。');
      return { status: commit ? update(row, 'APPLIED', { commit }).status : update(row, 'PENDING').status, commit };
    }
    if (row.status !== 'PENDING') throw Error('この申請は処理中または処理済みです。');
    if (action === 'reject') return { status: update(row, 'REJECTED').status };
    if (action !== 'preview' && action !== 'claim') throw Error('不明な申請操作です。');
    const stale = '申請後に main または変更対象が更新されました。最新の内容から再申請してください。';
    if (qualityBase(root) !== row.headSha) throw Error(stale);
    const plan = planFor(root, sessionId, id, row.headSha, data);
    if (plan.digest !== digest) throw Error(stale);
    if (action === 'preview') return plan;
    checkReviewState(db);
    const token = randomBytes(16).toString('hex');
    update(row, 'APPLYING', { claim: token });
    return { claim: token, plan };
  }));
}
