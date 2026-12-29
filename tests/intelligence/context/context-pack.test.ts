import { compactWorkerScope } from '../../../src/governance/scope/worker-scope.js';
import { evaluateSpecWriteGuard, formatWriteGuardPromptConstraint } from '../../../src/governance/write-guard/write-guard.js';
import { EventEmitter, getEventListeners } from 'node:events';
import type { Worker } from 'node:worker_threads';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess, spawn } from 'node:child_process';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../../../src/cli.js';
import type { CodeIndexSummary, CodeQueryPlan, CodeSlice, PlannedDepSignatureEntry, PlannedFileEntry } from '../../../src/intelligence/indexing/code-index-slicer.js';
import { DEFAULT_CONFIG, loadConfig } from '../../../src/config.js';
import {
  buildForgeContextPack,
  prepareForgeContextPack,
  DEFAULT_CONTEXT_PACK_BUDGET_TOKENS,
  DEFAULT_CONTEXT_PACK_COMPLEX_BUDGET_TOKENS,
  DEFAULT_CONTEXT_PACK_COMPLEX_MAX_PROMPT_TOKENS,
  DEFAULT_CONTEXT_PACK_MAX_DEP_SIG_TOKENS,
  DEFAULT_CONTEXT_PACK_MAX_PROMPT_TOKENS,
  formatContextPackSummaryLine,
  renderContextPackMarkdown,
  resolveContextPackLimits,
} from '../../../src/intelligence/context/context-pack.js';
import { getForgeLogRelPath, MAX_FORGE_DIGEST_LINES, runForgeTask } from '../../../src/execution/forge/forge.js';
import type { ContextPackConfig, CrucibleConfig, TaskComplexity } from '../../../src/types.js';
import { runGit } from '../../../src/execution/worktree/git-client.js';
import { parseSlashCommand, SLASH_HELP_MARKDOWN, startSlashCommand } from '../../../vscode-extension/src/chat/chat-runner.js';
import { cleanupTempDirs, createCachedGitRepoFactory } from '../../helpers/git-repo-fixture.js';

const tempDirs: string[] = [];
function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

function buildMiniRepoConfig(): CrucibleConfig {
  const config = structuredClone(DEFAULT_CONFIG);
  config.verifyCommands = [{ name: 'ok', command: 'node -e "process.exit(0)"' }];
  return config;
}

const miniRepoFactory = createCachedGitRepoFactory({
  prefix: 'cp-forge-',
  userName: 'Test',
  userEmail: 'test@local',
  populate: (repo) => {
    const config = buildMiniRepoConfig();
    writeFiles(repo, {
      'package.json': JSON.stringify({ name: 'cp-demo', version: '0.1.0', type: 'module' }),
      'crucible.config.json': JSON.stringify(config, null, 2),
      '.gitignore': '.crucible-runtime/\n',
      'src/widget.ts': 'export function computeWidget(x: number): number { return x + 1; }\n',
      'tests/widget.test.ts': 'import { computeWidget } from "../src/widget.js";\nconsole.log(computeWidget(1));\n',
      'specs/widget-pack.md': '# Specification: widget-pack\n## Target Scope\n- `src/widget.ts`\n## Details\nUpdate `computeWidget`.\n',
    });
  },
});

afterEach(() => {
  cleanupTempDirs(tempDirs);
});

afterAll(() => miniRepoFactory.dispose());

const baseIndex = (files = 3, symbols = 12): CodeIndexSummary => ({
  repoRoot: '/repo', indexedFiles: files, indexedSymbols: symbols, indexedChunks: 8, skippedFiles: 0,
});

const makeSlice = (
  startLine: number,
  endLine: number,
  strategy: CodeSlice['strategy'],
  text: string,
  opts: { label?: string; enclosingSignatures?: string[] } = {},
): CodeSlice => ({
  startLine,
  endLine,
  strategy,
  label: opts.label ?? strategy,
  enclosingSignatures: opts.enclosingSignatures ?? [],
  text,
  tokens: Math.ceil(text.length / 3.8),
});

const makeFile = (
  filePath: string,
  role: PlannedFileEntry['role'],
  slices: CodeSlice[],
  lineCount = 120,
): PlannedFileEntry => ({
  path: filePath,
  language: 'typescript',
  lineCount,
  role,
  slices,
  tokens: slices.reduce((n, s) => n + s.tokens, 0),
  fullFileTokens: lineCount * 12,
});

function makeSlicedPlan(files: PlannedFileEntry[]): CodeQueryPlan {
  return {
    slug: 'demo-pack',
    title: 'Demo Pack',
    specificity: 'concrete',
    mode: 'sliced',
    resolvedTargets: files.filter((f) => f.role === 'target').map((f) => f.path),
    discoveredTests: files.filter((f) => f.role === '1hop-test').map((f) => f.path),
    unresolvedTargets: [],
    excludedForbidden: [],
    files,
    candidates: [],
    budget: {
      budgetTokens: DEFAULT_CONTEXT_PACK_BUDGET_TOKENS,
      budgetSteps: 20,
      fullScanLines: files.reduce((n, f) => n + f.lineCount, 0),
      fullScanTokens: files.reduce((n, f) => n + f.fullFileTokens, 0),
      sliceLines: files.reduce((n, f) => n + f.slices.reduce((m, s) => m + (s.endLine - s.startLine + 1), 0), 0),
      sliceTokens: files.reduce((n, f) => n + f.tokens, 0),
      compressionRatio: 0.25,
      estimatedSteps: 3,
      withinBudget: true,
      warnings: [],
    },
  };
}

function makeFakeSpawn(exitCode: number, stdoutText: string): typeof spawn {
  return (() => {
    const child = new EventEmitter() as ChildProcess;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    child.stdout = stdout;
    child.stderr = stderr;
    child.kill = () => true;
    queueMicrotask(() => {
      if (stdoutText) stdout.write(stdoutText);
      stdout.end();
      stderr.end();
      child.emit('close', exitCode);
    });
    return child;
  }) as unknown as typeof spawn;
}

describe('renderContextPackMarkdown', () => {
  it('renders sliced Tier 0 TOC, target-first Tier 1 slices in ascending order, enclosing metadata, and safe ~~~~ fences', () => {
    const testFile = makeFile('tests/a.test.ts', '1hop-test', [
      makeSlice(1, 5, 'full-small-file', '1|test("a", () => {});'),
    ], 5);
    const targetFile = makeFile('src/a.ts', 'target', [
      makeSlice(40, 44, 'symbol-exact', '40|  return "```md```";', { label: 'A.run', enclosingSignatures: ['L10: class A'] }),
      makeSlice(1, 3, 'enclosing-header', '1|import { x } from "./x.js";', { label: 'header' }),
    ], 80);

    const out = renderContextPackMarkdown({ index: baseIndex(), plan: makeSlicedPlan([testFile, targetFile]) });
    expect(out.truncated).toBe(false);
    expect(out.includedFiles).toBe(2);
    expect(out.omittedFiles).toBe(0);
    expect(out.includedSlices).toBe(3);
    expect(out.markdown).toContain('## Auto Context Pack (Tier 0/1)');
    expect(out.markdown).toContain('### Tier 0: Target & Slice TOC');
    expect(out.markdown).toContain('### Tier 1: Bounded Code Slices');
    expect(out.markdown).toContain('Enclosing: L10: class A');
    expect(out.markdown).toContain('~~~~typescript\n40|  return "```md```";\n~~~~');

    const targetPos = out.markdown.indexOf('#### [target] `src/a.ts`');
    const testPos = out.markdown.indexOf('#### [1hop-test] `tests/a.test.ts`');
    expect(targetPos).toBeGreaterThan(-1);
    expect(testPos).toBeGreaterThan(targetPos);

    const headerSlicePos = out.markdown.indexOf('`L1-L3` [enclosing-header]');
    const bodySlicePos = out.markdown.indexOf('`L40-L44` [symbol-exact]');
    expect(headerSlicePos).toBeGreaterThan(-1);
    expect(bodySlicePos).toBeGreaterThan(headerSlicePos);

    expect(renderContextPackMarkdown({ index: baseIndex(), plan: makeSlicedPlan([]) }).markdown).toBe('');
  });

  it('drops 1hop-test and lower-priority target slices before target symbol-exact, and hard-truncates a single oversized slice', () => {
    const big = (tag: string, chars: number) => Array.from({ length: Math.ceil(chars / 40) }, (_, i) => `${i + 1}|// ${tag}_${i}_padding_text_1234567890`).join('\n');
    const targetFile = makeFile('src/core.ts', 'target', [
      makeSlice(1, 2, 'enclosing-header', '1|import "./dep.js";', { label: 'header' }),
      makeSlice(20, 35, 'symbol-exact', '20|export function exactCore() { return 1; }', { label: 'exactCore' }),
      makeSlice(60, 80, 'fts-fallback', big('target_fts', 900), { label: 'fts-chunk' }),
    ], 100);
    const testFile = makeFile('tests/core.test.ts', '1hop-test', [
      makeSlice(1, 30, 'fts-fallback', big('test_fts', 900), { label: 'test-fts' }),
    ], 40);

    const bounded = renderContextPackMarkdown(
      { index: baseIndex(), plan: makeSlicedPlan([targetFile, testFile]) },
      { maxPromptTokens: 450 },
    );
    expect(bounded.truncated).toBe(true);
    expect(bounded.promptTokens).toBeLessThanOrEqual(450);
    expect(bounded.omittedFiles).toBe(1);
    expect(bounded.omittedSlices).toBe(2);
    expect(bounded.markdown).toContain('export function exactCore()');
    expect(bounded.markdown).not.toContain('test_fts');
    expect(bounded.markdown).not.toContain('target_fts');
    expect(bounded.markdown).toContain('Truncated to fit prompt budget');

    const singleOversized = makeFile('src/huge.ts', 'target', [
      makeSlice(1, 2, 'enclosing-header', '1|import "./a.js";', { label: 'header' }),
      makeSlice(10, 200, 'symbol-exact', big('oversized_body', 3500), { label: 'hugeFn' }),
    ], 220);
    const hardTrunc = renderContextPackMarkdown(
      { index: baseIndex(), plan: makeSlicedPlan([singleOversized]) },
      { maxPromptTokens: 260 },
    );
    expect(hardTrunc.truncated).toBe(true);
    expect(hardTrunc.promptTokens).toBeLessThanOrEqual(260);
    expect(hardTrunc.markdown).toContain('... (truncated to fit prompt budget)');
  });

  it('renders index-only candidate maps, bounds by maxPromptTokens, and returns empty for 0 candidates', () => {
    const emptyPlan: CodeQueryPlan = {
      ...makeSlicedPlan([]),
      specificity: 'abstract',
      mode: 'index-only',
      candidates: [],
    };
    expect(renderContextPackMarkdown({ index: baseIndex(), plan: emptyPlan }).markdown).toBe('');

    const candPlan: CodeQueryPlan = {
      ...emptyPlan,
      candidates: Array.from({ length: 6 }, (_, i) => ({
        path: `src/mod_${i}.ts`,
        language: 'typescript' as const,
        lineCount: 100 + i,
        score: Number((5 - i * 0.5).toFixed(2)),
        topSymbols: [`Sym${i}A`, `Sym${i}B`],
        snippetRanges: [{ startLine: 10, endLine: 25 }],
      })),
    };
    const full = renderContextPackMarkdown({ index: baseIndex(), plan: candPlan });
    expect(full.truncated).toBe(false);
    expect(full.includedFiles).toBe(6);
    expect(full.markdown).toContain('### Tier 0: Candidate Index Map');
    expect(full.markdown).toContain('L10-L25');

    const tight = renderContextPackMarkdown({ index: baseIndex(), plan: candPlan }, { maxPromptTokens: 170 });
    expect(tight.truncated).toBe(true);
    expect(tight.omittedFiles).toBeGreaterThan(0);
    expect(tight.includedFiles).toBeLessThan(6);
    expect(tight.promptTokens).toBeLessThanOrEqual(170);
  });

  it('prioritizes prod targets over test targets, ranks symbol-exact above full-small-file, and distributes fair per-file budget', () => {
    const pad = (tag: string, lines: number) =>
      Array.from({ length: lines }, (_, i) => `${i + 1}|// ${tag}_line_${i}_1234567890abcdef`).join('\n');

    // Tiering: huge test-target listed first must not evict prod-target
    const bigTestTarget = makeFile('tests/huge.test.ts', 'target', [
      makeSlice(1, 60, 'full-small-file', pad('huge_test', 60)),
    ], 60);
    const prodTarget = makeFile('src/prod.ts', 'target', [
      makeSlice(1, 3, 'symbol-exact', '1|export function prodEntry() { return 1; }', { label: 'prodEntry' }),
    ], 50);
    const tiered = renderContextPackMarkdown(
      { index: baseIndex(), plan: makeSlicedPlan([bigTestTarget, prodTarget]) },
      { maxPromptTokens: 280 },
    );
    expect(tiered.truncated).toBe(true);
    expect(tiered.markdown).toContain('export function prodEntry');
    expect(tiered.markdown).not.toContain('huge_test_line');
    expect(tiered.markdown).toContain('#### [target] `src/prod.ts`');

    // Priority: symbol-exact outranks full-small-file under contention
    const smallProd = makeFile('src/small.ts', 'target', [
      makeSlice(1, 30, 'full-small-file', pad('small_full', 30)),
    ], 30);
    const exactProd = makeFile('src/exact.ts', 'target', [
      makeSlice(10, 35, 'symbol-exact', pad('exact_sym', 26), { label: 'exactTarget' }),
    ], 120);
    const ranked = renderContextPackMarkdown(
      { index: baseIndex(), plan: makeSlicedPlan([smallProd, exactProd]) },
      { maxPromptTokens: 480 },
    );
    expect(ranked.truncated).toBe(true);
    expect(ranked.markdown).toContain('exact_sym_line_0');
    expect(ranked.markdown).not.toContain('small_full_line_0');

    // Fair per-file budgeting + surplus packing: trailing small file gets included alongside larger files
    const multiFiles = [
      makeFile('src/a.ts', 'target', [
        makeSlice(1, 20, 'symbol-exact', pad('file_a_s1', 20), { label: 'a1' }),
        makeSlice(30, 50, 'symbol-exact', pad('file_a_s2', 20), { label: 'a2' }),
      ], 100),
      makeFile('src/b.ts', 'target', [
        makeSlice(1, 20, 'symbol-exact', pad('file_b_s1', 20), { label: 'b1' }),
        makeSlice(30, 50, 'symbol-exact', pad('file_b_s2', 20), { label: 'b2' }),
      ], 100),
      makeFile('src/c_small.ts', 'target', [
        makeSlice(1, 6, 'full-small-file', '1|export const tailSmall = 42;'),
      ], 6),
    ];
    const fair = renderContextPackMarkdown(
      { index: baseIndex(3, 15), plan: makeSlicedPlan(multiFiles) },
      { maxPromptTokens: 900 },
    );
    expect(fair.truncated).toBe(true);
    expect(fair.includedFiles).toBe(3);
    expect(fair.markdown).toContain('file_a_s1');
    expect(fair.markdown).toContain('file_b_s1');
    expect(fair.markdown).toContain('export const tailSmall = 42;');
    expect(fair.promptTokens).toBeGreaterThan(550);
    expect(fair.promptTokens).toBeLessThanOrEqual(900);
  });

  it('renders Tier 0.5 between Tier 0 and Tier 1, prioritizes imported sigs under budget, and never starves Tier 1', () => {
    expect(DEFAULT_CONTEXT_PACK_MAX_DEP_SIG_TOKENS).toBe(100_000);
    const targetFile = makeFile('src/app.ts', 'target', [
      makeSlice(1, 5, 'symbol-exact', '1|export function appEntry() { return 1; }', { label: 'appEntry' }),
    ], 40);
    const makeSig = (name: string, startLine: number, imported: boolean, padLen = 0) => {
      const text = `export function ${name}(x: string${padLen > 0 ? ` /* ${'p'.repeat(padLen)} */` : ''}): void`;
      return { name, qualifiedName: name, kind: 'function', startLine, endLine: startLine + 2, text, tokens: Math.ceil(text.length / 3.8), imported };
    };
    const depEntries: PlannedDepSignatureEntry[] = [
      {
        path: 'src/dep-a.ts',
        language: 'typescript',
        lineCount: 50,
        importedBy: ['src/app.ts'],
        importedNames: ['impAlpha'],
        signatures: [
          makeSig('unimpAlpha', 1, false, 180),
          makeSig('impAlpha', 10, true),
        ],
        tokens: 80,
      },
      {
        path: 'src/dep-b.ts',
        language: 'typescript',
        lineCount: 30,
        importedBy: ['src/app.ts'],
        importedNames: [],
        signatures: [makeSig('unimpOnly', 1, false, 200)],
        tokens: 60,
      },
    ];
    const planWithDeps: CodeQueryPlan = { ...makeSlicedPlan([targetFile]), depSignatures: depEntries };

    const full = renderContextPackMarkdown({ index: baseIndex(), plan: planWithDeps });
    const t0Pos = full.markdown.indexOf('### Tier 0: Target & Slice TOC');
    const t05Pos = full.markdown.indexOf('### Tier 0.5: 1-Hop Dependency Signatures');
    const t1Pos = full.markdown.indexOf('### Tier 1: Bounded Code Slices');
    expect(t0Pos).toBeGreaterThan(-1);
    expect(t05Pos).toBeGreaterThan(t0Pos);
    expect(t1Pos).toBeGreaterThan(t05Pos);
    expect(full.depSignatureFiles).toBe(2);
    expect(full.depSignatureSymbols).toBe(3);

    // Budget enforces imported:true priority and omits 0-selected files
    const capped = renderContextPackMarkdown(
      { index: baseIndex(), plan: planWithDeps },
      { maxDepSignatureTokens: 55 },
    );
    expect(capped.depSignatureFiles).toBe(1);
    expect(capped.depSignatureSymbols).toBe(1);
    expect(capped.depSignatureTokens).toBeLessThanOrEqual(55);
    expect(capped.markdown).toContain('impAlpha');
    expect(capped.markdown).not.toContain('unimpAlpha');
    expect(capped.markdown).not.toContain('src/dep-b.ts');

    // maxDepSignatureTokens: 0 omits Tier 0.5
    const zeroDep = renderContextPackMarkdown({ index: baseIndex(), plan: planWithDeps }, { maxDepSignatureTokens: 0 });
    expect(zeroDep.markdown).not.toContain('### Tier 0.5:');
    expect(zeroDep.depSignatureFiles).toBe(0);

    // Tight prompt budget drops/caps Tier 0.5 before starving Tier 1 target slice
    const tightPrompt = renderContextPackMarkdown(
      { index: baseIndex(), plan: planWithDeps },
      { maxPromptTokens: 190, maxDepSignatureTokens: 500 },
    );
    expect(tightPrompt.markdown).toContain('export function appEntry()');
    expect(tightPrompt.promptTokens).toBeLessThanOrEqual(190);
  });
});

describe('Context Focus', () => {
  const spec = '# Spec: calc\n## Target Scope\n- `src/**`\n## Details\nUpdate `addNums`.\n';
  const focus = '## Context Focus\n- `src/calc.ts` | addNums\n';
  function fixture() {
    const worktreePath = mkTempDir('cp-focus-');
    writeFiles(worktreePath, {
      'src/calc.ts': 'import { sum } from "../lib/math.js";\nexport function addNums(a: number, b: number) {\n  return sum(a,b);\n}\n' + '// unrelated\n'.repeat(600),
      'lib/math.ts': 'export function sum(a: number, b: number) { return a+b; }',
      'src/other.ts': 'export const unrelated = 123;',
      'tests/calc.test.ts': 'import { addNums } from "../src/calc.js";\n' + 'void 0; // filler\n'.repeat(500) +
        'it("sum )", () => {\n  expect(addNums(1,2)).toBe(3);\n  assert.match(label, /it\'s [)]/);\n});',
    });
    return (suffix: string, maxPromptTokens = 24000) => buildForgeContextPack({
      worktreePath, specMarkdown: spec + suffix, config: { maxPromptTokens },
    });
  }

  it('keeps a named module and its complete matching regression case only with unique evidence', () => {
    const worktreePath = mkTempDir('cp-module-');
    const test = 'it("Catalog validation", () => {\n  downloadCatalog();\n  checkResult();\n});';
    writeFiles(worktreePath, {
      'src/catalog.ts': 'export function downloadCatalog() { return 1; }',
      'src/other.ts': '// unrelated context\n'.repeat(100),
      'src/catalog.test.ts': test,
    });
    const run = (extra = '') => buildForgeContextPack({
      worktreePath, inferFocus: true, specMarkdown: '# Catalog validation\n## Target Scope\n- `src/**`\n' + extra,
    });
    const pack = run();
    expect(pack.summary.focusApplied).toBe(true);
    expect(pack.markdown).toContain('function downloadCatalog');
    expect(pack.markdown).toContain('checkResult();');
    expect(pack.markdown).not.toContain('unrelated context');
    expect(run('- `src/other.ts`').summary.focusApplied).toBeUndefined();
    writeFiles(worktreePath, { 'src/other/catalog.ts': 'export function secondary() {}' });
    expect(run().summary.focusApplied).toBeUndefined();
  });

  it('restores a repeated local helper and retains explicit scripts in module focus', () => {
    const worktreePath = mkTempDir('cp-helper-');
    writeFiles(worktreePath, {
      'src/tool.ts': [
        'const parseValue = (v: string) => {', '  return Number(v);', '};',
        ...Array(500).fill('// spacer'),
        'export function runTool() { return parseValue("1") + parseValue("2"); }',
      ].join('\n'),
      'scripts/other.py': '# helper script\n'.repeat(250),
      'scripts/launcher.mjs': 'import "./entry.js";',
      'test/tool-options.test.ts': 'it("tool", () => runTool());',
    });
    const run = (extra = '') => buildForgeContextPack({
      worktreePath, inferFocus: true,
      specMarkdown: '# Tool options\nCheck `runTool`.\n## Target Scope\n- `src/tool.ts`\n- `scripts/**`\n- `test/**`\n' + extra,
    });
    const pack = run();
    expect(pack.summary.focusApplied).toBe(true);
    expect(pack.markdown).toContain('return Number(v)');
    expect(pack.markdown).toContain('runTool()');
    expect(pack.markdown).toContain('launcher.mjs');
    expect(pack.markdown).not.toContain('other.py');
    expect(run('- `scripts/other.py`').markdown).toContain('other.py');
  });

  it('keeps used named imports and conservatively retains aliases and namespace imports', () => {
    const worktreePath = mkTempDir('cp-used-imports-');
    writeFiles(worktreePath, {
      'src/main.ts': [
        "import { used, unused } from './numbers.js';",
        "import { other as alias } from './aliases.js';",
        "import * as api from './api.js';",
        'export function read() { return used() + alias() + api.value(); }',
        'export function write() { return unused(); }',
      ].join('\n'),
      'src/numbers.ts': 'export function used() {}\nexport function unused() {}',
      'src/aliases.ts': 'export function other() {}',
      'src/api.ts': 'export function value() {}',
    });
    const pack = buildForgeContextPack({
      worktreePath, config: { smallFileLineThreshold: 1 }, specMarkdown: '# Read\n## Target Scope\n- `src/main.ts`\n## Context Focus\n- `src/main.ts` | 4-4',
    });
    expect(pack.summary.focusApplied).toBe(true);
    for (const name of ['used', 'other', 'value']) expect(pack.markdown).toContain('function ' + name + '(');
    expect(pack.markdown).not.toContain('function unused(');
  });

  it('infers a unique tested title match only when enabled, unambiguous and smaller', () => {
    const worktreePath = mkTempDir('cp-adaptive-');
    const source = 'export function squareInput(x: number) { return x*x; }';
    writeFiles(worktreePath, {
      'src/math.ts': source,
      'src/math.test.ts': 'it("square", () => expect(squareInput(2)).toBe(4));',
      'src/other.ts': 'export const unrelated = 1;',
    });
    const run = (inferFocus: boolean, extra = '') => buildForgeContextPack({
      worktreePath, inferFocus, specMarkdown: '# Square input\n## Target Scope\n- `src/**`\n' + extra,
    });
    const ordinary = run(false);
    expect(ordinary.summary.focusOutcome).toBe('disabled');
    expect(ordinary.summary.focusApplied).toBeUndefined();
    const focused = run(true);
    expect(focused.summary.focusOutcome).toBe('adaptive');
    expect(focused.summary.ordinaryPromptTokens).toBe(ordinary.summary.promptTokens);
    expect(focused.summary.promptTokens).toBeLessThan(ordinary.summary.promptTokens);
    expect(focused.markdown).toContain('squareInput(2)');
    expect(focused.markdown).not.toContain('unrelated');
    expect(run(true, '## Context Focus\n- `src/other.ts`').markdown).toContain('unrelated');
    expect(run(true, '- `src/other.ts`').summary.focusApplied).toBeUndefined();
    writeFiles(worktreePath, { 'src/other.ts': source });
    expect(run(true).summary.focusApplied).toBeUndefined();
    writeFiles(worktreePath, { 'src/other.ts': 'export const unrelated = 1;', 'src/math.test.ts': 'it("other", () => {});' });
    expect(run(true).summary.focusApplied).toBeUndefined();
  });

  it('keeps the symbol, merged test lines and dependency without granting the test', () => {
    const run = fixture();
    const result = run(focus + '- `tests/calc.test.ts` | test:502\n- `tests/calc.test.ts` | 502-503');
    expect(result.plan?.resolvedTargets).toEqual(['src/calc.ts']);
    expect(result.plan?.discoveredTests).toEqual(['tests/calc.test.ts']);
    expect(result.markdown).toContain('3|  return sum(a,b);');
    expect(result.markdown).toContain('505|});');
    expect(result.markdown.match(/503\|/g)).toHaveLength(1);
    expect(result.markdown).toContain('lib/math.ts');
    expect(result.markdown).not.toContain('// filler');
  });

  it('falls back as a unit on invalid, forbidden, ambiguous or oversized focus', () => {
    const run = fixture();
    for (const extra of ['- `lib/math.ts`', '- `src/calc.ts` | unknown', '- `src/calc.ts` | 8-4',
      '- `src/calc.ts` | 1-900', focus, '- `tests/calc.test.ts` | test:503']) {
      expect(run(focus + extra).plan?.resolvedTargets).toContain('src/other.ts');
    }
    expect(run(focus + '## Forbidden\n- `src/calc.ts`').plan?.resolvedTargets).toEqual(['src/other.ts']);
    expect(run('## Context Focus\n- `src/calc.ts`', 500).plan?.resolvedTargets).toContain('src/other.ts');
    expect(run('```md\n' + focus + '```').plan?.resolvedTargets).toEqual(run('').plan?.resolvedTargets);
  });

  it('does not turn a focus-only path into a target or a test discovery hint', () => {
    const worktreePath = mkTempDir('cp-no-grants-');
    writeFiles(worktreePath, { 'src/calc.ts': 'export const total = 2;' });
    const pack = (specMarkdown: string) => buildForgeContextPack({ worktreePath, specMarkdown });
    const bare = '# Spec: narrow\n';
    expect(pack(bare + focus).plan?.resolvedTargets).toEqual([]);
    expect(pack(bare + focus).markdown).toEqual(pack(bare).markdown);
    const run = fixture();
    expect(run(focus + '- `tests/missing.test.ts`').markdown).toEqual(run('').markdown);
  });
});

describe('Forge context worker', () => {
  function input(name: string) {
    const worktreePath = mkTempDir('cp-thread-');
    writeFiles(worktreePath, {
      'src/calc.ts': 'export function addNums() { return "' + name + '"; }\n',
      'tests/calc.test.ts': 'import { addNums } from "../src/calc.js";\nconsole.log(addNums());\n',
    });
    return { worktreePath, specMarkdown: '# Spec: calc\n## Target Scope\n- `src/calc.ts`\n## Details\nUpdate `addNums`.\n' };
  }

  it('matches synchronous prompts and telemetry for concurrent worktrees and contract reinjection', async () => {
    const inputs = [
      { ...input('first'), inferFocus: true },
      { ...input('second'), isResume: true, hasResumeConversationId: true, contractChanged: true },
    ];
    const logs: string[] = [];
    const signal = new AbortController().signal;
    const pending = inputs.map(p => prepareForgeContextPack(p, line => logs.push(line), signal));
    expect(getEventListeners(signal, 'abort')).toHaveLength(2);
    const results = await Promise.all(pending);
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
    expect(logs).toEqual([]);
    for (const [i, p] of inputs.entries()) {
      const expected = buildForgeContextPack(p);
      expect(expected.markdown).toContain(i ? 'second' : 'first');
      expect(results[i]).toEqual({ markdown: expected.markdown, summary: { ...expected.summary, durationMs: expect.any(Number) } });
    }
  });

  it('does not launch a worker on skip or pre-abort, and waits for termination on mid-flight abort', async () => {
    const p = input('cancel');
    const logs: string[] = [];
    const controller = new AbortController();
    const start = (params: Parameters<typeof prepareForgeContextPack>[0]) =>
      prepareForgeContextPack(params, line => logs.push(line), controller.signal);
    const workers: Worker[] = [];
    const capture = (worker: Worker) => { workers.push(worker); };
    process.on('worker', capture);
    try {
      expect((await start({ ...p, disabled: true })).summary.skipReason).toBe('cli-disabled');
      expect((await start({ ...p, isResume: true, hasResumeConversationId: true })).summary.skipReason).toBe('resume-existing-conversation');
      expect(workers).toHaveLength(0);
      const pending = start(p);
      controller.abort();
      await expect(pending).rejects.toBe(controller.signal.reason);
      await expect(start(p)).rejects.toBe(controller.signal.reason);
      expect(workers).toHaveLength(1);
      expect(workers[0]?.threadId).toBe(-1);
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
      expect(logs).toEqual([]);
    } finally {
      process.off('worker', capture);
    }
  });

  it('logs an unexpected exit and retries the same input synchronously', async () => {
    const p = input('retry');
    const logs: string[] = [];
    const stop = (worker: Worker) => { void worker.terminate(); };
    process.once('worker', stop);
    try {
      const result = await prepareForgeContextPack(p, line => logs.push(line));
      expect(result.markdown).toBe(buildForgeContextPack(p).markdown);
      expect(logs).toEqual([expect.stringContaining('worker failed')]);
    } finally {
      process.off('worker', stop);
    }
  });
});

describe('buildForgeContextPack, summary formatting, and config validation', () => {
  it('builds default sliced packs, skips on opt-out/resume matrix, and fails safe on missing repo', () => {
    const repo = mkTempDir('cp-builder-');
    writeFiles(repo, {
      'src/calc.ts': 'export function addNums(a: number, b: number): number { return a + b; }\n',
      'tests/calc.test.ts': 'import { addNums } from "../src/calc.js";\nconsole.log(addNums(1, 2));\n',
    });
    const specMd = '# Spec: calc\n## Target Scope\n- `src/calc.ts`\n## Details\nUpdate `addNums`.\n';

    const defRes = buildForgeContextPack({ worktreePath: repo, specMarkdown: specMd, specPath: 'specs/calc.md' });
    expect(defRes.summary.enabled).toBe(true);
    expect(defRes.summary.mode).toBe('sliced');
    expect(defRes.summary.includedFiles).toBe(2);
    expect(defRes.markdown).toContain('export function addNums');

    expect(buildForgeContextPack({ worktreePath: repo, specMarkdown: specMd, disabled: true }).summary).toMatchObject({
      enabled: false, mode: 'skipped', skipReason: 'cli-disabled',
    });
    expect(buildForgeContextPack({ worktreePath: repo, specMarkdown: specMd, config: { enabled: false } }).summary).toMatchObject({
      enabled: false, mode: 'skipped', skipReason: 'config-disabled',
    });

    const resumeCases: Array<{
      isResume: boolean; hasConv: boolean; injectOnResume?: boolean; contractChanged?: boolean;
      disabled?: boolean; cfgEnabled?: boolean; expectedMode: 'skipped' | 'sliced'; skipReason?: string; reinjectedReason?: 'contract-changed';
    }> = [
      { isResume: true, hasConv: true, expectedMode: 'skipped', skipReason: 'resume-existing-conversation' },
      { isResume: true, hasConv: true, contractChanged: true, expectedMode: 'sliced', reinjectedReason: 'contract-changed' },
      { isResume: true, hasConv: true, contractChanged: true, disabled: true, expectedMode: 'skipped', skipReason: 'cli-disabled' },
      { isResume: true, hasConv: true, contractChanged: true, cfgEnabled: false, expectedMode: 'skipped', skipReason: 'config-disabled' },
      { isResume: true, hasConv: true, injectOnResume: true, expectedMode: 'sliced' },
      { isResume: true, hasConv: false, expectedMode: 'sliced' },
    ];
    for (const tc of resumeCases) {
      const cfg: ContextPackConfig | undefined = tc.injectOnResume !== undefined || tc.cfgEnabled !== undefined
        ? { ...(tc.injectOnResume !== undefined ? { injectOnResume: tc.injectOnResume } : {}), ...(tc.cfgEnabled !== undefined ? { enabled: tc.cfgEnabled } : {}) }
        : undefined;
      const r = buildForgeContextPack({
        worktreePath: repo,
        specMarkdown: specMd,
        isResume: tc.isResume,
        hasResumeConversationId: tc.hasConv,
        ...(tc.contractChanged !== undefined ? { contractChanged: tc.contractChanged } : {}),
        ...(tc.disabled !== undefined ? { disabled: tc.disabled } : {}),
        ...(cfg ? { config: cfg } : {}),
      });
      expect(r.summary.mode).toBe(tc.expectedMode);
      expect(r.summary.reinjectedReason).toBe(tc.reinjectedReason);
      if (tc.skipReason) expect(r.summary.skipReason).toBe(tc.skipReason);
    }

    const errRes = buildForgeContextPack({
      worktreePath: path.join(repo, 'does-not-exist-dir'),
      specMarkdown: specMd,
    });
    expect(errRes.markdown).toBe('');
    expect(errRes.summary.mode).toBe('error');
    expect(errRes.summary.errorMessage).toBeTruthy();

    for (const s of [
      defRes.summary,
      { ...defRes.summary, mode: 'sliced' as const, includedFiles: 0, includedSlices: 0, promptTokens: 0, fullScanTokens: 0 },
      { ...defRes.summary, mode: 'index-only' as const, candidatesCount: 4, includedFiles: 3 },
      { ...defRes.summary, mode: 'index-only' as const, candidatesCount: 0, includedFiles: 0, promptTokens: 0 },
      { ...defRes.summary, mode: 'skipped' as const, skipReason: 'cli-disabled' },
      { ...errRes.summary, errorMessage: `line1\nline2 ${'x'.repeat(200)}` },
    ]) {
      const line = formatContextPackSummaryLine(s);
      expect(line).not.toMatch(/[\r\n]/);
      expect(line).not.toContain('/0');
      expect(line.length).toBeLessThanOrEqual(140);
    }

    const truncCases: Array<[Partial<typeof defRes.summary>, string, string | null]> = [
      [{ mode: 'sliced', truncated: true, omittedFiles: 2, omittedSlices: 5 }, ', trunc(-2f,-5s)', null],
      [{ mode: 'sliced', truncated: true, omittedFiles: 0, omittedSlices: 3 }, ', trunc(-0f,-3s)', null],
      [{ mode: 'sliced', truncated: true, omittedFiles: 0, omittedSlices: 0 }, ', trunc', ', trunc(-'],
      [{ mode: 'index-only', candidatesCount: 4, includedFiles: 2, truncated: true, omittedFiles: 2, omittedSlices: 0 }, ', trunc', ', trunc(-'],
    ];
    for (const [patch, expectedSuffix, forbidden] of truncCases) {
      const line = formatContextPackSummaryLine({ ...defRes.summary, ...patch });
      expect(line.length).toBeLessThanOrEqual(140);
      expect(line.endsWith(expectedSuffix)).toBe(true);
      if (forbidden) expect(line).not.toContain(forbidden);
    }

    for (const mode of ['sliced', 'index-only'] as const) {
      const baseSummary = { ...defRes.summary, mode, candidatesCount: 3 };
      expect(formatContextPackSummaryLine(baseSummary)).not.toContain('[reinjected:');
      const reinjectedLine = formatContextPackSummaryLine({ ...baseSummary, reinjectedReason: 'contract-changed' });
      expect(reinjectedLine.length).toBeLessThanOrEqual(140);
      expect(reinjectedLine).toContain('[reinjected: contract-changed]');
    }

    // 1-hop signature config propagation & summary telemetry
    writeFiles(repo, {
      'src/dep.ts': 'export function helperDep(v: number): number { return v * 10; }\nexport function extraDep(): void {}\n',
      'src/calc.ts': 'import { helperDep } from "./dep.js";\nexport function addNums(a: number, b: number): number { return helperDep(a + b); }\n',
    });
    const withDeps = buildForgeContextPack({
      worktreePath: repo,
      specMarkdown: specMd,
      config: { max1HopSignatureTokens: 300 },
    });
    expect(withDeps.summary.depSignaturesEnabled).toBe(true);
    expect(withDeps.summary.depSignatureFiles).toBe(1);
    expect(withDeps.summary.depSignatureSymbols).toBe(2);
    expect(withDeps.summary.depSignatureTokens).toBeGreaterThan(0);
    expect(withDeps.markdown).toContain('### Tier 0.5: 1-Hop Dependency Signatures');
    const depSummaryLine = formatContextPackSummaryLine(withDeps.summary);
    expect(depSummaryLine).toContain('+1dep(2sig)');
    expect(depSummaryLine.length).toBeLessThanOrEqual(140);

    const noDeps = buildForgeContextPack({
      worktreePath: repo,
      specMarkdown: specMd,
      config: { enable1HopSignatures: false },
    });
    expect(noDeps.summary.depSignaturesEnabled).toBe(false);
    expect(noDeps.summary.depSignatureFiles).toBe(0);
    expect(noDeps.markdown).not.toContain('### Tier 0.5:');
  });

  it('validates contextPack config bounds and types in loadConfig', () => {
    const dir = mkTempDir('cp-cfg-');
    const writeCfg = (context: unknown) => {
      const cfg = { ...structuredClone(DEFAULT_CONFIG), context };
      fs.writeFileSync(path.join(dir, 'crucible.config.json'), JSON.stringify(cfg), 'utf8');
    };

    writeCfg({
      enabled: true,
      budgetTokens: 20000,
      maxPromptTokens: 8000,
      complexBudgetTokens: 56000,
      complexMaxPromptTokens: 32000,
      smallFileLineThreshold: 120,
      enable1HopTests: false,
      enable1HopSignatures: false,
      max1HopSignatureTokens: 1500,
      injectOnResume: true,
    });
    const loaded = loadConfig(dir);
    expect(loaded.context).toEqual({
      enabled: true,
      budgetTokens: 20000,
      maxPromptTokens: 8000,
      complexBudgetTokens: 56000,
      complexMaxPromptTokens: 32000,
      smallFileLineThreshold: 120,
      enable1HopTests: false,
      enable1HopSignatures: false,
      max1HopSignatureTokens: 1500,
      injectOnResume: true,
    });

    const invalidCases: Array<[unknown, RegExp]> = [
      ['bad', /context must be an object/],
      [{ enabled: 'yes' }, /contextPack\.enabled must be a boolean/],
      [{ enable1HopTests: 1 }, /contextPack\.enable1HopTests must be a boolean/],
      [{ enable1HopSignatures: 'no' }, /contextPack\.enable1HopSignatures must be a boolean/],
      [{ max1HopSignatureTokens: 199 }, /contextPack\.max1HopSignatureTokens must be an integer >= 200/],
      [{ max1HopSignatureTokens: 250.5 }, /contextPack\.max1HopSignatureTokens must be an integer >= 200/],
      [{ injectOnResume: 'no' }, /contextPack\.injectOnResume must be a boolean/],
      [{ budgetTokens: 999 }, /contextPack\.budgetTokens must be an integer >= 1000/],
      [{ maxPromptTokens: 499 }, /contextPack\.maxPromptTokens must be an integer >= 500/],
      [{ complexBudgetTokens: 999 }, /contextPack\.complexBudgetTokens must be an integer >= 1000/],
      [{ complexBudgetTokens: 1200.5 }, /contextPack\.complexBudgetTokens must be an integer >= 1000/],
      [{ complexMaxPromptTokens: 499 }, /contextPack\.complexMaxPromptTokens must be an integer >= 500/],
      [{ complexMaxPromptTokens: 'bad' }, /contextPack\.complexMaxPromptTokens must be an integer >= 500/],
      [{ smallFileLineThreshold: 0 }, /contextPack\.smallFileLineThreshold must be an integer >= 1/],
    ];
    for (const [bad, pattern] of invalidCases) {
      writeCfg(bad);
      expect(() => loadConfig(dir)).toThrow(pattern);
    }
  });
});

describe('runForgeTask Context Pack integration, CLI flags, and /plan slash command', () => {
  async function createMiniRepo(): Promise<{ repo: string; config: CrucibleConfig }> {
    const repo = await miniRepoFactory.cloneRepo({ linkNodeModules: false });
    tempDirs.push(repo);
    return { repo, config: buildMiniRepoConfig() };
  }

  it('narrows the Forge prompt while preserving the original grants and read-only test boundary', async () => {
    const { repo, config } = await createMiniRepo();
    const specMarkdown = [
      '# Specification: widget-pack', '## Target Scope', '- `src/**`',
      '## Context Focus', '- `src/widget.ts` | computeWidget', '- `tests/widget.test.ts` | 1-2',
      '## Details', 'Update `computeWidget`.',
    ].join('\n');
    writeFiles(repo, {
      'specs/widget-pack.md': specMarkdown,
      'src/other.ts': 'export const omittedSibling = 1;',
    });
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'scope fixture']);
    let prompt = '';
    const result = await runForgeTask({
      repoRoot: repo, slug: 'widget-pack', config,
      surgeonFn: async req => {
        prompt = req.prompt;
        writeFiles(req.worktreePath, { 'src/widget.ts': 'export function computeWidget(x: number) { return x + 2; }' });
        return { summary: 'updated widget', filesTouched: ['src/widget.ts'], conversationId: null };
      },
    });
    expect(result.contextPack?.includedFiles).toBe(2);
    expect(prompt).toContain('export function computeWidget');
    expect(prompt).toContain('console.log(computeWidget(1))');
    expect(prompt).not.toContain('omittedSibling');
    expect(prompt).toContain('src/**');
    for (const [file, passed] of [['src/other.ts', true], ['tests/widget.test.ts', false], ['outside.ts', false]] as const) {
      expect(evaluateSpecWriteGuard({ specMarkdown, changedFiles: [file], existingFiles: ['tests/widget.test.ts'] }).passed).toBe(passed);
    }
  });

  it('injects Context Pack into initialPrompt, digest, and log by default, and supports opt-out & resume skip', async () => {
    const { repo, config } = await createMiniRepo();
    const prompts: string[] = [];
    const phases: string[] = [];

    const res = await runForgeTask({
      repoRoot: repo,
      slug: 'widget-pack',
      config,
      progressMode: 'phase',
      onProgress: (line) => phases.push(line),
      surgeonFn: async (req) => {
        prompts.push(req.prompt);
        fs.writeFileSync(path.join(req.worktreePath, 'src/widget.ts'), 'export function computeWidget(x: number): number { return x + 2; }\n');
        return { summary: 'updated widget', filesTouched: ['src/widget.ts'], conversationId: 'conv-cp-1' };
      },
    });

    expect(prompts[0]).toContain('## Auto Context Pack (Tier 0/1)');
    expect(prompts[0]).toContain('export function computeWidget');
    expect(res.contextPack?.mode).toBe('sliced');
    expect(res.digest).toContain('ContextPack:');
    expect(res.digest.split(/\r?\n/).length).toBeLessThanOrEqual(MAX_FORGE_DIGEST_LINES);
    expect(phases.some((p) => p.includes('context-pack:'))).toBe(true);
    expect(fs.readFileSync(path.join(repo, getForgeLogRelPath('widget-pack')), 'utf8')).toContain('[context-pack]');
    expect(fs.existsSync(path.join(res.worktreePath, '.crucible-runtime', 'crucible.db'))).toBe(false);

    // Resume with existing lastConversationId (from first run) skips Context Pack injection
    const resumePrompts: string[] = [];
    const resumeRes = await runForgeTask({
      repoRoot: repo,
      slug: 'widget-pack',
      config,
      resume: true,
      surgeonFn: async (req) => {
        resumePrompts.push(req.prompt);
        fs.writeFileSync(path.join(req.worktreePath, 'src/widget.ts'), 'export function computeWidget(x: number): number { return x + 3; }\n');
        return { summary: 'resumed widget', filesTouched: ['src/widget.ts'], conversationId: 'conv-cp-1' };
      },
    });
    expect(resumeRes.contextPack).toMatchObject({ mode: 'skipped', skipReason: 'resume-existing-conversation' });
    expect(resumePrompts[0]).not.toContain('## Auto Context Pack');

    // Opt-out via noContextPack and config.context.enabled = false
    for (const optOut of ['cli', 'config'] as const) {
      const { repo: r2, config: c2 } = await createMiniRepo();
      if (optOut === 'config') c2.context = { enabled: false };
      const outPrompts: string[] = [];
      const outRes = await runForgeTask({
        repoRoot: r2,
        slug: 'widget-pack',
        config: c2,
        ...(optOut === 'cli' ? { noContextPack: true } : {}),
        surgeonFn: async (req) => {
          outPrompts.push(req.prompt);
          fs.writeFileSync(path.join(req.worktreePath, 'src/widget.ts'), 'export function computeWidget(x: number): number { return x + 4; }\n');
          return { summary: 'opt-out', filesTouched: ['src/widget.ts'], conversationId: null };
        },
      });
      expect(outRes.contextPack?.mode).toBe('skipped');
      expect(outRes.contextPack?.skipReason).toBe(optOut === 'cli' ? 'cli-disabled' : 'config-disabled');
      expect(outPrompts[0]).not.toContain('## Auto Context Pack');
      expect(outRes.digest).not.toContain('ContextPack:');
    }
  });

  it('keeps --no-context in CLI help and rejects retired plan CLI and /plan slash command', async () => {
    let helpOut = '';
    expect(await runCli(['--help'], { writeOut: (t) => { helpOut += t; } })).toBe(0);
    expect(helpOut).toContain('--no-context');

    expect(SLASH_HELP_MARKDOWN).not.toContain('/plan');
    expect(parseSlashCommand('/plan widget-pack --render')).toMatchObject({ kind: 'unknown' });
    await expect(runCli(['plan', 'widget-pack'])).rejects.toThrow(/Unknown command: plan/);
  });

  it('resolves complexity-aware Context Pack budgets across defaults, overrides, buildForgeContextPack, forge, and plan', async () => {
    expect([
      DEFAULT_CONTEXT_PACK_MAX_PROMPT_TOKENS,
      DEFAULT_CONTEXT_PACK_BUDGET_TOKENS,
      DEFAULT_CONTEXT_PACK_COMPLEX_MAX_PROMPT_TOKENS,
      DEFAULT_CONTEXT_PACK_COMPLEX_BUDGET_TOKENS,
    ]).toEqual([1_000_000, 1_000_000, 1_000_000, 1_000_000]);

    const limitCases: Array<[ContextPackConfig | undefined, TaskComplexity | undefined, number, number]> = [
      [undefined, undefined, DEFAULT_CONTEXT_PACK_BUDGET_TOKENS, DEFAULT_CONTEXT_PACK_MAX_PROMPT_TOKENS],
      [undefined, 'simple', DEFAULT_CONTEXT_PACK_BUDGET_TOKENS, DEFAULT_CONTEXT_PACK_MAX_PROMPT_TOKENS],
      [undefined, 'standard', DEFAULT_CONTEXT_PACK_BUDGET_TOKENS, DEFAULT_CONTEXT_PACK_MAX_PROMPT_TOKENS],
      [undefined, 'complex', DEFAULT_CONTEXT_PACK_COMPLEX_BUDGET_TOKENS, DEFAULT_CONTEXT_PACK_COMPLEX_MAX_PROMPT_TOKENS],
      [{ budgetTokens: 24_000, maxPromptTokens: 12_000 }, 'standard', 24_000, 12_000],
      [{ budgetTokens: 24_000, maxPromptTokens: 12_000 }, 'complex', 24_000, 12_000],
      [{ budgetTokens: 24_000, maxPromptTokens: 12_000, complexBudgetTokens: 60_000, complexMaxPromptTokens: 34_000 }, 'standard', 24_000, 12_000],
      [{ budgetTokens: 24_000, maxPromptTokens: 12_000, complexBudgetTokens: 60_000, complexMaxPromptTokens: 34_000 }, 'complex', 60_000, 34_000],
      [{ complexBudgetTokens: 52_000 }, 'complex', 52_000, DEFAULT_CONTEXT_PACK_COMPLEX_MAX_PROMPT_TOKENS],
      [{ maxPromptTokens: 10_000 }, 'standard', 11_500, 10_000],
      [{ maxPromptTokens: 25_000 }, 'standard', 28_750, 25_000],
      [{ maxPromptTokens: 950_000 }, 'standard', 1_000_000, 950_000],
      [{ maxPromptTokens: 20_000, complexMaxPromptTokens: 30_000 }, 'complex', 34_500, 30_000],
      [{ maxPromptTokens: 38_000 }, 'complex', 43_700, 38_000],
      [{ maxPromptTokens: 950_000 }, 'complex', 1_000_000, 950_000],
      [{ maxPromptTokens: 10_000, budgetTokens: 22_000 }, 'standard', 22_000, 10_000],
      [{ complexMaxPromptTokens: 20_000, complexBudgetTokens: 35_000 }, 'complex', 35_000, 20_000],
    ];
    for (const [cfg, complexity, budgetTokens, maxPromptTokens] of limitCases) {
      expect(resolveContextPackLimits(cfg, complexity)).toEqual({ budgetTokens, maxPromptTokens });
    }

    const { repo, config } = await createMiniRepo();
    const targetFiles: string[] = [];
    const largeFiles: Record<string, string> = {};
    const padBody = 'x'.repeat(76);
    for (let i = 0; i < 14; i += 1) {
      const rel = `src/mod-${i}.ts`;
      targetFiles.push(rel);
      const lines = Array.from({ length: 80 }, (_, l) => `export const mod${i}Line${l} = "${padBody}_${i}_${l}";`);
      largeFiles[rel] = `${lines.join('\n')}\n`;
    }
    const mkSpec = (slug: string, complexity: TaskComplexity) => [
      `# Specification: ${slug}`,
      `- **Complexity:** ${complexity}`,
      '## Target Scope',
      ...targetFiles.map((f) => `- \`${f}\``),
    ].join('\n') + '\n';
    writeFiles(repo, {
      ...largeFiles,
      'specs/complex-pack.md': mkSpec('complex-pack', 'complex'),
      'specs/standard-pack.md': mkSpec('standard-pack', 'standard'),
    });
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'add large modules']);

    const stdPack = buildForgeContextPack({
      worktreePath: repo,
      specMarkdown: mkSpec('standard-pack', 'standard'),
      specPath: 'specs/standard-pack.md',
      complexity: 'standard',
    });
    const cpxPack = buildForgeContextPack({
      worktreePath: repo,
      specMarkdown: mkSpec('complex-pack', 'complex'),
      specPath: 'specs/complex-pack.md',
      complexity: 'complex',
    });
    expect(stdPack.plan?.budget.budgetTokens).toBe(DEFAULT_CONTEXT_PACK_BUDGET_TOKENS);
    expect(stdPack.summary.truncated).toBe(false);
    expect(stdPack.summary.includedFiles).toBe(14);
    expect(stdPack.summary.omittedFiles).toBe(0);
    expect(stdPack.markdown).toContain('src/mod-13.ts');
    expect(stdPack.markdown).not.toContain('Truncated to fit prompt budget');
    expect(cpxPack.plan?.budget.budgetTokens).toBe(DEFAULT_CONTEXT_PACK_COMPLEX_BUDGET_TOKENS);
    expect(cpxPack.summary.truncated).toBe(false);
    expect(cpxPack.summary.includedFiles).toBe(14);
    expect(cpxPack.summary.omittedFiles).toBe(0);
    expect(cpxPack.markdown).toContain('src/mod-13.ts');
    expect(cpxPack.markdown).not.toContain('Truncated to fit prompt budget');

    const cappedCfg: ContextPackConfig = {
      budgetTokens: 26_000,
      maxPromptTokens: 24_000,
      complexBudgetTokens: 40_000,
      complexMaxPromptTokens: 36_000,
    };
    const stdCapped = buildForgeContextPack({
      worktreePath: repo,
      specMarkdown: mkSpec('standard-pack', 'standard'),
      specPath: 'specs/standard-pack.md',
      complexity: 'standard',
      config: cappedCfg,
    });
    const cpxCapped = buildForgeContextPack({
      worktreePath: repo,
      specMarkdown: mkSpec('complex-pack', 'complex'),
      specPath: 'specs/complex-pack.md',
      complexity: 'complex',
      config: cappedCfg,
    });
    expect(stdCapped.plan?.budget.budgetTokens).toBe(26_000);
    expect(stdCapped.summary.truncated).toBe(true);
    expect(stdCapped.summary.promptTokens).toBeLessThanOrEqual(24_000);
    expect(cpxCapped.plan?.budget.budgetTokens).toBe(40_000);
    expect(cpxCapped.summary.promptTokens).toBeGreaterThan(24_000);
    expect(cpxCapped.summary.promptTokens).toBeLessThanOrEqual(36_000);
    expect(cpxCapped.summary.includedFiles).toBeGreaterThan(stdCapped.summary.includedFiles);

    const forgePrompts: string[] = [];
    const forgeRes = await runForgeTask({
      repoRoot: repo,
      slug: 'complex-pack',
      config,
      surgeonFn: async (req) => {
        forgePrompts.push(req.prompt);
        fs.writeFileSync(path.join(req.worktreePath, 'src/widget.ts'), 'export function computeWidget(x: number): number { return x + 9; }\n');
        return { summary: 'complex context pack run', filesTouched: ['src/widget.ts'], conversationId: 'conv-cpx-1' };
      },
    });
    expect(forgeRes.contextPack?.truncated).toBe(false);
    expect(forgeRes.contextPack?.includedFiles).toBe(14);
    expect(forgeRes.contextPack?.omittedFiles).toBe(0);
    expect(forgePrompts[0]).toContain('src/mod-13.ts');
    expect(forgePrompts[0]).not.toContain('Truncated to fit prompt budget');
  });

  it('re-injects Context Pack on resume only when spec or verifyCommands contract changes and preserves resumeContractChanged', async () => {
    const { repo, config } = await createMiniRepo();
    const specFile = path.join(repo, 'specs', 'widget-pack.md');

    // Attempt 1 crashes pre-verify (no prevStatus.verification.contractHash) while recording conversationId
    await expect(runForgeTask({
      repoRoot: repo,
      slug: 'widget-pack',
      config,
      maxFixes: 0,
      maxResumes: 5,
      surgeonFn: async (req) => {
        fs.writeFileSync(path.join(req.worktreePath, 'src/widget.ts'), 'export function computeWidget(x: number): number { return x + 2; }\n');
        throw Object.assign(new Error('HTTP 429 rate limit exceeded'), { conversationId: 'conv-pre-1' });
      },
    })).rejects.toThrow(/HTTP 429 rate limit exceeded/);

    // (a) Unchanged resume skips Context Pack
    const pUnchanged: string[] = [];
    const rUnchanged = await runForgeTask({
      repoRoot: repo,
      slug: 'widget-pack',
      config,
      resume: true,
      maxResumes: 5,
      surgeonFn: async (req) => {
        pUnchanged.push(req.prompt);
        fs.writeFileSync(path.join(req.worktreePath, 'src/widget.ts'), 'export function computeWidget(x: number): number { return x + 3; }\n');
        return { summary: 'unchanged resume', filesTouched: ['src/widget.ts'], conversationId: 'conv-pre-1' };
      },
    });
    expect(rUnchanged.contextPack).toMatchObject({ mode: 'skipped', skipReason: 'resume-existing-conversation' });
    expect(pUnchanged[0]).not.toContain('## Auto Context Pack');

    // (b1) Edit spec before resume -> re-injects Context Pack + CONTRACT CHANGED notice
    fs.writeFileSync(specFile, '# Specification: widget-pack\n## Target Scope\n- `src/widget.ts`\n## Details\nUpdate `computeWidget` v2.\n');
    const pSpecEdit: string[] = [];
    const rSpecEdit = await runForgeTask({
      repoRoot: repo,
      slug: 'widget-pack',
      config,
      resume: true,
      maxResumes: 5,
      surgeonFn: async (req) => {
        pSpecEdit.push(req.prompt);
        fs.writeFileSync(path.join(req.worktreePath, 'src/widget.ts'), 'export function computeWidget(x: number): number { return x + 4; }\n');
        return { summary: 'spec edit resume', filesTouched: ['src/widget.ts'], conversationId: 'conv-pre-1' };
      },
    });
    expect(rSpecEdit.contextPack).toMatchObject({ mode: 'sliced', reinjectedReason: 'contract-changed' });
    expect(pSpecEdit[0]).toContain('## Auto Context Pack (Tier 0/1)');
    expect(pSpecEdit[0]).toContain('CONTRACT CHANGED');
    expect(rSpecEdit.digest).toContain('[reinjected: contract-changed]');
    expect(fs.readFileSync(path.join(repo, getForgeLogRelPath('widget-pack')), 'utf8')).toContain('[reinjected: contract-changed]');

    // (c) Subsequent resume without further changes skips Context Pack again while keeping resumeContractChanged intact
    const pFollowup: string[] = [];
    const rFollowup = await runForgeTask({
      repoRoot: repo,
      slug: 'widget-pack',
      config,
      resume: true,
      maxResumes: 5,
      surgeonFn: async (req) => {
        pFollowup.push(req.prompt);
        fs.writeFileSync(path.join(req.worktreePath, 'src/widget.ts'), 'export function computeWidget(x: number): number { return x + 5; }\n');
        return { summary: 'followup resume', filesTouched: ['src/widget.ts'], conversationId: 'conv-pre-1' };
      },
    });
    expect(rFollowup.contextPack).toMatchObject({ mode: 'skipped', skipReason: 'resume-existing-conversation' });
    expect(pFollowup[0]).not.toContain('## Auto Context Pack');
    expect(rFollowup.oracleIntegrity?.signals.some((s) => s.kind === 'resume-contract-changed')).toBe(true);

    // (b2) Changing verifyCommands also triggers Context Pack re-injection on resume
    const updatedConfig = structuredClone(config);
    updatedConfig.verifyCommands = [{ name: 'ok', command: 'node -e "process.exit(0)"' }, { name: 'ok2', command: 'node -e "process.exit(0)"' }];
    const pVerifyChange: string[] = [];
    const rVerifyChange = await runForgeTask({
      repoRoot: repo,
      slug: 'widget-pack',
      config: updatedConfig,
      resume: true,
      maxResumes: 5,
      surgeonFn: async (req) => {
        pVerifyChange.push(req.prompt);
        fs.writeFileSync(path.join(req.worktreePath, 'src/widget.ts'), 'export function computeWidget(x: number): number { return x + 6; }\n');
        return { summary: 'verify change resume', filesTouched: ['src/widget.ts'], conversationId: 'conv-pre-1' };
      },
    });
    expect(rVerifyChange.contextPack).toMatchObject({ mode: 'sliced', reinjectedReason: 'contract-changed' });
    expect(pVerifyChange[0]).toContain('## Auto Context Pack (Tier 0/1)');
    expect(pVerifyChange[0]).toContain('CONTRACT CHANGED');
  });
});

describe('worker scope context', () => {
  it('groups literal names without granting siblings or losing extra guard rules', () => {
    const dir = 'assets/world/terrain/dawn-terrain-biome-surface-pbr-set-2k/';
    const names = ['alpha.ts', 'beta.ts', 'gamma.ts'];
    const specMarkdown = ['# Terrain', '## Target Scope', '', ...names.map(n => '- `' + dir + n + '`'),
      '- `engine/**`', '', '## Acceptance Criteria', 'Keep the sky unchanged.'].join('\r\n');
    const { markdown, listedRules = [] } = compactWorkerScope(specMarkdown);
    expect(markdown.length).toBeLessThan(specMarkdown.length);
    expect(markdown.split(dir)).toHaveLength(2);
    for (const name of [...names, 'engine/**']) expect(markdown).toContain('`' + name + '`');
    expect(markdown).toContain('## Acceptance Criteria\r\nKeep the sky unchanged.');
    const params = { specMarkdown, displayedScope: listedRules };
    expect(formatWriteGuardPromptConstraint(params)).not.toContain(dir);
    expect(formatWriteGuardPromptConstraint({ ...params, config: { extraAllowedGlobs: ['extra/**'] } })).toContain('extra/**');
    expect(evaluateSpecWriteGuard({ specMarkdown, changedFiles: [dir + 'sibling.ts'] }).passed).toBe(false);
    const annotated = specMarkdown.replace('beta.ts`', 'beta.ts` (read only)');
    expect(compactWorkerScope(annotated).markdown).toBe(annotated);
  });

  it.each(['src/new/terrain.ts', 'src/new/**', 'assets/world/terrain/alpha.png'])('does not expand %s into unrelated matches', target => {
    const worktreePath = mkTempDir('cp-scope-');
    writeFiles(worktreePath, { 'src/other/terrain.ts': 'export function terrainRenderer() { return 42; }' });
    const specMarkdown = '# Terrain renderer\n## Target Scope\n- `' + target + '`\n## Purpose\nImplement `terrainRenderer`.';
    const result = buildForgeContextPack({ worktreePath, specMarkdown });
    expect(result.summary.mode).toBe('index-only');
    expect(result.summary.indexedFiles).toBe(1);
    expect(result.markdown).toBe('');
  });
});
