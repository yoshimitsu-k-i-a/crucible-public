import type { VscodeApi } from '../shared/vscode-api.js';

interface Decision {
  id: string;
  workOrderId: string;
  goalId: string;
  purpose: string;
  action: string;
  reason: string;
  instruction: string;
  correction?: string;
  createdAt: string;
  source: string;
  evidenceIds: string[];
}

const labels = new Map([
  ['continue', 'Continue'], ['investigate', 'Investigate further'], ['repair_evidence', 'Repair evaluation materials'], ['replan', 'Revise plan'], ['escalate', 'Consult a human'],
]);

export async function reviewPmHistory(vscode: VscodeApi, root: string,
  run: (args: string[]) => Promise<string>, valid: () => boolean): Promise<void> {
  if (!valid()) throw Error('Run this command in a trusted workspace.');
  const entries = JSON.parse(await run(['pm', 'list', '--json'])) as Decision[];
  if (!valid()) return;
  const win = vscode.window;
  if (!Array.isArray(entries) || entries.some(d => !d || !/^pm_[a-zA-Z0-9_-]{1,128}$/.test(d.id))) {
    throw Error('Could not read PM decision history.');
  }
  if (!entries.length) {
    await win.showInformationMessage('This project has no PM decisions.');
    return;
  }
  const choice = await win.showQuickPick(entries.map(d => ({
    label: (labels.get(d.action) ?? d.action) + ' · ' + d.workOrderId + (d.correction ? ' (corrected)' : ''),
    description: new Date(d.createdAt).toLocaleString() + ' · ' + d.goalId,
    detail: d.reason.replace(/\s+/g, ' '),
    decision: d,
  })), { title: 'PM decision history', placeHolder: 'Select a decision to see details' });
  if (!choice || !valid()) return;
  const d = choice.decision;
  const edit = 'Enter correction';
  const detail = [
    root, d.goalId + ' · ' + d.purpose, d.id + ' · ' + d.source,
    'Rationale\n' + d.reason, 'Instructions\n' + d.instruction,
  ...(d.correction ? ['Current correction\n' + d.correction] : []),
    'References\n' + d.evidenceIds.join(', '),
  ].join('\n\n');
  const action = await win.showWarningMessage(choice.label, { modal: true, detail }, edit);
  if (action !== edit || !valid()) return;
  const validateInput = (value: string) => !value.trim() || value.trim().length > 1000 || value.trim().startsWith('--')
    ? 'Enter a correction of 1–1,000 characters. Do not start with --.' : undefined;
  const reason = (await win.showInputBox({
    prompt: d.workOrderId + ' — Enter a correction for the next decision. Existing changes will remain in place.',
    value: d.correction, validateInput, ignoreFocusOut: true,
  }))?.trim();
  if (!reason || validateInput(reason) || reason === d.correction || !valid()) return;
  await run(['pm', 'correct', d.id, '--reason', reason]);
  if (valid()) await win.showInformationMessage(d.workOrderId + ' — Recorded the correction to the PM decision.');
}
