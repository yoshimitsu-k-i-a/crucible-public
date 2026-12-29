import { expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { prepareQualityChange, type QualityPlan } from '../../../vscode-extension/src/quality/quality-change-git.js';

function project() {
  const dir = resolve(tmpdir());
  const root = mkdtempSync(join(dir, 'crucible-quality-test-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' }).trim();
  const write = (name: string, data: string) => writeFileSync(join(root, name), data);
  const read = (name: string) => readFileSync(join(root, name), 'utf8');
  git('init', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.org');
  git('config', 'core.autocrlf', 'true');
  write('ESSENTIAL.md', '目的\r\n');
  write('other', 'base\r\n');
  git('add', 'ESSENTIAL.md', 'other');
  git('commit', '-m', 'base');
  const plan: QualityPlan = {
    id: 'qc_' + 'a'.repeat(32), digest: 'b'.repeat(64), head: git('rev-parse', 'HEAD'), summary: '目的と評価基準の更新',
    sessionId: 's-test', commands: [],
    files: [
      { path: 'ESSENTIAL.md', before: read('ESSENTIAL.md'), after: '改訂\r\n' },
      { path: 'documents/rubrics/art.md', before: null, after: '評価\r\n' },
    ],
  };
  const cleanup = () => { if (dirname(root) === dir) rmSync(root, { recursive: true, force: true }); };
  return { root, git, write, read, plan, cleanup };
}

it('previews without changing Git state and promotes exactly one approved change over unrelated edits', async () => {
  const { root, git, write, read, plan, cleanup } = project();
  try {
    write('other', '作業中\r\n');
    const before = git('count-objects');
    const preview = await prepareQualityChange(root, plan, () => true);
    try {
      expect(preview.diff).toContain('+改訂');
      expect(preview.diff).toContain('+評価');
      expect(preview.diff).not.toContain('作業中');
      expect(git('count-objects')).toBe(before);
      expect(git('status', '--short')).toBe('M other');
      plan.files[0]!.after = '別の変更';
      const sha = await preview.apply();
      expect(git('rev-parse', 'HEAD')).toBe(sha);
      expect(git('log', '-1', '--format=%B')).toContain(`Crucible-Quality: ${plan.id} ${plan.digest}`);
      expect(git('diff', '--name-only', plan.head, sha).split('\n')).toEqual(['ESSENTIAL.md', 'documents/rubrics/art.md']);
      expect(read('ESSENTIAL.md')).toBe('改訂\r\n');
      expect(read('documents/rubrics/art.md')).toBe('評価\r\n');
      expect(read('other')).toBe('作業中\r\n');
      expect(git('status', '--short')).toBe('M other');
      await expect(preview.apply()).rejects.toThrow();
    } finally { await preview.dispose(); }
  } finally { cleanup(); }
});

it('rejects an out-of-scope change, uncommitted targets, staging or an unresolved Git operation', async () => {
  const { root, git, write, plan, cleanup } = project();
  try {
    const open = () => prepareQualityChange(root, plan, () => true);
    for (const path of ['../../../ESSENTIAL.md', 'docs/ontology/../test.md', 'docs/rubrics/aux.md', 'crucible.config.json', 'other']) {
      await expect(prepareQualityChange(root, { ...plan, files: [{ path, before: null, after: 'edit' }] }, () => true)).rejects.toThrow();
    }
    git('config', 'core.hooksPath', 'custom');
    mkdirSync(join(root, 'custom'));
    write('custom/pre-commit', '#!/bin/sh\nexit 1\n');
    await expect(open()).rejects.toThrow(/hooks/);
    git('config', '--unset', 'core.hooksPath');
    git('config', 'hook.audit.event', 'commit-msg');
    await expect(open()).rejects.toThrow(/hooks/);
    git('config', '--unset', 'hook.audit.event');
    write('ESSENTIAL.md', 'dirty');
    plan.files[0]!.before = 'dirty';
    await expect(open()).rejects.toThrow();
    git('add', 'ESSENTIAL.md');
    await expect(open()).rejects.toThrow(/staged/);
    git('restore', '--staged', 'ESSENTIAL.md');
    write('.git/MERGE_HEAD', plan.head + '\n');
    await expect(open()).rejects.toThrow(/Git/);
    expect(git('rev-parse', 'HEAD')).toBe(plan.head);
  } finally { cleanup(); }
});

it.each(['cancel', 'session', 'modified', 'created', 'junction', 'hardlink', 'branch', 'head'])(
  'leaves project files alone if the approved preview is no longer valid (%s)', async change => {
    const { root, git, write, read, plan, cleanup } = project();
    try {
      let valid = true;
      const preview = await prepareQualityChange(root, plan, () => valid);
      try {
        if (change === 'cancel') await preview.dispose();
        if (change === 'session') valid = false;
        if (change === 'modified') write('ESSENTIAL.md', 'user');
        if (change === 'created') {
          mkdirSync(join(root, 'documents/rubrics'), { recursive: true });
          write('documents/rubrics/art.md', 'user');
        }
        if (change === 'junction') {
          mkdirSync(join(root, 'otherdir'));
          symlinkSync(join(root, 'otherdir'), join(root, 'documents'), 'junction');
        }
        if (change === 'hardlink') linkSync(join(root, 'ESSENTIAL.md'), join(root, 'second.md'));
        if (change === 'branch') git('switch', '-q', '-c', 'other');
        if (change === 'head') git('commit', '--allow-empty', '-m', 'race');
        const head = git('rev-parse', 'HEAD');
        await expect(preview.apply()).rejects.toThrow();
        expect(git('rev-parse', 'HEAD')).toBe(head);
        expect(read('ESSENTIAL.md')).toBe(change === 'modified' ? 'user' : '目的\r\n');
        if (change === 'created') expect(read('documents/rubrics/art.md')).toBe('user');
      } finally { await preview.dispose(); }
    } finally { cleanup(); }
  },
);
