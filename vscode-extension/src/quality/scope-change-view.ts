import type { VscodeApi } from '../shared/vscode-api.js';

interface ScopeRequest {
  id: string;
  domain: string;
  subscope?: string;
  paths: string[];
  slugs: string[];
  reason: string;
}
interface Preview extends ScopeRequest { path: string; digest: string; before: string; after: string }
export type ScopeCli = (args: string[], root: string, cli: string) => Promise<string>;

export async function reviewScopeChange(api: VscodeApi, run: (args: string[]) => Promise<string>,
  sid: string, id: string, reject: boolean, valid: () => boolean) {
  const allowed = () => api.workspace.isTrusted === true && valid();
  if (!allowed() || !/^[a-z0-9_][a-z0-9_-]*$/i.test(id) || !/^s-[a-z0-9-]+$/.test(sid)) return;
  const args = ['--session', sid, '--id', id];
  // Rejection must remain possible if a dirty checkout prevents preview.
  const request: ScopeRequest | undefined = reject
    ? (JSON.parse(await run(['scope-change', 'list', '--session', sid, '--json'])) as ScopeRequest[]).find(row => row.id === id)
    : JSON.parse(await run(['scope-change', 'preview', ...args, '--json']));
  if (!request || request.id !== id || !allowed()) return;
  const preview = reject ? undefined : request as Preview;
  if (preview && (!/^[a-z0-9_-]+$/i.test(preview.digest || '') || !preview.path || !preview.before || !preview.after)) {
    throw Error('Could not verify changes.');
  }
  const action = reject ? 'Reject' : 'Expand scope and requeue';
  const before = preview?.before.split(/\r?\n/) ?? [];
  const after = preview?.after.split(/\r?\n/) ?? [];
  let first = 0;
  while (first < before.length && before[first] === after[first]) first++;
  let last = 0;
  while (last < Math.min(before.length, after.length) - first &&
         before.at(-1 - last) === after.at(-1 - last)) last++;
  const detail = [
    preview ? 'This permanently updates the configuration on main and the dedicated worktree, replans the task and returns it to the queue. Update other branches from main as needed.' :
      'The write scope stays unchanged and the task remains stopped.',
    'Target: ' + [request.domain, request.subscope].filter(Boolean).join(' / '),
    'Task: ' + request.slugs.join(', '), 'Additional files', ...request.paths,
    'Reason: ' + JSON.stringify(request.reason),
  ...(preview ? [preview.path, 'Before', ...before.slice(first, before.length - last), 'After', ...after.slice(first, after.length - last)] : []),
  ].join('\n');
  const choice = await api.window.showWarningMessage('Domain write scope change · ' + sid, { modal: true, detail }, action);
  if (choice !== action || !allowed()) return;
  await run(['scope-change', preview ? 'apply' : 'reject', ...args, ...(preview ? ['--digest', preview.digest] : []), '--json']);
  return preview ? 'applied' : 'rejected';
}
