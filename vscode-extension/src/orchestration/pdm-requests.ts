import type { VscodeApi } from '../shared/vscode-api.js';
import type { PendingHumanDecisionView } from './orchestrator-bridge.js';

interface InputPreview {
  proposedEdits?: string[];
  token: string; revision: number; bytes: number; missing: string[]; changed: string[]; legacy: boolean;
  files: { path: string; writable: boolean }[];
  requests: { id: string; updatedAt: string; summary: string; options?: string[]; guaranteesLost?: string }[];
  alert?: { id: string; summary: string };
}

export async function confirmInspectionInput(vscode: VscodeApi, root: string, session: string | undefined,
  run: (args: string[], input?: string) => Promise<string>, valid: () => boolean, arg: unknown) {
  if (!valid() || !session || !arg || typeof arg !== 'object') throw Error('Open the original chat.');
  const { task, inspectionId, draft, sessionId } = arg as Record<string, unknown>;
  if (sessionId !== session || typeof task !== 'string' || typeof inspectionId !== 'string') throw Error('The active chat has changed.');
  const win = vscode.window;
  const instruction = (await win.showInputBox({ prompt: 'Confirm the design and the scope of this implementation.',
    value: typeof draft === 'string' ? draft : '', ignoreFocusOut: true }))?.trim();
  if (!instruction || !valid()) return;
  const args = { session, task, inspectionId, instruction };
  for (let attempt = 0; attempt < 3 && valid(); attempt++) {
    const result: InputPreview = JSON.parse(await run(['proto','preview-input','--json'], JSON.stringify(args)));
    if (!valid()) return;
    const detail = [root, ...(attempt ? ['Inputs changed during review. Check the new inspection results.'] : []),
      task + ' · v' + result.revision + ' → v' + (result.revision + 1), inspectionId, instruction,
    ...result.requests.flatMap(r => [r.id + ' ' + r.summary, ...(r.options ?? []).map(o => '• ' + o),
      ...(r.guaranteesLost ? ['Guarantees lost: ' + r.guaranteesLost] : [])]),
    ...(result.alert ? ['Clear repeated failure hold: ' + result.alert.id + ' ' + result.alert.summary] : []),
      result.files.length + ' files · ' + result.bytes.toLocaleString() + ' bytes',
    ...(result.legacy ? ['The inspection snapshot is unavailable. Current files will be used.'] : []),
    ...(result.proposedEdits ? ['No edit targets were specified during inspection. Approve the following files within existing permissions?'] : []),
    ...result.files.map(f => (result.changed.includes(f.path) ? '[Changed since inspection] ' : '') +
        (f.writable ? (result.proposedEdits ? 'Proposed edit: ' : 'Editable: ') : 'Read only: ') + f.path),
    ].join('\n');
    if (result.missing.length) {
      await win.showWarningMessage('Additional write access required. The decision request will stay on hold.',
        { modal: true, detail: [root, task, inspectionId, 'Files requiring an additional request', ...result.missing].join('\n') });
      return;
    }
    const action = (result.proposedEdits ? 'Approve ' + result.proposedEdits.length + ' proposed edits, ' : '') +
      'answer ' + result.requests.length + ' requests and retry';
    const answer = await win.showWarningMessage('Revise the WorkOrder using the inspection results?',
      { modal: true, detail }, action);
    if (answer !== action || !valid()) return;
    try {
      const applied = JSON.parse(await run(['proto','approve-input','--json'], JSON.stringify({
        ...args, token: result.token, approved: true, confirmedEdits: result.proposedEdits, resolveAlert: result.alert?.id,
      })));
      if (valid()) await win.showInformationMessage(task + ' updated to v' + applied.revision + ' and returned to the implementation queue.');
      return;
    } catch (error) {
      if (!String(error).includes('STALE_INPUT:') || attempt === 2) throw error;
    }
  }
}

export async function answerPdmRequest(vscode: VscodeApi, root: string, session: string | undefined,
  run: (args: string[], input?: string) => Promise<string>, valid: () => boolean, requestId?: string): Promise<void> {
  if (!valid()) throw Error('Run this command in a trusted workspace.');
  const rows = JSON.parse(await run(['pm', 'requests', '--json'])) as (PendingHumanDecisionView & { guaranteesLost?: string; revision: number; headSha?: string })[];
  if (!valid()) return;
  const win = vscode.window;
  // The workspace picker can handle main-queue requests without borrowing a chat identity.
  // A chat card may still open only the original session's request.
  const items = rows.filter(r => r.sourceChatId === null || (session && r.sourceChatId === session) ||
    (requestId === undefined && r.sourceChatId === 'orchestrator-main'));
  const origin = (r: PendingHumanDecisionView) =>
    r.sourceChatId === 'orchestrator-main' ? 'CLI and external tools (main)' : r.sourceChatId ?? 'Entire workspace';
  if (!items.length) {
    await win.showInformationMessage(rows.length ? 'Open the original chat and try again after the response finishes.' : 'No pending PdM decisions.');
    return;
  }
  const target = requestId ? items.find(r => r.id === requestId) : undefined;
  if (requestId && !target) {
    await win.showInformationMessage('This request has already been answered or belongs to a different chat.');
    return;
  }
  const choice = target ? { request: target } : await win.showQuickPick(items.map(r => ({
    label: r.workOrderId, description: origin(r), detail: r.summary, request: r,
  })), { title: 'PdM decision requests', placeHolder: 'Select a request to answer' });
  if (!choice || !valid()) return;
  const r = choice.request;
  if (!r.id || !r.updatedAt || !r.summary) throw Error('Could not verify the request.');
  const detail = [root, origin(r), r.id, r.workOrderId + ' · v' + r.revision, r.headSha,
    r.affectedWorkOrders.join(', '), r.reason, r.summary, ...r.options.map(o => '• ' + o),
    r.guaranteesLost && 'Guarantees lost: ' + r.guaranteesLost].filter(Boolean).join('\n');
  const action = await win.showWarningMessage('Choose a response for the PdM', { modal: true, detail }, 'Approve', 'Reject');
  if (!valid() || (action !== 'Approve' && action !== 'Reject')) return;
  const decisionSummary = (await win.showInputBox({
    prompt: action + ' — Describe the decision and your reasons. If options are listed, specify your choice.',
    ignoreFocusOut: true,
  }))?.trim();
  if (!decisionSummary || !valid()) return;
  const confirm = action + ' and confirm';
  const result = await win.showWarningMessage('Send this response through the PdM?',
    { modal: true, detail: detail + '\n\n' + action + '\n' + decisionSummary }, confirm);
  if (result !== confirm || !valid()) return;
  await run(['proto', 'human-decide', '--json'], JSON.stringify({
    requestId: r.id, sourceChatId: r.sourceChatId, expectedUpdatedAt: r.updatedAt,
    approved: action === 'Approve', decisionSummary,
  }));
  if (valid()) await win.showInformationMessage('Response to PdM recorded.');
}
