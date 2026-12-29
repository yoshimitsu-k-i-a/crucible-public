import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { getForgeLogRelPath, runForgeTask } from '../../../src/execution/forge/forge.js';
import { writeTaskStatus } from '../../../src/infrastructure/database/state-snapshot.js';
import {
  cleanupOrphanedWorktreeDirIfSafe,
  getBranchName,
  getWorktreePath,
  runGit,
} from '../../../src/execution/worktree/worktree.js';
import { cleanupTempDirs, createForgeTempRepoFactory } from '../../helpers/git-repo-fixture.js';

const tempDirs: string[] = [];
const forgeRepoFactory = createForgeTempRepoFactory();
const createTempGitRepo = () => forgeRepoFactory.createTempGitRepo(tempDirs);

const linkJunction = (target: string, linkPath: string): void => {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
};

const detachLinksBeforeRm = (dir: string): void => {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    let isLink = entry.isSymbolicLink();
    if (!isLink && !entry.isFile()) {
      try {
        isLink = fs.lstatSync(full).isSymbolicLink();
      } catch {
        continue;
      }
    }
    if (isLink) {
      try {
        fs.unlinkSync(full);
      } catch {
        try {
          fs.rmdirSync(full);
        } catch {
          /* ignore */
        }
      }
    } else if (entry.isDirectory()) {
      detachLinksBeforeRm(full);
    }
  }
};

afterEach(() => {
  for (const dir of tempDirs) detachLinksBeforeRm(dir);
  cleanupTempDirs(tempDirs);
});

afterAll(() => forgeRepoFactory.dispose());

describe('cleanupOrphanedWorktreeDirIfSafe', () => {
  it('removes an orphaned directory with inner junctions without deleting targets', async () => {
    const { repo } = await createTempGitRepo();
    const wtPath = getWorktreePath(repo, 'orphan-junction');
    fs.mkdirSync(wtPath, { recursive: true });
    fs.writeFileSync(path.join(wtPath, 'stale.txt'), 'leftover', 'utf8');

    const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-orphan-target-'));
    tempDirs.push(targetDir);
    fs.writeFileSync(path.join(targetDir, 'keep.txt'), 'SAFE', 'utf8');
    linkJunction(targetDir, path.join(wtPath, 'sub', 'link'));

    const cleaned = await cleanupOrphanedWorktreeDirIfSafe(repo, 'orphan-junction');
    expect(cleaned).toBe(true);
    expect(fs.existsSync(wtPath)).toBe(false);
    expect(fs.readFileSync(path.join(targetDir, 'keep.txt'), 'utf8')).toBe('SAFE');
  });

  it('refuses cleanup and leaves path untouched for unsafe cases', async () => {
    const cases: Array<{
      name: string;
      slug: string;
      setup: (repo: string, wtPath: string, slug: string) => Promise<void>;
      expectExists: boolean;
    }> = [
      {
        name: 'missing directory',
        slug: 'missing-wt',
        setup: async () => {},
        expectExists: false,
      },
      {
        name: 'existing crucible/<slug> branch',
        slug: 'branch-exists',
        setup: async (repo, wtPath, slug) => {
          fs.mkdirSync(wtPath, { recursive: true });
          await runGit(repo, ['branch', getBranchName(slug)]);
        },
        expectExists: true,
      },
      {
        name: 'symlink/junction worktreePath',
        slug: 'symlink-wt',
        setup: async (_repo, wtPath) => {
          const target = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-sym-target-'));
          tempDirs.push(target);
          fs.writeFileSync(path.join(target, 'keep.txt'), 'INTACT', 'utf8');
          linkJunction(target, wtPath);
        },
        expectExists: true,
      },
      {
        name: '.git entry present',
        slug: 'has-git-wt',
        setup: async (_repo, wtPath) => {
          fs.mkdirSync(wtPath, { recursive: true });
          fs.writeFileSync(path.join(wtPath, '.git'), 'gitdir: /nowhere\n', 'utf8');
        },
        expectExists: true,
      },
      {
        name: 'regular file at worktreePath',
        slug: 'file-wt',
        setup: async (_repo, wtPath) => {
          fs.mkdirSync(path.dirname(wtPath), { recursive: true });
          fs.writeFileSync(wtPath, 'not a dir', 'utf8');
        },
        expectExists: true,
      },
    ];

    for (const tc of cases) {
      const { repo } = await createTempGitRepo();
      const wtPath = getWorktreePath(repo, tc.slug);
      await tc.setup(repo, wtPath, tc.slug);
      const result = await cleanupOrphanedWorktreeDirIfSafe(repo, tc.slug);
      expect(result, tc.name).toBe(false);
      expect(fs.existsSync(wtPath), tc.name).toBe(tc.expectExists);
    }
  });
});

describe('runForgeTask orphaned worktree recovery', () => {
  it('recovers automatically from an orphaned unregistered directory and runs as a fresh forge', async () => {
    const { repo, config } = await createTempGitRepo();
    const slug = 'orphan-recover';
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', `${slug}.md`), '# Orphan Recover\nExport `RECOVERED = true`.\n');

    const wtPath = getWorktreePath(repo, slug);
    fs.mkdirSync(wtPath, { recursive: true });
    fs.writeFileSync(path.join(wtPath, 'stale.tmp'), 'leftover', 'utf8');
    // Seed a stale VERIFY_FAILED status so we verify recovery resets isResume cleanly
    writeTaskStatus(repo, {
      slug,
      phase: 'VERIFY_FAILED',
      headSha: null,
      verifiedSha: null,
      verifyPassed: false,
      verifyAttempts: 2,
      resumeCount: 1,
      lastConversationId: 'agy:stale-conv-1',
      note: 'stale prior run',
      updatedAt: new Date().toISOString(),
    });

    let seenPrompt = '';
    const res = await runForgeTask({
      repoRoot: repo,
      slug,
      config,
      surgeonFn: async (req) => {
        seenPrompt = req.prompt;
        expect(req.resumeConversationId).toBeUndefined();
        expect(fs.existsSync(path.join(req.worktreePath, 'stale.tmp'))).toBe(false);
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'recovered.ts'), 'export const RECOVERED = true;\n');
        fs.writeFileSync(
          path.join(req.worktreePath, 'tests', 'recovered.test.ts'),
          'import { expect, it } from "vitest";\nimport { RECOVERED } from "../src/recovered.js";\nit("recovers", () => expect(RECOVERED).toBe(true));\n',
        );
        return {
          summary: 'Recovered from orphan directory',
          filesTouched: ['src/recovered.ts', 'tests/recovered.test.ts'],
          conversationId: 'conv-fresh-1',
        };
      },
    });

    expect(res.canMerge).toBe(true);
    expect(seenPrompt).not.toContain('RESUME NOTICE');
    const forgeLog = fs.readFileSync(path.join(repo, getForgeLogRelPath(slug)), 'utf8');
    expect(forgeLog).toContain(`[worktree] cleaned orphaned unregistered directory: ${wtPath}`);
    expect(forgeLog).toContain('resume=false');
  });

  it('preserves Existing path is not a registered Git worktree when recovery is refused', async () => {
    const refusalCases: Array<{
      name: string;
      slug: string;
      setup: (repo: string, wtPath: string, slug: string) => Promise<void>;
    }> = [
      {
        name: 'branch exists',
        slug: 'refuse-branch',
        setup: async (repo, wtPath, slug) => {
          fs.mkdirSync(wtPath, { recursive: true });
          await runGit(repo, ['branch', getBranchName(slug)]);
        },
      },
      {
        name: 'symlink worktreePath',
        slug: 'refuse-symlink',
        setup: async (_repo, wtPath) => {
          const target = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-refuse-sym-'));
          tempDirs.push(target);
          linkJunction(target, wtPath);
        },
      },
    ];

    for (const tc of refusalCases) {
      const { repo, config } = await createTempGitRepo();
      fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'specs', `${tc.slug}.md`), '# Refuse Recovery\n');
      const wtPath = getWorktreePath(repo, tc.slug);
      await tc.setup(repo, wtPath, tc.slug);
      await expect(
        runForgeTask({
          repoRoot: repo,
          slug: tc.slug,
          config,
          surgeonFn: async () => {
            throw new Error('surgeon should not run');
          },
        }),
        tc.name,
      ).rejects.toThrow(/Existing path is not a registered Git worktree/);
      expect(fs.existsSync(wtPath), tc.name).toBe(true);
    }
  });
});
