// @crucible-layer unit
import { expect, it, vi } from 'vitest';
import { reviewPmHistory } from '../../../vscode-extension/src/orchestration/pm-history.js';
import { createVscodeMock } from '../../helpers/vscode-test-harness.js';

const root = 'C:/work';
const item = {
  id: 'pm_123', workOrderId: 'input-a', goalId: 'ownership', purpose: 'retain scope',
  action: 'replan', reason: 'Scope lost', instruction: 'Reverse task order', correction: 'Prior correction',
  createdAt: '2026-12-28T01:00:00Z', source: 'policy', evidenceIds: ['alert-113'],
};

function session() {
  const mock = createVscodeMock({ workspaceRoot: root });
  const cli = vi.fn(async (_args: string[]) => JSON.stringify([item]));
  const view = (valid = () => true) => reviewPmHistory(mock.vscode, root, cli, valid);
  return { mock, cli, view };
}

it('displays the existing direction and evidence before recording the selected correction as one argument', async () => {
  const { mock, cli, view } = session();
  mock.vscode.window.showWarningMessage = async (_, options, edit) => {
    expect(options).toMatchObject({ modal: true });
    for (const part of [item.instruction, item.correction, item.evidenceIds[0]!]) {
      expect(JSON.stringify(options)).toContain(part);
    }
    return typeof edit === 'string' ? edit : undefined;
  };
  mock.inputBoxQueue.push('  Check both orders  ');
  await view();
  expect(cli.mock.calls).toEqual([[['pm', 'list', '--json']], [['pm', 'correct', item.id, '--reason', 'Check both orders']]]);
});

it('requires trust before reading and leaves the ledger untouched when details are dismissed', async () => {
  const { cli, view } = session();
  await expect(view(() => false)).rejects.toThrow(/trust/);
  expect(cli).not.toHaveBeenCalled();
  await view();
  expect(cli.mock.calls).toEqual([[['pm', 'list', '--json']]]);
});

it('cancels if the project or CLI changes during correction input', async () => {
  const { mock, cli, view } = session();
  let current = true;
  mock.vscode.window.showWarningMessage = async () => 'Enter correction';
  mock.vscode.window.showInputBox = async () => { current = false; return 'Correct me'; };
  await view(() => current);
  expect(cli).toHaveBeenCalledTimes(1);
});
