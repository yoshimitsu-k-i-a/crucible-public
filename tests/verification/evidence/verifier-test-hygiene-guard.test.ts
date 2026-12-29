import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { evaluateTaskTestHygiene } from '../../../src/verification/evidence/test-hygiene.js';
import type { TestHygieneConfig, TestHygieneMode } from '../../../src/types.js';
import { verifyWorkspace } from '../../../src/verification/evidence/verifier.js';
import { runGit } from '../../../src/execution/worktree/git-client.js';
import { cleanupTempDirs, createCachedGitRepoFactory } from '../../helpers/git-repo-fixture.js';

const tempDirs: string[] = [];

const greenfieldFactory = createCachedGitRepoFactory({
  prefix: 'crucible-vthg-gf-',
  userName: 'Crucible Test',
  userEmail: 'test@crucible.local',
  populate: (repo) => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const app = 1;\n', 'utf8');
  },
});

const existingSuiteFactory = createCachedGitRepoFactory({
  prefix: 'crucible-vthg-ex-',
  userName: 'Crucible Test',
  userEmail: 'test@crucible.local',
  populate: (repo) => {
    writeFiles(repo, {
      'src/app.ts': 'export const app = 1;\n',
      'tests/existing.test.ts': 'export const base = 1;\n',
      'tests/legacy.test.ts': 'export const old = 1;\nexport const old2 = 2;\n',
      'tests/rename-me.test.ts': 'export const r1 = 1;\n',
    });
  },
});

afterEach(() => {
  cleanupTempDirs(tempDirs);
});

afterAll(() => {
  greenfieldFactory.dispose();
  existingSuiteFactory.dispose();
});

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

function makeMirrorContent(count: number): string {
  const readFn = 'read' + 'FileSync';
  const target = 'style' + '.css';
  return Array.from({ length: count }, (_, i) => `expect(fs.${readFn}('${i}-${target}', 'utf8')).toContain('x');`).join('\n') + '\n';
}

function makeLines(count: number, prefix = 'export const v'): string {
  return Array.from({ length: count }, (_, i) => `${prefix}${i} = ${i};`).join('\n') + '\n';
}

describe('evaluateTaskTestHygiene', () => {
  it('returns zeroed report when mode is off or no test files are changed', async () => {
    const repo = await existingSuiteFactory.cloneRepo({ linkNodeModules: false });
    tempDirs.push(repo);

    const offReport = await evaluateTaskTestHygiene(repo, 'main', ['tests/existing.test.ts'], {
      testQuality: { mode: 'off' },
    });
    expect(offReport).toEqual({
      mode: 'off',
      netAddedTestLines: 0,
      touchedTestFiles: [],
      newTestFiles: [],
      hasExistingTestSuite: false,
      mirrorFindings: [],
      totalMirrorFindings: 0,
      warnings: [],
    });

    const prodOnly = await evaluateTaskTestHygiene(repo, 'main', ['src/app.ts', 'README.md'], {
      testQuality: { mode: 'advisory' },
    });
    expect(prodOnly).toMatchObject({
      mode: 'advisory',
      netAddedTestLines: 0,
      touchedTestFiles: [],
      newTestFiles: [],
      warnings: [],
    });
  });

  it.each<{
    label: string;
    setup: (repo: string) => Promise<void>;
    changedFiles: string[];
    expectedNet: number;
    expectedTouched: string[];
    expectedNew: string[];
  }>([
    {
      label: 'TS/JS committed + dirty + untracked + deleted + renamed + win paths',
      setup: async (repo) => {
        // +5 committed new file, -2 deleted existing, rename +1 net
        writeFiles(repo, { 'tests/committed.test.ts': makeLines(5, 'export const c') });
        fs.rmSync(path.join(repo, 'tests', 'legacy.test.ts'));
        await runGit(repo, ['mv', 'tests/rename-me.test.ts', 'tests/renamed.test.ts']);
        writeFiles(repo, { 'tests/renamed.test.ts': 'export const r1 = 1;\nexport const r2 = 2;\n' });
        await runGit(repo, ['add', '-A']);
        await runGit(repo, ['commit', '-m', 'committed test edits']);
        // +2 dirty modification, +3 untracked file
        writeFiles(repo, {
          'tests/committed.test.ts': makeLines(7, 'export const c'),
          'tests/untracked.test.js': makeLines(3, 'export const u'),
        });
      },
      changedFiles: [
        '.\\tests\\committed.test.ts',
        'tests/committed.test.ts',
        'tests/renamed.test.ts',
        'tests\\untracked.test.js',
        'src/app.ts',
      ],
      expectedNet: 5 - 2 + 1 + 2 + 3,
      expectedTouched: ['tests/committed.test.ts', 'tests/renamed.test.ts', 'tests/untracked.test.js'],
      expectedNew: ['tests/committed.test.ts', 'tests/untracked.test.js'],
    },
    {
      label: 'Godot .gd and .cs committed + untracked test files',
      setup: async (repo) => {
        writeFiles(repo, { 'scripts/test_player.gd': '# gd\n'.repeat(4) });
        await runGit(repo, ['add', '.']);
        await runGit(repo, ['commit', '-m', 'add gd test']);
        writeFiles(repo, { 'core/PlayerTests.cs': 'class PlayerTests {}\n'.repeat(3) });
      },
      changedFiles: ['scripts/test_player.gd', 'core/PlayerTests.cs'],
      expectedNet: 7,
      expectedTouched: ['core/PlayerTests.cs', 'scripts/test_player.gd'],
      expectedNew: ['core/PlayerTests.cs', 'scripts/test_player.gd'],
    },
    {
      label: 'Web .tsx, .vue, and .svelte committed + dirty + untracked test files',
      setup: async (repo) => {
        writeFiles(repo, { 'tests/Button.test.tsx': makeLines(2, 'export const b') });
        await runGit(repo, ['add', '.']);
        await runGit(repo, ['commit', '-m', 'add tsx test']);
        writeFiles(repo, {
          'tests/Button.test.tsx': makeLines(4, 'export const b'),
          'tests/Card.vue': '<template><div/></template>\n'.repeat(2),
          'tests/Modal.svelte': '<div/>\n'.repeat(3),
        });
      },
      changedFiles: ['tests/Button.test.tsx', 'tests/Card.vue', 'tests/Modal.svelte'],
      expectedNet: 9,
      expectedTouched: ['tests/Button.test.tsx', 'tests/Card.vue', 'tests/Modal.svelte'],
      expectedNew: ['tests/Button.test.tsx', 'tests/Card.vue', 'tests/Modal.svelte'],
    },
  ])('counts netAddedTestLines and newTestFiles for $label', async ({ setup, changedFiles, expectedNet, expectedTouched, expectedNew }) => {
    const repo = await existingSuiteFactory.cloneRepo({ linkNodeModules: false });
    tempDirs.push(repo);
    await runGit(repo, ['checkout', '-b', 'task-branch']);
    await setup(repo);

    const report = await evaluateTaskTestHygiene(repo, 'main', changedFiles, {
      testQuality: { mode: 'advisory', maxTaskNetTestLines: 100, maxNewTestFilesPerTask: 10 },
    });
    expect(report.netAddedTestLines).toBe(expectedNet);
    expect(report.touchedTestFiles).toEqual(expectedTouched);
    expect(report.newTestFiles).toEqual(expectedNew);
    expect(report.hasExistingTestSuite).toBe(true);
    expect(report.warnings).toEqual([]);
  });

  it('stays silent on greenfield repos, emits actionable warnings with capped mirror findings, and honors detectMirrorPatterns=false', async () => {
    const gfRepo = await greenfieldFactory.cloneRepo({ linkNodeModules: false });
    tempDirs.push(gfRepo);
    writeFiles(gfRepo, {
      'tests/first.test.ts': makeLines(3, 'export const f'),
      'tests/second.test.ts': makeLines(2, 'export const s'),
    });
    const gfReport = await evaluateTaskTestHygiene(gfRepo, 'main', ['tests/first.test.ts', 'tests/second.test.ts'], {
      testQuality: { maxTaskNetTestLines: 10, maxNewTestFilesPerTask: 1 },
    });
    expect(gfReport.hasExistingTestSuite).toBe(false);
    expect(gfReport.newTestFiles).toEqual(['tests/first.test.ts', 'tests/second.test.ts']);
    expect(gfReport.warnings).toEqual([]);

    const exRepo = await existingSuiteFactory.cloneRepo({ linkNodeModules: false });
    tempDirs.push(exRepo);
    writeFiles(exRepo, {
      'tests/sprawl-a.test.ts': makeMirrorContent(22),
      'tests/sprawl-b.test.ts': makeLines(5, 'export const sb'),
    });
    const warned = await evaluateTaskTestHygiene(exRepo, 'main', ['tests/sprawl-a.test.ts', 'tests/sprawl-b.test.ts'], {
      testQuality: { mode: 'advisory', maxTaskNetTestLines: 10, maxNewTestFilesPerTask: 1 },
    });
    expect(warned.hasExistingTestSuite).toBe(true);
    expect(warned.netAddedTestLines).toBe(27);
    expect(warned.totalMirrorFindings).toBe(22);
    expect(warned.mirrorFindings).toHaveLength(20);
    expect(warned.warnings).toHaveLength(3);
    expect(warned.warnings[0]).toMatch(/maxTaskNetTestLines/);
    expect(warned.warnings[1]).toMatch(/new test file/);
    expect(warned.warnings[2]).toMatch(/implementation-mirror/);

    const defaultReport = await evaluateTaskTestHygiene(exRepo, 'main', ['tests/sprawl-a.test.ts', 'tests/sprawl-b.test.ts']);
    expect(defaultReport.hasExistingTestSuite).toBe(true);
    expect(defaultReport.netAddedTestLines).toBe(27);
    expect(defaultReport.totalMirrorFindings).toBe(22);
    expect(defaultReport.warnings).toHaveLength(1);
    expect(defaultReport.warnings[0]).toMatch(/implementation-mirror/);

    const noMirror = await evaluateTaskTestHygiene(exRepo, 'main', ['tests/sprawl-a.test.ts', 'tests/sprawl-b.test.ts'], {
      testQuality: { mode: 'advisory', maxTaskNetTestLines: 10, maxNewTestFilesPerTask: 1, detectMirrorPatterns: false },
    });
    expect(noMirror.totalMirrorFindings).toBe(0);
    expect(noMirror.mirrorFindings).toEqual([]);
    expect(noMirror.warnings).toHaveLength(2);
  });
});

describe('verifyWorkspace test-hygiene integration', () => {
  it.each<{
    label: string;
    mode?: TestHygieneMode;
    testFile: string;
    content: string;
    baseRef?: string;
    testQuality?: TestHygieneConfig;
    cmdExit?: number;
    expectStep: boolean;
    expectHygienePassed?: boolean;
    expectOverallPassed: boolean;
    expectCommandRan: boolean;
    expectLockAcquired: boolean;
    expectWarnings?: boolean;
  }>([
    {
      label: 'default advisory warns without failing and runs commands',
      testFile: 'tests/big.test.ts',
      content: makeLines(6, 'export const a'),
      baseRef: 'main',
      testQuality: { maxTaskNetTestLines: 3 },
      expectStep: true,
      expectHygienePassed: true,
      expectOverallPassed: true,
      expectCommandRan: true,
      expectLockAcquired: true,
    },
    {
      label: 'advisory attaches testHygiene even when a later verify command fails',
      mode: 'advisory',
      testFile: 'tests/big.test.ts',
      content: makeLines(6, 'export const a'),
      baseRef: 'main',
      testQuality: { mode: 'advisory', maxTaskNetTestLines: 3 },
      cmdExit: 1,
      expectStep: true,
      expectHygienePassed: true,
      expectOverallPassed: false,
      expectCommandRan: true,
      expectLockAcquired: true,
    },
    {
      label: 'mode=blocking stays advisory on TS warning and runs commands and locks',
      mode: 'blocking',
      testFile: 'tests/big.test.ts',
      content: makeLines(6, 'export const a'),
      baseRef: 'main',
      testQuality: { mode: 'blocking', maxTaskNetTestLines: 3 },
      expectStep: true,
      expectHygienePassed: true,
      expectOverallPassed: true,
      expectCommandRan: true,
      expectLockAcquired: true,
      expectWarnings: true,
    },
    {
      label: 'mode=blocking stays advisory on Godot .gd warning',
      mode: 'blocking',
      testFile: 'scripts/test_ai.gd',
      content: '# gd\n'.repeat(6),
      baseRef: 'main',
      testQuality: { mode: 'blocking', maxTaskNetTestLines: 3 },
      expectStep: true,
      expectHygienePassed: true,
      expectOverallPassed: true,
      expectCommandRan: true,
      expectLockAcquired: true,
      expectWarnings: true,
    },
    {
      label: 'mode=blocking stays advisory on Web .vue mirror warning',
      mode: 'blocking',
      testFile: 'tests/Panel.vue',
      content: makeMirrorContent(1),
      baseRef: 'main',
      testQuality: { mode: 'blocking', maxTaskNetTestLines: 50 },
      expectStep: true,
      expectHygienePassed: true,
      expectOverallPassed: true,
      expectCommandRan: true,
      expectLockAcquired: true,
      expectWarnings: true,
    },
    {
      label: 'blocking passes clean diff and runs commands',
      mode: 'blocking',
      testFile: 'tests/existing.test.ts',
      content: 'export const base = 1;\nexport const ok = 2;\n',
      baseRef: 'main',
      testQuality: { mode: 'blocking', maxTaskNetTestLines: 10 },
      expectStep: true,
      expectHygienePassed: true,
      expectOverallPassed: true,
      expectCommandRan: true,
      expectLockAcquired: true,
    },
    {
      label: 'skips test-hygiene when mode is off',
      mode: 'off',
      testFile: 'tests/big.test.ts',
      content: makeLines(6, 'export const a'),
      baseRef: 'main',
      testQuality: { mode: 'off', maxTaskNetTestLines: 1 },
      expectStep: false,
      expectOverallPassed: true,
      expectCommandRan: true,
      expectLockAcquired: true,
    },
    {
      label: 'skips test-hygiene when baseRef is omitted',
      testFile: 'tests/big.test.ts',
      content: makeLines(6, 'export const a'),
      testQuality: { mode: 'blocking', maxTaskNetTestLines: 1 },
      expectStep: false,
      expectOverallPassed: true,
      expectCommandRan: true,
      expectLockAcquired: true,
    },
    {
      label: 'skips test-hygiene when only non-test files changed',
      testFile: 'src/app.ts',
      content: makeLines(6, 'export const a'),
      baseRef: 'main',
      testQuality: { mode: 'blocking', maxTaskNetTestLines: 1 },
      expectStep: false,
      expectOverallPassed: true,
      expectCommandRan: true,
      expectLockAcquired: true,
    },
  ])('$label', async ({ testFile, content, baseRef, testQuality, cmdExit, expectStep, expectHygienePassed, expectOverallPassed, expectCommandRan, expectLockAcquired, expectWarnings }) => {
    const repo = await existingSuiteFactory.cloneRepo({ linkNodeModules: false });
    tempDirs.push(repo);
    writeFiles(repo, { [testFile]: content });
    const marker = path.join(repo, 'cmd-ran.txt');
    const lockCalls: string[] = [];

    const res = await verifyWorkspace(repo, {
      maxProductionLines: 0,
      evaluatorTimeoutMs: 15_000,
      ...(testQuality ? { testQuality } : {}),
      verifyCommands: [{
        name: 'check',
        command: `node -e "require('node:fs').writeFileSync('cmd-ran.txt', '1'); process.exit(${cmdExit ?? 0})"`,
      }],
    }, {
      changedFiles: [testFile],
      ...(baseRef ? { baseRef } : {}),
      withStepLock: async (group, fn) => {
        lockCalls.push(group);
        return fn();
      },
    });

    expect(res.passed).toBe(expectOverallPassed);
    expect(fs.existsSync(marker)).toBe(expectCommandRan);
    expect(lockCalls.length > 0).toBe(expectLockAcquired);

    const step = res.steps.find((s) => s.step === 'test-hygiene');
    if (expectStep) {
      expect(step).toBeDefined();
      expect(step?.passed).toBe(expectHygienePassed);
      expect(res.testHygiene).toBeDefined();
      if (expectWarnings) {
        expect(res.testHygiene!.warnings.length).toBeGreaterThan(0);
        expect(step?.detail).toContain('Test hygiene advisory');
        expect(step?.detail).not.toContain('failed (blocking)');
      }
    } else {
      expect(step).toBeUndefined();
      expect(res.testHygiene).toBeUndefined();
    }
  });

  it('degrades gracefully without throwing in a non-git directory with baseRef', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-vthg-nongit-'));
    tempDirs.push(dir);
    writeFiles(dir, { 'tests/only.test.ts': 'export const x = 1;\n' });

    const res = await verifyWorkspace(dir, {
      maxProductionLines: 0,
      evaluatorTimeoutMs: 10_000,
      testQuality: { mode: 'blocking', maxTaskNetTestLines: 10 },
      verifyCommands: [{ name: 'ok', command: 'node -e "process.exit(0)"' }],
    }, {
      baseRef: 'main',
      changedFiles: ['tests/only.test.ts'],
    });
    expect(res.passed).toBe(true);
    expect(res.testHygiene?.netAddedTestLines).toBe(0);
    expect(res.steps.find((s) => s.step === 'test-hygiene')?.passed).toBe(true);
  });
});
