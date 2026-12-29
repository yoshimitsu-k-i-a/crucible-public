import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, rmSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

const run = promisify(execFile);

// Build a private index from HEAD so unrelated staged edits stay in the user's index.
export async function commitWorkerOutput(root: string, tree: string, sid: string, path: string,
  sha256: string, bytes: Buffer, verify: () => void) {
  const branch = 'refs/heads/crucible/chat-' + sid;
  const index = join(tree, '.worker-index-' + randomUUID());
  const git = async (args: string[], isolated = false) => {
    const env = { ...process.env };
    for (const key of ['GIT_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','GIT_COMMON_DIR']) delete env[key];
    if (isolated) env.GIT_INDEX_FILE = index;
    return (await run('git', args, { cwd:tree, env, windowsHide:true, timeout:60000 })).stdout.trim();
  };
  const check = async () => {
    verify();
    const gitDir = await git(['rev-parse','--absolute-git-dir']);
    if (['MERGE_HEAD','CHERRY_PICK_HEAD','REVERT_HEAD','rebase-merge','rebase-apply'].some(name => existsSync(join(gitDir,name)))) throw Error('Git operation in progress');
    if (realpathSync.native(await git(['rev-parse','--show-toplevel'])) !== tree ||
        realpathSync.native(await git(['rev-parse','--path-format=absolute','--git-common-dir'])) !==
          realpathSync.native(join(root,'.git')) ||
        await git(['symbolic-ref','HEAD']) !== branch ||
        await git(['ls-files','--',path]) || await git(['ls-tree','HEAD','--',path])) throw Error('Unexpected worktree');
  };
  await check();
  const head = await git(['rev-parse','HEAD']);
  try {
    await git(['read-tree',head],true);
    await git(['add','--',path],true);
    const blob = ':' + path;
    const size = bytes.length;
    const algorithm = await git(['rev-parse','--show-object-format']);
    const expected = createHash(algorithm).update('blob '+size+'\0').update(bytes).digest('hex');
    const length = Number(await git(['cat-file','-s',blob],true));
    if (length !== size || await git(['rev-parse',blob],true) !== expected) {
      if (length > 256 || await git(['cat-file','blob',blob],true) !==
        ['version https://git-lfs.github.com/spec/v1','oid sha256:'+sha256,'size '+size].join('\n')) throw Error('Unexpected staged content');
    }
    const staged = await git(['rev-parse',blob],true);
    await check();
    if (await git(['rev-parse','HEAD']) !== head) throw Error('HEAD changed');
    verify();
    await git(['commit','-m','assets: save approved worker output '+path,'-m','SHA256 '+sha256],true);
    const commit = await git(['rev-parse','HEAD']);
    if (await git(['symbolic-ref','HEAD']) !== branch ||
        await git(['rev-parse',commit+':'+path]) !== staged ||
        await git(['diff','--name-only',head,commit]) !== path ||
        await git(['ls-files','--',path])) throw Error('Unexpected commit');
    await git(['reset','-q','HEAD','--',path]);
    return commit;
  } finally {
    rmSync(index,{force:true});
  }
}
