import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { previewElevatedRestore, applyElevatedRestore } from './elevated-restore.js';
import type { VscodeApi } from '../shared/vscode-api.js';

type Preview = ReturnType<typeof previewElevatedRestore>;
type Receipt = ReturnType<typeof applyElevatedRestore>;
function once<T>(root: string, worktree: string, approved?: Preview): Promise<T> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(join(__dirname, 'restore-worker.js'), {
      workerData: { root, worktree, approved }, execArgv: [],
    });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', () => reject(Error('The restore worker exited without returning a result.')));
  });
}

export async function reviewRestore(vscode: VscodeApi, root: string, sid: string,
  run: (args: string[]) => Promise<string>, valid: () => boolean,
  tools = { preview: once<Preview>, apply: once<Receipt> }) {
  const check = () => {
    if (!valid() || !/^s-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(sid)) throw Error('Review this in the original chat in a trusted workspace.');
  };
  check();
  const call = async (action: string, ...args: string[]) =>
    JSON.parse(await run(['restore-gate', action, '--session', sid, ...args]));
  const { digest, tasks, slug, files, decision, waiting } = await call('preview');
  check();
  if (slug !== 'chat-' + sid || !/^[a-f0-9]{64}$/.test(digest) || !Array.isArray(tasks) || !tasks.length) throw Error('Invalid request.');
  const worktree = join(root, '.crucible-runtime', 'worktrees', slug);
  const plan = await tools.preview(root, worktree);
  check();
  if (!Array.isArray(files) || files.length !== 1 || files[0] !== plan.path) {
    throw Error('The modified files do not match the integration hold. Check the worktree.');
  }
  const args = ['--digest', digest, '--snapshot', plan.fingerprint];
  const approve = 'Back up, restore and resume integration';
  const detail = [worktree, plan.path + '  @ ' + plan.head.slice(0,10),
    'Uncommitted changes to this file will be backed up and discarded once for this diff only.',
    'Tasks to retry integration for (' + tasks.length + ')', ...tasks,
  ...(decision ? ['Requests to answer at the same time', decision, 'Tasks waiting for prerequisites (' + waiting.length + ')', ...waiting] : []),
    'Restore diff (− remove, + restore)', plan.diff].join('\n');
  if (detail.length > 12000) throw Error('The diff is too large for bulk approval. Review it in the worktree.');
  const choice = await vscode.window.showWarningMessage('Elevation request · ' + plan.path, { modal: true, detail }, approve, 'Reject');
  check();
  if (choice === 'Reject') { await call('reject', ...args); return; }
  if (choice !== approve) return;
  const { claim } = await call('claim', ...args);
  if (!/^lclm_[a-f0-9-]+$/.test(claim)) throw Error('Could not verify approval.');
  args.push('--claim', claim);
  let receipt: Receipt | undefined;
  try {
    check();
    receipt = await tools.apply(root, worktree, plan);
    await call('finish', ...args);
  } catch (error) {
    await call('fail', ...args).catch(() => undefined);
    throw Error((receipt ? 'Restored. Integration has not been confirmed. Backup: ' + receipt.backupPath + ' ' : '') + String(error));
  }
  void vscode.window.showInformationMessage('Restored. Returned ' + tasks.length + ' tasks to the integration queue. Backup: ' + receipt.backupPath);
  return receipt;
}
