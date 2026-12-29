import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, afterEach, expect, it } from 'vitest';
import { renderStorage, storageInventory } from '../../src/cli/storage.js';
import { runGit } from '../../src/execution/worktree/git-client.js';
import { cleanupTempDirs, createCachedGitRepoFactory } from '../helpers/git-repo-fixture.js';

const fixture = createCachedGitRepoFactory({
  prefix: 'storage-', userName: 'Test', userEmail: 'test@example.com',
  populate(root) { fs.writeFileSync(path.join(root, '.gitignore'), '.crucible-runtime/\ncache/\n'); },
});
const dirs: string[] = [];
afterEach(() => cleanupTempDirs(dirs));
afterAll(() => fixture.dispose());

async function checkout() {
  const root = fs.realpathSync.native(await fixture.cloneRepo({ linkNodeModules: false }));
  dirs.push(root);
  return root;
}

it('reports external checkouts and their primary branch without modifying registration or creating runtime data', async () => {
  const root = await checkout(), external = root + ' external';
  dirs.push(external);
  await runGit(root, ['worktree', 'add', '-b', 'topic', external]);
  await runGit(root, ['branch', '--set-upstream-to=topic', 'main']);
  fs.writeFileSync(path.join(root, 'new.txt'), 'primary');
  expect(storageInventory(external)).toMatchObject({
    primary: { branch: 'main', status: 'dirty', ahead: 0, behind: 0 },
    entries: [{ path: external, kind: 'external', state: 'clean-merged' }],
  });
  await runGit(root, ['worktree', 'lock', external]);
  expect(storageInventory(root).entries[0]).toMatchObject({ state: 'protected', reason: 'locked' });
  await runGit(root, ['worktree', 'unlock', external]);
  await runGit(external, ['commit', '--allow-empty', '-m', 'change']);
  await runGit(root, ['commit', '--allow-empty', '-m', 'separate']);
  const human = renderStorage(storageInventory(external));
  expect(human).toMatch(/dirty.+diverged/);
  expect(human).toContain('unmerged');
  fs.writeFileSync(path.join(external, 'new.txt'), 'unsaved');
  expect(storageInventory(root).entries[0]).toMatchObject({ reason: 'dirty', state: 'protected' });
  fs.renameSync(external, external + '-moved');
  dirs.push(external + '-moved');
  expect(storageInventory(root).entries[0]).toMatchObject({ reason: 'missing', state: 'unknown' });
  fs.mkdirSync(external);
  fs.writeFileSync(path.join(external, 'replacement'), 'private');
  expect(storageInventory(root).entries[0]).toMatchObject({ state: 'unknown', bytes: 0 });
  expect(fs.existsSync(path.join(root, '.crucible-runtime'))).toBe(false);
});

it('counts experiment files once, skips junctions and protects ignored assets', async () => {
  const root = await checkout(), runtime = path.join(root, '.crucible-runtime');
  const tree = path.join(runtime, 'worktrees', 'nested');
  await runGit(root, ['worktree', 'add', '--detach', tree]);
  const evidence = path.join(runtime, 'evidence', 'capture');
  const scratch = path.join(runtime, 'phase42i');
  fs.mkdirSync(evidence, { recursive: true });
  fs.mkdirSync(scratch);
  fs.writeFileSync(path.join(evidence, 'photo'), 'test');
  fs.writeFileSync(path.join(scratch, 'logs'), 'abcdef');
  fs.symlinkSync(root, path.join(evidence, 'cycle'), 'junction');
  fs.mkdirSync(path.join(tree, 'cache'));
  fs.writeFileSync(path.join(tree, 'cache', 'ignored'), 'keep');
  const report = storageInventory(root);
  expect(report.entries).toHaveLength(3);
  expect(report.entries).toContainEqual(expect.objectContaining({ path: evidence, bytes: 4, linksSkipped: 1 }));
  expect(report.entries).toContainEqual(expect.objectContaining({ path: scratch, bytes: 6, state: 'unknown' }));
  const wt = report.entries.find(e => e.path === tree)!;
  expect(wt).toMatchObject({ kind: 'worktree', reason: 'ignored-files', state: 'protected' });
  expect(report.totalBytes).toBe(wt.bytes + 10);
});

it('does not inventory a linked runtime root or a replaced worktree parent', async () => {
  const root = await checkout(), other = await checkout(), parent = root + '-parent';
  dirs.push(parent);
  const external = path.join(parent, 'checkout');
  await runGit(root, ['worktree', 'add', '--detach', external]);
  fs.renameSync(parent, parent + '-old');
  dirs.push(parent + '-old');
  fs.symlinkSync(parent + '-old', parent, 'junction');
  fs.symlinkSync(other, path.join(root, '.crucible-runtime'), 'junction');
  try {
    const report = storageInventory(root);
    expect(report.totalBytes).toBe(0);
    expect(report.entries.find(e => e.path === external)).toMatchObject({ state: 'unknown', reason: 'unverified' });
    expect(report.entries.find(e => e.kind === 'runtime')?.linksSkipped).toBe(1);
  } finally { fs.unlinkSync(parent); }
});
