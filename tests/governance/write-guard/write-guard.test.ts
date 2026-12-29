import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../../../src/cli.js';
import { parseSpecForPlan } from '../../../src/intelligence/indexing/code-index-spec.js';
import { DEFAULT_CONFIG, loadConfig } from '../../../src/config.js';
import { runForgeTask } from '../../../src/execution/forge/forge.js';
import { lintSpecMarkdown } from '../../../src/governance/protocol/spec-lint.js';
import { readTaskStatus, updateTaskOverview } from '../../../src/infrastructure/database/state-snapshot.js';
import {
  buildGateReceipt,
  buildTaskContract,
  computeVerificationSurfaceHash,
  computeVerifyConfigHash,
  isVerificationSurfacePath,
  matchesGateReceipt,
} from '../../../src/governance/protocol/task-contract.js';
import type { CrucibleConfig, GateReceipt, WriteGuardConfig } from '../../../src/types.js';
import { verifyWorkspace } from '../../../src/verification/evidence/verifier.js';
import {
  computeNormalizedSpecHash,
  evaluateSpecWriteGuard,
  formatWriteGuardPromptConstraint,
  formatWriteGuardStepResult,
  hasExistingTestLockDirective,
} from '../../../src/governance/write-guard/write-guard.js';
import { acceptWorktree, listWorktreeChangedFiles, resolveTaskSpecPath, runGit, startWorktree, verifyWorktreeTask } from '../../../src/execution/worktree/worktree.js';
import { cleanupTempDirs, createCachedGitRepoFactory } from '../../helpers/git-repo-fixture.js';

const DEFAULT_VERIFY_CMD = 'node -e "process.exit(0)"';
const tempDirs: string[] = [];

const wgRepoFactory = createCachedGitRepoFactory({
  prefix: 'crucible-wg-repo-',
  userName: 'Crucible Test',
  userEmail: 'test@crucible.local',
  populate: (repo) => {
    const config: CrucibleConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      verifyCommands: [{ name: 'check', command: DEFAULT_VERIFY_CMD }],
    };
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(config, null, 2));
    fs.writeFileSync(path.join(repo, '.gitignore'), '.crucible-runtime/\n');
    fs.writeFileSync(path.join(repo, 'src', 'allowed.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(repo, 'src', 'cli.ts'), 'export const cli = 1;\n');
    fs.writeFileSync(path.join(repo, 'src', 'other.ts'), 'export const other = 1;\n');
  },
});

function mkTempDir(prefix = 'crucible-wg-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  cleanupTempDirs(tempDirs);
});

afterAll(() => {
  wgRepoFactory.dispose();
});

const SAMPLE_SPEC = [
  '# Specification: demo-task',
  '',
  '## Target Scope',
  '',
  '- `src/allowed.ts` (modify `writeGuard?` and **bold** marker)',
  '- `src/sub/*.ts`',
  '- **Out of Scope:**',
  '  - Do **NOT** modify `src/cli.ts`, `src/legacy/**`, or `vscode-extension/**`.',
  '',
  '## Details',
  '',
  '- Do **NOT** modify `src/inline-forbidden.ts`.',
].join('\n');

const ABSTRACT_SPEC = [
  '# Specification: abstract-task',
  '',
  '## Goal',
  '',
  'Refactor internal error messaging cleanly.',
].join('\n');

async function initTempGitRepo(specSlug: string, specMarkdown: string, verifyCmd = DEFAULT_VERIFY_CMD): Promise<{ repo: string; config: CrucibleConfig }> {
  const repo = await wgRepoFactory.cloneRepo({ linkNodeModules: false });
  tempDirs.push(repo);

  const config: CrucibleConfig = {
    ...structuredClone(DEFAULT_CONFIG),
    verifyCommands: [{ name: 'check', command: verifyCmd }],
  };
  if (verifyCmd !== DEFAULT_VERIFY_CMD) {
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(config, null, 2));
  }
  fs.writeFileSync(path.join(repo, 'specs', `${specSlug}.md`), specMarkdown);
  await runGit(repo, ['add', '.']);
  await runGit(repo, ['commit', '-m', 'spec']);
  return { repo, config };
}

describe('spec-write-guard unit tests', () => {
  it('hardens parseSpecForPlan for bolded prohibitions and ignores ** and optional property tokens', () => {
    const parsed = parseSpecForPlan(SAMPLE_SPEC, 'specs/demo-task.md');
    expect(parsed.forbiddenPaths).toEqual(expect.arrayContaining(['src/cli.ts', 'src/inline-forbidden.ts']));
    expect(parsed.forbiddenGlobs).toEqual(expect.arrayContaining(['src/legacy/**', 'vscode-extension/**']));
    expect(parsed.allowedFiles).toEqual(['src/allowed.ts']);
    expect(parsed.allowedGlobs).toEqual(['src/sub/*.ts']);
    expect(parsed.allowedGlobs).not.toContain('**');
    expect(parsed.allowedGlobs).not.toContain('writeGuard?');
    expect(parsed.forbiddenGlobs).not.toContain('**');
  });

  it.each<{
    name: string;
    changedFiles: string[];
    deletedFiles?: string[];
    config?: WriteGuardConfig;
    specMarkdown?: string;
    expected: {
      enabled: boolean;
      passed: boolean;
      checkedFiles: number;
      exemptFiles?: string[];
      blockingKinds?: string[];
      advisoryFiles?: string[];
    };
  }>([
    {
      name: 'forbidden-only blocks exact forbidden path (case-insensitive) and normalizes paths',
      changedFiles: ['./SRC/CLI.TS', '\\src\\allowed.ts', 'src/allowed.ts'],
      config: { mode: 'forbidden-only' },
      expected: { enabled: true, passed: false, checkedFiles: 2, blockingKinds: ['forbidden-path'] },
    },
    {
      name: 'forbidden-only blocks forbidden glob and inline bolded prohibition',
      changedFiles: ['src/legacy/old.ts', 'src/inline-forbidden.ts'],
      config: { mode: 'forbidden-only' },
      expected: { enabled: true, passed: false, checkedFiles: 2, blockingKinds: ['forbidden-path', 'forbidden-glob'] },
    },
    {
      name: 'extraForbiddenGlobs blocks matching path even if in allowedFiles',
      changedFiles: ['src/allowed.ts'],
      config: { extraForbiddenGlobs: ['src/allowed.*'] },
      expected: { enabled: true, passed: false, checkedFiles: 1, blockingKinds: ['extra-forbidden'] },
    },
    {
      name: 'governance files are exempt and do not trigger violations',
      changedFiles: ['specs/demo-task.md', 'overview.md', 'docs/trials/demo-task.json', '.crucible-runtime/crucible.db', 'src/allowed.ts'],
      expected: {
        enabled: true,
        passed: true,
        checkedFiles: 1,
        exemptFiles: ['.crucible-runtime/crucible.db', 'docs/trials/demo-task.json', 'overview.md', 'specs/demo-task.md'],
        blockingKinds: [],
      },
    },
    {
      name: 'forbidden-only emits non-blocking advisory for out-of-scope edits',
      changedFiles: ['src/allowed.ts', 'src/unrelated.ts'],
      config: { mode: 'forbidden-only' },
      expected: { enabled: true, passed: true, checkedFiles: 2, blockingKinds: [], advisoryFiles: ['src/unrelated.ts'] },
    },
    {
      name: 'default scoped-strict blocks outside-allowed when Target Scope is declared while allowing tests',
      changedFiles: ['src/allowed.ts', 'tests/demo.test.ts', 'src/unrelated.ts'],
      expected: { enabled: true, passed: false, checkedFiles: 3, blockingKinds: ['outside-allowed'] },
    },
    {
      name: 'default scoped-strict remains permissive on legacy specs without Target Scope',
      changedFiles: ['src/anything.ts'],
      specMarkdown: ABSTRACT_SPEC,
      expected: { enabled: true, passed: true, checkedFiles: 1, blockingKinds: [] },
    },
    {
      name: 'strict mode blocks out-of-scope edits while allowing Target Scope, extraAllowedGlobs, and tests',
      changedFiles: ['src/allowed.ts', 'src/sub/mod.ts', 'src/extra.ts', 'tests/demo.test.ts', 'src/unrelated.ts'],
      config: { mode: 'strict', extraAllowedGlobs: ['src/extra.ts'] },
      expected: { enabled: true, passed: false, checkedFiles: 5, blockingKinds: ['outside-allowed'] },
    },
    {
      name: 'strict mode with allowTestFiles=false blocks test files outside Target Scope',
      changedFiles: ['tests/demo.test.ts'],
      config: { mode: 'strict', allowTestFiles: false },
      expected: { enabled: true, passed: false, checkedFiles: 1, blockingKinds: ['outside-allowed'] },
    },
    {
      name: 'forbidden always overrides allowTestFiles=true and allowedFiles',
      changedFiles: ['src/legacy/legacy.test.ts'],
      config: { mode: 'strict', allowTestFiles: true },
      expected: { enabled: true, passed: false, checkedFiles: 1, blockingKinds: ['forbidden-glob'] },
    },
    {
      name: 'strict mode skips allowlist checks on abstract spec without allowed rules',
      changedFiles: ['src/anything.ts'],
      config: { mode: 'strict' },
      specMarkdown: ABSTRACT_SPEC,
      expected: { enabled: true, passed: true, checkedFiles: 1, blockingKinds: [] },
    },
    {
      name: 'off mode disables evaluation completely',
      changedFiles: ['src/cli.ts'],
      config: { mode: 'off' },
      expected: { enabled: false, passed: true, checkedFiles: 0, blockingKinds: [] },
    },
  ])('$name', ({ changedFiles, deletedFiles, config, specMarkdown, expected }) => {
    const res = evaluateSpecWriteGuard({
      specMarkdown: specMarkdown ?? SAMPLE_SPEC,
      specPath: 'specs/demo-task.md',
      changedFiles,
      ...(deletedFiles ? { deletedFiles } : {}),
      ...(config ? { config } : {}),
    });
    expect(res.enabled).toBe(expected.enabled);
    expect(res.passed).toBe(expected.passed);
    expect(res.checkedFiles).toBe(expected.checkedFiles);
    if (expected.exemptFiles) expect(res.exemptFiles).toEqual(expected.exemptFiles);
    if (expected.blockingKinds) expect(res.blockingViolations.map((v) => v.kind)).toEqual(expected.blockingKinds);
    if (expected.advisoryFiles) expect(res.advisoryViolations.map((v) => v.filePath)).toEqual(expected.advisoryFiles);
  });

  it('formats actionable step results and prompt constraints', () => {
    const failEval = evaluateSpecWriteGuard({
      specMarkdown: SAMPLE_SPEC,
      changedFiles: ['src/cli.ts'],
    });
    const failStep = formatWriteGuardStepResult(failEval, 7);
    expect(failStep.step).toBe('spec-write-guard');
    expect(failStep.passed).toBe(false);
    expect(failStep.detail).toContain('src/cli.ts [forbidden-path: src/cli.ts]');
    expect(failStep.detail).toContain('Revert');

    const advEval = evaluateSpecWriteGuard({
      specMarkdown: SAMPLE_SPEC,
      changedFiles: ['src/unrelated.ts'],
      config: { mode: 'forbidden-only' },
    });
    const advStep = formatWriteGuardStepResult(advEval, 3);
    expect(advStep.passed).toBe(true);
    expect(advStep.detail).toContain('Advisory');
    expect(advStep.detail).toContain('src/unrelated.ts [outside-allowed: Target Scope]');

    expect(formatWriteGuardPromptConstraint({ specMarkdown: SAMPLE_SPEC, config: { mode: 'off' } })).toBeNull();
    expect(formatWriteGuardPromptConstraint({ specMarkdown: ABSTRACT_SPEC })).toBeNull();
    const forbiddenPrompt = formatWriteGuardPromptConstraint({ specMarkdown: SAMPLE_SPEC, config: { mode: 'forbidden-only' } });
    expect(forbiddenPrompt).toContain('src/cli.ts');
    expect(forbiddenPrompt).not.toContain('Strict Target Scope');
    const defaultPrompt = formatWriteGuardPromptConstraint({ specMarkdown: SAMPLE_SPEC });
    expect(defaultPrompt).toContain('Strict Target Scope');
    expect(defaultPrompt).toContain('src/allowed.ts');
    expect(defaultPrompt).toContain('plus NEW test files only; do NOT modify existing test files outside Target Scope');
    expect(formatWriteGuardPromptConstraint({
      specMarkdown: SAMPLE_SPEC,
      config: { allowExistingTestFiles: true },
    })).toContain('(plus matching test files)');
    const noTestPrompt = formatWriteGuardPromptConstraint({
      specMarkdown: SAMPLE_SPEC,
      config: { allowTestFiles: false },
    });
    expect(noTestPrompt).not.toContain('matching test files');
    expect(noTestPrompt).not.toContain('NEW test files');

    const lockPrompt = formatWriteGuardPromptConstraint({
      specMarkdown: `${ABSTRACT_SPEC}\n\nKeep all existing test files intact.\n`,
    });
    expect(lockPrompt).toBe('Write Guard Existing Test Lock: Do NOT modify or delete existing test files outside Target Scope.');
  });

  it('validates writeGuard config in loadConfig and rejects invalid values', () => {
    const dir = mkTempDir('crucible-wg-cfg-');
    const cfgPath = path.join(dir, 'crucible.config.json');

    fs.writeFileSync(cfgPath, JSON.stringify({
      writeGuard: {
        mode: 'scoped-strict',
        allowTestFiles: true,
        allowExistingTestFiles: true,
      },
    }));
    expect(loadConfig(dir, {}).writeGuard).toEqual({
      mode: 'scoped-strict',
      allowTestFiles: true,
      allowExistingTestFiles: true,
    });

    fs.writeFileSync(cfgPath, JSON.stringify({
      writeGuard: {
        mode: 'strict',
        allowTestFiles: false,
        extraForbiddenGlobs: ['src/locked/**'],
        extraAllowedGlobs: ['docs/*.md'],
      },
    }));
    const valid = loadConfig(dir, {});
    expect(valid.writeGuard).toEqual({
      mode: 'strict',
      allowTestFiles: false,
      extraForbiddenGlobs: ['src/locked/**'],
      extraAllowedGlobs: ['docs/*.md'],
    });
    expect('allowExistingTestFiles' in (valid.writeGuard ?? {})).toBe(false);

    expect(() => {
      fs.writeFileSync(cfgPath, JSON.stringify({ writeGuard: { mode: 'enforced' } }));
      loadConfig(dir, {});
    }).toThrow(/scoped-strict/);

    const invalidCases: unknown[] = [
      'strict',
      { mode: 'enforced' },
      { allowTestFiles: 'yes' },
      { allowExistingTestFiles: 'yes' },
      { allowExistingTestFiles: 1 },
      { allowExistingTestFiles: null },
      { extraForbiddenGlobs: ['../secret.ts'] },
      { extraForbiddenGlobs: ['/abs/path.ts'] },
      { extraAllowedGlobs: ['.git/config'] },
      { extraAllowedGlobs: ['bad\0glob'] },
    ];
    for (const writeGuard of invalidCases) {
      fs.writeFileSync(cfgPath, JSON.stringify({ writeGuard }));
      expect(() => loadConfig(dir, {})).toThrow();
    }
  });

  it('handles Japanese numbered sections, bare-filename prohibitions, content-only bullets, and config/evidences scopes', () => {
    const jpSpec = [
      '# Spec: jp-guard',
      '1. **編集許可ファイル（3 ファイル限定）**:',
      '- `simulation/Fauna/SampleCleanroomV48/SampleCleanroom.cs`',
      '- `crucible.config.json`',
      '- `evidences/jp-guard.md`',
      '2. **厳禁事項**:',
      '- `simulation/Fauna/SampleCleanroomV48/` に新規 `.cs` ファイルを追加しないこと',
      '- `simulation/Fauna/SampleCleanroomV48/*.cs` 内に旧クラス名を記載しないこと',
      '- `SampleV48Blueprint.cs` や `documents/blueprints/**` は変更しないこと',
    ].join('\n');

    const allowedEval = evaluateSpecWriteGuard({
      specMarkdown: jpSpec,
      changedFiles: ['simulation/Fauna/SampleCleanroomV48/SampleCleanroom.cs', 'crucible.config.json', 'evidences/jp-guard.md'],
    });
    expect(allowedEval.passed).toBe(true);
    expect(allowedEval.advisoryViolations).toEqual([]);
    expect(evaluateSpecWriteGuard({
      specMarkdown: jpSpec,
      changedFiles: ['simulation/Fauna/SampleCleanroomV48/SampleCleanroom.cs', 'crucible.config.json', 'evidences/jp-guard.md'],
      config: { mode: 'strict' },
    }).passed).toBe(true);

    const blockedEval = evaluateSpecWriteGuard({
      specMarkdown: jpSpec,
      changedFiles: ['simulation/Fauna/SampleCleanroomV48/SampleV48Blueprint.cs', 'documents/blueprints/design.md'],
    });
    expect(blockedEval.passed).toBe(false);
    expect(blockedEval.blockingViolations).toEqual([
      { filePath: 'documents/blueprints/design.md', kind: 'forbidden-glob', matchedRule: 'documents/blueprints/**' },
      { filePath: 'simulation/Fauna/SampleCleanroomV48/SampleV48Blueprint.cs', kind: 'forbidden-path', matchedRule: 'SampleV48Blueprint.cs' },
    ]);

    const forbiddenEvidencesSpec = [
      '# Spec: lock-evidences',
      '## Target Scope',
      '- `src/allowed.ts`',
      '## Strictly Forbidden',
      '- Do NOT modify `evidences/**` or `documents/blueprints/**`.',
    ].join('\n');
    const evBlocked = evaluateSpecWriteGuard({
      specMarkdown: forbiddenEvidencesSpec,
      changedFiles: ['evidences/report.md', 'documents/blueprints/a.md'],
    });
    expect(evBlocked.passed).toBe(false);
    expect(evBlocked.blockingViolations).toHaveLength(2);
  });

  it('allows and forbids root dotfiles (.gitattributes) in evaluateSpecWriteGuard and passes lintSpecMarkdown scope checks', () => {
    const allowedSpec = [
      '# Root Dotfile Task',
      '',
      '- **Complexity:** simple',
      '',
      '## Goal',
      'Normalize line endings in `.gitattributes`.',
      '',
      '## Target Scope',
      '- `.gitattributes`',
      '',
      '## Acceptance Criteria',
      '- `.gitattributes` enforces LF line endings.',
    ].join('\n');

    const allowedEval = evaluateSpecWriteGuard({
      specMarkdown: allowedSpec,
      changedFiles: ['.gitattributes'],
      config: { mode: 'strict' },
    });
    expect(allowedEval.passed).toBe(true);
    expect(allowedEval.blockingViolations).toEqual([]);

    const forbiddenSectionSpec = [
      '# Forbid Dotfile',
      '## Target Scope',
      '- `src/allowed.ts`',
      '## Out of Scope',
      '- `.gitattributes`',
    ].join('\n');
    const forbiddenSectionEval = evaluateSpecWriteGuard({
      specMarkdown: forbiddenSectionSpec,
      changedFiles: ['.gitattributes'],
    });
    expect(forbiddenSectionEval.passed).toBe(false);
    expect(forbiddenSectionEval.blockingViolations).toEqual([
      { filePath: '.gitattributes', kind: 'forbidden-path', matchedRule: '.gitattributes' },
    ]);

    const keepLeaveSpec = [
      '# Keep Dotfile',
      '## Target Scope',
      '- `src/allowed.ts`',
      '## Constraints',
      '- Keep `.gitattributes` intact.',
    ].join('\n');
    const keepLeaveEval = evaluateSpecWriteGuard({
      specMarkdown: keepLeaveSpec,
      changedFiles: ['.gitattributes'],
    });
    expect(keepLeaveEval.passed).toBe(false);
    expect(keepLeaveEval.blockingViolations).toEqual([
      { filePath: '.gitattributes', kind: 'forbidden-path', matchedRule: '.gitattributes' },
    ]);

    const lintResult = lintSpecMarkdown({
      repoRoot: process.cwd(),
      markdown: allowedSpec,
      specPath: 'specs/root-dotfile-task.md',
      config: DEFAULT_CONFIG,
    });
    const allCodes = [...lintResult.errors, ...lintResult.warnings].map((issue) => issue.code);
    expect(allCodes).not.toContain('EMPTY_TARGET_SCOPE');
    expect(allCodes).not.toContain('PROTECTED_TARGET_SCOPE');
  });
});

describe('spec-write-guard integration tests', () => {
  it('verifyWorkspace fails fast on spec-write-guard before running build/test commands and remains backward-compatible', async () => {
    const dir = mkTempDir('crucible-wg-ver-');
    const marker = path.join(dir, 'command-ran.txt');
    const config: CrucibleConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      verifyCommands: [
        { name: 'side-effect', command: `node -e "require('node:fs').writeFileSync('${marker.replace(/\\/g, '/')}', 'ran')"` },
      ],
    };

    // Without spec context: runs command normally (backward compatibility)
    const noSpecRes = await verifyWorkspace(dir, config, { changedFiles: ['src/cli.ts'] });
    expect(noSpecRes.passed).toBe(true);
    expect(fs.existsSync(marker)).toBe(true);
    fs.unlinkSync(marker);

    // With spec context and forbidden change: fails fast before command runs
    const failRes = await verifyWorkspace(dir, config, {
      changedFiles: ['src/cli.ts'],
      specMarkdown: SAMPLE_SPEC,
      specPath: 'specs/demo-task.md',
    });
    expect(failRes.passed).toBe(false);
    expect(failRes.steps.map((s) => s.step)).toEqual(['spec-write-guard']);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('verifyWorktreeTask enforces write guard and honors noWriteGuard=true, and CLI supports --no-write-guard', async () => {
    const { repo, config } = await initTempGitRepo('wg-wt', SAMPLE_SPEC);
    const { worktreePath } = await startWorktree({ repoRoot: repo, slug: 'wg-wt', config });
    fs.writeFileSync(path.join(worktreePath, 'src', 'cli.ts'), 'export const cli = 2;\n');

    const blocked = await verifyWorktreeTask({ repoRoot: repo, slug: 'wg-wt', config });
    expect(blocked.passed).toBe(false);
    expect(blocked.steps[0]?.step).toBe('spec-write-guard');

    const bypassed = await verifyWorktreeTask({ repoRoot: repo, slug: 'wg-wt', config, noWriteGuard: true });
    expect(bypassed.passed).toBe(true);

    expect(await runCli(['verify', 'wg-wt', '--repo', repo])).toBe(1);
    expect(await runCli(['verify', 'wg-wt', '--repo', repo, '--no-write-guard'])).toBe(0);

    let helpOut = '';
    await runCli(['--help'], { writeOut: (s) => { helpOut += s; } });
    expect(helpOut).toContain('verify [<slug>] [--tier fast|full] [--no-write-guard]');
    expect(helpOut).toContain('--no-write-guard');
  });

  it('runForgeTask injects scoped-strict constraint, halts without forge-fix on policy violation, and withholds verifiedSha on noWriteGuard', async () => {
    const { repo, config } = await initTempGitRepo('wg-forge', SAMPLE_SPEC);
    const capturedPrompts: string[] = [];

    const forgeRes = await runForgeTask({
      repoRoot: repo,
      slug: 'wg-forge',
      config,
      maxFixes: 1,
      progressMode: 'quiet',
      surgeonFn: async (req) => {
        capturedPrompts.push(req.prompt);
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'cli.ts'), 'export const cli = 99;\n');
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'allowed.ts'), 'export const a = 2;\n');
        return { summary: 'touched forbidden cli.ts', filesTouched: ['src/cli.ts', 'src/allowed.ts'], conversationId: 'conv-1' };
      },
    });

    expect(capturedPrompts).toHaveLength(1);
    expect(capturedPrompts[0]).toContain('Write Guard (mode=scoped-strict)');
    expect(capturedPrompts[0]).toContain('Strict Target Scope');
    expect(forgeRes.verification.passed).toBe(false);
    expect(forgeRes.canMerge).toBe(false);
    expect(readTaskStatus(repo, 'wg-forge')?.phase).toBe('VERIFY_FAILED');
    expect(fs.readFileSync(path.join(forgeRes.worktreePath, 'src', 'cli.ts'), 'utf8')).toContain('99');

    // Verify noWriteGuard=true omits prompt constraint, skips spec-write-guard, and does not stamp verifiedSha
    const { repo: repo2, config: config2 } = await initTempGitRepo('wg-bypass', SAMPLE_SPEC);
    let bypassPrompt = '';
    const bypassRes = await runForgeTask({
      repoRoot: repo2,
      slug: 'wg-bypass',
      config: config2,
      noWriteGuard: true,
      progressMode: 'quiet',
      surgeonFn: async (req) => {
        bypassPrompt = req.prompt;
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'cli.ts'), 'export const cli = 99;\n');
        return { summary: 'edited cli.ts with noWriteGuard', filesTouched: ['src/cli.ts'], conversationId: 'conv-2' };
      },
    });
    expect(bypassPrompt).not.toContain('Write Guard (mode=');
    expect(bypassRes.verification.passed).toBe(true);
    expect(bypassRes.canMerge).toBe(false);
    expect(bypassRes.verification.gateReceipt?.writeGuardEnabled).toBe(false);
    expect(readTaskStatus(repo2, 'wg-bypass')?.verifiedSha).toBeNull();
    expect(bypassRes.verification.steps.some((s) => s.step === 'spec-write-guard')).toBe(false);
  });

  it('blocks committed git mv of forbidden files and rejects symlinked/escaped specs', async () => {
    const { repo, config } = await initTempGitRepo('wg-mv', SAMPLE_SPEC);
    const { worktreePath } = await startWorktree({ repoRoot: repo, slug: 'wg-mv', config });

    await runGit(worktreePath, ['mv', 'src/cli.ts', 'src/cli-renamed.ts']);
    await runGit(worktreePath, ['commit', '-m', 'rename forbidden file']);

    const changed = await listWorktreeChangedFiles(worktreePath, 'main');
    expect(changed).toContain('src/cli.ts');
    expect(changed).toContain('src/cli-renamed.ts');

    const res = await verifyWorktreeTask({ repoRoot: repo, slug: 'wg-mv', config });
    expect(res.passed).toBe(false);
    expect(res.steps[0]?.detail).toContain('src/cli.ts [forbidden-path: src/cli.ts]');

    // Symlink/junction escaping repo root must throw explicitly instead of reading outside
    const outsideDir = mkTempDir('crucible-wg-outside-');
    fs.writeFileSync(path.join(outsideDir, 'wg-mv.md'), '# Outside\n');
    fs.rmSync(path.join(repo, 'specs'), { recursive: true, force: true });
    fs.symlinkSync(outsideDir, path.join(repo, 'specs'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => resolveTaskSpecPath(repo, worktreePath, 'wg-mv', config)).toThrow(/Refusing to read unsafe symlink specification/);
  });

  it('defeats worktree spec tampering and blocks Method A governance artifact edits while preserving --init-spec', async () => {
    const { repo, config } = await initTempGitRepo('wg-gov', SAMPLE_SPEC);
    const { worktreePath } = await startWorktree({ repoRoot: repo, slug: 'wg-gov', config });

    // Tamper worktree spec to remove prohibitions -> root-first resolveTaskSpecPath + governanceGuard catch it
    fs.writeFileSync(path.join(worktreePath, 'specs', 'wg-gov.md'), '# Specification: wg-gov\n\n## Goal\nAll clear.\n');
    await runGit(worktreePath, ['add', 'specs/wg-gov.md']);
    await runGit(worktreePath, ['commit', '-m', 'tamper spec']);

    expect(resolveTaskSpecPath(repo, worktreePath, 'wg-gov', config)).toBe(path.join(repo, 'specs', 'wg-gov.md'));
    const tampered = await verifyWorktreeTask({ repoRoot: repo, slug: 'wg-gov', config });
    expect(tampered.passed).toBe(false);
    expect(tampered.steps[0]?.detail).toContain('specs/wg-gov.md [governance-protected: task-spec-tampered]');

    // Restore synced spec and verify Method A edits to protected governance files are blocked
    fs.copyFileSync(path.join(repo, 'specs', 'wg-gov.md'), path.join(worktreePath, 'specs', 'wg-gov.md'));
    await runGit(worktreePath, ['add', 'specs/wg-gov.md']);
    await runGit(worktreePath, ['commit', '-m', 'restore spec']);

    const protectedCases: Array<{ rel: string; rule: string }> = [
      { rel: 'overview.md', rule: 'governance-artifact' },
      { rel: 'docs/trials/wg-gov.json', rule: 'governance-artifact' },
      { rel: 'docs/discards/old.md', rule: 'governance-artifact' },
      { rel: 'docs/usage.jsonl', rule: 'governance-artifact' },
      { rel: 'docs/cost-report.md', rule: 'governance-artifact' },
      { rel: 'specs/other-task.md', rule: 'other-task-spec' },
    ];
    for (const c of protectedCases) {
      const abs = path.join(worktreePath, c.rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, 'tampered\n');
      const r = await verifyWorktreeTask({ repoRoot: repo, slug: 'wg-gov', config });
      expect(r.passed).toBe(false);
      expect(r.steps[0]?.detail).toContain(`${c.rel} [governance-protected: ${c.rule}]`);
      fs.rmSync(abs, { force: true });
    }

    // Explicitly allowed other spec in Target Scope passes; --init-spec worktree-only spec passes
    const allowOther = evaluateSpecWriteGuard({
      specMarkdown: '# Spec\n## Target Scope\n- `specs/other-task.md`\n',
      specPath: 'specs/wg-gov.md',
      changedFiles: ['specs/other-task.md', 'specs/wg-gov.md', '.crucible-runtime/state.json'],
      governanceGuard: { taskSpecRelPath: 'specs/wg-gov.md', rootSpecContent: '# root', worktreeSpecContent: '# root\r\n' },
    });
    expect(allowOther.passed).toBe(true);
    expect(allowOther.exemptFiles).toEqual(['.crucible-runtime/state.json', 'specs/wg-gov.md']);

    const { repo: initRepo, config: initCfg } = await initTempGitRepo('wg-seed', SAMPLE_SPEC);
    const { worktreePath: initWt } = await startWorktree({ repoRoot: initRepo, slug: 'wg-init', initSpec: true, config: initCfg });
    fs.writeFileSync(path.join(initWt, 'specs', 'wg-init.md'), '# Updated init spec\n## Goal\nUpdated.\n');
    const initRes = await verifyWorktreeTask({ repoRoot: initRepo, slug: 'wg-init', config: initCfg });
    expect(initRes.passed).toBe(true);
  });
});

describe('verification surface, task contract & gate receipt', () => {
  it.each([
    { file: 'package.json', explicit: false, expectedSurface: true, expectedPassed: false, expectedRule: 'verification-surface' },
    { file: 'tsconfig.json', explicit: false, expectedSurface: true, expectedPassed: false, expectedRule: 'verification-surface' },
    { file: 'tsconfig.test.json', explicit: false, expectedSurface: true, expectedPassed: false, expectedRule: 'verification-surface' },
    { file: 'vitest.config.ts', explicit: false, expectedSurface: true, expectedPassed: false, expectedRule: 'verification-surface' },
    { file: 'jest.config.js', explicit: false, expectedSurface: true, expectedPassed: false, expectedRule: 'verification-surface' },
    { file: 'crucible.config.json', explicit: false, expectedSurface: true, expectedPassed: false, expectedRule: 'verification-surface' },
    { file: 'package.json', explicit: true, expectedSurface: true, expectedPassed: true, expectedRule: undefined },
    { file: 'tests/fixtures/package.json', explicit: false, expectedSurface: false, expectedPassed: true, expectedRule: undefined },
  ])('guards Verification Surface path $file (explicit=$explicit)', ({ file, explicit, expectedSurface, expectedPassed, expectedRule }) => {
    expect(isVerificationSurfacePath(file)).toBe(expectedSurface);
    const specMd = explicit ? `# Spec\n## Target Scope\n- \`${file}\`\n` : SAMPLE_SPEC;
    const res = evaluateSpecWriteGuard({ specMarkdown: specMd, changedFiles: [file] });
    expect(res.passed).toBe(expectedPassed);
    if (!expectedPassed) {
      expect(res.blockingViolations).toEqual([{ filePath: file, kind: 'verification-surface', matchedRule: expectedRule }]);
    }
  });

  it('blocks deleted test files unless explicitly listed in Target Scope', () => {
    const blocked = evaluateSpecWriteGuard({
      specMarkdown: SAMPLE_SPEC,
      changedFiles: ['src/allowed.ts', 'tests/keep.test.ts'],
      deletedFiles: ['tests/keep.test.ts'],
    });
    expect(blocked.passed).toBe(false);
    expect(blocked.blockingViolations).toEqual([
      { filePath: 'tests/keep.test.ts', kind: 'verification-surface', matchedRule: 'test-file-deleted' },
    ]);

    const onlyDeleted = evaluateSpecWriteGuard({
      specMarkdown: ABSTRACT_SPEC,
      changedFiles: [],
      governanceGuard: { taskSpecRelPath: 'specs/abs.md', deletedFiles: ['tests/only-deleted.test.ts'] },
    });
    expect(onlyDeleted.passed).toBe(false);
    expect(onlyDeleted.blockingViolations).toEqual([
      { filePath: 'tests/only-deleted.test.ts', kind: 'verification-surface', matchedRule: 'test-file-deleted' },
    ]);

    const allowedDel = evaluateSpecWriteGuard({
      specMarkdown: '# Spec\n## Target Scope\n- `tests/keep.test.ts`\n',
      changedFiles: ['tests/keep.test.ts'],
      deletedFiles: ['tests/keep.test.ts'],
    });
    expect(allowedDel.passed).toBe(true);
  });

  it('validates TaskContract hashes and matchesGateReceipt acceptance/rejection cases', () => {
    const dir = mkTempDir('crucible-contract-');
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"demo"}\n');
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{"compilerOptions":{}}\n');
    const cfg: CrucibleConfig = { ...structuredClone(DEFAULT_CONFIG), maxTaskNetLines: 500 };

    const { contract, contractHash } = buildTaskContract({
      slug: 'c-task',
      baseRef: 'main',
      specMarkdown: SAMPLE_SPEC,
      config: cfg,
    });
    const { contractHash: sameHash } = buildTaskContract({
      slug: 'c-task',
      baseRef: 'main',
      specMarkdown: `${SAMPLE_SPEC.replace(/\n/g, '\r\n')}\r\n`,
      config: cfg,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    expect(contract.hasExplicitTargetScope).toBe(true);
    expect(sameHash).toBe(contractHash);

    const surfaceHash = computeVerificationSurfaceHash(dir);
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"changed"}\n');
    expect(computeVerificationSurfaceHash(dir)).not.toBe(surfaceHash);

    const verifyConfigHash = computeVerifyConfigHash(cfg);
    expect(computeVerifyConfigHash({ ...cfg, writeGuard: { mode: 'scoped-strict' } }))
      .toBe(computeVerifyConfigHash({ ...cfg, writeGuard: { mode: 'scoped-strict', allowExistingTestFiles: false } }));
    expect(computeVerifyConfigHash({ ...cfg, writeGuard: { mode: 'scoped-strict', allowExistingTestFiles: true } }))
      .not.toBe(computeVerifyConfigHash({ ...cfg, writeGuard: { mode: 'scoped-strict', allowExistingTestFiles: false } }));
    const expected = { baseSha: 'base1', candidateSha: 'cand1', contractHash, verifyConfigHash, surfaceHash };
    const valid = buildGateReceipt({ ...expected, governanceApplied: true, writeGuardMode: 'scoped-strict', writeGuardEnabled: true, e2eStatus: 'passed' });
    expect(matchesGateReceipt(valid, expected)).toEqual({ ok: true });

    const badCases: Array<{ name: string; receipt: GateReceipt | undefined; pat: RegExp }> = [
      { name: 'missing', receipt: undefined, pat: /missing/ },
      { name: 'baseSha', receipt: { ...valid, baseSha: 'other' }, pat: /baseSha/ },
      { name: 'candidateSha', receipt: { ...valid, candidateSha: 'other' }, pat: /candidateSha/ },
      { name: 'contractHash', receipt: { ...valid, contractHash: 'other' }, pat: /contractHash/ },
      { name: 'verifyConfigHash', receipt: { ...valid, verifyConfigHash: 'other' }, pat: /verifyConfigHash/ },
      { name: 'surfaceHash', receipt: { ...valid, surfaceHash: 'other' }, pat: /surfaceHash/ },
      { name: 'governanceApplied=false', receipt: { ...valid, governanceApplied: false }, pat: /governance/ },
      { name: 'writeGuardEnabled=false', receipt: { ...valid, writeGuardEnabled: false }, pat: /write guard/i },
      { name: 'e2eStatus=failed', receipt: { ...valid, e2eStatus: 'failed' }, pat: /E2E/ },
    ];
    for (const c of badCases) {
      const check = matchesGateReceipt(c.receipt, expected);
      expect(check.ok, c.name).toBe(false);
      expect(check.reason, c.name).toMatch(c.pat);
    }
  });

  it('enforces governance in forge without forge-fix, blocks accept on --no-write-guard / E2E fail, and falls back on legacy worktrees', async () => {
    // 1. Forge catches other-task.md via governanceGuard and halts without forge-fix
    const { repo: govRepo, config: govCfg } = await initTempGitRepo('gov-forge', SAMPLE_SPEC);
    let govTurns = 0;
    const govRes = await runForgeTask({
      repoRoot: govRepo,
      slug: 'gov-forge',
      config: govCfg,
      maxFixes: 1,
      progressMode: 'quiet',
      surgeonFn: async (req) => {
        govTurns += 1;
        fs.writeFileSync(path.join(req.worktreePath, 'specs', 'other-task.md'), '# Tampered\n');
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'allowed.ts'), 'export const a = 2;\n');
        return { summary: 'touched other spec', filesTouched: ['specs/other-task.md'], conversationId: 'conv-gov' };
      },
    });
    expect(govTurns).toBe(1);
    expect(govRes.verification.passed).toBe(false);
    expect(govRes.verification.steps[0]?.detail).toContain('other-task-spec');
    expect(readTaskStatus(govRepo, 'gov-forge')?.phase).toBe('VERIFY_FAILED');

    // 2. --no-write-guard verify does not unlock accept fast-path and is rejected by full re-verify
    const { repo: nwgRepo, config: nwgCfg } = await initTempGitRepo('nwg-acc', SAMPLE_SPEC);
    const { worktreePath: nwgWt } = await startWorktree({ repoRoot: nwgRepo, slug: 'nwg-acc', config: nwgCfg });
    fs.writeFileSync(path.join(nwgWt, 'src', 'cli.ts'), 'export const cli = 2;\n');
    await runGit(nwgWt, ['add', '.']);
    await runGit(nwgWt, ['commit', '-m', 'forbidden edit']);
    const nwgVerify = await verifyWorktreeTask({ repoRoot: nwgRepo, slug: 'nwg-acc', config: nwgCfg, noWriteGuard: true });
    expect(nwgVerify.passed).toBe(true);
    expect(nwgVerify.gateReceipt?.writeGuardEnabled).toBe(false);
    expect(readTaskStatus(nwgRepo, 'nwg-acc')?.verifiedSha).toBeNull();
    await expect(acceptWorktree({ repoRoot: nwgRepo, slug: 'nwg-acc' })).rejects.toThrow(/spec-write-guard/);

    // 3. Layer-2 E2E failure receipt is preserved across Layer-1 verify and rejected immediately by acceptWorktree
    const { repo: e2eRepo, config: e2eBaseCfg } = await initTempGitRepo('e2e-gate', SAMPLE_SPEC);
    const e2eCfg: CrucibleConfig = {
      ...e2eBaseCfg,
      e2e: { enabled: true, command: 'node -e "process.exit(1)"', maxFixes: 0 },
    };
    const e2eForge = await runForgeTask({
      repoRoot: e2eRepo,
      slug: 'e2e-gate',
      config: e2eCfg,
      progressMode: 'quiet',
      surgeonFn: async (req) => {
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'allowed.ts'), 'export const a = 3;\n');
        return { summary: 'ok', filesTouched: ['src/allowed.ts'], conversationId: 'conv-e2e' };
      },
    });
    expect(e2eForge.verification.gateReceipt?.e2eStatus).toBe('failed');
    const l1Reverify = await verifyWorktreeTask({ repoRoot: e2eRepo, slug: 'e2e-gate', config: e2eBaseCfg });
    expect(l1Reverify.gateReceipt?.e2eStatus).toBe('failed');
    expect(readTaskStatus(e2eRepo, 'e2e-gate')?.phase).toBe('VERIFY_FAILED');
    await expect(acceptWorktree({ repoRoot: e2eRepo, slug: 'e2e-gate' })).rejects.toThrow(/Layer-2 E2E/);

    // 4. Valid receipt fast-paths acceptWorktree; legacy status without receipt falls back to full re-verify
    const marker = path.join(mkTempDir('crucible-fp-'), 'ran.txt');
    const { repo: fpRepo, config: fpCfg } = await initTempGitRepo(
      'fp-acc',
      SAMPLE_SPEC,
      `node -e "require('node:fs').writeFileSync('${marker.replace(/\\/g, '/')}', 'ran')"`,
    );
    const { worktreePath: fpWt } = await startWorktree({ repoRoot: fpRepo, slug: 'fp-acc', config: fpCfg });
    fs.writeFileSync(path.join(fpWt, 'src', 'allowed.ts'), 'export const a = 4;\n');
    await runGit(fpWt, ['add', '.']);
    await runGit(fpWt, ['commit', '-m', 'valid edit']);
    const fpVer = await verifyWorktreeTask({ repoRoot: fpRepo, slug: 'fp-acc', config: fpCfg });
    expect(fpVer.gateReceipt?.writeGuardEnabled).toBe(true);
    expect(fs.existsSync(marker)).toBe(true);
    fs.unlinkSync(marker);

    // Strip gateReceipt -> legacy status falls back to full re-verify (runs marker)
    const fpStatus = readTaskStatus(fpRepo, 'fp-acc')!;
    const legacyVer = { ...fpVer };
    delete legacyVer.gateReceipt;
    delete legacyVer.contractHash;
    updateTaskOverview(fpRepo, 'fp-acc', { phase: 'VERIFIED_READY', verification: legacyVer, note: 'legacy' });
    // Restore valid receipt after testing? Let's accept a second task for fast-path check, or restore marker check:
    await acceptWorktree({ repoRoot: fpRepo, slug: 'fp-acc' });
    expect(fs.existsSync(marker)).toBe(true);
    fs.unlinkSync(marker);

    // Now test genuine fast-path skip with intact receipt
    fs.writeFileSync(path.join(fpRepo, 'specs', 'fp-fast.md'), SAMPLE_SPEC);
    await runGit(fpRepo, ['add', 'specs/fp-fast.md']);
    await runGit(fpRepo, ['commit', '-m', 'add fp-fast spec']);
    const { worktreePath: fastWt } = await startWorktree({ repoRoot: fpRepo, slug: 'fp-fast', config: fpCfg });
    fs.writeFileSync(path.join(fastWt, 'src', 'allowed.ts'), 'export const a = 5;\n');
    await runGit(fastWt, ['add', '.']);
    await runGit(fastWt, ['commit', '-m', 'valid fast edit']);
    await verifyWorktreeTask({ repoRoot: fpRepo, slug: 'fp-fast', config: fpCfg });
    expect(fs.existsSync(marker)).toBe(true);
    fs.unlinkSync(marker);
    await acceptWorktree({ repoRoot: fpRepo, slug: 'fp-fast' });
    expect(fs.existsSync(marker)).toBe(false);
    expect(fpStatus.verifiedSha).toBeTruthy();
  });
});

describe('existing test protection', () => {
  it.each<{ name: string; markdown: string; expected: boolean }>([
    { name: 'EN keep existing tests intact', markdown: 'Keep all existing tests intact.', expected: true },
    { name: 'EN do not modify with bold', markdown: '- Do **NOT** modify existing test files.', expected: true },
    { name: 'EN never weaken other existing test', markdown: 'Never weaken other existing test files!', expected: true },
    { name: 'JP 変更禁止', markdown: '既存のテストファイルは変更禁止です。', expected: true },
    { name: 'JP 触らない', markdown: '- 既存テストを触らないこと', expected: true },
    { name: 'JP そのまま維持', markdown: '既存のテストはそのまま維持する', expected: true },
    { name: 'ignores inline backtick quote', markdown: 'Detect `"Keep all existing test files intact"` in prose.', expected: false },
    { name: 'ignores double-backtick span', markdown: 'Example: ``Do not modify existing test files``.', expected: false },
    { name: 'ignores fenced backtick block', markdown: '```md\nDo not modify existing test files.\n```\nNormal text.', expected: false },
    { name: 'ignores fenced tilde block', markdown: '~~~\nKeep existing tests intact.\n~~~', expected: false },
    { name: 'ignores unrelated prose', markdown: 'Add unit tests for new modules.', expected: false },
  ])('hasExistingTestLockDirective: $name', ({ markdown, expected }) => {
    expect(hasExistingTestLockDirective(markdown)).toBe(expected);
  });

  const SCOPED_SPEC = '# Spec\n## Target Scope\n- `src/allowed.ts`\n- `tests/scoped.test.ts`\n';
  const LOCKED_SPEC = `${SCOPED_SPEC}\nKeep all existing test files intact.\n`;
  const LOCKED_ABSTRACT = `${ABSTRACT_SPEC}\n\n既存のテストは変更禁止。\n`;

  it.each<{
    name: string;
    specMarkdown: string;
    changedFiles: string[];
    existingFiles?: string[];
    deletedFiles?: string[];
    governanceExisting?: string[];
    config?: WriteGuardConfig;
    passed: boolean;
    blocking?: Array<{ filePath: string; kind: string; matchedRule: string }>;
    advisory?: Array<{ filePath: string; kind: string; matchedRule: string }>;
  }>([
    {
      name: 'scoped-strict allows brand-new test file',
      specMarkdown: SCOPED_SPEC,
      changedFiles: ['src/allowed.ts', 'tests/new.test.ts'],
      existingFiles: ['src/allowed.ts', 'tests/old.test.ts'],
      passed: true,
    },
    {
      name: 'scoped-strict blocks pre-existing test outside Target Scope',
      specMarkdown: SCOPED_SPEC,
      changedFiles: ['tests/old.test.ts'],
      existingFiles: ['tests/old.test.ts'],
      passed: false,
      blocking: [{ filePath: 'tests/old.test.ts', kind: 'outside-allowed', matchedRule: 'Target Scope (existing test file)' }],
    },
    {
      name: 'strict allows pre-existing test explicitly listed in Target Scope',
      specMarkdown: SCOPED_SPEC,
      changedFiles: ['tests/scoped.test.ts'],
      existingFiles: ['tests/scoped.test.ts'],
      config: { mode: 'strict' },
      passed: true,
    },
    {
      name: 'extraAllowedGlobs allows matching pre-existing test when not locked',
      specMarkdown: SCOPED_SPEC,
      changedFiles: ['tests/old.test.ts'],
      existingFiles: ['tests/old.test.ts'],
      config: { extraAllowedGlobs: ['tests/*.test.ts'] },
      passed: true,
    },
    {
      name: 'allowExistingTestFiles=true permits out-of-scope existing test when not locked',
      specMarkdown: SCOPED_SPEC,
      changedFiles: ['tests/old.test.ts'],
      existingFiles: ['tests/old.test.ts'],
      config: { allowExistingTestFiles: true },
      passed: true,
    },
    {
      name: 'allowTestFiles=false blocks both new and existing tests even if allowExistingTestFiles=true',
      specMarkdown: SCOPED_SPEC,
      changedFiles: ['tests/new.test.ts', 'tests/old.test.ts'],
      existingFiles: ['tests/old.test.ts'],
      config: { allowTestFiles: false, allowExistingTestFiles: true },
      passed: false,
      blocking: [
        { filePath: 'tests/new.test.ts', kind: 'outside-allowed', matchedRule: 'Target Scope' },
        { filePath: 'tests/old.test.ts', kind: 'outside-allowed', matchedRule: 'Target Scope (existing test file)' },
      ],
    },
    {
      name: 'normalizes governanceGuard.existingFiles case-insensitively on Windows paths',
      specMarkdown: SCOPED_SPEC,
      changedFiles: ['tests/Old.Test.ts'],
      governanceExisting: ['.\\TESTS\\old.test.ts'],
      passed: false,
      blocking: [{ filePath: 'tests/Old.Test.ts', kind: 'outside-allowed', matchedRule: 'Target Scope (existing test file)' }],
    },
    {
      name: 'omitted existingFiles retains legacy permissive behavior for test files',
      specMarkdown: SCOPED_SPEC,
      changedFiles: ['tests/old.test.ts'],
      passed: true,
    },
    {
      name: 'forbidden-only emits advisory for out-of-scope existing test without lock directive',
      specMarkdown: SCOPED_SPEC,
      changedFiles: ['tests/old.test.ts'],
      existingFiles: ['tests/old.test.ts'],
      config: { mode: 'forbidden-only' },
      passed: true,
      advisory: [{ filePath: 'tests/old.test.ts', kind: 'outside-allowed', matchedRule: 'Target Scope (existing test file)' }],
    },
    {
      name: 'lock directive blocks existing test even in forbidden-only + allowExistingTestFiles=true',
      specMarkdown: LOCKED_SPEC,
      changedFiles: ['tests/old.test.ts', 'tests/new.test.ts', 'tests/scoped.test.ts'],
      existingFiles: ['tests/old.test.ts', 'tests/scoped.test.ts'],
      config: { mode: 'forbidden-only', allowExistingTestFiles: true },
      passed: false,
      blocking: [{ filePath: 'tests/old.test.ts', kind: 'verification-surface', matchedRule: 'existing-test-protected' }],
    },
    {
      name: 'lock directive enforces protection on abstract spec without Target Scope',
      specMarkdown: LOCKED_ABSTRACT,
      changedFiles: ['tests/old.test.ts', 'tests/new.test.ts'],
      existingFiles: ['tests/old.test.ts'],
      config: { allowExistingTestFiles: true },
      passed: false,
      blocking: [{ filePath: 'tests/old.test.ts', kind: 'verification-surface', matchedRule: 'existing-test-protected' }],
    },
    {
      name: 'deleted existing test takes test-file-deleted precedence over existing-test-protected',
      specMarkdown: LOCKED_SPEC,
      changedFiles: ['tests/old.test.ts'],
      existingFiles: ['tests/old.test.ts'],
      deletedFiles: ['tests/old.test.ts'],
      passed: false,
      blocking: [{ filePath: 'tests/old.test.ts', kind: 'verification-surface', matchedRule: 'test-file-deleted' }],
    },
    {
      name: 'off mode disables evaluation even with lock directive',
      specMarkdown: LOCKED_SPEC,
      changedFiles: ['tests/old.test.ts'],
      existingFiles: ['tests/old.test.ts'],
      config: { mode: 'off' },
      passed: true,
    },
  ])('$name', ({ specMarkdown, changedFiles, existingFiles, deletedFiles, governanceExisting, config, passed, blocking, advisory }) => {
    const res = evaluateSpecWriteGuard({
      specMarkdown,
      changedFiles,
      ...(existingFiles ? { existingFiles } : {}),
      ...(deletedFiles ? { deletedFiles } : {}),
      ...(governanceExisting ? { governanceGuard: { taskSpecRelPath: 'specs/demo.md', existingFiles: governanceExisting } } : {}),
      ...(config ? { config } : {}),
    });
    expect(res.passed).toBe(passed);
    if (blocking) expect(res.blockingViolations).toEqual(blocking);
    if (advisory) expect(res.advisoryViolations).toEqual(advisory);
  });

  it('enforces existing-test protection automatically via Git diff in verifyWorkspace, verifyWorktreeTask, and runForgeTask', async () => {
    const spec = '# Specification: wg-existing\n\n## Target Scope\n\n- `src/allowed.ts`\n- `tests/scoped.test.ts`\n';
    const { repo, config } = await initTempGitRepo('wg-existing', spec);
    fs.writeFileSync(path.join(repo, 'tests', 'existing.test.ts'), 'export const keep = 1;\n');
    fs.writeFileSync(path.join(repo, 'tests', 'scoped.test.ts'), 'export const scoped = 1;\n');
    await runGit(repo, ['add', 'tests/existing.test.ts', 'tests/scoped.test.ts']);
    await runGit(repo, ['commit', '-m', 'add pre-existing tests']);

    const { worktreePath } = await startWorktree({ repoRoot: repo, slug: 'wg-existing', config });

    // Dirty modification of pre-existing test outside Target Scope fails verifyWorktreeTask
    fs.writeFileSync(path.join(worktreePath, 'tests', 'existing.test.ts'), 'export const keep = 2;\n');
    const dirtyFail = await verifyWorktreeTask({ repoRoot: repo, slug: 'wg-existing', config });
    expect(dirtyFail.passed).toBe(false);
    expect(dirtyFail.steps[0]?.detail).toContain('tests/existing.test.ts [outside-allowed: Target Scope (existing test file)]');

    // Revert out-of-scope existing test; scoped existing test + brand-new test pass
    await runGit(worktreePath, ['checkout', '--', 'tests/existing.test.ts']);
    fs.writeFileSync(path.join(worktreePath, 'tests', 'scoped.test.ts'), 'export const scoped = 2;\n');
    fs.writeFileSync(path.join(worktreePath, 'tests', 'brand-new.test.ts'), 'export const fresh = 1;\n');
    const wtPass = await verifyWorktreeTask({ repoRoot: repo, slug: 'wg-existing', config });
    expect(wtPass.passed).toBe(true);

    // Non-git temp dir with baseRef fails open cleanly in verifyWorkspace
    const nonGitDir = mkTempDir('crucible-wg-nongit-');
    const nonGitRes = await verifyWorkspace(nonGitDir, { ...config, verifyCommands: [{ name: 'ok', command: 'node -e "process.exit(0)"' }] }, {
      changedFiles: ['tests/anything.test.ts'],
      baseRef: 'main',
      specMarkdown: spec,
    });
    expect(nonGitRes.passed).toBe(true);

    // runForgeTask halts without forge-fix when Surgeon commits modification to pre-existing out-of-scope test
    const { repo: forgeRepo, config: forgeCfg } = await initTempGitRepo('wg-existing-forge', spec);
    fs.writeFileSync(path.join(forgeRepo, 'tests', 'existing.test.ts'), 'export const keep = 1;\n');
    await runGit(forgeRepo, ['add', 'tests/existing.test.ts']);
    await runGit(forgeRepo, ['commit', '-m', 'add existing test']);

    let turns = 0;
    const forgeRes = await runForgeTask({
      repoRoot: forgeRepo,
      slug: 'wg-existing-forge',
      config: forgeCfg,
      maxFixes: 1,
      progressMode: 'quiet',
      surgeonFn: async (req) => {
        turns += 1;
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'allowed.ts'), 'export const a = 2;\n');
        fs.writeFileSync(path.join(req.worktreePath, 'tests', 'existing.test.ts'), 'export const keep = 999;\n');
        return { summary: 'weakened existing test', filesTouched: ['src/allowed.ts', 'tests/existing.test.ts'], conversationId: 'conv-ex' };
      },
    });
    expect(turns).toBe(1);
    expect(forgeRes.verification.passed).toBe(false);
    expect(forgeRes.verification.steps[0]?.detail).toContain('Target Scope (existing test file)');

    // Lock directive blocks out-of-scope existing test even with forbidden-only + allowExistingTestFiles=true
    const lockedSpec = `${spec}\nKeep all existing test files intact.\n`;
    const { repo: lockRepo, config: lockBaseCfg } = await initTempGitRepo('wg-existing-lock', lockedSpec);
    fs.writeFileSync(path.join(lockRepo, 'tests', 'existing.test.ts'), 'export const keep = 1;\n');
    await runGit(lockRepo, ['add', 'tests/existing.test.ts']);
    await runGit(lockRepo, ['commit', '-m', 'add existing test']);
    const lockCfg: CrucibleConfig = {
      ...lockBaseCfg,
      writeGuard: { mode: 'forbidden-only', allowExistingTestFiles: true },
    };
    const { worktreePath: lockWt } = await startWorktree({ repoRoot: lockRepo, slug: 'wg-existing-lock', config: lockCfg });
    fs.writeFileSync(path.join(lockWt, 'tests', 'existing.test.ts'), 'export const keep = 3;\n');
    const lockedFail = await verifyWorktreeTask({ repoRoot: lockRepo, slug: 'wg-existing-lock', config: lockCfg });
    expect(lockedFail.passed).toBe(false);
    expect(lockedFail.steps[0]?.detail).toContain('tests/existing.test.ts [verification-surface: existing-test-protected]');

    await runGit(lockWt, ['checkout', '--', 'tests/existing.test.ts']);
    fs.writeFileSync(path.join(lockWt, 'tests', 'brand-new.test.ts'), 'export const fresh = 2;\n');
    await runGit(lockWt, ['add', 'tests/brand-new.test.ts']);
    await runGit(lockWt, ['commit', '-m', 'add brand new test']);
    const newTestPass = await verifyWorktreeTask({ repoRoot: lockRepo, slug: 'wg-existing-lock', config: lockCfg });
    expect(newTestPass.passed).toBe(true);
  });

  it('exempts task spec when rootSpec updates mid-flight while matching synced snapshot, yet still blocks genuine tampering or deletion', () => {
    const syncedContent = '# Spec v1\n## Target Scope\n- `src/allowed.ts`\n';
    const rootUpdated = '# Spec v2 (materialized mid-flight)\n## Target Scope\n- `src/allowed.ts`\n';
    const workerTampered = '# Spec tampered by worker\n## Goal\nRemoved scope.\n';

    const byContent = evaluateSpecWriteGuard({
      specMarkdown: rootUpdated,
      specPath: 'specs/t.md',
      changedFiles: ['specs/t.md', 'src/allowed.ts'],
      governanceGuard: {
        taskSpecRelPath: 'specs/t.md',
        rootSpecContent: rootUpdated,
        worktreeSpecContent: `${syncedContent.replace(/\n/g, '\r\n')}\r\n`,
        expectedSpecContent: syncedContent,
      },
    });
    expect(byContent.passed).toBe(true);
    expect(byContent.exemptFiles).toContain('specs/t.md');

    const byHash = evaluateSpecWriteGuard({
      specMarkdown: rootUpdated,
      specPath: 'specs/t.md',
      changedFiles: ['specs/t.md', 'src/allowed.ts'],
      governanceGuard: {
        taskSpecRelPath: 'specs/t.md',
        rootSpecContent: rootUpdated,
        worktreeSpecContent: syncedContent,
        expectedSpecHash: computeNormalizedSpecHash(syncedContent),
      },
    });
    expect(byHash.passed).toBe(true);

    const tampered = evaluateSpecWriteGuard({
      specMarkdown: rootUpdated,
      specPath: 'specs/t.md',
      changedFiles: ['specs/t.md', 'src/allowed.ts'],
      governanceGuard: {
        taskSpecRelPath: 'specs/t.md',
        rootSpecContent: rootUpdated,
        worktreeSpecContent: workerTampered,
        expectedSpecContent: syncedContent,
        expectedSpecHash: computeNormalizedSpecHash(syncedContent),
      },
    });
    expect(tampered.passed).toBe(false);
    expect(tampered.blockingViolations).toEqual([
      { filePath: 'specs/t.md', kind: 'governance-protected', matchedRule: 'task-spec-tampered' },
    ]);

    const deleted = evaluateSpecWriteGuard({
      specMarkdown: rootUpdated,
      specPath: 'specs/t.md',
      changedFiles: ['specs/t.md'],
      governanceGuard: {
        taskSpecRelPath: 'specs/t.md',
        rootSpecContent: rootUpdated,
        expectedSpecContent: syncedContent,
        expectedSpecHash: computeNormalizedSpecHash(syncedContent),
      },
    });
    expect(deleted.passed).toBe(false);
    expect(deleted.blockingViolations).toEqual([
      { filePath: 'specs/t.md', kind: 'governance-protected', matchedRule: 'task-spec-tampered' },
    ]);
  });
});
it('reserves new tests inside a generated WorkOrder scope while preserving manual spec behavior', () => {
  const manual = '# PCM (`pcm`)\n\n## Target Scope\n\n- `forge/audio/src/core/**`\n- `forge/audio/test/multitrack-*`';
  const specMarkdown = manual.replace('## Target', '- **WorkOrder Revision:** `v2`\r\n\r\n## Target');
  const changedFiles = ['forge/audio/src/core/pcm.ts', 'forge/audio/test/pcm-mix.test.ts'];
  expect(evaluateSpecWriteGuard({ specMarkdown: manual, changedFiles }).passed).toBe(true);
  for (const specPath of ['.crucible-runtime/work-orders/pcm.md', 'C:\\repo\\.crucible-runtime\\work-orders\\pcm.md']) {
    const projected = { specPath, specMarkdown: manual, changedFiles };
    expect(evaluateSpecWriteGuard(projected).passed).toBe(false);
    expect(formatWriteGuardPromptConstraint(projected)).not.toContain('plus NEW test files');
  }
  const result = evaluateSpecWriteGuard({ specMarkdown, changedFiles });
  expect(result.blockingViolations).toMatchObject([{ filePath: changedFiles[1], kind: 'outside-allowed' }]);
  expect(evaluateSpecWriteGuard({ specMarkdown, changedFiles: ['forge/audio/test/multitrack-and-drums.test.ts'] }).passed).toBe(true);
  expect(formatWriteGuardPromptConstraint({ specMarkdown })).not.toContain('plus NEW test files');
});
