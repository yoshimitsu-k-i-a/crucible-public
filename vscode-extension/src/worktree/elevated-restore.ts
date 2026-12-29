import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';

const limit = 4 << 20;
const changed = 'The approval target changed. Review the latest diff and resubmit.';

function directory(dir: string) {
  if (!fs.lstatSync(dir).isDirectory() || relative(dir, fs.realpathSync.native(dir))) {
    throw Error('Cannot restore files in directories containing links.');
  }
  return dir;
}

function readFile(file: string) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw Error('Only one regular file up to 4 MiB can be restored.');
  return fs.readFileSync(file);
}

function checkedTarget(worktree: string, path: string) {
  const parts = path.split('/');
  if (parts.some(p => !p || /[\\:*?"<>|\x00-\x1f\u202a-\u202e\u2066-\u2069\ufffd]|[ .]$/.test(p)
      || /^(?:\.git|\.crucible-runtime|(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?)$/i.test(p))) {
    throw Error('Invalid restore path.');
  }
  let dir = directory(worktree);
  for (const part of parts.slice(0, -1)) dir = directory(join(dir, part));
  return join(dir, parts.at(-1)!);
}

function snapshot(repoRoot: string, worktree: string, requested?: string) {
  if (!fs.lstatSync(repoRoot).isDirectory()) throw Error('Repository links are not supported.');
  // Git and Node can disagree on the spelling of an 8.3 Windows temp root.
  const root = fs.realpathSync.native(repoRoot);
  const slug = basename(worktree);
  const runtime = directory(join(root, '.crucible-runtime'));
  const cwd = join(directory(join(runtime, 'worktrees')), slug);
  if (!/^chat-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)
      || relative(join(repoRoot, '.crucible-runtime', 'worktrees', slug), worktree)
      || !fs.lstatSync(join(directory(cwd), '.git')).isFile()) throw Error('A dedicated chat worktree is required.');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const git = (...args: string[]) => execFileSync('git', ['--no-optional-locks', '--literal-pathspecs', '--no-replace-objects',
    '-c', 'core.fsmonitor=false', ...args], { cwd, env, timeout: 10_000, windowsHide: true, maxBuffer: limit, stdio: 'pipe' });
  const [top, common, dir] = git('rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir',
    '--absolute-git-dir').toString().trimEnd().split(/\r?\n/);
  if (!top || !common || !dir || relative(cwd, top) || relative(directory(join(root, '.git')), common)
      || relative(directory(join(common, 'worktrees')), resolve(directory(dir), '..'))
      || relative(join(cwd, '.git'), fs.readFileSync(join(dir, 'gitdir'), 'utf8').trimEnd())
      || !fs.lstatSync(join(dir, 'index')).isFile()) throw Error('Could not verify the registered chat worktree.');
  if (['index.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_LOG']
  .some(name => fs.lstatSync(join(dir, name), { throwIfNoEntry: false }))) throw Error('A Git operation is in progress.');

  const status = () => git('status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all').toString().split('\0');
  const rows = status();
  const head = rows.find(row => row.startsWith('# branch.oid '))?.slice(13);
  const files = rows.filter(row => row && !row.startsWith('# '));
  const entry = /^1 \.M N\.\.\. (100644|100755) \1 \1 ([a-f0-9]{40,64}) \2 (.+)$/.exec(files[0] ?? '');
  if (!head || !rows.includes('# branch.head crucible/' + slug) || files.length !== 1 || !entry
      || (requested !== undefined && requested !== entry[3])) throw Error('Use a chat with exactly one modified, unstaged tracked file.');
  const path = entry[3]!;
  const target = checkedTarget(cwd, path);
  const before = readFile(target);
  const attrs = git('check-attr', '-z', 'filter', 'ident', 'working-tree-encoding', '--', path).toString().split('\0');
  if (attrs.some((v, i) => i % 3 === 2 && v !== 'unspecified' && v !== 'unset')) throw Error('Files with special Git attributes are not supported.');
  const after = git('cat-file', '--filters', '--path=' + path, entry[2]!);
  if ([before, after].some(b => b.includes(0) || !Buffer.from(b.toString()).equals(b))) throw Error('Only UTF-8 text can be restored.');
  const eolOnly = !before.equals(after) && before.toString().replaceAll('\r\n', '\n') === after.toString().replaceAll('\r\n', '\n');
  const diff = eolOnly ? 'Only line endings changed.' :
    git('diff', '-R', '--text', '--no-color', '--no-ext-diff', '--no-textconv', '--', path).toString();
  if (!diff || before.equals(after) || !readFile(checkedTarget(cwd, path)).equals(before)) throw Error(changed);
  const fingerprint = createHash('sha256').update(JSON.stringify([cwd, head, entry[0], before.length]))
    .update(before).update(after).digest('hex');
  const current = () => status().join('\0') === rows.join('\0') && readFile(checkedTarget(cwd, path)).equals(before);
  const clean = () => {
    const now = status();
    return now.includes('# branch.oid ' + head) && now.includes('# branch.head crucible/' + slug)
      && now.every(r => !r || r.startsWith('# ')) && readFile(checkedTarget(cwd, path)).equals(after);
  };
  return { preview: { path, head, fingerprint, diff, eolOnly }, runtime, target, before, after, current, clean, cwd };
}

export function previewElevatedRestore(repoRoot: string, worktree: string, path?: string) {
  return snapshot(repoRoot, worktree, path).preview;
}

/** Host-only, after an explicit one-shot approval. Never run a shell command supplied by a worker. */
export function applyElevatedRestore(repoRoot: string, worktree: string, path: string, fingerprint: string) {
  const { preview, runtime, target, before, after, current, clean, cwd } = snapshot(repoRoot, worktree, path);
  if (preview.fingerprint !== fingerprint || !current()) throw Error(changed);
  const backupDir = fs.mkdtempSync(join(directory(runtime), 'restore-'));
  const backupPath = join(backupDir, 'original');
  const replacement = join(backupDir, 'replacement');
  fs.writeFileSync(replacement, after, { flag: 'wx', mode: fs.lstatSync(target).mode & 0o777 });
  if (!readFile(checkedTarget(cwd, path)).equals(before)) throw Error(changed);
  // Move aside first, then publish without overwriting a concurrent editor's new file.
  fs.renameSync(target, backupPath);
  try {
    if (!readFile(backupPath).equals(before) || !readFile(replacement).equals(after)) throw Error(changed);
    fs.linkSync(replacement, checkedTarget(cwd, path));
    fs.unlinkSync(replacement);
    if (!clean()) throw Error('Could not verify Git status after restoration.');
    return { backupPath, path };
  } catch (error) {
    // Never overwrite a new file, even when recovering from an interrupted restore.
    try { fs.copyFileSync(backupPath, checkedTarget(cwd, path), fs.constants.COPYFILE_EXCL); } catch { /* preserve backup */ }
    throw Error(String(error) + ' Original file backup: ' + backupPath);
  }
}
