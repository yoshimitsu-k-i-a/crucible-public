import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { configDefaults } from 'vitest/config';
import type { Vitest, WorkspaceSpec } from 'vitest/node';
import vitestConfig, {
  DEFAULT_MAX_VITEST_WORKERS,
  ProfileLptSequencer,
  resolveVitestMaxWorkers,
  sortSpecsByProfileDuration,
} from '../../../vitest.config.js';

const repoRoot = path.resolve(import.meta.dirname, '../../..');
const vitestBin = path.join(repoRoot, 'node_modules', 'vitest', 'vitest.mjs');
const tempDirs: string[] = [];

function listVitestFiles(args: string[], rootDir = repoRoot): string[] {
  const stdout = execFileSync(
    process.execPath,
    [vitestBin, 'list', '--filesOnly', ...args],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => (path.isAbsolute(line) ? path.relative(rootDir, line) : line).replace(/\\/g, '/'));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('vitest.config.ts', () => {
  it('keeps the Vite cache inside the worktree even when node_modules is shared', () => {
    expect(vitestConfig.cacheDir).toBe(path.join(repoRoot, '.crucible-runtime', 'vite'));
  });

  it('disables testTimeout and hookTimeout without setting teardownTimeout to 0', () => {
    expect(vitestConfig.test?.testTimeout).toBe(0);
    expect(vitestConfig.test?.hookTimeout).toBe(0);
    expect(vitestConfig.test?.teardownTimeout).not.toBe(0);
  });

  it('restricts include to tests/**/*.test.ts and excludes runtime and build artifacts', () => {
    expect(vitestConfig.test?.include).toEqual(['tests/**/*.test.ts']);
    const exclude = vitestConfig.test?.exclude ?? [];
    for (const pattern of [
      ...configDefaults.exclude,
      '.crucible-runtime/**',
      'dist/**',
      'vscode-extension/dist/**',
    ]) {
      expect(exclude).toContain(pattern);
    }
  });

  it('discovers only tests/*.test.ts at repo root and excludes runtime/dist directories', () => {
    const files = listVitestFiles([]);
    expect(files.length).toBeGreaterThan(0);
    expect(files).toContain('tests/verification/evidence/vitest-config.test.ts');
    for (const file of files) {
      expect(file).toMatch(/^tests\/.*\.test\.ts$/);
      expect(file).not.toMatch(/(^|\/)(\.crucible-runtime|dist|vscode-extension\/dist)\//);
    }
  });

  it('excludes .crucible-runtime, dist, and vscode-extension/dist while keeping __crucible_blind_ tests', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-vitest-cfg-'));
    tempDirs.push(tmpDir);

    const candidateFiles = [
      'tests/sample.test.ts',
      'tests/__crucible_blind_sample__.test.ts',
      '.crucible-runtime/backups/x/tests/leak.test.ts',
      'dist/leak.test.ts',
      'vscode-extension/dist/leak.test.ts',
    ];
    for (const relPath of candidateFiles) {
      const fullPath = path.join(tmpDir, relPath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, 'export {};\n', 'utf8');
    }

    const discovered = listVitestFiles(
      ['--root', tmpDir, '--config', path.join(repoRoot, 'vitest.config.ts')],
      tmpDir,
    ).sort();

    expect(discovered).toEqual([
      'tests/__crucible_blind_sample__.test.ts',
      'tests/sample.test.ts',
    ]);
  });

  it('caps maxWorkers at 12 by default with minWorkers set to 1 to avoid Tinypool range conflicts', () => {
    const cpuCount = typeof os.availableParallelism === 'function'
      ? os.availableParallelism()
      : os.cpus().length;
    const expectedMax = resolveVitestMaxWorkers(cpuCount);

    const minWorkers = vitestConfig.test?.minWorkers;
    const maxWorkers = vitestConfig.test?.maxWorkers;

    expect(DEFAULT_MAX_VITEST_WORKERS).toBe(12);
    expect(minWorkers).toBe(1);
    expect(maxWorkers).toBe(resolveVitestMaxWorkers());
    expect(maxWorkers).toBe(expectedMax);
    expect(Number.isInteger(maxWorkers)).toBe(true);
    expect(maxWorkers).toBeGreaterThanOrEqual(1);
    if (!process.env['CRUCIBLE_VITEST_MAX_WORKERS']) {
      expect(maxWorkers).toBeLessThanOrEqual(DEFAULT_MAX_VITEST_WORKERS);
    }
    expect(minWorkers).toBeLessThanOrEqual(maxWorkers as number);
  });

  it.each([
    { cpuCount: 24, envMaxWorkers: '', expected: 12 },
    { cpuCount: 4, envMaxWorkers: '', expected: 3 },
    { cpuCount: 1, envMaxWorkers: '', expected: 1 },
    { cpuCount: 24, envMaxWorkers: '16', expected: 16 },
    { cpuCount: 24, envMaxWorkers: ' 16 ', expected: 16 },
    { cpuCount: 8, envMaxWorkers: '99', expected: 7 },
    { cpuCount: 24, envMaxWorkers: '0', expected: 12 },
    { cpuCount: 24, envMaxWorkers: '-4', expected: 12 },
    { cpuCount: 24, envMaxWorkers: 'abc', expected: 12 },
    { cpuCount: 24, envMaxWorkers: '3.5', expected: 12 },
    { cpuCount: 8, envMaxWorkers: 'abc', expected: 7 },
  ])('resolveVitestMaxWorkers($cpuCount, $envMaxWorkers) -> $expected', ({ cpuCount, envMaxWorkers, expected }) => {
    expect(resolveVitestMaxWorkers(cpuCount, envMaxWorkers)).toBe(expected);
  });

  it('initializes Vitest and Tinypool cleanly with capped workers and CLI overrides', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-vitest-pool-'));
    tempDirs.push(tmpDir);

    const testFile = path.join(tmpDir, 'tests', 'smoke.test.ts');
    fs.mkdirSync(path.dirname(testFile), { recursive: true });
    fs.writeFileSync(
      testFile,
      [
        "import { afterAll, beforeAll, expect, it } from 'vitest';",
        'beforeAll(async () => { await new Promise((r) => setTimeout(r, 10)); });',
        'afterAll(async () => { await new Promise((r) => setTimeout(r, 10)); });',
        "it('runs cleanly', async () => { await new Promise((r) => setTimeout(r, 10)); expect(1 + 1).toBe(2); });",
        '',
      ].join('\n'),
      'utf8',
    );

    for (const extraArgs of [[], ['--maxWorkers', '1']]) {
      const output = execFileSync(
        process.execPath,
        [vitestBin, 'run', '--root', tmpDir, '--config', path.join(repoRoot, 'vitest.config.ts'), ...extraArgs],
        { cwd: repoRoot, encoding: 'utf8' },
      );
      expect(output).toContain('1 passed');
    }
  });

  it('configures ProfileLptSequencer as test.sequence.sequencer', () => {
    expect(vitestConfig.test?.sequence?.sequencer).toBe(ProfileLptSequencer);
  });

  it('sortSpecsByProfileDuration orders slowest first, places unknown last, breaks ties deterministically, and does not mutate input', () => {
    const rootDir = process.platform === 'win32' ? 'C:\\repo' : '/repo';
    const mkSpec = (rel: string) => ({
      moduleId: path.join(rootDir, rel),
      project: { config: { root: process.platform === 'win32' ? rootDir.toLowerCase() : rootDir } },
    });

    const input = [
      mkSpec('tests/unknown-b.test.ts'),
      mkSpec('tests/tie-b.test.ts'),
      mkSpec('tests/fast.test.ts'),
      mkSpec('tests/unknown-a.test.ts'),
      mkSpec('tests/slow.test.ts'),
      mkSpec('tests/tie-a.test.ts'),
    ];
    const snapshot = [...input];

    const durations = new Map<string, number>([
      ['tests/fast.test.ts', 200],
      ['tests/slow.test.ts', 5000],
      ['tests\\tie-b.test.ts', 1000],
      ['tests/tie-a.test.ts', 1000],
      ['tests/unknown-b.test.ts', Number.NaN],
      ['tests/unknown-a.test.ts', -5],
    ]);

    const sorted = sortSpecsByProfileDuration(input, durations, rootDir);
    expect(input).toEqual(snapshot);
    expect(sorted.map((s) => path.relative(rootDir, s.moduleId).replace(/\\/g, '/'))).toEqual([
      'tests/slow.test.ts',
      'tests/tie-a.test.ts',
      'tests/tie-b.test.ts',
      'tests/fast.test.ts',
      'tests/unknown-a.test.ts',
      'tests/unknown-b.test.ts',
    ]);

    const fromRecord = sortSpecsByProfileDuration(
      [mkSpec('tests/z.test.ts'), mkSpec('tests/a.test.ts')],
      { 'tests/z.test.ts': 50 },
      rootDir,
    );
    expect(fromRecord.map((s) => path.basename(s.moduleId))).toEqual(['z.test.ts', 'a.test.ts']);

    const emptyDurations = sortSpecsByProfileDuration(
      [mkSpec('tests/c.test.ts'), mkSpec('tests/a.test.ts'), mkSpec('tests/b.test.ts')],
      {},
      rootDir,
    );
    expect(emptyDurations.map((s) => path.basename(s.moduleId))).toEqual(['a.test.ts', 'b.test.ts', 'c.test.ts']);
  });

  it('ProfileLptSequencer prefers test-durations.json, falls back to test-profile.json, and handles corrupt/missing files', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-lpt-seq-'));
    tempDirs.push(tmpDir);
    const runtimeDir = path.join(tmpDir, '.crucible-runtime');
    fs.mkdirSync(runtimeDir, { recursive: true });

    const fakeCtx = { config: { root: tmpDir } } as unknown as Vitest;
    const sequencer = new ProfileLptSequencer(fakeCtx);
    const specs = ['tests/alpha.test.ts', 'tests/beta.test.ts', 'tests/gamma.test.ts'].map(
      (rel) => ({ moduleId: path.join(tmpDir, rel) }) as unknown as WorkspaceSpec,
    );
    const sortedNames = (result: WorkspaceSpec[]) => result.map((s) => path.basename(s.moduleId));

    // Missing both files -> deterministic path order
    expect(sortedNames(await sequencer.sort(specs))).toEqual(['alpha.test.ts', 'beta.test.ts', 'gamma.test.ts']);

    // Fallback to test-profile.json when test-durations.json is absent
    fs.writeFileSync(
      path.join(runtimeDir, 'test-profile.json'),
      JSON.stringify({
        files: [
          { file: 'tests/beta.test.ts', durationMs: 3000 },
          { file: 'tests/gamma.test.ts', durationMs: 500 },
        ],
      }),
      'utf8',
    );
    expect(sortedNames(await sequencer.sort(specs))).toEqual(['beta.test.ts', 'gamma.test.ts', 'alpha.test.ts']);

    // Prefer test-durations.json over test-profile.json
    fs.writeFileSync(
      path.join(runtimeDir, 'test-durations.json'),
      JSON.stringify({
        schemaVersion: 'crucible-test-durations-v1',
        durations: {
          'tests/gamma.test.ts': 9000,
          'tests/alpha.test.ts': 2000,
        },
      }),
      'utf8',
    );
    expect(sortedNames(await sequencer.sort(specs))).toEqual(['gamma.test.ts', 'alpha.test.ts', 'beta.test.ts']);

    // Corrupt test-durations.json falls back cleanly to test-profile.json
    fs.writeFileSync(path.join(runtimeDir, 'test-durations.json'), '{bad', 'utf8');
    expect(sortedNames(await sequencer.sort(specs))).toEqual(['beta.test.ts', 'gamma.test.ts', 'alpha.test.ts']);
  });
});
