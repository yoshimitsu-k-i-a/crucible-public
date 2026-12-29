import { assertSafeContainedSpecPath } from '../execution/worktree/worktree-paths.js';
import { getStateDbPath, withStateDb } from '../infrastructure/database/state-db.js';
import { messageScope, retiredMessages, supersedeRetired } from '../governance/protocol/retirement.js';

/** Explicit IDs bound the operation to the previewed messages. Never approve, merge or remove files here. */
export function reconcileRetired(root: string, ids?: string[]) {
  const file = getStateDbPath(root);
  for (const suffix of ['-wal', '-shm', '-journal']) assertSafeContainedSpecPath(root, file + suffix);
  if (assertSafeContainedSpecPath(root, file) !== 'ok') throw Error('No Crucible state database. Check --repo.');
  return withStateDb(root, db => db.runInTransaction(() => {
    const eligible = retiredMessages(db);
    const selected = ids ? eligible.filter(m => ids.includes(m.id)) : eligible;
    if (ids && (!ids.length || selected.length !== ids.length)) {
      throw Error('Missing, duplicate or no longer eligible message ID. Preview again.');
    }
    if (ids) supersedeRetired(db, selected, new Date().toISOString());
    return { applied: !!ids, messages: selected.map(m => ({
      id: m.id, kind: m.kind, workOrderId: m.workOrderId, revision: m.revision,
      affectedWorkOrders: messageScope(m)!.ids, status: ids ? 'SUPERSEDED' : 'OPEN',
    })) };
  }), { readonly: !ids });
}

export async function runReconcile(root: string, args: string[], out: (s: string) => void) {
  const usage = 'Usage: reconcile retired [--apply --ids ID,ID] | reconcile history [--apply --task SLUG --expected-head SHA] [--repo PATH] [--json]';
  const [mode, ...rest] = args;
  const flags = new Map<string,string>();
  for (let i = 0; i < rest.length; i++) {
    const key = rest[i]!;
    if (flags.has(key)) throw Error(usage);
    if (key === '--apply' || key === '--json') { flags.set(key, 'true'); continue; }
    const value = rest[++i];
    if (!value || value.startsWith('--') || !['--repo','--ids','--task','--expected-head'].includes(key)) throw Error(usage);
    flags.set(key, value);
  }
  const apply = flags.has('--apply');
  const ids = flags.get('--ids'), slug = flags.get('--task'), head = flags.get('--expected-head');
  let report: unknown;
  if (mode === 'retired' && !slug && !head && apply === !!ids) {
    report = reconcileRetired(root, ids?.split(','));
  } else if (mode === 'history' && !ids && apply === !!slug && apply === !!head) {
    const history = await import('./integration-history.js');
    report = slug && head ? history.repairIntegrationHistory(root, slug, head) : history.inspectIntegrationHistory(root);
  } else throw Error(usage);
  out(JSON.stringify(report, null, 2) + '\n');
  return 0;
}
