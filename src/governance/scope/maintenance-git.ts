import type { Selection } from './maintenance-selection.js';
import { editMaintenanceText, type MaintenanceEdit } from './maintenance-edit.js';
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { assertSafeRelPath, CONFIG_FILE_NAME } from '../../config.js';

export interface MaintenanceTarget { root: string; id: string; base: string; paths: string[]; initialPaths?: string[] }
const limit = 512 * 1024;
const stale = '保守用の作業場所か基準コミットが変わりました。リポジトリを確認してください。';
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const entries = (s: string) => s.split('\0').filter(Boolean);

interface TemporaryObjects { directory: string; alternate: string }

function git(cwd: string, args: string[], index?: string, objects?: TemporaryObjects): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  env['GIT_OPTIONAL_LOCKS'] = '0';
  if (index) env['GIT_INDEX_FILE'] = index;
  if (objects) {
    env['GIT_OBJECT_DIRECTORY'] = objects.directory;
    env['GIT_ALTERNATE_OBJECT_DIRECTORIES'] = JSON.stringify(objects.alternate);
  }
  const result = spawnSync('git', ['--no-replace-objects', '--literal-pathspecs', '-c', 'core.fsmonitor=false', ...args],
    { cwd, env, windowsHide: true, encoding: 'utf8', maxBuffer: 8 << 20, stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.error) throw result.error;
  if (args[0] === 'config' && result.status === 1 && !result.stderr) return '';
  if (result.status !== 0) throw Error(result.stderr.trim() || '保守用の Git 操作に失敗しました。');
  return result.stdout.replace(/\r?\n$/, '');
}

function repository(root: string) {
  const [top, common, admin, hooks, head] = git(root, ['rev-parse', '--path-format=absolute',
    '--show-toplevel', '--git-common-dir', '--absolute-git-dir', '--git-path', 'hooks', 'HEAD']).split(/\r?\n/);
  if (!top || !common || !admin || !hooks || !head || !stat(root)?.isDirectory() ||
      relative(realpathSync.native(top), realpathSync.native(root))) throw Error(stale);
  return { common: realpathSync.native(common), admin, hooks, head };
}

function checkIdle(admin: string) {
  if (['locked', 'index.lock', 'MERGE_HEAD', 'REVERT_HEAD', 'CHERRY_PICK_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_LOG']
    .some(name => stat(join(admin, name)))) throw Error('進行中の Git 操作を確認してください。');
}

function main(root: string) {
  if (git(root, ['branch', '--show-current']) !== 'main') throw Error('main ブランチのルートを開いてください。');
  return repository(root);
}

export function maintenanceHead(root: string): string {
  return main(root).head;
}

// status honors assume-unchanged and skip-worktree, which can otherwise conceal local edits.
function visibleIndex(dir: string) {
  if (entries(git(dir, ['ls-files', '-v', '-z'])).some(line => !line.startsWith('H '))) {
    throw Error('Git の特殊な追跡設定または競合を解消してください。');
  }
}

export function maintenanceBase(root: string): string {
  const { head, admin } = main(root);
  checkIdle(admin);
  visibleIndex(root);
  if (git(root, ['status', '--porcelain', '-uno', '--ignore-submodules=none'])) throw Error('main の追跡ファイルに未コミットの変更があります。');
  return head;
}

function validate(t: MaintenanceTarget) {
  const reserved = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
  const sensitive = /(?:^|[._/-])(?:secrets?|credentials?|id_rsa|id_ed25519|pem|keys?|pfx|p12|tokens?|passwords?)(?:[._/-]|$)/i;
  if (!/^ms_[a-f0-9]{32}$/.test(t.id) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(t.base) ||
      !Array.isArray(t.paths) || !t.paths.length || t.paths.length > 32 ||
      t.paths.some(p => assertSafeRelPath(p) !== p || p.length > 300 || sensitive.test(p) ||
        !/^[\p{L}\p{N}_@+./ -]+$/u.test(p) || p.split('/').some(part =>
          /[. ]$|^ /.test(part) || reserved.test(part) ||
          (part.startsWith('.') && p !== '.gitignore' && !['.github', '.editorconfig'].includes(part)))) ||
      t.paths.some((p, i) => t.paths.some((q, j) => i !== j && (p.toLowerCase() + '/').startsWith(q.toLowerCase() + '/')))) {
    throw Error('保守対象には安全な相対パスで重複しないファイルを 1～32 件指定してください。');
  }
}

// Validate every existing ancestor, including Windows junctions, before creating a new file or worktree.
function checkedPath(root: string, path: string, directory = false) {
  const full = join(root, path);
  let current = root;
  for (const part of path.split('/')) {
    current = join(current, part);
    const s = stat(current);
    if (!s) break;
    if (current !== full || directory ? !s.isDirectory() : !s.isFile() || s.nlink !== 1) {
      throw Error('保守対象にリンクや通常ファイル以外のパスがあります。対象は ' + path);
    }
  }
  return full;
}

export { git as maintenanceGit, checkedPath as checkedMaintenancePath };

function checkAttributes(dir: string, paths: string[]) {
  const attrs = git(dir, ['check-attr', '-z', 'filter', 'ident', 'working-tree-encoding', '--', ...paths]);
  if (attrs.split('\0').some((v, i) => i % 3 === 2 && v !== 'unspecified' && v !== 'unset')) {
    throw Error('特殊な Git 属性を持つファイルは保守対象にできません。');
  }
}

export function checkMain(t: MaintenanceTarget) {
  if (maintenanceBase(t.root) !== t.base) throw Error(stale);
  checkAttributes(t.root, t.paths);
  const tracked = new Set(entries(git(t.root, ['ls-files', '--stage', '-v', '-z', '--', ...t.paths])).map(line => {
    const path = line.slice(line.indexOf('\t') + 1);
    if (!/^H 100(?:644|755) [a-f0-9]+ 0\t/.test(line) || !t.paths.includes(path)) throw Error('追跡中の通常ファイルを正確なパスで指定してください。');
    return path;
  }));
  for (const p of t.paths) {
    if (Boolean(stat(checkedPath(t.root, p))) !== tracked.has(p)) throw Error('main に未追跡の対象があります。対象は ' + p);
  }
}

const sessionPath = (t: MaintenanceTarget) => checkedPath(resolve(t.root), '.crucible-runtime/maintenance/' + t.id, true);
const ownership = (t: MaintenanceTarget) => JSON.stringify([t.id, t.base, t.initialPaths ?? t.paths]);

// Both links must agree. A replacement worktree at the same path, even from this repository, is not ours.
function ownerFile(t: MaintenanceTarget, dir: string) {
  const dotGit = checkedPath(dir, '.git');
  if (!stat(dotGit)) throw Error(stale);
  const { common, admin, head } = repository(dir);
  const registered = checkedPath(common, 'worktrees', true);
  const back = readFileSync(checkedPath(admin, 'gitdir'), 'utf8').trim();
  if (relative(common, repository(t.root).common) || relative(registered, realpathSync.native(dirname(admin))) ||
      !stat(admin)?.isDirectory() || relative(realpathSync.native(dotGit), realpathSync.native(resolve(admin, back))) ||
      head !== t.base || git(dir, ['branch', '--show-current'])) throw Error(stale);
  checkIdle(admin);
  return checkedPath(admin, 'crucible-maintenance');
}

export function maintenanceDirectory(t: MaintenanceTarget): string {
  validate(t);
  const dir = sessionPath(t);
  if (readFileSync(ownerFile(t, dir), 'utf8') !== ownership(t)) throw Error(stale);
  for (const p of t.paths) checkedPath(dir, p);
  return dir;
}

export function createMaintenanceTree(t: MaintenanceTarget): void {
  validate(t);
  checkMain(t);
  const dir = sessionPath(t);
  if (stat(dir)) throw Error('保守用の作業場所が既にあります。');
  mkdirSync(dirname(dir), { recursive: true });
  git(t.root, ['worktree', 'add', '--detach', dir, t.base]);
  try {
    writeFileSync(ownerFile(t, dir), ownership(t), { flag: 'wx' });
    for (const p of t.paths) checkedPath(dir, p);
  } catch (error) {
    // Only remove the clean checkout we just created. Never force removal on this path.
    ownerFile(t, sessionPath(t));
    git(t.root, ['worktree', 'remove', dir]);
    throw error;
  }
}

export function applyMaintenanceEdits(t: MaintenanceTarget, edits: MaintenanceEdit[], selection?: Selection[]): void {
  const dir = maintenanceDirectory(t);
  const pending = new Map<string, string>();
  const scopes = selection?.map(f => ({ ...f, spans: f.spans?.map(span => ({ ...span })) }));
  for (const edit of edits) {
    const { path, find, text } = edit;
    if (!t.paths.includes(path) || typeof find !== 'string' || typeof text !== 'string' || text.includes('\0')) {
      throw Error('編集内容が不正か、承認した保守範囲外です。');
    }
    const file = checkedPath(dir, path);
    const s = stat(file);
    if (s && s.size > limit) throw Error('保守ファイルの上限は 512 KiB です。');
    const before = pending.get(path) ?? (s ? readFileSync(file, 'utf8') : '');
    const choice = scopes?.find(f => f.path === path);
    if (scopes && choice?.role !== 'edit') throw Error('今回の編集対象外です ' + path);
    if (choice?.source !== undefined && !pending.has(path) && choice.source !== before) throw Error('抜粋の対象が変更されました。');
    if (choice?.selector && edit.selector !== choice.selector) throw Error('選択した項目の範囲外です。');
    const after = editMaintenanceText(before, edit, choice?.spans, choice?.section);
    if (/[\0\uFFFD]/.test(before) || Buffer.byteLength(after) > limit) throw Error('対象は 512 KiB 以下の UTF-8 テキストに限ります。');
    pending.set(path, after);
  }
  for (const [path, text] of pending) {
    const file = checkedPath(dir, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text, { flag: stat(file) ? 'w' : 'wx' });
  }
}

function changedPaths(t: MaintenanceTarget, dir: string) {
  visibleIndex(dir);
  const status = ['-c', 'core.untrackedCache=false', 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=none'];
  const paths = entries(git(dir, status)).map(line => {
    const path = line.slice(3);
    if (!t.paths.includes(path)) throw Error('保守範囲外の変更を退避してください。対象は ' + path);
    if (line[0] !== ' ' && line[0] !== '?' && line[1] !== ' ') throw Error('ステージ済みの変更と作業内容が異なります。対象は ' + path);
    if ((stat(checkedPath(dir, path))?.size ?? 0) > limit) throw Error('保守ファイルの上限は 512 KiB です。');
    return path;
  });
  if (new Set(paths).size !== paths.length) throw Error('保守用の Git インデックスと作業内容が一致しません。');
  return paths;
}

function checkedDiff(dir: string, base: string, tree: string, objects?: TemporaryObjects) {
  const diff = git(dir, ['diff', '--binary', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', base, tree, '--'], undefined, objects);
  if (Buffer.byteLength(diff) > limit || /[\0\uFFFD]|^Binary files |^GIT binary patch/m.test(diff)) {
    throw Error('保守差分は 512 KiB 以下の UTF-8 テキストに限ります。');
  }
  return diff;
}

// Even a small change to a single-line config can make the complete patch too large to review.
export function checkMaintenanceConfigEdit(t: MaintenanceTarget, tree: string, edited: string) {
  const dir = maintenanceDirectory(t);
  if (!t.paths.includes(CONFIG_FILE_NAME) || Buffer.byteLength(edited) > limit) throw Error('保守対象と 512 KiB の上限を確認してください。');
  if (git(dir, ['diff', '--cached', '--name-only', '--no-ext-diff', '--', CONFIG_FILE_NAME])) {
    throw Error('専用 Worktree の ' + CONFIG_FILE_NAME + ' をステージから外してから編集してください。');
  }
  const temp = mkdtempSync(join(tmpdir(), 'crucible-trigger-'));
  const index = join(temp, 'index');
  try {
    writeFileSync(join(temp, CONFIG_FILE_NAME), edited, { flag: 'wx' });
    git(dir, ['read-tree', tree], index);
    git(dir, ['--work-tree=' + temp, 'add', '--', CONFIG_FILE_NAME], index);
    checkedDiff(dir, t.base, git(dir, ['write-tree'], index));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function inspectMaintenanceTree(t: MaintenanceTarget, transient = false): { diff: string; files: string[]; tree: string } {
  const dir = maintenanceDirectory(t);
  checkAttributes(dir, t.paths);
  const changed = changedPaths(t, dir);
  // Only stage the validated working contents against the pinned base, never the user's index.
  const temp = mkdtempSync(join(tmpdir(), 'crucible-maintenance-'));
  const index = join(temp, 'index');
  try {
    // A draft capacity query must not add even unreachable blobs to the repository.
    const objects = transient ? {
      directory: join(temp, 'objects'), alternate: join(repository(dir).common, 'objects'),
    } : undefined;
    if (objects) mkdirSync(objects.directory);
    git(dir, ['read-tree', t.base], index, objects);
    if (git(dir, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', ...t.paths], index, objects)) {
      throw Error('Git が無視するファイルは保守対象にできません。');
    }
    if (changed.length) git(dir, ['add', '--all', '--', ...changed], index, objects);
    const tree = git(dir, ['write-tree'], index, objects);
    const compare = ['--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', t.base, tree, '--'];
    const raw = entries(git(dir, ['diff', '--raw', '-z', ...compare], index, objects));
    const files: string[] = [];
    for (let i = 0; i < raw.length; i += 2) {
      const path = raw[i + 1];
      if (!path || !changed.includes(path) || !/^:(?:100644|100755|000000) (?:100644|100755|000000) .+ [AMD]$/.test(raw[i]!)) {
        throw Error('承認した範囲内の通常ファイルだけを変更できます。');
      }
      files.push(path);
    }
    if (files.length !== changed.length) throw Error(stale);
    return { diff: checkedDiff(dir, t.base, tree, objects), files, tree };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function commitMaintenanceTree(t: MaintenanceTarget, tree: string): string {
  validate(t);
  checkMain(t);
  const hooks = repository(t.root).hooks;
  // commit-tree cannot honor commit gates. Repositories with such gates need the native workflow.
  const gates = ['pre-commit', 'prepare-commit-msg', 'commit-msg'];
  if (gates.some(name => stat(join(hooks, name))) ||
      git(t.root, ['config', '--get-regexp', '^hook\\..+\\.event$', '^(' + gates.join('|') + ')$'])) {
    throw Error('コミットフックがあるため、リポジトリの通常の手順で変更してください。');
  }
  const current = inspectMaintenanceTree(t);
  if (tree !== current.tree || !current.files.length) throw Error('保守差分が空か、確認後に変更されています。');
  return git(t.root, ['commit-tree', current.tree, '-p', t.base, '-m', 'Project maintenance (' + t.id + ')']);
}

function detachLinks(directory: string) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink() || (entry.isDirectory() && lstatSync(path).isSymbolicLink())) unlinkSync(path);
    else if (entry.isDirectory()) detachLinks(path);
  }
}

export function removeMaintenanceTree(t: MaintenanceTarget): void {
  const dir = maintenanceDirectory(t);
  changedPaths(t, dir);
  // Git for Windows may walk junctions. Never recurse into shared dependency directories.
  detachLinks(dir);
  git(t.root, ['worktree', 'remove', '--force', dir]);
}
