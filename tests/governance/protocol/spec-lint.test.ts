import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, VALUE_FLAGS } from '../../../src/cli.js';
import {
  auditSpecFile,
  diagnosePreSpecTargets,
  formatSpecLintCli,
  lintSpecMarkdown,
} from '../../../src/governance/protocol/spec-lint.js';
import type { CrucibleConfig, TaskKind } from '../../../src/types.js';
import { runGit } from '../../../src/execution/worktree/git-client.js';
import { buildConsultationPrompt, createSession } from '../../../vscode-extension/src/chat/chat-store.js';
import { cleanupTempDirs, createCachedGitRepoFactory } from '../../helpers/git-repo-fixture.js';

const tempDirs: string[] = [];

function mkTempRepo(files: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-spec-lint-'));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

async function execCli(argv: string[]) {
  let out = '';
  let err = '';
  const code = await runCli(argv, {
    writeOut: (t) => { out += t; },
    writeErr: (t) => { err += t; },
  });
  return { code, out, err };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('lintSpecMarkdown & auditSpecFile', () => {
  it('recognizes the Purpose heading emitted by WorkOrder projection', () => {
    const markdown = '## Purpose\nUpdate core.\n## Target Scope\n- src/core.ts\n## Acceptance Criteria\n- Verified.';
    const result = lintSpecMarkdown({ repoRoot: mkTempRepo(), markdown, specPath: '.crucible-runtime/work-orders/grid.md' });
    expect(result.errors.map(e => e.code)).not.toContain('MISSING_SECTION');
  });

  it('passes cleanly on a well-formed spec and ignores legacy Goal headers', () => {
    const repo = mkTempRepo({
      'src/core.ts': 'export const c = 1;\n',
      'tests/core.test.ts': 'export {};\n',
      'docs/ontology/core.md': '# Ontology: Core\n- **Status:** active\n- **AppliesTo:** src/core.ts\n## Invariants\n- [blocking] `CORE_INV_1` | Deterministic core.\n',
      'specs/clean-spec.md': [
        '# Specification: clean-spec',
        '- **Complexity:** simple',
        '- **Kind:** build',
        '- **Goal:** legacy-goal-ignored',
        '',
        '## Goal',
        'Update `core` while preserving `CORE_INV_1`.',
        '',
        '## Target Scope',
        '- `src/core.ts`',
        '- `tests/core.test.ts`',
        '',
        '## Acceptance Criteria',
        '- Verified.',
      ].join('\n'),
    });

    const lint = auditSpecFile({ repoRoot: repo, slugOrPath: 'clean-spec' });
    expect(lint.passed).toBe(true);
    expect(lint.errors).toEqual([]);
    expect(lint.warnings).toEqual([]);
    expect(lint.boundDomains).toEqual(['core']);
    expect(lint.blockingInvariantCount).toBe(1);
    expect(lint.parsedComplexity).toBe('simple');
    expect(lint.parsedTaskKind).toBe('build');
    expect(formatSpecLintCli(lint)).toContain('PASS (0 error(s), 0 warning(s))');

    const byPath = auditSpecFile({ repoRoot: repo, slugOrPath: 'specs/clean-spec.md' });
    expect(byPath.passed).toBe(true);
  });

  it.each([
    {
      name: 'missing required sections & empty scope',
      md: '# Spec: x\n- **Complexity:** simple\n## Notes\nJust notes.\n',
      errCodes: ['MISSING_SECTION', 'MISSING_SECTION', 'MISSING_SECTION', 'EMPTY_TARGET_SCOPE'],
      warnCodes: [] as string[],
      passed: false,
    },
    {
      name: 'invalid complexity, invalid task kind, pinned model',
      md: [
        '# Spec: bad-meta',
        '- **Complexity:** extreme',
        '- **Task Kind:** magic',
        '- **Model:** gpt-99',
        '## Goal',
        'Do thing.',
        '## Target Scope',
        '- `src/a.ts` (new)',
        '## Acceptance Criteria',
        '- Done.',
      ].join('\n'),
      errCodes: ['INVALID_COMPLEXITY', 'INVALID_TASK_KIND'],
      warnCodes: ['PINNED_MODEL', 'MISSING_TARGET_SYMBOLS', 'MISSING_RELATED_TESTS'],
      passed: false,
    },
    {
      name: 'scope conflict between Target Scope and Out of Scope',
      md: [
        '# Spec: conflict',
        '- **Complexity:** standard',
        '## Goal',
        'Do thing.',
        '## Target Scope',
        '- `src/a.ts` (new)',
        '- **Out of Scope:**',
        '  - Do **NOT** modify `src/a.ts`',
        '## Acceptance Criteria',
        '- Done.',
      ].join('\n'),
      errCodes: ['SCOPE_CONFLICT'],
      warnCodes: ['MISSING_TARGET_SYMBOLS', 'MISSING_RELATED_TESTS'],
      passed: false,
    },
    {
      name: 'warnings for >5 core files, missing file without (new), TODO outside fence, missing complexity, unreferenced ontology invariant',
      md: [
        '# Spec: warn-heavy',
        '## Goal',
        'TODO fill summary.',
        '```md',
        'TODO inside code fence should be ignored',
        '```',
        '## Target Scope',
        '- `src/f1.ts` (new)',
        '- `src/f2.ts` (new)',
        '- `src/f3.ts` (new)',
        '- `src/f4.ts` (new)',
        '- `src/f5.ts` (new)',
        '- `src/f6.ts`',
        '## Acceptance Criteria',
        '- Done.',
      ].join('\n'),
      errCodes: [] as string[],
      warnCodes: [
        'UNRESOLVED_PLACEHOLDER',
        'MISSING_COMPLEXITY',
        'CORE_FILE_LIMIT_EXCEEDED',
        'MISSING_TARGET_SYMBOLS',
        'MISSING_RELATED_TESTS',
        'MISSING_TARGET_FILE',
        'UNREFERENCED_BLOCKING_INVARIANTS',
      ],
      passed: true,
    },
  ])('detects $name', ({ md, errCodes, warnCodes, passed }) => {
    const repo = mkTempRepo({
      'docs/ontology/f6.md': '# Ontology: F6\n- **Status:** active\n- **AppliesTo:** src/f6.ts\n## Invariants\n- [blocking] `F6_INV_1` | Keep F6 safe.\n',
    });
    const res = lintSpecMarkdown({ repoRoot: repo, markdown: md, specPath: 'specs/test.md' });
    expect(res.passed).toBe(passed);
    expect(res.errors.map((e) => e.code)).toEqual(errCodes);
    expect(res.warnings.map((w) => w.code)).toEqual(warnCodes);
  });

  it.each([
    {
      name: 'emits both advisory warnings when symbols and test files are omitted',
      scope: ['- `src/a.ts` (new)'],
      body: 'Update logic using `npm run typecheck` in `standard` mode (`--dry-run`, `my-slug`).',
      expectedWarnings: ['MISSING_TARGET_SYMBOLS', 'MISSING_RELATED_TESTS'],
    },
    {
      name: 'omits MISSING_TARGET_SYMBOLS when backticked symbol is present',
      scope: ['- `src/a.ts` (new)'],
      body: 'Update `lintSpecMarkdown` cleanly.',
      expectedWarnings: ['MISSING_RELATED_TESTS'],
    },
    {
      name: 'omits MISSING_RELATED_TESTS when test file is in Target Scope',
      scope: ['- `src/a.ts` (new)', '- `tests/a.test.ts` (new)'],
      body: 'Update logic without symbol.',
      expectedWarnings: ['MISSING_TARGET_SYMBOLS'],
    },
    {
      name: 'omits both warnings when symbols and test files are present',
      scope: ['- `src/a.ts` (new)', '- `tests/a.test.ts` (new)'],
      body: 'Update `buildForgeContextPack` cleanly.',
      expectedWarnings: [] as string[],
    },
    {
      name: 'skips symbol and test warnings when no core files are listed',
      scope: ['- `tests/a.test.ts` (new)'],
      body: 'Add test coverage only.',
      expectedWarnings: [] as string[],
    },
  ])('advisory handoff checks: $name', ({ scope, body, expectedWarnings }) => {
    const repo = mkTempRepo();
    const md = [
      '# Spec: handoff-check',
      '- **Complexity:** simple',
      '## Goal',
      body,
      '## Target Scope',
      ...scope,
      '## Acceptance Criteria',
      '- Verified.',
    ].join('\n');
    const res = lintSpecMarkdown({ repoRoot: repo, markdown: md, specPath: 'specs/handoff-check.md' });
    expect(res.passed).toBe(true);
    expect(res.errors).toEqual([]);
    expect(res.warnings.every((w) => w.severity === 'warning')).toBe(true);
    expect(res.warnings.map((w) => w.code)).toEqual(expectedWarnings);
  });

  it('flags missing test files as blocking errors, respects multi-mention (new) markers, and checks guardrails', () => {
    const repo = mkTempRepo({
      'src/a.ts': 'export const a = 1;\n',
      'tests/real.test.ts': 'export {};\n',
    });

    const missingMd = [
      '# Spec: missing-tests',
      '- **Complexity:** simple',
      '## Goal',
      'Update `lintSpecMarkdown` and mention `tests/body-missing.test.ts`.',
      '## Target Scope',
      '- `src/a.ts`',
      '- `tests/real.test.ts`',
      '- `tests/scope-missing.test.ts`',
      '- `tests/multi-new.test.ts`',
      '- `tests/jp-new.test.ts` (新規)',
      '- `tests/glob-*.test.ts`',
      '## Related Test Files',
      '- `tests/related-missing.test.ts`',
      '- `tests/multi-new.test.ts` (new test)',
      '- Run `foo.test.ts` prose shorthand cleanly.',
      '## Constraints',
      '- Do not modify unrelated modules.',
      '## Acceptance Criteria',
      '- Verified.',
    ].join('\n');
    const missingRes = lintSpecMarkdown({ repoRoot: repo, markdown: missingMd, specPath: 'specs/missing-tests.md' });
    expect(missingRes.passed).toBe(false);
    expect(missingRes.existingTestLocked).toBe(false);
    expect(missingRes.errors.map((e) => ({ code: e.code, hasLine: typeof e.line === 'number', msg: e.message }))).toEqual([
      { code: 'MISSING_TEST_FILE', hasLine: true, msg: 'Referenced test file "tests/scope-missing.test.ts" does not exist on disk and is not marked "(new)".' },
      { code: 'MISSING_TEST_FILE', hasLine: true, msg: 'Referenced test file "tests/body-missing.test.ts" does not exist on disk and is not marked "(new)".' },
      { code: 'MISSING_TEST_FILE', hasLine: true, msg: 'Referenced test file "tests/related-missing.test.ts" does not exist on disk and is not marked "(new)".' },
    ]);
    expect(missingRes.warnings.map((w) => w.code)).toEqual(['UNPARSED_FORBIDDEN_GUARDRAIL']);
    expect(missingRes.warnings.some((w) => w.code === 'MISSING_TARGET_FILE')).toBe(false);
    expect(formatSpecLintCli(missingRes)).not.toContain('Existing test lock: active');

    const lockedMd = [
      '# Spec: locked-tests',
      '- **Complexity:** simple',
      '## Goal',
      'Update `lintSpecMarkdown`.',
      '## Target Scope',
      '- `src/a.ts`',
      '- `tests/real.test.ts`',
      '## Constraints',
      '- Keep all existing test files intact.',
      '## Acceptance Criteria',
      '- Verified.',
    ].join('\n');
    const lockedRes = lintSpecMarkdown({ repoRoot: repo, markdown: lockedMd, specPath: 'specs/locked-tests.md' });
    expect(lockedRes.passed).toBe(true);
    expect(lockedRes.existingTestLocked).toBe(true);
    expect(lockedRes.warnings).toEqual([]);
    expect(formatSpecLintCli(lockedRes)).toContain(' | Existing test lock: active');
  });

  it.each([
    {
      name: 'warns for ontology path when docs/ontology exists',
      files: { 'src/a.ts': 'export const a = 1;\n', 'docs/ontology/core-harness.md': '# Ontology: Core\n- **Status:** active\n' },
      scope: ['- `src/a.ts`', '- `docs/ontology/core-harness.md`'],
      config: undefined as CrucibleConfig | undefined,
      expectWarn: true,
    },
    {
      name: 'warns for rubric glob when docs/rubrics exists',
      files: { 'src/a.ts': 'export const a = 1;\n', 'docs/rubrics/ui.md': '# Rubric: UI\n' },
      scope: ['- `src/a.ts`', '- `docs/rubrics/**`'],
      config: undefined as CrucibleConfig | undefined,
      expectWarn: true,
    },
    {
      name: 'warns for configured e2e.protectedPaths',
      files: { 'src/a.ts': 'export const a = 1;\n', 'tests/e2e/contract.test.ts': 'export {};\n' },
      scope: ['- `src/a.ts`', '- `tests/e2e/contract.test.ts`'],
      config: { e2e: { protectedPaths: ['tests/e2e/**'] } } as CrucibleConfig,
      expectWarn: true,
    },
    {
      name: 'warns for governance path in Target Scope',
      files: { 'src/a.ts': 'export const a = 1;\n', 'docs/trials/t1.json': '{}\n' },
      scope: ['- `src/a.ts`', '- `docs/trials/t1.json`'],
      config: undefined as CrucibleConfig | undefined,
      expectWarn: true,
    },
    {
      name: 'does not warn for normal src and test paths even when protected dirs exist',
      files: {
        'src/a.ts': 'export const a = 1;\n',
        'tests/a.test.ts': 'export {};\n',
        'docs/ontology/core-harness.md': '# Ontology: Core\n- **Status:** active\n',
        'docs/rubrics/ui.md': '# Rubric: UI\n',
        'docs/trials/t1.json': '{}\n',
      },
      scope: ['- `src/a.ts`', '- `tests/a.test.ts`'],
      config: { e2e: { protectedPaths: ['tests/e2e/**'] } } as CrucibleConfig,
      expectWarn: false,
    },
  ])('PROTECTED_TARGET_SCOPE check: $name', ({ files, scope, config, expectWarn }) => {
    const repo = mkTempRepo(files);
    const md = [
      '# Spec: protected-scope-check',
      '- **Complexity:** simple',
      '## Goal',
      'Update `lintSpecMarkdown`.',
      '## Target Scope',
      ...scope,
      '## Acceptance Criteria',
      '- Verified.',
    ].join('\n');
    const res = lintSpecMarkdown({ repoRoot: repo, markdown: md, specPath: 'specs/protected-scope-check.md', ...(config ? { config } : {}) });
    const protWarnings = res.warnings.filter((w) => w.code === 'PROTECTED_TARGET_SCOPE');
    if (expectWarn) {
      expect(protWarnings).toHaveLength(1);
      expect(protWarnings[0]!.message).toContain('outside Forge');
      expect(typeof protWarnings[0]!.line).toBe('number');
    } else {
      expect(protWarnings).toEqual([]);
    }
  });

  it.each([
    {
      name: 'errors with MIGRATE_WITHOUT_SEMANTIC_CONTRACTS when migrate-to-semantic lacks ## Semantic Contracts',
      scope: ['- `src/a.ts`', '- `tests/a.test.ts` (migrate-to-semantic)'],
      extraSections: [] as string[],
      expectedErrors: ['MIGRATE_WITHOUT_SEMANTIC_CONTRACTS'],
      expectedWarnings: [] as string[],
      expectLine: true,
    },
    {
      name: 'passes when migrate-to-semantic declares named executable test replacement',
      scope: ['- `src/a.ts`', '- `tests/a.test.ts` (migrate-to-semantic)'],
      extraSections: ['## Semantic Contracts', '- Replacement coverage: `tests/b.test.ts#bounds`'],
      expectedErrors: [] as string[],
      expectedWarnings: [] as string[],
      expectLine: false,
    },
    {
      name: 'allows consolidate and retire without ## Semantic Contracts',
      scope: ['- `src/a.ts`', '- `tests/a.test.ts` (consolidate)', '- `tests/b.test.ts` (retire)'],
      extraSections: [] as string[],
      expectedErrors: [] as string[],
      expectedWarnings: [] as string[],
      expectLine: false,
    },
    {
      name: 'warns with TEST_REFACTOR_LOCK_CONFLICT when refactoring directive coexists with existing-test lock',
      scope: ['- `src/a.ts`', '- `tests/a.test.ts` (consolidate)'],
      extraSections: ['## Constraints', '- Keep all existing test files intact.'],
      expectedErrors: [] as string[],
      expectedWarnings: ['TEST_REFACTOR_LOCK_CONFLICT'],
      expectLine: true,
    },
    {
      name: 'reports both MIGRATE_WITHOUT_SEMANTIC_CONTRACTS and TEST_REFACTOR_LOCK_CONFLICT',
      scope: ['- `src/a.ts`', '- `tests/a.test.ts` (migrate-to-semantic)'],
      extraSections: ['## Constraints', '- Keep all existing test files intact.'],
      expectedErrors: ['MIGRATE_WITHOUT_SEMANTIC_CONTRACTS'],
      expectedWarnings: ['TEST_REFACTOR_LOCK_CONFLICT'],
      expectLine: true,
    },
  ])('two-layer test-refactoring lint check: $name', ({ scope, extraSections, expectedErrors, expectedWarnings, expectLine }) => {
    const repo = mkTempRepo({
      'src/a.ts': 'export const a = 1;\n',
      'tests/a.test.ts': 'export {};\n',
      'tests/b.test.ts': 'export {};\n',
    });
    const md = [
      '# Spec: refactor-lint',
      '- **Complexity:** simple',
      '## Goal',
      'Update `lintSpecMarkdown` behavior.',
      '## Target Scope',
      ...scope,
      ...extraSections,
      '## Acceptance Criteria',
      '- Verified.',
    ].join('\n');
    const res = lintSpecMarkdown({ repoRoot: repo, markdown: md, specPath: 'specs/refactor-lint.md' });
    expect(res.errors.map((e) => e.code)).toEqual(expectedErrors);
    expect(res.warnings.map((w) => w.code)).toEqual(expectedWarnings);
    expect(res.passed).toBe(expectedErrors.length === 0);
    if (expectLine) {
      for (const issue of [...res.errors, ...res.warnings]) {
        expect(typeof issue.line).toBe('number');
      }
    }
  });
});

describe('spec lint programmatic API and retired CLI guard', () => {
  it('audits specs via auditSpecFile/formatSpecLintCli and rejects retired crucible spec CLI', async () => {
    expect(VALUE_FLAGS).not.toContain('--goal');
    expect(VALUE_FLAGS).not.toContain('--out-of-scope');
    expect(VALUE_FLAGS).not.toContain('--criteria');
    expect(VALUE_FLAGS).toContain('--summary');

    const repo = mkTempRepo({
      'src/mod.ts': 'export const x = 1;\n',
      'tests/mod.test.ts': 'export {};\n',
      'specs/cli-demo.md': [
        '# Specification: cli-demo',
        '- **Complexity:** simple',
        '## Goal',
        'Update `x` cleanly.',
        '## Target Scope',
        '- `src/mod.ts`',
        '- `tests/mod.test.ts`',
        '## Acceptance Criteria',
        '- Verified.',
      ].join('\n'),
    });

    const lintOk = auditSpecFile({ repoRoot: repo, slugOrPath: 'cli-demo' });
    expect(lintOk.passed).toBe(true);

    fs.writeFileSync(path.join(repo, 'specs', 'broken.md'), '# Broken\n## Goal\nOnly goal.\n', 'utf8');
    const lintFail = auditSpecFile({ repoRoot: repo, slugOrPath: 'specs/broken.md' });
    expect(lintFail.passed).toBe(false);
    expect(formatSpecLintCli(lintFail)).toContain('FAIL');

    await expect(execCli(['spec', 'lint', 'cli-demo', '--repo', repo])).rejects.toThrow(/Unknown command: spec/);
  });
});

describe('pre-spec structural and hotspot diagnostics', () => {
  const specGitFactory = createCachedGitRepoFactory({
    prefix: 'crucible-spec-drift-',
    userName: 'Spec Tester',
    userEmail: 'spec@crucible.local',
    populate: (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'types.ts'), 'export type Base = string;\n', 'utf8');
      fs.writeFileSync(path.join(dir, 'src', 'leaf.ts'), 'export const leaf = 1;\n', 'utf8');
      fs.writeFileSync(path.join(dir, 'tests', 'leaf.test.ts'), 'export {};\n', 'utf8');
    },
  });

  it('surfaces HOTSPOT_TARGET_FILE before target lock-in and stays quiet on clean leaf targets', () => {
    const repo = mkTempRepo({
      'src/types.ts': 'export type X = number;\n',
      'src/custom-hub.ts': 'export const hub = 1;\n',
      'src/leaf.ts': 'export const leaf = 1;\n',
      'tests/leaf.test.ts': 'export {};\n',
    });
    const cfg = { structureChecks: { hubFiles: ['src/custom-hub.ts'] } } as CrucibleConfig;

    expect(diagnosePreSpecTargets({ repoRoot: repo, files: ['src/leaf.ts'], config: cfg }).diagnostics).toEqual([]);

    const hubDiag = diagnosePreSpecTargets({ repoRoot: repo, files: ['src/types.ts', 'src/custom-hub.ts'], config: cfg });
    expect(hubDiag.hotspotTargets).toEqual(['src/custom-hub.ts', 'src/types.ts']);
    expect(hubDiag.diagnostics.map((d) => d.code)).toEqual(['HOTSPOT_TARGET_FILE', 'HOTSPOT_TARGET_FILE']);

    const lint = lintSpecMarkdown({
      repoRoot: repo,
      specPath: 'specs/touch-hub.md',
      config: cfg,
      markdown: [
        '# Specification: touch-hub',
        '- **Complexity:** simple',
        '## Goal',
        'Update `X`.',
        '## Target Scope',
        '- `src/types.ts`',
        '## Acceptance Criteria',
        '- Done.',
      ].join('\n'),
    });
    expect(lint.warnings.some((w) => w.code === 'HOTSPOT_TARGET_FILE' && typeof w.line === 'number')).toBe(true);
  });

  it('emits HIGH_CHURN_TARGET_FILE and ACTIVE_DRIFT_WARNING from Git accept history and suppresses drift warning for consolidate tasks', async () => {
    const repo = await specGitFactory.cloneRepo();
    tempDirs.push(repo);

    for (let i = 1; i <= 3; i += 1) {
      const prev = fs.readFileSync(path.join(repo, 'src', 'types.ts'), 'utf8');
      fs.writeFileSync(path.join(repo, 'src', 'types.ts'), `${prev}export const t${i} = ${i};\n`, 'utf8');
      await runGit(repo, ['add', 'src/types.ts']);
      await runGit(repo, ['commit', '-m', `crucible: accept churn-${i}`]);
    }

    const additiveLint = lintSpecMarkdown({
      repoRoot: repo,
      specPath: 'specs/add-to-hub.md',
      markdown: [
        '# Spec: add-to-hub',
        '- **Complexity:** standard',
        '- **Kind:** refine',
        '## Goal',
        'Update `Base`.',
        '## Target Scope',
        '- `src/types.ts`',
        '## Acceptance Criteria',
        '- Verified.',
      ].join('\n'),
    });
    expect(additiveLint.warnings.map((w) => w.code)).toEqual(
      expect.arrayContaining(['HOTSPOT_TARGET_FILE', 'HIGH_CHURN_TARGET_FILE', 'ACTIVE_DRIFT_WARNING']),
    );

    const consolidateLint = lintSpecMarkdown({
      repoRoot: repo,
      specPath: 'specs/retire-hub.md',
      markdown: [
        '# Spec: retire-hub',
        '- **Complexity:** standard',
        '- **Kind:** consolidate',
        '## Goal',
        'Consolidate `Base` types.',
        '## Target Scope',
        '- `src/leaf.ts`',
        '- `tests/leaf.test.ts`',
        '## Acceptance Criteria',
        '- Verified.',
      ].join('\n'),
    });
    expect(consolidateLint.warnings.some((w) => w.code === 'ACTIVE_DRIFT_WARNING')).toBe(false);

    cleanupTempDirs([repo]);
  });

  it('detects oversized non-test targets in diagnosePreSpecTargets without duplicating hotspots', () => {
    const lines = (n: number): string => `${Array.from({ length: n }, (_, i) => `export const v${i} = ${i};`).join('\n')}\n`;
    const repo = mkTempRepo({
      'src/big.ts': lines(1200),
      'src/under.ts': lines(1199),
      'src/types.ts': lines(1205),
      'src/custom-big.ts': lines(10),
      'tests/big.test.ts': lines(1250),
    });

    const defDiag = diagnosePreSpecTargets({
      repoRoot: repo,
      files: ['src/big.ts', 'src/under.ts', 'src/types.ts', 'tests/big.test.ts'],
    });
    expect(defDiag.hotspotTargets).toEqual(['src/big.ts', 'src/types.ts']);
    expect(defDiag.diagnostics.filter((d) => d.code === 'HOTSPOT_TARGET_FILE')).toHaveLength(2);
    expect(defDiag.diagnostics.find((d) => d.filePath === 'src/big.ts')?.message).toContain('1200 lines >= 1200');

    const customCfg = { structureChecks: { hubLineThreshold: 10 } } as CrucibleConfig;
    const customDiag = diagnosePreSpecTargets({
      repoRoot: repo,
      files: ['src/custom-big.ts', 'src/types.ts'],
      config: customCfg,
    });
    expect(customDiag.hotspotTargets).toEqual(['src/custom-big.ts', 'src/types.ts']);
    expect(customDiag.diagnostics.find((d) => d.filePath === 'src/custom-big.ts')?.message).toContain('10 lines >= 10');
  });

  it.each([
    {
      name: 'warns for default hub without (new) extraction file',
      targetScope: ['- `src/types.ts`', '- `tests/types.test.ts`'],
      taskKind: undefined as TaskKind | undefined,
      expectWarn: true,
      expectedHub: 'src/types.ts',
    },
    {
      name: 'warns for oversized file even when a (new) test file is listed',
      targetScope: ['- `src/oversized.ts`', '- `tests/oversized-extra.test.ts` (new)'],
      taskKind: 'refine' as TaskKind,
      expectWarn: true,
      expectedHub: 'src/oversized.ts',
    },
    {
      name: 'warns when only the existing hub itself is annotated (new)',
      targetScope: ['- `src/types.ts` (new)', '- `tests/types.test.ts`'],
      taskKind: undefined as TaskKind | undefined,
      expectWarn: true,
      expectedHub: 'src/types.ts',
    },
    {
      name: 'silent when a non-existent core extraction file is also in Target Scope',
      targetScope: ['- `src/types.ts`', '- `src/types-helper.ts` (new)', '- `tests/types.test.ts`'],
      taskKind: undefined as TaskKind | undefined,
      expectWarn: false,
      expectedHub: '',
    },
    {
      name: 'silent when an existing core extraction file is marked (new)',
      targetScope: ['- `src/types.ts`', '- `src/existing-helper.ts` (new)', '- `tests/types.test.ts`'],
      taskKind: undefined as TaskKind | undefined,
      expectWarn: false,
      expectedHub: '',
    },
    {
      name: 'silent when Kind is consolidate',
      targetScope: ['- `src/types.ts`', '- `tests/types.test.ts`'],
      taskKind: 'consolidate' as TaskKind,
      expectWarn: false,
      expectedHub: '',
    },
  ])('HUB_TARGET_WITHOUT_EXTRACTION_FILE: $name', ({ targetScope, taskKind, expectWarn, expectedHub }) => {
    const repo = mkTempRepo({
      'src/types.ts': 'export type X = number;\n',
      'src/oversized.ts': `${Array.from({ length: 1200 }, (_, i) => `export const o${i} = ${i};`).join('\n')}\n`,
      'src/existing-helper.ts': 'export const h = 1;\n',
      'tests/types.test.ts': 'export {};\n',
    });
    const md = [
      '# Spec: hub-check',
      '- **Complexity:** standard',
      ...(taskKind ? [`- **Kind:** ${taskKind}`] : []),
      '## Goal',
      'Update `types` cleanly.',
      '## Target Scope',
      ...targetScope,
      '## Acceptance Criteria',
      '- Verified.',
    ].join('\n');
    const res = lintSpecMarkdown({ repoRoot: repo, markdown: md, specPath: 'specs/hub-check.md' });
    expect(res.passed).toBe(true);
    const hubWarns = res.warnings.filter((w) => w.code === 'HUB_TARGET_WITHOUT_EXTRACTION_FILE');
    if (expectWarn) {
      expect(hubWarns).toHaveLength(1);
      expect(hubWarns[0]!.severity).toBe('warning');
      expect(hubWarns[0]!.message).toContain(expectedHub);
      expect(typeof hubWarns[0]!.line).toBe('number');
    } else {
      expect(hubWarns).toEqual([]);
    }
  });

  it('includes hub extraction guidance in fresh Consultation Room system prompt', () => {
    const repo = mkTempRepo();
    const sess = createSession(repo, 'Hub Prompt');
    const prompt = buildConsultationPrompt(repo, sess, 'Plan a change', true);
    expect(prompt).toContain('structuralRatchet.hubFiles');
    expect(prompt).toContain('>= 1200');
    expect(prompt).toContain('Kind: consolidate');
    expect(prompt).toContain('(new)');
    expect(prompt).toContain('minimal wiring/delegation');
  });

  it('references CRUCIBLE.md (not AGENTS.md) in PINNED_MODEL lint warning', () => {
    const repo = mkTempRepo({ 'src/a.ts': 'export const a = 1;\n' });
    const res = lintSpecMarkdown({
      repoRoot: repo,
      specPath: 'specs/pinned.md',
      markdown: [
        '# Spec: pinned',
        '- **Model:** gpt-99',
        '## Goal',
        'Test pinned model warning.',
        '## Target Scope',
        '- `src/a.ts`',
        '## Acceptance Criteria',
        '- Done.',
      ].join('\n'),
    });
    const pinnedWarn = res.warnings.find((w) => w.code === 'PINNED_MODEL');
    expect(pinnedWarn?.message).toContain('CRUCIBLE.md prefers - **Complexity:** instead.');
    expect(pinnedWarn?.message).not.toContain('AGENTS.md');
  });
});
