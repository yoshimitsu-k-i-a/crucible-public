import { execFile } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';

const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const markers = ['index.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_LOG'];

/** Only the trusted extension host may promote a claimed, independently reviewed commit. */
export async function mergeMaintenance(root: string, base: string, candidate: string, files: string[], valid: () => boolean) {
  const guard = () => {
    if (!valid()) throw Error('Workspace trust, the target or the CLI changed.');
  };
  guard();
  if (!oid.test(base) || !oid.test(candidate) || !files.length || files.length > 32 ||
      files.some(p => p.split('/').some(s => !s || /[\\:*?"<>|\x00-\x1f]|[ .]$/.test(s) || /^\.git$/i.test(s)))) {
    throw Error('Could not verify the approval target.');
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  const git = async (...args: string[]) => {
    guard();
    const { stdout } = await promisify(execFile)('git', ['--no-optional-locks', '--no-replace-objects',
      '--literal-pathspecs', '-c', 'core.fsmonitor=false', ...args], { cwd: root, env, windowsHide: true, maxBuffer: 4 << 20 });
    return stdout.replace(/\r?\n$/, '');
  };
  if (await git('rev-list', '--parents', '-1', candidate) !== candidate + ' ' + base) {
    throw Error('The verified commit does not have the original main revision as its parent.');
  }
  const changed = (await git('diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', base, candidate, '--')).split('\0').filter(Boolean);
  if (changed.length !== files.length || changed.some(f => !files.includes(f))) throw Error('Files do not match the approved list.');
  const attrs = await git('check-attr', '-z', 'filter', 'ident', 'working-tree-encoding', '--', ...files);
  const tracked = (await git('ls-files', '-v', '-z', '--', ...files)).split('\0').filter(Boolean);
  if (attrs.split('\0').some((v, i) => i % 3 === 2 && v !== 'unspecified' && v !== 'unset') ||
      tracked.some(entry => !entry.startsWith('H '))) throw Error('Check for special Git attributes or tracking settings.');
  const entries = await git('ls-tree', '-r', '-z', candidate, '--', ...files);
  if (entries.split('\0').some(e => e && !/^100(?:644|755) blob /.test(e))) throw Error('Only regular files can be applied.');
  const [top, dir, hooks] = (await git('rev-parse', '--path-format=absolute', '--show-toplevel',
    '--absolute-git-dir', '--git-path', 'hooks')).split(/\r?\n/);
  if (!top || !dir || !hooks || !lstatSync(root).isDirectory() || relative(await realpath(root), await realpath(top))) {
    throw Error('Open the repository root.');
  }
  // A fast-forward cannot honor commit hooks. Do not silently bypass those policies.
  const blocked = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'pre-merge-commit', 'reference-transaction', 'post-index-change'];
  const config = await git('config', '--list', '-z');
  if (blocked.some(name => lstatSync(join(hooks, name), { throwIfNoEntry: false })) ||
      config.split('\0').some(entry => /^hook\..+\.event\n/.test(entry) && blocked.includes(entry.split('\n')[1]!))) {
    throw Error('Git hooks are configured. Use the regular repository workflow to apply changes.');
  }
  if (await git('status', '--porcelain', '-uno', '--ignore-submodules=none') ||
      await git('symbolic-ref', 'HEAD') !== 'refs/heads/main' || await git('rev-parse', 'HEAD') !== base ||
      markers.some(marker => lstatSync(join(dir, marker), { throwIfNoEntry: false }))) {
    throw Error('Use the original main revision with no Git operations in progress, staged changes or tracked edits.');
  }
  for (const file of files) {
    let path = root;
    const parts = file.split('/');
    for (const [i, part] of parts.entries()) {
      path = join(path, part);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat) break;
      if (i < parts.length - 1 ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1 || !tracked.includes('H ' + file)) {
        throw Error('Cannot overwrite links or untracked targets. ' + file);
      }
    }
  }
  await git('merge', '--ff-only', '--no-squash', '--no-autostash', '--no-edit', '--no-overwrite-ignore', candidate);
}
