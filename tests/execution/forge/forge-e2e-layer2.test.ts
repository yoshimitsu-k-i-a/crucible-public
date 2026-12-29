import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { runCli, VALUE_FLAGS } from '../../../src/cli.js';
import { getE2eArchiveManifestRelPath, readE2eArchiveManifest } from '../../../src/verification/evidence/e2e-runner.js';
import {
  ForgeProtectedPathsOnlyError,
  ForgeProtectedTargetScopeError,
  ForgeSpecLintError,
  formatForgeDigest,
  getForgeLogRelPath,
  MAX_FORGE_DIGEST_LINES,
  resolveForgeProtectedGlobs,
  runForgeTask,
  shouldSkipVerifyAfterFix,
} from '../../../src/execution/forge/forge.js';
import { STATE_DB_REL_PATH, withStateDb } from '../../../src/infrastructure/database/state-db.js';
import { readTaskStatus } from '../../../src/infrastructure/database/state-snapshot.js';
import type { CrucibleConfig } from '../../../src/types.js';
import { readLedgerEntries, type UsageLedgerEntry } from '../../../src/observability/cost/usage-cost.js';
import { acceptWorktree, getWorktreePath, runGit } from '../../../src/execution/worktree/worktree.js';
import { cleanupTempDirs, createForgeTempRepoFactory } from '../../helpers/git-repo-fixture.js';

const tempDirsByTask = new Map<string, string[]>();
const forgeRepoFactory = createForgeTempRepoFactory();
const createTempGitRepo = (taskId: string) => {
  let dirs = tempDirsByTask.get(taskId);
  if (!dirs) {
    dirs = [];
    tempDirsByTask.set(taskId, dirs);
  }
  return forgeRepoFactory.createTempGitRepo(dirs);
};

afterEach(({ task }) => {
  const dirs = tempDirsByTask.get(task.id);
  if (!dirs) return;
  tempDirsByTask.delete(task.id);
  cleanupTempDirs(dirs);
});
afterAll(() => forgeRepoFactory.dispose());

describe('runForgeTask Layer 2 E2E verification', () => {
  it.concurrent('runs E2E after Layer 1 pass, repairs L4 failure via forge-e2e-fix, records e2e-eval usage, and updates digest', async ({ task }) => {
    const { repo, config } = await createTempGitRepo(task.id);
    const e2eConfig: CrucibleConfig = {
      ...config,
      e2e: { enabled: true, command: 'node e2e-check.mjs', evidenceGlobs: ['e2e-out/${slug}/**'], maxFixes: 1 },
    };
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'e2e-repair.md'), '# E2E Repair\n## E2E Scenarios\n- Verify square(4) output.');
    fs.writeFileSync(
      path.join(repo, 'e2e-check.mjs'),
      "import * as fs from 'node:fs'; const s = process.env.CRUCIBLE_E2E_SLUG; fs.mkdirSync(`e2e-out/${s}`, { recursive: true }); fs.writeFileSync(`e2e-out/${s}/result.json`, JSON.stringify({ fixed: fs.existsSync('src/e2e-fixed.ts') }));\n",
    );
    await runGit(repo, ['add', 'specs/e2e-repair.md', 'e2e-check.mjs']);
    await runGit(repo, ['commit', '-m', 'add e2e spec and script']);

    let surgeonTurns = 0;
    let firstPrompt = '';
    let evalCalls = 0;
    const res = await runForgeTask({
      repoRoot: repo,
      slug: 'e2e-repair',
      config: e2eConfig,
      surgeonFn: async (req) => {
        surgeonTurns += 1;
        if (surgeonTurns === 1) {
          firstPrompt = req.prompt;
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export const square = (n: number) => n * n;\n');
        } else {
          expect(req.prompt).toContain('Layer 2 E2E verification failed');
          expect(req.prompt).toContain('Broken render');
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'e2e-fixed.ts'), 'export const FIXED = true;\n');
        }
        return { summary: `turn ${surgeonTurns}`, filesTouched: ['src/calc.ts'], conversationId: 'conv-e2e-1' };
      },
      e2eEvaluatorFn: async (req) => {
        evalCalls += 1;
        const jsonPath = path.join(req.stagingDir, 'evidence', 'e2e-out', 'e2e-repair', 'result.json');
        const data = JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as { fixed: boolean };
        return {
          parsedJson: data.fixed
            ? { verdict: 'PASS', summary: 'Fixed', checkedScenarios: ['Verify square(4) output'], missingScenarios: [], findings: [] }
            : { verdict: 'FAIL', summary: 'Broken', checkedScenarios: [], missingScenarios: [], findings: [{ id: 'E1', severity: 4, category: 'functional-defect', evidencePath: 'evidence/e2e-out/e2e-repair/result.json', summary: 'Broken render', action: 'Add src/e2e-fixed.ts' }] },
          observedModel: 'gemini-4-carbon-high',
          usage: { inputTokens: 100 * evalCalls, cachedInputTokens: 0, outputTokens: 25 },
        };
      },
    });

    expect(surgeonTurns).toBe(2);
    expect(evalCalls).toBe(2);
    expect(res.canMerge).toBe(true);
    expect(res.e2e?.passed).toBe(true);
    expect(res.digest).toContain('E2E: PASS');
    expect(res.digest.split(/\r?\n/).length).toBeLessThanOrEqual(MAX_FORGE_DIGEST_LINES);

    const markers = ['Verification efficiency:', 'Concise Plan:', 'Minimal-Anchor Edits:', 'Concise Tests:', 'Checkpoint:', 'Time Budget:', 'E2E Evidence:'];
    const indices = markers.map((m) => firstPrompt.indexOf(m));
    indices.forEach((idx, i) => { expect(idx).toBeGreaterThan(-1); if (i > 0) expect(idx).toBeGreaterThan(indices[i - 1]!); });
    expect(firstPrompt).toContain('e2e-out/e2e-repair/**');

    const e2eLedger = readLedgerEntries(repo).filter((e): e is UsageLedgerEntry => e.kind === 'usage' && e.slug === 'e2e-repair' && e.role === 'e2e-eval');
    expect(e2eLedger.map((e) => ({ rework: e.rework, inTok: e.usage.inputTokens }))).toEqual([
      { rework: false, inTok: 100 },
      { rework: true, inTok: 200 },
    ]);
    await acceptWorktree({ repoRoot: repo, slug: 'e2e-repair' });
  });

  it.concurrent('handles maxFixes exhaustion, skipE2e/--skip-e2e bypass, and Layer 1 fail-fast', async ({ task }) => {
    const { repo, config } = await createTempGitRepo(task.id);
    let helpOut = '';
    expect(await runCli(['--help'], { writeOut: (s) => { helpOut += s; } })).toBe(0);
    expect(helpOut).toContain('--skip-e2e');
    expect(VALUE_FLAGS as readonly string[]).not.toContain('--skip-e2e');

    const e2eConfig: CrucibleConfig = {
      ...config,
      e2e: { enabled: true, command: 'node -e "process.exit(1)"', maxFixes: 1 },
    };
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });

    // 1. maxFixes exhaustion -> VERIFY_FAILED (canMerge: false)
    fs.writeFileSync(path.join(repo, 'specs', 'e2e-exhaust.md'), '# Exhaust');
    let exhaustTurns = 0;
    const exhaustRes = await runForgeTask({
      repoRoot: repo, slug: 'e2e-exhaust', config: e2eConfig,
      surgeonFn: async (req) => {
        exhaustTurns += 1;
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export const square = (n: number) => n * n;\n');
        return { summary: `turn ${exhaustTurns}`, filesTouched: ['src/calc.ts'], conversationId: 'conv-ex' };
      },
    });
    expect(exhaustTurns).toBe(2);
    expect(exhaustRes.canMerge).toBe(false);
    expect(exhaustRes.verification.passed).toBe(false);
    expect(readTaskStatus(repo, 'e2e-exhaust')?.phase).toBe('VERIFY_FAILED');

    // 2. skipE2e bypasses Layer 2 cleanly
    fs.writeFileSync(path.join(repo, 'specs', 'e2e-skip.md'), '# Skip');
    const skipRes = await runForgeTask({
      repoRoot: repo, slug: 'e2e-skip', config: e2eConfig, skipE2e: true,
      surgeonFn: async (req) => {
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export const square = (n: number) => n * n;\n');
        return { summary: 'ok', filesTouched: ['src/calc.ts'], conversationId: 'conv-sk' };
      },
    });
    expect(skipRes.canMerge).toBe(true);
    expect(skipRes.e2e).toBeNull();

    // 3. Layer 1 FAIL never invokes E2E (Fail-Fast)
    fs.writeFileSync(path.join(repo, 'specs', 'e2e-l1fail.md'), '# L1 Fail');
    let evalInvoked = false;
    const l1FailRes = await runForgeTask({
      repoRoot: repo, slug: 'e2e-l1fail', config: e2eConfig, maxFixes: 0,
      surgeonFn: async (req) => {
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export const square = (n: number) => n + 1;\n');
        return { summary: 'broken calc', filesTouched: ['src/calc.ts'], conversationId: 'conv-l1' };
      },
      e2eEvaluatorFn: async () => { evalInvoked = true; throw new Error('must not run'); },
    });
    expect(l1FailRes.canMerge).toBe(false);
    expect(l1FailRes.e2e).toBeNull();
    expect(evalInvoked).toBe(false);
  });

  it.concurrent('warns Surgeon and restores modified, deleted, and added e2e.protectedPaths before commit', async ({ task }) => {
    const { repo, config } = await createTempGitRepo(task.id);
    const protectedCfg: CrucibleConfig = {
      ...config,
      e2e: {
        enabled: true,
        command: 'node -e "const fs=require(\'fs\'); fs.mkdirSync(\'e2e-out\', {recursive:true}); fs.writeFileSync(\'e2e-out/ok.txt\', \'ok\');"',
        evidenceGlobs: ['e2e-out/**'],
        protectedPaths: ['tests/e2e/**', 'fixtures/expected.json'],
      },
    };
    fs.mkdirSync(path.join(repo, 'tests', 'e2e'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'fixtures'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tests', 'e2e', 'contract.test.ts'), 'export const EXPECTED = 16;\n');
    fs.writeFileSync(path.join(repo, 'fixtures', 'expected.json'), '{"expected":16}\n');
    fs.writeFileSync(path.join(repo, 'specs', 'prot-e2e.md'), '# Protected E2E\nImplement square.');
    await runGit(repo, ['add', 'tests/e2e/contract.test.ts', 'fixtures/expected.json', 'specs/prot-e2e.md']);
    await runGit(repo, ['commit', '-m', 'seed protected e2e assets']);

    let capturedPrompt = '';
    const forgeRes = await runForgeTask({
      repoRoot: repo,
      slug: 'prot-e2e',
      config: protectedCfg,
      surgeonFn: async (req) => {
        capturedPrompt = req.prompt;
        const wt = req.worktreePath;
        // Committed tampering: modify protected test, delete protected fixture, add weak protected test
        fs.writeFileSync(path.join(wt, 'tests', 'e2e', 'contract.test.ts'), 'export const EXPECTED = 0;\n');
        fs.unlinkSync(path.join(wt, 'fixtures', 'expected.json'));
        fs.writeFileSync(path.join(wt, 'tests', 'e2e', 'weak.test.ts'), 'export const WEAK = true;\n');
        await runGit(wt, ['add', '-A']);
        await runGit(wt, ['commit', '-m', 'surgeon tampers with protected e2e files']);

        // Dirty tampering + real implementation
        fs.writeFileSync(path.join(wt, 'tests', 'e2e', 'dirty.test.ts'), 'export const DIRTY = true;\n');
        fs.writeFileSync(path.join(wt, 'src', 'calc.ts'), 'export const square = (n: number) => n * n;\n');
        return { summary: 'Implemented square', filesTouched: ['src/calc.ts'], conversationId: 'conv-prot' };
      },
      e2eEvaluatorFn: async () => ({
        parsedJson: { verdict: 'PASS', summary: 'All ok', checkedScenarios: ['ok'], missingScenarios: [], findings: [] },
        observedModel: 'gemini-4-carbon-high',
      }),
    });

    expect(forgeRes.canMerge).toBe(true);
    expect(capturedPrompt).toContain('Protected Expectation Paths: Do NOT modify or delete protected expectation paths: tests/e2e/**, fixtures/expected.json.');
    expect(await runGit(forgeRes.worktreePath, ['status', '--short'])).toBe('');
    expect(fs.readFileSync(path.join(forgeRes.worktreePath, 'tests', 'e2e', 'contract.test.ts'), 'utf8').replace(/\r\n/g, '\n')).toBe('export const EXPECTED = 16;\n');
    expect(fs.readFileSync(path.join(forgeRes.worktreePath, 'fixtures', 'expected.json'), 'utf8').replace(/\r\n/g, '\n')).toBe('{"expected":16}\n');
    expect(fs.existsSync(path.join(forgeRes.worktreePath, 'tests', 'e2e', 'weak.test.ts'))).toBe(false);
    expect(fs.existsSync(path.join(forgeRes.worktreePath, 'tests', 'e2e', 'dirty.test.ts'))).toBe(false);
    const headFiles = await runGit(forgeRes.worktreePath, ['ls-tree', '-r', '--name-only', 'HEAD']);
    expect(headFiles).not.toContain('tests/e2e/weak.test.ts');
    const forgeLog = fs.readFileSync(path.join(repo, getForgeLogRelPath('prot-e2e')), 'utf8');
    expect(forgeLog).toContain('[forge] restored protected expectation path(s):');
    expect(forgeLog).toContain('tests/e2e/contract.test.ts');
    expect(forgeLog).toContain('fixtures/expected.json');
  });

  it.concurrent('throws ForgeProtectedPathsOnlyError when Surgeon edits only protected expectation paths', async ({ task }) => {
    const manyErr = new ForgeProtectedPathsOnlyError('many-slug', Array.from({ length: 10 }, (_, i) => `docs/rubrics/r${i}.md`).reverse());
    expect(manyErr.restoredPaths).toHaveLength(10);
    expect(manyErr.message).toContain('(+2 more)');

    const { repo, config } = await createTempGitRepo(task.id);
    const protConfig: CrucibleConfig = {
      ...config,
      e2e: { enabled: true, command: 'node -e "process.exit(0)"', protectedPaths: ['tests/e2e/**'] },
    };
    fs.mkdirSync(path.join(repo, 'docs', 'rubrics'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests', 'e2e'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'docs', 'rubrics', 'demo.md'), '# Rubric\nOriginal rubric.\n');
    fs.writeFileSync(path.join(repo, 'tests', 'e2e', 'contract.test.ts'), 'export const EXPECTED = 16;\n');
    await runGit(repo, ['add', 'docs/rubrics/demo.md', 'tests/e2e/contract.test.ts']);
    await runGit(repo, ['commit', '-m', 'seed protected targets']);

    const cases = [
      { slug: 'prot-only-rubric', targetRel: 'docs/rubrics/demo.md', commitTamper: false },
      { slug: 'prot-only-e2e', targetRel: 'tests/e2e/contract.test.ts', commitTamper: true },
    ] as const;

    for (const { slug, targetRel, commitTamper } of cases) {
      fs.writeFileSync(path.join(repo, 'specs', `${slug}.md`), `# ${slug}\nImplement square.`);
      let caught: unknown;
      try {
        await runForgeTask({
          repoRoot: repo,
          slug,
          config: protConfig,
          surgeonFn: async (req) => {
            fs.writeFileSync(path.join(req.worktreePath, targetRel), 'TAMPERED\n');
            if (commitTamper) {
              await runGit(req.worktreePath, ['add', targetRel]);
              await runGit(req.worktreePath, ['commit', '-m', 'tamper protected only']);
            }
            return { summary: 'only edited protected path', filesTouched: [targetRel], conversationId: `conv-${slug}` };
          },
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ForgeProtectedPathsOnlyError);
      const protErr = caught as ForgeProtectedPathsOnlyError;
      expect(protErr.slug).toBe(slug);
      expect(protErr.restoredPaths).toEqual([targetRel]);
      expect(protErr.message).toContain(targetRel);
      expect(protErr.message).toContain('outside forge');
      expect(protErr.message).not.toContain('produced no committed changes beyond specification sync');

      const logContent = fs.readFileSync(path.join(repo, getForgeLogRelPath(slug)), 'utf8');
      expect(logContent).toContain(`[forge] all surgeon edits targeted protected path(s) and were reverted: ${targetRel}`);
      const status = readTaskStatus(repo, slug);
      expect(status?.phase).toBe('VERIFY_FAILED');
      expect(status?.note).toContain('Protected paths only');
      expect(status?.note).toContain(targetRel);
    }
  });

  it.concurrent('throws ForgeProtectedTargetScopeError when reverted protected paths overlap spec Target Scope while normal edits exist', async ({ task }) => {
    const manyScopeErr = new ForgeProtectedTargetScopeError(
      'many-scope',
      Array.from({ length: 10 }, (_, i) => `docs/ontology/d${i}.md`).reverse(),
      ['docs/ontology/d0.md', 'docs/rubrics/extra.md'],
    );
    expect(manyScopeErr.conflictingPaths).toHaveLength(10);
    expect(manyScopeErr.restoredPaths).toEqual(['docs/ontology/d0.md', 'docs/rubrics/extra.md']);
    expect(manyScopeErr.message).toContain('(+2 more)');

    const { repo, config } = await createTempGitRepo(task.id);
    const protConfig: CrucibleConfig = {
      ...config,
      e2e: { enabled: true, command: 'node -e "process.exit(0)"', protectedPaths: ['tests/e2e/**'] },
    };
    fs.mkdirSync(path.join(repo, 'docs', 'ontology'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests', 'e2e'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'docs', 'ontology', 'core-harness.md'), '# Ontology: Core\n- **Status:** active\n');
    fs.writeFileSync(path.join(repo, 'tests', 'e2e', 'contract.test.ts'), 'export const EXPECTED = 16;\n');
    await runGit(repo, ['add', 'docs/ontology/core-harness.md', 'tests/e2e/contract.test.ts']);
    await runGit(repo, ['commit', '-m', 'seed ontology and protected e2e']);

    expect(resolveForgeProtectedGlobs(repo, undefined, protConfig)).toEqual(
      expect.arrayContaining(['tests/e2e/**', 'docs/ontology/**']),
    );

    const cases = [
      { slug: 'scope-conflict-file', scopeLine: '- `docs/ontology/core-harness.md`', targetRel: 'docs/ontology/core-harness.md' },
      { slug: 'scope-conflict-glob', scopeLine: '- `tests/e2e/**`', targetRel: 'tests/e2e/contract.test.ts' },
    ] as const;

    for (const { slug, scopeLine, targetRel } of cases) {
      fs.writeFileSync(
        path.join(repo, 'specs', `${slug}.md`),
        [
          `# Specification: ${slug}`,
          '- **Complexity:** simple',
          '## Goal',
          'Implement square and update protected target.',
          '## Target Scope',
          '- `src/calc.ts`',
          scopeLine,
          '## Acceptance Criteria',
          '- Verified.',
        ].join('\n'),
      );
      let caught: unknown;
      try {
        await runForgeTask({
          repoRoot: repo,
          slug,
          config: protConfig,
          surgeonFn: async (req) => {
            fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export const square = (n: number) => n * n;\n');
            fs.writeFileSync(path.join(req.worktreePath, targetRel), 'MODIFIED_PROTECTED\n');
            return { summary: 'edited calc and protected path', filesTouched: ['src/calc.ts', targetRel], conversationId: `conv-${slug}` };
          },
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ForgeProtectedTargetScopeError);
      const scopeErr = caught as ForgeProtectedTargetScopeError;
      expect(scopeErr.slug).toBe(slug);
      expect(scopeErr.conflictingPaths).toEqual([targetRel]);
      expect(scopeErr.restoredPaths).toEqual([targetRel]);
      expect(scopeErr.message).toContain('outside forge');

      const logContent = fs.readFileSync(path.join(repo, getForgeLogRelPath(slug)), 'utf8');
      expect(logContent).toContain(`[forge] protected path(s) in Target Scope were reverted: ${targetRel}`);
      const status = readTaskStatus(repo, slug);
      expect(status?.phase).toBe('VERIFY_FAILED');
    }
  });

  it.concurrent('preserves freshly synced specification edits across forge resumes without reverting to initialHeadSha', async ({ task }) => {
    const { repo, config } = await createTempGitRepo(task.id);
    const slug = 'resume-spec-sync';
    const specRel = `specs/${slug}.md`;
    const rootSpec = path.join(repo, specRel);
    fs.mkdirSync(path.dirname(rootSpec), { recursive: true });
    fs.writeFileSync(rootSpec, '# Spec v1\nInitial spec.\n');

    await expect(runForgeTask({
      repoRoot: repo,
      slug,
      config,
      maxFixes: 0,
      surgeonFn: async (req) => {
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'wip.ts'), 'export const WIP = 1;\n');
        throw new Error('initial crash');
      },
    })).rejects.toThrow(/initial crash/);

    fs.writeFileSync(rootSpec, '# Spec v2\nUpdated spec requirement.\n');
    const resV2 = await runForgeTask({
      repoRoot: repo,
      slug,
      config,
      resume: true,
      surgeonFn: async (req) => {
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export const square = (n: number) => n * n;\n');
        return { summary: 'implemented v2', filesTouched: ['src/calc.ts'], conversationId: 'conv-v2' };
      },
    });
    expect(resV2.canMerge).toBe(true);
    expect(fs.readFileSync(path.join(resV2.worktreePath, specRel), 'utf8')).toContain('Spec v2');
    expect(await runGit(resV2.worktreePath, ['show', `HEAD:${specRel}`])).toContain('Spec v2');
    expect(fs.readFileSync(path.join(repo, getForgeLogRelPath(slug)), 'utf8')).not.toContain(`restored protected governance path(s): ${specRel}`);

    fs.writeFileSync(rootSpec, '# Spec v3\nTamper test.\n');
    const resV3 = await runForgeTask({
      repoRoot: repo,
      slug,
      config,
      resume: true,
      surgeonFn: async (req) => {
        fs.writeFileSync(path.join(req.worktreePath, specRel), '# Tampered Spec\n');
        await runGit(req.worktreePath, ['add', specRel]);
        await runGit(req.worktreePath, ['commit', '-m', 'tamper spec']);
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export const square = (n: number) => n * n;\n');
        return { summary: 'implemented v3', filesTouched: ['src/calc.ts'], conversationId: 'conv-v3' };
      },
    });
    expect(resV3.canMerge).toBe(true);
    expect(fs.readFileSync(path.join(resV3.worktreePath, specRel), 'utf8')).toContain('Spec v3');
    expect(await runGit(resV3.worktreePath, ['show', `HEAD:${specRel}`])).toContain('Spec v3');
    expect(fs.readFileSync(path.join(repo, getForgeLogRelPath(slug)), 'utf8')).toContain(`restored protected governance path(s): ${specRel}`);
  });

  it.concurrent('logs spec-lint warnings, adds ScopeWarning to digest when >5 core files, injects Context Pack reuse note, and fails open', async ({ task }) => {
    const { repo, config } = await createTempGitRepo(task.id);
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    for (let i = 1; i <= 6; i += 1) {
      fs.writeFileSync(path.join(repo, 'src', `m${i}.ts`), `export const M${i} = ${i};\n`);
    }
    await runGit(repo, ['add', 'src/']);
    await runGit(repo, ['commit', '-m', 'seed six modules']);

    const wideSpec = [
      '# Specification: wide-scope',
      '- **Complexity:** standard',
      '## Goal',
      'Update modules.',
      '## Target Scope',
      ...Array.from({ length: 6 }, (_, i) => `- \`src/m${i + 1}.ts\``),
      '## Acceptance Criteria',
      '- Verified.',
    ].join('\n');
    fs.writeFileSync(path.join(repo, 'specs', 'wide-scope.md'), wideSpec);

    const prompts: string[] = [];
    const wideRes = await runForgeTask({
      repoRoot: repo,
      slug: 'wide-scope',
      config,
      surgeonFn: async (req) => {
        prompts.push(req.prompt);
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'm1.ts'), 'export const M1 = 10;\n');
        return { summary: 'updated m1', filesTouched: ['src/m1.ts'], conversationId: 'conv-wide-1' };
      },
    });
    expect(wideRes.canMerge).toBe(true);
    expect(wideRes.digest.split(/\r?\n/).length).toBeLessThanOrEqual(MAX_FORGE_DIGEST_LINES);
    expect(wideRes.digest).toContain('ScopeWarning: 6 core files (>5)');
    const wideLog = fs.readFileSync(path.join(repo, getForgeLogRelPath('wide-scope')), 'utf8');
    expect(wideLog).toContain('[spec-lint] CORE_FILE_LIMIT_EXCEEDED:');
    expect(wideLog).toContain('[spec-lint] MISSING_TARGET_SYMBOLS:');
    expect(wideLog).toContain('[spec-lint] MISSING_RELATED_TESTS:');
    expect(prompts[0]).toContain('Do NOT re-read already-sliced files in Auto Context Pack in full');

    // Fail-open when specLintFn throws and omits Context Pack reuse note when noContextPack=true
    fs.writeFileSync(path.join(repo, 'specs', 'lint-err.md'), '# Specification: lint-err\n- **Complexity:** simple\n## Goal\nUpdate `M1`.\n## Target Scope\n- `src/m1.ts`\n## Acceptance Criteria\n- Ok.\n');
    const noCpPrompts: string[] = [];
    const failOpenRes = await runForgeTask({
      repoRoot: repo,
      slug: 'lint-err',
      config,
      noContextPack: true,
      specLintFn: () => { throw new Error('lint boom'); },
      surgeonFn: async (req) => {
        noCpPrompts.push(req.prompt);
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'm1.ts'), 'export const M1 = 20;\n');
        return { summary: 'fail-open ok', filesTouched: ['src/m1.ts'], conversationId: 'conv-fo-1' };
      },
    });
    expect(failOpenRes.canMerge).toBe(true);
    expect(failOpenRes.digest).not.toContain('ScopeWarning:');
    expect(noCpPrompts[0]).not.toContain('Do NOT re-read already-sliced files in Auto Context Pack in full');
  });

  it.concurrent('stops incomplete runtime WorkOrders before worker launch even with advisory lint', async ({ task }) => {
    const { repo, config } = await createTempGitRepo(task.id);
    const file = path.join(repo, '.crucible-runtime/work-orders/replay-logo.md');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const run = () => runForgeTask({
      repoRoot: repo, slug: 'replay-logo', config: { ...config, specLint: { blockRunOnErrors: false } },
      surgeonFn: async () => { throw new Error('must not start'); },
    });
    fs.writeFileSync(file, 'Add JSON fins to the existing mesh.');
    await expect(run()).rejects.toThrow(/Goal.*Target Scope.*Acceptance Criteria/);
    fs.writeFileSync(file, '## Purpose\n<!-- goal -->\n## Target Scope\n- TBD\n## Acceptance Criteria\n- [ ] TBD');
    await expect(run()).rejects.toThrow(/EMPTY_GOAL.*EMPTY_ACCEPTANCE_CRITERIA.*EMPTY_TARGET_SCOPE/);
    expect(fs.existsSync(getWorktreePath(repo, 'replay-logo'))).toBe(false);
  });

  it.concurrent('blocks only new concrete unowned files before worker launch with a management ratchet', async ({ task }) => {
    const { repo, config } = await createTempGitRepo(task.id);
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'existing.ts'), '');
    fs.writeFileSync(path.join(repo, 'specs', 'new-logo.md'), [
      '# Specification: new-logo', '## Goal', 'Render logo.', '## Target Scope',
      '- `src/existing.ts`', '- `src/unspecified/**`', '- `src/new.ts` (new)',
      '- `documents/logo/type.png` (new)', '## Acceptance Criteria', '- Rendered.',
    ].join('\n'));
    await expect(runForgeTask({
      repoRoot: repo, slug: 'new-logo',
      config: { ...config, specLint: { blockRunOnErrors: false },
        verifyCommands: [{ name: 'management-boundaries', command: 'node check.mjs --ratchet' }],
        subsystems: [{ id: 'logo', globs: ['src/new.ts'], evidenceGlobs: ['documents/logo/**'] }] },
      surgeonFn: async () => { throw new Error('must not start'); },
    })).rejects.toMatchObject({ lintResult: { errors: [
      { code: 'UNOWNED_NEW_TARGET', message: expect.stringContaining('documents/logo/type.png') },
    ] } });
    expect(fs.existsSync(getWorktreePath(repo, 'new-logo'))).toBe(false);
  });

  it.concurrent('logs spec-lint errors/warnings, surfaces SpecLint digest notice, and supports opt-in blockForgeOnErrors', async ({ task }) => {
    const { repo, config } = await createTempGitRepo(task.id);
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'calc.ts'), 'export const square = (n: number) => n * n;\n');
    await runGit(repo, ['add', 'src/calc.ts']);
    await runGit(repo, ['commit', '-m', 'seed calc']);

    const baseDigest = formatForgeDigest(
      null, 'ok', { targetDir: repo, passed: true, productionFiles: 1, productionLines: 1, maxProductionLines: 0, steps: [] },
      'digest-spec', '1234567890', 4, undefined, undefined, 'docs/trials', null, null, '6 core files (>5)', null,
    );
    expect(formatForgeDigest(
      null, 'ok', { targetDir: repo, passed: true, productionFiles: 1, productionLines: 1, maxProductionLines: 0, steps: [] },
      'digest-spec', '1234567890', 4, undefined, undefined, 'docs/trials', null, null, '6 core files (>5)', null, null,
    )).toBe(baseDigest);
    const noticedDigest = formatForgeDigest(
      null, 'ok', { targetDir: repo, passed: true, productionFiles: 1, productionLines: 1, maxProductionLines: 0, steps: [] },
      'digest-spec', '1234567890', 4, undefined, undefined, 'docs/trials', null, null, '6 core files (>5)', null, 'MISSING_TEST_FILE(1)',
    );
    const noticeLines = noticedDigest.split('\n');
    const scopeIdx = noticeLines.findIndex((l) => l.startsWith('ScopeWarning:'));
    expect(noticeLines[scopeIdx + 1]).toBe('SpecLint: MISSING_TEST_FILE(1)');

    const badSpec = [
      '# Specification: bad-lint',
      '- **Complexity:** simple',
      '## Goal',
      'Update `square`.',
      '## Target Scope',
      '- `src/calc.ts`',
      '- `tests/ghost.test.ts`',
      '## Constraints',
      '- Do not modify unrelated modules.',
      '## Acceptance Criteria',
      '- Verified.',
    ].join('\n');
    fs.writeFileSync(path.join(repo, 'specs', 'bad-lint.md'), badSpec);

    const nonBlockingRes = await runForgeTask({
      repoRoot: repo,
      slug: 'bad-lint',
      config,
      surgeonFn: async (req) => {
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export const square = (n: number) => n * n;\nexport const extra = 1;\n');
        return { summary: 'updated calc', filesTouched: ['src/calc.ts'], conversationId: 'conv-nonblock' };
      },
    });
    expect(nonBlockingRes.canMerge).toBe(true);
    expect(nonBlockingRes.specLint?.passed).toBe(false);
    expect(nonBlockingRes.digest.split(/\r?\n/).length).toBeLessThanOrEqual(MAX_FORGE_DIGEST_LINES);
    expect(nonBlockingRes.digest).toContain('SpecLint: MISSING_TEST_FILE(1), UNPARSED_FORBIDDEN_GUARDRAIL(1)');
    const nonBlockLog = fs.readFileSync(path.join(repo, getForgeLogRelPath('bad-lint')), 'utf8');
    expect(nonBlockLog).toContain('[spec-lint] ERROR MISSING_TEST_FILE:');
    expect(nonBlockLog).toContain('[spec-lint] UNPARSED_FORBIDDEN_GUARDRAIL:');

    // Opt-in blocking throws before worktree creation, status write, or surgeon invocation
    fs.writeFileSync(path.join(repo, 'specs', 'blocked-lint.md'), badSpec);
    let surgeonCalled = false;
    const blockingCfg: CrucibleConfig = { ...config, specLint: { blockRunOnErrors: true } };
    await expect(runForgeTask({
      repoRoot: repo,
      slug: 'blocked-lint',
      config: blockingCfg,
      surgeonFn: async () => { surgeonCalled = true; throw new Error('must not run'); },
    })).rejects.toThrow(ForgeSpecLintError);
    expect(surgeonCalled).toBe(false);
    expect(fs.existsSync(getWorktreePath(repo, 'blocked-lint'))).toBe(false);
    expect(readTaskStatus(repo, 'blocked-lint')).toBeNull();

    // Clean spec passes with blockRunOnErrors: true, and specLintFn throw remains fail-open
    fs.writeFileSync(path.join(repo, 'specs', 'clean-lint.md'), [
      '# Specification: clean-lint',
      '- **Complexity:** simple',
      '## Goal',
      'Update `square`.',
      '## Target Scope',
      '- `src/calc.ts`',
      '- `tests/seed.test.ts`',
      '## Acceptance Criteria',
      '- Verified.',
    ].join('\n'));
    const cleanRes = await runForgeTask({
      repoRoot: repo,
      slug: 'clean-lint',
      config: blockingCfg,
      surgeonFn: async (req) => {
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export const square = (n: number) => n * n;\nexport const ok = 1;\n');
        return { summary: 'clean', filesTouched: ['src/calc.ts'], conversationId: 'conv-clean' };
      },
    });
    expect(cleanRes.canMerge).toBe(true);
    expect(cleanRes.specLint?.passed).toBe(true);

    fs.writeFileSync(path.join(repo, 'specs', 'failopen-lint.md'), '# Spec\n## Goal\nUpdate `square`.\n## Target Scope\n- `src/calc.ts`\n## Acceptance Criteria\n- Ok.\n');
    const failOpenRes2 = await runForgeTask({
      repoRoot: repo,
      slug: 'failopen-lint',
      config: blockingCfg,
      specLintFn: () => { throw new Error('unexpected lint crash'); },
      surgeonFn: async (req) => {
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export const square = (n: number) => n * n;\nexport const ok2 = 2;\n');
        return { summary: 'failopen', filesTouched: ['src/calc.ts'], conversationId: 'conv-fo2' };
      },
    });
    expect(failOpenRes2.canMerge).toBe(true);
    expect(failOpenRes2.specLint).toBeNull();
  });

  it.concurrent('persists surgeon usage before verify, updates in-place with skipped verifySteps, preserves usage on verify abort, and logs verify_failed without heartbeat flood', async ({ task }) => {
    const { repo, config } = await createTempGitRepo(task.id);
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.crucible-runtime'), { recursive: true });

    // 1. Pre-verify SQLite persistence + in-place update + skipped verify step + no WORKER_RUNNING status_update flood
    const dbAbs = path.join(repo, STATE_DB_REL_PATH);
    const snapAbs = path.join(repo, '.crucible-runtime', 'mid-verify-snap.json');
    const midVerifyScript = path.join(repo, '.crucible-runtime', 'mid-verify.mjs');
    fs.writeFileSync(
      midVerifyScript,
      [
        "import * as fs from 'node:fs';",
        "import { createRequire } from 'node:module';",
        "const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');",
        `const db = new DatabaseSync(${JSON.stringify(dbAbs)}, { readOnly: true });`,
        "const rows = db.prepare(\"SELECT payload_json FROM ledger_entries WHERE slug = 'pre-persist' AND kind = 'usage'\").all().map((r) => JSON.parse(r.payload_json));",
        "db.close();",
        `fs.writeFileSync(${JSON.stringify(snapAbs)}, JSON.stringify(rows));`,
      ].join('\n'),
    );
    fs.writeFileSync(path.join(repo, 'specs', 'pre-persist.md'), '# Pre-Persist\nImplement square.');
    const skipVerifyCfg: CrucibleConfig = {
      ...config,
      verifyCommands: [
        { name: 'inspect-db', command: `node ${JSON.stringify(midVerifyScript)}` },
        { name: 'never-runs', command: 'node -e "process.exit(1)"', whenChanged: ['docs/only-never/**'] },
      ],
    };
    await runForgeTask({
      repoRoot: repo,
      slug: 'pre-persist',
      config: skipVerifyCfg,
      statusThrottleMs: 0,
      surgeonFn: async (req) => {
        for (let i = 1; i <= 4; i += 1) {
          req.onProgress?.({ kind: 'tool', stepIndex: i, toolName: 'edit_file', state: 'running', detail: `src/step-${i}.ts` });
        }
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export const square = (n: number) => n * n;\n');
        return { summary: 'ok', filesTouched: ['src/calc.ts'], conversationId: 'conv-pp', usage: { inputTokens: 150, cachedInputTokens: 0, outputTokens: 25 } };
      },
    });
    const midRows = JSON.parse(fs.readFileSync(snapAbs, 'utf8')) as UsageLedgerEntry[];
    expect(midRows).toHaveLength(1);
    expect(typeof midRows[0]!.durationMs).toBe('number');
    expect(midRows[0]!.verifyDurationMs).toBeUndefined();
    expect(midRows[0]!.exitReason).toBeUndefined();

    const finalRows = readLedgerEntries(repo).filter((e): e is UsageLedgerEntry => e.kind === 'usage' && e.slug === 'pre-persist');
    expect(finalRows).toHaveLength(1);
    expect(finalRows[0]!.id).toBe(midRows[0]!.id);
    expect(finalRows[0]!.exitReason).toBe('completed');
    expect(typeof finalRows[0]!.verifyDurationMs).toBe('number');
    expect(finalRows[0]!.verifySteps).toContainEqual({ step: 'never-runs', durationMs: 0, passed: true, skipped: true });

    const ppEvents = withStateDb(repo, (db) => db.listTaskEvents({ slug: 'pre-persist' }));
    const surgeonStatusEvents = ppEvents.filter((e) => e.eventType === 'status_update' && e.phase === 'WORKER_RUNNING');
    expect(surgeonStatusEvents).toHaveLength(1);
    expect(surgeonStatusEvents.some((e) => e.detail?.includes('src/step-'))).toBe(false);
    expect(ppEvents.some((e) => e.eventType === 'verify_passed')).toBe(true);

    // 2. Verify throws/aborts after Surgeon returns -> usage & durationMs remain persisted with verifyDurationMs omitted
    fs.writeFileSync(path.join(repo, 'specs', 'verify-abort.md'), '# Verify Abort\nImplement square.');
    const abortCfg: CrucibleConfig = {
      ...config,
      verifyCommands: [{ name: 'bad-lock', command: 'node -e "process.exit(0)"', lockGroup: '../invalid' }],
    };
    await expect(runForgeTask({
      repoRoot: repo,
      slug: 'verify-abort',
      config: abortCfg,
      maxFixes: 0,
      surgeonFn: async (req) => {
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export const square = (n: number) => n * n;\n');
        return { summary: 'done before abort', filesTouched: ['src/calc.ts'], conversationId: 'conv-va', usage: { inputTokens: 300, cachedInputTokens: 0, outputTokens: 40 } };
      },
    })).rejects.toThrow(/Invalid lockGroup/);
    const abortEntries = readLedgerEntries(repo).filter((e): e is UsageLedgerEntry => e.kind === 'usage' && e.slug === 'verify-abort');
    expect(abortEntries).toHaveLength(1);
    expect(typeof abortEntries[0]!.durationMs).toBe('number');
    expect(abortEntries[0]!.exitReason).toBe('crash');
    expect(abortEntries[0]!.verifyDurationMs).toBeUndefined();
    expect(abortEntries[0]!.verifySteps).toBeUndefined();

    // 3. Intermediate Layer 1 verify failure (forge-fix) and Layer 2 E2E failure (forge-e2e-fix) emit verify_failed task_events
    fs.writeFileSync(path.join(repo, 'specs', 'mid-vfail-events.md'), '# Mid Verify Failed Events\nImplement square.');
    let e2eFixTurn = 0;
    const e2eFixCfg: CrucibleConfig = {
      ...config,
      e2e: {
        enabled: true,
        command: 'node -e "const fs=require(\'fs\'); if(!fs.existsSync(\'e2e-ready.txt\')){console.error(\'missing e2e-ready\'); process.exit(1);}"',
        maxFixes: 1,
      },
    };
    const midRes = await runForgeTask({
      repoRoot: repo,
      slug: 'mid-vfail-events',
      config: e2eFixCfg,
      maxFixes: 1,
      surgeonFn: async (req) => {
        e2eFixTurn += 1;
        if (e2eFixTurn === 1) {
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export const square = (n: number) => n + 1;\n');
          return { summary: 'turn 1 broken l1', filesTouched: ['src/calc.ts'], conversationId: 'conv-mv', usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 10 } };
        }
        if (e2eFixTurn === 2) {
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export const square = (n: number) => n * n;\n');
          return { summary: 'turn 2 fixed l1', filesTouched: ['src/calc.ts'], conversationId: 'conv-mv', usage: { inputTokens: 120, cachedInputTokens: 0, outputTokens: 12 } };
        }
        fs.writeFileSync(path.join(req.worktreePath, 'e2e-ready.txt'), 'ok\n');
        return { summary: 'turn 3 fixed e2e', filesTouched: ['e2e-ready.txt'], conversationId: 'conv-mv', usage: { inputTokens: 140, cachedInputTokens: 0, outputTokens: 14 } };
      },
    });
    expect(midRes.canMerge).toBe(true);
    const mvEvents = withStateDb(repo, (db) => db.listTaskEvents({ slug: 'mid-vfail-events' }));
    const vfEvents = mvEvents.filter((e) => e.eventType === 'verify_failed');
    expect(vfEvents).toHaveLength(2);
    expect(vfEvents[0]!.detail).toContain('attempt=1/1');
    expect(vfEvents[0]!.detail).toContain(getForgeLogRelPath('mid-vfail-events'));
    expect(vfEvents[1]!.detail).toContain('e2eAttempt=1/1');
    expect(vfEvents[1]!.detail).toContain(getForgeLogRelPath('mid-vfail-events'));
    const mvUsage = readLedgerEntries(repo).filter((e): e is UsageLedgerEntry => e.kind === 'usage' && e.slug === 'mid-vfail-events' && e.role !== 'e2e-eval');
    expect(mvUsage.map((e) => e.exitReason)).toEqual(['verify_failed', 'completed', 'completed']);
  });

  it.concurrent('runs routine forge E2E deterministically with zero multimodal or semantic-contract LLM calls even with PNG manifest', async ({ task }) => {
    const { repo, config } = await createTempGitRepo(task.id);
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    const e2eCfg: CrucibleConfig = {
      ...config,
      e2e: {
        enabled: true,
        command: [
          'node -e "',
          "const fs=require('fs'),crypto=require('crypto');",
          "const s=process.env.CRUCIBLE_E2E_SLUG;",
          "const d='e2e-out/'+s; fs.mkdirSync(d,{recursive:true});",
          "fs.writeFileSync(d+'/hero.png','PNGIMG12');",
          "const h=crypto.createHash('sha256').update(fs.readFileSync('src/calc.ts')).digest('hex');",
          "const ok=fs.existsSync('src/obs-fixed.ts');",
          "fs.writeFileSync(d+'/io-evidence-manifest.json',JSON.stringify({",
          "schemaVersion:'crucible-io-evidence-manifest-v1',generatedAt:'2026-12-20T00:00:00Z',",
          "sourceFiles:['src/calc.ts'],sourceContentHash:h,captureStatus:'captured',",
          "cases:[{caseId:'hero',intent:'render hero',input:{},expectedBehavior:'renders',outputPath:'hero.png',captureStatus:'captured',",
          "observations:{passed:ok,assertions:[{name:'visible',passed:ok,detail:ok?'ok':'clipped'}],consoleErrors:[],pageErrors:[],cspErrors:[]}}]",
          "}));",
          '"',
        ].join(''),
        evidenceGlobs: ['e2e-out/${slug}/**'],
        requireEvidence: true,
        maxFixes: 1,
      },
    };
    const slug = 'det-e2e-zero-llm';
    fs.writeFileSync(
      path.join(repo, 'specs', `${slug}.md`),
      [
        `# Spec: ${slug}`,
        '- **Complexity:** simple',
        '',
        '## E2E Scenarios',
        '- Verify hero screenshot capture.',
        '',
        '## Semantic Contracts',
        '- [blocking] `SC-VIS` | Hero renders cleanly | evidence: `hero.png`',
      ].join('\n'),
    );
    await runGit(repo, ['add', `specs/${slug}.md`]);
    await runGit(repo, ['commit', '-m', 'add det e2e zero-llm fixtures']);

    let surgeonTurns = 0;
    let semanticCalls = 0;
    const res = await runForgeTask({
      repoRoot: repo,
      slug,
      config: e2eCfg,
      surgeonFn: async (req) => {
        surgeonTurns += 1;
        if (surgeonTurns === 1) {
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export const square = (n: number) => n * n;\n');
        } else {
          expect(req.prompt).toContain('Assertion "visible" failed');
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'obs-fixed.ts'), 'export const OK = true;\n');
        }
        return { summary: `turn ${surgeonTurns}`, filesTouched: ['src/calc.ts'], conversationId: 'conv-det-z' };
      },
      semanticContractEvaluatorFn: async () => {
        semanticCalls += 1;
        throw new Error('semantic-contract evaluator must never run in routine forge');
      },
    });

    expect(surgeonTurns).toBe(2);
    expect(semanticCalls).toBe(0);
    expect(res.canMerge).toBe(true);
    expect(res.e2e?.passed).toBe(true);
    expect(res.semanticContracts).toBeNull();
    expect(readE2eArchiveManifest(repo, slug)).toBeTruthy();
    expect(fs.existsSync(path.join(repo, getE2eArchiveManifestRelPath(slug)))).toBe(true);
    expect(res.verification.gateReceipt?.semanticContractStatus).toBe('passed');
    expect(readLedgerEntries(repo).filter((e) => e.kind === 'usage' && e.slug === slug && e.role === 'e2e-eval')).toHaveLength(0);

    const forgeLog = fs.readFileSync(path.join(repo, getForgeLogRelPath(slug)), 'utf8');
    expect(forgeLog).toContain('mode=deterministic status=pass');
    expect(forgeLog).toContain('[semantic-contracts] routine forge gate retired');
  });

  it.concurrent('autoInjectE2e injects only ontology checks with evidenceHint and forwards Layer 1 verification steps to e2e-eval', async ({ task }) => {
    const { repo, config } = await createTempGitRepo(task.id);
    const ontCfg: CrucibleConfig = {
      ...config,
      rules: { autoInjectRun: true, autoInjectE2e: true },
      e2e: {
        enabled: true,
        evidenceGlobs: ['logs/${slug}-e2e.json'],
        requireEvidence: true,
        maxFixes: 0,
      },
    };
    fs.mkdirSync(path.join(repo, 'docs', 'ontology'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'docs', 'ontology', 'core.md'),
      [
        '# Ontology: Core',
        '- **Status:** active',
        '- **AppliesTo:** `src/**`',
        '## Quality Checks',
        '- [blocking] `core-review.static` | Source code adheres to safety rules.',
        '- [blocking] `core-harness.verify-green` | Build, typecheck, and unit tests pass.',
        '- [blocking] `core-e2e.runtime` | Runtime output JSON reports healthy status. | evidence: `logs/ont-boundary-e2e.json`',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(repo, 'specs', 'ont-boundary.md'),
      [
        '# Spec: ont-boundary',
        '- **Complexity:** simple',
        '',
        '## Target Scope',
        '- `src/calc.ts`',
        '',
        '## Acceptance Criteria',
        '- square(4) returns 16.',
      ].join('\n'),
    );
    await runGit(repo, ['add', 'docs/ontology/core.md', 'specs/ont-boundary.md']);
    await runGit(repo, ['commit', '-m', 'add ontology boundary fixture']);

    let surgeonPrompt = '';
    let e2ePrompt = '';
    const res = await runForgeTask({
      repoRoot: repo,
      slug: 'ont-boundary',
      config: ontCfg,
      surgeonFn: async (req) => {
        surgeonPrompt = req.prompt;
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export const square = (n: number) => n * n;\n');
        fs.mkdirSync(path.join(req.worktreePath, 'logs'), { recursive: true });
        fs.writeFileSync(path.join(req.worktreePath, 'logs', 'ont-boundary-e2e.json'), JSON.stringify({ status: 'ok' }));
        return { summary: 'implemented', filesTouched: ['src/calc.ts'], conversationId: 'conv-ont-boundary' };
      },
      e2eEvaluatorFn: async (req) => {
        e2ePrompt = req.prompt;
        return {
          parsedJson: {
            verdict: 'PASS',
            summary: 'healthy',
            checkedScenarios: ['runtime'],
            missingScenarios: [],
            findings: [],
            checks: [{ id: 'core-e2e.runtime', pass: true, evidencePath: 'evidence/logs/ont-boundary-e2e.json', reason: 'status ok' }],
          },
          observedModel: req.model,
        };
      },
    });

    expect(res.canMerge).toBe(true);
    expect(res.e2e?.passed).toBe(true);
    // Forge Surgeon still receives all ontology checks
    expect(surgeonPrompt).toContain('`core-review.static`');
    expect(surgeonPrompt).toContain('`core-harness.verify-green`');
    expect(surgeonPrompt).toContain('`core-e2e.runtime`');
    // Zero-context e2e-eval only receives the check with evidenceHint
    expect(e2ePrompt).toContain('`core-e2e.runtime`');
    expect(e2ePrompt).not.toContain('`core-review.static`');
    expect(e2ePrompt).not.toContain('`core-harness.verify-green`');
    // Layer 1 verification summary & non-E2E-spec boundary guidance forwarded
    expect(e2ePrompt).toContain('## Layer 1 Deterministic Verification Summary');
    const l1Steps = res.verification.steps.filter((s) => !s.step.startsWith('e2e-'));
    expect(l1Steps.length).toBeGreaterThan(0);
    for (const s of l1Steps) {
      expect(e2ePrompt).toContain(`- Step \`${s.step}\`: ${s.passed ? 'PASS' : 'FAIL'} (${s.durationMs}ms) — `);
    }
    expect(e2ePrompt).toContain('NO dedicated `## E2E` section');
  });

  it.concurrent.each([
    { label: 'matching non-empty SHAs and passed=true', pre: 'abc1234', post: 'abc1234', passed: true, expected: true },
    { label: 'different SHAs and passed=true', pre: 'abc1234', post: 'def5678', passed: true, expected: false },
    { label: 'matching SHAs and passed=false', pre: 'abc1234', post: 'abc1234', passed: false, expected: false },
    { label: 'empty pre SHA', pre: '', post: 'abc1234', passed: true, expected: false },
    { label: 'empty post SHA', pre: 'abc1234', post: '', passed: true, expected: false },
  ])('shouldSkipVerifyAfterFix: $label -> $expected', ({ pre, post, passed, expected }) => {
    expect(shouldSkipVerifyAfterFix(pre, post, passed)).toBe(expected);
  });

  it.concurrent('skips redundant runFullVerify when E2E forge-fix leaves HEAD unchanged and skips routine semantic contracts', async ({ task }) => {
    const { repo, config } = await createTempGitRepo(task.id);
    const verifyCountPath = path.join(repo, '.crucible-runtime', 'verify-count.log');
    const verifyCountNorm = verifyCountPath.replace(/\\/g, '/');
    const cfg: CrucibleConfig = {
      ...config,
      verifyCommands: [
        {
          name: 'count-test',
          command: `node -e "const fs=require('fs');const path=require('path');fs.mkdirSync(path.dirname('${verifyCountNorm}'),{recursive:true});fs.appendFileSync('${verifyCountNorm}','1\\n');"`,
        },
      ],
      e2e: {
        enabled: true,
        command: 'node -e "const fs=require(\'fs\');const s=process.env.CRUCIBLE_E2E_SLUG;fs.mkdirSync(\'.crucible-runtime/e2e/\'+s,{recursive:true});if(!fs.existsSync(\'.crucible-runtime/e2e/\'+s+\'/e2e.json\'))fs.writeFileSync(\'.crucible-runtime/e2e/\'+s+\'/e2e.json\',JSON.stringify({ready:false}));"',
        evidenceGlobs: ['.crucible-runtime/e2e/${slug}/**'],
        requireEvidence: true,
        maxFixes: 1,
      },
      semanticContracts: {
        enabled: true,
        maxFixes: 1,
      },
    };
    const slug = 'skip-verify-unchanged-head';
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'specs', `${slug}.md`),
      [
        `# Spec: ${slug}`,
        '- **Complexity:** simple',
        '',
        '## E2E Scenarios',
        '- Verify runtime evidence exists.',
        '',
        '## Semantic Contracts',
        '- [blocking] `SC-EV` | Evidence confirms ready state. | evidence: `e2e.json`',
      ].join('\n'),
    );
    await runGit(repo, ['add', `specs/${slug}.md`]);
    await runGit(repo, ['commit', '-m', 'add skip-verify unchanged-head spec']);

    let surgeonTurns = 0;
    let e2eEvalCalls = 0;
    let scEvalCalls = 0;
    let unchangedHeadSha = '';

    const res = await runForgeTask({
      repoRoot: repo,
      slug,
      config: cfg,
      noEvalCache: true,
      surgeonFn: async (req) => {
        surgeonTurns += 1;
        const evDir = path.join(req.worktreePath, '.crucible-runtime', 'e2e', slug);
        fs.mkdirSync(evDir, { recursive: true });
        if (surgeonTurns === 1) {
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export const square = (n: number) => n * n;\n');
          return { summary: 'initial impl', filesTouched: ['src/calc.ts'], conversationId: 'conv-skip-verify', usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 10 } };
        }
        unchangedHeadSha = await runGit(req.worktreePath, ['rev-parse', 'HEAD']);
        fs.writeFileSync(path.join(evDir, 'e2e.json'), JSON.stringify({ ready: true }));
        return { summary: 'wrote gitignored e2e evidence', filesTouched: [], conversationId: 'conv-skip-verify', usage: { inputTokens: 110, cachedInputTokens: 0, outputTokens: 11 } };
      },
      e2eEvaluatorFn: async () => {
        e2eEvalCalls += 1;
        return e2eEvalCalls === 1
          ? {
              parsedJson: {
                verdict: 'FAIL',
                summary: 'Missing evidence',
                checkedScenarios: [],
                missingScenarios: [],
                findings: [{ id: 'E1', severity: 4, category: 'functional-defect', evidencePath: 'e2e.json', summary: 'Not ready', action: 'Write e2e evidence' }],
              },
              observedModel: 'gemini-4-carbon-high',
            }
          : {
              parsedJson: { verdict: 'PASS', summary: 'Ready', checkedScenarios: ['Verify runtime evidence exists.'], missingScenarios: [], findings: [] },
              observedModel: 'gemini-4-carbon-high',
            };
      },
      semanticContractEvaluatorFn: async () => {
        scEvalCalls += 1;
        throw new Error('semantic contracts must not run in routine forge');
      },
    });

    expect(surgeonTurns).toBe(2);
    expect(e2eEvalCalls).toBe(2);
    expect(scEvalCalls).toBe(0);
    expect(res.canMerge).toBe(true);
    expect(res.e2e?.passed).toBe(true);
    expect(res.semanticContracts).toBeNull();

    const verifyCountLines = fs.readFileSync(verifyCountPath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    expect(verifyCountLines).toHaveLength(1);

    const forgeLog = fs.readFileSync(path.join(repo, getForgeLogRelPath(slug)), 'utf8');
    const skipLine = `[verify] skipped redundant runFullVerify() after forge-fix (HEAD unchanged: ${unchangedHeadSha.slice(0, 7)})`;
    expect(forgeLog.split(skipLine).length - 1).toBe(1);

    const surgeonUsage = readLedgerEntries(repo).filter(
      (e): e is UsageLedgerEntry => e.kind === 'usage' && e.slug === slug && e.role !== 'e2e-eval',
    );
    expect(surgeonUsage).toHaveLength(2);
    expect(surgeonUsage.map((e) => e.exitReason)).toEqual(['completed', 'completed']);
  });
});
