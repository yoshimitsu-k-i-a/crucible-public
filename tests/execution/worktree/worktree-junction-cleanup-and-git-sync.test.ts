import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../../../src/config.js';
import { buildDashboardHealthSnapshot } from '../../../src/observability/health/dashboard-health.js';
import { buildOverviewData, renderOverviewMarkdown, writeTaskStatus } from '../../../src/infrastructure/database/state-snapshot.js';
import {
  listRegisteredWorktreeSlugs as listRegisteredWorktreeSlugsDirect,
  parseRegisteredWorktreeSlugs as parseRegisteredWorktreeSlugsDirect,
} from '../../../src/execution/worktree/worktree-discovery.js';
import { listRegisteredWorktreeSlugs, parseRegisteredWorktreeSlugs, removeWorktreeSafely } from '../../../src/execution/worktree/worktree.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'crucible-wt-sync-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function detachLinksBeforeRm(dir: string): void {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    let isLink = entry.isSymbolicLink();
    if (!isLink && !entry.isFile()) { try { isLink = fs.lstatSync(full).isSymbolicLink(); } catch { continue; } }
    if (isLink) { try { fs.unlinkSync(full); } catch { try { fs.rmdirSync(full); } catch { /* ignore */ } } }
    else if (entry.isDirectory()) detachLinksBeforeRm(full);
  }
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function initRepo(files: Record<string, string> = {}): string {
  const root = makeTempDir();
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.name', 'Tester']);
  git(root, ['config', 'user.email', 'tester@crucible.local']);
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'index.ts'), 'export const ok = true;\n', 'utf8');
  fs.writeFileSync(path.join(root, 'crucible.config.json'), JSON.stringify(DEFAULT_CONFIG, null, 2), 'utf8');
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body, 'utf8');
  }
  git(root, ['add', '-A']);
  git(root, ['commit', '-m', 'init']);
  return root;
}

function addRegisteredWt(root: string, slug: string): string {
  const wt = path.join(root, '.crucible-runtime', 'worktrees', slug);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git(root, ['worktree', 'add', '--detach', wt, 'HEAD']);
  return wt;
}

function linkJunction(target: string, linkPath: string): void {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    detachLinksBeforeRm(dir);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('worktree junction cleanup & git worktree registry sync', () => {
  it('removeWorktreeSafely cleans junctions on real git remove, exit-0 remnants, and git errors without touching target files', async () => {
    const externalTarget = makeTempDir('crucible-junc-target-');
    fs.writeFileSync(path.join(externalTarget, 'precious.txt'), 'KEEP_ME', 'utf8');

    const root = initRepo({
      'crucible.config.json': JSON.stringify({
        ...DEFAULT_CONFIG,
        worktree: { junctions: [{ link: 'cfg/link', target: 'shared-cache' }] },
      }),
      'shared-cache/item.txt': 'SHARED_KEEP',
    });

    // 1. Real git worktree with configured + nested unconfigured junctions
    const realWt = addRegisteredWt(root, 'real-wt');
    linkJunction(path.join(root, 'shared-cache'), path.join(realWt, 'cfg', 'link'));
    linkJunction(externalTarget, path.join(realWt, 'nested', 'deep', 'link'));
    await removeWorktreeSafely(root, realWt);
    expect(fs.existsSync(realWt)).toBe(false);
    expect(listRegisteredWorktreeSlugs(root)).toEqual([]);
    expect(fs.readFileSync(path.join(externalTarget, 'precious.txt'), 'utf8')).toBe('KEEP_ME');
    expect(fs.readFileSync(path.join(root, 'shared-cache', 'item.txt'), 'utf8')).toBe('SHARED_KEEP');

    // 2. Exit-0 remnant and 3. git error fallback
    for (const mode of ['exit-0-remnant', 'git-throws'] as const) {
      const wt = path.join(root, '.crucible-runtime', 'worktrees', mode);
      fs.mkdirSync(path.join(wt, 'sub'), { recursive: true });
      fs.writeFileSync(path.join(wt, 'sub', 'file.txt'), 'wt-only', 'utf8');
      linkJunction(externalTarget, path.join(wt, 'sub', 'junc'));

      const calls: string[][] = [];
      await removeWorktreeSafely(root, wt, {
        runGitFn: async (_cwd, args) => {
          calls.push(args);
          if (mode === 'git-throws' && args[1] === 'remove') throw new Error('simulated failure');
          return '';
        },
      });
      expect(fs.existsSync(wt)).toBe(false);
      expect(calls.some((a) => a[0] === 'worktree' && a[1] === 'remove')).toBe(true);
      expect(calls.some((a) => a[0] === 'worktree' && a[1] === 'prune')).toBe(true);
      expect(fs.readFileSync(path.join(externalTarget, 'precious.txt'), 'utf8')).toBe('KEEP_ME');
    }
  });

  it.each([
    {
      name: 'normalizes Windows drive-letter case, backslashes, CRLF, and trailing slashes',
      platform: 'win32' as const,
      repoRoot: 'C:\\Sandbox\\Crucible',
      porcelain: [
        'worktree c:/Sandbox/crucible',
        'HEAD 1111111',
        '',
        'worktree c:\\Sandbox\\crucible\\.crucible-runtime\\worktrees\\beta-task\\',
        'worktree C:/Sandbox/Crucible/.crucible-runtime/worktrees/alpha-task',
        'worktree C:/Sandbox/Crucible/.crucible-runtime/worktrees/alpha-task',
        'worktree C:/Sandbox/Crucible/.crucible-runtime/worktrees/BadUpper',
        'worktree C:/Sandbox/Crucible/.crucible-runtime/worktrees/nested/sub',
        'worktree D:/OtherRepo/.crucible-runtime/worktrees/foreign-wt',
      ].join('\r\n'),
      expected: ['alpha-task', 'beta-task'],
    },
    {
      name: 'preserves case sensitivity on POSIX platforms',
      platform: 'linux' as const,
      repoRoot: '/srv/Crucible',
      porcelain: [
        'worktree /srv/crucible/.crucible-runtime/worktrees/wrong-case',
        'worktree /srv/Crucible/.crucible-runtime/worktrees/valid-posix',
      ].join('\n'),
      expected: ['valid-posix'],
    },
  ])('parseRegisteredWorktreeSlugs: $name', ({ platform, repoRoot, porcelain, expected }) => {
    expect(parseRegisteredWorktreeSlugs(porcelain, repoRoot, platform)).toEqual(expected);
  });

  it('listRegisteredWorktreeSlugs returns only registered slugs and fails open on non-git dirs', () => {
    expect(parseRegisteredWorktreeSlugs).toBe(parseRegisteredWorktreeSlugsDirect);
    expect(listRegisteredWorktreeSlugs).toBe(listRegisteredWorktreeSlugsDirect);
    const nonGit = makeTempDir('crucible-nongit-');
    fs.mkdirSync(path.join(nonGit, '.crucible-runtime', 'worktrees', 'orphan-dir'), { recursive: true });
    expect(listRegisteredWorktreeSlugs(nonGit)).toEqual([]);

    const root = initRepo();
    addRegisteredWt(root, 'active-wt');
    fs.mkdirSync(path.join(root, '.crucible-runtime', 'worktrees', 'unregistered-wt'), { recursive: true });
    expect(listRegisteredWorktreeSlugs(root)).toEqual(['active-wt']);
  });

  it('syncs overview.md with registered git worktrees only', () => {
    const root = initRepo({
      'specs/active-wt.md': '# Active\n',
      'specs/remnant-wt.md': '# Remnant\n',
      'docs/trials/remnant-wt.json': JSON.stringify({
        schemaVersion: 'crucible-task-review-v1', slug: 'remnant-wt', specPath: 'specs/remnant-wt.md', baseRef: 'main',
        baseCommitSha: '111', candidateCommitSha: '222', mergedCommitSha: null, mode: 'both',
        deterministicPassed: true, overallRecommendation: 'APPROVE', canMerge: true, postMergeRegression: false,
        pendingEvaluators: [], evaluatorResults: [], createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
      }),
    });
    addRegisteredWt(root, 'active-wt');
    fs.mkdirSync(path.join(root, '.crucible-runtime', 'worktrees', 'remnant-wt'), { recursive: true });
    writeTaskStatus(root, {
      slug: 'active-wt', phase: 'WORKER_RUNNING', headSha: 'aaa1111', verifiedSha: null,
      verifyPassed: null, verifyAttempts: 0, note: 'Registered', updatedAt: '2026-12-07T00:00:00.000Z',
    });

    expect(buildOverviewData(root).activeTasks.map((t) => t.slug)).toEqual(['active-wt']);
    expect(buildOverviewData(root, { excludeWorktrees: ['active-wt'] }).activeTasks).toEqual([]);
    const ovMd = renderOverviewMarkdown(root);
    expect(ovMd).toContain('active-wt');
    expect(ovMd).not.toContain('remnant-wt');
  });

  it('flags unregistered remnant directories as runtime-orphan-worktrees while keeping clean registered worktrees ok', () => {
    const cleanRoot = initRepo();
    addRegisteredWt(cleanRoot, 'clean-wt');
    writeTaskStatus(cleanRoot, {
      slug: 'clean-wt', phase: 'WORKER_RUNNING', headSha: null, verifiedSha: null,
      verifyPassed: null, verifyAttempts: 0, note: 'Working', updatedAt: '2026-12-07T03:30:00.000Z',
    });
    const cleanSnap = buildDashboardHealthSnapshot(cleanRoot, { config: DEFAULT_CONFIG, nowMs: Date.parse('2026-12-07T04:00:00.000Z') });
    expect(cleanSnap.runtimeHygiene.worktrees).toEqual({ activeCount: 1, orphanCount: 0, orphanSlugs: [] });
    expect(cleanSnap.findings.some((f) => f.id === 'runtime-orphan-worktrees')).toBe(false);

    const root = initRepo({
      'docs/trials/unregistered-remnant.json': JSON.stringify({
        schemaVersion: 'crucible-task-review-v1', slug: 'unregistered-remnant', specPath: 'specs/unregistered-remnant.md', baseRef: 'main',
        baseCommitSha: '111', candidateCommitSha: '222', mergedCommitSha: null, mode: 'both',
        deterministicPassed: false, overallRecommendation: 'FIX', canMerge: false, postMergeRegression: false,
        pendingEvaluators: [], evaluatorResults: [], createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
      }),
    });
    addRegisteredWt(root, 'registered-active');
    addRegisteredWt(root, 'registered-untracked');
    fs.mkdirSync(path.join(root, '.crucible-runtime', 'worktrees', 'unregistered-remnant'), { recursive: true });
    writeTaskStatus(root, {
      slug: 'registered-active', phase: 'WORKER_RUNNING', headSha: null, verifiedSha: null,
      verifyPassed: null, verifyAttempts: 0, note: 'Active', updatedAt: '2026-12-07T03:30:00.000Z',
    });

    const snap = buildDashboardHealthSnapshot(root, { config: DEFAULT_CONFIG, nowMs: Date.parse('2026-12-07T04:00:00.000Z') });
    expect(snap.runtimeHygiene.worktrees).toEqual({
      activeCount: 1,
      orphanCount: 2,
      orphanSlugs: ['registered-untracked', 'unregistered-remnant'],
    });
    expect(snap.ambient.actionNeededCount).toBe(0);
    const finding = snap.findings.find((f) => f.id === 'runtime-orphan-worktrees');
    expect(finding).toBeDefined();
    expect(finding?.severity).toBe('warn');
    expect(finding?.detail).toContain('Unregistered remnant directories (not in git worktree list): unregistered-remnant');
    expect(finding?.detail).toContain('Worktrees without status or trial record: registered-untracked');
  });
});
