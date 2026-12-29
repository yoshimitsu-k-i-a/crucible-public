import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getSpecRelPath, resolveProjectPaths } from '../../config.js';
import { renderWorkOrderSpec } from '../../governance/protocol/protocol-ledger.js';
import { withStateDb } from '../../infrastructure/database/state-db.js';
import { chatReviewInput } from './chat-review.js';
import { assertWorktreeClean, runGit, runGitRaw } from './git-client.js';
import { assertSafeContainedSpecPath, CHAT_SESSION_ENV_VAR, getBranchName, getWorktreePath, withRepoLock } from './worktree.js';

/** Remove only exact legacy projections added by this chat. Git retains their original blobs. */
export async function migrateChatSpecs(root: string, session: string, env: NodeJS.ProcessEnv, apply = false) {
  if (apply && (env[CHAT_SESSION_ENV_VAR] || env.CRUCIBLE_CHAT_ID)) throw new Error('Run --apply outside the planning chat.');
  return withRepoLock(root, async () => {
    const { slug, config, baseRefOverride: baseRef } = await chatReviewInput(root, session, env);
    const wt = getWorktreePath(root, slug);
    const head = await assertWorktreeClean(wt, slug);
    const base = await runGit(root, ['rev-parse', '--verify', baseRef! + '^{commit}']);
    const paths = resolveProjectPaths(root, config);
    const added = (await runGitRaw(wt, ['diff', '--no-renames', '--name-only', '--diff-filter=A', '-z', base, head, '--', ':(literal)' + paths.specsDir]))
      .split('\0').filter(Boolean);
    const specs = withStateDb(root, db => {
      const rulings = db.listProductRulings();
      return new Map(db.listWorkOrders({ status: 'MERGED' }).filter(w => w.sessionId === session)
        .map(w => [getSpecRelPath(paths, w.id), renderWorkOrderSpec(w, rulings)]));
    }, { readonly: true });
    const files: string[] = [], skipped: string[] = [];
    for (const file of added) {
      const spec = specs.get(file);
      const abs = join(wt, file);
      if (!spec || assertSafeContainedSpecPath(wt, abs) !== 'ok' || readFileSync(abs, 'utf8').replaceAll('\r\n', '\n') !== spec) {
        skipped.push(file);
        continue;
      }
      const entry = await runGit(wt, ['ls-tree', head, '--', ':(literal)' + file]);
      const blob = createHash(base.length === 64 ? 'sha256' : 'sha1').update('blob ' + Buffer.byteLength(spec) + '\0' + spec).digest('hex');
      if (entry.startsWith('100644 blob ' + blob + '\t')) files.push(file);
      else skipped.push(file);
    }
    let commit: string | null = null;
    if (apply && files.length) {
      if (await assertWorktreeClean(wt, slug) !== head || await runGit(wt, ['branch', '--show-current']) !== getBranchName(slug)
          || await runGit(root, ['rev-parse', baseRef!]) !== base) throw new Error('Chat or base changed. Preview again.');
      const targets = files.map(f => ':(literal)' + f);
      await runGit(wt, ['rm', '--', ...targets]);
      await runGit(wt, ['commit', '--only', '-m', 'Retire legacy WorkOrder specs for ' + session, '--', ...targets]);
      commit = await runGit(wt, ['rev-parse', 'HEAD']);
    }
    return { head, base, files, skipped, commit };
  });
}
