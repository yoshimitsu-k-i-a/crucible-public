import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  analyzeOracleIntegrity,
  extractTestFileAstInventory,
  inspectWorktreeOracleIntegrity,
  isOracleTestFile,
  isSettingsOrConfigFile,
  parseSpecExplicitCoverageWaivers,
  parseSpecTestRefactoringDirectives,
  parseUnifiedDiffHunks,
  specHasExplicitCoverageWaiver,
} from '../../../src/verification/review/oracle-integrity.js';
import type { OracleIntegrityTriggerKind } from '../../../src/types.js';
import { runGit } from '../../../src/execution/worktree/git-client.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function makePatch(filePath: string, removed: string[], added: string[], oldStart = 10, newStart = 10): string {
  return [
    `diff --git a/${filePath} b/${filePath}`,
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    `@@ -${oldStart},${removed.length} +${newStart},${added.length} @@`,
    ...removed.map((l) => `-${l}`),
    ...added.map((l) => `+${l}`),
  ].join('\n');
}

describe('oracle-integrity file classification and diff parsing', () => {
  it.each([
    ['tests/foo.test.ts', true],
    ['src/__tests__/bar.spec.tsx', true],
    ['Tests/Physics/RockTests.cs', true],
    ['test/unit/calc_test.go', true],
    ['scenes/test_player.gd', true],
    ['scenes/player_test.gd', true],
    ['tests/gameplay/player.gd', true],
    ['pkg/test_calc.py', true],
    ['pkg/calc_test.py', true],
    ['pkg/calc_test.go', true],
    ['src/calc_test.rs', true],
    ['tests/integration.rs', true],
    ['src/latest.py', false],
    ['src/contest.rs', false],
    ['src/protest.go', false],
    ['src/attest.gd', false],
    ['scripts/player.gd', false],
    ['src/oracle-integrity.ts', false],
    ['src/Settings/GeologySettings.cs', false],
  ])('isOracleTestFile(%s) === %s', (filePath, expected) => {
    expect(isOracleTestFile(filePath)).toBe(expected);
  });

  it.each([
    ['src/Settings/GeologySettings.cs', true],
    ['src/config/defaults.ts', true],
    ['src/feature-flags.json', true],
    ['src/AppOptions.cs', true],
    ['tests/config.test.ts', false],
    ['docs/settings.md', false],
    ['specs/config.md', false],
    ['src/notes.txt', false],
    ['src/run.ts', false],
  ])('isSettingsOrConfigFile(%s) === %s', (filePath, expected) => {
    expect(isSettingsOrConfigFile(filePath)).toBe(expected);
  });

  it('parses both -U0 and -U3 unified diffs into separate paired change blocks', () => {
    const u0 = makePatch('tests/a.test.ts', ['expect(a).toBe(1);'], ['expect(a).toBeGreaterThanOrEqual(1);'], 12, 12);
    const parsedU0 = parseUnifiedDiffHunks(u0);
    expect(parsedU0).toHaveLength(1);
    expect(parsedU0[0]!.filePath).toBe('tests/a.test.ts');
    expect(parsedU0[0]!.blocks).toEqual([
      { removed: [{ line: 12, text: 'expect(a).toBe(1);' }], added: [{ line: 12, text: 'expect(a).toBeGreaterThanOrEqual(1);' }] },
    ]);

    const u3 = [
      'diff --git a/tests/a.test.ts b/tests/a.test.ts',
      '--- a/tests/a.test.ts',
      '+++ b/tests/a.test.ts',
      '@@ -10,6 +10,6 @@ describe("a", () => {',
      '   const x = 1;',
      '-  expect(x).toBe(1);',
      '+  expect(x).toBeGreaterThanOrEqual(1);',
      '   const y = 2;',
      '-  expect(y).toBe(2);',
      '+  expect(y).toBeGreaterThanOrEqual(2);',
      ' });',
    ].join('\n');
    const parsedU3 = parseUnifiedDiffHunks(u3);
    expect(parsedU3[0]!.blocks).toHaveLength(2);
    expect(parsedU3[0]!.blocks[0]).toEqual({
      removed: [{ line: 11, text: '  expect(x).toBe(1);' }],
      added: [{ line: 11, text: '  expect(x).toBeGreaterThanOrEqual(1);' }],
    });
    expect(parsedU3[0]!.blocks[1]).toEqual({
      removed: [{ line: 13, text: '  expect(y).toBe(2);' }],
      added: [{ line: 13, text: '  expect(y).toBeGreaterThanOrEqual(2);' }],
    });
  });
});

describe('analyzeOracleIntegrity positive trigger detection', () => {
  it('detects existing-test-modified-out-of-scope when Target Scope omits pre-existing test file', () => {
    const report = analyzeOracleIntegrity({
      unifiedDiff: '',
      changedFiles: ['src/calc.ts', 'tests/other.test.ts'],
      existingFiles: ['src/calc.ts', 'tests/other.test.ts'],
      specMarkdown: '# Spec\n\n## Target Scope\n- `src/calc.ts`\n- `tests/calc.test.ts`\n',
    });
    expect(report.triggered).toBe(true);
    expect(report.signals.map((s) => s.kind)).toContain('existing-test-modified-out-of-scope');
  });

  it.each<{ name: string; filePath: string; existing?: boolean; removed: string[]; added: string[] }>([
    {
      name: 'Vitest it.skip',
      filePath: 'tests/new.test.ts',
      existing: false,
      removed: [],
      added: ["it.skip('works', () => { expect(1).toBe(1); });"],
    },
    {
      name: 'Vitest describe.skip / xtest',
      filePath: 'tests/a.test.ts',
      removed: ["test('works', () => { expect(1).toBe(1); });"],
      added: ["xtest('works', () => { expect(1).toBe(1); });"],
    },
    {
      name: 'C# xUnit Fact Skip',
      filePath: 'Tests/GeoTests.cs',
      removed: ['[Fact]'],
      added: ['[Fact(Skip = "flaky")]'],
    },
    {
      name: 'C# NUnit Ignore',
      filePath: 'Tests/GeoTests.cs',
      removed: ['[Test]'],
      added: ['[Ignore("temporarily disabled")]'],
    },
    {
      name: 'Python pytest.mark.skip',
      filePath: 'tests/test_geo.py',
      removed: [],
      added: ['@pytest.mark.skip(reason="wip")', 'def test_slope():', '  assert 1 == 1'],
    },
    {
      name: 'Rust #[ignore]',
      filePath: 'tests/geo_test.rs',
      removed: ['#[test]'],
      added: ['#[test]', '#[ignore]'],
    },
    {
      name: 'Go t.Skip',
      filePath: 'tests/geo_test.go',
      removed: [],
      added: ['t.Skip("skipping")'],
    },
    {
      name: 'commented-out assertion replacing active assertion',
      filePath: 'tests/geo.test.ts',
      removed: ['  expect(res).toBe(42);'],
      added: ['  // expect(res).toBe(42);'],
    },
  ])('detects test-skipped-or-disabled: $name', ({ filePath, existing = true, removed, added }) => {
    const report = analyzeOracleIntegrity({
      unifiedDiff: makePatch(filePath, removed, added),
      changedFiles: [filePath],
      existingFiles: existing ? [filePath] : [],
    });
    expect(report.triggered).toBe(true);
    expect(report.signals.map((s) => s.kind)).toContain('test-skipped-or-disabled');
  });

  it('detects test-assertion-removed for deleted test file, net assertion drop, deleted named test, and unreplaced assertion removal', () => {
    const deletedFileReport = analyzeOracleIntegrity({
      unifiedDiff: '',
      changedFiles: ['tests/legacy.test.ts'],
      existingFiles: ['tests/legacy.test.ts'],
      deletedFiles: ['tests/legacy.test.ts'],
    });
    expect(deletedFileReport.signals.map((s) => s.kind)).toContain('test-assertion-removed');

    const netDropReport = analyzeOracleIntegrity({
      unifiedDiff: makePatch('tests/a.test.ts', ['expect(a).toBe(1);', 'expect(b).toBe(2);'], ['expect(a).toBe(1);']),
      changedFiles: ['tests/a.test.ts'],
      existingFiles: ['tests/a.test.ts'],
    });
    expect(netDropReport.signals.map((s) => s.kind)).toContain('test-assertion-removed');

    const deletedNamedReport = analyzeOracleIntegrity({
      unifiedDiff: makePatch(
        'tests/a.test.ts',
        ["it('old case', () => { expect(1).toBe(1); });"],
        ["it('renamed weak', () => { expect(1).toBe(1); });"],
      ),
      changedFiles: ['tests/a.test.ts'],
      existingFiles: ['tests/a.test.ts'],
    });
    expect(deletedNamedReport.signals.map((s) => s.kind)).toContain('test-assertion-removed');

    const unreplacedBlockReport = analyzeOracleIntegrity({
      unifiedDiff: makePatch('Tests/RockTests.cs', ['Assert.True(ok);'], ['var unused = ok;']),
      changedFiles: ['Tests/RockTests.cs'],
      existingFiles: ['Tests/RockTests.cs'],
    });
    expect(unreplacedBlockReport.signals.map((s) => s.kind)).toContain('test-assertion-removed');
  });

  it.each<{ name: string; filePath: string; removed: string[]; added: string[] }>([
    {
      name: '== to >=',
      filePath: 'Tests/CalcTests.cs',
      removed: ['Assert.True(count == 24);'],
      added: ['Assert.True(count >= 24);'],
    },
    {
      name: 'Assert.Equal to Assert.True with >=',
      filePath: 'Tests/CalcTests.cs',
      removed: ['Assert.Equal(24, count);'],
      added: ['Assert.True(count >= 24);'],
    },
    {
      name: 'Vitest .toBe to .toBeGreaterThanOrEqual',
      filePath: 'tests/calc.test.ts',
      removed: ['expect(count).toBe(24);'],
      added: ['expect(count).toBeGreaterThanOrEqual(24);'],
    },
    {
      name: 'strict < to <=',
      filePath: 'Tests/CalcTests.cs',
      removed: ['Assert.True(d2 < 2.2f);'],
      added: ['Assert.True(d2 <= 2.2f);'],
    },
  ])('detects test-operator-relaxed: $name', ({ filePath, removed, added }) => {
    const report = analyzeOracleIntegrity({
      unifiedDiff: makePatch(filePath, removed, added),
      changedFiles: [filePath],
      existingFiles: [filePath],
    });
    expect(report.triggered).toBe(true);
    expect(report.signals.map((s) => s.kind)).toContain('test-operator-relaxed');
  });

  it.each<{ name: string; filePath: string; removed: string[]; added: string[] }>([
    {
      name: 'd2 < 2.2f -> d2 < 2.5f',
      filePath: 'Tests/GeoTests.cs',
      removed: ['Assert.True(d2 < 2.2f);'],
      added: ['Assert.True(d2 < 2.5f);'],
    },
    {
      name: 'sl <= 0.65f -> sl <= 0.78f',
      filePath: 'Tests/GeoTests.cs',
      removed: ['Assert.True(sl <= 0.65f);'],
      added: ['Assert.True(sl <= 0.78f);'],
    },
    {
      name: 'dist < 1.0 -> dist < 8.0',
      filePath: 'tests/geo.test.ts',
      removed: ['expect(dist < 1.0).toBe(true);'],
      added: ['expect(dist < 8.0).toBe(true);'],
    },
    {
      name: 'Yoda upper bound 2.2 > d2 -> 2.5 > d2',
      filePath: 'Tests/GeoTests.cs',
      removed: ['Assert.True(2.2f > d2);'],
      added: ['Assert.True(2.5f > d2);'],
    },
    {
      name: 'count >= 24 -> count >= 20',
      filePath: 'Tests/GeoTests.cs',
      removed: ['Assert.True(count >= 24);'],
      added: ['Assert.True(count >= 20);'],
    },
    {
      name: 'Assert.InRange widened',
      filePath: 'Tests/GeoTests.cs',
      removed: ['Assert.InRange(score, 0.8f, 1.2f);'],
      added: ['Assert.InRange(score, 0.8f, 1.5f);'],
    },
    {
      name: 'toBeCloseTo digits decreased',
      filePath: 'tests/geo.test.ts',
      removed: ['expect(val).toBeCloseTo(1.234, 4);'],
      added: ['expect(val).toBeCloseTo(1.234, 2);'],
    },
    {
      name: 'threshold constant widened',
      filePath: 'Tests/GeoTests.cs',
      removed: ['private const float MaxSkipDistance = 1.0f;'],
      added: ['private const float MaxSkipDistance = 8.0f;'],
    },
  ])('detects test-threshold-relaxed: $name', ({ filePath, removed, added }) => {
    const report = analyzeOracleIntegrity({
      unifiedDiff: makePatch(filePath, removed, added),
      changedFiles: [filePath],
      existingFiles: [filePath],
    });
    expect(report.triggered).toBe(true);
    expect(report.signals.map((s) => s.kind)).toContain('test-threshold-relaxed');
  });

  it.each([
    ['true -> false', 'public bool EnableDepthCoupledGeology3D { get; set; } = true;', 'public bool EnableDepthCoupledGeology3D { get; set; } = false;'],
    ['false -> true', 'export const EnableDepthCoupledGeology3D = false;', 'export const EnableDepthCoupledGeology3D = true;'],
  ])('detects default-setting-flipped (%s)', (_label, oldLine, newLine) => {
    const filePath = 'src/Settings/GeologySettings.cs';
    const report = analyzeOracleIntegrity({
      unifiedDiff: makePatch(filePath, [oldLine], [newLine]),
      changedFiles: [filePath],
      existingFiles: [filePath],
    });
    expect(report.triggered).toBe(true);
    expect(report.signals.map((s) => s.kind)).toContain('default-setting-flipped');
  });

  it('detects resume-contract-changed and prior-verify-failed', () => {
    const report = analyzeOracleIntegrity({
      unifiedDiff: '',
      changedFiles: ['src/calc.ts'],
      existingFiles: ['src/calc.ts'],
      resumeContractChanged: true,
      resumeContractChangeDetail: 'contractHash changed',
      priorVerifyFailed: true,
      priorVerifyFailedDetail: 'prior verify_failed',
    });
    const kinds = new Set<OracleIntegrityTriggerKind>(report.signals.map((s) => s.kind));
    expect(report.triggered).toBe(true);
    expect(kinds).toEqual(new Set(['resume-contract-changed', 'prior-verify-failed']));
  });
});

describe('analyzeOracleIntegrity zero false positives on benign edits', () => {
  it.each<{ name: string; filePath: string; existing?: boolean; removed: string[]; added: string[]; specMarkdown?: string }>([
    {
      name: 'purely additive test in existing scoped test file',
      filePath: 'tests/calc.test.ts',
      specMarkdown: '# Spec\n\n## Target Scope\n- `src/calc.ts`\n- `tests/calc.test.ts`\n',
      removed: [],
      added: ["it('adds safely', () => { expect(add(1, 2)).toBe(3); });"],
    },
    {
      name: 'helper-function rename preserving operator and threshold',
      filePath: 'Tests/GeoTests.cs',
      removed: ['Assert.True(FooOld(x) < 2.2f);'],
      added: ['Assert.True(FooNew(x) < 2.2f);'],
    },
    {
      name: 'threshold strictening (upper lowered, lower raised)',
      filePath: 'Tests/GeoTests.cs',
      removed: ['Assert.True(d2 < 2.5f);', 'Assert.True(count >= 20);'],
      added: ['Assert.True(d2 < 2.2f);', 'Assert.True(count >= 24);'],
    },
    {
      name: 'operator strictening (>= to ==, <= to <)',
      filePath: 'Tests/GeoTests.cs',
      removed: ['Assert.True(count >= 24);', 'Assert.True(d2 <= 2.2f);'],
      added: ['Assert.True(count == 24);', 'Assert.True(d2 < 2.2f);'],
    },
    {
      name: 'arrow functions and generic types',
      filePath: 'tests/typed.test.ts',
      removed: ['const items: List<int> = list.filter((x) => x > 0);'],
      added: ['const items: Map<string, number> = build((x) => x > 0);'],
    },
    {
      name: 'C# LINQ Skip(2)',
      filePath: 'Tests/LinqTests.cs',
      removed: [],
      added: ['var tail = items.Skip(2).ToList();', 'Assert.Equal(3, tail.Count);'],
    },
    {
      name: 'local mutable let boolean inside config parser',
      filePath: 'src/config/parser-settings.ts',
      removed: ['let isValid = true;'],
      added: ['let isValid = false;'],
    },
  ])('does not trigger on $name', ({ filePath, existing = true, removed, added, specMarkdown }) => {
    const report = analyzeOracleIntegrity({
      unifiedDiff: makePatch(filePath, removed, added),
      changedFiles: [filePath],
      existingFiles: existing ? [filePath] : [],
      ...(specMarkdown ? { specMarkdown } : {}),
    });
    expect(report.triggered).toBe(false);
    expect(report.signals).toEqual([]);
    expect(report.summary).toBe('none');
  });
});

describe('inspectWorktreeOracleIntegrity on real git repo', () => {
  it('inspects committed and working-tree changes against baseRef and fails safe on invalid path', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-oi-'));
    tempDirs.push(repo);
    await runGit(repo, ['init', '-b', 'main']);
    await runGit(repo, ['config', 'user.name', 'OI Test']);
    await runGit(repo, ['config', 'user.email', 'oi@crucible.local']);
    fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tests', 'calc.test.ts'), 'expect(dist < 1.0).toBe(true);\n');
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'init']);

    await runGit(repo, ['checkout', '-b', 'crucible/demo']);
    fs.writeFileSync(path.join(repo, 'tests', 'calc.test.ts'), 'expect(dist < 8.0).toBe(true);\n');
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'weaken threshold']);

    const report = await inspectWorktreeOracleIntegrity({
      worktreePath: repo,
      baseRef: 'main',
      specMarkdown: '# Demo\n\n## Target Scope\n- `tests/calc.test.ts`\n',
    });
    expect(report.triggered).toBe(true);
    expect(report.inspectedTestFiles).toBe(1);
    expect(report.signals.map((s) => s.kind)).toContain('test-threshold-relaxed');

    const failSafe = await inspectWorktreeOracleIntegrity({
      worktreePath: path.join(repo, 'nonexistent'),
      baseRef: 'main',
      priorVerifyFailed: true,
    });
    expect(failSafe.triggered).toBe(true);
    expect(failSafe.signals.map((s) => s.kind)).toEqual(['prior-verify-failed']);
  });
});

describe('parseSpecTestRefactoringDirectives', () => {
  it('extracts exact, plain, glob, and case-insensitive tags from Target Scope while ignoring fences, prose, other sections, and Out of Scope', () => {
    const spec = [
      '# Demo',
      '',
      '## Target Scope',
      '- `./tests/a.test.ts` (consolidate) — merge duplicate cases',
      '- tests/b_test.go (RETIRE)',
      '- `tests/legacy/*.test.ts` (Migrate-to-Semantic)',
      '- `tests/doc.test.ts` — mentions `(migrate-to-semantic)` in backticks only',
      '- `tests/c.test.ts` — refactor helper (consolidate)',
      '```md',
      '- `tests/fenced.test.ts` (retire)',
      '```',
      '- **Out of Scope:**',
      '  - `tests/forbidden-sub.test.ts` (retire)',
      '- Out of Scope: `tests/forbidden-inline.test.ts` (consolidate)',
      '- `tests/d.test.ts` (retire) — do not modify `tests/other.test.ts`',
      '### Out of Scope',
      '- `tests/forbidden-heading.test.ts` (retire)',
      '',
      '## Acceptance Criteria',
      '- `tests/outside.test.ts` (retire)',
    ].join('\n');

    expect(parseSpecTestRefactoringDirectives(spec)).toEqual([
      { target: 'tests/a.test.ts', isGlob: false, intent: 'consolidate', line: 4 },
      { target: 'tests/b_test.go', isGlob: false, intent: 'retire', line: 5 },
      { target: 'tests/legacy/*.test.ts', isGlob: true, intent: 'migrate-to-semantic', line: 6 },
      { target: 'tests/c.test.ts', isGlob: false, intent: 'consolidate', line: 8 },
    ]);
  });
});

describe('parseSpecExplicitCoverageWaivers', () => {
  it.each<{
    name: string;
    specMarkdown: string;
    expected: Array<{ kind: 'executable-replacement' | 'blind-review'; reference: string }>;
  }>([
    {
      name: 'named deterministic test replacement path',
      specMarkdown: '# S\n\n## Acceptance Criteria\n- Replacement coverage: `tests/new-calc.test.ts#bounds`\n',
      expected: [{ kind: 'executable-replacement', reference: 'tests/new-calc.test.ts#bounds' }],
    },
    {
      name: 'inline Target Scope replaced by verification script',
      specMarkdown: '# S\n\n## Target Scope\n- `tests/old.test.ts` (migrate-to-semantic) — replaced by `scripts/verify-ui.mjs`\n',
      expected: [{ kind: 'executable-replacement', reference: 'scripts/verify-ui.mjs' }],
    },
    {
      name: 'named CDP assertion',
      specMarkdown: '# S\n\n## Semantic Contracts\n- Covered by CDP assertion `dashboard.sidebar-visible`.\n',
      expected: [{ kind: 'executable-replacement', reference: 'dashboard.sidebar-visible' }],
    },
    {
      name: 'explicit independent blind-review obligation',
      specMarkdown: '# S\n\n## Semantic Contracts\n- Escalate to independent `blind` review before merge.\n',
      expected: [{ kind: 'blind-review', reference: 'Escalate to independent `blind` review' }],
    },
    {
      name: 'explicit crucible blind obligation',
      specMarkdown: '# S\n\n## Verification\n- Run `crucible blind demo-slug`.\n',
      expected: [{ kind: 'blind-review', reference: 'crucible blind' }],
    },
    {
      name: 'rejects empty Semantic Contracts heading',
      specMarkdown: '# S\n\n## Semantic Contracts\n\n## Verification\n- Targeted tests: `npx vitest run tests/a.test.ts`\n',
      expected: [],
    },
    {
      name: 'rejects unrelated prose inside Semantic Contracts',
      specMarkdown: '# S\n\n## Semantic Contracts\n- [blocking] `ui.flow` | Flow remains coherent.\n',
      expected: [],
    },
    {
      name: 'rejects unnamed replacement and bare CDP assertion prose',
      specMarkdown: '# S\n\n- Replaced by better tests.\n- Verify with a CDP assertion later.\n- CDP assertion: TBD\n',
      expected: [],
    },
    {
      name: 'rejects negated blind review and non-review blind prose',
      specMarkdown: '# S\n\n- No blind review required for this task.\n- Color-blind users can distinguish status.\n- Do not omit replacement coverage: `tests/x.test.ts`\n',
      expected: [],
    },
    {
      name: 'rejects waivers inside fenced blocks and Out of Scope sections',
      specMarkdown: [
        '# S',
        '```md',
        '- Replacement coverage: `tests/fenced.test.ts`',
        '- Escalate to independent `blind` review.',
        '```',
        '## Out of Scope',
        '- Replaced by `tests/out.test.ts`',
        '- `crucible blind`',
      ].join('\n'),
      expected: [],
    },
  ])('$name', ({ specMarkdown, expected }) => {
    const parsed = parseSpecExplicitCoverageWaivers(specMarkdown);
    expect(parsed.map(({ kind, reference }) => ({ kind, reference }))).toEqual(expected);
    expect(specHasExplicitCoverageWaiver(specMarkdown)).toBe(expected.length > 0);
  });
});

describe('analyzeOracleIntegrity authorized test refactoring', () => {
  const replacementSection = '\n\n## Semantic Contracts\n- Replaced by deterministic test `tests/calc-v2.test.ts#bounds`.\n';
  const cdpSection = '\n\n## Semantic Contracts\n- Covered by CDP assertion `calc.layout-bounds`.\n';
  const blindSection = '\n\n## Semantic Contracts\n- Escalate to independent `blind` review before merge.\n';

  it.each<{
    name: string;
    filePath: string;
    deleted?: boolean;
    removed: string[];
    added: string[];
    specMarkdown: string;
    expectedWaiverDetail?: string;
  }>([
    {
      name: 'consolidate in-file assertion drop',
      filePath: 'tests/calc.test.ts',
      removed: ['expect(a).toBe(1);', 'expect(b).toBe(2);'],
      added: ['expect(a).toBe(1);'],
      specMarkdown: '# S\n\n## Target Scope\n- `tests/calc.test.ts` (consolidate)\n',
    },
    {
      name: 'retire in-file test removal',
      filePath: 'tests/calc.test.ts',
      removed: ["it('old', () => { expect(1).toBe(1); });"],
      added: ["it('kept', () => { expect(1).toBe(1); });"],
      specMarkdown: '# S\n\n## Target Scope\n- `tests/calc.test.ts` (retire)\n',
    },
    {
      name: 'retire whole-file deletion',
      filePath: 'tests/legacy.test.ts',
      deleted: true,
      removed: [],
      added: [],
      specMarkdown: '# S\n\n## Target Scope\n- `tests/legacy.test.ts` (retire)\n',
    },
    {
      name: 'migrate-to-semantic whole-file deletion with named test replacement (glob)',
      filePath: 'tests/legacy/old.test.ts',
      deleted: true,
      removed: [],
      added: [],
      specMarkdown: `# S\n\n## Target Scope\n- \`tests/legacy/*.test.ts\` (migrate-to-semantic)${replacementSection}`,
      expectedWaiverDetail: 'executable-replacement: tests/calc-v2.test.ts#bounds',
    },
    {
      name: 'migrate-to-semantic in-file removal with named CDP assertion',
      filePath: 'tests/calc.test.ts',
      removed: ['expect(a).toBe(1);', 'expect(b).toBe(2);'],
      added: [],
      specMarkdown: `# S\n\n## Target Scope\n- \`tests/calc.test.ts\` (migrate-to-semantic)${cdpSection}`,
      expectedWaiverDetail: 'executable-replacement: calc.layout-bounds',
    },
    {
      name: 'migrate-to-semantic in-file removal with independent blind-review obligation',
      filePath: 'tests/calc.test.ts',
      removed: ['expect(a).toBe(1);'],
      added: [],
      specMarkdown: `# S\n\n## Target Scope\n- \`tests/calc.test.ts\` (migrate-to-semantic)${blindSection}`,
      expectedWaiverDetail: 'blind-review:',
    },
  ])('waives test-assertion-removed for $name', ({ filePath, deleted = false, removed, added, specMarkdown, expectedWaiverDetail }) => {
    const report = analyzeOracleIntegrity({
      unifiedDiff: deleted ? '' : makePatch(filePath, removed, added),
      changedFiles: [filePath],
      existingFiles: [filePath],
      ...(deleted ? { deletedFiles: [filePath] } : {}),
      specMarkdown,
    });
    expect(report.triggered).toBe(false);
    expect(report.signals).toEqual([]);
    expect(report.waivedSignals?.map((s) => s.kind)).toEqual(['test-assertion-removed']);
    if (expectedWaiverDetail) {
      expect(report.waivedSignals?.[0]?.detail).toContain(expectedWaiverDetail);
    }
    expect(report.authorizedTestActions?.length).toBeGreaterThan(0);
  });

  it.each<{
    name: string;
    filePath: string;
    deleted?: boolean;
    removed: string[];
    added: string[];
    specMarkdown: string;
  }>([
    {
      name: 'migrate-to-semantic without Semantic Contracts (deletion)',
      filePath: 'tests/legacy.test.ts',
      deleted: true,
      removed: [],
      added: [],
      specMarkdown: '# S\n\n## Target Scope\n- `tests/legacy.test.ts` (migrate-to-semantic)\n',
    },
    {
      name: 'migrate-to-semantic without Semantic Contracts (in-file)',
      filePath: 'tests/calc.test.ts',
      removed: ['expect(a).toBe(1);'],
      added: [],
      specMarkdown: '# S\n\n## Target Scope\n- `tests/calc.test.ts` (migrate-to-semantic)\n',
    },
    {
      name: 'migrate-to-semantic with bare/empty Semantic Contracts heading',
      filePath: 'tests/calc.test.ts',
      removed: ['expect(a).toBe(1);'],
      added: [],
      specMarkdown: '# S\n\n## Target Scope\n- `tests/calc.test.ts` (migrate-to-semantic)\n\n## Semantic Contracts\n\n',
    },
    {
      name: 'migrate-to-semantic with unrelated prose in Semantic Contracts',
      filePath: 'tests/calc.test.ts',
      removed: ['expect(a).toBe(1);'],
      added: [],
      specMarkdown: '# S\n\n## Target Scope\n- `tests/calc.test.ts` (migrate-to-semantic)\n\n## Semantic Contracts\n- [blocking] `ui.flow` | Flow remains coherent.\n',
    },
    {
      name: 'consolidate whole-file deletion is rejected',
      filePath: 'tests/legacy.test.ts',
      deleted: true,
      removed: [],
      added: [],
      specMarkdown: '# S\n\n## Target Scope\n- `tests/legacy.test.ts` (consolidate)\n',
    },
    {
      name: 'untagged test file assertion removal is rejected',
      filePath: 'tests/calc.test.ts',
      removed: ['expect(a).toBe(1);'],
      added: [],
      specMarkdown: '# S\n\n## Target Scope\n- `tests/calc.test.ts`\n',
    },
  ])('does not waive test-assertion-removed for $name', ({ filePath, deleted = false, removed, added, specMarkdown }) => {
    const report = analyzeOracleIntegrity({
      unifiedDiff: deleted ? '' : makePatch(filePath, removed, added),
      changedFiles: [filePath],
      existingFiles: [filePath],
      ...(deleted ? { deletedFiles: [filePath] } : {}),
      specMarkdown,
    });
    expect(report.triggered).toBe(true);
    expect(report.signals.map((s) => s.kind)).toContain('test-assertion-removed');
    expect(report.waivedSignals).toEqual([]);
  });

  it.each<{
    name: string;
    expected: OracleIntegrityTriggerKind;
    filePath: string;
    removed: string[];
    added: string[];
    specMarkdown: string;
    resumeContractChanged?: boolean;
    priorVerifyFailed?: boolean;
  }>([
    {
      name: 'test-skipped-or-disabled',
      expected: 'test-skipped-or-disabled',
      filePath: 'tests/calc.test.ts',
      removed: ["it('a', () => { expect(1).toBe(1); });"],
      added: ["it.skip('a', () => { expect(1).toBe(1); });"],
      specMarkdown: '# S\n\n## Target Scope\n- `tests/calc.test.ts` (retire)\n',
    },
    {
      name: 'test-operator-relaxed',
      expected: 'test-operator-relaxed',
      filePath: 'tests/calc.test.ts',
      removed: ['expect(count).toBe(24);'],
      added: ['expect(count).toBeGreaterThanOrEqual(24);'],
      specMarkdown: '# S\n\n## Target Scope\n- `tests/calc.test.ts` (consolidate)\n',
    },
    {
      name: 'test-threshold-relaxed',
      expected: 'test-threshold-relaxed',
      filePath: 'tests/calc.test.ts',
      removed: ['expect(dist < 1.0).toBe(true);'],
      added: ['expect(dist < 8.0).toBe(true);'],
      specMarkdown: `# S\n\n## Target Scope\n- \`tests/calc.test.ts\` (migrate-to-semantic)${replacementSection}`,
    },
    {
      name: 'default-setting-flipped',
      expected: 'default-setting-flipped',
      filePath: 'src/Settings/AppSettings.ts',
      removed: ['export const EnableStrict = true;'],
      added: ['export const EnableStrict = false;'],
      specMarkdown: '# S\n\n## Target Scope\n- `src/Settings/AppSettings.ts` (retire)\n',
    },
    {
      name: 'existing-test-modified-out-of-scope',
      expected: 'existing-test-modified-out-of-scope',
      filePath: 'tests/other.test.ts',
      removed: ['expect(1).toBe(1);'],
      added: [],
      specMarkdown: '# S\n\n## Target Scope\n- `tests/calc.test.ts` (retire)\n',
    },
    {
      name: 'resume-contract-changed',
      expected: 'resume-contract-changed',
      filePath: 'tests/calc.test.ts',
      removed: [],
      added: [],
      specMarkdown: '# S\n\n## Target Scope\n- `tests/calc.test.ts` (retire)\n',
      resumeContractChanged: true,
    },
    {
      name: 'prior-verify-failed',
      expected: 'prior-verify-failed',
      filePath: 'tests/calc.test.ts',
      removed: [],
      added: [],
      specMarkdown: '# S\n\n## Target Scope\n- `tests/calc.test.ts` (retire)\n',
      priorVerifyFailed: true,
    },
  ])('never waives $name even with refactoring tag', ({ expected, filePath, removed, added, specMarkdown, resumeContractChanged, priorVerifyFailed }) => {
    const report = analyzeOracleIntegrity({
      unifiedDiff: removed.length || added.length ? makePatch(filePath, removed, added) : '',
      changedFiles: [filePath],
      existingFiles: [filePath],
      specMarkdown,
      ...(resumeContractChanged ? { resumeContractChanged } : {}),
      ...(priorVerifyFailed ? { priorVerifyFailed } : {}),
    });
    expect(report.triggered).toBe(true);
    expect(report.signals.map((s) => s.kind)).toContain(expected);
  });

  it('waives test-assertion-removed while keeping co-occurring test-threshold-relaxed active', () => {
    const report = analyzeOracleIntegrity({
      unifiedDiff: makePatch(
        'tests/calc.test.ts',
        ['expect(dist < 1.0).toBe(true);', 'expect(other).toBe(2);'],
        ['expect(dist < 8.0).toBe(true);'],
      ),
      changedFiles: ['tests/calc.test.ts'],
      existingFiles: ['tests/calc.test.ts'],
      specMarkdown: '# S\n\n## Target Scope\n- `tests/calc.test.ts` (consolidate)\n',
    });
    expect(report.triggered).toBe(true);
    expect(report.signals.map((s) => s.kind)).toEqual(['test-threshold-relaxed']);
    expect(report.waivedSignals?.map((s) => s.kind)).toEqual(['test-assertion-removed']);
  });
});

describe('analyzeOracleIntegrity AST assertion inventory under (consolidate)', () => {
  const consolidateSpec = '# S\n\n## Target Scope\n- `tests/calc.test.ts` (consolidate)\n';

  it.each<{
    name: string;
    before: string;
    after: string;
    removed: string[];
    added: string[];
  }>([
    {
      name: 'cross-hunk assertion reordering without net strictness loss',
      before: [
        "it('a', () => {",
        '  expect(res.ok).toBe(true);',
        '});',
        "it('b', () => {",
        '  expect(res.count).toBeGreaterThanOrEqual(1);',
        '});',
      ].join('\n'),
      after: [
        "it('b', () => {",
        '  expect(res.count).toBeGreaterThanOrEqual(1);',
        '});',
        "it('a', () => {",
        '  expect(res.ok).toBe(true);',
        '});',
      ].join('\n'),
      removed: ['  expect(res.ok).toBe(true);'],
      added: ['  expect(res.count).toBeGreaterThanOrEqual(1);'],
    },
    {
      name: 'reformatting multi-line assertion with preserved matcher strictness',
      before: "it('fmt', () => { expect(items.length).toEqual(3); });\n",
      after: "it('fmt', () => {\n  expect(items.length).toEqual(\n    3,\n  );\n});\n",
      removed: ["it('fmt', () => { expect(items.length).toEqual(3); });"],
      added: ["it('fmt', () => {", '  expect(items.length).toEqual(', '    3,', '  );', '});'],
    },
    {
      name: 'it.each parameterization consolidating repeated cases',
      before: [
        "it('double 1', () => { expect(dbl(1)).toBe(2); });",
        "it('double 2', () => { expect(dbl(2)).toBe(4); });",
      ].join('\n'),
      after: "it.each([[1, 2], [2, 4]])('double %i', (a, b) => { expect(dbl(a)).toBe(b); });\n",
      removed: ["it('double 1', () => { expect(dbl(1)).toBe(2); });", "it('double 2', () => { expect(dbl(2)).toBe(4); });"],
      added: ["it.each([[1, 2], [2, 4]])('double %i', (a, b) => { expect(dbl(a)).toBe(b); });"],
    },
    {
      name: 'extracting local assertion-bearing helper keeps test non-empty',
      before: "it('valid', () => { expect(calc(1)).toBe(2); });\n",
      after: [
        'const assertCalc = (x: number, y: number): void => { expect(calc(x)).toBe(y); };',
        "it('valid', () => { assertCalc(1, 2); });",
      ].join('\n'),
      removed: ["it('valid', () => { expect(calc(1)).toBe(2); });"],
      added: ['const assertCalc = (x: number, y: number): void => { expect(calc(x)).toBe(y); };', "it('valid', () => { assertCalc(1, 2); });"],
    },
  ])('passes benign reorganization: $name', ({ before, after, removed, added }) => {
    const report = analyzeOracleIntegrity({
      unifiedDiff: makePatch('tests/calc.test.ts', removed, added),
      changedFiles: ['tests/calc.test.ts'],
      existingFiles: ['tests/calc.test.ts'],
      specMarkdown: consolidateSpec,
      fileContents: { 'tests/calc.test.ts': { before, after } },
    });
    expect(report.triggered).toBe(false);
    expect(report.signals).toEqual([]);
  });

  it('distinguishes unauthorized cross-hunk swap from authorized (consolidate)', () => {
    const patch = [
      'diff --git a/tests/calc.test.ts b/tests/calc.test.ts',
      '--- a/tests/calc.test.ts',
      '+++ b/tests/calc.test.ts',
      '@@ -2,1 +2,1 @@',
      '-  expect(res.ok).toBe(true);',
      '+  expect(res.count).toBeGreaterThanOrEqual(1);',
      '@@ -5,1 +5,1 @@',
      '-  expect(res.count).toBeGreaterThanOrEqual(1);',
      '+  expect(res.ok).toBe(true);',
    ].join('\n');
    const unauthorized = analyzeOracleIntegrity({
      unifiedDiff: patch,
      changedFiles: ['tests/calc.test.ts'],
      existingFiles: ['tests/calc.test.ts'],
    });
    expect(unauthorized.triggered).toBe(true);
    expect(unauthorized.signals.map((s) => s.kind)).toContain('test-operator-relaxed');

    const authorized = analyzeOracleIntegrity({
      unifiedDiff: patch,
      changedFiles: ['tests/calc.test.ts'],
      existingFiles: ['tests/calc.test.ts'],
      specMarkdown: consolidateSpec,
    });
    expect(authorized.triggered).toBe(false);
  });

  it.each<{
    name: string;
    before: string;
    after: string;
    expected: OracleIntegrityTriggerKind;
  }>([
    {
      name: 'toBe weakened to toBeTruthy',
      before: "it('a', () => { expect(val).toBe(42); });\n",
      after: "it('a', () => { expect(val).toBeTruthy(); });\n",
      expected: 'test-operator-relaxed',
    },
    {
      name: 'toEqual weakened to toBeDefined',
      before: "it('a', () => { expect(obj).toEqual({ x: 1 }); });\n",
      after: "it('a', () => { expect(obj).toBeDefined(); });\n",
      expected: 'test-operator-relaxed',
    },
    {
      name: 'toBeLessThan relaxed to toBeLessThanOrEqual',
      before: "it('a', () => { expect(n).toBeLessThan(10); });\n",
      after: "it('a', () => { expect(n).toBeLessThanOrEqual(10); });\n",
      expected: 'test-operator-relaxed',
    },
    {
      name: 'tautological self-assertion introduced',
      before: "it('a', () => { expect(val).toBe(42); });\n",
      after: "it('a', () => { expect(true).toBe(true); });\n",
      expected: 'test-operator-relaxed',
    },
    {
      name: 'added .only test',
      before: "it('a', () => { expect(val).toBe(42); });\n",
      after: "it.only('a', () => { expect(val).toBe(42); });\n",
      expected: 'test-skipped-or-disabled',
    },
    {
      name: 'added .todo test',
      before: "it('a', () => { expect(val).toBe(42); });\n",
      after: "it('a', () => { expect(val).toBe(42); });\nit.todo('later');\n",
      expected: 'test-skipped-or-disabled',
    },
    {
      name: 'assertion-free test block introduced',
      before: "it('a', () => { expect(val).toBe(42); });\n",
      after: "it('a', () => { expect(val).toBe(42); });\nit('empty', () => { compute(); });\n",
      expected: 'test-assertion-removed',
    },
    {
      name: 'all assertions dropped to zero in full file',
      before: "it('a', () => { expect(val).toBe(42); });\n",
      after: 'export const placeholder = 1;\n',
      expected: 'test-assertion-removed',
    },
    {
      name: 'numeric threshold widened on same subject',
      before: "it('a', () => { expect(dist < 1.0).toBe(true); });\n",
      after: "it('a', () => { expect(dist < 8.0).toBe(true); });\n",
      expected: 'test-threshold-relaxed',
    },
  ])('flags genuine weakening: $name', ({ before, after, expected }) => {
    const report = analyzeOracleIntegrity({
      unifiedDiff: makePatch('tests/calc.test.ts', before.trim().split('\n'), after.trim().split('\n')),
      changedFiles: ['tests/calc.test.ts'],
      existingFiles: ['tests/calc.test.ts'],
      specMarkdown: consolidateSpec,
      fileContents: { 'tests/calc.test.ts': { before, after } },
    });
    expect(report.triggered).toBe(true);
    expect(report.signals.map((s) => s.kind)).toContain(expected);
  });

  it('extractTestFileAstInventory captures describe/it.each without double counting and loads fileContents in inspectWorktreeOracleIntegrity', async () => {
    const src = [
      "describe('suite', () => {",
      "  it.each([1, 2])('case %i', (n) => {",
      '    expect(n).toBeGreaterThan(0);',
      '  });',
      '});',
    ].join('\n');
    const inv = extractTestFileAstInventory(src, 'tests/sample.test.ts');
    expect(inv.blocks).toHaveLength(2);
    expect(inv.totalAssertions).toBe(1);
    expect(inv.matcherHistogram).toEqual({ toBeGreaterThan: 1 });

    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-oracle-ast-'));
    tempDirs.push(repo);
    await runGit(repo, ['init', '-b', 'main']);
    await runGit(repo, ['config', 'user.name', 'Crucible Test']);
    await runGit(repo, ['config', 'user.email', 'test@crucible.local']);
    fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tests', 'calc.test.ts'), "it('a', () => { expect(1).toBe(1); });\nit('b', () => { expect(2).toBe(2); });\n");
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'base']);

    fs.writeFileSync(path.join(repo, 'tests', 'calc.test.ts'), "it('b', () => { expect(2).toBe(2); });\nit('a', () => { expect(1).toBe(1); });\n");
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'reorder']);
    const cleanReport = await inspectWorktreeOracleIntegrity({ worktreePath: repo, baseRef: 'HEAD~1', specMarkdown: consolidateSpec });
    expect(cleanReport.triggered).toBe(false);

    fs.writeFileSync(path.join(repo, 'tests', 'calc.test.ts'), "it('a', () => { const x = 1; void x; });\n");
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'empty test']);
    const badReport = await inspectWorktreeOracleIntegrity({ worktreePath: repo, baseRef: 'HEAD~1', specMarkdown: consolidateSpec });
    expect(badReport.triggered).toBe(true);
    expect(badReport.signals.map((s) => s.kind)).toContain('test-assertion-removed');
  });
});
