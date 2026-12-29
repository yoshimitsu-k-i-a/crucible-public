import * as fs from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, expect, it } from 'vitest';
import { runGit } from '../../../src/execution/worktree/git-client.js';
import { previewElevatedRestore, applyElevatedRestore } from '../../../vscode-extension/src/worktree/elevated-restore.js';
import { cleanupTempDirs, createCachedGitRepoFactory } from '../../helpers/git-repo-fixture.js';

const path = 'games/project.godot';
const initial = 'one\ntwo\n';
const factory = createCachedGitRepoFactory({
  prefix: 'crucible-restore-', userName: 'test', userEmail: 'test@example.org',
  populate(root) {
    fs.mkdirSync(join(root, 'games'));
    fs.writeFileSync(join(root, '.gitattributes'), '*.godot -text\n');
    fs.writeFileSync(join(root, '.gitignore'), '.crucible-runtime/\n');
    fs.writeFileSync(join(root, path), initial);
  },
});
let root: string, cwd: string, file: string;
beforeEach(async () => {
  root = await factory.cloneRepo({ linkNodeModules: false });
  cwd = join(root, '.crucible-runtime', 'worktrees', 'chat-s-a');
  await runGit(root, ['worktree', 'add', '-b', 'crucible/chat-s-a', cwd]);
  file = join(cwd, path);
  fs.writeFileSync(file, 'edited\n');
});
afterEach(() => cleanupTempDirs([root]));
afterAll(() => factory.dispose());

it('restores exactly the previewed file once with byte-exact backup and leaves main alone', async () => {
  const preview = previewElevatedRestore(root, cwd);
  expect(preview.path).toBe(path);
  expect(preview.diff).toContain('-edited');
  expect(fs.readFileSync(file, 'utf8')).toBe('edited\n');
  fs.writeFileSync(join(root, path), 'main edit');
  const result = applyElevatedRestore(root, cwd, path, preview.fingerprint);
  expect(fs.readFileSync(result.backupPath, 'utf8')).toBe('edited\n');
  expect(fs.readFileSync(file, 'utf8')).toBe(initial);
  expect(fs.readFileSync(join(root, path), 'utf8')).toBe('main edit');
  expect(await runGit(cwd, ['status', '--porcelain'])).toBe('');
  expect(() => applyElevatedRestore(root, cwd, path, preview.fingerprint)).toThrow();
});

it('reports mixed line endings and refuses intervening byte changes even if only EOLs differ', () => {
  fs.writeFileSync(file, 'one\r\ntwo\n');
  const preview = previewElevatedRestore(root, cwd);
  expect(preview.eolOnly).toBe(true);
  fs.writeFileSync(file, 'one\ntwo\r\n');
  expect(() => applyElevatedRestore(root, cwd, path, preview.fingerprint)).toThrow();
  expect(fs.readFileSync(file, 'utf8')).toBe('one\ntwo\r\n');
});

it('restores checkout bytes even if Git normalizes away the displayed diff', async () => {
  fs.writeFileSync(join(cwd, '.gitattributes'), '*.godot text eol=lf\n');
  await runGit(cwd, ['add', '.gitattributes']);
  await runGit(cwd, ['commit', '-m', 'normalize']);
  fs.writeFileSync(file, 'one\r\ntwo\n');
  expect(await runGit(cwd, ['diff', '--', path])).toBe('');
  const preview = previewElevatedRestore(root, cwd);
  expect(preview.eolOnly).toBe(true);
  const result = applyElevatedRestore(root, cwd, path, preview.fingerprint);
  expect(fs.readFileSync(result.backupPath, 'utf8')).toBe('one\r\ntwo\n');
  expect(fs.readFileSync(file, 'utf8')).toBe(initial);
});

it('rejects changed HEAD, staged, additional, or misdirected targets', async () => {
  const { fingerprint } = previewElevatedRestore(root, cwd);
  for (const other of ['../' + path, ':(glob)**', join(cwd, path)]) {
    expect(() => previewElevatedRestore(root, cwd, other)).toThrow();
  }
  expect(() => previewElevatedRestore(root, root)).toThrow();
  await runGit(cwd, ['commit', '--allow-empty', '-m', 'move HEAD']);
  expect(() => applyElevatedRestore(root, cwd, path, fingerprint)).toThrow();
  fs.writeFileSync(join(cwd, 'untracked'), 'new');
  expect(() => previewElevatedRestore(root, cwd)).toThrow();
  fs.unlinkSync(join(cwd, 'untracked'));
  await runGit(cwd, ['add', path]);
  fs.writeFileSync(file, 'second\n');
  expect(() => previewElevatedRestore(root, cwd)).toThrow();
  expect(fs.readFileSync(file, 'utf8')).toBe('second\n');
});

it('rejects hard links and directory junctions before replacement', () => {
  const { fingerprint } = previewElevatedRestore(root, cwd);
  const alias = join(root, 'alias');
  fs.linkSync(file, alias);
  expect(() => applyElevatedRestore(root, cwd, path, fingerprint)).toThrow();
  fs.unlinkSync(alias);
  fs.renameSync(join(cwd, 'games'), join(root, 'outside'));
  fs.symlinkSync(join(root, 'outside'), join(cwd, 'games'), 'junction');
  expect(() => applyElevatedRestore(root, cwd, path, fingerprint)).toThrow();
  expect(fs.readFileSync(join(root, 'outside', 'project.godot'), 'utf8')).toBe('edited\n');
});
