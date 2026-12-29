import { expect, it, vi } from 'vitest';
import { reviewScopeChange } from '../../../vscode-extension/src/quality/scope-change-view.js';
import { buildCompletedNotification } from '../../../vscode-extension/src/orchestration/orchestrator-autodrain.js';
import type { VscodeApi } from '../../../vscode-extension/src/shared/vscode-api.js';

const row = { id: 'sc_123', domain: 'app', subscope: 'ui', paths: ['src/a.ts'], slugs: ['task-a'], reason: 'button' };
function fixture() {
  const preview = { ...row, digest: 'abc123', path: 'app.md', before: 'old', after: 'new' };
  const dialog = vi.fn(async (_message: string, _opts: {detail: string}, action: string): Promise<string | undefined> => action);
  const api = { window: { showWarningMessage: dialog }, workspace: {isTrusted:true} };
  const run = vi.fn(async (args: string[]) => JSON.stringify(args[1] === 'list' ? [row] : preview));
  const valid = vi.fn(() => true);
  const review = (reject = false) => reviewScopeChange(api as unknown as VscodeApi, run, 's-a', row.id, reject, valid);
  return { dialog, api, run, valid, review };
}

it('binds the native confirmation to the preview, session, and affected tasks', async () => {
  const f = fixture();
  expect(await f.review()).toBe('applied');
  const detail = f.dialog.mock.calls[0]![1].detail;
  for (const text of ['src/a.ts','app / ui','task-a','old','new','permanently','replans']) expect(detail).toContain(text);
  expect(f.run).toHaveBeenLastCalledWith(['scope-change','apply','--session','s-a','--id',row.id,'--digest','abc123','--json']);
});
it('can reject without a clean checkout and still requires confirmation', async () => {
  const f = fixture();
  expect(await f.review(true)).toBe('rejected');
  expect(f.run.mock.calls.map(([args])=>args[1])).toEqual(['list','reject']);
  expect(f.dialog).toHaveBeenCalledOnce();
});
it.each(['cancel','busy','untrusted'])('does not apply after %s', async reason => {
  const f = fixture();
  f.dialog.mockImplementationOnce(async (_message,_opts,action) => {
    if (reason === 'busy') f.valid.mockReturnValue(false);
    if (reason === 'untrusted') f.api.workspace.isTrusted = false;
    return reason === 'cancel' ? undefined : action;
  });
  await f.review();
  expect(f.run).toHaveBeenCalledOnce();
});
it('never suggests a merge approval for a scope block', () => {
  const result = buildCompletedNotification('merge', { id:'i', slug:'a', title:'A', stage:'AWAITING_MERGE_APPROVAL',
    complexity:'simple', scopeGlobs:[], dependsOn:[], blockedReason:'outside domain write scope' });
  expect(result?.stage).toBe('AWAITING_HUMAN_APPROVAL');
  expect(result?.markdown).not.toContain('/queue approve');
});
