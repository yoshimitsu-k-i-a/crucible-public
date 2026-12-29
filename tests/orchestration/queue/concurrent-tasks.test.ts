import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { reverifyTrial, runBlindTrial } from '../../../src/verification/blind/blind-engine.js';
import { DEFAULT_CONFIG } from '../../../src/config.js';
import { runForgeTask } from '../../../src/execution/forge/forge.js';
import type { RunnerRegistry } from '../../../src/execution/runners/process-runner.js';
import { withStateDb } from '../../../src/infrastructure/database/state-db.js';
import { OVERVIEW_FILE_NAME, readTaskStatus, RUNTIME_OVERVIEW_REL_PATH, writeFileAtomic } from '../../../src/infrastructure/database/state-snapshot.js';
import type { CrucibleConfig } from '../../../src/types.js';
import {
  acceptWorktree,
  discardWorktree,
  getWorktreePath,
  isAllowedRootTaskArtifact,
  listDirtyPaths,
  readTrialRecord,
  runGit,
  startWorktree,
  verifyWorktreeTask,
  withRepoLock,
  withVerifyLock,
} from '../../../src/execution/worktree/worktree.js';
import { cleanupTempDirs, createCachedGitRepoFactory } from '../../helpers/git-repo-fixture.js';

const tempDirsByTask = new Map<string, string[]>();

const concurrentRepoFactory = createCachedGitRepoFactory({
  prefix: 'crucible-concurrent-',
  userName: 'Crucible Concurrent Test',
  userEmail: 'concurrent@crucible.local',
  populate: (templateRepo) => {
    const config: CrucibleConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      maxProductionLines: 3000,
      verifyCommands: [{ name: 'test', command: 'node -e "process.exit(0)"' }],
    };
    fs.writeFileSync(path.join(templateRepo, 'package.json'), JSON.stringify({ name: 'concurrent-demo', version: '0.1.0', type: 'module', scripts: { test: 'node -e "process.exit(0)"' } }));
    fs.writeFileSync(path.join(templateRepo, 'crucible.config.json'), JSON.stringify(config, null, 2));
    fs.writeFileSync(path.join(templateRepo, '.gitignore'), 'node_modules/\n.crucible-runtime/\n');
    fs.mkdirSync(path.join(templateRepo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(templateRepo, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(templateRepo, 'src', 'seed.ts'), 'export const SEED = 1;\n');
    fs.writeFileSync(
      path.join(templateRepo, 'tests', 'seed.test.ts'),
      'import { expect, it } from "vitest";\nimport { SEED } from "../src/seed.js";\nit("seed", () => expect(SEED).toBe(1));\n',
    );
  },
});

afterAll(() => {
  concurrentRepoFactory.dispose();
});

async function createTempRepo(taskId: string, maxProductionLines = 3000): Promise<{ repo: string; config: CrucibleConfig; brainDir: string }> {
  const repo = await concurrentRepoFactory.cloneRepo({ linkNodeModules: false });
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-concurrent-brain-'));
  const dirs = tempDirsByTask.get(taskId) ?? [];
  dirs.push(repo, brainDir);
  tempDirsByTask.set(taskId, dirs);

  const config: CrucibleConfig = {
    ...structuredClone(DEFAULT_CONFIG),
    maxProductionLines,
    verifyCommands: [{ name: 'test', command: 'node -e "process.exit(0)"' }],
  };
  if (maxProductionLines !== 3000) {
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(config, null, 2));
    await runGit(repo, ['add', 'crucible.config.json']);
    await runGit(repo, ['commit', '-m', 'set loc cap']);
  }
  return { repo, config, brainDir };
}

afterEach(({ task }) => {
  const dirs = tempDirsByTask.get(task.id);
  if (!dirs) return;
  tempDirsByTask.delete(task.id);
  cleanupTempDirs(dirs);
});

describe('concurrent tasks, locking, atomic writes, and Option A auto-rebase', () => {
  it.concurrent('runs parallel start/run/verify + sequential accept with sibling artifacts and Option A auto-rebase', async ({ task }) => {
    const { repo, config, brainDir } = await createTempRepo(task.id);
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'task-a.md'), '# Task A\nExport `alpha() === "A"`.');
    fs.writeFileSync(path.join(repo, 'specs', 'task-b.md'), '# Task B\nExport `beta() === "B"`.');
    fs.writeFileSync(path.join(repo, 'specs', 'task-c.md'), '# Task C\nSibling active spec.');

    const [wtA, wtB, wtC] = await Promise.all([
      startWorktree({ repoRoot: repo, slug: 'task-a' }),
      startWorktree({ repoRoot: repo, slug: 'task-b' }),
      startWorktree({ repoRoot: repo, slug: 'task-c' }),
    ]);
    expect(fs.readFileSync(path.join(wtA.worktreePath, 'specs', 'task-a.md'), 'utf8')).toContain('alpha');
    expect(fs.readFileSync(path.join(wtB.worktreePath, 'specs', 'task-b.md'), 'utf8')).toContain('beta');
    expect(readTaskStatus(repo, 'task-a')?.baseRef).toBe('main');

    // Active sibling trial for task-c coexists cleanly on root during task-a/task-b accepts
    const acceptAudit = { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'ok', discardRationale: '', findings: [] };
    const fastRunners: RunnerRegistry = {
      agy: async () => ({ parsedJson: acceptAudit, observedModel: 'gemini-pro-orchestrator' }),
      codex: async () => ({ parsedJson: acceptAudit, observedModel: 'gpt-6.1-sol' }),
      claude: async () => ({ parsedJson: acceptAudit, observedModel: 'opus-5-5' }),
    };

    const [forgeA, forgeB] = await Promise.all([
      runForgeTask({
        repoRoot: repo, slug: 'task-a', config,
        surgeonFn: async (req) => {
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'a.ts'), 'export const alpha = (): string => "A";\n');
          fs.writeFileSync(path.join(req.worktreePath, 'tests', 'a.test.ts'), 'import { expect, it } from "vitest";\nimport { alpha } from "../src/a.js";\nit("a", () => expect(alpha()).toBe("A"));\n');
          return { summary: 'Implemented A', filesTouched: ['src/a.ts'], conversationId: 'c-a' };
        },
      }),
      runForgeTask({
        repoRoot: repo, slug: 'task-b', config,
        surgeonFn: async (req) => {
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'b.ts'), 'export const beta = (): string => "B";\n');
          fs.writeFileSync(path.join(req.worktreePath, 'tests', 'b.test.ts'), 'import { expect, it } from "vitest";\nimport { beta } from "../src/b.js";\nit("b", () => expect(beta()).toBe("B"));\n');
          return { summary: 'Implemented B', filesTouched: ['src/b.ts'], conversationId: 'c-b' };
        },
      }),
      (async () => {
        fs.writeFileSync(path.join(wtC.worktreePath, 'src', 'c.ts'), 'export const C = 3;\n');
        await runGit(wtC.worktreePath, ['add', '.']);
        await runGit(wtC.worktreePath, ['commit', '-m', 'feat(task-c): add c']);
        await runBlindTrial({ repoRoot: repo, slug: 'task-c', config, mode: 'audit', runners: fastRunners });
      })(),
    ]);
    expect(forgeA.canMerge).toBe(true);
    expect(forgeB.canMerge).toBe(true);

    await Promise.all([
      verifyWorktreeTask({ repoRoot: repo, slug: 'task-a', config }),
      verifyWorktreeTask({ repoRoot: repo, slug: 'task-b', config }),
    ]);

    await acceptWorktree({ repoRoot: repo, slug: 'task-a', brainDir });
    await acceptWorktree({ repoRoot: repo, slug: 'task-b', brainDir });

    expect(fs.existsSync(path.join(repo, 'src', 'a.ts'))).toBe(true);
    expect(fs.existsSync(path.join(repo, 'src', 'b.ts'))).toBe(true);
    expect(await runGit(repo, ['ls-files', 'specs/task-a.md', 'specs/task-b.md'])).toBe('specs/task-a.md\nspecs/task-b.md');
    expect(fs.existsSync(path.join(repo, OVERVIEW_FILE_NAME))).toBe(false);
    const overview = fs.readFileSync(path.join(repo, RUNTIME_OVERVIEW_REL_PATH), 'utf8');
    expect(overview).toContain('**`task-a`**');
    expect(overview).toContain('**`task-b`**');
    expect(overview).toContain('feat(task-b): implement specification');

    // Clean up sibling task-c and verify root repo is completely clean
    await discardWorktree({ repoRoot: repo, slug: 'task-c', reason: 'cleanup', brainDir });
    expect(fs.existsSync(wtC.worktreePath)).toBe(false);
    expect(await runGit(repo, ['status', '--short'])).toBe('');
  });

  it.concurrent('emits standard Git trailers, supports disjoint-rebase blind reuse, and commits untracked root specs on accept', async ({ task }) => {
    const { repo, config, brainDir } = await createTempRepo(task.id);
    fs.writeFileSync(path.join(repo, 'src', 'shared.ts'), 'export const L1 = 1;\nexport const L2 = 2;\nexport const L3 = 3;\nexport const L4 = 4;\nexport const L5 = 5;\nexport const L6 = 6;\nexport const L7 = 7;\nexport const L8 = 8;\n');
    await runGit(repo, ['add', 'src/shared.ts']);
    await runGit(repo, ['commit', '-m', 'seed shared file']);

    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'task-a.md'), '# A\nExport A.');
    fs.writeFileSync(path.join(repo, 'specs', 'task-b.md'), '# B\nExport B.');
    fs.writeFileSync(path.join(repo, 'specs', 'task-c.md'), '# C\nExport C.');
    fs.writeFileSync(path.join(repo, 'specs', 'root-only.md'), '# Root Only\nUntracked on main.');

    const wtA = await startWorktree({ repoRoot: repo, slug: 'task-a' });
    const wtB = await startWorktree({ repoRoot: repo, slug: 'task-b' });
    const wtC = await startWorktree({ repoRoot: repo, slug: 'task-c' });
    const wtRootOnly = await startWorktree({ repoRoot: repo, slug: 'root-only' });

    const baseShared = fs.readFileSync(path.join(repo, 'src', 'shared.ts'), 'utf8');
    const [, preRebaseBSha] = await Promise.all([
      (async () => {
        fs.writeFileSync(path.join(wtA.worktreePath, 'src', 'a.ts'), 'export const A = 1;\n');
        fs.writeFileSync(path.join(wtA.worktreePath, 'src', 'shared.ts'), baseShared.replace('L1 = 1', 'L1 = 10'));
        await runGit(wtA.worktreePath, ['add', '.']);
        await runGit(wtA.worktreePath, ['commit', '-m', 'feat(task-a): a and shared L1']);
      })(),
      (async () => {
        fs.writeFileSync(path.join(wtB.worktreePath, 'src', 'b.ts'), 'export const B = 2;\n');
        await runGit(wtB.worktreePath, ['add', '.']);
        await runGit(wtB.worktreePath, ['commit', '-m', 'feat(task-b): b']);
        return runGit(wtB.worktreePath, ['rev-parse', 'HEAD']);
      })(),
      (async () => {
        fs.writeFileSync(path.join(wtC.worktreePath, 'src', 'shared.ts'), baseShared.replace('L8 = 8', 'L8 = 80'));
        await runGit(wtC.worktreePath, ['add', '.']);
        await runGit(wtC.worktreePath, ['commit', '-m', 'feat(task-c): touch shared L8']);
      })(),
      (async () => {
        // Commit only code in root-only (specs/root-only.md stays untracked on main and absent on branch)
        fs.writeFileSync(path.join(wtRootOnly.worktreePath, 'src', 'root-only.ts'), 'export const R = 1;\n');
        await runGit(wtRootOnly.worktreePath, ['add', 'src/root-only.ts']);
        await runGit(wtRootOnly.worktreePath, ['commit', '-m', 'feat(root-only): code only']);
        fs.rmSync(path.join(wtRootOnly.worktreePath, 'specs', 'root-only.md'), { force: true });
      })(),
    ]);

    const acceptAudit = { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'ok', discardRationale: '', findings: [] };
    const runners: RunnerRegistry = {
      agy: async () => ({ parsedJson: acceptAudit, observedModel: 'gemini-pro-orchestrator' }),
      codex: async () => ({ parsedJson: acceptAudit, observedModel: 'gpt-6.1-sol' }),
      claude: async () => ({ parsedJson: acceptAudit, observedModel: 'opus-5-5' }),
    };

    await Promise.all([
      runBlindTrial({ repoRoot: repo, slug: 'task-b', config, mode: 'audit', runners }),
      runBlindTrial({ repoRoot: repo, slug: 'task-c', config, mode: 'audit', runners }),
    ]);

    // Accept task-a -> advances main touching src/a.ts and src/shared.ts
    await acceptWorktree({ repoRoot: repo, slug: 'task-a', brainDir });
    const acceptMsg = await runGit(repo, ['log', '--grep=^crucible: accept task-a', '-1', '--format=%B']);
    expect(acceptMsg).toContain('Crucible-Slug: task-a');
    expect(acceptMsg).toContain('Crucible-Outcome: accepted');
    expect(acceptMsg).toContain('Crucible-Candidate-Sha:');
    expect(acceptMsg).toContain('Crucible-Merged-Head:');

    // Disjoint task-b reuses blind review cleanly when reuseReview: true
    await acceptWorktree({ repoRoot: repo, slug: 'task-b', reuseReview: true, brainDir });
    const bMsg = await runGit(repo, ['log', '--grep=^crucible: accept task-b', '-1', '--format=%B']);
    expect(bMsg).toContain(`Crucible-Candidate-Sha: ${preRebaseBSha}`);
    expect(fs.existsSync(path.join(repo, 'src', 'b.ts'))).toBe(true);

    // Overlapping task-c (both main and task-c touched src/shared.ts) MUST still reject even with reuseReview: true
    await expect(acceptWorktree({ repoRoot: repo, slug: 'task-c', reuseReview: true, brainDir })).rejects.toThrow(
      /Base "main" advanced after blind trial/,
    );
    const cHeadBeforeDiscard = await runGit(wtC.worktreePath, ['rev-parse', 'HEAD']);
    await discardWorktree({ repoRoot: repo, slug: 'task-c', reason: 'overlap discard test', brainDir });
    const discardRec = withStateDb(repo, (db) => db.listDiscardRecords({ slug: 'task-c', kind: 'discard' })[0]);
    expect(discardRec?.candidateCommitSha).toBe(cHeadBeforeDiscard);
    expect(discardRec?.reason).toBe('overlap discard test');
    expect(await runGit(repo, ['status', '--short'])).toBe('?? specs/root-only.md');

    // Untracked specs/root-only.md on main lands cleanly on accept
    await acceptWorktree({ repoRoot: repo, slug: 'root-only', brainDir });
    expect(await runGit(repo, ['ls-files', 'specs/root-only.md'])).toBe('specs/root-only.md');
    expect(await runGit(repo, ['status', '--short'])).toBe('');
  });

  it.concurrent('requires re-running blind trial when base advances after blind review and shows 再監査要', async ({ task }) => {
    const { repo, config, brainDir } = await createTempRepo(task.id);
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'task-a.md'), '# A\nExport A.');
    fs.writeFileSync(path.join(repo, 'specs', 'task-b.md'), '# B\nExport B.');

    const wtA = await startWorktree({ repoRoot: repo, slug: 'task-a' });
    const wtB = await startWorktree({ repoRoot: repo, slug: 'task-b' });

    const acceptAudit = { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'ok', discardRationale: '', findings: [] };
    const runners: RunnerRegistry = {
      agy: async () => ({ parsedJson: acceptAudit, observedModel: 'gemini-pro-orchestrator' }),
      codex: async () => ({ parsedJson: acceptAudit, observedModel: 'gpt-6.1-sol' }),
      claude: async () => ({ parsedJson: acceptAudit, observedModel: 'opus-5-5' }),
    };

    const [, blind1] = await Promise.all([
      (async () => {
        fs.writeFileSync(path.join(wtA.worktreePath, 'src', 'a.ts'), 'export const A = 1;\n');
        await runGit(wtA.worktreePath, ['add', '.']);
        await runGit(wtA.worktreePath, ['commit', '-m', 'feat(task-a): add a']);
        await verifyWorktreeTask({ repoRoot: repo, slug: 'task-a', config });
      })(),
      (async () => {
        fs.writeFileSync(path.join(wtB.worktreePath, 'src', 'b.ts'), 'export const B = 2;\n');
        await runGit(wtB.worktreePath, ['add', '.']);
        await runGit(wtB.worktreePath, ['commit', '-m', 'feat(task-b): add b']);
        return runBlindTrial({ repoRoot: repo, slug: 'task-b', config, mode: 'audit', runners });
      })(),
    ]);
    expect(blind1.canMerge).toBe(true);

    // task-a accepts even while task-b's trial files and spec are untracked on root
    await acceptWorktree({ repoRoot: repo, slug: 'task-a', brainDir });

    await expect(acceptWorktree({ repoRoot: repo, slug: 'task-b', brainDir })).rejects.toThrow(
      /Base "main" advanced after blind trial for "task-b".*re-run 'crucible blind task-b' before accept/,
    );
    expect(readTaskStatus(repo, 'task-b')?.phase).toBe('VERIFIED_READY');
    expect(fs.readFileSync(path.join(repo, RUNTIME_OVERVIEW_REL_PATH), 'utf8')).toContain('再監査要');

    const blind2 = await runBlindTrial({ repoRoot: repo, slug: 'task-b', config, mode: 'audit', runners });
    expect(blind2.canMerge).toBe(true);
    await acceptWorktree({ repoRoot: repo, slug: 'task-b', brainDir });
    expect(await runGit(repo, ['status', '--short'])).toBe('');
  });

  it.concurrent('serializes concurrent Promise.all acceptWorktree calls via withRepoLock', async ({ task }) => {
    const { repo, config, brainDir } = await createTempRepo(task.id);
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'task-a.md'), '# Task A\nA.');
    fs.writeFileSync(path.join(repo, 'specs', 'task-b.md'), '# Task B\nB.');

    const wtA = await startWorktree({ repoRoot: repo, slug: 'task-a' });
    const wtB = await startWorktree({ repoRoot: repo, slug: 'task-b' });
    await Promise.all([
      (async () => {
        fs.writeFileSync(path.join(wtA.worktreePath, 'src', 'a.ts'), 'export const A = 1;\n');
        await runGit(wtA.worktreePath, ['add', '.']);
        await runGit(wtA.worktreePath, ['commit', '-m', 'feat(task-a): add a']);
      })(),
      (async () => {
        fs.writeFileSync(path.join(wtB.worktreePath, 'src', 'b.ts'), 'export const B = 2;\n');
        await runGit(wtB.worktreePath, ['add', '.']);
        await runGit(wtB.worktreePath, ['commit', '-m', 'feat(task-b): add b']);
      })(),
    ]);

    await Promise.all([
      verifyWorktreeTask({ repoRoot: repo, slug: 'task-a', config }),
      verifyWorktreeTask({ repoRoot: repo, slug: 'task-b', config }),
    ]);

    const [resA, resB] = await Promise.all([
      acceptWorktree({ repoRoot: repo, slug: 'task-a', brainDir }),
      acceptWorktree({ repoRoot: repo, slug: 'task-b', brainDir }),
    ]);
    expect(resA.mergedCommitSha).not.toBe(resB.mergedCommitSha);
    expect(await runGit(repo, ['status', '--short'])).toBe('');
    expect(fs.existsSync(path.join(repo, 'src', 'a.ts'))).toBe(true);
    expect(fs.existsSync(path.join(repo, 'src', 'b.ts'))).toBe(true);
    expect(fs.existsSync(path.join(repo, '.crucible-runtime', 'repo.lock'))).toBe(false);
  });

  it.concurrent('catches combined loc-cap overflow during post-rebase verify without polluting main', async ({ task }) => {
    const { repo, config, brainDir } = await createTempRepo(task.id, 5);
    const wtA = await startWorktree({ repoRoot: repo, slug: 'task-a', initSpec: true });
    const wtB = await startWorktree({ repoRoot: repo, slug: 'task-b', initSpec: true });

    await Promise.all([
      (async () => {
        fs.writeFileSync(path.join(wtA.worktreePath, 'src', 'a.ts'), 'export const a1 = 1;\nexport const a2 = 2;\nexport const a3 = 3;\n');
        await runGit(wtA.worktreePath, ['add', '.']);
        await runGit(wtA.worktreePath, ['commit', '-m', 'feat(task-a): 3 lines']);
        await verifyWorktreeTask({ repoRoot: repo, slug: 'task-a', config });
      })(),
      (async () => {
        fs.writeFileSync(path.join(wtB.worktreePath, 'src', 'b.ts'), 'export const b1 = 1;\nexport const b2 = 2;\nexport const b3 = 3;\n');
        await runGit(wtB.worktreePath, ['add', '.']);
        await runGit(wtB.worktreePath, ['commit', '-m', 'feat(task-b): 3 lines']);
        await verifyWorktreeTask({ repoRoot: repo, slug: 'task-b', config });
      })(),
    ]);

    await acceptWorktree({ repoRoot: repo, slug: 'task-a', brainDir });
    await expect(acceptWorktree({ repoRoot: repo, slug: 'task-b', brainDir })).rejects.toThrow(
      /Verification failed for "task-b" after rebasing onto "main" \[loc-cap\]/,
    );
    expect(fs.existsSync(path.join(repo, 'src', 'b.ts'))).toBe(false);
    const stB = readTaskStatus(repo, 'task-b');
    expect(stB?.phase).toBe('VERIFY_FAILED');
    expect(stB?.verifyPassed).toBe(false);
    expect(stB?.verifiedSha).toBeNull();
  });

  it.concurrent('aborts rebase cleanly on conflict, sets VERIFY_FAILED, and leaves root and worktree clean', async ({ task }) => {
    const { repo, config, brainDir } = await createTempRepo(task.id);
    fs.writeFileSync(path.join(repo, 'src', 'shared.ts'), 'export const VAL = "base";\n');
    await runGit(repo, ['add', 'src/shared.ts']);
    await runGit(repo, ['commit', '-m', 'add shared']);

    const wtA = await startWorktree({ repoRoot: repo, slug: 'task-a', initSpec: true });
    const wtB = await startWorktree({ repoRoot: repo, slug: 'task-b', initSpec: true });

    await Promise.all([
      (async () => {
        fs.writeFileSync(path.join(wtA.worktreePath, 'src', 'shared.ts'), 'export const VAL = "from-a";\n');
        await runGit(wtA.worktreePath, ['add', '.']);
        await runGit(wtA.worktreePath, ['commit', '-m', 'feat(task-a): set A']);
        await verifyWorktreeTask({ repoRoot: repo, slug: 'task-a', config });
      })(),
      (async () => {
        fs.writeFileSync(path.join(wtB.worktreePath, 'src', 'shared.ts'), 'export const VAL = "from-b";\n');
        await runGit(wtB.worktreePath, ['add', '.']);
        await runGit(wtB.worktreePath, ['commit', '-m', 'feat(task-b): set B']);
        await verifyWorktreeTask({ repoRoot: repo, slug: 'task-b', config });
      })(),
    ]);

    await acceptWorktree({ repoRoot: repo, slug: 'task-a', brainDir });
    await expect(acceptWorktree({ repoRoot: repo, slug: 'task-b', brainDir })).rejects.toThrow(/Rebase conflict for "task-b" onto "main"/);

    expect(await runGit(wtB.worktreePath, ['status', '--short'])).toBe('');
    expect(fs.existsSync(path.join(repo, '.git', 'MERGE_HEAD'))).toBe(false);
    expect(await listDirtyPaths(repo)).toEqual([]);
    const stB = readTaskStatus(repo, 'task-b');
    expect(stB?.phase).toBe('VERIFY_FAILED');
    expect(stB?.verifyPassed).toBe(false);
    expect(stB?.verifiedSha).toBeNull();
  });

  it.concurrent('preserves sibling active artifacts on discardWorktree while rejecting orphan trial files and supports non-main baseRef reverify', async ({ task }) => {
    const { repo, config, brainDir } = await createTempRepo(task.id);
    await runGit(repo, ['checkout', '-b', 'release']);
    await runGit(repo, ['checkout', 'main']);

    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'task-a.md'), '# A\nA.');
    fs.writeFileSync(path.join(repo, 'specs', 'task-b.md'), '# B\nB.');

    await startWorktree({ repoRoot: repo, slug: 'task-a', baseRef: 'main' });
    const wtB = await startWorktree({ repoRoot: repo, slug: 'task-b', baseRef: 'release' });
    expect(readTaskStatus(repo, 'task-b')?.baseRef).toBe('release');

    fs.writeFileSync(path.join(wtB.worktreePath, 'src', 'b.ts'), 'export const B = 2;\n');
    await runGit(wtB.worktreePath, ['add', '.']);
    await runGit(wtB.worktreePath, ['commit', '-m', 'feat(task-b): on release']);

    const acceptAudit = { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'ok', discardRationale: '', findings: [] };
    const quotaRunners: RunnerRegistry = {
      agy: async () => ({ parsedJson: acceptAudit, observedModel: 'gemini-pro-orchestrator' }),
      codex: async () => { throw new Error('429 usage limit'); },
      claude: async () => ({ parsedJson: acceptAudit, observedModel: 'opus-5-5' }),
    };
    const twoModelCfg: CrucibleConfig = {
      ...config,
      evaluators: config.evaluators.map((e) => (e.id === 'codex' ? { ...e, optIn: false } : e)),
    };
    const trialB = await runBlindTrial({ repoRoot: repo, slug: 'task-b', config: twoModelCfg, mode: 'audit', runners: quotaRunners });
    expect(trialB.baseRef).toBe('release');
    expect(trialB.pendingEvaluators).toEqual(['codex']);

    const orphanTrial = path.join(repo, 'docs', 'trials', 'ghost-task.json');
    fs.mkdirSync(path.dirname(orphanTrial), { recursive: true });
    fs.writeFileSync(orphanTrial, '{}');
    await expect(discardWorktree({ repoRoot: repo, slug: 'task-a', reason: 'orphan blocks', brainDir })).rejects.toThrow(/unrelated uncommitted changes/);
    fs.unlinkSync(orphanTrial);

    await discardWorktree({ repoRoot: repo, slug: 'task-a', reason: 'sibling stays intact', brainDir });
    expect(fs.existsSync(path.join(repo, 'specs', 'task-b.md'))).toBe(true);
    expect(readTrialRecord(repo, 'task-b')?.baseRef).toBe('release');
    expect(fs.existsSync(path.join(repo, '.crucible-runtime', 'trials', 'task-b.md'))).toBe(true);
    expect(fs.existsSync(wtB.worktreePath)).toBe(true);

    // Reverify does NOT hold repo.lock while evaluator panel runs
    let lockHeldDuringPanel = true;
    const recovered = await reverifyTrial({
      repoRoot: repo,
      slug: 'task-b',
      config,
      runners: {
        agy: async () => ({ parsedJson: acceptAudit, observedModel: 'x' }),
        codex: async () => {
          lockHeldDuringPanel = fs.existsSync(path.join(repo, '.crucible-runtime', 'repo.lock'));
          return { parsedJson: acceptAudit, observedModel: 'gpt-6.1-sol' };
        },
        claude: async () => ({ parsedJson: acceptAudit, observedModel: 'x' }),
      },
    });
    expect(lockHeldDuringPanel).toBe(false);
    expect(recovered.pendingEvaluators).toEqual([]);
    expect(recovered.canMerge).toBe(true);
    expect(fs.existsSync(path.join(repo, OVERVIEW_FILE_NAME))).toBe(false);

    await runGit(repo, ['checkout', 'release']);
    await acceptWorktree({ repoRoot: repo, slug: 'task-b', brainDir });
    expect(await runGit(repo, ['status', '--short'])).toBe('');
  });

  it.concurrent('enforces isAllowedRootTaskArtifact compatibility, writeFileAtomic, and withRepoLock serialization/stale recovery', async ({ task }) => {
    const { repo } = await createTempRepo(task.id);
    expect(isAllowedRootTaskArtifact('overview.md', 'task-a')).toBe(true);
    expect(isAllowedRootTaskArtifact('specs/task-b.md', 'task-a')).toBe(true);
    expect(isAllowedRootTaskArtifact('specs/Bad_Slug.md', 'task-a')).toBe(false);
    expect(isAllowedRootTaskArtifact('docs/trials/task-b.json', 'task-a')).toBe(false);
    expect(isAllowedRootTaskArtifact('docs/trials/task-b.json', 'task-a', repo)).toBe(false);

    fs.mkdirSync(getWorktreePath(repo, 'task-b'), { recursive: true });
    expect(isAllowedRootTaskArtifact('docs/trials/task-b.json', 'task-a', repo)).toBe(true);
    expect(isAllowedRootTaskArtifact('docs/trials/task-b.md', 'task-a', repo)).toBe(true);
    expect(isAllowedRootTaskArtifact('stray.txt', 'task-a', repo)).toBe(false);

    const atomicTarget = path.join(repo, '.crucible-runtime', 'atomic-test.txt');
    await Promise.all([
      Promise.resolve().then(() => writeFileAtomic(atomicTarget, 'v1\n')),
      Promise.resolve().then(() => writeFileAtomic(atomicTarget, 'v2\n')),
    ]);
    expect(['v1\n', 'v2\n']).toContain(fs.readFileSync(atomicTarget, 'utf8'));
    expect(fs.readdirSync(path.dirname(atomicTarget)).filter((f) => f.endsWith('.tmp'))).toEqual([]);

    // Same-process Promise.all serialization via withRepoLock
    const events: string[] = [];
    await Promise.all([
      withRepoLock(repo, async () => {
        events.push('enter-1');
        await new Promise((r) => setTimeout(r, 90));
        events.push('exit-1');
      }),
      withRepoLock(repo, async () => {
        events.push('enter-2');
        await new Promise((r) => setTimeout(r, 20));
        events.push('exit-2');
      }),
    ]);
    expect(events).toEqual(['enter-1', 'exit-1', 'enter-2', 'exit-2']);

    // Dead PID lock is reclaimed immediately; fresh lock without owner file (<2s) waits and respects timeout
    const lockDir = path.join(repo, '.crucible-runtime', 'repo.lock');
    const ownerFile = path.join(lockDir, 'owner');
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(ownerFile, `999999:${Date.now()}`, 'utf8');
    const reclaimed = await withRepoLock(repo, async () => {
      expect(fs.readFileSync(ownerFile, 'utf8').trim()).toMatch(new RegExp(`^${process.pid}:\\d+:[0-9a-f-]+$`));
      return 'ok';
    }, 1000);
    expect(reclaimed).toBe('ok');
    expect(fs.existsSync(lockDir)).toBe(false);

    // Alive PID lock (self PID and live child PID) is NEVER stolen even with ancient startedAt timestamp
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(ownerFile, `${process.pid}:1:self-token`, 'utf8');
    await expect(withRepoLock(repo, async () => 'stolen', 150)).rejects.toThrow(/Timed out waiting for Crucible repository lock/);
    fs.rmSync(lockDir, { recursive: true, force: true });

    const liveChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
    try {
      expect(liveChild.pid).toBeGreaterThan(0);
      fs.mkdirSync(lockDir, { recursive: true });
      fs.writeFileSync(ownerFile, `${liveChild.pid}:1:child-token`, 'utf8');
      await expect(withRepoLock(repo, async () => 'stolen-child', 150)).rejects.toThrow(/Timed out waiting for Crucible repository lock/);
      expect(fs.existsSync(lockDir)).toBe(true);
      fs.rmSync(lockDir, { recursive: true, force: true });
    } finally {
      liveChild.kill();
    }

    // Dead exited child PID is reclaimed immediately even with a fresh timestamp
    const deadChild = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore', windowsHide: true });
    await new Promise<void>((resolve) => deadChild.once('exit', () => resolve()));
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(ownerFile, `${deadChild.pid}:${Date.now()}:dead-token`, 'utf8');
    expect(await withRepoLock(repo, async () => 'reclaimed-dead-child', 1000)).toBe('reclaimed-dead-child');
    expect(fs.existsSync(lockDir)).toBe(false);

    // finally skips deleting lockDir if owner token was replaced by another holder
    await withRepoLock(repo, async () => {
      fs.writeFileSync(ownerFile, `${process.pid}:${Date.now()}:someone-else`, 'utf8');
    }, 1000);
    expect(fs.existsSync(lockDir)).toBe(true);
    expect(fs.readFileSync(ownerFile, 'utf8')).toContain('someone-else');
    fs.rmSync(lockDir, { recursive: true, force: true });

    fs.mkdirSync(lockDir, { recursive: true });
    await expect(withRepoLock(repo, async () => 'blocked', 150)).rejects.toThrow(/Timed out waiting for Crucible repository lock/);
    fs.rmSync(lockDir, { recursive: true, force: true });
  });

  it.concurrent('serializes verify.lock independently of repo.lock, supports bypass/onWait/stale-reclaim, and queues full verify across concurrent worktrees', async ({ task }) => {
    const { repo, config } = await createTempRepo(task.id);
    const events: string[] = [];
    let waitCount = 0;

    // 1. Concurrent withVerifyLock serialization + onWait + non-blocking coexistence with withRepoLock
    await Promise.all([
      withVerifyLock(repo, async () => {
        events.push('v1-enter');
        const repoInside = await withRepoLock(repo, async () => 'repo-ok', 500);
        expect(repoInside).toBe('repo-ok');
        await new Promise((r) => setTimeout(r, 90));
        events.push('v1-exit');
      }, { onWait: () => { waitCount += 1; } }),
      withVerifyLock(repo, async () => {
        events.push('v2-enter');
        await new Promise((r) => setTimeout(r, 15));
        events.push('v2-exit');
      }, { onWait: () => { waitCount += 1; } }),
    ]);
    expect(events).toEqual(['v1-enter', 'v1-exit', 'v2-enter', 'v2-exit']);
    expect(waitCount).toBe(1);
    const verifyLockDir = path.join(repo, '.crucible-runtime', 'verify.lock');
    expect(fs.existsSync(verifyLockDir)).toBe(false);

    // 2. CRUCIBLE_VERIFY_LOCK=0 / false bypasses held verify.lock
    await withVerifyLock(repo, async () => {
      expect(await withVerifyLock(repo, async () => 'bypass-0', { env: { CRUCIBLE_VERIFY_LOCK: '0' }, timeoutMs: 100 })).toBe('bypass-0');
      expect(await withVerifyLock(repo, async () => 'bypass-false', { env: { CRUCIBLE_VERIFY_LOCK: 'FALSE' }, timeoutMs: 100 })).toBe('bypass-false');
    });

    // 3. Dead-PID stale reclaim
    fs.mkdirSync(verifyLockDir, { recursive: true });
    fs.writeFileSync(path.join(verifyLockDir, 'owner'), `999999:${Date.now()}`, 'utf8');
    expect(await withVerifyLock(repo, async () => 'reclaimed', { timeoutMs: 1000 })).toBe('reclaimed');
    expect(fs.existsSync(verifyLockDir)).toBe(false);

    // 4. verifyWorktreeTask(tier='full') serializes while tier='fast' bypasses verify.lock, and runForgeTask emits queued phase
    const traceFile = path.join(repo, '.crucible-runtime', 'verify-trace.log');
    const traceFileSingle = `'${traceFile.replace(/\\/g, '/')}'`;
    const traceCmd = (tag: string) => `node -e "const fs=require('fs'),p=${traceFileSingle};fs.appendFileSync(p,'enter:${tag}\\n');setTimeout(()=>{fs.appendFileSync(p,'exit:${tag}\\n')},90)"`;
    const serializedCfg: CrucibleConfig = {
      ...config,
      verifyCommands: [
        { name: 'fast', command: 'node -e "process.exit(0)"', tier: 'fast' },
        { name: 'test', command: traceCmd('full'), tier: 'full' },
      ],
    };
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'task-a.md'), '# A\nA.');
    fs.writeFileSync(path.join(repo, 'specs', 'task-b.md'), '# B\nB.');
    await startWorktree({ repoRoot: repo, slug: 'task-a' });
    await startWorktree({ repoRoot: repo, slug: 'task-b' });

    const [vResA, vResB] = await Promise.all([
      verifyWorktreeTask({ repoRoot: repo, slug: 'task-a', config: serializedCfg, tier: 'full' }),
      verifyWorktreeTask({ repoRoot: repo, slug: 'task-b', config: serializedCfg, tier: 'full' }),
    ]);
    expect(vResA.passed).toBe(true);
    expect(vResB.passed).toBe(true);
    const traceLines = fs.readFileSync(traceFile, 'utf8').trim().split(/\r?\n/);
    expect(traceLines).toEqual(['enter:full', 'exit:full', 'enter:full', 'exit:full']);

    const fastWhileLocked = await withVerifyLock(repo, async () => {
      const fastRes = await verifyWorktreeTask({ repoRoot: repo, slug: 'task-a', config: serializedCfg, tier: 'fast' });
      expect(fastRes.passed).toBe(true);
      return 'fast-ok';
    });
    expect(fastWhileLocked).toBe('fast-ok');

    const progressLines: string[] = [];
    let releaseLock!: () => void;
    const lockReleased = new Promise<void>((resolve) => { releaseLock = resolve; });
    const holder = withVerifyLock(repo, () => lockReleased);
    const forgePromise = runForgeTask({
      repoRoot: repo,
      slug: 'task-a',
      config: { ...config, verifyCommands: [{ name: 'test', command: 'node -e "process.exit(0)"', tier: 'full' }] },
      progressMode: 'phase',
      onProgress: (line) => {
        progressLines.push(line);
        if (line.includes('verify queued (waiting for repo verify lock)')) releaseLock();
      },
      surgeonFn: async (req) => {
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'a.ts'), 'export const A = 1;\n');
        return { summary: 'done', filesTouched: ['src/a.ts'], conversationId: 'conv-q' };
      },
    });
    const [forgeRes] = await Promise.all([forgePromise, holder]);
    expect(forgeRes.verification.passed).toBe(true);
    expect(progressLines.some((l) => l.includes('verify queued (waiting for repo verify lock)'))).toBe(true);
  });

  it.concurrent('isolates named verify lockGroups concurrently, bypasses on none/whenChanged-skip, and emits group wait phase', async ({ task }) => {
    const { repo, config } = await createTempRepo(task.id);
    const runtimeDir = path.join(repo, '.crucible-runtime');
    const deferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => { resolve = r; });
      return { promise, resolve };
    };

    // 1. Distinct lockGroups ('dotnet' vs 'blender') overlap concurrently via deterministic barrier
    const enteredDotnet = deferred();
    const enteredBlender = deferred();
    let maxOverlap = 0;
    let activeCount = 0;
    await Promise.all([
      withVerifyLock(repo, async () => {
        activeCount += 1;
        maxOverlap = Math.max(maxOverlap, activeCount);
        expect(fs.existsSync(path.join(runtimeDir, 'verify-dotnet.lock'))).toBe(true);
        enteredDotnet.resolve();
        await enteredBlender.promise;
        activeCount -= 1;
      }, { lockGroup: 'dotnet', timeoutMs: 2000 }),
      withVerifyLock(repo, async () => {
        activeCount += 1;
        maxOverlap = Math.max(maxOverlap, activeCount);
        expect(fs.existsSync(path.join(runtimeDir, 'verify-blender.lock'))).toBe(true);
        enteredBlender.resolve();
        await enteredDotnet.promise;
        activeCount -= 1;
      }, { lockGroup: 'blender', timeoutMs: 2000 }),
    ]);
    expect(maxOverlap).toBe(2);
    expect(fs.existsSync(path.join(runtimeDir, 'verify-dotnet.lock'))).toBe(false);
    expect(fs.existsSync(path.join(runtimeDir, 'verify-blender.lock'))).toBe(false);

    // 2. Identical lockGroup serializes on verify-<group>.lock with onWait + group label on timeout; 'none' bypasses
    const serialEvents: string[] = [];
    let dotnetWaitCount = 0;
    await Promise.all([
      withVerifyLock(repo, async () => {
        serialEvents.push('d1-enter');
        await expect(withVerifyLock(repo, async () => 'timeout', { lockGroup: 'dotnet', timeoutMs: 120 })).rejects.toThrow(
          /Crucible verify lock \(dotnet\)/,
        );
        expect(await withVerifyLock(repo, async () => 'none-ok', {
          lockGroup: 'none',
          timeoutMs: 100,
          onWait: () => { throw new Error('onWait must not fire for none'); },
        })).toBe('none-ok');
        serialEvents.push('d1-exit');
      }, { lockGroup: 'dotnet', onWait: () => { dotnetWaitCount += 1; } }),
      withVerifyLock(repo, async () => {
        serialEvents.push('d2-enter');
        serialEvents.push('d2-exit');
      }, { lockGroup: 'dotnet', onWait: () => { dotnetWaitCount += 1; } }),
    ]);
    expect(serialEvents).toEqual(['d1-enter', 'd1-exit', 'd2-enter', 'd2-exit']);
    expect(dotnetWaitCount).toBe(1);
    await expect(withVerifyLock(repo, async () => 'bad', { lockGroup: '../bad' })).rejects.toThrow(/Invalid lockGroup/);

    // 3. verifyWorktreeTask and runForgeTask bypass held verify.lock & verify-dotnet.lock when no locked step runs
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'task-none.md'), '# None\nBypass lock.');
    await startWorktree({ repoRoot: repo, slug: 'task-none' });

    const bypassCfg: CrucibleConfig = {
      ...config,
      verifyCommands: [
        { name: 'cs-only', command: 'node -e "process.exit(0)"', whenChanged: ['**/*.cs'], lockGroup: 'dotnet', tier: 'full' },
        { name: 'free-check', command: 'node -e "process.exit(0)"', lockGroup: 'none', tier: 'full' },
      ],
    };
    const bothHeld = await withVerifyLock(repo, async () => withVerifyLock(repo, async () => {
      const wtRes = await verifyWorktreeTask({ repoRoot: repo, slug: 'task-none', config: bypassCfg, tier: 'full' });
      expect(wtRes.passed).toBe(true);
      expect(wtRes.steps.slice(-2).map((s) => s.detail)).toEqual(['skipped (no matching changed files)', 'free-check passed']);

      const forgeBypass = await runForgeTask({
        repoRoot: repo,
        slug: 'task-none',
        config: bypassCfg,
        surgeonFn: async (req) => {
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'none.ts'), 'export const N = 1;\n');
          return { summary: 'done', filesTouched: ['src/none.ts'], conversationId: 'conv-none' };
        },
      });
      expect(forgeBypass.verification.passed).toBe(true);
      return 'bypass-ok';
    }, { lockGroup: 'dotnet' }), { lockGroup: 'default' });
    expect(bothHeld).toBe('bypass-ok');

    // 4. runForgeTask emits group-specific queue message when waiting on held verify-dotnet.lock
    const dotnetAcquired = deferred();
    const releaseDotnet = deferred();
    const progressLines: string[] = [];
    const dotnetHolder = withVerifyLock(repo, async () => {
      dotnetAcquired.resolve();
      await releaseDotnet.promise;
    }, { lockGroup: 'dotnet' });
    await dotnetAcquired.promise;

    const forgeQueued = runForgeTask({
      repoRoot: repo,
      slug: 'task-none',
      config: { ...config, verifyCommands: [{ name: 'cs-test', command: 'node -e "process.exit(0)"', lockGroup: 'dotnet', tier: 'full' }] },
      progressMode: 'phase',
      onProgress: (line) => {
        progressLines.push(line);
        if (line.includes('verify queued (waiting for repo verify lock: dotnet)')) releaseDotnet.resolve();
      },
      surgeonFn: async (req) => {
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'dotnet.ts'), 'export const D = 2;\n');
        return { summary: 'done', filesTouched: ['src/dotnet.ts'], conversationId: 'conv-dn' };
      },
    });
    const [queuedRes] = await Promise.all([forgeQueued, dotnetHolder]);
    expect(queuedRes.verification.passed).toBe(true);
    expect(progressLines.some((l) => l.includes('verify queued (waiting for repo verify lock: dotnet)'))).toBe(true);
  });

  it.concurrent('runs copyIfMissing outside repo.lock so parallel worktree starts do not block on slow copies', async ({ task }) => {
    const { repo, config } = await createTempRepo(task.id);
    const copyConfig: CrucibleConfig = {
      ...config,
      worktree: { copyIfMissing: [{ from: '.cache/seed.txt', to: '.cache/seed.txt' }] },
    };
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(copyConfig, null, 2));
    fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n.crucible-runtime/\n.cache/\n');
    await runGit(repo, ['add', 'crucible.config.json', '.gitignore']);
    await runGit(repo, ['commit', '-m', 'configure copyIfMissing']);

    fs.mkdirSync(path.join(repo, '.cache'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.cache', 'seed.txt'), 'cached-payload');
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'slug-a.md'), '# Slug A\nCopy test.');
    fs.writeFileSync(path.join(repo, 'specs', 'slug-b.md'), '# Slug B\nCopy test.');

    let resolveEntered!: () => void;
    const copyEntered = new Promise<void>((r) => { resolveEntered = r; });
    let releaseCopy!: () => void;
    const releaseCopyPromise = new Promise<void>((r) => { releaseCopy = r; });
    let slugADone = false;

    const wtAPromise = startWorktree({
      repoRoot: repo,
      slug: 'slug-a',
      copyEntry: async (srcAbs, dstAbs) => {
        resolveEntered();
        await releaseCopyPromise;
        await fs.promises.cp(srcAbs, dstAbs, { recursive: true });
      },
    }).then((res) => {
      slugADone = true;
      return res;
    });

    await copyEntered;
    expect(fs.existsSync(path.join(repo, '.crucible-runtime', 'repo.lock'))).toBe(false);
    expect(await withRepoLock(repo, async () => 'lock-free', 2000)).toBe('lock-free');

    const wtB = await startWorktree({ repoRoot: repo, slug: 'slug-b' });
    expect(fs.readFileSync(path.join(wtB.worktreePath, '.cache', 'seed.txt'), 'utf8')).toBe('cached-payload');
    expect(slugADone).toBe(false);

    releaseCopy();
    const wtA = await wtAPromise;
    expect(slugADone).toBe(true);
    expect(fs.readFileSync(path.join(wtA.worktreePath, '.cache', 'seed.txt'), 'utf8')).toBe('cached-payload');
  });
});
