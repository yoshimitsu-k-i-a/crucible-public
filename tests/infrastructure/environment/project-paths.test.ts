import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildAuditBundle, buildBlackboxPrompt, canRunVitestBlackbox, fileAuditPriority } from '../../../src/verification/review/bundle-builder.js';
import {
  DEFAULT_CONFIG, DEFAULT_PROJECT_PATHS, getSpecRelPath, isGovernanceRelPath, loadConfig,
  resolveProductionRoots, resolveProjectPaths,
} from '../../../src/config.js';
import { runForgeTask } from '../../../src/execution/forge/forge.js';
import { INIT_CRUCIBLE_MD, initWorkspace, OVERVIEW_FILE_NAME, renderOverviewMarkdown, RUNTIME_OVERVIEW_REL_PATH } from '../../../src/infrastructure/database/state-snapshot.js';
import type { CrucibleConfig } from '../../../src/types.js';
import {
  collectWorkspaceConversationUsage, extractSpecFeature, extractSpecModelHints, parseDiffNumstatFiles,
  readLedgerEntries, recordUsageEntry, RUNTIME_COST_REPORT_REL_PATH,
} from '../../../src/observability/cost/usage-cost.js';
import { computeTaskNetProductionLines, countProductionLines, verifyWorkspace } from '../../../src/verification/evidence/verifier.js';
import { acceptWorktree, discardWorktree, isAllowedRootTaskArtifact, runGit, startWorktree, writeTrialRecord } from '../../../src/execution/worktree/worktree.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');
const CRUCIBLE_NODE_MODULES = path.join(REPO_ROOT, 'node_modules');
const tempDirs: string[] = [];

function makeTempDir(prefix = 'crucible-paths-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function detachLinksRecursive(dir: string): void {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isSymbolicLink()) try { fs.unlinkSync(full); } catch { try { fs.rmdirSync(full); } catch { /* ignore */ } }
    else if (e.isDirectory()) detachLinksRecursive(full);
  }
}

async function initTempGitRepo(prefix = 'crucible-paths-git-'): Promise<string> {
  const repo = makeTempDir(prefix);
  await runGit(repo, ['init', '-b', 'main']);
  await runGit(repo, ['config', 'user.name', 'Crucible Paths Test']);
  await runGit(repo, ['config', 'user.email', 'paths@crucible.local']);
  return repo;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    detachLinksRecursive(dir);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('configurable project paths & LOC budget', () => {
  it('disables maxProductionLines (0) in DEFAULT_CONFIG and root crucible.config.json while preserving legacy parsing and maxTaskNetLines', () => {
    expect(DEFAULT_CONFIG.maxProductionLines).toBe(0);
    expect(DEFAULT_CONFIG.paths).toBeUndefined();
    const rootCfg = loadConfig(REPO_ROOT);
    expect(rootCfg.maxProductionLines).toBe(0);
    expect(rootCfg.maxTaskNetLines).toBe(0);
    const rawRoot = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'crucible.config.json'), 'utf8')) as { maxProductionLines: number; maxTaskNetLines: number };
    expect(rawRoot.maxProductionLines).toBe(0);
    expect(rawRoot.maxTaskNetLines).toBe(0);

    expect(INIT_CRUCIBLE_MD).not.toContain('maxProductionLines');
    expect(INIT_CRUCIBLE_MD).toContain('crucible cost sync');

    const tmpDir = makeTempDir();
    fs.writeFileSync(path.join(tmpDir, 'crucible.config.json'), JSON.stringify({ maxProductionLines: 3000 }));
    expect(loadConfig(tmpDir, {}).maxProductionLines).toBe(3000);
    fs.writeFileSync(path.join(tmpDir, 'crucible.config.json'), JSON.stringify({ maxProductionLines: -1 }));
    expect(() => loadConfig(tmpDir, {})).toThrow();
    expect(renderOverviewMarkdown(makeTempDir())).toContain('0 LOC (無制限)');
  });

  it('parses valid paths, omits paths when absent, and rejects unsafe or .crucible-runtime paths', () => {
    const emptyDir = makeTempDir();
    const absentCfg = loadConfig(emptyDir, {});
    expect(absentCfg).toEqual(DEFAULT_CONFIG);
    expect(Object.keys(absentCfg)).toEqual(Object.keys(DEFAULT_CONFIG));

    const cfgPath = path.join(emptyDir, 'crucible.config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
      paths: { specs: 'docs\\specs/', docs: 'docs/crucible', src: 'app/src/', tests: 'spec/tests' },
    }));
    const parsed = loadConfig(emptyDir, {});
    expect(parsed.paths).toEqual({ specs: 'docs/specs', docs: 'docs/crucible', src: 'app/src', tests: 'spec/tests' });

    for (const bad of [
      { paths: 'specs' },
      { paths: ['specs'] },
      { paths: { specs: '' } },
      { paths: { specs: '../escape' } },
      { paths: { docs: '/abs/docs' } },
      { paths: { src: 'C:\\abs\\src' } },
      { paths: { tests: '.git' } },
      { paths: { specs: '.git/hooks' } },
      { paths: { specs: '.crucible-runtime' } },
      { paths: { docs: ' .crucible-runtime ' } },
      { paths: { src: '.CRUCIBLE-RUNTIME/tmp' } },
      { paths: { tests: 'a\0b' } },
    ]) {
      fs.writeFileSync(cfgPath, JSON.stringify(bad));
      expect(() => loadConfig(emptyDir)).toThrow();
    }
  });

  it('resolves project paths with precedence: config.paths > short dir > full-name dir > short default', () => {
    const emptyDir = makeTempDir();
    expect(resolveProjectPaths(emptyDir)).toEqual(DEFAULT_PROJECT_PATHS);

    const fullOnly = makeTempDir();
    for (const d of ['specifications', 'documentation', 'source', 'test']) fs.mkdirSync(path.join(fullOnly, d), { recursive: true });
    expect(resolveProjectPaths(fullOnly)).toEqual({
      specsDir: 'specifications',
      docsDir: 'documentation',
      srcDir: 'source',
      testsDir: 'test',
      trialsDir: 'documentation/trials',
      discardsDir: 'documentation/discards',
      usageLedgerRel: 'documentation/usage.jsonl',
      costReportRel: 'documentation/cost-report.md',
    });

    // Short directory wins over full-name directory when both exist
    fs.mkdirSync(path.join(fullOnly, 'specs'));
    fs.mkdirSync(path.join(fullOnly, 'docs'));
    fs.mkdirSync(path.join(fullOnly, 'src'));
    fs.mkdirSync(path.join(fullOnly, 'tests'));
    expect(resolveProjectPaths(fullOnly)).toEqual(DEFAULT_PROJECT_PATHS);

    // Explicit config paths (including nested dirs) override existing dirs
    const nested = makeTempDir();
    for (const d of ['specs', 'docs', 'src', 'tests']) fs.mkdirSync(path.join(nested, d), { recursive: true });
    fs.writeFileSync(path.join(nested, 'crucible.config.json'), JSON.stringify({
      paths: { specs: 'docs/specs', docs: 'docs/crucible', src: 'app/src', tests: 'spec/tests' },
      loc: { roots: ['ignored-when-paths-src-set'] },
    }));
    expect(resolveProjectPaths(nested)).toEqual({
      specsDir: 'docs/specs',
      docsDir: 'docs/crucible',
      srcDir: 'app/src',
      testsDir: 'spec/tests',
      trialsDir: 'docs/crucible/trials',
      discardsDir: 'docs/crucible/discards',
      usageLedgerRel: 'docs/crucible/usage.jsonl',
      costReportRel: 'docs/crucible/cost-report.md',
    });

    // loc.roots[0] overrides auto-detected src/source when paths.src is unset
    expect(resolveProjectPaths(fullOnly, { loc: { roots: ['lib'] } }).srcDir).toBe('lib');
    expect(getSpecRelPath({ specsDir: 'docs/specs' }, 'my-slug')).toBe('docs/specs/my-slug.md');
    expect(isGovernanceRelPath('docs/crucible/trials/a.json', resolveProjectPaths(nested))).toBe(true);
    expect(isGovernanceRelPath('docs/crucible/knowledge/example.md', resolveProjectPaths(nested))).toBe(true);
    expect(isGovernanceRelPath('docs/knowledge/example.md')).toBe(true);
    expect(isGovernanceRelPath('docs/specs/a.md', resolveProjectPaths(nested))).toBe(true);
    expect(isGovernanceRelPath('app/src/a.ts', resolveProjectPaths(nested))).toBe(false);

    const customDocsPaths = resolveProjectPaths(fullOnly, { paths: { docs: 'records/docs' } });
    expect(isGovernanceRelPath('records/docs/knowledge/card.md', customDocsPaths)).toBe(true);
    expect(isGovernanceRelPath('docs/knowledge/card.md', customDocsPaths)).toBe(false);
  });

  it('initWorkspace pins detected full-name aliases without duplicating standard dirs and preserves standard empty repos', () => {
    const aliasRepo = makeTempDir();
    fs.mkdirSync(path.join(aliasRepo, 'specifications'));
    fs.mkdirSync(path.join(aliasRepo, 'documentation'));
    const aliasRes = initWorkspace(aliasRepo);

    expect(aliasRes.created).toContain('specifications/.gitkeep');
    expect(aliasRes.created).toContain('documentation/trials/.gitkeep');
    expect(aliasRes.created).toContain('documentation/discards/.gitkeep');
    expect(fs.existsSync(path.join(aliasRepo, 'specs'))).toBe(false);
    expect(fs.existsSync(path.join(aliasRepo, 'docs'))).toBe(false);

    const writtenCfg = JSON.parse(fs.readFileSync(path.join(aliasRepo, 'crucible.config.json'), 'utf8')) as CrucibleConfig;
    expect(writtenCfg.paths).toEqual({ specs: 'specifications', docs: 'documentation' });

    const secondRun = initWorkspace(aliasRepo);
    expect(secondRun.created).toEqual([]);
    expect(secondRun.refreshed).toEqual([]);
    expect(secondRun.preserved).toContain('crucible.config.json');
    expect(secondRun.preserved).toContain('specifications/.gitkeep');

    const stdRepo = makeTempDir();
    initWorkspace(stdRepo);
    const stdRaw = JSON.parse(fs.readFileSync(path.join(stdRepo, 'crucible.config.json'), 'utf8')) as Record<string, unknown>;
    expect(stdRaw['paths']).toBeUndefined();
    expect(stdRaw).toEqual(DEFAULT_CONFIG);
  });

  it('auto-detects source/ for LOC counting & verifyWorkspace and enforces loc.roots > paths.src > src/ > source/', async () => {
    const repo = await initTempGitRepo();
    fs.mkdirSync(path.join(repo, 'source'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'custom'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'explicit'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'source', 'a.ts'), 'export const A = 1;\nexport const B = 2;\n');
    fs.writeFileSync(path.join(repo, 'custom', 'c.ts'), 'export const C = 1;\n');
    fs.writeFileSync(path.join(repo, 'explicit', 'e.ts'), 'export const E1 = 1;\nexport const E2 = 2;\nexport const E3 = 3;\n');
    fs.writeFileSync(path.join(repo, '.gitignore'), '.crucible-runtime/\n');
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'init']);

    expect(resolveProductionRoots(repo)).toEqual(['source']);
    expect(countProductionLines(repo)).toEqual({ files: 1, lines: 2 });
    expect(resolveProductionRoots(repo, undefined, { src: 'custom' })).toEqual(['custom']);
    expect(countProductionLines(repo, undefined, { src: 'custom' })).toEqual({ files: 1, lines: 1 });
    expect(resolveProductionRoots(repo, { roots: ['explicit'] }, { src: 'custom' })).toEqual(['explicit']);
    expect(countProductionLines(repo, { roots: ['explicit'] }, { src: 'custom' })).toEqual({ files: 1, lines: 3 });

    const verFail = await verifyWorkspace(repo, { maxProductionLines: 1, evaluatorTimeoutMs: 10_000 });
    expect(verFail.passed).toBe(false);
    expect(verFail.productionLines).toBe(2);

    fs.writeFileSync(path.join(repo, 'source', 'b.ts'), 'export const X = 1;\nexport const Y = 2;\n');
    expect(await computeTaskNetProductionLines(repo, 'main')).toBe(2);
    expect(await computeTaskNetProductionLines(repo, 'main', undefined, { src: 'custom' })).toBe(0);
  });

  it('supports end-to-end workflow with auto-detected full-name aliases (specifications/documentation/source/test)', async () => {
    const repo = await initTempGitRepo();
    const emptyBrainDir = makeTempDir('crucible-paths-brain-');
    const config = structuredClone(DEFAULT_CONFIG);
    config.verifyCommands = [{ name: 'test', command: 'node -e "process.exit(0)"' }];
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'alias-e2e', version: '0.1.0', type: 'module', scripts: { test: 'node -e "process.exit(0)"' } }));
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(config, null, 2));
    fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n.crucible-runtime/\n');
    for (const d of ['specifications', 'documentation', 'source', 'test']) fs.mkdirSync(path.join(repo, d), { recursive: true });
    fs.writeFileSync(path.join(repo, 'source', 'seed.ts'), 'export const SEED = 1;\n');
    fs.writeFileSync(path.join(repo, 'test', 'seed.test.ts'), 'import { expect, it } from "vitest";\nimport { SEED } from "../source/seed.js";\nit("seed", () => expect(SEED).toBe(1));\n');
    fs.writeFileSync(
      path.join(repo, 'specifications', 'add-math.md'),
      '# Spec\n- **Feature:** math-core\n- **Complexity:** simple\n- **Model:** gemini-pro-orchestrator-neon\n- **Effort:** default\nAdd `double(n)`.\n',
    );
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'init alias repo']);
    fs.symlinkSync(CRUCIBLE_NODE_MODULES, path.join(repo, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');

    expect(extractSpecFeature(repo, 'add-math')).toBe('math-core');
    expect(extractSpecModelHints(repo, 'add-math')).toEqual({ complexity: 'simple', model: 'gemini-pro-orchestrator-neon', effort: 'default' });
    expect(isAllowedRootTaskArtifact('specifications/add-math.md', 'add-math', repo)).toBe(true);
    expect(isAllowedRootTaskArtifact('documentation/usage.jsonl', 'add-math', repo)).toBe(true);
    expect(isAllowedRootTaskArtifact('specs/add-math.md', 'add-math', repo)).toBe(false);

    const forgeRes = await runForgeTask({
      repoRoot: repo,
      slug: 'add-math',
      config,
      surgeonFn: async (req) => {
        expect(req.prompt).toContain('specifications/add-math.md');
        expect(req.prompt).toContain('documentation/trials/');
        fs.mkdirSync(path.join(req.worktreePath, 'documentation', 'trials'), { recursive: true });
        fs.writeFileSync(path.join(req.worktreePath, 'documentation', 'trials', 'tamper.json'), '{"bad":true}');
        fs.writeFileSync(path.join(req.worktreePath, 'specifications', 'add-math.md'), '# Tampered');
        fs.writeFileSync(path.join(req.worktreePath, 'source', 'math.ts'), 'export const double = (n: number): number => n * 2;\n');
        fs.writeFileSync(path.join(req.worktreePath, 'test', 'math.test.ts'), 'import { expect, it } from "vitest";\nimport { double } from "../source/math.js";\nit("doubles", () => expect(double(3)).toBe(6));\n');
        return {
          summary: 'Added double()',
          filesTouched: ['source/math.ts'],
          conversationId: 'conv-alias-1',
          usage: { inputTokens: 1000, cachedInputTokens: 500, outputTokens: 200 },
        };
      },
    });
    expect(forgeRes.canMerge).toBe(true);
    expect(fs.existsSync(path.join(forgeRes.worktreePath, 'documentation', 'trials', 'tamper.json'))).toBe(false);
    expect(fs.readFileSync(path.join(forgeRes.worktreePath, 'specifications', 'add-math.md'), 'utf8')).toContain('math-core');

    const accepted = await acceptWorktree({ repoRoot: repo, slug: 'add-math', brainDir: emptyBrainDir });
    expect(accepted.mergedCommitSha).toBeTruthy();
    expect(fs.existsSync(path.join(repo, RUNTIME_COST_REPORT_REL_PATH))).toBe(true);
    expect(fs.existsSync(path.join(repo, RUNTIME_OVERVIEW_REL_PATH))).toBe(true);
    expect(fs.existsSync(path.join(repo, OVERVIEW_FILE_NAME))).toBe(false);
    expect(fs.existsSync(path.join(repo, 'documentation', 'usage.jsonl'))).toBe(false);
    expect(fs.existsSync(path.join(repo, 'documentation', 'cost-report.md'))).toBe(false);
    expect(fs.existsSync(path.join(repo, 'docs'))).toBe(false);
    expect(readLedgerEntries(repo).some((e) => e.kind === 'lifecycle' && e.event === 'merge' && e.slug === 'add-math')).toBe(true);

    const overview = renderOverviewMarkdown(repo);
    expect(overview).toContain(RUNTIME_COST_REPORT_REL_PATH);
    expect(overview).toContain('specifications/<slug>.md');

    // Discard path stores post-mortem in SQLite + .crucible-runtime/discards/ without polluting Git
    fs.writeFileSync(path.join(repo, 'specifications', 'drop-me.md'), '# Drop\nDiscard test.');
    await startWorktree({ repoRoot: repo, slug: 'drop-me' });
    const disc = await discardWorktree({ repoRoot: repo, slug: 'drop-me', reason: 'alias discard test', brainDir: emptyBrainDir });
    expect(disc.discardReportPath.startsWith('.crucible-runtime/discards/')).toBe(true);
    expect(fs.existsSync(path.join(repo, disc.discardReportPath))).toBe(true);
    expect(renderOverviewMarkdown(repo)).toContain(disc.discardReportPath);
    expect(await runGit(repo, ['status', '--short'])).toBe('');
  });

  it('supports custom nested paths across worktree, forge, accept, discard, bundle-builder, and transcript attribution', async () => {
    const repo = await initTempGitRepo();
    const config: CrucibleConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      paths: { specs: 'docs/specs', docs: 'docs/crucible', src: 'app/src', tests: 'spec/tests' },
      verifyCommands: [{ name: 'test', command: 'node -e "process.exit(0)"' }],
    };
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'nested-e2e', version: '0.1.0', type: 'module', scripts: { test: 'node -e "process.exit(0)"' } }));
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(config, null, 2));
    fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n.crucible-runtime/\n');
    for (const d of ['docs/specs', 'docs/crucible/discards', 'app/src', 'spec/tests']) fs.mkdirSync(path.join(repo, d), { recursive: true });
    fs.writeFileSync(path.join(repo, 'app', 'src', 'seed.ts'), 'export const S = 1;\n');
    fs.writeFileSync(path.join(repo, 'spec', 'tests', 'seed.test.ts'), 'import { expect, it } from "vitest";\nimport { S } from "../../app/src/seed.js";\nit("s", () => expect(S).toBe(1));\n');
    fs.writeFileSync(path.join(repo, 'docs', 'crucible', 'discards', '20261119-0000-old.md'), '# Discard\n- **Reason:** Avoid bloated class\n');
    fs.writeFileSync(path.join(repo, 'docs', 'specs', 'nested-feat.md'), '# Spec\n- **Feature:** nested-api\n- **Complexity:** standard\nAdd `greet(name)`.');
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'init nested repo']);
    fs.symlinkSync(CRUCIBLE_NODE_MODULES, path.join(repo, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');

    const paths = resolveProjectPaths(repo, config);
    expect(isAllowedRootTaskArtifact('docs/specs/nested-feat.md', 'nested-feat', repo)).toBe(true);
    expect(isAllowedRootTaskArtifact('docs/specs/sub/nested-feat.md', 'nested-feat', repo)).toBe(false);
    expect(isAllowedRootTaskArtifact('docs/crucible/usage.jsonl', 'nested-feat', repo)).toBe(true);
    expect(fileAuditPriority('docs/crucible/trials/nested-feat.json', paths)).toBe(3);
    expect(fileAuditPriority('spec/tests/greet.test.ts', paths)).toBe(1);
    expect(fileAuditPriority('app/src/greet.ts', paths)).toBe(0);

    const wt = await startWorktree({ repoRoot: repo, slug: 'nested-feat', config });
    expect(wt.specPath).toBe('docs/specs/nested-feat.md');
    expect(isAllowedRootTaskArtifact('docs/crucible/trials/nested-feat.json', 'nested-feat', repo)).toBe(true);

    const baseSha = await runGit(wt.worktreePath, ['rev-parse', 'HEAD']);
    const forgeRes = await runForgeTask({
      repoRoot: repo,
      slug: 'nested-feat',
      config,
      surgeonFn: async (req) => {
        fs.writeFileSync(path.join(req.worktreePath, 'app', 'src', 'greet.ts'), 'export function greet(name: string): string { return `hi ${name}`; }\n');
        fs.writeFileSync(path.join(req.worktreePath, 'spec', 'tests', 'greet.test.ts'), 'import { expect, it } from "vitest";\nimport { greet } from "../../app/src/greet.js";\nit("greets", () => expect(greet("x")).toBe("hi x"));\n');
        return { summary: 'Added greet', filesTouched: ['app/src/greet.ts'], conversationId: 'conv-nested-1', usage: { inputTokens: 800, cachedInputTokens: 200, outputTokens: 100 } };
      },
    });
    expect(forgeRes.canMerge).toBe(true);

    // Also verify bundle-builder + blackbox prompt + trial writing with custom paths
    expect(await canRunVitestBlackbox(wt.worktreePath, baseSha, paths)).toBe(true);
    const bbPrompt = await buildBlackboxPrompt({ worktreePath: wt.worktreePath, baseCommitSha: baseSha, specRelPath: 'docs/specs/nested-feat.md', maxBundleBytes: 64_000, testsDir: paths.testsDir, projectPaths: paths });
    expect(bbPrompt).toContain('spec/tests/__crucible_blind__.test.ts');
    expect(bbPrompt).toContain('Import path from `spec/tests/`: `../../app/src/greet.js`');

    // Commit a simulated trial/cost file inside worktree to verify buildAuditBundle excludes them
    fs.mkdirSync(path.join(wt.worktreePath, 'docs', 'crucible', 'trials'), { recursive: true });
    fs.writeFileSync(path.join(wt.worktreePath, 'docs', 'crucible', 'trials', 'nested-feat.json'), '{}');
    fs.writeFileSync(path.join(wt.worktreePath, 'docs', 'crucible', 'usage.jsonl'), '{"ignored":true}\n');
    await runGit(wt.worktreePath, ['add', 'docs/crucible/trials/nested-feat.json', 'docs/crucible/usage.jsonl']);
    await runGit(wt.worktreePath, ['commit', '-m', 'add nested gov artifacts']);

    const auditBundle = await buildAuditBundle({ repoRoot: repo, worktreePath: wt.worktreePath, baseCommitSha: baseSha, specRelPath: 'docs/specs/nested-feat.md', maxBundleBytes: 64_000, projectPaths: paths });
    expect(auditBundle.prompt).toContain('Prior Discard Lessons');
    expect(auditBundle.prompt).toContain('Avoid bloated class');
    expect(auditBundle.prompt).toContain('app/src/greet.ts');
    expect(auditBundle.prompt).not.toContain('docs/crucible/trials/nested-feat.json');
    expect(auditBundle.prompt).not.toContain('docs/crucible/usage.jsonl');

    // Revert the simulated governance commit before acceptWorktree
    await runGit(wt.worktreePath, ['reset', '--hard', 'HEAD~1']);

    writeTrialRecord(repo, {
      schemaVersion: 'crucible-task-review-v1', slug: 'nested-feat', specPath: 'docs/specs/nested-feat.md', baseRef: 'main',
      baseCommitSha: baseSha, candidateCommitSha: await runGit(wt.worktreePath, ['rev-parse', 'HEAD']), mergedCommitSha: null,
      mode: 'audit', deterministicPassed: true, overallRecommendation: 'APPROVE', canMerge: true, postMergeRegression: false,
      pendingEvaluators: [],
      evaluatorResults: [{
        evaluatorId: 'antigravity', label: 'Agy', provider: 'agy', model: 'm', effort: 'high',
        required: true, quotaExempt: false, status: 'COMPLETED', durationMs: 1, observedModel: 'm',
        quotaReason: null, errorMessage: null, blackbox: null,
        audit: { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'ok', discardRationale: null, findings: [] },
      }],
      createdAt: '2026-11-20T00:00:00Z', updatedAt: '2026-11-20T00:00:00Z',
    }, 4, config);
    expect(fs.existsSync(path.join(repo, '.crucible-runtime', 'trials', 'nested-feat.md'))).toBe(true);
    expect(fs.existsSync(path.join(repo, 'docs', 'crucible', 'trials', 'nested-feat.json'))).toBe(false);

    const accepted = await acceptWorktree({ repoRoot: repo, slug: 'nested-feat', brainDir: makeTempDir('crucible-paths-brain-') });
    expect(accepted.mergedCommitSha).toBeTruthy();
    expect(fs.existsSync(path.join(repo, RUNTIME_COST_REPORT_REL_PATH))).toBe(true);
    expect(fs.existsSync(path.join(repo, 'docs', 'crucible', 'usage.jsonl'))).toBe(false);
    expect(fs.existsSync(path.join(repo, 'docs', 'crucible', 'cost-report.md'))).toBe(false);
    expect(fs.existsSync(path.join(repo, 'docs', 'usage.jsonl'))).toBe(false);

    // parseDiffNumstatFiles excludes custom governance paths and keeps default paths when default is passed
    const sampleDiff = '5\t1\tdocs/specs/nested-feat.md\n3\t0\tdocs/crucible/trials/a.json\n10\t2\tapp/src/greet.ts\n';
    expect(parseDiffNumstatFiles(sampleDiff, paths)).toEqual([{ filePath: 'app/src/greet.ts', added: 10, deleted: 2 }]);

    // collectWorkspaceConversationUsage matches custom specsDir and ignores custom governance paths
    const attrBrainDir = makeTempDir('crucible-paths-attr-brain-');
    const transcript = path.join(attrBrainDir, 'conv-custom', '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, [
      JSON.stringify({ type: 'USER_INPUT', content: 'Review docs/specs/nested-feat.md please' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator-neon', input_tokens: 100, cache_read_tokens: 0, output_tokens: 10, tool_calls: [
        { name: 'read_file', args: { TargetFile: path.join(repo, 'docs', 'crucible', 'cost-report.md') } },
        { name: 'read_file', args: { TargetFile: path.join(repo, 'app', 'src', 'greet.ts') } },
      ] }),
    ].join('\n'));
    const attrRes = collectWorkspaceConversationUsage({ repoRoot: repo, brainDir: attrBrainDir, sinceHours: 24, config });
    expect(attrRes.entries).toHaveLength(1);
    expect(attrRes.entries[0]?.referencedSlugs).toEqual(['nested-feat']);
    expect(attrRes.entries[0]?.artifacts).toEqual(['app']);

    // recordUsageEntry writes to SQLite + .crucible-runtime/cost-report.md without creating docs/crucible/usage.jsonl
    recordUsageEntry(repo, { slug: 'nested-feat', role: 'plan', provider: 'agy', model: 'gemini-pro-orchestrator-neon', usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 5 } }, config);
    expect(readLedgerEntries(repo, config).length).toBeGreaterThanOrEqual(2);
    expect(fs.existsSync(path.join(repo, 'docs', 'crucible', 'usage.jsonl'))).toBe(false);
  });

  it('auto-imports legacy custom paths.docs usage.jsonl into SQLite without mutating the legacy file', () => {
    const repo = makeTempDir();
    const customConfig: Pick<CrucibleConfig, 'paths'> = { paths: { docs: 'documentation' } };
    const legacyUsagePath = path.join(repo, 'documentation', 'usage.jsonl');
    const legacyLine = `${JSON.stringify({
      id: 'leg-doc-1', kind: 'usage', timestamp: '2026-11-22T01:00:00.000Z',
      slug: 'legacy-doc', feature: 'legacy-doc', role: 'run', provider: 'agy',
      model: 'gemini-pro-orchestrator-neon', billing: 'subscription', rework: false,
      usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 10 },
    })}\n`;
    fs.mkdirSync(path.dirname(legacyUsagePath), { recursive: true });
    fs.writeFileSync(legacyUsagePath, legacyLine, 'utf8');

    expect(readLedgerEntries(repo, customConfig).map((e) => e.id)).toEqual(['leg-doc-1']);
    recordUsageEntry(repo, {
      slug: 'new-doc', role: 'plan', provider: 'agy', model: 'gemini-pro-orchestrator-neon',
      usage: { inputTokens: 50, cachedInputTokens: 0, outputTokens: 5 },
    }, { ...DEFAULT_CONFIG, ...customConfig });

    expect(readLedgerEntries(repo, customConfig)).toHaveLength(2);
    expect(fs.readFileSync(legacyUsagePath, 'utf8')).toBe(legacyLine);
    expect(fs.existsSync(path.join(repo, 'documentation', 'cost-report.md'))).toBe(false);
    expect(fs.existsSync(path.join(repo, RUNTIME_COST_REPORT_REL_PATH))).toBe(true);
  });
});
