import { expect, it, vi } from 'vitest';
import { openMaintenanceSession } from '../../../vscode-extension/src/worktree/maintenance-view.js';
import type { MaintenanceSession, MaintenanceState } from '../../../vscode-extension/src/worktree/maintenance-html.js';
import type { VscodeApi } from '../../../vscode-extension/src/shared/vscode-api.js';

const base = '1'.repeat(40), candidate = '2'.repeat(40), digest = '3'.repeat(64);
const paths = ['docs/ontology/engine.md', 'tools/check.ts'];
const purpose = '所有範囲の更新';

function fixture(initial?: MaintenanceSession['status']) {
  const sid = 'ms_' + 'a'.repeat(32);
  const session = (id: string, status: MaintenanceSession['status']): MaintenanceSession => ({
    id, status, purpose, base, paths, candidate, createdAt: '2026', updatedAt: '2026', log: ['<b>review</b>'],
  });
  const keys = new Map<string,string>();
  if (initial) keys.set(sid, 'f'.repeat(64));
  const secrets = {
    get: async (key: string) => keys.get(key) ?? keys.get(key.split('.').at(-1)!),
    store: async (key: string, value: string) => { keys.set(key, value); },
    delete: async (key: string) => { keys.delete(key); },
  };
  let receive: (msg: object) => unknown;
  const webview = { html: '', postMessage: vi.fn(async (_msg: unknown) => true), onDidReceiveMessage: (f: typeof receive) => { receive = f; } };
  const dialog = vi.fn(async (_title: string, _modal: { detail: string }, ok: string): Promise<string | undefined> => ok);
  const inputs: string[] = [];
  const pick = vi.fn(async (items: unknown[]) => items[0]);
  const api = { window: {
    createWebviewPanel: () => ({ webview, onDidDispose() {}, dispose() {} }),
    showInputBox: async () => inputs.shift(), showWarningMessage: dialog, showQuickPick: pick, showInformationMessage() {},
  }, workspace: { isTrusted: true } };
  const state: MaintenanceState = { base, ...(initial ? { session: session(sid, initial) } : {}) };
  const preview = { files: paths, diff: '+<script>hello()</script>', digest };
  const calls: { action: string; data: Record<string, unknown>; key?: string | undefined }[] = [];
  const claim = { candidate };
  const run = async (args: string[], key?: string) => {
    const data = JSON.parse(Buffer.from(args[3]!, 'base64url').toString());
    const action = args[1]!;
    calls.push({ action, data, key });
    if (action === 'context-plan') return JSON.stringify({ base, capacity: { revision: 7, totalBytes: 1234 } });
    if (action === 'start') {
      state.session = { ...session(data.id, 'EDITING'), paths: data.paths };
      preview.files = data.paths;
    }
    if (action === 'check') state.session!.status = 'READY';
    if (action === 'discard') state.session!.status = 'DISCARDED';
    if (action === 'preview' || action === 'verification-plan') return JSON.stringify({ ...state, ...preview });
    if (action === 'edit-trigger') { state.session!.status = 'EDITING'; preview.digest = '9'.repeat(64); }
    if (action === 'claim') return JSON.stringify({ ...state, ...preview, session: { ...state.session, status: 'APPLYING', ...claim } });
    if (action === 'finish') return JSON.stringify({ base: candidate, session: { ...state.session, status: 'APPLIED' } });
    return JSON.stringify(state);
  };
  const merge = vi.fn(async () => {});
  const open = (verification = false) => openMaintenanceSession(api as unknown as VscodeApi, secrets, 'repo', () => true, run, { merge, verification });
  const token = () => /<script nonce="([^"]+)"/.exec(webview.html)?.[1];
  const click = async (action: string, nonce = token()) => receive({ nonce, action, purpose, paths: paths.join('\n'), instruction: '変更を提案', candidate: 'untrusted' });
  return { open, click, send: (msg: object) => receive({ nonce: token(), ...msg }), token, webview, dialog, inputs, calls, api, state, merge, claim, keys, pick };
}

it('updates only the latest draft without consuming the action nonce or exposing the key', async () => {
  const f = fixture('READY');
  await f.open();
  const token = f.token();
  const selection = [null, ['edit', 'run']];
  const draft = { action: 'context-plan', selection, instruction: '下書き' };
  await Promise.all([1, 2, 3].map(sequence => f.send({ ...draft, sequence })));
  expect(f.webview.postMessage).toHaveBeenCalledOnce();
  expect(f.webview.postMessage).toHaveBeenCalledWith({ nonce: token, sequence: 3, action: 'capacity',
    capacity: { revision: 7, totalBytes: 1234 } });
  expect(f.calls.filter(c => c.action === 'context-plan')).toHaveLength(2);
  expect(f.token()).toBe(token);
  expect(f.webview.html).toContain('Size breakdown');
  await f.send({ ...draft, sequence: 4, instruction: 'あ'.repeat(3000) });
  expect(f.webview.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ error: expect.stringContaining('payload exceeds the limit') }));
  await f.send({ ...draft, action: 'assist', revision: 7 });
  expect(f.calls.find(c => c.action === 'assist-selected')?.data).toMatchObject({ digest, revision: 7, selection });
});

it('binds per-request selections to the displayed digest and uses a distinct scoped action', async () => {
  const f = fixture('EDITING');
  await f.open();
  expect(f.webview.html).toContain('Read only');
  const selection = [null, ['edit', 'run']];
  await f.send({ action: 'assist', instruction: '変更', selection });
  expect(f.calls.find(c => c.key)).toMatchObject({ action: 'assist-selected', data: { digest, selection } });
});

it('starts the verification command with explicit approval for only the project configuration', async () => {
  const f = fixture();
  await f.open(true);
  expect(f.calls.map(c => c.action)).toEqual(['status']);
  await f.click('start');
  expect(f.dialog.mock.calls[0]![1].detail).toContain('crucible.config.json');
  expect(f.calls.filter(c => c.key).map(c => c.data.paths)).toEqual([['crucible.config.json']]);
  expect(f.merge).not.toHaveBeenCalled();
});

it.each(['other scope', 'stale main'])('keeps existing maintenance isolated with %s', async reason => {
  const f = fixture('EDITING');
  if (reason === 'stale main') {
    f.state.session!.paths = [...paths, 'crucible.config.json'];
    f.state.base = '4'.repeat(40);
  }
  await f.open(true);
  for (const action of ['start', 'editTrigger', 'simulate']) await f.click(action);
  expect(f.calls.filter(c => c.key)).toHaveLength(0);
});

it('simulates individual and mixed changes, then invalidates the report after a scoped edit', async () => {
  const f = fixture('READY');
  const files = ['src/next.ts', 'doc/test.md'];
  const trigger = { name: 'docs', field: 'whenChanged' as const, paths: ['legacy/**'] };
  f.state.session!.paths = [...paths, 'crucible.config.json'];
  f.state.plan = { triggers: [trigger], checks: [[files[0]!], [files[1]!], files].map(group => ({
    files: group, before: { fast: ['legacy'], full: [], visual: [] },
    after: { fast: ['docs'], full: ['test'], visual: ['a', '<b>'] },
  })) };
  await f.open();
  f.inputs.push(files.join(', '), '[]');
  await f.click('simulate');
  expect(f.calls.filter(c => c.key).map(c => c.action)).toEqual(['verification-plan']);
  expect(f.calls.find(c => c.action === 'verification-plan')!.data).toMatchObject({ digest, files });
  for (const text of ['Combined changes', 'Conflict', '&lt;b&gt;', 'legacy', 'docs']) expect(f.webview.html).toContain(text);
  await f.click('editTrigger');
  expect(f.dialog.mock.calls[0]![1].detail).toContain('run regardless');
  expect(f.calls.filter(c => c.key).map(c => c.action)).toEqual(['verification-plan','verification-plan','edit-trigger']);
  expect(f.calls.find(c => c.action === 'edit-trigger')!.data).toEqual({
    id: f.state.session!.id, digest, edit: { ...trigger, paths: [] },
  });
  expect(f.webview.html).not.toContain('Combined changes');
  await f.click('merge');
  expect(f.merge).not.toHaveBeenCalled();
});

it.each(['cancel', 'invalid visual', 'untrusted'])('does not submit a trigger edit on %s', async reason => {
  const f = fixture('EDITING');
  f.state.session!.paths = [...paths, 'crucible.config.json'];
  f.state.plan = { triggers: [{ name: 'review', field: 'changedGlobs', paths: ['old/**'] }], checks: [] };
  f.inputs.push(reason === 'invalid visual' ? '[]' : '["new/**"]');
  if (reason === 'cancel') f.dialog.mockResolvedValueOnce(undefined);
  if (reason === 'untrusted') f.dialog.mockImplementationOnce(async (_, _detail, ok) => { f.api.workspace.isTrusted = false; return ok; });
  await f.open();
  await f.click('editTrigger');
  expect(f.pick).toHaveBeenCalledOnce();
  expect(f.calls.filter(c => c.key).map(c => c.action)).toEqual(['verification-plan']);
});

it('binds consent to the worktree, preview and verified candidate, keeping the key out of the webview and arguments', async () => {
  const f = fixture();
  await f.open();
  const stale = f.token();
  await f.click('start');
  const start = f.calls.find(c => c.action === 'start')!;
  expect(start.data).toMatchObject({ base, purpose, paths });
  expect(start.key).toMatch(/^[0-9a-f]{64}$/);
  expect(f.webview.html).not.toContain(start.key);
  expect(f.webview.html).toContain('+&lt;script&gt;hello()&lt;/script&gt;');
  await f.click('check', stale);
  await f.click('merge');
  await f.click('assist');
  await f.click('check');
  expect(f.merge).not.toHaveBeenCalled();
  await f.click('merge');
  const mutations = f.calls.filter(c => c.key);
  expect(mutations.map(c => c.action)).toEqual(['start','assist','check','claim','finish']);
  expect(mutations.every(c => c.key === start.key && !JSON.stringify(c.data).includes(start.key!))).toBe(true);
  expect(mutations[2]!.data).toEqual({ id: start.data.id, digest });
  expect(mutations[3]!.data).toEqual({ id: start.data.id, digest, candidate, pid: process.pid });
  expect(mutations[4]!.data).toEqual({ id: start.data.id, pid: process.pid });
  expect(f.merge).toHaveBeenCalledWith('repo', base, candidate, paths, expect.any(Function));
  expect(f.keys.size).toBe(0);
  const details = f.dialog.mock.calls.map(c => c[1].detail);
  for (const path of paths) expect(details[0]).toContain(path);
  for (const value of ['repo', base, digest, candidate]) expect(details.at(-1)).toContain(value);
});

it.each(['cancel', 'untrusted', 'different SHA', 'missing key', 'stale base'])('does not merge on %s', async reason => {
  const f = fixture('READY');
  if (reason === 'stale base') f.state.base = '4'.repeat(40);
  if (reason === 'different SHA') f.claim.candidate = '5'.repeat(40);
  if (reason === 'missing key') f.keys.clear();
  if (reason === 'cancel') f.dialog.mockResolvedValueOnce(undefined);
  if (reason === 'untrusted') f.dialog.mockImplementationOnce(async (_, _detail, ok) => { f.api.workspace.isTrusted = false; return ok; });
  await f.open();
  await f.click('merge');
  expect(f.merge).not.toHaveBeenCalled();
  expect(f.calls.filter(c => c.key).map(c => c.action)).toEqual(reason === 'different SHA' ? ['claim','finish'] : []);
});

it('requires workspace trust before reading and a separate native confirmation to discard', async () => {
  const f = fixture('EDITING');
  f.api.workspace.isTrusted = false;
  await expect(f.open()).rejects.toThrow();
  expect(f.calls).toHaveLength(0);
  f.api.workspace.isTrusted = true;
  await f.open();
  f.dialog.mockResolvedValueOnce(undefined);
  await f.click('discard');
  expect(f.calls.filter(c => c.key)).toHaveLength(0);
  await f.click('discard');
  expect(f.calls.filter(c => c.key).map(c => c.data)).toEqual([{ id: f.state.session!.id, digest }]);
  expect(f.dialog.mock.calls.at(-1)?.[1].detail).toContain('ignored files');
});

it('requires native confirmation for additional paths and keeps the session key private', async () => {
  const f = fixture('EDITING');
  await f.open();
  const msg = { action: 'extend', paths: 'tests/a.ts\r\ntests/b.ts', reason: 'テスト修正' };
  f.dialog.mockResolvedValueOnce(undefined);
  await f.send(msg);
  expect(f.calls.some(c => c.action === 'extend')).toBe(false);
  await f.send(msg);
  expect(f.dialog.mock.calls.at(-1)?.[1].detail).toContain('tests/b.ts');
  expect(f.calls.find(c => c.action === 'extend')).toMatchObject({
    data: { paths: ['tests/a.ts', 'tests/b.ts'], digest, reason: msg.reason }, key: 'f'.repeat(64),
  });
});

it('retains the failure in history but stops reporting it against a different diff', async () => {
  const f = fixture('EDITING');
  const s = f.state.session!;
  s.log.push('2026 未完了 検証失敗 example');
  s.failedDigest = digest;
  await f.open();
  expect(f.webview.html).toContain('role="alert"');
  expect(f.webview.html).toContain('id="compare"');
  s.failedDigest = '4'.repeat(64);
  await f.click('refresh');
  expect(f.webview.html).not.toContain('role="alert"');
  expect(f.webview.html).not.toContain('id="compare"');
  expect(f.webview.html).toContain('未完了 検証失敗 example');
});

it('confirms purpose changes and requires separate host consent for proposed commands', async () => {
  const f = fixture('EDITING');
  f.state.additional = { steps: [{ name: 'syntax', command: 'node --check file.js' }], token: 'a'.repeat(64) };
  await f.open();
  expect(f.webview.html).toContain('Change maintenance goal');
  await f.send({ action: 'repurpose', purpose: '構文検査' });
  expect(f.calls.find(c => c.action === 'repurpose')?.data).toMatchObject({ purpose: '構文検査', digest });
  f.dialog.mockResolvedValueOnce(undefined);
  await f.click('check');
  expect(f.dialog.mock.calls.at(-1)?.[1].detail).toContain('node --check file.js');
  expect(f.calls.some(c => c.action === 'check')).toBe(false);
  await f.send({ action: 'check', additionalApproval: 'forged' });
  expect(f.calls.find(c => c.action === 'check')?.data).toMatchObject({ additionalApproval: f.state.additional.token });
});
