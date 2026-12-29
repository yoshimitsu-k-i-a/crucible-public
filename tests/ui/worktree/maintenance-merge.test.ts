import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { mergeMaintenance } from '../../../vscode-extension/src/worktree/maintenance-merge.js';

it('fast-forwards only a clean, trusted main to the reviewed one-commit change', async () => {
  const temp = resolve(tmpdir());
  const root = mkdtempSync(join(temp, 'crucible-maintenance-ui-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' }).trim();
  const write = (path: string, text: string) => writeFileSync(join(root, path), text);
  try {
    git('init', '-b', 'main');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.org');
    write('policy.md', 'base');
    write('other', 'base');
    git('add', 'policy.md', 'other');
    git('commit', '-m', 'base');
    const base = git('rev-parse', 'HEAD');
    write('policy.md', 'proposed');
    write('new.md', 'additional');
    git('add', 'policy.md', 'new.md');
    const sha = git('commit-tree', git('write-tree'), '-p', base, '-m', 'maintenance');
    git('restore', '--source=HEAD', '--staged', '--worktree', '--', 'policy.md', 'new.md');
    const apply = (valid = true) => mergeMaintenance(root, base, sha, ['policy.md', 'new.md'], () => valid);
    await expect(apply(false)).rejects.toThrow();
    await expect(mergeMaintenance(root, base, sha, ['policy.md'], () => true)).rejects.toThrow();
    git('config', 'hook.audit.event', 'pre-commit');
    await expect(apply()).rejects.toThrow(/hooks/);
    git('config', '--unset', 'hook.audit.event');
    write('other', 'unrelated');
    await expect(apply()).rejects.toThrow();
    git('add', 'other');
    await expect(apply()).rejects.toThrow();
    expect(git('rev-parse', 'HEAD')).toBe(base);
    git('restore', '--source=HEAD', '--staged', '--worktree', '--', 'other');
    await apply();
    expect(git('rev-parse', 'HEAD')).toBe(sha);
    expect(git('status', '--porcelain')).toBe('');
  } finally {
    if (dirname(root) === temp) rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
