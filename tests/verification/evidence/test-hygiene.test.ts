import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig, parseTestHygieneConfig } from '../../../src/config.js';
import {
  collectTestHygieneSnapshot,
  DEFAULT_TEST_HYGIENE_CONFIG,
  isTestFileRel,
  resolveTestHygieneConfig,
  scanTestMirrorPatterns,
} from '../../../src/verification/evidence/test-hygiene.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore cleanup */ }
  }
});

function mkTempDir(prefix = 'crucible-th-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

describe('testHygiene config parsing', () => {
  it('defaults all numeric proxy limits to 0 (unlimited) and keeps advisory mode and mirror detection', () => {
    expect(DEFAULT_TEST_HYGIENE_CONFIG).toMatchObject({
      mode: 'advisory',
      maxTestToProdRatio: 0,
      maxLinesPerTestFile: 0,
      maxTaskNetTestLines: 0,
      maxNewTestFilesPerTask: 0,
      detectMirrorPatterns: true,
      maxMocksPerTestFile: 0,
    });
  });

  it('omits testHygiene when unset and accepts valid modes and options including 0', () => {
    const dir = mkTempDir();
    expect(parseTestHygieneConfig(undefined)).toBeUndefined();
    expect(loadConfig(dir, {}).testQuality).toBeUndefined();

    const zeroCaps = {
      maxTestToProdRatio: 0,
      maxLinesPerTestFile: 0,
      maxTaskNetTestLines: 0,
      maxNewTestFilesPerTask: 0,
      maxMocksPerTestFile: 0,
    };
    expect(parseTestHygieneConfig(zeroCaps)).toEqual(zeroCaps);

    for (const mode of ['off', 'advisory', 'blocking'] as const) {
      const cfg = {
        testQuality: {
          mode,
          testRoots: ['spec', 'e2e/tests'],
          extensions: ['.ts', '.gd', '.cs'],
          excludeDirs: ['vendor'],
          maxTestToProdRatio: 2.0,
          maxLinesPerTestFile: 600,
          maxTaskNetTestLines: 250,
          maxNewTestFilesPerTask: 2,
          detectMirrorPatterns: false,
          maxMocksPerTestFile: 8,
        },
      };
      writeFiles(dir, { 'crucible.config.json': JSON.stringify(cfg) });
      expect(loadConfig(dir, {}).testQuality).toEqual(cfg.testQuality);
    }

    const resolved = resolveTestHygieneConfig({ extensions: ['GD'], excludeDirs: ['tmp'] });
    expect(resolved.mode).toBe(DEFAULT_TEST_HYGIENE_CONFIG.mode);
    expect(resolved.extensions).toEqual(['.gd']);
    expect(resolved.excludeDirs).toContain('.godot');
    expect(resolved.excludeDirs).toContain('tmp');
  });

  it.each([
    { label: 'non-object', raw: 'advisory' },
    { label: 'array', raw: [] },
    { label: 'invalid mode', raw: { mode: 'strict' } },
    { label: 'negative maxTestToProdRatio', raw: { maxTestToProdRatio: -0.5 } },
    { label: 'negative maxLinesPerTestFile', raw: { maxLinesPerTestFile: -10 } },
    { label: 'NaN maxTestToProdRatio', raw: { maxTestToProdRatio: Number.NaN } },
    { label: 'non-finite maxTaskNetTestLines', raw: { maxTaskNetTestLines: Number.POSITIVE_INFINITY } },
    { label: 'non-numeric maxNewTestFilesPerTask', raw: { maxNewTestFilesPerTask: '1' } },
    { label: 'negative maxMocksPerTestFile', raw: { maxMocksPerTestFile: -1 } },
    { label: 'non-boolean detectMirrorPatterns', raw: { detectMirrorPatterns: 'true' } },
    { label: 'unsafe testRoots traversal', raw: { testRoots: ['../outside'] } },
    { label: 'unsafe testRoots absolute', raw: { testRoots: ['/abs'] } },
    { label: 'empty extension', raw: { extensions: [''] } },
    { label: 'NUL in excludeDirs', raw: { excludeDirs: ['a\0b'] } },
  ])('rejects invalid testHygiene config: $label', ({ raw }) => {
    expect(() => parseTestHygieneConfig(raw)).toThrow();
  });
});

describe('isTestFileRel polyglot classification', () => {
  it.each([
    // Positive cases
    { rel: 'tests/app.test.ts', expected: true },
    { rel: 'src/app.test.tsx', expected: true },
    { rel: 'src/app.spec.js', expected: true },
    { rel: 'src/__tests__/helper.ts', expected: true },
    { rel: 'scripts/test_player.gd', expected: true },
    { rel: 'scripts/player_test.gd', expected: true },
    { rel: 'core/PlayerTest.cs', expected: true },
    { rel: 'core/PlayerTests.cs', expected: true },
    { rel: 'core/player_test.cs', expected: true },
    { rel: 'pkg/test_math.py', expected: true },
    { rel: 'pkg/math_test.py', expected: true },
    { rel: 'pkg/math_test.go', expected: true },
    { rel: 'crates/math_test.rs', expected: true },
    { rel: 'tests/Button.vue', expected: true },
    { rel: 'tests/Card.svelte', expected: true },
    { rel: 'tests\\win\\case.ts', expected: true },
    // Negative cases
    { rel: 'src/app.ts', expected: false },
    { rel: 'src/Contest.cs', expected: false },
    { rel: 'src/Latest.cs', expected: false },
    { rel: 'tests/types.d.ts', expected: false },
    { rel: 'node_modules/pkg/foo.test.ts', expected: false },
    { rel: 'dist/foo.test.js', expected: false },
    { rel: '.godot/test_cache.gd', expected: false },
    { rel: 'bin/PlayerTests.cs', expected: false },
    { rel: 'obj/PlayerTest.cs', expected: false },
    { rel: '.crucible-runtime/worktrees/x/tests/a.test.ts', expected: false },
  ])('classifies $rel -> $expected', ({ rel, expected }) => {
    expect(isTestFileRel(rel)).toBe(expected);
  });

  it('respects custom testRoots, paths.tests, extensions, and excludeDirs', () => {
    expect(isTestFileRel('spec/core.gd', { testRoots: ['spec'] })).toBe(true);
    expect(isTestFileRel('tests/core.gd', { testRoots: ['spec'] })).toBe(false);
    expect(isTestFileRel('my-tests/core.ts', undefined, { tests: 'my-tests' })).toBe(true);
    expect(isTestFileRel('tests/core.ts', { extensions: ['.gd'] })).toBe(false);
    expect(isTestFileRel('tests/core.gd', { extensions: ['.gd'] })).toBe(true);
    expect(isTestFileRel('generated/app.test.ts', { excludeDirs: ['generated'] })).toBe(false);
    expect(isTestFileRel('vendor/app.test.ts', undefined, undefined, { excludeDirs: ['vendor'] })).toBe(false);
  });
});

describe('scanTestMirrorPatterns heuristics', () => {
  it('detects source-text-grep across inline and variable-assigned reads without flagging JSON reads', () => {
    const readFn = 'read' + 'FileSync';
    const cssSample = [
      `const raw = fs.${readFn}('src/ui.css', 'utf8');`,
      "expect(raw).toContain('.panel');",
      `expect(fs.${readFn}('shaders/fx.gdshader', 'utf8')).toMatch(/unshaded/);`,
      `const data = JSON.parse(fs.${readFn}('config.json', 'utf8'));`,
      'expect(data.name).toBe("ok");',
    ].join('\n');
    const findings = scanTestMirrorPatterns('tests/ui.test.ts', cssSample);
    expect(findings.filter((f) => f.kind === 'source-text-grep').map((f) => f.line)).toEqual([2, 3]);

    const gdSample = [
      'var f = FileAccess.open("res://ui.tscn", FileAccess.READ)',
      'assert_string_contains(f, "Node2D")',
    ].join('\n');
    expect(scanTestMirrorPatterns('tests/test_ui.gd', gdSample).map((f) => f.kind)).toContain('source-text-grep');

    const csSample = [
      'var src = File.ReadAllText("Assets/Hero.cs");',
      'Assert.Contains("Jump", src);',
    ].join('\n');
    expect(scanTestMirrorPatterns('tests/HeroTests.cs', csSample).map((f) => f.kind)).toContain('source-text-grep');

    const pySample = [
      'content = open("app/view.vue").read()',
      'assert "header" in content',
    ].join('\n');
    expect(scanTestMirrorPatterns('tests/test_view.py', pySample).map((f) => f.kind)).toContain('source-text-grep');
  });

  it('detects verbatim CSS, shader, and Godot scene blocks while ignoring ordinary TS object literals', () => {
    const cssProp1 = 'display';
    const cssProp2 = 'padding';
    const shaderKw = 'shader_' + 'type';
    const tscnHead = '[node name="Hero" type="Node2D"]';
    const mirrorCode = [
      `expect(style).toContain('${cssProp1}: flex; ${cssProp2}: 8px;');`,
      `expect(fx).toContain('${shaderKw} canvas_item;');`,
      `expect(scene).toContain('${tscnHead}');`,
    ].join('\n');
    const findings = scanTestMirrorPatterns('tests/visual.test.ts', mirrorCode);
    expect(findings.filter((f) => f.kind === 'verbatim-style-or-shader-mirror').map((f) => f.line)).toEqual([1, 2, 3]);

    const cleanCode = [
      '// display: flex; padding: 8px; shader_type spatial;',
      'const obj = { file: string; lines: number; };',
      'expect(computeSum(2, 3)).toBe(5);',
      'expect(items).toEqual(["a", "b"]);',
    ].join('\n');
    expect(scanTestMirrorPatterns('tests/math.test.ts', cleanCode)).toEqual([]);
  });

  it('skips excessive-mocking when limit is 0 (default) and detects it once when positive threshold is reached', () => {
    const spyLine = (i: number): string => `vi.spyOn(svc, 'm${i}');`;
    const many = Array.from({ length: 12 }, (_, i) => spyLine(i)).join('\n');
    expect(scanTestMirrorPatterns('tests/m.test.ts', many)).toEqual([]);
    expect(scanTestMirrorPatterns('tests/m.test.ts', many, { maxMocksPerTestFile: 0 })).toEqual([]);

    const below = Array.from({ length: 11 }, (_, i) => spyLine(i)).join('\n');
    expect(scanTestMirrorPatterns('tests/m.test.ts', below, { maxMocksPerTestFile: 12 })).toEqual([]);

    const findings = scanTestMirrorPatterns('tests/m.test.ts', many, { maxMocksPerTestFile: 12 });
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ file: 'tests/m.test.ts', line: 1, kind: 'excessive-mocking' });

    const csMocks = Array.from({ length: 3 }, () => 'var m = new Mock<IFoo>();').join('\n');
    expect(scanTestMirrorPatterns('tests/MTests.cs', csMocks, { maxMocksPerTestFile: 3 })).toHaveLength(1);
    expect(scanTestMirrorPatterns('tests/MTests.cs', csMocks, { maxMocksPerTestFile: 4 })).toEqual([]);
  });
});

describe('collectTestHygieneSnapshot', () => {
  it('handles empty/missing roots safely with zeroed ratio and no NaN/Infinity', () => {
    const empty = mkTempDir('crucible-th-empty-');
    const snap = collectTestHygieneSnapshot(empty);
    expect(snap).toMatchObject({
      mode: 'advisory',
      testFiles: 0,
      testLines: 0,
      productionFiles: 0,
      productionLines: 0,
      testToProdRatio: 0,
      oversizedTestFiles: [],
      largestTestFiles: [],
      mirrorFindings: [],
      totalMirrorFindings: 0,
      warnings: [],
    });

    const missing = collectTestHygieneSnapshot(path.join(empty, 'does-not-exist'));
    expect(missing.testFiles).toBe(0);
    expect(Number.isFinite(missing.testToProdRatio)).toBe(true);
  });

  it('computes counts, ratio, top-5 largest, oversized list, capped mirror findings, and skips symlinks', () => {
    const dir = mkTempDir('crucible-th-pop-');
    const external = mkTempDir('crucible-th-ext-');
    writeFiles(external, { 'ext.test.ts': 'export const x = 1;\n'.repeat(20) });

    const readFn = 'read' + 'FileSync';
    const mirrorLines = Array.from({ length: 24 }, (_, i) => `expect(fs.${readFn}('a${i}.css', 'utf8')).toContain('x');`).join('\n') + '\n';
    const files: Record<string, string> = {
      'src/app.ts': 'export const a = 1;\n'.repeat(10),
      'tests/big.test.ts': 'expect(1).toBe(1);\n'.repeat(25),
      'tests/mirrors.test.ts': mirrorLines,
    };
    for (let i = 1; i <= 5; i += 1) {
      files[`tests/t${i}.test.ts`] = `export const v${i} = ${i};\n`.repeat(i * 2);
    }
    writeFiles(dir, files);
    try {
      fs.symlinkSync(path.join(external, 'ext.test.ts'), path.join(dir, 'tests', 'sym.test.ts'));
    } catch { /* symlink may require elevation on Windows */ }

    const snap = collectTestHygieneSnapshot(dir, {
      testQuality: { maxTestToProdRatio: 1.5, maxLinesPerTestFile: 20 },
    });
    expect(snap.productionFiles).toBe(1);
    expect(snap.productionLines).toBe(10);
    expect(snap.testFiles).toBe(7);
    expect(snap.testLines).toBe(25 + 24 + 2 + 4 + 6 + 8 + 10);
    expect(snap.testToProdRatio).toBeCloseTo(7.9, 2);
    expect(snap.largestTestFiles).toHaveLength(5);
    expect(snap.largestTestFiles[0]).toEqual({ file: 'tests/big.test.ts', lines: 25 });
    expect(snap.oversizedTestFiles.map((f) => f.file)).toEqual(['tests/big.test.ts', 'tests/mirrors.test.ts']);
    expect(snap.totalMirrorFindings).toBe(24);
    expect(snap.mirrorFindings).toHaveLength(20);
    expect(snap.warnings).toHaveLength(3);

    const defaultSnap = collectTestHygieneSnapshot(dir);
    expect(defaultSnap.oversizedTestFiles).toEqual([]);
    expect(defaultSnap.totalMirrorFindings).toBe(24);
    expect(defaultSnap.warnings).toHaveLength(1);
    expect(defaultSnap.warnings[0]).toMatch(/implementation-mirror/);

    const offSnap = collectTestHygieneSnapshot(dir, {
      testQuality: { mode: 'off', maxTestToProdRatio: 1.5, maxLinesPerTestFile: 20 },
    });
    expect(offSnap.mode).toBe('off');
    expect(offSnap.warnings).toEqual([]);
  });
});

describe('verification responsibility reports', () => {
  it('scores reversed choices separately and rejects duplicate or missing decisions', async () => {
    const { reviewCases, scoreReviews } = await import(new URL('../../../scripts/qualitative-benchmark.mjs', import.meta.url).href);
    const answers = reviewCases().map(({ id }: {id:string}) => ({ id, choice: 'A', reason: 'first' }));
    expect(scoreReviews(answers).stablePairs).toBe(0);
    expect(() => scoreReviews(answers.slice(1))).toThrow();
    expect(() => scoreReviews([...answers.slice(1), answers[1]])).toThrow();
    for (const a of answers) a.choice = 'tie';
    expect(scoreReviews(answers).agreements).toBe(2);
  });
  it('rejects cross-revision inventories and lists unmeasured tests separately', async () => {
    const { inventory } = await import(new URL('../../../scripts/test-inventory.mjs', import.meta.url).href);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-inventory-'));
    try {
      fs.mkdirSync(path.join(root, 'tests'));
      fs.writeFileSync(path.join(root, 'tests', 'pending.test.ts'), '');
      const p = {headCommit:'a',dirtyDigest:'d',testOutcomes:[],files:[]};
      expect(() => inventory(root,p,{...p,dirtyDigest:'changed'},scanTestMirrorPatterns)).toThrow();
      expect(inventory(root,p,p,scanTestMirrorPatterns).unmeasured).toEqual(['tests/pending.test.ts']);
    } finally { fs.rmSync(root,{recursive:true,force:true}); }
  });
});
