import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { ensureChatWorktree, syncChatWorktreeFromMain } from '../../../src/execution/worktree/chat-worktree.js';
import { resolveOrCreateActiveBatchForChat } from '../../../src/orchestration/integration/integration-batch.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function fixture() {
  const repoRoot = mkdtempSync(join(tmpdir(), 'quality-sync-'));
  roots.push(repoRoot);
  const sessionId = 's-one';
  git(repoRoot, 'init', '-b', 'main');
  git(repoRoot, 'config', 'user.name', 'Test');
  git(repoRoot, 'config', 'user.email', 'test@example.org');
  git(repoRoot, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(repoRoot, '.gitignore'), '.crucible-runtime/\nESSENTIAL.md\ndocs\n');
  git(repoRoot, 'add', '.gitignore');
  git(repoRoot, 'commit', '-m', 'initial');
  const expectedCleanHead = git(repoRoot, 'rev-parse', 'HEAD');
  const { worktreePath: wt } = await ensureChatWorktree({ repoRoot, sessionId });
  writeFileSync(join(repoRoot, 'ESSENTIAL.md'), 'approved');
  mkdirSync(join(repoRoot, 'docs'));
  writeFileSync(join(repoRoot, 'docs', 'quality.md'), 'criteria');
  git(repoRoot, 'add', '-f', 'ESSENTIAL.md', 'docs/quality.md');
  git(repoRoot, 'commit', '-m', 'intent');
  const baseRef = git(repoRoot, 'rev-parse', 'HEAD');
  return { wt, params: { repoRoot, sessionId, expectedCleanHead, baseRef } };
}

it('only fast-forwards the clean original chat to the approved direct child on main', async () => {
  const { wt, params } = await fixture();
  for (const change of [{ expectedCleanHead: params.expectedCleanHead.slice(0, 12) }, { baseRef: 'main' }]) {
    await expect(syncChatWorktreeFromMain({ ...params, ...change })).rejects.toThrow();
  }
  expect(git(wt, 'rev-parse', 'HEAD')).toBe(params.expectedCleanHead);
  expect(await syncChatWorktreeFromMain(params)).toMatchObject({ ok: true, synced: true, status: { dirtyCount: 0, behindMainCount: 0 } });
  expect(git(wt, 'rev-parse', 'HEAD')).toBe(params.baseRef);
  expect(readFileSync(join(wt, 'ESSENTIAL.md'), 'utf8')).toBe('approved');
});

it.each(['dirty', 'ahead', 'wrong branch', 'integration', 'ignored draft', 'new main', 'junction', 'linked docs'])(
  'leaves chat files and commits intact on %s', async reason => {
    const { wt, params } = await fixture();
    const { repoRoot, sessionId } = params;
    if (reason === 'dirty') writeFileSync(join(wt, 'draft.txt'), 'keep');
    if (reason === 'ahead') git(wt, 'commit', '--allow-empty', '-m', 'own work');
    if (reason === 'wrong branch') git(wt, 'switch', '-c', 'unrelated');
    if (reason === 'integration') resolveOrCreateActiveBatchForChat(repoRoot, sessionId);
    if (reason === 'ignored draft') writeFileSync(join(wt, 'ESSENTIAL.md'), 'keep');
    if (reason === 'new main') git(repoRoot, 'commit', '--allow-empty', '-m', 'newer');
    if (reason === 'junction') {
      params.sessionId = 'alias';
      symlinkSync(wt, join(wt, '..', 'chat-alias'), process.platform === 'win32' ? 'junction' : 'dir');
    }
    if (reason === 'linked docs') {
      mkdirSync(join(repoRoot, 'outside'));
      symlinkSync(join(repoRoot, 'outside'), join(wt, 'docs'), process.platform === 'win32' ? 'junction' : 'dir');
    }
    const previous = git(wt, 'rev-parse', 'HEAD');
    await expect(syncChatWorktreeFromMain(params)).rejects.toThrow();
    expect(git(wt, 'rev-parse', 'HEAD')).toBe(previous);
    expect(git(wt, 'stash', 'list')).toBe('');
    if (reason === 'dirty') expect(readFileSync(join(wt, 'draft.txt'), 'utf8')).toBe('keep');
    if (reason === 'ignored draft') expect(readFileSync(join(wt, 'ESSENTIAL.md'), 'utf8')).toBe('keep');
    if (reason === 'linked docs') expect(existsSync(join(repoRoot, 'outside', 'quality.md'))).toBe(false);
  },
);
