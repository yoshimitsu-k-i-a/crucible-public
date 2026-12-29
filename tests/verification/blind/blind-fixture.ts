import * as fs from 'node:fs';
import * as path from 'node:path';
import { DEFAULT_CONFIG } from '../../../src/config.js';
import type { CrucibleConfig } from '../../../src/types.js';
import { ensureNodeModulesJunction, runGit, startWorktree } from '../../../src/execution/worktree/worktree.js';
import { createCachedGitRepoFactory } from '../../helpers/git-repo-fixture.js';

/** Builds the CrucibleConfig used by blind-engine integration test repositories. */
export function buildBlindSampleConfig(maxProductionLines = 3000): CrucibleConfig {
  const base = structuredClone(DEFAULT_CONFIG);
  return {
    ...base,
    // Keep 2-model panel + consensus enabled inside legacy multi-evaluator fixture tests.
    evaluators: base.evaluators.map((e) => (e.id === 'codex' ? { ...e, optIn: false } : e)),
    reviewConsensus: { enabled: true },
    maxProductionLines,
    verifyCommands: [{ name: 'test', command: 'node -e "process.exit(0)"' }],
  };
}

/** Creates a worker-cached Git repository factory matching the blind-engine test fixture. */
export function createBlindSampleRepoFactory(): {
  createSampleTargetRepo: (tempRepos: string[], maxProductionLines?: number) => Promise<{ repo: string; config: CrucibleConfig }>;
  prepareCandidateWorktree: (repo: string, slug: string, implCode: string) => Promise<string>;
  dispose: () => void;
} {
  const factory = createCachedGitRepoFactory({
    prefix: 'crucible-panel-',
    userName: 'Crucible Test',
    userEmail: 'test@crucible.local',
    populate: (repo) => {
      const config = buildBlindSampleConfig(3000);
      fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'demo', version: '0.1.0', type: 'module', scripts: { test: 'node -e "process.exit(0)"' } }));
      fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(config, null, 2));
      fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n.crucible-runtime/\n');
      fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
      fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'src', 'base.ts'), 'export function ping(): string { return "pong"; }\n');
      fs.writeFileSync(path.join(repo, 'tests', 'base.test.ts'), 'import { expect, it } from "vitest";\nimport { ping } from "../src/base.js";\nit("ping", () => expect(ping()).toBe("pong"));\n');
    },
  });

  const createSampleTargetRepo = async (
    tempRepos: string[],
    maxProductionLines = 3000,
  ): Promise<{ repo: string; config: CrucibleConfig }> => {
    const repo = await factory.cloneRepo();
    tempRepos.push(repo);
    const config = buildBlindSampleConfig(maxProductionLines);
    if (maxProductionLines !== 3000) {
      fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(config, null, 2));
      await runGit(repo, ['add', 'crucible.config.json']);
      await runGit(repo, ['commit', '-m', 'update config']);
    }
    return { repo, config };
  };

  const prepareCandidateWorktree = async (repo: string, slug: string, implCode: string): Promise<string> => {
    const { worktreePath } = await startWorktree({ repoRoot: repo, slug, initSpec: true });
    ensureNodeModulesJunction(repo, worktreePath);
    fs.writeFileSync(path.join(worktreePath, 'specs', `${slug}.md`), '# Math\n`divide(a, b)` throws on b === 0.');
    fs.writeFileSync(path.join(worktreePath, 'src', 'math.ts'), implCode);
    await runGit(worktreePath, ['add', '.']);
    await runGit(worktreePath, ['commit', '-m', 'candidate']);
    return worktreePath;
  };

  return { createSampleTargetRepo, prepareCandidateWorktree, dispose: factory.dispose };
}
