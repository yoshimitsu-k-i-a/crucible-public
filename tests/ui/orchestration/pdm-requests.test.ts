// @crucible-layer unit
import { expect, it, vi } from 'vitest';
import { answerPdmRequest, confirmInspectionInput } from '../../../vscode-extension/src/orchestration/pdm-requests.js';
import { createVscodeMock, createWebviewTestHarness } from '../../helpers/vscode-test-harness.js';

const root = 'C:/project';

it('offers a matching report for a natural-language answer without silently submitting it', () => {
  const { getEl, emitMessage, posted } = createWebviewTestHarness({ nonce: 'pdm-proposal' });
  const inspection = { inspectionId: 'insp_1', question: 'task 対象ファイル', targetScope: 'session_worktree' };
  emitMessage({ type: 'state', sessions: [{ id: 'active', title: 'Chat', turnCount: 1 }], activeId: 'active',
    messages: [{ id: 'old', role: 'assistant', markdown: 'Old', inspectionViews: [{ ...inspection, inspectionId: 'old' }] },
      { id: 'm', role: 'assistant', markdown: 'Report', inspectionViews: [{ ...inspection, hasInputProposal: true }] }],
    orchestratorQueue: { items: [], pendingHumanDecisions: [row] }, running: false });
  const input = getEl('promptInput');
  input.value = '選択肢②と案1を採用してください';
  input.dispatch('input');
  expect(getEl('inputDecision').hidden).toBe(false);
  expect(posted.some(m => m.type === 'answerPdmRequest')).toBe(false);
  getEl('inputDecision').dispatch('click');
  expect(posted.at(-1)).toMatchObject({ type: 'answerPdmRequest', task: 'task', inspectionId: 'insp_1', draft: input.value });
});

it.each(['approve', 'missing', 'cancel', 'switch'])('checks the exact inspection confirmation (%s)', async action => {
  const mock = createVscodeMock({ workspaceRoot: root });
  let current = true;
  mock.inputBoxQueue.push('Only the head');
  const run = vi.fn(async (_args: string[], _input?: string) => JSON.stringify({
    token: 'pinned', bytes: 100, proposedEdits: ['src/a.ts'], files: [{ path: 'src/a.ts', writable: true }, { path: 'ref.json', writable: false }], changed: ['ref.json'],
    requests: [row], missing: action === 'missing' ? ['project.csproj'] : [], alert: { id: 'alert', summary: 'Retry' },
  }));
  mock.vscode.window.showWarningMessage = async (_message, options, confirm) => {
    expect(JSON.stringify(options)).toContain(action === 'missing' ? 'project.csproj' : 'Read only');
    if (action !== 'missing') expect(JSON.stringify(options)).toContain('Proposed edit');
    if (action === 'switch') current = false;
    return action === 'cancel' ? undefined : String(confirm);
  };
  await confirmInspectionInput(mock.vscode, root, 'active', run, () => current, {
    task: 'task', sessionId: 'active', inspectionId: 'insp_1', draft: 'Only the head',
  });
  expect(run).toHaveBeenCalledTimes(action === 'approve' ? 2 : 1);
  if (action === 'approve') expect(JSON.parse(run.mock.calls[1]![1]!)).toMatchObject({
    token: 'pinned', approved: true, confirmedEdits: ['src/a.ts'], resolveAlert: 'alert', inspectionId: 'insp_1', task: 'task',
  });
});
it('rebuilds a stale preview and requires another confirmation with the original instruction', async () => {
  const mock = createVscodeMock({ workspaceRoot: root });
  let approvals = 0, previews = 0, confirmations = 0;
  mock.inputBoxQueue.push('Keep design');
  mock.vscode.window.showWarningMessage = async (_message, _options, confirm) => {
    confirmations++;
    return String(confirm);
  };
  await confirmInspectionInput(mock.vscode, root, 'active', async (args, input) => {
    const payload = JSON.parse(input!);
    expect(payload.instruction).toBe('Keep design');
    if (args.includes('preview-input')) return JSON.stringify({ token: String(++previews), revision: 1, bytes: 42,
      changed: [], legacy: false, requests: [row], missing: [], files: [] });
    expect(payload.token).toBe(String(++approvals));
    if (approvals === 1) throw Error('STALE_INPUT: changed');
    return '{"revision":2}';
  }, () => true, { task: 'task', sessionId: 'active', inspectionId: 'insp_2' });
  expect([previews, confirmations, approvals]).toEqual([2, 2, 2]);
});

const row = { id: 'h1', workOrderId: 'task', affectedWorkOrders: ['task'], sourceChatId: 'active',
  revision: 3, headSha: '123abc', reason: 'protected', summary: 'Change contract', options: ['Keep old'],
  guaranteesLost: 'compatibility', updatedAt: '2026-12-28T12:00:00Z' };

it.each(['wrong', 'closed'])('does not redirect a stale or foreign decision card to another request (%s)', async id => {
  const mock = createVscodeMock({ workspaceRoot: root });
  const run = vi.fn(async () => JSON.stringify([row, { ...row, sourceChatId: 'other', id: 'wrong' }]));
  const picker = vi.spyOn(mock.vscode.window, 'showQuickPick');
  await answerPdmRequest(mock.vscode, root, 'active', run, () => true, id);
  expect(picker).not.toHaveBeenCalled();
  expect(run).toHaveBeenCalledTimes(1);
});

it.each(['Approve', 'Reject', 'cancel', 'switch'])('delivers only a confirmed and current PdM answer (%s)', async action => {
  const mock = createVscodeMock({ workspaceRoot: root });
  const run = vi.fn(async (_args: string[], _input?: string) => JSON.stringify([{ ...row, sourceChatId: 'other', id: 'wrong' }, row]));
  let current = true;
  mock.inputBoxQueue.push('Keep old & verify');
  mock.vscode.window.showWarningMessage = async (msg, options) => {
    expect(options).toMatchObject({ modal: true });
    expect(JSON.stringify(options)).toContain('compatibility');
    expect(JSON.stringify(options)).toContain('123abc');
    if (msg.includes('Choose')) return action === 'Reject' ? action : 'Approve';
    if (action === 'switch') current = false;
    return action === 'cancel' ? undefined : (action === 'Reject' ? action : 'Approve') + ' and confirm';
  };
  await answerPdmRequest(mock.vscode, root, 'active', run, () => current, action === 'Approve' ? row.id : undefined);
  expect(run.mock.calls[0]).toEqual([['pm', 'requests', '--json']]);
  if (action === 'cancel' || action === 'switch') return void expect(run).toHaveBeenCalledTimes(1);
  expect(run.mock.calls[1]?.[0]).toEqual(['proto', 'human-decide', '--json']);
  expect(JSON.parse(run.mock.calls[1]![1]!)).toEqual({ requestId: row.id, decisionSummary: 'Keep old & verify',
    approved: action === 'Approve', expectedUpdatedAt: row.updatedAt, sourceChatId: 'active' });
});

it('allows explicit main-queue decisions from the workspace picker, never via another chat card', async () => {
  const mock = createVscodeMock({ workspaceRoot: root });
  const external = { ...row, sourceChatId: 'orchestrator-main' };
  const run = vi.fn(async (_args: string[], _input?: string) => JSON.stringify([{ ...row, id:'foreign' }, external]));
  await answerPdmRequest(mock.vscode, root, 'other', run, () => true, row.id);
  expect(run).toHaveBeenCalledTimes(1);
  expect(mock.quickPickItemsLog).toHaveLength(0);
  mock.inputBoxQueue.push('Review complete');
  mock.vscode.window.showWarningMessage = async (msg, options) => {
    expect(options).toMatchObject({modal: true});
    expect(JSON.stringify(options)).toContain('CLI and external tools');
    return msg.includes('Choose') ? 'Approve' : 'Approve and confirm';
  };
  await answerPdmRequest(mock.vscode, root, undefined, run, () => true);
  expect(mock.quickPickItemsLog[0]).toHaveLength(1);
  expect(JSON.parse(run.mock.calls[2]![1]!)).toMatchObject({
    sourceChatId: external.sourceChatId, requestId: row.id, expectedUpdatedAt: row.updatedAt, approved: true,
  });
});
