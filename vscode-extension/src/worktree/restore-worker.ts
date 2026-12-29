import { parentPort, workerData } from 'node:worker_threads';
import { applyElevatedRestore, previewElevatedRestore } from './elevated-restore.js';

// One request per thread. No agent prompts, command strings or general-purpose tools.
if (parentPort) {
  const { root, worktree, approved } = workerData;
  const result = approved
    ? applyElevatedRestore(root, worktree, approved.path, approved.fingerprint)
    : previewElevatedRestore(root, worktree);
  parentPort.postMessage(result);
}
