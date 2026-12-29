import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { submitOrchestratorRequest } from '../../../src/orchestration/queue/orchestrator.js';
import { withStateDb } from '../../../src/infrastructure/database/state-db.js';
import { restoreGate } from '../../../src/execution/worktree/restore-gate.js';
import { requestHumanDecision } from '../../../src/governance/protocol/protocol-ledger.js';
import { reviewRestore } from '../../../vscode-extension/src/worktree/restore-view.js';
import type { VscodeApi } from '../../../vscode-extension/src/shared/vscode-api.js';

let root: string;
const sid = 's-a';
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'restore-test-'));
  for (const slug of ['first', 'second', 'other']) {
    const sourceChatId = slug === 'other' ? 's-b' : sid;
    const item = submitOrchestratorRequest(root, { slug, title: slug, sourceChatId });
    withStateDb(root, db => db.upsertOrchestratorItem({ ...item, stage: 'AWAITING_MERGE_APPROVAL',
      targetBranch: 'crucible/chat-' + sourceChatId,
      blockedReason: 'Target branch "crucible/chat-' + sourceChatId + '" has uncommitted changes: test.txt' }));
  }
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const plan = { head: 'f'.repeat(40), path: 'test.txt', diff: '-foo', eolOnly: false, fingerprint: 'a'.repeat(64) };
const stages = () => withStateDb(root, db => Object.fromEntries(db.listOrchestratorItems().map(i => [i.slug, i.stage])));
function fixture(choice: string, valid = () => true) {
  const apply = vi.fn(async () => ({ path: plan.path, backupPath: 'backup' }));
  const win = { showWarningMessage: async () => choice, showInformationMessage: vi.fn() };
  const run = async (a: string[]) => JSON.stringify(restoreGate(root, a[1]!, a[3]!, a[5], a[7], a[9]));
  return { apply, review: () => reviewRestore({ window: win } as unknown as VscodeApi, root, sid, run, valid,
    { preview: async () => plan, apply }) };
}
it('recovers overwritten evidence and releases only reviewed items to merge', async () => {
  const now = new Date().toISOString();
  withStateDb(root, db => {
    for (const id of ['first', 'second']) {
      const item = db.getOrchestratorItemBySlug(id)!;
      const dependsOn = id === 'second' ? ['first'] : [];
      db.upsertOrchestratorItem({ ...item, dependsOn });
      db.upsertWorkOrder({ id, revision: 1, title: id, purpose: id, acceptanceCriteria: [], domainIds: [],
        publicContracts: [], dependsOn, nonGoals: [], status: 'ACTIVE', rulingRef: null, baselineHash: 'b',
        physicalScopeGlobs: [], complexity: 'simple', attachmentIds: [], sessionId: null, createdAt: now, updatedAt: now });
      if (id === 'second') continue;
      db.upsertProtocolMessage({ id: 'review', kind: 'review_result', workOrderId: id, revision: 1, baselineHash: 'b',
        headSha: null, status: 'APPROVED', payloadJson: '{}', createdAt: now, updatedAt: now });
      db.upsertOrchestratorSession({ id: 'merge', itemId: item.id, slug: id, lane: 'merge', status: 'COMPLETED',
        claimedScopes: [], workerRef: null, startedAt: now, endedAt: now, note: item.blockedReason });
    }
  });
  const req = requestHumanDecision(root, { workOrderId: 'first', affectedWorkOrders: ['second','workspace'],
    reason: 'dirty', summary: '未コミット変更の復元を権限昇格依頼から確認', options: ['restore'] });
  expect(restoreGate(root, 'preview', sid)).toMatchObject({ tasks: ['first'], waiting: ['second'], files: ['test.txt'] });
  await fixture('').review();
  expect(withStateDb(root, db => db.getProtocolMessage(req.id)?.status)).toBe('OPEN');
  await fixture(yes).review();
  expect(stages()).toMatchObject({ first: 'MERGE_QUEUED', second: 'IMPL_QUEUED' });
  expect(withStateDb(root, db => db.getProtocolMessage(req.id)?.status)).toBe('APPROVED');
});
const yes = 'Back up, restore and resume integration';
it('requeues only the reviewed chat and records one receipt', async () => {
  const f = fixture(yes);
  await f.review();
  expect(f.apply).toHaveBeenCalledOnce();
  expect(stages()).toEqual({ first: 'MERGE_QUEUED', second: 'MERGE_QUEUED', other: 'AWAITING_MERGE_APPROVAL' });
  expect(withStateDb(root, db => db.listLifecycleActionClaims({ actionKind: 'chat-restore' }))).toMatchObject([{ status: 'COMPLETED' }]);
  await expect(f.review()).rejects.toThrow();
  expect(f.apply).toHaveBeenCalledOnce();
});
it.each(['Reject', '', 'Option A'])('does not execute for %s', async choice => {
  const f = fixture(choice);
  await f.review();
  expect(f.apply).not.toHaveBeenCalled();
  expect(stages()['first']).toBe('AWAITING_MERGE_APPROVAL');
});
it('refuses changed approvals and keeps the queue held if execution fails', async () => {
  const f = fixture(yes);
  f.apply.mockRejectedValueOnce(Error('stale'));
  await expect(f.review()).rejects.toThrow(/stale/);
  expect(stages()['first']).toBe('AWAITING_MERGE_APPROVAL');
  expect(withStateDb(root, db => db.listLifecycleActionClaims({ actionKind: 'chat-restore' }))).toMatchObject([{ status: 'FAILED' }]);
  expect(() => restoreGate(root, 'claim', sid, 'x', plan.fingerprint)).toThrow();
  await expect(fixture(yes, () => false).review()).rejects.toThrow();
});
