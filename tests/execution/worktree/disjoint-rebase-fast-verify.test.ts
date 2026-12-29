import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, loadConfig } from '../../../src/config.js';
import { readTaskStatus, writeTaskStatus } from '../../../src/infrastructure/database/state-snapshot.js';
import type { CrucibleConfig, VerifyCommandConfig, VerifyEvidenceReceipt } from '../../../src/types.js';
import { acceptWorktree, getWorktreePath, runGit, startWorktree, verifyWorktreeTask } from '../../../src/execution/worktree/worktree.js';
import { cleanupTempDirs, createCachedGitRepoFactory } from '../../helpers/git-repo-fixture.js';

interface TraceEntry {
  step: string;
  tier?: string;
  fullScope?: string;
  changedFiles?: string[];
}

const tempDirs: string[] = [];

const repoFactory = createCachedGitRepoFactory({
  prefix: 'crucible-disjoint-fast-',
  userName: 'Crucible Disjoint Test',
  userEmail: 'disjoint@crucible.local',
  populate: (repo) => {
    fs.writeFileSync(path.join(repo, '.gitignore'), '.crucible-runtime/\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'package.json'),
      JSON.stringify({ name: 'disjoint-fast-demo', version: '0.1.0', type: 'module' }, null, 2),
      'utf8',
    );
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(DEFAULT_CONFIG, null, 2), 'utf8');
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'sub-a'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'sub-b'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'sub-a', 'a.ts'), 'export const A = 1;\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'src', 'sub-b', 'b.ts'),
      Array.from({ length: 12 }, (_, i) => `export const B_${i + 1} = ${i + 1};`).join('\n') + '\n',
      'utf8',
    );
  },
});

afterEach(() => {
  cleanupTempDirs(tempDirs);
});

afterAll(() => {
  repoFactory.dispose();
});

function makeIsolatedEnv(brainDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, CRUCIBLE_AGY_BRAIN_DIR: brainDir };
  delete env['CRUCIBLE_TIMEOUT_MS'];
  delete env['CRUCIBLE_VERIFY_LOCK'];
  return env;
}

function makeTraceCmd(traceFile: string, stepName: string): string {
  const traceNorm = traceFile.replace(/\\/g, '/');
  const traceDir = path.dirname(traceNorm);
  return `node -e "const fs=require('fs');const r={step:'${stepName}',tier:process.env.CRUCIBLE_VERIFY_TIER,fullScope:process.env.CRUCIBLE_VERIFY_FULL_SCOPE,changedFiles:process.env.CRUCIBLE_CHANGED_FILES?JSON.parse(process.env.CRUCIBLE_CHANGED_FILES):undefined};fs.mkdirSync('${traceDir}',{recursive:true});fs.appendFileSync('${traceNorm}',JSON.stringify(r)+'\\n')"`;
}

function readTrace(traceFile: string): TraceEntry[] {
  if (!fs.existsSync(traceFile)) return [];
  const raw = fs.readFileSync(traceFile, 'utf8').trim();
  if (!raw) return [];
  return raw.split(/\r?\n/).map((line) => JSON.parse(line) as TraceEntry);
}

function readEvidence(repo: string, slug: string): VerifyEvidenceReceipt {
  const p = path.join(repo, '.crucible-runtime', 'verify-evidence', `${slug}.json`);
  return JSON.parse(fs.readFileSync(p, 'utf8')) as VerifyEvidenceReceipt;
}

async function setupScenario(opts: {
  slug: string;
  allowDisjointRebaseFastVerify?: boolean;
  configPatch?: Partial<CrucibleConfig>;
  verifyCommands: (traceFile: string) => VerifyCommandConfig[];
  candFile?: string;
  candUpdate?: (prev: string) => string;
  baseFile?: string;
  baseUpdate?: (prev: string) => string;
  preVerify?: 'full' | 'fast' | 'none' | 'tamper-surface';
}): Promise<{
  repo: string;
  brainDir: string;
  traceFile: string;
  config: CrucibleConfig;
  env: NodeJS.ProcessEnv;
}> {
  const repo = await repoFactory.cloneRepo({ linkNodeModules: false });
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-disjoint-brain-'));
  tempDirs.push(repo, brainDir);
  const env = makeIsolatedEnv(brainDir);
  const traceFile = path.join(repo, '.crucible-runtime', `trace-${opts.slug}.jsonl`);

  const config: CrucibleConfig = {
    ...structuredClone(DEFAULT_CONFIG),
    ...opts.configPatch,
    maxProductionLines: 0,
    verifyCommands: opts.verifyCommands(traceFile),
    ...(opts.allowDisjointRebaseFastVerify !== undefined
      ? { allowDisjointRebaseFastVerify: opts.allowDisjointRebaseFastVerify }
      : {}),
  };
  fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(config, null, 2), 'utf8');
  await runGit(repo, ['add', 'crucible.config.json']);
  await runGit(repo, ['commit', '-m', 'configure test repo']);

  const candFile = opts.candFile ?? 'src/sub-b/b.ts';
  fs.writeFileSync(path.join(repo, 'specs', `${opts.slug}.md`), `# ${opts.slug}\n\n## Target Scope\n\n- \`${candFile}\`\n`, 'utf8');
  const wt = await startWorktree({ repoRoot: repo, slug: opts.slug });
  const candAbs = path.join(wt.worktreePath, candFile);
  fs.mkdirSync(path.dirname(candAbs), { recursive: true });
  const prevCand = fs.existsSync(candAbs) ? fs.readFileSync(candAbs, 'utf8') : '';
  const nextCand = opts.candUpdate ? opts.candUpdate(prevCand) : `${prevCand}export const CAND = 1;\n`;
  fs.writeFileSync(candAbs, nextCand, 'utf8');
  await runGit(wt.worktreePath, ['add', '.']);
  await runGit(wt.worktreePath, ['commit', '-m', `feat(${opts.slug}): candidate change`]);

  const preVerify = opts.preVerify ?? 'full';
  if (preVerify === 'full' || preVerify === 'fast' || preVerify === 'tamper-surface') {
    const res = await verifyWorktreeTask({
      repoRoot: repo,
      slug: opts.slug,
      config,
      tier: preVerify === 'fast' ? 'fast' : 'full',
    });
    expect(res.passed).toBe(true);
    if (preVerify === 'tamper-surface') {
      const st = readTaskStatus(repo, opts.slug)!;
      const tamperedReceipt = st.verification?.gateReceipt
        ? { ...st.verification.gateReceipt, surfaceHash: '0'.repeat(64) }
        : undefined;
      writeTaskStatus(repo, {
        ...st,
        ...(tamperedReceipt ? { gateReceipt: tamperedReceipt } : {}),
        ...(st.verification
          ? { verification: { ...st.verification, ...(tamperedReceipt ? { gateReceipt: tamperedReceipt } : {}) } }
          : {}),
      });
    }
  }

  const baseFile = opts.baseFile ?? 'src/sub-a/a.ts';
  const baseAbs = path.join(repo, baseFile);
  fs.mkdirSync(path.dirname(baseAbs), { recursive: true });
  const prevBase = fs.existsSync(baseAbs) ? fs.readFileSync(baseAbs, 'utf8') : '';
  const nextBase = opts.baseUpdate ? opts.baseUpdate(prevBase) : `${prevBase}export const BASE_ADV = 1;\n`;
  fs.writeFileSync(baseAbs, nextBase, 'utf8');
  await runGit(repo, ['add', baseFile]);
  await runGit(repo, ['commit', '-m', `chore: advance base (${baseFile})`]);

  // Clear pre-rebase trace so assertions inspect only the acceptWorktree verification pass.
  fs.rmSync(traceFile, { force: true });
  return { repo, brainDir, traceFile, config, env };
}

const domainVerifyCommands = (traceFile: string): VerifyCommandConfig[] => [
  { name: 'fast-check', command: makeTraceCmd(traceFile, 'fast-check'), tier: 'fast' },
  { name: 'full-a', command: makeTraceCmd(traceFile, 'full-a'), tier: 'full', whenChanged: ['src/sub-a/**'] },
  { name: 'full-b', command: makeTraceCmd(traceFile, 'full-b'), tier: 'full', whenChanged: ['src/sub-b/**'] },
];

const unscopedFullVerifyCommands = (traceFile: string): VerifyCommandConfig[] => [
  { name: 'fast-check', command: makeTraceCmd(traceFile, 'fast-check'), tier: 'fast' },
  { name: 'full-all', command: makeTraceCmd(traceFile, 'full-all'), tier: 'full' },
];

describe('disjoint-rebase-fast-verify', () => {
  it('parses allowDisjointRebaseFastVerify booleans, omits when unset, and rejects non-booleans', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-fast-verify-cfg-'));
    tempDirs.push(dir);
    const cfgPath = path.join(dir, 'crucible.config.json');

    expect('allowDisjointRebaseFastVerify' in loadConfig(dir, {})).toBe(false);
    expect(Object.keys(loadConfig(dir, {}))).toEqual(Object.keys(DEFAULT_CONFIG));

    for (const flag of [true, false]) {
      fs.writeFileSync(cfgPath, JSON.stringify({ allowDisjointRebaseFastVerify: flag }), 'utf8');
      expect(loadConfig(dir, {}).allowDisjointRebaseFastVerify).toBe(flag);
    }

    for (const bad of ['true', 'yes', 1, 0, null, {}, []]) {
      fs.writeFileSync(cfgPath, JSON.stringify({ allowDisjointRebaseFastVerify: bad }), 'utf8');
      expect(() => loadConfig(dir, {})).toThrow(/allowDisjointRebaseFastVerify must be a boolean/);
    }
  });

  it('runs tier=fast after disjoint rebase and preserves passed pre-rebase full-tier steps', async () => {
    const { repo, brainDir, traceFile, env } = await setupScenario({
      slug: 'disjoint-eligible',
      allowDisjointRebaseFastVerify: true,
      verifyCommands: domainVerifyCommands,
      baseFile: 'src/sub-a/a.ts',
      candFile: 'src/sub-b/b.ts',
    });

    const accepted = await acceptWorktree({ repoRoot: repo, slug: 'disjoint-eligible', brainDir, env });
    expect(accepted.mergedCommitSha).toMatch(/^[0-9a-f]{40}$/);

    const trace = readTrace(traceFile);
    expect(trace).toHaveLength(1);
    expect(trace[0]).toMatchObject({ step: 'fast-check', tier: 'fast' });
    expect(trace[0]?.fullScope).toBeUndefined();

    const evidence = readEvidence(repo, 'disjoint-eligible');
    expect(evidence.passed).toBe(true);
    expect(evidence.accepted).toBe(true);
    expect(evidence.steps.find((s) => s.step === 'fast-check')).toMatchObject({ passed: true });
    expect(evidence.steps.find((s) => s.step === 'fast-check')?.skipped).toBeUndefined();
    expect(evidence.steps.find((s) => s.step === 'full-b')).toMatchObject({ passed: true });
    expect(evidence.steps.find((s) => s.step === 'full-b')?.skipped).toBeUndefined();
    expect(evidence.steps.find((s) => s.step === 'full-a')).toMatchObject({ passed: true, skipped: true });
  });

  it('runs tier=fast when base only advances governance files even with an unscoped tier=full command', async () => {
    const { repo, brainDir, traceFile, env } = await setupScenario({
      slug: 'gov-only-base',
      allowDisjointRebaseFastVerify: true,
      verifyCommands: unscopedFullVerifyCommands,
      baseFile: 'specs/unrelated.md',
      baseUpdate: () => '# unrelated spec\n',
      candFile: 'src/sub-b/b.ts',
    });

    await acceptWorktree({ repoRoot: repo, slug: 'gov-only-base', brainDir, env });
    const trace = readTrace(traceFile);
    expect(trace).toHaveLength(1);
    expect(trace[0]).toMatchObject({ step: 'fast-check', tier: 'fast' });
    expect(trace[0]?.fullScope).toBeUndefined();

    const evidence = readEvidence(repo, 'gov-only-base');
    expect(evidence.steps.find((s) => s.step === 'full-all')).toMatchObject({ passed: true });
    expect(evidence.steps.find((s) => s.step === 'full-all')?.skipped).toBeUndefined();
  });

  it('runs tier=fast for disjoint non-hotspot changes with an unscoped tier=full command and inherits full-all', async () => {
    const { repo, brainDir, traceFile, env } = await setupScenario({
      slug: 'disjoint-unscoped-full',
      allowDisjointRebaseFastVerify: true,
      verifyCommands: unscopedFullVerifyCommands,
      baseFile: 'src/sub-a/a.ts',
      candFile: 'src/sub-b/b.ts',
    });

    await acceptWorktree({ repoRoot: repo, slug: 'disjoint-unscoped-full', brainDir, env });
    const trace = readTrace(traceFile);
    expect(trace).toHaveLength(1);
    expect(trace[0]).toMatchObject({ step: 'fast-check', tier: 'fast' });
    expect(trace[0]?.fullScope).toBeUndefined();

    const evidence = readEvidence(repo, 'disjoint-unscoped-full');
    expect(evidence.steps.find((s) => s.step === 'full-all')).toMatchObject({ passed: true });
    expect(evidence.steps.find((s) => s.step === 'full-all')?.skipped).toBeUndefined();
  });

  it.each([
    {
      label: 'config omitted',
      slug: 'fb-omitted',
      allowDisjointRebaseFastVerify: undefined,
      verifyCommands: domainVerifyCommands,
      expectedFullScope: undefined,
      expectedChangedFiles: ['src/sub-a/a.ts', 'src/sub-b/b.ts'],
    },
    {
      label: 'config false',
      slug: 'fb-false',
      allowDisjointRebaseFastVerify: false,
      verifyCommands: domainVerifyCommands,
      expectedFullScope: undefined,
      expectedChangedFiles: ['src/sub-a/a.ts', 'src/sub-b/b.ts'],
    },
    {
      label: 'disjoint files hitting same full whenChanged glob',
      slug: 'fb-same-glob',
      allowDisjointRebaseFastVerify: true,
      verifyCommands: domainVerifyCommands,
      baseFile: 'src/sub-b/other.ts',
      candFile: 'src/sub-b/b.ts',
      expectedFullScope: undefined,
      expectedChangedFiles: ['src/sub-b/b.ts', 'src/sub-b/other.ts'],
    },
    {
      label: 'base changes shared hotspot file',
      slug: 'fb-hotspot-base',
      allowDisjointRebaseFastVerify: true,
      verifyCommands: unscopedFullVerifyCommands,
      baseFile: 'src/types.ts',
      candFile: 'src/sub-b/b.ts',
      expectedFullScope: undefined,
      expectedChangedFiles: ['src/sub-b/b.ts', 'src/types.ts'],
    },
    {
      label: 'candidate changes shared hotspot file',
      slug: 'fb-hotspot-cand',
      allowDisjointRebaseFastVerify: true,
      verifyCommands: unscopedFullVerifyCommands,
      baseFile: 'src/sub-a/a.ts',
      candFile: 'src/types.ts',
      expectedFullScope: undefined,
      expectedChangedFiles: ['src/sub-a/a.ts', 'src/types.ts'],
    },
    {
      label: 'overlapping file change with clean rebase',
      slug: 'fb-overlap',
      allowDisjointRebaseFastVerify: true,
      verifyCommands: domainVerifyCommands,
      baseFile: 'src/sub-b/b.ts',
      baseUpdate: (prev: string) => prev.replace('export const B_1 = 1;', 'export const B_1 = 100;'),
      candFile: 'src/sub-b/b.ts',
      candUpdate: (prev: string) => prev.replace('export const B_12 = 12;', 'export const B_12 = 1200;'),
      expectedFullScope: undefined,
      expectedChangedFiles: ['src/sub-b/b.ts'],
    },
    {
      label: 'missing pre-rebase verification',
      slug: 'fb-no-preverify',
      allowDisjointRebaseFastVerify: true,
      verifyCommands: domainVerifyCommands,
      preVerify: 'none' as const,
      expectedFullScope: '1',
    },
    {
      label: 'mismatched pre-rebase gateReceipt surfaceHash',
      slug: 'fb-bad-receipt',
      allowDisjointRebaseFastVerify: true,
      verifyCommands: domainVerifyCommands,
      preVerify: 'tamper-surface' as const,
      expectedFullScope: '1',
    },
    {
      label: 'pre-rebase verify ran tier=fast only',
      slug: 'fb-preverify-fast',
      allowDisjointRebaseFastVerify: true,
      verifyCommands: domainVerifyCommands,
      preVerify: 'fast' as const,
      expectedFullScope: '1',
    },
    {
      label: 'verifyCommands has no tier=full command',
      slug: 'fb-no-full-cmd',
      allowDisjointRebaseFastVerify: true,
      verifyCommands: (traceFile: string): VerifyCommandConfig[] => [
        { name: 'fast-check', command: makeTraceCmd(traceFile, 'fast-check'), tier: 'fast' },
      ],
      expectedFullScope: undefined,
      expectedChangedFiles: ['src/sub-a/a.ts', 'src/sub-b/b.ts'],
    },
  ])('falls back to tier=full (fullScope=$expectedFullScope) when: $label', async (caseDef) => {
    const { repo, brainDir, traceFile, env } = await setupScenario({
      slug: caseDef.slug,
      ...(caseDef.allowDisjointRebaseFastVerify !== undefined
        ? { allowDisjointRebaseFastVerify: caseDef.allowDisjointRebaseFastVerify }
        : {}),
      verifyCommands: caseDef.verifyCommands,
      ...(caseDef.baseFile ? { baseFile: caseDef.baseFile } : {}),
      ...(caseDef.baseUpdate ? { baseUpdate: caseDef.baseUpdate } : {}),
      ...(caseDef.candFile ? { candFile: caseDef.candFile } : {}),
      ...(caseDef.candUpdate ? { candUpdate: caseDef.candUpdate } : {}),
      ...(caseDef.preVerify ? { preVerify: caseDef.preVerify } : {}),
    });

    const accepted = await acceptWorktree({ repoRoot: repo, slug: caseDef.slug, brainDir, env });
    expect(accepted.mergedCommitSha).toMatch(/^[0-9a-f]{40}$/);

    const trace = readTrace(traceFile);
    expect(trace.length).toBeGreaterThan(0);
    for (const entry of trace) {
      expect(entry.tier).toBe('full');
      expect(entry.fullScope).toBe(caseDef.expectedFullScope);
      if (caseDef.expectedChangedFiles) {
        for (const expectedFile of caseDef.expectedChangedFiles) {
          expect(entry.changedFiles).toContain(expectedFile);
        }
      }
    }
  });

  it.each([
    {
      label: 'post-rebase verify failure (VERIFY_FAILED)',
      slug: 'post-rebase-verify-fail-sha',
      verifyCommands: (): VerifyCommandConfig[] => [
        {
          name: 'fail-on-base-adv',
          command: `node -e "const fs=require('fs');process.exit(fs.readFileSync('src/sub-a/a.ts','utf8').includes('BASE_ADV')?1:0)"`,
        },
      ],
      expectedPhase: 'VERIFY_FAILED' as const,
      expectedError: /Verification failed for "post-rebase-verify-fail-sha" after rebasing onto "main"/,
    },
    {
      label: 'post-rebase pending E2E requalification (STARTED)',
      slug: 'post-rebase-e2e-pending-sha',
      configPatch: {
        e2e: {
          enabled: true,
          command: 'node -e "process.exit(0)"',
          evidenceGlobs: ['.crucible-runtime/e2e/**'],
          whenChanged: ['src/sub-b/**'],
        },
      },
      verifyCommands: (): VerifyCommandConfig[] => [
        { name: 'ok', command: 'node -e "process.exit(0)"' },
      ],
      expectedPhase: 'STARTED' as const,
      expectedError: /requires requalification of Layer-2 E2E verification/,
    },
  ])('persists rebased baseSha as initialHeadSha on $label', async (caseDef) => {
    const { repo, brainDir, env } = await setupScenario({
      slug: caseDef.slug,
      ...(caseDef.configPatch ? { configPatch: caseDef.configPatch } : {}),
      verifyCommands: caseDef.verifyCommands,
      preVerify: 'none',
    });

    const staleInitialSha = await runGit(getWorktreePath(repo, caseDef.slug), ['rev-parse', 'HEAD']);
    const baseSha = await runGit(repo, ['rev-parse', 'main']);
    const prev = readTaskStatus(repo, caseDef.slug)!;
    writeTaskStatus(repo, { ...prev, initialHeadSha: staleInitialSha });

    await expect(acceptWorktree({ repoRoot: repo, slug: caseDef.slug, brainDir, env })).rejects.toThrow(caseDef.expectedError);

    const updated = readTaskStatus(repo, caseDef.slug);
    expect(updated?.phase).toBe(caseDef.expectedPhase);
    expect(updated?.initialHeadSha).toBe(baseSha);
    expect(updated?.initialHeadSha).not.toBe(staleInitialSha);
  });
});
