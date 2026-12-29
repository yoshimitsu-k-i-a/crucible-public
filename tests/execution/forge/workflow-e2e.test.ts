import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { reverifyAllPendingTrials, runBlindTrial } from '../../../src/verification/blind/blind-engine.js';
import { DEFAULT_CONFIG } from '../../../src/config.js';
import type { RunnerRegistry } from '../../../src/execution/runners/process-runner.js';
import { OVERVIEW_FILE_NAME, readTaskStatus, RUNTIME_OVERVIEW_REL_PATH } from '../../../src/infrastructure/database/state-snapshot.js';
import type { CrucibleConfig } from '../../../src/types.js';
import { COST_REPORT_REL_PATH } from '../../../src/observability/cost/usage-cost.js';
import {
  acceptWorktree,
  discardWorktree,
  listPendingTrials,
  readTrialRecord,
  runGit,
  startWorktree,
} from '../../../src/execution/worktree/worktree.js';

const tempRepos: string[] = [];
const CRUCIBLE_NODE_MODULES = path.resolve(import.meta.dirname, '../../..', 'node_modules');

async function initTempRepo(): Promise<{ repo: string; config: CrucibleConfig; brainDir: string }> {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-e2e-'));
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-e2e-brain-'));
  tempRepos.push(repo, brainDir);
  await runGit(repo, ['init', '-b', 'main']);
  await runGit(repo, ['config', 'user.name', 'Crucible E2E']);
  await runGit(repo, ['config', 'user.email', 'e2e@crucible.local']);

  const config = structuredClone(DEFAULT_CONFIG);
  config.evaluators = config.evaluators.map((e) => (e.id === 'codex' ? { ...e, optIn: false } : e));
  config.verifyCommands = [{ name: 'test', command: 'node -e "process.exit(0)"' }];
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'e2e', version: '0.1.0', type: 'module', scripts: { test: 'node -e "process.exit(0)"' } }));
  fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(config, null, 2));
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n.crucible-runtime/\n');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'index.ts'), 'export const VERSION = 1;\n');
  fs.writeFileSync(path.join(repo, 'tests', 'index.test.ts'), 'import { expect, it } from "vitest";\nimport { VERSION } from "../src/index.js";\nit("v1", () => expect(VERSION).toBe(1));\n');
  await runGit(repo, ['add', '.']);
  await runGit(repo, ['commit', '-m', 'initial']);
  fs.symlinkSync(CRUCIBLE_NODE_MODULES, path.join(repo, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  return { repo, config, brainDir };
}

afterEach(() => {
  while (tempRepos.length > 0) {
    const dir = tempRepos.pop()!;
    for (const sub of [path.join(dir, 'node_modules')]) {
      try {
        if (fs.lstatSync(sub).isSymbolicLink()) fs.unlinkSync(sub);
      } catch { /* ignore */ }
    }
    const rt = path.join(dir, '.crucible-runtime');
    if (fs.existsSync(rt)) {
      for (const folder of ['worktrees', 'reverify']) {
        const subDir = path.join(rt, folder);
        if (!fs.existsSync(subDir)) continue;
        for (const entry of fs.readdirSync(subDir)) {
          try {
            const mods = path.join(subDir, entry, 'node_modules');
            if (fs.lstatSync(mods).isSymbolicLink()) fs.unlinkSync(mods);
          } catch { /* ignore */ }
        }
      }
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('Crucible Lifecycle E2E (start -> discard -> restart -> blind -> accept -> pending -> reverify)', () => {
  it('supports discarding a bad attempt cleanly, merging with deferred quota, and reverifying later', async () => {
    const { repo, config, brainDir } = await initTempRepo();

    // 1. First attempt: flawed implementation -> discard
    const first = await startWorktree({ repoRoot: repo, slug: 'greeter', initSpec: true });
    fs.writeFileSync(path.join(first.worktreePath, 'src', 'greeter.ts'), 'export function greet(): string { return "bad"; }\n');
    await runGit(first.worktreePath, ['add', '.']);
    await runGit(first.worktreePath, ['commit', '-m', 'flawed attempt']);

    const { discardReportPath } = await discardWorktree({
      repoRoot: repo,
      slug: 'greeter',
      reason: 'Wrong API contract; restarting cleanly',
      brainDir,
    });
    expect(fs.existsSync(path.join(repo, discardReportPath))).toBe(true);
    expect(fs.existsSync(first.worktreePath)).toBe(false);
    expect(await runGit(repo, ['branch', '--list', 'crucible/greeter'])).toBe('');

    // 2. Clean restart -> verify -> blind (with codex quota-deferred) -> accept
    const second = await startWorktree({ repoRoot: repo, slug: 'greeter', initSpec: true });
    fs.writeFileSync(path.join(second.worktreePath, 'specs', 'greeter.md'), '# Greeter\n`greet(name)` returns `Hello, <name>!`.');
    fs.writeFileSync(path.join(second.worktreePath, 'src', 'greeter.ts'), 'export function greet(name: string): string { return `Hello, ${name}!`; }\n');
    fs.writeFileSync(path.join(second.worktreePath, 'tests', 'greeter.test.ts'), 'import { expect, it } from "vitest";\nimport { greet } from "../src/greeter.js";\nit("greets", () => expect(greet("Brooks")).toBe("Hello, Brooks!"));\n');
    await runGit(second.worktreePath, ['add', '.']);
    await runGit(second.worktreePath, ['commit', '-m', 'clean implementation']);

    const acceptPayload = { recommendation: 'APPROVE', conceptualIntegrityScore: 10, summary: 'Simple and clear', discardRationale: '', findings: [] };
    const blackboxPayload = {
      targetedRisks: ['empty name handling'],
      testFileContent: 'import { expect, it } from "vitest";\nimport { greet } from "../src/greeter.js";\nit("greets world", () => expect(greet("World")).toBe("Hello, World!"));',
    };

    const initialRunners: RunnerRegistry = {
      agy: async (r) => ({ parsedJson: 'testFileContent' in (r.jsonSchema['properties'] as object) ? blackboxPayload : acceptPayload, observedModel: 'gemini-pro-orchestrator' }),
      codex: async () => { throw new Error('429 Too Many Requests: quota exceeded'); },
      claude: async (r) => ({ parsedJson: 'testFileContent' in (r.jsonSchema['properties'] as object) ? blackboxPayload : acceptPayload, observedModel: 'claude-opus-5-5' }),
    };

    const blindResult = await runBlindTrial({ repoRoot: repo, slug: 'greeter', config, runners: initialRunners });
    expect(blindResult.canMerge).toBe(true);
    expect(blindResult.pendingEvaluators).toEqual(['codex']);

    const accepted = await acceptWorktree({ repoRoot: repo, slug: 'greeter', brainDir });
    expect(accepted.pendingEvaluators).toEqual(['codex']);
    expect(fs.existsSync(second.worktreePath)).toBe(false);
    expect(listPendingTrials(repo).map((t) => t.slug)).toEqual(['greeter']);

    // 3. Reverify once Codex quota resets
    let codexInvoked = false;
    let agyInvokedOnReverify = false;
    const recoveredRunners: RunnerRegistry = {
      agy: async () => { agyInvokedOnReverify = true; return { parsedJson: acceptPayload, observedModel: 'x' }; },
      codex: async (r) => {
        codexInvoked = true;
        return { parsedJson: 'testFileContent' in (r.jsonSchema['properties'] as object) ? blackboxPayload : acceptPayload, observedModel: 'gpt-6.1-sol/ultra' };
      },
      claude: async () => ({ parsedJson: acceptPayload, observedModel: 'x' }),
    };

    const reverified = await reverifyAllPendingTrials({ repoRoot: repo, config, runners: recoveredRunners });
    expect(reverified).toHaveLength(1);
    expect(codexInvoked).toBe(true);
    expect(agyInvokedOnReverify).toBe(false);
    expect(listPendingTrials(repo)).toEqual([]);

    const saved = readTrialRecord(repo, 'greeter')!;
    expect(saved.mergedCommitSha).toBe(accepted.mergedCommitSha);
    expect(saved.pendingEvaluators).toEqual([]);
    expect(saved.postMergeRegression).toBe(false);
    expect(saved.evaluatorResults.every((e) => e.status === 'COMPLETED')).toBe(true);
    expect(fs.readFileSync(path.join(repo, RUNTIME_OVERVIEW_REL_PATH), 'utf8')).toContain('## 3. 直近の完了タスク');
    expect(fs.existsSync(path.join(repo, OVERVIEW_FILE_NAME))).toBe(false);
    expect(fs.existsSync(path.join(repo, 'docs/usage.jsonl'))).toBe(false);
    expect(fs.existsSync(path.join(repo, COST_REPORT_REL_PATH))).toBe(false);
    const touchedFiles = (await runGit(repo, ['log', '--name-only', '--format='])).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    expect(touchedFiles).not.toContain(OVERVIEW_FILE_NAME);
    expect(touchedFiles).not.toContain('docs/usage.jsonl');
    expect(touchedFiles).not.toContain(COST_REPORT_REL_PATH);
    expect(await runGit(repo, ['status', '--short'])).toBe('');
  });

  it('rejects detached/mismatched worktree branch and rolls back main + restores root spec on post-merge build failure', async () => {
    const { repo, config, brainDir } = await initTempRepo();
    config.verifyCommands = [
      {
        name: 'build',
        command: 'node -e "process.exit(require(\'node:fs\').existsSync(\'.crucible-runtime/fail-root-build\') ? 1 : 0)"',
      },
      { name: 'test', command: 'node -e "process.exit(0)"' },
    ];
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(config, null, 2));
    await runGit(repo, ['add', 'crucible.config.json']);
    await runGit(repo, ['commit', '-m', 'add build gate']);

    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    const rootSpecAbs = path.join(repo, 'specs', 'rb-task.md');
    const specText = '# Rollback Task\nReturn 42.\n';
    fs.writeFileSync(rootSpecAbs, specText);

    const { worktreePath } = await startWorktree({ repoRoot: repo, slug: 'rb-task' });
    fs.writeFileSync(path.join(worktreePath, 'src', 'rb.ts'), 'export const RB = 42;\n');
    await runGit(worktreePath, ['add', '.']);
    await runGit(worktreePath, ['commit', '-m', 'feat: rb']);
    const wtHeadSha = await runGit(worktreePath, ['rev-parse', 'HEAD']);

    const acceptAudit = { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'ok', discardRationale: '', findings: [] };
    const runners: RunnerRegistry = {
      agy: async () => ({ parsedJson: acceptAudit, observedModel: 'gemini-pro-orchestrator' }),
      codex: async () => ({ parsedJson: acceptAudit, observedModel: 'gpt-6.2-sol' }),
      claude: async () => ({ parsedJson: acceptAudit, observedModel: 'opus-5-5' }),
    };
    await runBlindTrial({ repoRoot: repo, slug: 'rb-task', config, mode: 'audit', runners });

    // 1. Detached HEAD or mismatched branch must be rejected before merging
    await runGit(worktreePath, ['checkout', '--detach', 'HEAD']);
    await expect(acceptWorktree({ repoRoot: repo, slug: 'rb-task', brainDir })).rejects.toThrow(/must be on branch "crucible\/rb-task"/);
    await runGit(worktreePath, ['checkout', '-b', 'wrong-branch']);
    await expect(acceptWorktree({ repoRoot: repo, slug: 'rb-task', brainDir })).rejects.toThrow(/must be on branch "crucible\/rb-task"/);
    await runGit(worktreePath, ['checkout', 'crucible/rb-task']);
    await runGit(worktreePath, ['branch', '-D', 'wrong-branch']);

    // 2. Post-merge root build failure must reset main to baseSha and preserve worktree, branch, status, trial, and untracked root spec
    const baseSha = await runGit(repo, ['rev-parse', 'HEAD']);
    const failMarker = path.join(repo, '.crucible-runtime', 'fail-root-build');
    fs.writeFileSync(failMarker, '1');

    await expect(acceptWorktree({ repoRoot: repo, slug: 'rb-task', brainDir })).rejects.toThrow(
      new RegExp(`Root build failed after merging "rb-task".*Rolled back "main" to ${baseSha.slice(0, 7)}`),
    );
    expect(await runGit(repo, ['rev-parse', 'HEAD'])).toBe(baseSha);
    expect(fs.existsSync(path.join(repo, 'src', 'rb.ts'))).toBe(false);
    expect(fs.readFileSync(rootSpecAbs, 'utf8')).toBe(specText);
    expect(fs.existsSync(worktreePath)).toBe(true);
    expect(await runGit(repo, ['rev-parse', 'refs/heads/crucible/rb-task'])).toBe(wtHeadSha);
    expect(readTaskStatus(repo, 'rb-task')).not.toBeNull();
    expect(readTrialRecord(repo, 'rb-task')?.mergedCommitSha).toBeNull();

    // 3. Clearing the failure marker allows a clean retry accept
    fs.rmSync(failMarker, { force: true });
    const accepted = await acceptWorktree({ repoRoot: repo, slug: 'rb-task', brainDir });
    expect(accepted.rootBuildRan).toBe(true);
    expect(fs.existsSync(path.join(repo, 'src', 'rb.ts'))).toBe(true);
    expect(fs.existsSync(worktreePath)).toBe(false);
    expect(await runGit(repo, ['status', '--short'])).toBe('');
  });
});
