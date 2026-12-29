import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { runGit } from '../../../src/execution/worktree/git-client.js';
import { cleanupTempDirs, createCachedGitRepoFactory } from '../../helpers/git-repo-fixture.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');
const RUN_TESTS_SCRIPT = path.join(REPO_ROOT, 'scripts', 'run-tests.mjs');

interface TestSelectionResult {
  mode: 'full' | 'scoped' | 'skipped';
  reason: string;
  selectedTests: string[];
  totalTests: number;
  changedFiles: string[];
  matchedHotspots: string[];
  layer?: 'all' | 'unit' | 'integration';
}

interface TestProfileFileEntry {
  file: string;
  durationMs: number;
  tests: number;
  failed: number;
  status: string;
  slowestTest?: { name: string; durationMs: number };
}

interface TestProfileReport {
  schemaVersion: string;
  recordedAt: string;
  mode: string;
  reason: string;
  changedFilesCount: number;
  selectedFileCount: number;
  totalFileCount: number;
  wallDurationMs: number;
  totalFileDurationMs: number;
  numPassedTests: number;
  numFailedTests: number;
  topSlowFiles: TestProfileFileEntry[];
  files: TestProfileFileEntry[];
}

interface RunTestsModule {
  buildReverseImportGraph: (repoRoot: string) => {
    allFiles: string[];
    allTests: string[];
    reverseDeps: Record<string, string[]>;
  };
  classifyTestLayer: (repoRoot: string, testRelPath: string) => 'unit' | 'integration';
  resolveTestSelection: (params: {
    repoRoot: string;
    changedFiles?: readonly string[];
    forceFull?: boolean;
    overflow?: boolean;
    layer?: 'all' | 'unit' | 'integration';
    env?: NodeJS.ProcessEnv;
  }) => TestSelectionResult;
  buildTestProfileFromVitestJson: (params: {
    report: unknown;
    repoRoot: string;
    selection: TestSelectionResult;
    wallDurationMs: number;
    recordedAt?: string;
  }) => TestProfileReport;
  writeTestProfileAtomic: (profilePath: string, profile: TestProfileReport) => void;
  updateTestDurationCache: (
    cachePath: string,
    profile: { recordedAt?: string; files?: Array<{ file?: string; durationMs?: number }> },
  ) => { schemaVersion: string; updatedAt: string; durations: Record<string, number> };
  detectGitChangedFiles: (repoRoot: string, spawnSyncImpl?: typeof import('node:child_process').spawnSync) => string[] | null;
  resolveCandidateBinding: (
    repoRoot: string,
    spawnSyncImpl?: typeof import('node:child_process').spawnSync,
  ) => { headCommit: string; dirtyDigest: string } | null;
  formatProfileTable: (profile: TestProfileReport, limit?: number) => string;
  buildVitestChildEnv: (env?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
  runCli: (argv?: string[], opts?: { repoRoot?: string; env?: NodeJS.ProcessEnv }) => Promise<number>;
}

const {
  buildReverseImportGraph,
  classifyTestLayer,
  resolveTestSelection,
  buildTestProfileFromVitestJson,
  writeTestProfileAtomic,
  updateTestDurationCache,
  detectGitChangedFiles,
  resolveCandidateBinding,
  formatProfileTable,
  buildVitestChildEnv,
  runCli,
} = (await import(pathToFileURL(RUN_TESTS_SCRIPT).href)) as RunTestsModule;

const tempDirs: string[] = [];
const gitRepoFactory = createCachedGitRepoFactory({
  prefix: 'crucible-scoped-git-',
  userName: 'Crucible Test',
  userEmail: 'test@crucible.local',
  populate: (repoDir) => {
    writeRepoFiles(repoDir, {
      'src/a.ts': 'export const A = 1;\n',
      'src/b.ts': "import { A } from './a.js';\nexport const B = A + 1;\n",
      'tests/a.test.ts': "import { A } from '../src/a.js';\nexport { A };\n",
      'tests/b.test.ts': "import { B } from '../src/b.js';\nexport { B };\n",
      'tests/other.test.ts': 'export const OTHER = 1;\n',
      'tests/untouched.test.ts': 'export const UNTOUCHED = 1;\n',
    });
  },
});

function makeTempDir(prefix = 'crucible-scoped-runner-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeRepoFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

function createSyntheticRepo(): string {
  const root = makeTempDir();
  writeRepoFiles(root, {
    'src/a.ts': 'export const A = 1;\n',
    'src/b.ts': "import { A } from './a.js';\nexport const B = A + 1;\n",
    'src/cli-helper.ts': 'export const CLI_HELPER = true;\n',
    'src/cli.ts': "export { CLI_HELPER } from './cli-helper.js';\n",
    'src/orphan.ts': 'export const ORPHAN = true;\n',
    'vscode-extension/src/view.ts': 'export const VIEW = 1;\n',
    'vscode-extension/media/crucible-icon.svg': '<svg></svg>\n',
    'scripts/dogfood-metrics-probe.mjs': 'export const DOGFOOD_PROBE = 1;\n',
    'scripts/package-vsix.mjs': 'export const PKG = 1;\n',
    'CRUCIBLE.md': '# Crucible Doctrine\n',
    'AGENTS.md': '# Agents\n',
    '.agents/skills/crucible/SKILL.md': '# Skill\n',
    'README.md': '# Readme\n',
    'docs/guide.md': '# Guide\n',
    'tests/a.test.ts': "import { A } from '../src/a.js';\nexport { A };\n",
    'tests/b.test.ts': "import { B } from '../src/b.js';\nexport { B };\n",
    'tests/observability/cost/usage-cost-roi.test.ts': 'export const ROI = 1;\n',
    'tests/infrastructure/database/state-db.test.ts': 'export const DB = 1;\n',
    'tests/execution/forge/forge-and-state.test.ts': 'export const FORGE = 1;\n',
    'tests/ui/shared/vscode-extension.test.ts': "import { VIEW } from '../../../vscode-extension/src/view.js';\nexport { VIEW };\n",
    'tests/ui/orchestration/orchestrator-queue-ui.test.ts': 'export const ORCH_Q = 1;\n',
    'tests/ui/orchestration/orchestrator-chat-and-dashboard.test.ts': 'export const ORCH_CHAT = 1;\n',
    'tests/dashboard-cli-dogfood.test.ts': 'export const DASH_DOGFOOD = 1;\n',
    'tests/__crucible_blind_agy__.test.ts': 'export const BLIND = 1;\n',
  });
  return root;
}

afterEach(() => {
  cleanupTempDirs(tempDirs);
});

afterAll(() => {
  gitRepoFactory.dispose();
});

describe('scoped test runner & duration profiler', () => {
  it('resolves NodeNext .js imports transitively, isolates core vs vscode, and excludes blind temp tests', () => {
    const repo = createSyntheticRepo();
    const graph = buildReverseImportGraph(repo);
    expect(graph.allTests).not.toContain('tests/__crucible_blind_agy__.test.ts');
    expect(graph.reverseDeps['src/a.ts']).toEqual(['src/b.ts', 'tests/a.test.ts']);

    const coreTransitive = resolveTestSelection({ repoRoot: repo, changedFiles: ['src\\a.ts'], env: {} });
    expect(coreTransitive.mode).toBe('scoped');
    expect(coreTransitive.selectedTests).toEqual(['tests/a.test.ts', 'tests/b.test.ts']);

    const vscodeOnly = resolveTestSelection({ repoRoot: repo, changedFiles: ['vscode-extension/src/view.ts'], env: {} });
    expect(vscodeOnly.mode).toBe('scoped');
    expect(vscodeOnly.selectedTests).toEqual(['tests/ui/shared/vscode-extension.test.ts']);
  });

  it.each<{ label: string; changedFiles?: string[]; forceFull?: boolean; overflow?: boolean; env?: NodeJS.ProcessEnv; expectedReasonPart: string }>([
    { label: 'hotspot src/types.ts', changedFiles: ['src/types.ts'], env: {}, expectedReasonPart: 'hotspot: src/types.ts' },
    { label: 'hotspot src/config.ts', changedFiles: ['src/config.ts'], env: {}, expectedReasonPart: 'hotspot: src/config.ts' },
    { label: 'hotspot src/infrastructure/database/state-db.ts', changedFiles: ['src/infrastructure/database/state-db.ts'], env: {}, expectedReasonPart: 'hotspot: src/infrastructure/database/state-db.ts' },
    { label: 'hotspot src/infrastructure/database/state-snapshot.ts', changedFiles: ['src/infrastructure/database/state-snapshot.ts'], env: {}, expectedReasonPart: 'hotspot: src/infrastructure/database/state-snapshot.ts' },
    { label: 'hotspot src/execution/worktree/worktree.ts', changedFiles: ['src/execution/worktree/worktree.ts'], env: {}, expectedReasonPart: 'hotspot: src/execution/worktree/worktree.ts' },
    { label: 'hotspot src/verification/evidence/verifier.ts', changedFiles: ['src/verification/evidence/verifier.ts'], env: {}, expectedReasonPart: 'hotspot: src/verification/evidence/verifier.ts' },
    { label: 'hotspot package.json', changedFiles: ['package.json'], env: {}, expectedReasonPart: 'hotspot: package.json' },
    { label: 'hotspot package-lock.json', changedFiles: ['package-lock.json'], env: {}, expectedReasonPart: 'hotspot: package-lock.json' },
    { label: 'hotspot tsconfig.json', changedFiles: ['tsconfig.json'], env: {}, expectedReasonPart: 'hotspot: tsconfig.json' },
    { label: 'hotspot tsconfig.test.json', changedFiles: ['tsconfig.test.json'], env: {}, expectedReasonPart: 'hotspot: tsconfig.test.json' },
    { label: 'hotspot vscode-extension/tsconfig.json', changedFiles: ['vscode-extension/tsconfig.json'], env: {}, expectedReasonPart: 'hotspot: vscode-extension/tsconfig.json' },
    { label: 'hotspot vscode-extension/package.json', changedFiles: ['vscode-extension/package.json'], env: {}, expectedReasonPart: 'hotspot: vscode-extension/package.json' },
    { label: 'hotspot vitest.config.ts', changedFiles: ['vitest.config.ts'], env: {}, expectedReasonPart: 'hotspot: vitest.config.ts' },
    { label: 'hotspot crucible.config.json', changedFiles: ['crucible.config.json'], env: {}, expectedReasonPart: 'hotspot: crucible.config.json' },
    { label: 'hotspot scripts/run-tests.mjs', changedFiles: ['scripts/run-tests.mjs'], env: {}, expectedReasonPart: 'hotspot: scripts/run-tests.mjs' },
    { label: 'forceFull option', changedFiles: ['README.md'], forceFull: true, env: {}, expectedReasonPart: 'full (forced)' },
    { label: 'CRUCIBLE_TEST_FULL=1', changedFiles: ['README.md'], env: { CRUCIBLE_TEST_FULL: '1' }, expectedReasonPart: 'full (forced)' },
    { label: 'CRUCIBLE_VERIFY_FULL_SCOPE=1', changedFiles: ['src/a.ts'], env: { CRUCIBLE_VERIFY_FULL_SCOPE: '1' }, expectedReasonPart: 'CRUCIBLE_VERIFY_FULL_SCOPE=1' },
    { label: 'overflow option', changedFiles: ['src/a.ts'], overflow: true, env: {}, expectedReasonPart: 'changed files overflow' },
    { label: 'CRUCIBLE_CHANGED_FILES_OVERFLOW=1', env: { CRUCIBLE_CHANGED_FILES_OVERFLOW: '1' }, expectedReasonPart: 'changed files overflow' },
    { label: 'missing CRUCIBLE_CHANGED_FILES', env: {}, expectedReasonPart: 'no changed file scope' },
    { label: 'invalid CRUCIBLE_CHANGED_FILES JSON', env: { CRUCIBLE_CHANGED_FILES: '{bad' }, expectedReasonPart: 'invalid CRUCIBLE_CHANGED_FILES' },
    { label: 'invalid CRUCIBLE_CHANGED_FILES non-string', env: { CRUCIBLE_CHANGED_FILES: '[123]' }, expectedReasonPart: 'invalid CRUCIBLE_CHANGED_FILES' },
    { label: 'deleted/missing non-doc file', changedFiles: ['src/deleted.ts'], env: {}, expectedReasonPart: 'deleted/missing file: src/deleted.ts' },
    { label: 'unmapped non-doc file', changedFiles: ['src/orphan.ts'], env: {}, expectedReasonPart: 'unmapped changed file: src/orphan.ts' },
  ])('falls back to full suite on $label', ({ changedFiles, forceFull, overflow, env, expectedReasonPart }) => {
    const repo = createSyntheticRepo();
    const res = resolveTestSelection({
      repoRoot: repo,
      ...(changedFiles !== undefined ? { changedFiles } : {}),
      ...(forceFull !== undefined ? { forceFull } : {}),
      ...(overflow !== undefined ? { overflow } : {}),
      ...(env !== undefined ? { env } : {}),
    });
    expect(res.mode).toBe('full');
    expect(res.reason).toContain(expectedReasonPart);
    expect(res.selectedTests.length).toBe(res.totalTests);
  });

  it('skips pure doc/governance edits and applies explicit non-static dependency edges (direct & transitive)', () => {
    const repo = createSyntheticRepo();

    const skipped = resolveTestSelection({
      repoRoot: repo,
      changedFiles: ['README.md', 'AGENTS.md', 'docs/guide.md', 'specs/demo.md', 'overview.md', '.crucible-runtime/state.json'],
      env: {},
    });
    expect(skipped).toMatchObject({ mode: 'skipped', selectedTests: [], reason: 'skipped (no affected tests)' });

    const edgeCases: Array<[string, string[]]> = [
      ['CRUCIBLE.md', ['tests/infrastructure/database/state-db.test.ts']],
      ['.agents/skills/crucible/SKILL.md', ['tests/execution/forge/forge-and-state.test.ts']],
      ['scripts/package-vsix.mjs', ['tests/ui/shared/vscode-extension.test.ts']],
      ['vscode-extension/media/crucible-icon.svg', ['tests/ui/shared/vscode-extension.test.ts']],
      ['src/cli-helper.ts', ['tests/observability/cost/usage-cost-roi.test.ts']],
    ];
    for (const [changed, expectedTests] of edgeCases) {
      const res = resolveTestSelection({ repoRoot: repo, changedFiles: [changed], env: {} });
      expect(res.mode).toBe('scoped');
      expect(res.selectedTests).toEqual(expectedTests);
    }
  });

  it.each<{ changedFile: string; expectedTests: string[]; checkRealRepo?: boolean }>([
    {
      changedFile: 'scripts/package-vsix.mjs',
      expectedTests: ['tests/ui/shared/vscode-extension.test.ts'],
      checkRealRepo: true,
    },
  ])('maps $changedFile to scoped tests without full unmapped fallback', ({ changedFile, expectedTests, checkRealRepo }) => {
    const syntheticRepo = createSyntheticRepo();
    const synthRes = resolveTestSelection({ repoRoot: syntheticRepo, changedFiles: [changedFile], env: {} });
    expect(synthRes.mode).toBe('scoped');
    expect(synthRes.reason).not.toContain('unmapped changed file');
    expect(synthRes.selectedTests).toEqual(expectedTests);

    if (checkRealRepo) {
      const realRes = resolveTestSelection({ repoRoot: REPO_ROOT, changedFiles: [changedFile], env: {} });
      expect(realRes.mode).toBe('scoped');
      expect(realRes.reason).not.toContain('unmapped changed file');
      expect(realRes.selectedTests).toEqual(expect.arrayContaining(expectedTests));
    }
  });

  it('scopes a registered fixture to live readers and keeps all affected tests on mixed changes', () => {
    const fixture = 'tests/execution/workers/fixtures/meshy.json';
    const owner = 'tests/execution/workers/project-worker.test.ts';
    const repoRoot = createSyntheticRepo();
    const select = (...changedFiles: string[]) => resolveTestSelection({ repoRoot, changedFiles, env: {} });
    writeRepoFiles(repoRoot, {
      [fixture]: '{}',
      [owner]: `fs.readFileSync('${fixture}');`,
      'tests/extra.test.ts': "import json from './execution/workers/fixtures/meshy.json';",
      'tests/execution/workers/fixtures/unknown.json': '{}',
    });
    const scoped = select(fixture, 'src/a.ts');
    expect(scoped.selectedTests).toEqual(['tests/a.test.ts', 'tests/b.test.ts', owner, 'tests/extra.test.ts']);
    expect(scoped).toMatchObject({ mode: 'scoped', impacts: [
      { file: 'src/a.ts', reason: 'dependency', testCount: 2 },
      { file: fixture, reason: 'fixture', testCount: 2 },
    ] });
    expect(select(fixture, 'src/types.ts').mode).toBe('full');
    expect(select(fixture, 'tests/execution/workers/fixtures/unknown.json').mode).toBe('full');
    writeRepoFiles(repoRoot, { [owner]: 'export const retired = true;' });
    expect(select(fixture)).toMatchObject({ mode: 'full', reason: expect.stringContaining('unverified fixture reader') });
    fs.unlinkSync(path.join(repoRoot, fixture));
    expect(select(fixture)).toMatchObject({ mode: 'full', reason: expect.stringContaining('deleted/missing') });
    const real = resolveTestSelection({ repoRoot: REPO_ROOT, changedFiles: [fixture], env: {} });
    expect(real.mode).toBe('scoped');
    expect(real.selectedTests).toContain(owner);
  });

  it('retains each layer plan on skips without changing the latest-profile or custom-output contract', async () => {
    const repoRoot = createSyntheticRepo();
    const report = (suffix: string) =>
      JSON.parse(fs.readFileSync(path.join(repoRoot, '.crucible-runtime', 'test-profile' + suffix + '.json'), 'utf8'));
    const run = (...args: string[]) => runCli(args, { repoRoot, env: {} });
    expect(await run('--layer', 'integration', '--changed', 'src/a.ts')).toBe(0);
    const saved = report('.integration');
    expect(saved).toMatchObject({
      mode: 'skipped', layer: 'integration', wallDurationMs: 0, selectedTests: [],
      impacts: [{ file: 'src/a.ts', reason: 'dependency', testCount: 0 }],
    });
    expect(await run('--layer', 'unit', '--changed', 'docs/guide.md')).toBe(0);
    expect(report('')).toEqual(report('.unit'));
    expect(report('')).toMatchObject({ layer: 'unit', mode: 'skipped' });
    expect(await run('--layer', 'integration', '--changed', 'docs/guide.md', '--profile-out', 'custom.json')).toBe(0);
    expect(report('.integration')).toEqual(saved);
    expect(report('')).toEqual(report('.unit'));
  });

  it('resolves expected scoped vs full subsets on the real repository', () => {
    const vscodeRes = resolveTestSelection({
      repoRoot: REPO_ROOT,
      changedFiles: ['vscode-extension/src/chat/chat-view.ts'],
      env: {},
    });
    expect(vscodeRes.mode).toBe('scoped');
    expect(vscodeRes.selectedTests.length).toBeLessThan(40);
    expect(vscodeRes.selectedTests).toContain('tests/ui/shared/vscode-extension.test.ts');
    expect(vscodeRes.selectedTests).not.toContain('tests/orchestration/queue/concurrent-tasks.test.ts');
    expect(vscodeRes.selectedTests).not.toContain('tests/review-consensus.test.ts');

    const typesRes = resolveTestSelection({
      repoRoot: REPO_ROOT,
      changedFiles: ['src/types.ts'],
      env: {},
    });
    expect(typesRes.mode).toBe('full');
  });

  it('builds, sorts, formats, and atomically persists crucible-test-profile-v1 reports', () => {
    const dir = makeTempDir();
    const upperRoot = process.platform === 'win32' ? dir.toUpperCase() : dir;
    const lowerFast = path.join(dir.toLowerCase(), 'tests', 'fast.test.ts');
    const slowFile = path.join(dir, 'tests', 'slow.test.ts');

    const selection: TestSelectionResult = {
      mode: 'scoped',
      reason: 'scoped (2/10 files)',
      selectedTests: ['tests/fast.test.ts', 'tests/slow.test.ts'],
      totalTests: 10,
      changedFiles: ['src/a.ts'],
      matchedHotspots: [],
    };
    const profile = buildTestProfileFromVitestJson({
      repoRoot: upperRoot,
      selection,
      wallDurationMs: 2500,
      recordedAt: '2026-12-14T00:00:00.000Z',
      report: {
        numPassedTests: 3,
        numFailedTests: 1,
        testResults: [
          {
            name: lowerFast,
            startTime: 1000,
            endTime: 1200,
            status: 'passed',
            assertionResults: [{ fullName: 'fast > case 1', status: 'passed', duration: 50 }],
          },
          {
            name: slowFile,
            startTime: 1000,
            endTime: 2400,
            status: 'failed',
            assertionResults: [
              { fullName: 'slow > sub-a', status: 'passed', duration: 300 },
              { fullName: 'slow > sub-b', status: 'failed', duration: 950 },
            ],
          },
        ],
      },
    });

    expect(profile.schemaVersion).toBe('crucible-test-profile-v1');
    expect(profile.totalFileDurationMs).toBe(1600);
    expect(profile.files.map((f) => f.file)).toEqual(['tests/slow.test.ts', 'tests/fast.test.ts']);
    expect(profile.files[0]).toMatchObject({
      file: 'tests/slow.test.ts',
      durationMs: 1400,
      tests: 2,
      failed: 1,
      status: 'failed',
      slowestTest: { name: 'slow > sub-b', durationMs: 950 },
    });

    const outPath = path.join(dir, '.crucible-runtime', 'test-profile.json');
    writeTestProfileAtomic(outPath, profile);
    expect(JSON.parse(fs.readFileSync(outPath, 'utf8'))).toEqual(profile);

    const table = formatProfileTable(profile, 15);
    expect(table).toContain('tests/slow.test.ts');
    expect(table).toContain('slow > sub-b (950ms)');
    expect(table).toContain('87.5%');
  });

  it.each<{
    label: string;
    depthInput: string | undefined;
    expectedDepth: string;
  }>([
    { label: 'unset depth', depthInput: undefined, expectedDepth: '1' },
    { label: 'zero depth', depthInput: '0', expectedDepth: '1' },
    { label: 'depth 1', depthInput: '1', expectedDepth: '2' },
    { label: 'invalid depth', depthInput: 'invalid', expectedDepth: '1' },
    { label: 'negative depth', depthInput: '-1', expectedDepth: '1' },
  ])('buildVitestChildEnv strips scoping vars and increments depth ($label)', ({ depthInput, expectedDepth }) => {
    const inputEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      KEEP_ME: 'preserved',
      CRUCIBLE_VERIFY_FULL_SCOPE: '1',
      CRUCIBLE_TEST_FULL: '1',
      CRUCIBLE_CHANGED_FILES: '["src/a.ts"]',
      CRUCIBLE_CHANGED_FILES_OVERFLOW: '1',
      ...(depthInput !== undefined ? { CRUCIBLE_TEST_RUNNER_DEPTH: depthInput } : {}),
    };

    const childEnv = buildVitestChildEnv(inputEnv);

    expect(childEnv).not.toBe(inputEnv);
    expect(childEnv.KEEP_ME).toBe('preserved');
    expect(childEnv.CRUCIBLE_VERIFY_FULL_SCOPE).toBeUndefined();
    expect(childEnv.CRUCIBLE_TEST_FULL).toBeUndefined();
    expect(childEnv.CRUCIBLE_CHANGED_FILES).toBeUndefined();
    expect(childEnv.CRUCIBLE_CHANGED_FILES_OVERFLOW).toBeUndefined();
    expect(childEnv.CRUCIBLE_TEST_RUNNER_DEPTH).toBe(expectedDepth);
    expect(inputEnv.CRUCIBLE_VERIFY_FULL_SCOPE).toBe('1');
  });

  it.each<{
    label: string;
    argv: string[];
    env: NodeJS.ProcessEnv;
    useRealRepo?: boolean;
    expectedCode: number;
    expectedErrorPart?: string;
  }>([
    {
      label: 'refuses --full at depth 1',
      argv: ['--full'],
      env: { CRUCIBLE_TEST_RUNNER_DEPTH: '1' },
      expectedCode: 1,
      expectedErrorPart: 'Refusing nested full test suite execution (CRUCIBLE_TEST_RUNNER_DEPTH=1)',
    },
    {
      label: 'refuses CRUCIBLE_VERIFY_FULL_SCOPE=1 at depth 1',
      argv: [],
      env: { CRUCIBLE_TEST_RUNNER_DEPTH: '1', CRUCIBLE_VERIFY_FULL_SCOPE: '1' },
      expectedCode: 1,
      expectedErrorPart: 'Refusing nested full test suite execution (CRUCIBLE_TEST_RUNNER_DEPTH=1)',
    },
    {
      label: 'refuses scoped run at depth 2',
      argv: ['--changed', 'tests/execution/runners/quota-classifier.test.ts'],
      env: { CRUCIBLE_TEST_RUNNER_DEPTH: '2' },
      useRealRepo: true,
      expectedCode: 1,
      expectedErrorPart: 'Refusing deeply nested test runner execution (CRUCIBLE_TEST_RUNNER_DEPTH=2)',
    },
    {
      label: 'allows --dry-run at depth 1',
      argv: ['--dry-run', '--full'],
      env: { CRUCIBLE_TEST_RUNNER_DEPTH: '1' },
      expectedCode: 0,
    },
    {
      label: 'allows --dry-run at depth 2',
      argv: ['--dry-run', '--full'],
      env: { CRUCIBLE_TEST_RUNNER_DEPTH: '2' },
      expectedCode: 0,
    },
  ])('runCli recursion guard: $label', async ({ argv, env, useRealRepo, expectedCode, expectedErrorPart }) => {
    const repoRoot = useRealRepo ? REPO_ROOT : createSyntheticRepo();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const code = await runCli(argv, { repoRoot, env });
      expect(code).toBe(expectedCode);
      if (expectedErrorPart) {
        expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(expectedErrorPart));
      } else {
        expect(errorSpy).not.toHaveBeenCalled();
      }
    } finally {
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it('executes scoped Vitest smoke run via CLI and writes profile output', () => {
    const outDir = makeTempDir();
    const outPath = path.join(outDir, 'profile.json');
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    delete childEnv.CRUCIBLE_VERIFY_FULL_SCOPE;
    delete childEnv.CRUCIBLE_TEST_FULL;
    delete childEnv.CRUCIBLE_CHANGED_FILES;
    delete childEnv.CRUCIBLE_CHANGED_FILES_OVERFLOW;

    const stdout = execFileSync(
      process.execPath,
      [RUN_TESTS_SCRIPT, '--changed', 'tests/execution/runners/quota-classifier.test.ts', '--profile', '--profile-out', outPath],
      { cwd: REPO_ROOT, encoding: 'utf8', env: childEnv, timeout: 25_000 },
    );

    expect(stdout).toContain('[test-scope] scoped 1/');
    expect(stdout).toContain('Test Profile (scoped: 1/');
    expect(stdout).toContain('tests/execution/runners/quota-classifier.test.ts');
    const saved = JSON.parse(fs.readFileSync(outPath, 'utf8')) as TestProfileReport;
    expect(saved.schemaVersion).toBe('crucible-test-profile-v1');
    expect(saved.mode).toBe('scoped');
    expect(saved.files[0]?.file).toBe('tests/execution/runners/quota-classifier.test.ts');
    expect(saved.numPassedTests).toBeGreaterThan(0);
    expect(saved.numFailedTests).toBe(0);
  });

  it('decouples state-snapshot->worktree and rubric-catalog->e2e-runner to drop SCC size and test reach', () => {
    const graph = buildReverseImportGraph(REPO_ROOT);
    const rev = graph.reverseDeps;

    // Direct edges removed and extracted module wiring in place.
    expect(rev['src/execution/worktree/worktree.ts'] ?? []).not.toContain('src/infrastructure/database/state-snapshot.ts');
    expect(rev['src/verification/evidence/e2e-runner.ts'] ?? []).not.toContain('src/verification/review/rubric-catalog.ts');
    expect(rev['src/execution/worktree/worktree-discovery.ts'] ?? []).toEqual(
      expect.arrayContaining(['src/infrastructure/database/state-snapshot.ts', 'src/execution/worktree/worktree.ts']),
    );
    expect(rev['src/verification/evidence/e2e-check-parser.ts'] ?? []).toEqual(
      expect.arrayContaining(['src/verification/review/rubric-catalog.ts', 'src/verification/evidence/e2e-runner.ts']),
    );

    const buildForwardSrcGraph = (reverseDeps: Record<string, string[]>): Map<string, string[]> => {
      const fwd = new Map<string, string[]>();
      for (const f of graph.allFiles) {
        if (f.startsWith('src/')) fwd.set(f, []);
      }
      for (const [target, importers] of Object.entries(reverseDeps)) {
        if (!target.startsWith('src/')) continue;
        for (const imp of importers) {
          if (imp.startsWith('src/')) fwd.get(imp)?.push(target);
        }
      }
      return fwd;
    };

    const collectReach = (adj: ReadonlyMap<string, readonly string[]>, start: string): Set<string> => {
      const seen = new Set<string>([start]);
      const queue = [start];
      while (queue.length > 0) {
        const cur = queue.shift()!;
        for (const next of adj.get(cur) ?? []) {
          if (!seen.has(next)) {
            seen.add(next);
            queue.push(next);
          }
        }
      }
      return seen;
    };

    const computeSccs = (adj: ReadonlyMap<string, readonly string[]>): string[][] => {
      let nextIndex = 0;
      const index = new Map<string, number>();
      const low = new Map<string, number>();
      const onStack = new Set<string>();
      const stack: string[] = [];
      const comps: string[][] = [];

      const strongConnect = (v: string): void => {
        index.set(v, nextIndex);
        low.set(v, nextIndex);
        nextIndex += 1;
        stack.push(v);
        onStack.add(v);
        for (const w of adj.get(v) ?? []) {
          if (!index.has(w)) {
            strongConnect(w);
            low.set(v, Math.min(low.get(v)!, low.get(w)!));
          } else if (onStack.has(w)) {
            low.set(v, Math.min(low.get(v)!, index.get(w)!));
          }
        }
        if (low.get(v) === index.get(v)) {
          const comp: string[] = [];
          while (true) {
            const w = stack.pop()!;
            onStack.delete(w);
            comp.push(w);
            if (w === v) break;
          }
          comps.push(comp);
        }
      };

      for (const v of adj.keys()) {
        if (!index.has(v)) strongConnect(v);
      }
      return comps;
    };

    const fwd = buildForwardSrcGraph(rev);
    const forbiddenTargets = [
      'src/execution/worktree/worktree.ts',
      'src/infrastructure/database/state-snapshot.ts',
      'src/verification/evidence/e2e-runner.ts',
      'src/verification/review/rubric-catalog.ts',
      'src/run.ts',
      'src/orchestration/queue/orchestrator.ts',
      'src/cli.ts',
    ];
    for (const extracted of ['src/execution/worktree/worktree-discovery.ts', 'src/verification/evidence/e2e-check-parser.ts']) {
      const reach = collectReach(fwd, extracted);
      for (const forbidden of forbiddenTargets) {
        expect(reach.has(forbidden), `${extracted} -> ${forbidden}`).toBe(false);
      }
    }

    // Clone graphs with the two decoupled edges restored as a counterfactual baseline.
    const cfRev: Record<string, string[]> = Object.fromEntries(
      Object.entries(rev).map(([k, v]) => [k, [...v]]),
    );
    cfRev['src/execution/worktree/worktree.ts'] = [...new Set([...(cfRev['src/execution/worktree/worktree.ts'] ?? []), 'src/infrastructure/database/state-snapshot.ts'])];
    cfRev['src/verification/evidence/e2e-runner.ts'] = [...new Set([...(cfRev['src/verification/evidence/e2e-runner.ts'] ?? []), 'src/verification/review/rubric-catalog.ts'])];
    const cfFwd = buildForwardSrcGraph(cfRev);

    const sccs = computeSccs(fwd);
    const maxSccSize = Math.max(...sccs.map((c) => c.length));
    const cfMaxSccSize = Math.max(...computeSccs(cfFwd).map((c) => c.length));
    // Runtime imports in the core must stay acyclic.
    expect(maxSccSize).toBe(1);
    expect(maxSccSize).toBeLessThan(cfMaxSccSize);

    const multiNodeSccs = sccs.filter((c) => c.length > 1);
    const allTestsSet = new Set(graph.allTests);
    const revAdj = new Map<string, string[]>(Object.entries(rev));
    const cfRevAdj = new Map<string, string[]>(Object.entries(cfRev));

    for (const modulePath of ['src/intelligence/knowledge/knowledge-store.ts', 'src/governance/ontology/ontology-catalog.ts']) {
      expect(multiNodeSccs.some((c) => c.includes(modulePath)), `${modulePath} in multi-node SCC`).toBe(false);

      const revReach = collectReach(revAdj, modulePath);
      expect(revReach.has('src/infrastructure/database/state-snapshot.ts'), `${modulePath} reaches state-snapshot`).toBe(false);
      expect(revReach.has('src/infrastructure/database/state-db.ts'), `${modulePath} reaches state-db`).toBe(false);

      const selection = resolveTestSelection({ repoRoot: REPO_ROOT, changedFiles: [modulePath], env: {} });
      expect(selection.mode).toBe('scoped');
      // Pre-pilot baseline at d17961f was 76 (pre-Step-2: 77); post-Step-2 drops to 70.
      expect(selection.selectedTests.length).toBeLessThan(76);

      const cfTestReach = [...collectReach(cfRevAdj, modulePath)].filter((f) => allTestsSet.has(f)).length;
      expect(selection.selectedTests.length).toBeLessThan(cfTestReach);
    }
  });

  it.each<{ label: string; statement: string; shouldLink: boolean }>([
    { label: 'import type default', statement: "import type Foo from './target.js';\nexport type { Foo };\n", shouldLink: false },
    { label: 'import type namespace', statement: "import type * as Target from './target.js';\nexport type { Target };\n", shouldLink: false },
    { label: 'named all type-only imports', statement: "import { type A, type B } from './target.js';\nexport type { A, B };\n", shouldLink: false },
    { label: 'export type named', statement: "export type { A } from './target.js';\n", shouldLink: false },
    { label: 'export type star', statement: "export type * from './target.js';\n", shouldLink: false },
    { label: 'inline all type-only named exports', statement: "export { type A, type B } from './target.js';\n", shouldLink: false },
    { label: 'import type query', statement: "export type T = import('./target.js').A;\n", shouldLink: false },
    { label: 'side-effect import', statement: "import './target.js';\n", shouldLink: true },
    { label: 'empty named import', statement: "import {} from './target.js';\n", shouldLink: true },
    { label: 'default with type-only named import', statement: "import Def, { type A } from './target.js';\nexport { Def };\nexport type { A };\n", shouldLink: true },
    { label: 'mixed value and type import', statement: "import { A, type B } from './target.js';\nexport { A };\nexport type { B };\n", shouldLink: true },
    { label: 'mixed value and type export', statement: "export { A, type B } from './target.js';\n", shouldLink: true },
    { label: 'runtime export star', statement: "export * from './target.js';\n", shouldLink: true },
    { label: 'dynamic import()', statement: "export const load = () => import('./target.js');\n", shouldLink: true },
    { label: 'CommonJS require()', statement: "export const mod = require('./target.js');\n", shouldLink: true },
  ])('buildReverseImportGraph handles $label (runtime edge: $shouldLink)', ({ statement, shouldLink }) => {
    const repo = makeTempDir();
    writeRepoFiles(repo, {
      'src/target.ts': 'export default 1;\nexport const A = 1;\nexport type B = string;\n',
      'src/consumer.ts': statement,
    });
    const graph = buildReverseImportGraph(repo);
    const importers = graph.reverseDeps['src/target.ts'] ?? [];
    if (shouldLink) {
      expect(importers).toContain('src/consumer.ts');
    } else {
      expect(importers).not.toContain('src/consumer.ts');
    }
  });

  it('applies src/cli.ts hub-barrier only when leaf module already has direct tests', () => {
    const repo = makeTempDir();
    writeRepoFiles(repo, {
      'src/leaf.ts': 'export const LEAF = 1;\n',
      'src/cli-helper.ts': 'export const CLI_HELPER = 1;\n',
      'src/cli.ts': "export { LEAF } from './leaf.js';\nexport { CLI_HELPER } from './cli-helper.js';\n",
      'tests/leaf.test.ts': "import { LEAF } from '../src/leaf.js';\nexport { LEAF };\n",
      'tests/cli-a.test.ts': "import { LEAF } from '../src/cli.js';\nexport { LEAF };\n",
      'tests/cli-b.test.ts': "import { CLI_HELPER } from '../src/cli.js';\nexport { CLI_HELPER };\n",
      'tests/observability/cost/usage-cost-roi.test.ts': 'export const ROI = 1;\n',
      'tests/unrelated.test.ts': 'export const UNRELATED = 1;\n',
    });

    const leafRes = resolveTestSelection({ repoRoot: repo, changedFiles: ['src/leaf.ts'], env: {} });
    expect(leafRes.mode).toBe('scoped');
    expect(leafRes.selectedTests).toEqual(['tests/leaf.test.ts']);

    const helperRes = resolveTestSelection({ repoRoot: repo, changedFiles: ['src/cli-helper.ts'], env: {} });
    expect(helperRes.mode).toBe('scoped');
    expect(helperRes.selectedTests).toEqual(['tests/cli-a.test.ts', 'tests/cli-b.test.ts', 'tests/observability/cost/usage-cost-roi.test.ts']);

    const cliRes = resolveTestSelection({ repoRoot: repo, changedFiles: ['src/cli.ts'], env: {} });
    expect(cliRes.mode).toBe('scoped');
    expect(cliRes.selectedTests).toEqual(['tests/cli-a.test.ts', 'tests/cli-b.test.ts', 'tests/observability/cost/usage-cost-roi.test.ts']);
  });

  it('detects git-changed files excluding .crucible-runtime and uses them as runCli fallback', async () => {
    const nonGitDir = makeTempDir();
    expect(detectGitChangedFiles(nonGitDir)).toBeNull();

    const repo = await gitRepoFactory.cloneRepo({ linkNodeModules: false });
    tempDirs.push(repo);
    expect(detectGitChangedFiles(repo)).toEqual([]);

    const pureFallback = resolveTestSelection({ repoRoot: repo, env: {} });
    expect(pureFallback.mode).toBe('full');
    expect(pureFallback.reason).toBe('full (no changed file scope)');

    await runGit(repo, ['checkout', '-b', 'feature/test-scope']);
    writeRepoFiles(repo, { 'src/a.ts': 'export const A = 2;\n' });
    await runGit(repo, ['add', 'src/a.ts']);
    await runGit(repo, ['commit', '-m', 'update a']);

    writeRepoFiles(repo, {
      'tests/other.test.ts': 'export const OTHER = 2;\n',
      'src/new-untracked.ts': 'export const NEW = 1;\n',
      '.crucible-runtime/temp.json': '{}\n',
    });

    expect(detectGitChangedFiles(repo)).toEqual([
      'src/a.ts',
      'src/new-untracked.ts',
      'tests/other.test.ts',
    ]);

    // Remove untracked unmapped file so dry-run selects scoped tests cleanly.
    fs.rmSync(path.join(repo, 'src/new-untracked.ts'), { force: true });

    const runDryJson = async (argv: string[], env: NodeJS.ProcessEnv): Promise<TestSelectionResult> => {
      const lines: string[] = [];
      const logSpy = vi.spyOn(console, 'log').mockImplementation((msg?: unknown) => {
        lines.push(String(msg ?? ''));
      });
      try {
        const code = await runCli(argv, { repoRoot: repo, env });
        expect(code).toBe(0);
      } finally {
        logSpy.mockRestore();
      }
      return JSON.parse(lines.join('\n')) as TestSelectionResult;
    };

    const autoSelected = await runDryJson(['--dry-run', '--json'], {});
    expect(autoSelected.mode).toBe('scoped');
    expect(autoSelected.changedFiles).toEqual(['src/a.ts', 'tests/other.test.ts']);
    expect(autoSelected.selectedTests).toEqual(['tests/a.test.ts', 'tests/b.test.ts', 'tests/other.test.ts']);

    const fullFlag = await runDryJson(['--dry-run', '--json', '--full'], {});
    expect(fullFlag.mode).toBe('full');
    expect(fullFlag.reason).toBe('full (forced)');

    const changedFlag = await runDryJson(['--dry-run', '--json', '--changed', 'tests/other.test.ts'], {});
    expect(changedFlag.mode).toBe('scoped');
    expect(changedFlag.selectedTests).toEqual(['tests/other.test.ts']);

    const envOverrides: Array<[NodeJS.ProcessEnv, string]> = [
      [{ CRUCIBLE_CHANGED_FILES: '["tests/other.test.ts"]' }, 'scoped'],
      [{ CRUCIBLE_TEST_FULL: '1' }, 'full'],
      [{ CRUCIBLE_VERIFY_FULL_SCOPE: '1' }, 'full'],
      [{ CRUCIBLE_CHANGED_FILES_OVERFLOW: '1' }, 'full'],
    ];
    for (const [env, expectedMode] of envOverrides) {
      const overridden = await runDryJson(['--dry-run', '--json'], env);
      expect(overridden.mode).toBe(expectedMode);
      expect(overridden.changedFiles).not.toEqual(['src/a.ts', 'tests/other.test.ts']);
    }
  });

  it('merges scoped test durations into test-durations.json without erasing prior history', () => {
    const dir = makeTempDir();
    const cachePath = path.join(dir, '.crucible-runtime', 'test-durations.json');

    const first = updateTestDurationCache(cachePath, {
      recordedAt: '2026-12-21T00:00:00.000Z',
      files: [
        { file: 'tests/a.test.ts', durationMs: 1200.4 },
        { file: 'tests/b.test.ts', durationMs: 3500 },
      ],
    });
    expect(first).toEqual({
      schemaVersion: 'crucible-test-durations-v1',
      updatedAt: '2026-12-21T00:00:00.000Z',
      durations: {
        'tests/a.test.ts': 1200,
        'tests/b.test.ts': 3500,
      },
    });

    const second = updateTestDurationCache(cachePath, {
      recordedAt: '2026-12-21T00:01:00.000Z',
      files: [
        { file: 'tests\\a.test.ts', durationMs: 900 },
        { file: 'tests/c.test.ts', durationMs: 400 },
      ],
    });
    expect(second.durations).toEqual({
      'tests/a.test.ts': 900,
      'tests/b.test.ts': 3500,
      'tests/c.test.ts': 400,
    });
    expect(JSON.parse(fs.readFileSync(cachePath, 'utf8'))).toEqual(second);

    // Recovers cleanly from corrupt cache content.
    fs.writeFileSync(cachePath, '{invalid-json', 'utf8');
    const recovered = updateTestDurationCache(cachePath, {
      recordedAt: '2026-12-21T00:02:00.000Z',
      files: [{ file: 'tests/d.test.ts', durationMs: 250 }],
    });
    expect(recovered.durations).toEqual({ 'tests/d.test.ts': 250 });
  });

  it('invokes git without a fixed timeout in resolveCandidateBinding and detectGitChangedFiles', () => {
    const calls: Array<{ command: string; args: readonly string[] | undefined; opts: Record<string, unknown> | undefined }> = [];
    const stubSpawn = ((command: string, args?: readonly string[], opts?: Record<string, unknown>) => {
      calls.push({ command, args, opts });
      const cmd = args?.join(' ') ?? '';
      let stdout = '';
      if (cmd.includes('rev-parse --is-inside-work-tree')) stdout = 'true\n';
      else if (cmd.includes('rev-parse HEAD')) stdout = `${'a'.repeat(40)}\n`;
      return { status: 0, stdout, stderr: '', pid: 1, output: [null, stdout, ''], signal: null };
    }) as unknown as typeof import('node:child_process').spawnSync;

    const binding = resolveCandidateBinding(REPO_ROOT, stubSpawn);
    expect(binding?.headCommit).toBe('a'.repeat(40));
    const bindingCount = calls.length;
    expect(bindingCount).toBeGreaterThan(0);

    const changed = detectGitChangedFiles(REPO_ROOT, stubSpawn);
    expect(changed).toEqual([]);
    expect(calls.length).toBeGreaterThan(bindingCount);

    for (const call of calls) {
      expect(call.command).toBe('git');
      expect(call.opts?.['windowsHide']).toBe(true);
      expect(call.opts?.['timeout']).toBeUndefined();
    }
  });

  it('classifies unit vs integration layers, filters resolveTestSelection by layer, and rejects invalid --layer values', async () => {
    const repo = makeTempDir('crucible-layers-');
    writeRepoFiles(repo, {
      'src/pure.ts': 'export const PURE = 1;\n',
      'src/io.ts': 'export const IO = 2;\n',
      'tests/pure.test.ts': "import { PURE } from '../src/pure.js';\nexport { PURE };\n",
      'tests/io.test.ts': "import { IO } from '../src/io.js';\nimport { runGit } from '../src/worktree.js';\nexport { IO, runGit };\n",
      'tests/explicit.int.test.ts': 'export const X = 1;\n',
      'tests/directive.test.ts': "// @crucible-layer integration\nexport const D = 1;\n",
      'tests/override-unit.test.ts': "// @crucible-layer unit\nimport { spawnSync } from 'node:child_process';\nexport { spawnSync };\n",
    });

    expect(classifyTestLayer(repo, 'tests/pure.test.ts')).toBe('unit');
    expect(classifyTestLayer(repo, 'tests/io.test.ts')).toBe('integration');
    expect(classifyTestLayer(repo, 'tests/explicit.int.test.ts')).toBe('integration');
    expect(classifyTestLayer(repo, 'tests/directive.test.ts')).toBe('integration');
    expect(classifyTestLayer(repo, 'tests/override-unit.test.ts')).toBe('unit');

    const unitFull = resolveTestSelection({ repoRoot: repo, forceFull: true, layer: 'unit', env: {} });
    expect(unitFull.mode).toBe('full');
    expect(unitFull.layer).toBe('unit');
    expect(unitFull.selectedTests).toEqual(['tests/override-unit.test.ts', 'tests/pure.test.ts']);

    const intSkipped = resolveTestSelection({ repoRoot: repo, changedFiles: ['src/pure.ts'], layer: 'integration', env: {} });
    expect(intSkipped.mode).toBe('skipped');
    expect(intSkipped.layer).toBe('integration');
    expect(intSkipped.selectedTests).toEqual([]);

    const intScoped = resolveTestSelection({ repoRoot: repo, changedFiles: ['src/io.ts'], layer: 'integration', env: {} });
    expect(intScoped.mode).toBe('scoped');
    expect(intScoped.selectedTests).toEqual(['tests/io.test.ts']);

    expect(() => resolveTestSelection({ repoRoot: repo, layer: 'bogus' as 'unit', env: {} })).toThrow(/Invalid test layer/);
    await expect(runCli(['--layer', 'bogus', '--dry-run'], { repoRoot: repo, env: {} })).rejects.toThrow(/--layer requires one of/);
    await expect(runCli(['--layer=bogus', '--dry-run'], { repoRoot: repo, env: {} })).rejects.toThrow(/--layer requires one of/);
  });
});
