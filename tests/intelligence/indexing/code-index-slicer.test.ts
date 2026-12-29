import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../../../src/cli.js';
import { detectLanguage, extractRefTokens, isSupportedSourceFile, parseSourceStructure } from '../../../src/intelligence/indexing/code-index-parser.js';
import { buildCodePlan, formatPlanSummary, indexRepoInMemory, openInMemoryCodeIndex, planSpecContext } from '../../../src/intelligence/indexing/code-index-slicer.js';
import { findUnparsedForbiddenLines, parseSpecForPlan } from '../../../src/intelligence/indexing/code-index-spec.js';
import { runGit } from '../../../src/execution/worktree/git-client.js';

const tempDirs: string[] = [];
function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
function writeFiles(root: string, files: Record<string, string | Buffer>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('code-index-parser', () => {
  it.each([
    ['a.ts', 'typescript'], ['b.tsx', 'typescript'], ['c.js', 'javascript'], ['d.mjs', 'javascript'],
    ['e.cjs', 'javascript'], ['f.jsx', 'javascript'], ['g.cs', 'csharp'],
    ['h.gdshader', 'glsl'], ['i.gdshaderinc', 'glsl'], ['j.py', 'python'],
    ['readme.md', null], ['data.json', null],
  ])('detects language for %s -> %s', (file, expected) => {
    expect(detectLanguage(file)).toBe(expected);
    expect(isSupportedSourceFile(file)).toBe(expected !== null);
  });

  it('parses TS/JS symbols, arrow functions, methods, headerEndLine, and truncates long signatures', () => {
    const longParam = 'veryLongParameterName'.repeat(8);
    const src = [
      "import * as fs from 'node:fs';",
      "import { foo } from './bar.js';",
      '',
      'export interface Config { id: string; }',
      'export type Mode = "fast" | "full";',
      'export enum Phase { Init, Run }',
      `export function buildThing(${longParam}: string): string {`,
      '  const msg = `hello ${`${longParam}`}`;',
      '  if (msg.length > 0) { return msg; }',
      '  return "";',
      '}',
      'export const arrowHelper = (x: number): number => {',
      '  return x + 1;',
      '};',
      'export class Engine {',
      '  async execute(step: number): Promise<void> {',
      '    for (let i = 0; i < step; i += 1) { /* noop */ }',
      '  }',
      '}',
    ].join('\n');
    const parsed = parseSourceStructure('src/engine.ts', src);
    expect(parsed.language).toBe('typescript');
    expect(parsed.headerEndLine).toBe(3);
    expect(parsed.lineCount).toBe(19);
    expect(parsed.symbols.map((s) => `${s.kind}:${s.qualifiedName}:${s.startLine}-${s.endLine}`)).toEqual([
      'interface:Config:4-4',
      'type:Mode:5-5',
      'enum:Phase:6-6',
      'function:buildThing:7-11',
      'function:arrowHelper:12-14',
      'class:Engine:15-19',
      'method:Engine.execute:16-18',
    ]);
    const fnSym = parsed.symbols.find((s) => s.name === 'buildThing')!;
    expect(fnSym.signature.length).toBeLessThanOrEqual(140);
    expect(fnSym.signature.endsWith('...')).toBe(true);
  });

  it('parses C# nested types, methods, and properties with Allman braces', () => {
    const src = [
      'using System;',
      'namespace Game.Core;',
      'public class Outer',
      '{',
      '    public record struct Inner(int X);',
      '    public interface IRunner { void Tick(); }',
      '    public enum State { Idle, Active }',
      '    public class Nested',
      '    {',
      '        public int Health { get; set; }',
      '        public void RunStep(int dt)',
      '        {',
      '            if (dt > 0) { Health += dt; }',
      '        }',
      '    }',
      '}',
    ].join('\n');
    const parsed = parseSourceStructure('Scripts/Outer.cs', src);
    expect(parsed.language).toBe('csharp');
    expect(parsed.headerEndLine).toBe(2);
    expect(parsed.symbols.map((s) => `${s.kind}:${s.qualifiedName}`)).toEqual([
      'class:Outer',
      'record:Outer.Inner',
      'interface:Outer.IRunner',
      'enum:Outer.State',
      'class:Outer.Nested',
      'property:Outer.Nested.Health',
      'method:Outer.Nested.RunStep',
    ]);
  });

  it('parses GLSL uniforms, structs, functions and Python classes/methods', () => {
    const glsl = [
      'shader_type spatial;',
      '#include "common.gdshaderinc"',
      'uniform vec4 tint_color;',
      'struct LightData { float intensity; };',
      'void fragment() {',
      '  ALBEDO = tint_color.rgb;',
      '}',
    ].join('\n');
    const gParsed = parseSourceStructure('shaders/hit.gdshader', glsl);
    expect(gParsed.headerEndLine).toBe(2);
    expect(gParsed.symbols.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`)).toEqual([
      'uniform:tint_color:3-3',
      'struct:LightData:4-4',
      'function:fragment:5-7',
    ]);

    const py = [
      '"""Module doc.',
      'More doc."""',
      'from typing import (',
      '    List,',
      ')',
      'class Planner:',
      '    def compute(self, items: List[str]) -> int:',
      '        return len(items)',
      'def top_helper(x: int) -> int:',
      '    return x * 2',
    ].join('\n');
    const pParsed = parseSourceStructure('tools/planner.py', py);
    expect(pParsed.headerEndLine).toBe(5);
    expect(pParsed.symbols.map((s) => `${s.kind}:${s.qualifiedName}:${s.startLine}-${s.endLine}`)).toEqual([
      'class:Planner:6-8',
      'method:Planner.compute:7-8',
      'function:top_helper:9-10',
    ]);
  });

  it('extracts deduplicated high-signal ref tokens excluding stopwords and honoring limit', () => {
    const tokens = extractRefTokens('export class AlphaProcessor { const alpha_value = 1; return AlphaProcessor; }', 2);
    expect(tokens).toEqual(['AlphaProcessor', 'alpha_value']);
  });
});

describe('code-index-spec', () => {
  it('parses allowed globs, forbidden rules with exceptions, identifiers, and concrete vs abstract classification', () => {
    const md = [
      '# Specification: demo-task',
      '- **Feature:** context-pack',
      '## Target Scope',
      '- `src/{alpha,beta}.ts`',
      '- `src/sub/`',
      '- **Out of Scope:**',
      '  - Do NOT modify `src/forbidden.ts` or `docs/**`',
      '## Strictly Forbidden',
      '- Never modify `src/secret/` other than `src/beta.ts`',
      '## Details',
      '- Update `AlphaEngine.processFrame` and **Delta_Runner**.',
      '- Ignore `crucible plan demo-task`, `http://example.com/a.ts`, `.crucible-runtime/crucible.db`, and `res://icon.png`.',
      '```ts',
      'const fakeInFence = "src/not-real.ts";',
      '```',
    ].join('\n');
    const parsed = parseSpecForPlan(md, 'specs/demo-task.md');
    expect(parsed.slug).toBe('demo-task');
    expect(parsed.feature).toBe('context-pack');
    expect(parsed.allowedFiles).toEqual(['src/alpha.ts', 'src/beta.ts']);
    expect(parsed.allowedGlobs).toEqual(['src/sub/**']);
    expect(parsed.forbiddenPaths).toEqual(['src/forbidden.ts']);
    expect(parsed.forbiddenGlobs).toEqual(['docs/**', 'src/secret/**']);
    expect(parsed.targetHints).toContain('src/alpha.ts');
    expect(parsed.targetHints).toContain('src/beta.ts');
    expect(parsed.targetHints).not.toContain('src/forbidden.ts');
    expect(parsed.targetHints).not.toContain('src/not-real.ts');
    expect(parsed.identifiers).toContain('AlphaEngine.processFrame');
    expect(parsed.identifiers).toContain('Delta_Runner');
    expect(parsed.identifiers).not.toContain('demo-task');
    expect(parsed.specificity).toBe('concrete');

    const abstractSpec = parseSpecForPlan('# Abstract Goal\nImprove general code quality across the project.\n', 'specs/abstract-goal.md');
    expect(abstractSpec.slug).toBe('abstract-goal');
    expect(abstractSpec.specificity).toBe('abstract');
  });

  it('parses Japanese sections, preserves config/evidences in allowedFiles, ignores content-only rules, CLI paths, ../ links, and bare extensions', () => {
    const jpMd = [
      '# Spec: `jp-sample-fix`',
      '- **Slug**: `jp-override`',
      '1. **編集許可ファイル（3 ファイル限定）**:',
      '- `simulation/Fauna/SampleCleanroomV48/SampleCleanroom.cs`、`crucible.config.json`、`evidences/report.md`',
      '- `vitest.config.ts` と `node/helper.ts`（参照リンク [old](../legacy/Old.cs) と `.cs` `.csproj` は除外）',
      '2. **厳禁事項**:',
      '- `simulation/Fauna/SampleCleanroomV48/` に新規 `.cs` ファイルを追加しないこと',
      '- `simulation/Fauna/SampleCleanroomV48/*.cs` 内に旧 Sample クラス名を記載しないこと',
      '- `SampleV48Blueprint.cs` や `documents/blueprints/**` は変更せず、既存の挙動を維持すること',
      '### Strictly Forbidden Edits',
      '- Zero edits to `src/locked.ts` and `crucible plan jp-sample-fix`.',
    ].join('\n');
    const parsed = parseSpecForPlan(jpMd, 'specs/fallback.md');
    expect(parsed.slug).toBe('jp-override');
    expect(parsed.allowedFiles).toEqual(expect.arrayContaining([
      'simulation/Fauna/SampleCleanroomV48/SampleCleanroom.cs',
      'crucible.config.json',
      'evidences/report.md',
      'vitest.config.ts',
      'node/helper.ts',
    ]));
    expect(parsed.allowedFiles).not.toContain('.cs');
    expect(parsed.allowedFiles).not.toContain('.csproj');
    expect(parsed.allowedFiles).not.toContain('../legacy/Old.cs');
    expect(parsed.forbiddenPaths).toEqual(expect.arrayContaining(['SampleV48Blueprint.cs', 'src/locked.ts']));
    expect(parsed.forbiddenPaths).not.toContain('crucible');
    expect(parsed.forbiddenGlobs).toEqual(['documents/blueprints/**']);
    expect(parsed.forbiddenGlobs).not.toContain('simulation/Fauna/SampleCleanroomV48/**');
    expect(parsed.forbiddenGlobs).not.toContain('simulation/Fauna/SampleCleanroomV48/*.cs');
    expect(parsed.targetHints).toContain('simulation/Fauna/SampleCleanroomV48/SampleCleanroom.cs');
    expect(parsed.targetHints).not.toContain('evidences/report.md');
    expect(parsed.targetHints).not.toContain('crucible.config.json');
  });

  it('parses contractions, alter, keep/leave file bans, Japanese bans, and path normalization edge cases', () => {
    const md = [
      '# Spec: guard-hardening',
      '## Target Scope',
      '- `src/allowed.ts`',
      '- `.eslintrc.json`',
      '- `.github/workflows/ci.yml`',
      '- Keep existing assertions in `tests/allowed.test.ts` intact while updating `AlphaEngine.processFrame` intact.',
      '- Ignore bare `.test.ts` and `.spec.js` suffixes.',
      '## Constraints',
      "- Don't modify `src/a.ts` and mustn't edit `src/b.ts`.",
      '- Do not alter `src/legacy.ts`.',
      '- Keep `src/c.ts` intact.',
      '- Keep `src/d.ts`, `src/e.ts`, and `src/sub/**` untouched.',
      '- Leave core `src/core-dir/` untouched.',
      '- `src/jp-a.ts` には手を加えないこと。',
      '- `src/jp-b.ts` を書き換えない。',
    ].join('\n');
    const parsed = parseSpecForPlan(md, 'specs/guard-hardening.md');
    expect(parsed.allowedFiles).toEqual(['src/allowed.ts', '.eslintrc.json', '.github/workflows/ci.yml', 'tests/allowed.test.ts']);
    expect(parsed.allowedFiles).not.toContain('.test.ts');
    expect(parsed.allowedFiles).not.toContain('.spec.js');
    expect(parsed.forbiddenPaths).toEqual(expect.arrayContaining([
      'src/a.ts', 'src/b.ts', 'src/legacy.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts', 'src/jp-a.ts', 'src/jp-b.ts',
    ]));
    expect(parsed.forbiddenPaths).not.toContain('tests/allowed.test.ts');
    expect(parsed.forbiddenPaths).not.toContain('src/allowed.ts');
    expect(parsed.forbiddenGlobs).toEqual(expect.arrayContaining(['src/sub/**', 'src/core-dir/**']));
  });

  it('findUnparsedForbiddenLines flags pathless guardrails while skipping fences, backticks, content-only rules, and conceptual bullets', () => {
    const md = [
      '# Spec: unparsed-check',
      '## Target Scope',
      '- `src/app.ts`',
      '**Out of Scope:**',
      '- Conceptual refactoring outside parser boundary.',
      '- Do not modify unrelated modules.',
      "- Mustn't alter core infrastructure.",
      '- Leave shader files untouched.',
      '- Keep existing test files intact.',
      '- 既存設定には手を加えないこと。',
      '- Do not mention `don\'t modify` in user-facing logs.',
      '- Do not add new logs inside `app`.',
      '- Example prose mentioning `"do not modify"` or `` `never edit` `` is documentation only.',
      '```md',
      '- Do not modify anything inside fenced block.',
      '```',
      '- Do not modify `src/concrete.ts`.',
    ].join('\n');
    const flagged = findUnparsedForbiddenLines(md);
    expect(flagged.map((f) => f.line)).toEqual([6, 7, 8, 9, 10]);
  });

  const SINGLE_DOT_ROOT_DOTFILES = [
    '.gitattributes', '.gitignore', '.gitmodules', '.gitkeep', '.editorconfig',
    '.npmrc', '.yarnrc', '.nvmrc', '.node-version', '.python-version',
    '.tool-versions', '.prettierrc', '.prettierignore', '.eslintrc', '.eslintignore',
    '.stylelintrc', '.dockerignore', '.vscodeignore', '.browserslistrc',
    '.clang-format', '.clang-tidy', '.mailmap', '.htaccess', '.env',
  ];
  const COMPOUND_ROOT_DOTFILES = [
    '.env.example', '.env.local', '.env.development.local',
    '.eslintrc.json', '.prettierrc.json', '.yarnrc.yml',
  ];
  const ALL_ROOT_DOTFILES = [...SINGLE_DOT_ROOT_DOTFILES, ...COMPOUND_ROOT_DOTFILES];

  it.each([
    { label: 'backticked', fmt: (f: string) => `\`${f}\`` },
    { label: 'plain with trailing period', fmt: (f: string) => `${f}.` },
    { label: './-prefixed', fmt: (f: string) => `./${f}` },
  ])('extracts all well-known root dotfiles into allowedFiles ($label) without polluting identifiers or keywords', ({ fmt }) => {
    const md = [
      '# Spec: dotfile-scope',
      '## Target Scope',
      ...ALL_ROOT_DOTFILES.map((f) => `- ${fmt(f)}`),
      '- `.github/workflows/ci.yml`',
      '- .github/workflows/release.yml.',
    ].join('\n');
    const parsed = parseSpecForPlan(md, 'specs/dotfile-scope.md');
    expect(parsed.allowedFiles).toEqual(expect.arrayContaining([
      ...ALL_ROOT_DOTFILES,
      '.github/workflows/ci.yml',
      '.github/workflows/release.yml',
    ]));
    expect(parsed.allowedFiles).toHaveLength(ALL_ROOT_DOTFILES.length + 2);
    for (const df of ALL_ROOT_DOTFILES) {
      expect(parsed.identifiers).not.toContain(df);
      expect(parsed.keywords).not.toContain(df);
      const stem = df.replace(/^\./, '');
      expect(parsed.identifiers).not.toContain(stem);
      expect(parsed.keywords).not.toContain(stem);
    }
  });

  it('extracts root dotfiles in keep/leave clauses and prohibition lines without unparsed warnings, while rejecting unsafe paths and bare extensions', () => {
    const unsafeAndBare = [
      '.git', '.git/config', '.GIT/HEAD', '.crucible-runtime', '.crucible-runtime/crucible.db',
      '../outside.ts', '..', 'src/../secret.ts',
      '.cs', '.csproj', '.ts', '.tsx', '.js', '.json', '.md', '.yml', '.test.ts', '.spec.js',
    ];
    const md = [
      '# Spec: dotfile-guards',
      '## Target Scope',
      ...unsafeAndBare.map((t) => `- \`${t}\``),
      ...unsafeAndBare.map((t) => `- ${t}`),
      '## Constraints',
      '- Keep `.gitattributes` intact.',
      '- Leave .gitignore untouched.',
      '- Keep `.env.example` and .editorconfig unchanged.',
      '- Leave .env.development.local, `.clang-format`, and `.eslintrc.json` untouched.',
      '- Do not modify .clang-tidy.',
      '- Do not modify `.prettierrc.json`.',
      '- Never edit .npmrc.',
      '- Do not modify `.git/config`.',
      '- Do not modify `.crucible-runtime/crucible.db`.',
      '## Details',
      '- Touch `.gitattributes` and `.env.example` only when allowed.',
    ].join('\n');
    const parsed = parseSpecForPlan(md, 'specs/dotfile-guards.md');
    expect(parsed.allowedFiles).toEqual([]);
    expect(parsed.allowedGlobs).toEqual([]);
    expect(parsed.forbiddenPaths).toEqual(expect.arrayContaining([
      '.gitattributes', '.gitignore', '.env.example', '.editorconfig',
      '.env.development.local', '.clang-format', '.eslintrc.json',
      '.clang-tidy', '.prettierrc.json', '.npmrc',
    ]));
    for (const bad of unsafeAndBare) {
      expect(parsed.allowedFiles).not.toContain(bad);
      expect(parsed.forbiddenPaths).not.toContain(bad);
    }
    expect(parsed.identifiers).not.toContain('.gitattributes');
    expect(parsed.identifiers).not.toContain('.env.example');

    // No false positives from findUnparsedForbiddenLines on plain or backticked root dotfiles;
    // unsafe paths (.git/config, .crucible-runtime/crucible.db) still yield 0 extracted paths.
    const flagged = findUnparsedForbiddenLines(md);
    expect(flagged.map((f) => f.text)).toEqual([
      '- Do not modify `.git/config`.',
      '- Do not modify `.crucible-runtime/crucible.db`.',
    ]);
  });
});

describe('code-index-slicer & CLI', () => {
  function makeLargeTs(name: string, targetFn: string): string {
    const pad = Array.from({ length: 230 }, (_, i) => `export function pad${name}_${i}(): number { return ${i}; }`).join('\n');
    const extra = Array.from({ length: 230 }, (_, i) => `export function tail${name}_${i}(): number { return ${i}; }`).join('\n');
    return [
      "import { helper } from './small.js';",
      '',
      pad,
      `export function ${targetFn}(input: number): number {`,
      '  const base = helper(input);',
      '  return base + 42;',
      '}',
      extra,
    ].join('\n');
  }

  it('indexes repo, slices large files with <line>| format, discovers 1-hop tests, excludes forbidden, and leaves no DB on disk', async () => {
    const repo = mkTempDir('crucible-slicer-');
    await runGit(repo, ['init', '-b', 'main']);
    await runGit(repo, ['config', 'user.name', 'Test']);
    await runGit(repo, ['config', 'user.email', 'test@local']);
    writeFiles(repo, {
      'src/small.ts': 'export function helper(n: number): number { return n * 2; }\n',
      'src/large-widget.ts': makeLargeTs('Widget', 'computeWidgetScore'),
      'src/forbidden.ts': 'export const secret = 1;\n',
      'src/binary.ts': Buffer.from([0x61, 0x00, 0x62]),
      'node_modules/pkg/index.ts': 'export const ignored = true;\n',
      'tests/widget.test.ts': [
        "import { computeWidgetScore } from '../src/large-widget.js';",
        'export function runCheck() { return computeWidgetScore(3); }',
      ].join('\n'),
      'specs/widget-fix.md': [
        '# Specification: widget-fix',
        '## Target Scope',
        '- `src/small.ts`',
        '- `src/large-widget.ts`',
        '- `src/forbidden.ts`',
        '- `src/missing-file.ts`',
        '- **Out of Scope:**',
        '  - Do NOT modify `src/forbidden.ts`',
        '## Details',
        '- Update `computeWidgetScore` and punctuation `foo::bar + (baz)`.',
      ].join('\n'),
    });
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'init']);

    const specMd = fs.readFileSync(path.join(repo, 'specs/widget-fix.md'), 'utf8');
    const res = planSpecContext({ repoRoot: repo, specMarkdown: specMd, specPath: 'specs/widget-fix.md' });
    expect(res.index.indexedFiles).toBe(4); // small.ts, large-widget.ts, forbidden.ts, widget.test.ts (binary.ts & node_modules skipped)
    expect(res.plan.mode).toBe('sliced');
    expect(res.plan.resolvedTargets).toEqual(['src/small.ts', 'src/large-widget.ts']);
    expect(res.plan.excludedForbidden).toContain('src/forbidden.ts');
    expect(res.plan.unresolvedTargets).toEqual(['src/missing-file.ts']);
    expect(res.plan.discoveredTests).toEqual(['tests/widget.test.ts']);

    const largeEntry = res.plan.files.find((f) => f.path === 'src/large-widget.ts')!;
    expect(largeEntry.slices[0]?.strategy).toBe('enclosing-header');
    expect(largeEntry.slices.some((s) => s.strategy === 'symbol-exact' && s.text.includes('|export function computeWidgetScore'))).toBe(true);
    expect(res.plan.budget.compressionRatio).toBeLessThan(0.5);
    expect(fs.existsSync(path.join(repo, '.crucible-runtime/crucible.db'))).toBe(false);
    expect(fs.existsSync(path.join(repo, '.explain-cache'))).toBe(false);

    // Disable 1-hop tests
    const noTest = planSpecContext({ repoRoot: repo, specMarkdown: specMd, options: { enable1HopTests: false } });
    expect(noTest.plan.discoveredTests).toEqual([]);

    // Programmatic summary API check
    expect(formatPlanSummary(res)).toContain('Plan widget-fix [concrete/sliced]');
    expect(formatPlanSummary(res)).toContain('WITHIN_BUDGET');
  });

  it('supports non-git directory fallback, FTS punctuation safety, and abstract index-only mode', async () => {
    const dir = mkTempDir('crucible-nongit-');
    writeFiles(dir, {
      'src/shader_alpha.gdshader': 'shader_type spatial;\nuniform float glow_power;\nvoid fragment() { ALPHA = glow_power; }\n',
      'src/long_module.ts': Array.from({ length: 320 }, (_, i) => `export const item_${i} = ${i};`).join('\n') + '\nexport const zebraSignal = 99;\n',
    });
    const db = openInMemoryCodeIndex();
    try {
      const idx = indexRepoInMemory(db, dir);
      expect(idx.indexedFiles).toBe(2);
      const abstractSpec = parseSpecForPlan('# Improve glow_power\nMake glow_power smoother across shaders.\n', 'specs/glow.md');
      const plan = buildCodePlan(db, abstractSpec);
      expect(plan.mode).toBe('index-only');
      expect(plan.candidates.length).toBeGreaterThan(0);
      expect(plan.candidates[0]!.path).toBe('src/shader_alpha.gdshader');

      // Concrete spec with punctuation triggers FTS fallback safely without throwing
      const ftsSpec = parseSpecForPlan('# Spec\n## Target Scope\n- `src/long_module.ts`\n## Notes\nCheck `foo::bar` `(a+b)` `"zebraSignal"`.\n', 'specs/fts.md');
      const ftsPlan = buildCodePlan(db, ftsSpec);
      expect(ftsPlan.files[0]?.slices.length).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  it('rejects retired plan CLI command', async () => {
    await expect(runCli(['plan', 'missing-spec'])).rejects.toThrow(/Unknown command: plan/);
  });

  it('caps promoted-full and merged ranges on large files, excludes bare forbidden names, and skips non-source unresolved warnings', () => {
    const dir = mkTempDir('crucible-slicer-caps-');
    const bigLines: string[] = ["import { base } from './base.js';", ''];
    for (let i = 0; i < 42; i += 1) {
      bigLines.push(`export function batchFn_${i}(x: number): number {`);
      for (let j = 0; j < 9; j += 1) bigLines.push(`  const v_${i}_${j} = x + batchHitSignal + ${j};`);
      bigLines.push('  return x;');
      bigLines.push('}');
    }
    writeFiles(dir, {
      'src/huge_module.ts': bigLines.join('\n'), // > 460 lines with >72% hit coverage if unchecked
      'src/nested/SecretHelper.ts': 'export const secret = 1;\n',
      'src/clean.ts': 'export const clean = 1;\n',
    });

    const db = openInMemoryCodeIndex();
    try {
      indexRepoInMemory(db, dir);
      const spec = parseSpecForPlan([
        '# Spec: caps-check',
        '## Target Scope',
        '- `src/huge_module.ts`',
        '- `src/nested/SecretHelper.ts`',
        '- `src/clean.ts`',
        '- `crucible.config.json`',
        '- `evidences/caps-check.md`',
        '## Strictly Forbidden',
        '- Do NOT modify `SecretHelper.ts`.',
        '## Details',
        '- Update `batchHitSignal` and `batchFn_0`, `batchFn_10`, `batchFn_20`, `batchFn_30`.',
      ].join('\n'), 'specs/caps-check.md');

      const plan = buildCodePlan(db, spec, { maxSymbolLines: 80, windowRadius: 12, mergeGap: 6 });
      expect(plan.excludedForbidden).toContain('src/nested/SecretHelper.ts');
      expect(plan.resolvedTargets).toEqual(['src/huge_module.ts', 'src/clean.ts']);
      expect(plan.unresolvedTargets).not.toContain('crucible.config.json');
      expect(plan.unresolvedTargets).not.toContain('evidences/caps-check.md');

      const huge = plan.files.find((f) => f.path === 'src/huge_module.ts')!;
      expect(huge.slices.some((s) => s.strategy === 'full-small-file')).toBe(false);
      for (let i = 0; i < huge.slices.length; i += 1) {
        const s = huge.slices[i]!;
        expect(s.endLine - s.startLine + 1).toBeLessThanOrEqual(80);
        if (i > 0) expect(s.startLine).toBeGreaterThan(huge.slices[i - 1]!.endLine);
      }
    } finally {
      db.close();
    }
  });

  it('extracts 1-hop dependency signature skeletons, resolves TS/JS imports, ranks deterministically, and respects caps/toggles', () => {
    const dir = mkTempDir('crucible-1hop-sigs-');
    const longIfaceFields = Array.from({ length: 24 }, (_, i) => `  field_${i}: string;`).join('\n');
    writeFiles(dir, {
      'src/entry-a.ts': [
        "import { alphaRun, type BigConfig } from './dep-alpha.js';",
        "import { sharedFn } from './dep-shared';",
        "export { barrelFn } from './barrel';",
        '// import { ghostFn } from "./ignored-comment.js";',
        "import './dep-forbidden.js';",
        "import '../tests/helper.test.js';",
        'export async function loadDyn() { return import("./dep-dyn"); }',
      ].join('\n'),
      'src/entry-b.ts': [
        "import { sharedFn } from './dep-shared.js';",
        'export function runB() { return sharedFn(); }',
      ].join('\n'),
      'src/dep-alpha.ts': [
        `export interface BigConfig {\n${longIfaceFields}\n}`,
        'export type AlphaMode = "a" | "b";',
        'export enum AlphaState { Idle, Busy }',
        'export async function alphaRun(',
        '  opts: { id: string; count: number },',
        '): Promise<{ ok: boolean; value: number }> {',
        '  const secretImpl = opts.count + 999;',
        '  return { ok: true, value: secretImpl };',
        '}',
        'export const alphaArrow = (x: number): { doubled: number } => {',
        '  return { doubled: x * 2 };',
        '};',
        'export class AlphaService {',
        '  private hidden = 1;',
        '  run(): number { return this.hidden; }',
        '}',
        'export function alphaExtra(): number { return 1; }',
        'function internalOnly() { return 0; }',
      ].join('\n'),
      'src/dep-shared.ts': [
        'export function sharedFn(): number { const sharedSecret = 1; return sharedSecret; }',
        'export function unimportedFn(): number { return 2; }',
      ].join('\n'),
      'src/barrel/index.ts': 'export function barrelFn(): string { return "barrelBody"; }\n',
      'src/dep-dyn.ts': 'export function dynFn(): number { return 7; }\n',
      'src/dep-extra.ts': 'export function extraFn(): number { return 8; }\n',
      'src/dep-forbidden.ts': 'export const forbiddenSecret = 1;\n',
      'src/ignored-comment.ts': 'export function ghostFn(): void {}\n',
      'tests/helper.test.ts': 'export function testHelper() {}\n',
    });

    const db = openInMemoryCodeIndex();
    try {
      const idx = indexRepoInMemory(db, dir);
      const spec = parseSpecForPlan([
        '# Spec: 1hop-sigs',
        '## Target Scope',
        '- `src/entry-a.ts`',
        '- `src/entry-b.ts`',
        '## Out of Scope',
        '- Do NOT modify `src/dep-forbidden.ts`',
        '## Details',
        '- Update `alphaRun`, `BigConfig`, and `sharedFn`.',
      ].join('\n'), 'specs/1hop-sigs.md');

      const plan = buildCodePlan(db, spec, { max1HopDepFiles: 4, max1HopSymbolsPerFile: 6 });
      expect(plan.mode).toBe('sliced');
      const deps = plan.depSignatures ?? [];
      expect(deps.map((d) => d.path)).toEqual([
        'src/barrel/index.ts',
        'src/dep-alpha.ts',
        'src/dep-dyn.ts',
        'src/dep-shared.ts',
      ]);
      expect(deps.some((d) => d.path === 'src/dep-forbidden.ts' || d.path === 'src/ignored-comment.ts' || d.path === 'tests/helper.test.ts')).toBe(false);

      const shared = deps.find((d) => d.path === 'src/dep-shared.ts')!;
      expect(shared.importedBy).toEqual(['src/entry-a.ts', 'src/entry-b.ts']);
      expect(shared.signatures.map((s) => [s.name, s.imported])).toEqual([
        ['sharedFn', true],
        ['unimportedFn', false],
      ]);
      expect(shared.signatures[0]!.text).not.toContain('sharedSecret');

      const alpha = deps.find((d) => d.path === 'src/dep-alpha.ts')!;
      expect(alpha.signatures.length).toBe(6);
      expect(alpha.signatures.some((s) => s.name === 'internalOnly' || s.name === 'alphaExtra')).toBe(false);
      const bigCfg = alpha.signatures.find((s) => s.name === 'BigConfig')!;
      expect(bigCfg.text).toContain('// ... (+6 lines)');
      const alphaRunSig = alpha.signatures.find((s) => s.name === 'alphaRun')!;
      expect(alphaRunSig.text).toContain('Promise<{ ok: boolean; value: number }>');
      expect(alphaRunSig.text).not.toContain('secretImpl');
      const arrowSig = alpha.signatures.find((s) => s.name === 'alphaArrow')!;
      expect(arrowSig.text).toBe('export const alphaArrow = (x: number): { doubled: number }');
      const clsSig = alpha.signatures.find((s) => s.name === 'AlphaService')!;
      expect(clsSig.text).toBe('export class AlphaService');

      const summary = formatPlanSummary({ index: idx, plan });
      expect(summary).toContain('- [1hop-sig] src/dep-alpha.ts: 6 sig(s),');

      expect(buildCodePlan(db, spec, { enable1HopSignatures: false }).depSignatures).toEqual([]);
      const absSpec = parseSpecForPlan('# Abstract\nImprove code quality.\n', 'specs/abs.md');
      expect(buildCodePlan(db, absSpec).depSignatures).toEqual([]);
    } finally {
      db.close();
    }
  });
});
