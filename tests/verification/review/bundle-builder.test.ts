import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { computePanelVerdict, mergeChunkedAuditOutputs, runBlindTrial } from '../../../src/verification/blind/blind-engine.js';
import {
  buildAuditBundle,
  buildBlackboxPrompt,
  buildChunkedAuditBundles,
  buildChunkedAuditSynthesisPromptChecked,
  canRunVitestBlackbox,
  extractPublicApiSignatures,
  fileAuditPriority,
  globToRegExp,
  isBinaryFile,
  isTestFilePath,
  readSpecContent,
} from '../../../src/verification/review/bundle-builder.js';
import { DEFAULT_CONFIG, loadConfig, resolveProductionRoots } from '../../../src/config.js';
import type { RunnerRegistry } from '../../../src/execution/runners/process-runner.js';
import type { CrucibleConfig, EvaluatorTrialResult } from '../../../src/types.js';
import { assertTrialAcceptableForMerge, runGit, startWorktree } from '../../../src/execution/worktree/worktree.js';

const tempDirs: string[] = [];

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-bundle-'));
  tempDirs.push(dir);
  return dir;
}

function detachLinks(dir: string): void {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isSymbolicLink()) try { fs.unlinkSync(full); } catch { try { fs.rmdirSync(full); } catch { /* ignore */ } }
    else if (e.isDirectory()) detachLinks(full);
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    detachLinks(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('extractPublicApiSignatures', () => {
  it('strips function bodies, private members, and variable initializers while keeping exported types', () => {
    const source = `
      const SECRET_SALT = 'internal-only-secret';

      export interface CalcOptions {
        precision: number;
      }

      export type Mode = 'fast' | 'accurate';

      export function computeScore(input: number, opts: CalcOptions): number {
        const hiddenLogic = input * 42;
        return Number((hiddenLogic + SECRET_SALT.length).toFixed(opts.precision));
      }

      export class Scorer {
        public readonly label: string;
        private internalCounter = 99;
        constructor(label: string) {
          this.label = label;
        }
        public score(x: number): number {
          return this.internalCounter + x;
        }
        private secretMethod(): void {
          console.log('never-visible');
        }
      }

      export const DEFAULT_PRECISION: number = 2;
    `;

    const sigs = extractPublicApiSignatures(source, 'scorer.ts');
    expect(sigs).toContain('export interface CalcOptions');
    expect(sigs).toContain("export type Mode = 'fast' | 'accurate';");
    expect(sigs).toContain('export function computeScore(input: number, opts: CalcOptions): number;');
    expect(sigs).toContain('export class Scorer');
    expect(sigs).toContain('public score(x: number): number;');
    expect(sigs).toContain('export declare const DEFAULT_PRECISION: number;');

    expect(sigs).not.toContain('SECRET_SALT');
    expect(sigs).not.toContain('hiddenLogic');
    expect(sigs).not.toContain('internalCounter');
    expect(sigs).not.toContain('secretMethod');
    expect(sigs).not.toContain('never-visible');
  });
});

describe('buildBlackboxPrompt & buildAuditBundle', () => {
  it('excludes implementation bodies and unit test files from blackbox prompts while including diffs in audit prompts', async () => {
    const repo = makeTempRepo();
    await runGit(repo, ['init', '-b', 'main']);
    await runGit(repo, ['config', 'user.name', 'Crucible Test']);
    await runGit(repo, ['config', 'user.email', 'test@crucible.local']);

    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'sample', type: 'module' }));
    fs.writeFileSync(path.join(repo, 'specs', 'adder.md'), '# Adder\nReturn a + b.');
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'base']);
    const baseSha = await runGit(repo, ['rev-parse', 'HEAD']);

    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'docs', 'trials'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'src', 'adder.ts'),
      'export function add(a: number, b: number): number {\n  const internalSentinel = 123456;\n  return a + b + (internalSentinel * 0);\n}\n',
    );
    fs.writeFileSync(
      path.join(repo, 'tests', 'adder.test.ts'),
      'import { expect, it } from "vitest";\nit("secret test marker", () => expect(1).toBe(1));\n',
    );
    fs.writeFileSync(path.join(repo, 'docs', 'trials', 'adder.json'), '{"authorRationale":"should never appear"}');
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'surgeon implementation rationale']);

    const blackbox = await buildBlackboxPrompt({
      worktreePath: repo,
      baseCommitSha: baseSha,
      specRelPath: 'specs/adder.md',
      maxBundleBytes: 180_000,
    });
    expect(blackbox).toContain('export function add(a: number, b: number): number;');
    expect(blackbox).toContain('../src/adder.js');
    expect(blackbox).not.toContain('internalSentinel');
    expect(blackbox).not.toContain('secret test marker');
    expect(blackbox).not.toContain('surgeon implementation rationale');
    expect(blackbox).not.toContain('should never appear');

    const auditBundle = await buildAuditBundle({
      repoRoot: repo,
      worktreePath: repo,
      baseCommitSha: baseSha,
      specRelPath: 'specs/adder.md',
      maxBundleBytes: 180_000,
    });
    const audit = auditBundle.prompt;
    expect(audit).toContain('internalSentinel');
    expect(audit).toContain('git diff -M70%');
    expect(audit).toContain('1 changed test file(s) omitted by default');
    expect(audit).not.toContain('secret test marker');
    expect(audit).not.toContain('tests/adder.test.ts');
    expect(audit).not.toContain('should never appear');
    expect(audit).not.toContain('surgeon implementation rationale');
    expect(auditBundle.truncated).toBe(false);
    expect(auditBundle.requiredDiffTruncated).toBe(false);
    expect(auditBundle.omittedFiles).toEqual([]);

    const auditWithTests = await buildAuditBundle({
      repoRoot: repo,
      worktreePath: repo,
      baseCommitSha: baseSha,
      specRelPath: 'specs/adder.md',
      maxBundleBytes: 180_000,
      includeTests: true,
    });
    expect(auditWithTests.prompt).toContain('secret test marker');
    expect(auditWithTests.prompt).toContain('tests/adder.test.ts');
    expect(auditWithTests.prompt).not.toContain('omitted by default');
  });

  it('classifies test file paths across default and custom testsDir without matching production names', () => {
    const cases: Array<[string, boolean, { testsDir: string }?]> = [
      ['tests/adder.test.ts', true],
      ['test/helper.ts', true],
      ['__tests__/unit.ts', true],
      ['src/__tests__/widget.ts', true],
      ['src\\__tests__\\widget.ts', true],
      ['src/foo.test.ts', true],
      ['src/Bar.spec.tsx', true],
      ['spec-suite/e2e.ts', true, { testsDir: 'spec-suite' }],
      ['forge/audio/test/helper.ts', true],
      ['simulation/tests/PhysicsTests.cs', true],
      ['simulation/PhysicsTests.cs', true],
      ['forge/3d/verification-test-suites/test_rock_pbr_relief_textures.py', true],
      ['forge/3d/verification-test-suites/helper.py', true],
      ['pkg/foo_test.go', true],
      ['src/contest.ts', false],
      ['src/test-utils.ts', false],
      ['src/latest.ts', false],
      ['tests-extra/foo.ts', false],
    ];
    for (const [relPath, expected, customPaths] of cases) {
      expect(isTestFilePath(relPath, customPaths)).toBe(expected);
    }
  });

  it('retains added files (or overflow warning) when a large spec prevents appending the diff', async () => {
    const repo = makeTempRepo();
    await runGit(repo, ['init', '-b', 'main']);
    await runGit(repo, ['config', 'user.name', 'Crucible Test']);
    await runGit(repo, ['config', 'user.email', 'test@crucible.local']);

    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'sample', type: 'module' }));
    fs.writeFileSync(path.join(repo, 'specs', 'tight.md'), `# Tight Budget\n${'word '.repeat(550)}\n`);
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'base']);
    const baseSha = await runGit(repo, ['rev-parse', 'HEAD']);

    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'only-added.ts'), 'export const ADDED_SENTINEL = 42;\n');
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'add implementation']);

    const baseline = (await buildAuditBundle({
      repoRoot: repo,
      worktreePath: repo,
      baseCommitSha: baseSha,
      specRelPath: 'specs/tight.md',
      maxBundleBytes: 0,
    })).prompt;
    const baseHeaderSpecBytes = Buffer.byteLength(baseline.slice(0, baseline.indexOf('\n\n## Candidate Diff')), 'utf8');
    const addedBlockBytes = Buffer.byteLength('\n\n### Changed File: src/only-added.ts\n```\nexport const ADDED_SENTINEL = 42;\n```', 'utf8');
    const tightBudget = baseHeaderSpecBytes + addedBlockBytes + 32;

    const audit = (await buildAuditBundle({
      repoRoot: repo,
      worktreePath: repo,
      baseCommitSha: baseSha,
      specRelPath: 'specs/tight.md',
      maxBundleBytes: tightBudget,
    })).prompt;
    expect(audit).not.toContain('## Candidate Diff');
    expect(audit).toContain('ADDED_SENTINEL');
  });

  it('filters auditExcludeGlobs from diffs and file lists, omits binary bytes, and detects Vitest blackbox capability', async () => {
    const repo = makeTempRepo();
    await runGit(repo, ['init', '-b', 'main']);
    await runGit(repo, ['config', 'user.name', 'Crucible Test']);
    await runGit(repo, ['config', 'user.email', 'test@crucible.local']);

    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'godot.md'), '# Godot\nMove player.');
    fs.writeFileSync(path.join(repo, 'assets', 'mod.bin'), Buffer.from([1, 2, 0, 3]));
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'base']);
    const baseSha = await runGit(repo, ['rev-parse', 'HEAD']);

    const textFile = path.join(repo, 'plain.txt');
    const binFile = path.join(repo, 'raw.bin');
    const lateNulFile = path.join(repo, 'late-nul.txt');
    fs.writeFileSync(textFile, 'hello world\n', 'utf8');
    fs.writeFileSync(binFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    fs.writeFileSync(lateNulFile, Buffer.concat([Buffer.alloc(8192, 0x41), Buffer.from([0x00])]));
    expect(isBinaryFile(textFile)).toBe(false);
    expect(isBinaryFile(binFile)).toBe(true);
    expect(isBinaryFile(lateNulFile)).toBe(false);
    fs.unlinkSync(textFile);
    fs.unlinkSync(binFile);
    fs.unlinkSync(lateNulFile);

    fs.mkdirSync(path.join(repo, '.godot', 'imported'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'Player.cs'), 'public class Player { public int Hp = 10; }\n');
    fs.writeFileSync(path.join(repo, '.godot', 'imported', 'huge.txt'), `IMPORT_NOISE\n${'x'.repeat(5000)}\n`);
    fs.writeFileSync(path.join(repo, 'assets', 'hero.png.import'), 'importer="texture"\nIMPORT_EXCLUDED_EXT\n');
    fs.writeFileSync(path.join(repo, 'root-note.tmp'), 'ROOT_WILDCARD_EXCLUDED\n');
    fs.writeFileSync(path.join(repo, 'src', 'a1b.cs'), 'QMARK_EXCLUDED\n');
    fs.writeFileSync(path.join(repo, 'assets', 'exact-skip.txt'), 'EXACT_EXCLUDED\n');
    fs.writeFileSync(path.join(repo, 'assets', 'added.bin'), Buffer.from([0xde, 0xad, 0x00, 0xbe, 0xef]));
    fs.writeFileSync(path.join(repo, 'assets', 'mod.bin'), Buffer.from([9, 8, 0, 7, 6, 5]));
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'candidate']);

    const audit = (await buildAuditBundle({
      repoRoot: repo,
      worktreePath: repo,
      baseCommitSha: baseSha,
      specRelPath: 'specs/godot.md',
      maxBundleBytes: 6000,
      auditExcludeGlobs: ['.godot/**', '**/*.import', '*.tmp', 'src/a?b.cs', 'assets/exact-skip.txt'],
    })).prompt;
    expect(audit).toContain('public class Player');
    expect(audit).toContain('### Changed File: assets/added.bin\n(binary file omitted, 5 bytes)');
    expect(audit).toContain('### Changed File: assets/mod.bin\n(binary file omitted, 6 bytes)');
    expect(audit).not.toContain('IMPORT_NOISE');
    expect(audit).not.toContain('IMPORT_EXCLUDED_EXT');
    expect(audit).not.toContain('ROOT_WILDCARD_EXCLUDED');
    expect(audit).not.toContain('QMARK_EXCLUDED');
    expect(audit).not.toContain('EXACT_EXCLUDED');
    expect(await canRunVitestBlackbox(repo, baseSha)).toBe(false);

    fs.writeFileSync(path.join(repo, 'src', 'mod.ts'), 'export const X = 1;\n');
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'add ts without vitest']);
    expect(await canRunVitestBlackbox(repo, baseSha)).toBe(false);

    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ devDependencies: { vitest: '^2.1.8' } }));
    expect(await canRunVitestBlackbox(repo, baseSha)).toBe(true);
  });

  it('prioritizes production diffs before docs/json, omits giant modified file bodies when diff is complete, and reports truncation/omittedFiles', async () => {
    expect(globToRegExp('**/*.import').test('assets/a.png.import')).toBe(true);
    expect(fileAuditPriority('src/core.ts')).toBe(0);
    expect(fileAuditPriority('tests/core.test.ts')).toBe(1);
    expect(fileAuditPriority('src/util.spec.ts')).toBe(1);
    expect(fileAuditPriority('package.json')).toBe(2);
    expect(fileAuditPriority('tsconfig.test.json')).toBe(2);
    expect(fileAuditPriority('docs/guide.md')).toBe(3);
    expect(fileAuditPriority('package-lock.json')).toBe(3);
    expect(fileAuditPriority('assets/palette.json')).toBe(3);

    // 1. Complete diff with huge modified file: omits giant body, preserves diff (-U6) & small files
    const repo = makeTempRepo();
    await runGit(repo, ['init', '-b', 'main']);
    await runGit(repo, ['config', 'user.name', 'Crucible Bundle']);
    await runGit(repo, ['config', 'user.email', 'bundle@crucible.local']);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'prio.md'), '# Priority\nKeep code diffs.');
    const bigLines = Array.from({ length: 400 }, (_, i) => `export const L${i} = "${'x'.repeat(20)}";`).join('\n');
    fs.writeFileSync(path.join(repo, 'src', 'huge.ts'), `${bigLines}\n`);
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'base']);
    const baseSha = await runGit(repo, ['rev-parse', 'HEAD']);

    fs.writeFileSync(path.join(repo, 'src', 'huge.ts'), `${bigLines}\nexport const HUGE_PATCH = 99;\n`);
    fs.writeFileSync(path.join(repo, 'src', 'small.ts'), 'export const SMALL_PROD = 1;\n');
    fs.writeFileSync(path.join(repo, 'docs', 'notes.md'), '# Notes\nDOCS_SENTINEL\n');
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'update']);

    const fullBundle = await buildAuditBundle({
      repoRoot: repo,
      worktreePath: repo,
      baseCommitSha: baseSha,
      specRelPath: 'specs/prio.md',
      maxBundleBytes: 40_000,
    });
    expect(fullBundle.diffTruncated).toBe(false);
    expect(fullBundle.truncated).toBe(false);
    expect(fullBundle.omittedFiles).toEqual([]);
    expect(fullBundle.prompt).toContain('git diff -M70% -U6');
    expect(fullBundle.prompt).toContain('HUGE_PATCH');
    expect(fullBundle.prompt).toContain('(full body omitted; complete -U6 diff included above');
    expect(fullBundle.prompt.indexOf('diff --git a/src/huge.ts')).toBeLessThan(fullBundle.prompt.indexOf('diff --git a/docs/notes.md'));

    // 2. Tight diff budget truncates docs diff after keeping prod code diff, and reports omittedFiles
    fs.writeFileSync(path.join(repo, 'docs', 'giant.json'), `${JSON.stringify({ pad: 'z'.repeat(6000) })}\n`);
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'add giant json']);

    const tightBundle = await buildAuditBundle({
      repoRoot: repo,
      worktreePath: repo,
      baseCommitSha: baseSha,
      specRelPath: 'specs/prio.md',
      maxBundleBytes: 4800,
    });
    expect(tightBundle.diffTruncated).toBe(true);
    expect(tightBundle.truncated).toBe(true);
    expect(tightBundle.omittedFiles.length).toBeGreaterThan(0);
    expect(tightBundle.prompt).toContain('HUGE_PATCH');
    expect(tightBundle.prompt).toContain('## Overflow Files');
  });

  it('uses remaining bundle budget for diffs exceeding 65% without truncating when full diff fits, and caps oversized diffs within maxBundleBytes', async () => {
    const repo = makeTempRepo();
    await runGit(repo, ['init', '-b', 'main']);
    await runGit(repo, ['config', 'user.name', 'Crucible Bundle']);
    await runGit(repo, ['config', 'user.email', 'bundle@crucible.local']);
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'diff-budget.md'), '# Diff Budget\nPreserve full diffs when they fit.\n');
    const modBase = Array.from({ length: 20 }, (_, i) => `export const M${i} = "${'m'.repeat(30)}";`).join('\n');
    fs.writeFileSync(path.join(repo, 'src', 'mod.ts'), `${modBase}\n`);
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'base']);
    const baseSha = await runGit(repo, ['rev-parse', 'HEAD']);

    const addedLines = Array.from({ length: 120 }, (_, i) => `export const A${i} = "${'a'.repeat(40)}";`).join('\n');
    fs.writeFileSync(path.join(repo, 'src', 'added.ts'), `${addedLines}\nexport const DIFF_TAIL_SENTINEL = true;\n`);
    fs.writeFileSync(path.join(repo, 'src', 'mod.ts'), `${modBase}\nexport const MOD_END_SENTINEL = 1;\n`);
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'change']);

    const rawDiff = await runGit(repo, ['diff', '-M70%', '-U6', `${baseSha}..HEAD`]);
    const diffBytes = Buffer.byteLength(rawDiff, 'utf8');
    const unbounded = await buildAuditBundle({
      repoRoot: repo,
      worktreePath: repo,
      baseCommitSha: baseSha,
      specRelPath: 'specs/diff-budget.md',
      maxBundleBytes: 0,
    });
    const fullPromptBytes = Buffer.byteLength(unbounded.prompt, 'utf8');
    const fitsBudget = fullPromptBytes + 256;
    expect(diffBytes).toBeGreaterThan(Math.floor(fitsBudget * 0.65));

    const fullFit = await buildAuditBundle({
      repoRoot: repo,
      worktreePath: repo,
      baseCommitSha: baseSha,
      specRelPath: 'specs/diff-budget.md',
      maxBundleBytes: fitsBudget,
    });
    expect(fullFit.diffTruncated).toBe(false);
    expect(fullFit.requiredDiffTruncated).toBe(false);
    expect(fullFit.prompt).toContain('DIFF_TAIL_SENTINEL');
    expect(fullFit.prompt).toContain('MOD_END_SENTINEL');
    expect(fullFit.prompt).not.toContain('... [truncated]');
    expect(Buffer.byteLength(fullFit.prompt, 'utf8')).toBeLessThanOrEqual(fitsBudget);

    const overBudget = Math.floor(fullPromptBytes * 0.85);
    const overFit = await buildAuditBundle({
      repoRoot: repo,
      worktreePath: repo,
      baseCommitSha: baseSha,
      specRelPath: 'specs/diff-budget.md',
      maxBundleBytes: overBudget,
    });
    expect(overFit.diffTruncated).toBe(true);
    expect(overFit.requiredDiffTruncated).toBe(true);
    expect(Buffer.byteLength(overFit.prompt, 'utf8')).toBeLessThanOrEqual(overBudget);
    const diffMatch = /```diff\n([\s\S]*?)\n```/.exec(overFit.prompt);
    expect(diffMatch).not.toBeNull();
    const truncatedDiffContent = diffMatch![1]!.replace(/\n\.\.\. \[truncated\]$/, '');
    expect(Buffer.byteLength(truncatedDiffContent, 'utf8')).toBeGreaterThan(Math.floor(overBudget * 0.65));
    expect(overFit.prompt).toContain('## Overflow Files');

    fs.writeFileSync(path.join(repo, 'specs', 'diff-budget.md'), `# Diff Budget\n${'pad '.repeat(550)}\n`);
    const tightBaseline = await buildAuditBundle({
      repoRoot: repo,
      worktreePath: repo,
      baseCommitSha: baseSha,
      specRelPath: 'specs/diff-budget.md',
      maxBundleBytes: 0,
    });
    const tightBaseBytes = Buffer.byteLength(tightBaseline.prompt.slice(0, tightBaseline.prompt.indexOf('\n\n## Candidate Diff')), 'utf8');
    const tightSpecBudget = tightBaseBytes + 32;
    expect(diffBytes).toBeGreaterThan(Math.floor(tightSpecBudget * 0.65));
    const tightFit = await buildAuditBundle({
      repoRoot: repo,
      worktreePath: repo,
      baseCommitSha: baseSha,
      specRelPath: 'specs/diff-budget.md',
      maxBundleBytes: tightSpecBudget,
    });
    expect(tightFit.diffTruncated).toBe(true);
    expect(tightFit.requiredDiffTruncated).toBe(true);
    expect(tightFit.prompt).not.toContain('## Candidate Diff');
    expect(Buffer.byteLength(tightFit.prompt, 'utf8')).toBeLessThanOrEqual(tightSpecBudget);
  });

  it('rejects symlinked or path-escaped specs in readSpecContent', () => {
    const wt = makeTempRepo();
    const outside = makeTempRepo();
    fs.writeFileSync(path.join(outside, 'secret.md'), '# Secret\n');
    fs.symlinkSync(outside, path.join(wt, 'specs'), process.platform === 'win32' ? 'junction' : 'dir');

    expect(() => readSpecContent(wt, 'specs/secret.md')).toThrow(/Refusing to read unsafe symlink specification/);
    expect(() => readSpecContent(wt, '../outside.md')).toThrow(/Refusing to read unsafe symlink specification/);
  });
});

describe('scope-aware consolidation bundles, blind verdict, and multi-root loc.roots', () => {
  async function initGitRepo(repo: string, specRelPath: string, specBody: string): Promise<string> {
    await runGit(repo, ['init', '-b', 'main']);
    await runGit(repo, ['config', 'user.name', 'Crucible Scope Test']);
    await runGit(repo, ['config', 'user.email', 'scope@crucible.local']);
    fs.mkdirSync(path.join(repo, path.dirname(specRelPath)), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'scope-sample', type: 'module' }));
    fs.writeFileSync(path.join(repo, specRelPath), specBody);
    fs.writeFileSync(path.join(repo, 'tests', 'big.test.ts'), `import { describe, it, expect } from 'vitest';\ndescribe('big', () => {\n${Array.from({ length: 120 }, (_, i) => `  it('old case ${i}', () => { expect(${i}).toBeGreaterThanOrEqual(0); });`).join('\n')}\n});\n`);
    fs.writeFileSync(path.join(repo, 'tests', 'other.test.ts'), "import { it, expect } from 'vitest';\nit('untargeted', () => { expect(1).toBe(1); });\n");
    fs.writeFileSync(path.join(repo, 'tests', 'legacy.test.ts'), "import { it, expect } from 'vitest';\n" + Array.from({ length: 120 }, (_, i) => `it('legacy ${i}', () => { expect(${i}).toEqual(${i}); });`).join('\n') + '\n');
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'base']);
    return runGit(repo, ['rev-parse', 'HEAD']);
  }

  it.each<{
    name: string;
    spec: string;
    mutate: (repo: string) => void;
    expectedScopeAware: boolean;
    expectedContains?: string[];
    expectedExcludes?: string[];
  }>([
    {
      name: 'production + test diff keeps Clean-Room isolation',
      spec: '# Prod\n\n## Target Scope\n- `src/app.ts`\n',
      mutate: (r) => {
        fs.writeFileSync(path.join(r, 'src', 'app.ts'), 'export const PROD_MARK = 1;\n');
        fs.writeFileSync(path.join(r, 'tests', 'other.test.ts'), "it('TEST_MARK', () => { expect(1).toBe(1); });\n");
      },
      expectedScopeAware: false,
      expectedContains: ['PROD_MARK', '1 changed test file(s) omitted by default'],
      expectedExcludes: ['TEST_MARK'],
    },
    {
      name: 'mixed prod + test diff even with (consolidate) keeps Clean-Room isolation',
      spec: '# Mixed\n\n## Target Scope\n- `src/app.ts`\n- `tests/other.test.ts` (consolidate)\n',
      mutate: (r) => {
        fs.writeFileSync(path.join(r, 'src', 'app.ts'), 'export const PROD_MARK = 2;\n');
        fs.writeFileSync(path.join(r, 'tests', 'other.test.ts'), "it('MIXED_TEST_MARK', () => { expect(1).toBe(1); });\n");
      },
      expectedScopeAware: false,
      expectedContains: ['PROD_MARK', '1 changed test file(s) omitted by default'],
      expectedExcludes: ['MIXED_TEST_MARK'],
    },
    {
      name: 'out-of-scope untagged test-only diff keeps Clean-Room isolation',
      spec: '# Untagged Out of Scope\n\n## Target Scope\n- `src/app.ts`\n',
      mutate: (r) => {
        fs.writeFileSync(path.join(r, 'tests', 'other.test.ts'), "it('UNTAGGED_MARK', () => { expect(1).toBe(1); });\n");
      },
      expectedScopeAware: false,
      expectedContains: ['1 changed test file(s) omitted by default'],
      expectedExcludes: ['UNTAGGED_MARK'],
    },
    {
      name: 'targeted test-only diff without inline tags (e.g. WorkOrder physicalScopeGlobs) includes targeted tests and excludes untargeted tests',
      spec: '# Test Pruning\n\n## Target Scope\n- `forge/audio/test/**`\n',
      mutate: (r) => {
        fs.mkdirSync(path.join(r, 'forge', 'audio', 'test'), { recursive: true });
        fs.writeFileSync(path.join(r, 'forge', 'audio', 'test', 'prune.ts'), "it('TARGETED_PRUNE_MARK', () => { expect(1).toBe(1); });\n");
        fs.writeFileSync(path.join(r, 'tests', 'other.test.ts'), "it('UNTARGETED_PRUNE_MARK', () => { expect(1).toBe(1); });\n");
      },
      expectedScopeAware: true,
      expectedContains: ['TARGETED_PRUNE_MARK', 'forge/audio/test/prune.ts', 'targeted test diff(s) are included in the Clean-Room Audit bundle', '1 changed test file(s) omitted by default'],
      expectedExcludes: ['UNTARGETED_PRUNE_MARK'],
    },
    {
      name: 'small authorized (consolidate) test-only diff includes targeted test and excludes untargeted test',
      spec: '# Consolidate\n\n## Target Scope\n- `tests/big.test.ts` (consolidate)\n',
      mutate: (r) => {
        fs.writeFileSync(path.join(r, 'tests', 'big.test.ts'), "import { it, expect } from 'vitest';\nit('SMALL_TARGET_MARK', () => { expect(1).toBe(1); });\n");
        fs.writeFileSync(path.join(r, 'tests', 'other.test.ts'), "it('UNTARGETED_EXCLUDED_MARK', () => { expect(1).toBe(1); });\n");
      },
      expectedScopeAware: true,
      expectedContains: ['SMALL_TARGET_MARK', 'tests/big.test.ts', '1 changed test file(s) omitted by default'],
      expectedExcludes: ['UNTARGETED_EXCLUDED_MARK'],
    },
    {
      name: 'targeted test-pruning diff with companion specs and markdown docs includes targeted tests and ignores docs for test-only gating',
      spec: '# Batch Test Pruning\n\n## Target Scope\n- `forge/3d/verification-test-suites/**`\n- `simulation/Tests/**`\n',
      mutate: (r) => {
        fs.mkdirSync(path.join(r, 'specs'), { recursive: true });
        fs.writeFileSync(path.join(r, 'specs', 'other-task.md'), '# Companion Spec\n');
        fs.mkdirSync(path.join(r, 'docs'), { recursive: true });
        fs.writeFileSync(path.join(r, 'docs', 'policy.md'), '# Policy Note\n');
        fs.mkdirSync(path.join(r, 'forge', '3d', 'verification-test-suites'), { recursive: true });
        fs.writeFileSync(path.join(r, 'forge', '3d', 'verification-test-suites', 'test_rock.py'), 'def test_ROCK_TARGET_MARK():\n    assert True\n');
        fs.mkdirSync(path.join(r, 'simulation', 'Tests'), { recursive: true });
        fs.writeFileSync(path.join(r, 'simulation', 'Tests', 'LookdevTests.cs'), '// SIM_TARGET_MARK\n');
        fs.writeFileSync(path.join(r, 'tests', 'other.test.ts'), "it('UNTARGETED_WITH_DOCS_MARK', () => { expect(1).toBe(1); });\n");
      },
      expectedScopeAware: true,
      expectedContains: ['ROCK_TARGET_MARK', 'SIM_TARGET_MARK', '1 changed test file(s) omitted by default'],
      expectedExcludes: ['UNTARGETED_WITH_DOCS_MARK'],
    },
  ])('gates scope-aware test inclusion: $name', async ({ spec, mutate, expectedScopeAware, expectedContains, expectedExcludes }) => {
    const repo = makeTempRepo();
    const baseSha = await initGitRepo(repo, 'specs/task.md', spec);
    mutate(repo);
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'change']);
    const bundle = await buildAuditBundle({ repoRoot: repo, worktreePath: repo, baseCommitSha: baseSha, specRelPath: 'specs/task.md', maxBundleBytes: 64_000 });
    expect(bundle.testRefactorScopeAware).toBe(expectedScopeAware);
    expect(bundle.astSummaryIncluded).toBe(false);
    for (const s of expectedContains ?? []) expect(bundle.prompt).toContain(s);
    for (const s of expectedExcludes ?? []) expect(bundle.prompt).not.toContain(s);
  });

  it('emits bounded AST structural summaries and omission notice for oversized (consolidate) and (retire) test diffs, and fails safe when unsummarizable', async () => {
    // 1. Oversized (consolidate)
    const repo = makeTempRepo();
    const baseSha = await initGitRepo(repo, 'specs/cons.md', '# Consolidate Big\n\n## Target Scope\n- `tests/big.test.ts` (consolidate)\n');
    const afterBig = [
      "import { describe, it, expect } from 'vitest';",
      "describe('consolidated suite', () => {",
      ...Array.from({ length: 60 }, (_, i) => `  it('new case ${i}', () => { expect(v${i}).toBe(${i}); });`),
      '});',
    ].join('\n');
    fs.writeFileSync(path.join(repo, 'tests', 'big.test.ts'), `${afterBig}\n`);
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'consolidate big']);

    const consBundle = await buildAuditBundle({ repoRoot: repo, worktreePath: repo, baseCommitSha: baseSha, specRelPath: 'specs/cons.md', maxBundleBytes: 4500 });
    expect(consBundle.testRefactorScopeAware).toBe(true);
    expect(consBundle.astSummaryIncluded).toBe(true);
    expect(consBundle.diffTruncated).toBe(true);
    expect(consBundle.requiredDiffTruncated).toBe(true);
    expect(consBundle.omittedFiles).toContain('tests/big.test.ts');
    expect(consBundle.prompt).toContain('## Scope-Aware Test Refactoring Omission Notice');
    expect(consBundle.prompt).toContain('## AST Structural Summaries (Targeted Test Files)');
    expect(consBundle.prompt).toContain('consolidated suite');
    expect(consBundle.prompt).toContain('Matchers: toBe=60');

    // Tiny budget cannot fit summary -> astSummaryIncluded=false
    const tinyBundle = await buildAuditBundle({ repoRoot: repo, worktreePath: repo, baseCommitSha: baseSha, specRelPath: 'specs/cons.md', maxBundleBytes: 400 });
    expect(tinyBundle.testRefactorScopeAware).toBe(true);
    expect(tinyBundle.astSummaryIncluded).toBe(false);

    // 2. Oversized (retire) deletion
    const retRepo = makeTempRepo();
    const retBase = await initGitRepo(retRepo, 'specs/ret.md', '# Retire\n\n## Target Scope\n- `tests/legacy.test.ts` (retire)\n');
    fs.unlinkSync(path.join(retRepo, 'tests', 'legacy.test.ts'));
    await runGit(retRepo, ['add', '-A']);
    await runGit(retRepo, ['commit', '-m', 'retire legacy']);
    const retBundle = await buildAuditBundle({ repoRoot: retRepo, worktreePath: retRepo, baseCommitSha: retBase, specRelPath: 'specs/ret.md', maxBundleBytes: 4500 });
    expect(retBundle.testRefactorScopeAware).toBe(true);
    expect(retBundle.astSummaryIncluded).toBe(true);
    expect(retBundle.prompt).toContain('deleted, lines=121');
    expect(retBundle.prompt).toContain('toEqual=120');

    // 3. Non-TS test file -> astSummaryIncluded=false
    const pyRepo = makeTempRepo();
    const pyBase = await initGitRepo(pyRepo, 'specs/py.md', '# Py\n\n## Target Scope\n- `tests/test_big.py` (consolidate)\n');
    fs.writeFileSync(path.join(pyRepo, 'tests', 'test_big.py'), Array.from({ length: 120 }, (_, i) => `def test_case_${i}():\n    assert ${i} == ${i}\n`).join('\n'));
    await runGit(pyRepo, ['add', '.']);
    await runGit(pyRepo, ['commit', '-m', 'add py test']);
    const pyBundle = await buildAuditBundle({ repoRoot: pyRepo, worktreePath: pyRepo, baseCommitSha: pyBase, specRelPath: 'specs/py.md', maxBundleBytes: 2000 });
    expect(pyBundle.testRefactorScopeAware).toBe(true);
    expect(pyBundle.astSummaryIncluded).toBe(false);

    // 4. Non-TS targeted test diff exceeding 65% diffBudget but fitting within total maxBundleBytes -> full diff included without truncation
    const fitRepo = makeTempRepo();
    const fitBase = await initGitRepo(fitRepo, 'specs/fit.md', '# Fit\n\n## Target Scope\n- `simulation/Tests/**`\n');
    fs.mkdirSync(path.join(fitRepo, 'simulation', 'Tests'), { recursive: true });
    const csBody = Array.from({ length: 200 }, (_, i) => `// line_${i}_${'x'.repeat(40)}`).join('\n') + '\n// FIT_FULL_CS_END\n';
    fs.writeFileSync(path.join(fitRepo, 'simulation', 'Tests', 'FitTests.cs'), csBody);
    await runGit(fitRepo, ['add', '.']);
    await runGit(fitRepo, ['commit', '-m', 'add cs test']);
    const rawCsDiff = await runGit(fitRepo, ['diff', '-M70%', '-U6', `${fitBase}..HEAD`, '--', 'simulation/Tests/FitTests.cs']);
    const fitBaseline = await buildAuditBundle({ repoRoot: fitRepo, worktreePath: fitRepo, baseCommitSha: fitBase, specRelPath: 'specs/fit.md', maxBundleBytes: 0 });
    const rawDiffBytes = Buffer.byteLength(rawCsDiff, 'utf8');
    // Pick maxBundleBytes so rawDiffBytes > 65% of maxBundleBytes while full prompt still fits inside maxBundleBytes.
    const fullPromptBytes = Buffer.byteLength(fitBaseline.prompt, 'utf8');
    const tightButFittingBudget = fullPromptBytes + 200;
    expect(rawDiffBytes).toBeGreaterThan(Math.floor(tightButFittingBudget * 0.65));
    const fitBundle = await buildAuditBundle({ repoRoot: fitRepo, worktreePath: fitRepo, baseCommitSha: fitBase, specRelPath: 'specs/fit.md', maxBundleBytes: tightButFittingBudget });
    expect(fitBundle.testRefactorScopeAware).toBe(true);
    expect(fitBundle.diffTruncated).toBe(false);
    expect(fitBundle.requiredDiffTruncated).toBe(false);
    expect(fitBundle.prompt).toContain('FIT_FULL_CS_END');
  });

  it('allows oversized authorized test refactorings with AST summaries in computePanelVerdict & runBlindTrial while keeping prod truncations blocked', async () => {
    const mkEval = (): EvaluatorTrialResult => ({
      evaluatorId: 'antigravity', label: 'AGY', provider: 'agy', model: 'm', effort: 'high',
      required: true, quotaExempt: false, status: 'COMPLETED', durationMs: 1, observedModel: 'm',
      quotaReason: null, errorMessage: null,
      audit: { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'ok', discardRationale: null, findings: [] },
      blackbox: null,
    });
    const cases: Array<{ name: string; opts: Parameters<typeof computePanelVerdict>[4]; expected: boolean }> = [
      { name: 'prod truncated blocked', opts: { mode: 'audit', requiredDiffTruncated: true }, expected: false },
      { name: 'scope-aware without ast summary blocked', opts: { mode: 'audit', requiredDiffTruncated: true, testRefactorScopeAware: true, astSummaryIncluded: false }, expected: false },
      { name: 'ast summary without scope-aware blocked', opts: { mode: 'audit', requiredDiffTruncated: true, testRefactorScopeAware: false, astSummaryIncluded: true }, expected: false },
      { name: 'scope-aware + ast summary allowed', opts: { mode: 'audit', requiredDiffTruncated: true, testRefactorScopeAware: true, astSummaryIncluded: true }, expected: true },
    ];
    for (const c of cases) {
      expect(computePanelVerdict(true, [mkEval()], 4, undefined, c.opts).canMerge, c.name).toBe(c.expected);
    }

    const repo = makeTempRepo();
    await initGitRepo(repo, 'specs/blind-cons.md', '# Blind Consolidate\n\n## Target Scope\n- `tests/big.test.ts` (consolidate)\n');
    fs.writeFileSync(path.join(repo, 'specs', 'blind-prod.md'), '# Blind Prod\n\n## Target Scope\n- `src/big.ts`\n');
    const cfg: CrucibleConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      maxProductionLines: 0,
      maxBundleBytes: 4500,
      evaluators: [DEFAULT_CONFIG.evaluators[0]!],
      verifyCommands: [{ name: 'test', command: 'node -e "process.exit(0)"' }],
      reviewConsensus: { enabled: false },
    };
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(cfg, null, 2));
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'add config']);

    const runners: RunnerRegistry = {
      agy: async () => ({ parsedJson: { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'ok', discardRationale: '', findings: [] }, observedModel: 'm' }),
      codex: async () => ({ parsedJson: { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'ok', discardRationale: '', findings: [] }, observedModel: 'm' }),
      claude: async () => ({ parsedJson: { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'ok', discardRationale: '', findings: [] }, observedModel: 'm' }),
    };

    const consWt = await startWorktree({ repoRoot: repo, slug: 'blind-cons', config: cfg });
    fs.writeFileSync(path.join(consWt.worktreePath, 'tests', 'big.test.ts'), `import { describe, it, expect } from 'vitest';\ndescribe('c', () => {\n${Array.from({ length: 60 }, (_, i) => `  it('c${i}', () => { expect(x${i}).toBe(${i}); });`).join('\n')}\n});\n`);
    await runGit(consWt.worktreePath, ['add', '.']);
    await runGit(consWt.worktreePath, ['commit', '-m', 'oversized consolidate']);

    const consTrial = await runBlindTrial({ repoRoot: repo, slug: 'blind-cons', config: cfg, mode: 'audit', runners });
    expect(consTrial.bundleTruncated).toBe(true);
    expect(consTrial.requiredDiffTruncated).toBe(false);
    expect(consTrial.canMerge).toBe(true);
    expect(() => assertTrialAcceptableForMerge(consTrial, cfg, 'blind-cons', 'docs/trials')).not.toThrow();

    const consCached = await runBlindTrial({ repoRoot: repo, slug: 'blind-cons', config: cfg, mode: 'audit', runners });
    expect(consCached.cacheHit).toBe(true);
    expect(consCached.canMerge).toBe(true);
    expect(consCached.requiredDiffTruncated).toBe(false);

    const prodWt = await startWorktree({ repoRoot: repo, slug: 'blind-prod', config: cfg });
    fs.mkdirSync(path.join(prodWt.worktreePath, 'src'), { recursive: true });
    fs.writeFileSync(path.join(prodWt.worktreePath, 'src', 'big.ts'), Array.from({ length: 200 }, (_, i) => `export const V${i} = ${i};`).join('\n') + '\n');
    await runGit(prodWt.worktreePath, ['add', '.']);
    await runGit(prodWt.worktreePath, ['commit', '-m', 'oversized prod']);

    const prodTrial = await runBlindTrial({ repoRoot: repo, slug: 'blind-prod', config: cfg, mode: 'audit', runners });
    expect(prodTrial.requiredDiffTruncated).toBe(true);
    expect(prodTrial.canMerge).toBe(false);
    expect(() => assertTrialAcceptableForMerge(prodTrial, cfg, 'blind-prod', 'docs/trials')).toThrow(/required changed-file diffs truncated/i);
  });

  it('loads root crucible.config.json cleanly with multi-root loc.roots', () => {
    const repoRoot = path.resolve(import.meta.dirname, '../../..');
    const cfg = loadConfig(repoRoot);
    expect(cfg.loc?.roots).toEqual(['src', 'vscode-extension/src']);
    expect(resolveProductionRoots(repoRoot, cfg.loc, cfg.paths)).toEqual(['src', 'vscode-extension/src']);
  });

  it('keeps 1..5 severity rubric anchors while directing auditors to omit findings below minBlockingSeverity', async () => {
    const repo = makeTempRepo();
    const baseSha = await initGitRepo(repo, 'specs/rubric.md', '# Rubric\n\n## Target Scope\n- `src/a.ts`\n');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const A = 1;\n');
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'add a']);

    const bundle = await buildAuditBundle({
      repoRoot: repo, worktreePath: repo, baseCommitSha: baseSha, specRelPath: 'specs/rubric.md', maxBundleBytes: 64_000, minBlockingSeverity: 4,
    });
    expect(bundle.prompt).toContain('5 (Fatal):');
    expect(bundle.prompt).toContain('4 (Major):');
    expect(bundle.prompt).toContain('3 (Moderate, non-blocking):');
    expect(bundle.prompt).toContain('2 (Minor, non-blocking):');
    expect(bundle.prompt).toContain('1 (Trivial, non-blocking):');
    expect(bundle.prompt).toContain('OMIT all findings scored below 4');
    expect(bundle.prompt).toContain('If no findings remain, return `findings: []` and `recommendation: "APPROVE"`');
    expect(bundle.prompt).not.toContain('Otherwise return');
    expect(bundle.prompt).toContain('findings: []');
    expect(bundle.prompt).toContain('introduced, modified, or newly exposed/worsened by the candidate diff');
    expect(bundle.prompt).toContain('untouched pre-existing baseline debt');

    const withOnt = await buildAuditBundle({
      repoRoot: repo, worktreePath: repo, baseCommitSha: baseSha, specRelPath: 'specs/rubric.md', maxBundleBytes: 64_000, minBlockingSeverity: 4,
      ontologyPromptBlock: '## Workspace Ontology (Auto-Bound: core-harness)\n- [blocking] `core-harness.verify-green` | Pass verify.',
    });
    expect(withOnt.prompt).toContain('introduced, modified, or newly exposed/worsened by the candidate diff');
    expect(withOnt.prompt).toContain('Untouched pre-existing baseline debt');
    expect(withOnt.prompt).toContain('omit it from `findings`');
  });

  it('places ontologyPromptBlock before Candidate Diff in testRefactorScopeAware path and disables all truncation when maxBundleBytes <= 0', async () => {
    const repo = makeTempRepo();
    const baseSha = await initGitRepo(repo, 'specs/cons-ont.md', '# Consolidate\n\n## Target Scope\n- `tests/big.test.ts` (consolidate)\n');
    const ontologyPromptBlock = '## Workspace Ontology (Auto-Bound: core-harness)\n- [blocking] `core-harness.contract-delivery-integrity` | Never drop blocking criteria.';
    const afterBig = [
      "import { describe, it, expect } from 'vitest';",
      "describe('consolidated suite', () => {",
      ...Array.from({ length: 60 }, (_, i) => `  it('new case ${i}', () => { expect(v${i}).toBe(${i}); });`),
      '});',
    ].join('\n');
    fs.writeFileSync(path.join(repo, 'tests', 'big.test.ts'), `${afterBig}\n`);
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'consolidate big']);

    // maxBundleBytes: 0 on testRefactorScopeAware emits full diff with zero truncation
    const unboundedScope = await buildAuditBundle({
      repoRoot: repo, worktreePath: repo, baseCommitSha: baseSha,
      specRelPath: 'specs/cons-ont.md', maxBundleBytes: 0, ontologyPromptBlock,
    });
    expect(unboundedScope.truncated).toBe(false);
    expect(unboundedScope.diffTruncated).toBe(false);
    expect(unboundedScope.requiredDiffTruncated).toBe(false);
    expect(unboundedScope.omittedFiles).toEqual([]);
    expect(unboundedScope.prompt).toContain('new case 59');
    expect(unboundedScope.prompt).not.toContain('... [truncated]');

    // Tight positive budget in testRefactorScopeAware still places ontology BEFORE Candidate Diff
    const unboundedBytes = Buffer.byteLength(unboundedScope.prompt, 'utf8');
    const prefixBytes = Buffer.byteLength(unboundedScope.prompt.slice(0, unboundedScope.prompt.indexOf('\n\n## Candidate Diff')), 'utf8');
    const tightScopeBudget = Math.floor((prefixBytes + unboundedBytes) / 2);
    const tightScope = await buildAuditBundle({
      repoRoot: repo, worktreePath: repo, baseCommitSha: baseSha,
      specRelPath: 'specs/cons-ont.md', maxBundleBytes: tightScopeBudget, ontologyPromptBlock,
    });
    expect(tightScope.testRefactorScopeAware).toBe(true);
    expect(tightScope.diffTruncated).toBe(true);
    const tightOntIdx = tightScope.prompt.indexOf('core-harness.contract-delivery-integrity');
    const tightSpecIdx = tightScope.prompt.indexOf('## Specification');
    const tightDiffIdx = tightScope.prompt.indexOf('## Candidate Diff');
    expect(tightOntIdx).toBeGreaterThan(-1);
    expect(tightOntIdx).toBeLessThan(tightSpecIdx);
    expect(tightDiffIdx).toBeGreaterThan(tightSpecIdx);

    // maxBundleBytes: 0 on normal path disables perFileCap (>24KB), discard 1200-char slice, and blackbox omission
    const normRepo = makeTempRepo();
    await runGit(normRepo, ['init', '-b', 'main']);
    await runGit(normRepo, ['config', 'user.name', 'Unbounded Test']);
    await runGit(normRepo, ['config', 'user.email', 'unbounded@crucible.local']);
    fs.mkdirSync(path.join(normRepo, 'specs'), { recursive: true });
    fs.mkdirSync(path.join(normRepo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(normRepo, 'docs', 'discards'), { recursive: true });
    fs.writeFileSync(path.join(normRepo, 'package.json'), JSON.stringify({ name: 'ub', type: 'module' }));
    fs.writeFileSync(path.join(normRepo, 'specs', 'ub.md'), '# Unbounded\nKeep full bodies.');
    const hugeLines = Array.from({ length: 650 }, (_, i) => `export const ROW_${i} = "${'x'.repeat(32)}";`).join('\n');
    fs.writeFileSync(path.join(normRepo, 'src', 'huge.ts'), `${hugeLines}\n`);
    fs.writeFileSync(path.join(normRepo, 'docs', 'discards', '20261201-0000-old.md'), `${'LESSON '.repeat(300)}DISCARD_TAIL_SENTINEL\n`);
    await runGit(normRepo, ['add', '.']);
    await runGit(normRepo, ['commit', '-m', 'base']);
    const normBase = await runGit(normRepo, ['rev-parse', 'HEAD']);

    fs.writeFileSync(path.join(normRepo, 'src', 'huge.ts'), `${hugeLines}\nexport const HUGE_MOD_TAIL = true;\n`);
    for (let i = 0; i < 6; i += 1) {
      fs.writeFileSync(path.join(normRepo, 'src', `mod${i}.ts`), `export function fn${i}(): number { return ${i}; }\n`);
    }
    await runGit(normRepo, ['add', '.']);
    await runGit(normRepo, ['commit', '-m', 'update']);

    const unboundedAudit = await buildAuditBundle({
      repoRoot: normRepo, worktreePath: normRepo, baseCommitSha: normBase,
      specRelPath: 'specs/ub.md', maxBundleBytes: 0, ontologyPromptBlock,
    });
    expect(unboundedAudit.truncated).toBe(false);
    expect(unboundedAudit.diffTruncated).toBe(false);
    expect(unboundedAudit.requiredDiffTruncated).toBe(false);
    expect(unboundedAudit.omittedFiles).toEqual([]);
    expect(unboundedAudit.prompt).toContain('ROW_0');
    expect(unboundedAudit.prompt).toContain('### Changed File:');
    expect(unboundedAudit.prompt).toContain('surrounding context only');
    expect(unboundedAudit.prompt).toContain('untouched pre-existing baseline debt');
    expect(unboundedAudit.prompt).toContain('HUGE_MOD_TAIL');
    expect(unboundedAudit.prompt).not.toContain('(full body omitted;');
    expect(unboundedAudit.prompt).toContain('DISCARD_TAIL_SENTINEL');

    const unboundedBb = await buildBlackboxPrompt({
      worktreePath: normRepo, baseCommitSha: normBase, specRelPath: 'specs/ub.md', maxBundleBytes: 0,
    });
    expect(unboundedBb).not.toContain('## Omitted Modules');
    for (let i = 0; i < 6; i += 1) expect(unboundedBb).toContain(`export function fn${i}(): number;`);
  });

  it('compacts diff context (-U6 -> -U2/-U1/-U0) losslessly when -U6 exceeds maxBundleBytes due to context lines', async () => {
    const repo = makeTempRepo();
    await runGit(repo, ['init', '-b', 'main']);
    await runGit(repo, ['config', 'user.name', 'Test']);
    await runGit(repo, ['config', 'user.email', 'test@example.com']);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    const padding = (tag: string, n: number) => Array.from({ length: n }, (_, i) => `export const ${tag}_${i} = "${'x'.repeat(60)}";`).join('\n');
    for (let f = 0; f < 5; f += 1) {
      fs.writeFileSync(path.join(repo, 'src', `mod${f}.ts`), `${padding(`A${f}`, 8)}\nexport const TARGET_${f} = 1;\n${padding(`B${f}`, 8)}\n`, 'utf8');
    }
    fs.writeFileSync(path.join(repo, 'specs', 'compact.md'), '# Compact\nUpdate TARGET values.\n', 'utf8');
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'base']);
    const baseSha = (await runGit(repo, ['rev-parse', 'HEAD'])).trim();
    for (let f = 0; f < 5; f += 1) {
      fs.writeFileSync(path.join(repo, 'src', `mod${f}.ts`), `${padding(`A${f}`, 8)}\nexport const TARGET_${f} = 2;\n${padding(`B${f}`, 8)}\n`, 'utf8');
    }
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'update targets']);

    const fullU6 = await buildAuditBundle({
      repoRoot: repo, worktreePath: repo, baseCommitSha: baseSha,
      specRelPath: 'specs/compact.md', maxBundleBytes: 0,
    });
    const rawU6 = await runGit(repo, ['diff', '-M70%', '-U6', `${baseSha}..HEAD`, '--', 'src']);
    const rawU0 = await runGit(repo, ['diff', '-M70%', '-U0', `${baseSha}..HEAD`, '--', 'src']);
    const headerLen = Buffer.byteLength(fullU6.prompt.slice(0, fullU6.prompt.indexOf('\n\n## Candidate Diff')), 'utf8');
    const budget = headerLen + Buffer.byteLength(rawU0, 'utf8') + 600;
    expect(budget).toBeLessThan(headerLen + Buffer.byteLength(rawU6, 'utf8'));

    const compacted = await buildAuditBundle({
      repoRoot: repo, worktreePath: repo, baseCommitSha: baseSha,
      specRelPath: 'specs/compact.md', maxBundleBytes: budget,
    });
    expect(compacted.diffTruncated).toBe(false);
    expect(compacted.requiredDiffTruncated).toBe(false);
    expect(Buffer.byteLength(compacted.prompt, 'utf8')).toBeLessThanOrEqual(budget);
    expect(compacted.prompt).toMatch(/git diff -M70% -U[012]/);
    for (let f = 0; f < 5; f += 1) {
      expect(compacted.prompt).toContain(`export const TARGET_${f} = 2;`);
    }
  });

  it('losslessly chunks a 43-file >200KB mixed C#/Python/TS diff under 180KB and runs Map-Reduce audit preserving L4 findings', async () => {
    const repo = makeTempRepo();
    await runGit(repo, ['init', '-b', 'main']);
    await runGit(repo, ['config', 'user.name', 'Test']);
    await runGit(repo, ['config', 'user.email', 'test@example.com']);
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'engine', 'Tests'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'forge', '3d', 'tests'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'forge', 'audio', 'test'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'simulation', 'Tests'), { recursive: true });

    const files: string[] = [];
    const body = (idx: number, ext: string) =>
      Array.from({ length: 72 }, (_, line) => `// file_${idx}_${ext}_line_${line}_${'z'.repeat(58)}`).join('\n') + '\n';
    for (let i = 0; i < 21; i += 1) files.push(`engine/Tests/EngineCase${i}Tests.cs`);
    for (let i = 0; i < 2; i += 1) files.push(`forge/3d/tests/test_asset_${i}.py`);
    for (let i = 0; i < 5; i += 1) files.push(`forge/audio/test/audio-${i}.test.ts`);
    for (let i = 0; i < 15; i += 1) files.push(`simulation/Tests/SimCase${i}Tests.cs`);
    expect(files).toHaveLength(43);

    for (let i = 0; i < files.length; i += 1) {
      fs.writeFileSync(path.join(repo, files[i]!), body(i, path.extname(files[i]!)), 'utf8');
    }
    fs.writeFileSync(
      path.join(repo, 'specs', 'prune-batch.md'),
      '# Prune Batch\nRemove qualitative tests.\n\n## Target Scope\n- `engine/Tests/**`\n- `forge/3d/tests/**`\n- `forge/audio/test/**`\n- `simulation/Tests/**`\n',
      'utf8',
    );
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'base']);

    const cfg: CrucibleConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      maxProductionLines: 0,
      maxBundleBytes: 180_000,
      auditIncludeTests: true,
      evaluators: [DEFAULT_CONFIG.evaluators[0]!],
      verifyCommands: [{ name: 'test', command: 'node -e "process.exit(0)"' }],
      reviewConsensus: { enabled: false },
    };
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(cfg, null, 2));
    await runGit(repo, ['add', 'crucible.config.json']);
    await runGit(repo, ['commit', '-m', 'cfg']);
    const baseSha = (await runGit(repo, ['rev-parse', 'HEAD'])).trim();

    const wt = await startWorktree({ repoRoot: repo, slug: 'prune-batch', config: cfg });
    for (let i = 0; i < files.length; i += 1) {
      const target = path.join(wt.worktreePath, files[i]!);
      if (i % 3 === 0) fs.unlinkSync(target);
      else fs.writeFileSync(target, `// retained_${i}\n`, 'utf8');
    }
    await runGit(wt.worktreePath, ['add', '-A']);
    await runGit(wt.worktreePath, ['commit', '-m', 'prune 43 mixed files']);

    const rawDiff = await runGit(wt.worktreePath, ['diff', '-U0', `${baseSha}..HEAD`]);
    expect(Buffer.byteLength(rawDiff, 'utf8')).toBeGreaterThan(200_000);

    const chunked = await buildChunkedAuditBundles({
      repoRoot: repo,
      worktreePath: wt.worktreePath,
      baseCommitSha: baseSha,
      specRelPath: 'specs/prune-batch.md',
      maxBundleBytes: 180_000,
      includeTests: true,
    });
    expect(chunked.chunked).toBe(true);
    expect(chunked.requiredDiffTruncated).toBe(false);
    expect(chunked.chunks.length).toBeGreaterThanOrEqual(2);
    expect(new Set(chunked.allCoveredFiles).size).toBe(43);
    for (const c of chunked.chunks) {
      expect(Buffer.byteLength(c.prompt, 'utf8')).toBeLessThanOrEqual(180_000);
    }

    const seenPrompts: string[] = [];
    const approveRunners: RunnerRegistry = {
      agy: async (req) => {
        seenPrompts.push(req.prompt);
        return { parsedJson: { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'chunk ok', discardRationale: '', findings: [] }, observedModel: 'm' };
      },
      codex: async () => ({ parsedJson: { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'ok', discardRationale: '', findings: [] }, observedModel: 'm' }),
      claude: async () => ({ parsedJson: { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'ok', discardRationale: '', findings: [] }, observedModel: 'm' }),
    };

    const approveTrial = await runBlindTrial({ repoRoot: repo, slug: 'prune-batch', config: cfg, mode: 'audit', runners: approveRunners, noCache: true });
    expect(approveTrial.requiredDiffTruncated).toBe(false);
    expect(approveTrial.bundleTruncated).toBe(false);
    expect(approveTrial.canMerge).toBe(true);
    expect(seenPrompts.length).toBe(chunked.chunks.length + 1);
    expect(seenPrompts.at(-1)).toContain('cross-chunk synthesis');

    // A blocking L4 finding from one Map chunk MUST survive even when sibling chunks + synthesis return APPROVE.
    let callIdx = 0;
    const mixedRunners: RunnerRegistry = {
      agy: async () => {
        callIdx += 1;
        if (callIdx === 1) {
          return {
            parsedJson: {
              recommendation: 'FIX',
              conceptualIntegrityScore: 5,
              summary: 'chunk 1 defect',
              discardRationale: '',
              findings: [{ id: 'F-CH1', severity: 4, category: 'correctness', filePath: files[0]!, summary: 'Deleted quantitative assertion', action: 'Restore check' }],
            },
            observedModel: 'm',
          };
        }
        return { parsedJson: { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'rest ok', discardRationale: '', findings: [] }, observedModel: 'm' };
      },
      codex: async () => ({ parsedJson: { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'ok', discardRationale: '', findings: [] }, observedModel: 'm' }),
      claude: async () => ({ parsedJson: { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'ok', discardRationale: '', findings: [] }, observedModel: 'm' }),
    };
    const mixedTrial = await runBlindTrial({ repoRoot: repo, slug: 'prune-batch', config: cfg, mode: 'audit', runners: mixedRunners, noCache: true });
    expect(mixedTrial.requiredDiffTruncated).toBe(false);
    expect(mixedTrial.overallRecommendation).toBe('FIX');
    expect(mixedTrial.canMerge).toBe(false);
    expect(mixedTrial.evaluatorResults[0]?.audit?.findings.some((f) => f.id === 'F-CH1' && f.severity === 4)).toBe(true);

    const directMerge = mergeChunkedAuditOutputs({
      chunkAudits: [
        { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'ok', discardRationale: null, findings: [{ id: 'F-S4', severity: 4, category: 'security', filePath: 'a.ts', summary: 'Issue', action: 'Fix' }] },
      ],
      synthesisAudit: { recommendation: 'APPROVE', conceptualIntegrityScore: 10, summary: 'looks good', discardRationale: null, findings: [] },
      minBlockingSeverity: 4,
    });
    expect(directMerge.recommendation).toBe('FIX');
    expect(directMerge.conceptualIntegrityScore).toBe(9);
  });

  it('splits a single oversized hunk cleanly on line boundaries and fails closed when maxChunks is exceeded', async () => {
    const repo = makeTempRepo();
    await runGit(repo, ['init', '-b', 'main']);
    await runGit(repo, ['config', 'user.name', 'Test']);
    await runGit(repo, ['config', 'user.email', 'test@example.com']);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'huge.md'), '# Huge\nAdd generated module.\n', 'utf8');
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'base']);
    const baseSha = (await runGit(repo, ['rev-parse', 'HEAD'])).trim();

    const lines = Array.from({ length: 650 }, (_, i) => `export const ROW_${i} = "${'a'.repeat(55)}";`);
    fs.writeFileSync(path.join(repo, 'src', 'huge.ts'), `${lines.join('\n')}\n`, 'utf8');
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'add huge file']);

    const split = await buildChunkedAuditBundles({
      repoRoot: repo,
      worktreePath: repo,
      baseCommitSha: baseSha,
      specRelPath: 'specs/huge.md',
      maxBundleBytes: 18_000,
      maxChunks: 10,
      minChunkDiffBytes: 4_000,
    });
    expect(split.chunked).toBe(true);
    expect(split.requiredDiffTruncated).toBe(false);
    expect(split.chunks.length).toBeGreaterThanOrEqual(3);
    const joined = split.chunks.map((c) => c.prompt).join('\n');
    expect(joined).toContain('ROW_0');
    expect(joined).toContain('ROW_325');
    expect(joined).toContain('ROW_649');
    expect(joined).toContain('split to fit budget');

    const overflow = await buildChunkedAuditBundles({
      repoRoot: repo,
      worktreePath: repo,
      baseCommitSha: baseSha,
      specRelPath: 'specs/huge.md',
      maxBundleBytes: 18_000,
      maxChunks: 2,
      minChunkDiffBytes: 4_000,
    });
    expect(overflow.chunked).toBe(false);
    expect(overflow.requiredDiffTruncated).toBe(true);
  });

  it('disambiguates colliding finding IDs across chunks, fails closed on synthesis overflow, preserves test->src renames, and protects consensus dossier', async () => {
    // 1) Duplicate F-1 IDs from separate chunks must remain distinct so downstream Map lookups keep every blocking finding.
    const merged = mergeChunkedAuditOutputs({
      chunkAudits: [
        { recommendation: 'FIX', conceptualIntegrityScore: 6, summary: 'c1', discardRationale: null, findings: [{ id: 'F-1', severity: 4, category: 'correctness', filePath: 'src/a.ts', summary: 'Bug in A', action: 'Fix A' }] },
        { recommendation: 'FIX', conceptualIntegrityScore: 5, summary: 'c2', discardRationale: null, findings: [{ id: 'F-1', severity: 5, category: 'security', filePath: 'src/b.ts', summary: 'Bug in B', action: 'Fix B' }] },
      ],
      synthesisAudit: { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'ok', discardRationale: null, findings: [] },
      minBlockingSeverity: 4,
    });
    expect(merged.findings.length).toBe(2);
    expect(new Set(merged.findings.map((f) => f.id)).size).toBe(2);
    expect(merged.findings.some((f) => f.filePath === 'src/a.ts')).toBe(true);
    expect(merged.findings.some((f) => f.filePath === 'src/b.ts')).toBe(true);

    // 2) buildChunkedAuditSynthesisPromptChecked compacts prefix before flagging truncation, and flags truncated=true when findings cannot fit.
    const bigSpec = `# Spec\n${'word '.repeat(2000)}`;
    const chunkReports = [
      { index: 1, total: 2, files: ['src/a.ts'], audit: { recommendation: 'FIX' as const, conceptualIntegrityScore: 5, summary: 'chunk 1', discardRationale: null, findings: [{ id: 'F-1', severity: 4 as const, category: 'correctness' as const, filePath: 'src/a.ts', summary: 'Keep blocking finding alpha', action: 'Fix' }] } },
      { index: 2, total: 2, files: ['src/b.ts'], audit: { recommendation: 'FIX' as const, conceptualIntegrityScore: 5, summary: 'chunk 2', discardRationale: null, findings: [{ id: 'F-2', severity: 5 as const, category: 'security' as const, filePath: 'src/b.ts', summary: 'Keep blocking finding beta', action: 'Fix' }] } },
    ];
    const compacted = buildChunkedAuditSynthesisPromptChecked({
      baseSections: ['instr', bigSpec, '## Full Change Overview\n- src/a.ts\n- src/b.ts'],
      chunkReports,
      maxBundleBytes: 2_500,
    });
    expect(compacted.truncated).toBe(false);
    expect(compacted.prompt).toContain('Keep blocking finding alpha');
    expect(compacted.prompt).toContain('Keep blocking finding beta');

    const overflowSynth = buildChunkedAuditSynthesisPromptChecked({
      baseSections: ['instr', bigSpec],
      chunkReports,
      maxBundleBytes: 400,
    });
    expect(overflowSynth.truncated).toBe(true);

    // 3) Rename from tests/ -> src/ must be preserved in audit bundle.
    const repo = makeTempRepo();
    await runGit(repo, ['init', '-b', 'main']);
    await runGit(repo, ['config', 'user.name', 'Test']);
    await runGit(repo, ['config', 'user.email', 'test@example.com']);
    fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'ren.md'), '# Ren\n## Target Scope\n- `src/**`\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'tests', 'moved.test.ts'), 'export const movedValue = 42;\n', 'utf8');
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'base']);
    const baseSha = (await runGit(repo, ['rev-parse', 'HEAD'])).trim();
    await runGit(repo, ['mv', 'tests/moved.test.ts', 'src/moved.ts']);
    await runGit(repo, ['commit', '-m', 'move test to src']);

    const renBundle = await buildAuditBundle({
      repoRoot: repo,
      worktreePath: repo,
      baseCommitSha: baseSha,
      specRelPath: 'specs/ren.md',
      maxBundleBytes: 50_000,
    });
    expect(renBundle.prompt).toContain('src/moved.ts');

    // 4) maxBundleBytes: 0 ("unlimited") still clamps to provider transport ceiling and runs chunked audit instead of failing payload-too-large.
    const cfgUnlimited: CrucibleConfig = {
      ...DEFAULT_CONFIG,
      maxBundleBytes: 0,
      evaluators: [{ id: 'ev-a', label: 'A', provider: 'agy', model: 'm', effort: 'low', required: true, quotaExempt: false }],
    };
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(cfgUnlimited, null, 2));
    await runGit(repo, ['add', 'crucible.config.json']);
    await runGit(repo, ['commit', '-m', 'cfg unlimited']);
    const wtRen = await startWorktree({ repoRoot: repo, slug: 'ren', config: cfgUnlimited });
    const lines = Array.from({ length: 1_200 }, (_, i) => `export const ROW_${i} = "${'x'.repeat(140)}";`);
    fs.writeFileSync(path.join(wtRen.worktreePath, 'src', 'huge-unlim.ts'), `${lines.join('\n')}\n`, 'utf8');
    await runGit(wtRen.worktreePath, ['add', '-A']);
    await runGit(wtRen.worktreePath, ['commit', '-m', 'add huge']);
    let maxPromptBytesSeen = 0;
    let calls = 0;
    const unlimTrial = await runBlindTrial({
      repoRoot: repo,
      slug: 'ren',
      config: cfgUnlimited,
      mode: 'audit',
      noCache: true,
      runners: {
        agy: async (req) => {
          calls += 1;
          maxPromptBytesSeen = Math.max(maxPromptBytesSeen, Buffer.byteLength(req.prompt, 'utf8'));
          return { parsedJson: { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'ok', discardRationale: '', findings: [] }, observedModel: 'm' };
        },
        codex: async () => ({ parsedJson: { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'ok', discardRationale: '', findings: [] }, observedModel: 'm' }),
        claude: async () => ({ parsedJson: { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'ok', discardRationale: '', findings: [] }, observedModel: 'm' }),
      },
    });
    expect(calls).toBeGreaterThan(1);
    expect(maxPromptBytesSeen).toBeLessThanOrEqual(180_000);
    expect(unlimTrial.canMerge).toBe(true);

    // 5) buildConsensusPrompt preserves full Blocking Issues Dossier under tight maxBundleBytes.
    const { buildConsensusPrompt } = await import('../../../src/verification/blind/blind-consensus.js');
    const cPrompt = buildConsensusPrompt({
      round: 2,
      maxRounds: 2,
      minBlockingSeverity: 4,
      issues: [
        {
          issueId: 'ISS-UNIQUE-999',
          kind: 'audit-finding',
          sourceEvaluatorId: 'ev-a',
          sourceLabel: 'A',
          filePath: 'src/moved.ts',
          severity: 5,
          summary: 'CRITICAL-DOSSIER-TOKEN-MUST-SURVIVE',
        },
      ],
      priorRound: {
        round: 1,
        unanimous: false,
        ballots: [{ evaluatorId: 'ev-a', label: 'A', provider: 'agy', model: 'm', required: true, status: 'COMPLETED', durationMs: 1, observedModel: 'm', quotaReason: null, errorMessage: null, summary: 'p'.repeat(900), votes: [] }],
      },
      auditContext: 'a'.repeat(5_000),
      ontologyPromptBlock: `## Ontology\n${'o'.repeat(900)}`,
      maxBundleBytes: 1_500,
    });
    expect(cPrompt).toContain('ISS-UNIQUE-999');
    expect(cPrompt).toContain('CRITICAL-DOSSIER-TOKEN-MUST-SURVIVE');
  });
});
