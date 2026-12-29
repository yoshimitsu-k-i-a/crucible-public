import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  applyMaintenanceEdits, commitMaintenanceTree, createMaintenanceTree, inspectMaintenanceTree,
  maintenanceBase, maintenanceDirectory, maintenanceHead, removeMaintenanceTree, type MaintenanceTarget,
} from '../../../src/governance/scope/maintenance-git.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, {
  cwd, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
}).trim();
const id = 'ms_' + 'a'.repeat(32);
const paths = ['rules.md', 'old.txt', '.github/workflows/check.yml'];
function fixture(): MaintenanceTarget {
  const root = mkdtempSync(join(tmpdir(), 'maintenance-git-'));
  roots.push(root);
  git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'config', 'user.email', 'test@example.invalid');
  git(root, 'config', 'core.autocrlf', 'false');
  git(root, 'config', 'core.hooksPath', join(root, '.git', 'hooks'));
  writeFileSync(join(root, '.gitignore'), '.crucible-runtime/\nnode_modules/\nignored.txt\n');
  writeFileSync(join(root, 'rules.md'), 'abc abc\n');
  writeFileSync(join(root, 'old.txt'), 'old\n');
  writeFileSync(join(root, 'other.txt'), 'untouched\n');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'base');
  writeFileSync(join(root, 'local.txt'), 'untracked');
  return { root, id, base: maintenanceBase(root), paths };
}

it('previews and commits an exact single-parent tree without touching either index or moving HEAD', () => {
  const t = fixture();
  createMaintenanceTree(t);
  const dir = maintenanceDirectory(t);
  expect(inspectMaintenanceTree(t)).toMatchObject({ files: [], diff: '' });
  applyMaintenanceEdits(t, [
    { path: 'rules.md', find: 'abc abc', text: 'new' },
    { path: 'rules.md', find: '', text: 'more\n' },
    { path: '.github/workflows/check.yml', find: '', text: 'name: check\n' },
  ]);
  git(dir, 'add', 'rules.md');
  unlinkSync(join(dir, 'old.txt'));
  const { diff, files, tree } = inspectMaintenanceTree(t);
  expect(files.sort()).toEqual([...paths].sort());
  expect(diff).toContain('+name: check');
  expect(diff).toContain('-old');
  const candidate = commitMaintenanceTree(t, tree);
  expect(git(dir, 'rev-list', '--parents', '-1', candidate)).toBe(candidate + ' ' + t.base);
  expect(git(dir, 'rev-parse', candidate + '^{tree}')).toBe(tree);
  expect(git(dir, 'show', candidate + ':rules.md')).toBe('new\nmore');
  expect(git(dir, 'diff', '--cached', '--name-only')).toBe('rules.md');
  expect(git(dir, 'rev-parse', 'HEAD')).toBe(t.base);
  expect(maintenanceBase(t.root)).toBe(t.base);
  git(t.root, 'merge', '--ff-only', candidate);
  mkdirSync(join(t.root, 'node_modules'));
  const dependency = join(t.root, 'node_modules', 'keep.txt');
  writeFileSync(dependency, 'dependency');
  symlinkSync(join(t.root, 'node_modules'), join(dir, 'node_modules'), 'junction');
  expect(inspectMaintenanceTree(t).tree).toBe(tree);
  removeMaintenanceTree(t);
  expect(existsSync(dir)).toBe(false);
  expect(readFileSync(dependency, 'utf8')).toBe('dependency');
  expect(readFileSync(join(t.root, 'local.txt'), 'utf8')).toBe('untracked');
});

it('allows maintenance edits to the root .gitignore only', () => {
  const t = { ...fixture(), paths: ['.gitignore'] };
  for (const path of ['games/.gitignore', '.gitignore/child', '.gitignore.bak', '.GITIGNORE', '.gitattributes']) {
    expect(() => createMaintenanceTree({ ...t, paths: [path] })).toThrow();
  }
  createMaintenanceTree(t);
  applyMaintenanceEdits(t, [{ path: '.gitignore', find: 'ignored.txt', text: 'games/*/**/assets/shared' }]);
  const { files, diff } = inspectMaintenanceTree(t);
  expect(files).toEqual(['.gitignore']);
  expect(diff).toContain('+games/*/**/assets/shared');
  removeMaintenanceTree(t);
});

it('rejects unsafe paths, aliases, local work and a redirected runtime before checkout', () => {
  const t = fixture();
  for (const p of ['../a', '/a', 'C:/a', 'a\\b', 'foo/**', 'a/.git/config', '.crucible-runtime/x',
    'bad./x', 'prn.txt', 'a:stream', '.env.local', 'secrets.json', 'id_rsa', 'local.txt']) {
    expect(() => createMaintenanceTree({ ...t, paths: [p] })).toThrow();
  }
  expect(() => createMaintenanceTree({ ...t, paths: ['a','A'] })).toThrow();
  expect(() => createMaintenanceTree({ ...t, paths: ['a','A/test'] })).toThrow();
  expect(() => createMaintenanceTree({ ...t, id: '../x' })).toThrow();
  git(t.root, 'add', 'local.txt');
  expect(maintenanceHead(t.root)).toEqual(t.base);
  expect(() => maintenanceBase(t.root)).toThrow();
  git(t.root, 'restore', '--staged', 'local.txt');
  mkdirSync(join(t.root, 'outside'));
  symlinkSync(join(t.root, 'outside'), join(t.root, '.crucible-runtime'), 'junction');
  expect(() => createMaintenanceTree(t)).toThrow();
  expect(existsSync(join(t.root, 'outside', 'maintenance'))).toBe(false);
});

it('validates the whole edit batch and refuses out-of-scope staged, unstaged and untracked changes', () => {
  const t = fixture();
  createMaintenanceTree(t);
  const dir = maintenanceDirectory(t);
  const append = { path: 'rules.md', find: '', text: 'test' };
  for (const edit of [{ ...append, find: 'abc' }, { ...append, path: 'other.txt' }, { ...append, find: 'absent' }]) {
    expect(() => applyMaintenanceEdits(t, [append, edit])).toThrow();
  }
  expect(readFileSync(join(dir, 'rules.md'), 'utf8')).toBe('abc abc\n');
  const file = join(dir, 'outside');
  writeFileSync(file, 'not approved');
  expect(() => inspectMaintenanceTree(t)).toThrow(/保守範囲外/);
  expect(() => removeMaintenanceTree(t)).toThrow(/保守範囲外/);
  unlinkSync(file);
  writeFileSync(join(dir, 'other.txt'), 'modified');
  expect(() => inspectMaintenanceTree(t)).toThrow(/保守範囲外/);
  git(dir, 'add', 'other.txt');
  expect(() => inspectMaintenanceTree(t)).toThrow(/保守範囲外/);
  git(dir, 'restore', '--staged', '--worktree', 'other.txt');
  unlinkSync(join(dir, 'rules.md'));
  linkSync(join(t.root, 'local.txt'), join(dir, 'rules.md'));
  expect(() => applyMaintenanceEdits(t, [append])).toThrow();
  expect(readFileSync(join(t.root, 'local.txt'), 'utf8')).toBe('untracked');
});

it('rejects stale previews, commit hooks and changed working tree identity before removal', () => {
  const t = fixture();
  createMaintenanceTree(t);
  const dir = maintenanceDirectory(t);
  writeFileSync(join(dir, 'rules.md'), 'first');
  const preview = inspectMaintenanceTree(t);
  writeFileSync(join(dir, 'rules.md'), 'second');
  expect(() => commitMaintenanceTree(t, preview.tree)).toThrow(/確認後/);
  const current = inspectMaintenanceTree(t);
  writeFileSync(join(t.root, '.git', 'hooks', 'pre-commit'), '# check');
  expect(() => commitMaintenanceTree(t, current.tree)).toThrow(/フック/);
  expect(() => removeMaintenanceTree({ ...t, paths: ['other.txt'] })).toThrow();
  git(dir, 'switch', '-c', 'unrelated');
  expect(() => removeMaintenanceTree(t)).toThrow();
  git(dir, 'switch', '--detach');
  git(dir, 'commit', '--allow-empty', '--no-verify', '-m', 'unrelated');
  expect(() => removeMaintenanceTree(t)).toThrow();
  expect(readFileSync(join(dir, 'rules.md'), 'utf8')).toBe('second');
});

it('keeps Windows line endings and fails closed on ignored, hidden or binary changes', () => {
  const t = { ...fixture(), paths: [...paths, 'ignored.txt'] };
  createMaintenanceTree(t);
  const dir = maintenanceDirectory(t);
  writeFileSync(join(dir, 'rules.md'), 'alpha\r\nbeta\r\n');
  applyMaintenanceEdits(t, [{ path: 'rules.md', find: 'alpha\nbeta', text: 'one\ntwo' }]);
  expect(readFileSync(join(dir, 'rules.md'), 'utf8')).toBe('one\r\ntwo\r\n');
  writeFileSync(join(dir, 'ignored.txt'), 'private');
  expect(() => inspectMaintenanceTree(t)).toThrow(/無視/);
  unlinkSync(join(dir, 'ignored.txt'));
  git(dir, 'update-index', '--assume-unchanged', 'other.txt');
  writeFileSync(join(dir, 'other.txt'), 'hidden');
  expect(() => inspectMaintenanceTree(t)).toThrow(/追跡設定/);
  git(dir, 'update-index', '--no-assume-unchanged', 'other.txt');
  git(dir, 'restore', 'other.txt');
  writeFileSync(join(dir, 'rules.md'), Buffer.from([0, 1, 2]));
  expect(() => inspectMaintenanceTree(t)).toThrow(/UTF-8/);
});
