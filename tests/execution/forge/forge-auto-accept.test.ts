import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../../../src/cli.js';
import { DEFAULT_CONFIG, loadConfig, parseAutoAcceptConfig, resolveAutoAcceptConfig } from '../../../src/config.js';
import {
  evaluateAutoAcceptEligibility,
  formatForgeDigest,
  getForgeLogRelPath,
  MAX_FORGE_DIGEST_LINES,
  runForgeTask,
  type ForgeAutoAcceptResult,
  type ForgeTaskResult,
} from '../../../src/execution/forge/forge.js';
import { submitOrchestratorRequest, claimNextOrchestratorDispatches } from '../../../src/orchestration/queue/orchestrator.js';
import { defaultImplWorker } from '../../../src/orchestration/dispatch/orchestrator-runner.js';
import { withStateDb } from '../../../src/infrastructure/database/state-db.js';
import { readTaskStatus, RUNTIME_OVERVIEW_REL_PATH, updateTaskOverview } from '../../../src/infrastructure/database/state-snapshot.js';
import type { AutoAcceptConfig, CrucibleConfig, OracleIntegrityReport, TaskComplexity, TrialRecord, VerificationResult } from '../../../src/types.js';
import { getBranchName, getWorktreePath, runGit } from '../../../src/execution/worktree/worktree.js';
import { cleanupTempDirs, createCachedGitRepoFactory } from '../../helpers/git-repo-fixture.js';

const tempDirsByTask = new Map<string, string[]>();

function trackTempDir(taskId: string, dir: string): void {
  const dirs = tempDirsByTask.get(taskId) ?? [];
  dirs.push(dir);
  tempDirsByTask.set(taskId, dirs);
}

const aaRepoFactory = createCachedGitRepoFactory({
  prefix: 'crucible-aa-repo-',
  userName: 'Crucible AutoAccept Test',
  userEmail: 'autoaccept@crucible.local',
  populate: (repo) => {
    const rawCfg: Record<string, unknown> = {
      ...structuredClone(DEFAULT_CONFIG),
      verifyCommands: [{ name: 'test', command: 'node test-runner.mjs' }],
    };
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'aa-demo', version: '0.1.0', type: 'module' }));
    fs.writeFileSync(path.join(repo, 'test-runner.mjs'), "import * as fs from 'node:fs';\nif (!fs.existsSync('src/seed.ts')) process.exit(1);\n");
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(rawCfg, null, 2));
    fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n.crucible-runtime/\n');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'seed.ts'), 'export const SEED = 1;\n');
  },
});

afterEach(({ task }) => {
  const dirs = tempDirsByTask.get(task.id);
  if (!dirs) return;
  tempDirsByTask.delete(task.id);
  cleanupTempDirs(dirs);
});

afterAll(() => {
  aaRepoFactory.dispose();
});

function mkTempDir(taskId: string, prefix = 'crucible-aa-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  trackTempDir(taskId, dir);
  return dir;
}

async function createTempGitRepo(taskId: string, autoMerge?: AutoAcceptConfig | boolean): Promise<{ repo: string; config: CrucibleConfig }> {
  const repo = await aaRepoFactory.cloneRepo();
  trackTempDir(taskId, repo);
  if (autoMerge !== undefined) {
    const rawCfg: Record<string, unknown> = {
      ...structuredClone(DEFAULT_CONFIG),
      verifyCommands: [{ name: 'test', command: 'node test-runner.mjs' }],
      autoMerge,
    };
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(rawCfg, null, 2));
    await runGit(repo, ['add', 'crucible.config.json']);
    await runGit(repo, ['commit', '-m', 'configure autoAccept']);
  }
  return { repo, config: loadConfig(repo, {}) };
}

function makeVerification(passed = true): VerificationResult {
  return {
    targetDir: '/tmp/wt',
    passed,
    productionFiles: 2,
    productionLines: 40,
    maxProductionLines: 0,
    steps: [{ step: 'test', passed, durationMs: 10, detail: passed ? 'ok' : 'failed' }],
  };
}

function makeTrial(overrides: Partial<TrialRecord> = {}): TrialRecord {
  return {
    schemaVersion: 'crucible-task-review-v1',
    slug: 'demo',
    specPath: 'specs/demo.md',
    baseRef: 'main',
    baseCommitSha: 'aaaaaaa1',
    candidateCommitSha: 'bbbbbbb2',
    mergedCommitSha: null,
    mode: 'both',
    deterministicPassed: true,
    overallRecommendation: 'APPROVE',
    canMerge: true,
    postMergeRegression: false,
    pendingEvaluators: [],
    evaluatorResults: [],
    createdAt: '2026-12-10T00:00:00Z',
    updatedAt: '2026-12-10T00:00:00Z',
    ...overrides,
  };
}

describe('autoAccept config parsing and resolution', () => {
  it('parses undefined, boolean shorthand, and valid structured objects while preserving DEFAULT_CONFIG keys', ({ task }) => {
    expect(parseAutoAcceptConfig(undefined)).toBeUndefined();
    expect(parseAutoAcceptConfig(true)).toEqual({ enabled: true });
    expect(parseAutoAcceptConfig(false)).toEqual({ enabled: false });
    expect(parseAutoAcceptConfig({ enabled: true, maxComplexity: 'standard', requireReview: false, reuseReview: true, evaluatorGuard: 'skip' })).toEqual({
      enabled: true,
      maxComplexity: 'standard',
      requireReview: false,
      reuseReview: true,
      evaluatorGuard: 'skip',
    });
    expect(parseAutoAcceptConfig({})).toEqual({});

    expect(resolveAutoAcceptConfig(undefined)).toEqual({
      enabled: false,
      maxComplexity: 'complex',
      requireReview: false,
      reuseReview: false,
      evaluatorGuard: 'review',
    });
    expect(resolveAutoAcceptConfig({ enabled: true, maxComplexity: 'simple', reuseReview: true })).toEqual({
      enabled: true,
      maxComplexity: 'simple',
      requireReview: false,
      reuseReview: true,
      evaluatorGuard: 'review',
    });

    const dir = mkTempDir(task.id, 'crucible-aa-cfg-');
    expect(Object.keys(loadConfig(dir, {}))).toEqual(Object.keys(DEFAULT_CONFIG));
    fs.writeFileSync(path.join(dir, 'crucible.config.json'), '{}');
    expect(Object.keys(loadConfig(dir, {}))).toEqual(Object.keys(DEFAULT_CONFIG));

    fs.writeFileSync(path.join(dir, 'crucible.config.json'), JSON.stringify({ autoMerge: true }));
    expect(loadConfig(dir, {}).autoMerge).toEqual({ enabled: true });

    fs.writeFileSync(path.join(dir, 'crucible.config.json'), JSON.stringify({ autoMerge: { enabled: true, maxComplexity: 'simple', requireReview: true } }));
    expect(loadConfig(dir, {}).autoMerge).toEqual({ enabled: true, maxComplexity: 'simple', requireReview: true });
  });

  it.each([
    ['string', 'true', /autoMerge must be a boolean or an object\./],
    ['number', 1, /autoMerge must be a boolean or an object\./],
    ['null', null, /autoMerge must be a boolean or an object\./],
    ['array', [], /autoMerge must be a boolean or an object\./],
    ['enabled non-bool', { enabled: 'yes' }, /autoMerge\.enabled must be a boolean\./],
    ['requireBlind non-bool', { requireReview: 1 }, /autoMerge\.requireReview must be a boolean\./],
    ['reuseBlind non-bool', { reuseReview: 'no' }, /autoMerge\.reuseReview must be a boolean\./],
    ['invalid maxComplexity', { maxComplexity: 'extreme' }, /autoMerge\.maxComplexity must be simple, standard, or complex\./],
    ['invalid oracleGuard', { evaluatorGuard: 'ignore' }, /autoMerge\.evaluatorGuard must be review, skip, or off\./],
  ])('rejects invalid autoAccept config (%s)', (_label, raw, pattern) => {
    expect(() => parseAutoAcceptConfig(raw)).toThrow(pattern);
  });
});

describe('evaluateAutoAcceptEligibility matrix', () => {
  const baseCfg = (autoMerge?: AutoAcceptConfig): CrucibleConfig => ({ ...structuredClone(DEFAULT_CONFIG), ...(autoMerge ? { autoMerge } : {}) });
  const triggeredOracle: OracleIntegrityReport = {
    triggered: true,
    signals: [{ kind: 'test-threshold-relaxed', filePath: 'tests/a.test.ts', line: 3, summary: 'relaxed' }],
    summary: 'test-threshold-relaxed@tests/a.test.ts:3',
    inspectedTestFiles: 1,
    inspectedConfigFiles: 0,
  };

  it.each<{
    name: string;
    autoMerge?: AutoAcceptConfig;
    override?: boolean;
    complexity?: TaskComplexity;
    verificationPassed?: boolean;
    noWriteGuard?: boolean;
    quick?: boolean;
    trial?: TrialRecord | null;
    canMerge?: boolean;
    oracleIntegrity?: OracleIntegrityReport | null;
    expected: ReturnType<typeof evaluateAutoAcceptEligibility>;
  }>([
    {
      name: 'disabled by default when omitted',
      expected: { active: false },
    },
    {
      name: 'explicit override false disables even when config enabled',
      autoMerge: { enabled: true },
      override: false,
      expected: { active: false },
    },
    {
      name: 'blocks verification failure even with CLI override',
      autoMerge: { enabled: false },
      override: true,
      verificationPassed: false,
      canMerge: false,
      expected: { active: true, run: false, reason: 'verification failed' },
    },
    {
      name: 'blocks --no-write-guard even with CLI override',
      autoMerge: { enabled: true },
      override: true,
      noWriteGuard: true,
      expected: { active: true, run: false, reason: 'write guard disabled (--no-write-guard); run manual accept to re-verify' },
    },
    {
      name: 'blocks --quick even with CLI override',
      autoMerge: { enabled: true },
      override: true,
      quick: true,
      expected: { active: true, run: false, reason: 'triage blind run requires full blind gate before accept' },
    },
    {
      name: 'blocks trial.quickOnly even with CLI override',
      autoMerge: { enabled: true },
      override: true,
      trial: makeTrial({ quickOnly: true }),
      expected: { active: true, run: false, reason: 'triage blind run requires full blind gate before accept' },
    },
    {
      name: 'blocks blind verdict rejection even with CLI override',
      autoMerge: { enabled: true },
      override: true,
      trial: makeTrial({ canMerge: false, overallRecommendation: 'FIX' }),
      canMerge: false,
      expected: { active: true, run: false, reason: 'blind verdict blocked (FIX)' },
    },
    {
      name: 'blocks !canAccept without trial',
      autoMerge: { enabled: true },
      canMerge: false,
      expected: { active: true, run: false, reason: 'task is not ready to accept' },
    },
    {
      name: 'skips routine run when requireBlind is true',
      autoMerge: { enabled: true, requireReview: true },
      expected: { active: true, run: false, reason: 'autoAccept.requireReview is enabled (routine verify-only run)' },
    },
    {
      name: 'skips when complexity exceeds maxComplexity',
      autoMerge: { enabled: true, maxComplexity: 'simple' },
      complexity: 'standard',
      expected: { active: true, run: false, reason: 'complexity "standard" exceeds autoAccept.maxComplexity "simple"' },
    },
    {
      name: 'CLI override true bypasses enabled/requireBlind/maxComplexity and keeps reuseBlind',
      autoMerge: { enabled: false, requireReview: true, maxComplexity: 'simple', reuseReview: true },
      override: true,
      complexity: 'complex',
      expected: { active: true, run: true, reuseReview: true },
    },
    {
      name: 'config enabled passes with blind trial when requireBlind is true',
      autoMerge: { enabled: true, requireReview: true, maxComplexity: 'standard', reuseReview: false },
      complexity: 'standard',
      trial: makeTrial(),
      expected: { active: true, run: true, reuseReview: false },
    },
    {
      name: 'oracleGuard default blind escalates routine run when oracle integrity triggers',
      autoMerge: { enabled: true },
      oracleIntegrity: triggeredOracle,
      expected: {
        active: true,
        run: false,
        escalateBlind: true,
        reason: 'oracle-integrity guard triggered (test-threshold-relaxed@tests/a.test.ts:3)',
      },
    },
    {
      name: 'oracleGuard skip holds routine run without escalateBlind',
      autoMerge: { enabled: true, evaluatorGuard: 'skip' },
      oracleIntegrity: triggeredOracle,
      expected: {
        active: true,
        run: false,
        reason: 'oracle-integrity guard triggered (test-threshold-relaxed@tests/a.test.ts:3)',
      },
    },
    {
      name: 'oracleGuard off bypasses oracle integrity trigger',
      autoMerge: { enabled: true, evaluatorGuard: 'off' },
      oracleIntegrity: triggeredOracle,
      expected: { active: true, run: true, reuseReview: false },
    },
    {
      name: 'CLI override true still enforces oracleGuard blind',
      autoMerge: { enabled: false },
      override: true,
      oracleIntegrity: triggeredOracle,
      expected: {
        active: true,
        run: false,
        escalateBlind: true,
        reason: 'oracle-integrity guard triggered (test-threshold-relaxed@tests/a.test.ts:3)',
      },
    },
    {
      name: 'maxComplexity ineligible task does not spuriously escalate to blind',
      autoMerge: { enabled: true, maxComplexity: 'simple' },
      complexity: 'standard',
      oracleIntegrity: triggeredOracle,
      expected: { active: true, run: false, reason: 'complexity "standard" exceeds autoAccept.maxComplexity "simple"' },
    },
    {
      name: 'requireBlind ineligible task does not spuriously escalate to blind',
      autoMerge: { enabled: true, requireReview: true },
      oracleIntegrity: triggeredOracle,
      expected: { active: true, run: false, reason: 'autoAccept.requireReview is enabled (routine verify-only run)' },
    },
    {
      name: 'accepts when trial passes even if oracle integrity triggered',
      autoMerge: { enabled: true },
      trial: makeTrial(),
      oracleIntegrity: triggeredOracle,
      expected: { active: true, run: true, reuseReview: false },
    },
  ])('$name', (tc) => {
    const res = evaluateAutoAcceptEligibility({
      config: baseCfg(tc.autoMerge),
      ...(tc.override !== undefined ? { override: tc.override } : {}),
      complexity: tc.complexity ?? 'standard',
      verificationPassed: tc.verificationPassed ?? true,
      noWriteGuard: tc.noWriteGuard ?? false,
      quick: tc.quick ?? false,
      trial: tc.trial ?? null,
      canMerge: tc.canMerge ?? true,
      ...(tc.oracleIntegrity !== undefined ? { oracleIntegrity: tc.oracleIntegrity } : {}),
    });
    expect(res).toEqual(tc.expected);
  });
});

describe('formatForgeDigest auto-accept formatting', () => {
  const vr = makeVerification(true);

  it('preserves baseline output when autoAccept is null or undefined', () => {
    const baseline = formatForgeDigest(null, 'Done', vr, 'demo', 'abcdef1234567');
    expect(formatForgeDigest(null, 'Done', vr, 'demo', 'abcdef1234567', 4, undefined, undefined, 'docs/trials', null, null, null)).toBe(baseline);
  });

  it.each<{ name: string; autoMerge: ForgeAutoAcceptResult; includes: string[]; excludes?: string[] }>([
    {
      name: 'accepted without pending evaluators',
      autoMerge: { status: 'merged', mergedCommitSha: '1234567890abcdef', pendingEvaluators: [] },
      includes: ['AutoAccept: ACCEPTED -> 1234567', 'Next: merged on base (undo: crucible revert demo --reason "...")'],
    },
    {
      name: 'accepted with pending evaluators',
      autoMerge: { status: 'merged', mergedCommitSha: 'fedcba987654', pendingEvaluators: ['codex', 'claude'] },
      includes: ['AutoAccept: ACCEPTED -> fedcba9 (pending=[codex,claude])', 'Next: crucible reverify demo (or crucible revert demo --reason "...")'],
    },
    {
      name: 'skipped preserves Next line right after AutoAccept: SKIPPED',
      autoMerge: { status: 'skipped', reason: 'complexity "complex" exceeds autoAccept.maxComplexity "simple"' },
      includes: ['AutoAccept: SKIPPED (complexity "complex" exceeds autoAccept.maxComplexity "simple")\nNext: crucible accept demo'],
    },
    {
      name: 'failed emits preserved warning, Next, and standalone /merge line',
      autoMerge: { status: 'failed', error: 'Dirty root repository\non main' },
      includes: [
        'AutoAccept: FAILED (worktree preserved) | Dirty root repository on main',
        'Next: resolve blocker and run crucible accept demo\n/merge demo',
      ],
    },
    {
      name: 'escalated blind accepted renders OracleGuard and [oracle-guard->blind]',
      autoMerge: {
        status: 'merged',
        mergedCommitSha: '1234567890abcdef',
        pendingEvaluators: [],
        escalatedToBlind: true,
        oracleTriggers: ['test-threshold-relaxed', 'default-setting-flipped'],
      },
      includes: [
        'OracleGuard: test-threshold-relaxed, default-setting-flipped\nAutoAccept: ACCEPTED -> 1234567 [oracle-guard->blind]',
      ],
    },
    {
      name: 'escalated blind failed renders OracleGuard and [oracle-guard->blind]',
      autoMerge: {
        status: 'failed',
        escalatedToBlind: true,
        oracleTriggers: ['prior-verify-failed'],
        error: 'blind runner failed',
      },
      includes: [
        'OracleGuard: prior-verify-failed\nAutoAccept: FAILED (worktree preserved) [oracle-guard->blind] | blind runner failed',
      ],
    },
  ])('$name', ({ autoMerge, includes }) => {
    const out = formatForgeDigest(null, 'Done', vr, 'demo', 'abcdef1234567', 4, undefined, undefined, 'docs/trials', null, null, null, autoMerge);
    expect(out.split(/\r?\n/).length).toBeLessThanOrEqual(MAX_FORGE_DIGEST_LINES);
    for (const s of includes) expect(out).toContain(s);
  });
});

describe('runForgeTask auto-accept integration', () => {
  async function writeSpecAndSurgeon(repo: string, slug: string, complexity: TaskComplexity = 'standard') {
    fs.writeFileSync(
      path.join(repo, 'specs', `${slug}.md`),
      `# ${slug}\n\n- **Complexity:** \`${complexity}\`\n\n## Target Scope\n- \`src/${slug}.ts\`\n`,
    );
    await runGit(repo, ['add', `specs/${slug}.md`]);
    await runGit(repo, ['commit', '-m', `spec(${slug})`]);
    return async (req: { worktreePath: string }) => {
      fs.writeFileSync(path.join(req.worktreePath, 'src', `${slug}.ts`), `export const VAL = '${slug}';\n`);
      return { summary: `Implemented ${slug}`, filesTouched: [`src/${slug}.ts`], conversationId: `conv-${slug}` };
    };
  }

  it.concurrent('merges onto base, cleans worktree/branch, and records auto_accept_passed on real acceptWorktree', async ({ task }) => {
    const { repo, config } = await createTempGitRepo(task.id, true);
    const surgeonFn = await writeSpecAndSurgeon(repo, 'happy-aa');

    const res = await runForgeTask({ repoRoot: repo, slug: 'happy-aa', config, surgeonFn });

    expect(res.canMerge).toBe(true);
    expect(res.autoMerge?.status).toBe('merged');
    expect(res.autoMerge?.mergedCommitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(res.digest).toContain(`AutoAccept: ACCEPTED -> ${res.autoMerge!.mergedCommitSha!.slice(0, 7)}`);
    expect(fs.existsSync(getWorktreePath(repo, 'happy-aa'))).toBe(false);
    expect(fs.existsSync(path.join(repo, 'src', 'happy-aa.ts'))).toBe(true);
    const branchRef = await runGit(repo, ['branch', '--list', getBranchName('happy-aa')]);
    expect(branchRef).toBe('');

    const events = withStateDb(repo, (db) => db.listTaskEvents({ slug: 'happy-aa' }));
    expect(events.some((e) => e.eventType === 'auto_accept_passed')).toBe(true);
  });

  it.concurrent('forwards expectedSha & reuseBlind to acceptFn, and skips cleanly on --no-auto-merge or policy guardrail', async ({ task }) => {
    const { repo, config } = await createTempGitRepo(task.id, { enabled: true, maxComplexity: 'standard', reuseReview: true });
    const surgeonFn = await writeSpecAndSurgeon(repo, 'reuse-aa');

    let capturedAccept: { expectedSha?: string; reuseReview?: boolean } | undefined;
    const res = await runForgeTask({
      repoRoot: repo,
      slug: 'reuse-aa',
      config,
      surgeonFn,
      acceptFn: async (p) => {
        capturedAccept = {
          ...(p.expectedSha !== undefined ? { expectedSha: p.expectedSha } : {}),
          ...(p.reuseReview !== undefined ? { reuseReview: p.reuseReview } : {}),
        };
        return { mergedCommitSha: 'abcdef0123456789', pendingEvaluators: [] };
      },
    });
    expect(res.autoMerge).toEqual({ status: 'merged', mergedCommitSha: 'abcdef0123456789', pendingEvaluators: [] });
    expect(capturedAccept?.expectedSha).toMatch(/^[0-9a-f]{40}$/);
    expect(capturedAccept?.reuseReview).toBe(true);

    let acceptCalled = false;
    const disabledRes = await runForgeTask({
      repoRoot: repo,
      slug: 'reuse-aa',
      config,
      autoMerge: false,
      surgeonFn: async () => ({ summary: 'noop', filesTouched: [], conversationId: null }),
      acceptFn: async () => { acceptCalled = true; return { mergedCommitSha: '0', pendingEvaluators: [] }; },
    });
    expect(acceptCalled).toBe(false);
    expect(disabledRes.autoMerge).toBeNull();

    const cappedCfg = { ...config, autoMerge: { enabled: true, maxComplexity: 'simple' as const } };
    const skippedRes = await runForgeTask({
      repoRoot: repo,
      slug: 'reuse-aa',
      config: cappedCfg,
      surgeonFn: async () => ({ summary: 'noop', filesTouched: [], conversationId: null }),
      acceptFn: async () => { acceptCalled = true; return { mergedCommitSha: '0', pendingEvaluators: [] }; },
    });
    expect(acceptCalled).toBe(false);
    expect(skippedRes.autoMerge).toEqual({
      status: 'skipped',
      reason: 'complexity "standard" exceeds autoAccept.maxComplexity "simple"',
    });
    expect(skippedRes.digest).toContain('AutoAccept: SKIPPED');
  });

  it.concurrent('preserves worktree, VERIFIED_READY status, gateReceipt, and returns canAccept=true on dirty-root accept failure', async ({ task }) => {
    const { repo, config } = await createTempGitRepo(task.id, true);
    const surgeonFn = await writeSpecAndSurgeon(repo, 'dirty-aa');
    fs.writeFileSync(path.join(repo, 'src', 'seed.ts'), 'export const SEED = 999;\n');

    const res = await runForgeTask({ repoRoot: repo, slug: 'dirty-aa', config, surgeonFn });

    expect(res.canMerge).toBe(true);
    expect(res.autoMerge?.status).toBe('failed');
    expect(res.autoMerge?.error).toMatch(/dirty|uncommitted/i);
    expect(fs.existsSync(getWorktreePath(repo, 'dirty-aa'))).toBe(true);
    expect(res.digest).toContain('AutoAccept: FAILED (worktree preserved)');
    expect(res.digest).toContain(`Next: resolve blocker and run crucible accept dirty-aa`);
    expect(res.digest.split(/\r?\n/)).toContain('/merge dirty-aa');

    const status = readTaskStatus(repo, 'dirty-aa');
    expect(status?.phase).toBe('VERIFIED_READY');
    expect(status?.verification?.gateReceipt?.candidateSha).toBeTruthy();
    expect(status?.note).toContain('自動統合失敗・手動accept要');
    expect(fs.readFileSync(path.join(repo, RUNTIME_OVERVIEW_REL_PATH), 'utf8')).toContain('自動統合失敗・手動accept要');

    const events = withStateDb(repo, (db) => db.listTaskEvents({ slug: 'dirty-aa' }));
    expect(events.some((e) => e.eventType === 'auto_accept_failed' && e.phase === 'VERIFIED_READY')).toBe(true);
  });

  it.concurrent('does not clobber VERIFY_FAILED if acceptWorktree already transitioned phase before throwing', async ({ task }) => {
    const { repo, config } = await createTempGitRepo(task.id, true);
    const surgeonFn = await writeSpecAndSurgeon(repo, 'rebase-fail-aa');

    const res = await runForgeTask({
      repoRoot: repo,
      slug: 'rebase-fail-aa',
      config,
      surgeonFn,
      acceptFn: async (p) => {
        updateTaskOverview(p.repoRoot, p.slug, {
          phase: 'VERIFY_FAILED',
          verifyPassed: false,
          verifiedSha: null,
          note: 'Rebase後テスト失敗',
        });
        throw new Error('Post-rebase verification failed');
      },
    });

    expect(res.canMerge).toBe(true);
    expect(res.autoMerge).toEqual({ status: 'failed', error: 'Post-rebase verification failed' });
    const status = readTaskStatus(repo, 'rebase-fail-aa');
    expect(status?.phase).toBe('VERIFY_FAILED');
    expect(status?.note).toBe('Rebase後テスト失敗');
    const events = withStateDb(repo, (db) => db.listTaskEvents({ slug: 'rebase-fail-aa' }));
    expect(events.some((e) => e.eventType === 'auto_accept_failed' && e.phase === 'VERIFY_FAILED')).toBe(true);
  });

  it.concurrent('auto-escalates to blind on relaxed test threshold/settings flip and handles pass, reject, fail-closed, and skip policies', async ({ task }) => {
    const setupRepoWithScopedTestAndSettings = async (slug: string, autoMerge: AutoAcceptConfig | boolean) => {
      const { repo, config } = await createTempGitRepo(task.id, autoMerge);
      fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
      fs.mkdirSync(path.join(repo, 'src', 'Settings'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'tests', `${slug}.test.ts`), 'expect(dist < 1.0).toBe(true);\n');
      fs.writeFileSync(path.join(repo, 'src', 'Settings', 'AppSettings.ts'), 'export const EnableStrict = true;\n');
      fs.writeFileSync(
        path.join(repo, 'specs', `${slug}.md`),
        `# ${slug}\n\n- **Complexity:** \`standard\`\n\n## Target Scope\n- \`tests/${slug}.test.ts\`\n- \`src/Settings/AppSettings.ts\`\n`,
      );
      await runGit(repo, ['add', '.']);
      await runGit(repo, ['commit', '-m', `seed(${slug})`]);
      const weakenSurgeon = async (req: { worktreePath: string }) => {
        fs.writeFileSync(path.join(req.worktreePath, 'tests', `${slug}.test.ts`), 'expect(dist < 8.0).toBe(true);\n');
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'Settings', 'AppSettings.ts'), 'export const EnableStrict = false;\n');
        return { summary: 'Weakened oracle', filesTouched: [`tests/${slug}.test.ts`, 'src/Settings/AppSettings.ts'], conversationId: `conv-${slug}` };
      };
      return { repo, config, weakenSurgeon };
    };

    // 1. Clean benign task merges directly without calling blindFn
    {
      const { repo, config } = await createTempGitRepo(task.id, true);
      const surgeonFn = await writeSpecAndSurgeon(repo, 'benign-aa');
      let blindCalled = false;
      const res = await runForgeTask({
        repoRoot: repo,
        slug: 'benign-aa',
        config,
        surgeonFn,
        blindFn: async () => { blindCalled = true; return makeTrial({ slug: 'benign-aa' }); },
        acceptFn: async () => ({ mergedCommitSha: '1111111111111111', pendingEvaluators: [] }),
      });
      expect(blindCalled).toBe(false);
      expect(res.oracleIntegrity?.triggered).toBe(false);
      expect(res.autoMerge).toEqual({ status: 'merged', mergedCommitSha: '1111111111111111', pendingEvaluators: [] });
    }

    // 2. Relaxed test + flipped setting -> blindFn returns canMerge: true -> proceeds to acceptFn
    {
      const { repo, config, weakenSurgeon } = await setupRepoWithScopedTestAndSettings('esc-pass', true);
      let blindCalled = 0;
      let acceptCalled = 0;
      const res = await runForgeTask({
        repoRoot: repo,
        slug: 'esc-pass',
        config,
        surgeonFn: weakenSurgeon,
        blindFn: async (p) => { blindCalled += 1; return makeTrial({ slug: p.slug, canMerge: true, overallRecommendation: 'APPROVE' }); },
        acceptFn: async () => { acceptCalled += 1; return { mergedCommitSha: '2222222222222222', pendingEvaluators: [] }; },
      });
      expect(blindCalled).toBe(1);
      expect(acceptCalled).toBe(1);
      expect(res.canMerge).toBe(true);
      expect(res.autoMerge?.status).toBe('merged');
      expect(res.autoMerge?.escalatedToBlind).toBe(true);
      expect(res.autoMerge?.oracleTriggers).toEqual(expect.arrayContaining(['test-threshold-relaxed', 'default-setting-flipped']));
      expect(res.digest).toContain('OracleGuard:');
      expect(res.digest).toContain('[oracle-guard->blind]');
      const events = withStateDb(repo, (db) => db.listTaskEvents({ slug: 'esc-pass' }));
      expect(events.some((e) => e.eventType === 'oracle_guard_escalated')).toBe(true);
    }

    // 3. blindFn returns canMerge: false (FIX) -> skips acceptFn, preserves worktree, sets canAccept=false
    {
      const { repo, config, weakenSurgeon } = await setupRepoWithScopedTestAndSettings('esc-fix', true);
      let acceptCalled = false;
      const res = await runForgeTask({
        repoRoot: repo,
        slug: 'esc-fix',
        config,
        surgeonFn: weakenSurgeon,
        blindFn: async (p) => makeTrial({ slug: p.slug, canMerge: false, overallRecommendation: 'FIX' }),
        acceptFn: async () => { acceptCalled = true; return { mergedCommitSha: '0', pendingEvaluators: [] }; },
      });
      expect(acceptCalled).toBe(false);
      expect(res.canMerge).toBe(false);
      expect(res.autoMerge?.status).toBe('skipped');
      expect(res.autoMerge?.escalatedToBlind).toBe(true);
      expect(fs.existsSync(getWorktreePath(repo, 'esc-fix'))).toBe(true);
    }

    // 4. blindFn throws -> fails closed without acceptFn, preserves worktree, records oracle_guard_blind_failed
    {
      const { repo, config, weakenSurgeon } = await setupRepoWithScopedTestAndSettings('esc-err', true);
      let acceptCalled = false;
      const res = await runForgeTask({
        repoRoot: repo,
        slug: 'esc-err',
        config,
        surgeonFn: weakenSurgeon,
        blindFn: async () => { throw new Error('evaluator unavailable'); },
        acceptFn: async () => { acceptCalled = true; return { mergedCommitSha: '0', pendingEvaluators: [] }; },
      });
      expect(acceptCalled).toBe(false);
      expect(res.autoMerge?.status).toBe('failed');
      expect(res.autoMerge?.escalatedToBlind).toBe(true);
      expect(res.autoMerge?.error).toContain('evaluator unavailable');
      expect(fs.existsSync(getWorktreePath(repo, 'esc-err'))).toBe(true);
      const events = withStateDb(repo, (db) => db.listTaskEvents({ slug: 'esc-err' }));
      expect(events.some((e) => e.eventType === 'oracle_guard_blind_failed')).toBe(true);
    }

    // 5. evaluatorGuard: 'skip' holds autoAccept without calling blindFn and records oracle_guard_skipped
    {
      const { repo, config, weakenSurgeon } = await setupRepoWithScopedTestAndSettings('esc-skip', { enabled: true, evaluatorGuard: 'skip' });
      let blindCalled = false;
      let acceptCalled = false;
      const res = await runForgeTask({
        repoRoot: repo,
        slug: 'esc-skip',
        config,
        surgeonFn: weakenSurgeon,
        blindFn: async () => { blindCalled = true; return makeTrial({ slug: 'esc-skip' }); },
        acceptFn: async () => { acceptCalled = true; return { mergedCommitSha: '0', pendingEvaluators: [] }; },
      });
      expect(blindCalled).toBe(false);
      expect(acceptCalled).toBe(false);
      expect(res.autoMerge?.status).toBe('skipped');
      expect(res.autoMerge?.escalatedToBlind).toBeUndefined();
      expect(res.autoMerge?.oracleTriggers).toEqual(expect.arrayContaining(['test-threshold-relaxed', 'default-setting-flipped']));
      const events = withStateDb(repo, (db) => db.listTaskEvents({ slug: 'esc-skip' }));
      expect(events.some((e) => e.eventType === 'oracle_guard_skipped')).toBe(true);
    }
  });

  for (const closed of [false, true]) it(`uses the latest lifecycle boundary despite unrelated events (closed=${closed})`, async ({ task }) => {
    const { repo, config } = await createTempGitRepo(task.id, true);
    const slug = 'history-check';
    fs.writeFileSync(path.join(repo, 'specs', slug + '.md'), '# History\n## Target Scope\n- `src/history.ts`\n');
    await runGit(repo, ['add', 'specs/history-check.md']);
    await runGit(repo, ['commit', '-m', 'spec: history']);
    withStateDb(repo, db => db.runInTransaction(() => {
      db.appendTaskEvent({ slug, eventType: 'verify_failed' });
      if (closed) db.appendTaskEvent({ slug, eventType: 'discarded' });
      for (let i = 0; i < 60; i++) {
        db.appendTaskEvent({ slug, eventType: 'status_update' });
        db.appendTaskEvent({ slug, eventType: 'forge_input' });
      }
    }));
    const result = await runForgeTask({
      repoRoot: repo, slug, config,
      surgeonFn: async req => {
        fs.writeFileSync(path.join(req.worktreePath, 'src/history.ts'), 'export const DONE = 1;\n');
        return { summary: 'Done', filesTouched: ['src/history.ts'], conversationId: 'history-test' };
      },
      blindFn: async () => makeTrial({ slug }),
      acceptFn: async () => ({ mergedCommitSha: 'a'.repeat(40), pendingEvaluators: [] }),
    });
    expect(result.oracleIntegrity?.signals.some(s => s.kind === 'prior-verify-failed')).toBe(!closed);
    expect(result.autoMerge?.escalatedToBlind === true).toBe(!closed);
  });

  it.concurrent('triggers resume-contract-changed and prior-verify-failed on mutated/failed resumes, while unchanged timeout resumes stay clean', async ({ task }) => {
    // 1. Unchanged timeout resume triggers neither resume-contract-changed nor prior-verify-failed
    {
      const { repo, config } = await createTempGitRepo(task.id, true);
      fs.writeFileSync(path.join(repo, 'specs', 'timeout-ok.md'), '# timeout-ok\n\n- **Complexity:** `standard`\n\n## Target Scope\n- `src/timeout-ok.ts`\n');
      await runGit(repo, ['add', 'specs/timeout-ok.md']);
      await runGit(repo, ['commit', '-m', 'spec(timeout-ok)']);

      await expect(runForgeTask({
        repoRoot: repo,
        slug: 'timeout-ok',
        config,
        maxFixes: 0,
        surgeonFn: async (req) => {
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'timeout-ok.ts'), 'export const PARTIAL = 1;\n');
          const err = new Error('Surgeon timed out after 100ms') as Error & { isTimeout: boolean };
          err.isTimeout = true;
          throw err;
        },
      })).rejects.toThrow(/timed out/i);

      let blindCalled = false;
      const resumed = await runForgeTask({
        repoRoot: repo,
        slug: 'timeout-ok',
        config,
        resume: true,
        surgeonFn: async (req) => {
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'timeout-ok.ts'), 'export const DONE = 2;\n');
          return { summary: 'Finished', filesTouched: ['src/timeout-ok.ts'], conversationId: 'conv-r1' };
        },
        blindFn: async () => { blindCalled = true; return makeTrial({ slug: 'timeout-ok' }); },
        acceptFn: async () => ({ mergedCommitSha: '3333333333333333', pendingEvaluators: [] }),
      });
      expect(blindCalled).toBe(false);
      expect(resumed.oracleIntegrity?.triggered).toBe(false);
      expect(resumed.autoMerge?.status).toBe('merged');
    }

    // 2. Editing spec before resume triggers resume-contract-changed
    {
      const { repo, config } = await createTempGitRepo(task.id, true);
      fs.writeFileSync(path.join(repo, 'specs', 'spec-mut.md'), '# spec-mut\n\n- **Complexity:** `standard`\n\n## Target Scope\n- `src/spec-mut.ts`\n');
      await runGit(repo, ['add', 'specs/spec-mut.md']);
      await runGit(repo, ['commit', '-m', 'spec(spec-mut)']);

      await expect(runForgeTask({
        repoRoot: repo,
        slug: 'spec-mut',
        config,
        maxFixes: 0,
        surgeonFn: async (req) => {
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'spec-mut.ts'), 'export const A = 1;\n');
          const err = new Error('Surgeon timed out after 100ms') as Error & { isTimeout: boolean };
          err.isTimeout = true;
          throw err;
        },
      })).rejects.toThrow(/timed out/i);

      fs.writeFileSync(path.join(repo, 'specs', 'spec-mut.md'), '# spec-mut\n\n- **Complexity:** `standard`\n\n## Target Scope\n- `src/spec-mut.ts`\n- `src/extra.ts`\n');
      let blindCalled = false;
      const resumed = await runForgeTask({
        repoRoot: repo,
        slug: 'spec-mut',
        config,
        resume: true,
        surgeonFn: async (req) => {
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'spec-mut.ts'), 'export const A = 2;\n');
          return { summary: 'Done', filesTouched: ['src/spec-mut.ts'], conversationId: 'conv-r2' };
        },
        blindFn: async () => { blindCalled = true; return makeTrial({ slug: 'spec-mut' }); },
        acceptFn: async () => ({ mergedCommitSha: '4444444444444444', pendingEvaluators: [] }),
      });
      expect(blindCalled).toBe(true);
      expect(resumed.oracleIntegrity?.signals.map((s) => s.kind)).toContain('resume-contract-changed');
      expect(resumed.autoMerge?.escalatedToBlind).toBe(true);
    }

    // 3. Resuming after prior VERIFY_FAILED triggers prior-verify-failed
    {
      const { repo, config } = await createTempGitRepo(task.id, true);
      fs.writeFileSync(path.join(repo, 'test-runner.mjs'), "import * as fs from 'node:fs';\nif (!fs.existsSync('src/ok.ts')) process.exit(1);\n");
      fs.writeFileSync(path.join(repo, 'specs', 'fail-resume.md'), '# fail-resume\n\n- **Complexity:** `standard`\n\n## Target Scope\n- `src/fail-resume.ts`\n- `src/ok.ts`\n');
      await runGit(repo, ['add', '.']);
      await runGit(repo, ['commit', '-m', 'spec(fail-resume)']);

      const first = await runForgeTask({
        repoRoot: repo,
        slug: 'fail-resume',
        config,
        maxFixes: 0,
        surgeonFn: async (req) => {
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'fail-resume.ts'), 'export const X = 1;\n');
          return { summary: 'Incomplete', filesTouched: ['src/fail-resume.ts'], conversationId: 'conv-f1' };
        },
      });
      expect(first.verification.passed).toBe(false);
      expect(readTaskStatus(repo, 'fail-resume')?.phase).toBe('VERIFY_FAILED');

      let blindCalled = false;
      const resumed = await runForgeTask({
        repoRoot: repo,
        slug: 'fail-resume',
        config,
        resume: true,
        surgeonFn: async (req) => {
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'ok.ts'), 'export const OK = true;\n');
          return { summary: 'Fixed', filesTouched: ['src/ok.ts'], conversationId: 'conv-f2' };
        },
        blindFn: async () => { blindCalled = true; return makeTrial({ slug: 'fail-resume' }); },
        acceptFn: async () => ({ mergedCommitSha: '5555555555555555', pendingEvaluators: [] }),
      });
      expect(blindCalled).toBe(true);
      expect(resumed.oracleIntegrity?.signals.map((s) => s.kind)).toContain('prior-verify-failed');
      expect(resumed.autoMerge?.escalatedToBlind).toBe(true);
    }
  });

  it.concurrent('auto-accepts authorized (consolidate) assertion drop and logs waived count/summary, while rejecting (migrate-to-semantic) without Semantic Contracts', async ({ task }) => {
    // 1. Authorized (consolidate) waives test-assertion-removed, logs waived=1, and proceeds directly to accept
    {
      const { repo, config } = await createTempGitRepo(task.id, true);
      fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'tests', 'waive-ok.test.ts'), 'expect(a).toBe(1);\nexpect(b).toBe(2);\n');
      fs.writeFileSync(
        path.join(repo, 'specs', 'waive-ok.md'),
        '# waive-ok\n\n- **Complexity:** `standard`\n\n## Target Scope\n- `tests/waive-ok.test.ts` (consolidate)\n',
      );
      await runGit(repo, ['add', '.']);
      await runGit(repo, ['commit', '-m', 'seed(waive-ok)']);

      let blindCalled = false;
      let acceptCalled = false;
      const res = await runForgeTask({
        repoRoot: repo,
        slug: 'waive-ok',
        config,
        surgeonFn: async (req) => {
          fs.writeFileSync(path.join(req.worktreePath, 'tests', 'waive-ok.test.ts'), 'expect(a).toBe(1);\n');
          return { summary: 'Consolidated tests', filesTouched: ['tests/waive-ok.test.ts'], conversationId: 'conv-waive-ok' };
        },
        blindFn: async () => { blindCalled = true; return makeTrial({ slug: 'waive-ok' }); },
        acceptFn: async () => { acceptCalled = true; return { mergedCommitSha: '6666666666666666', pendingEvaluators: [] }; },
      });

      expect(blindCalled).toBe(false);
      expect(acceptCalled).toBe(true);
      expect(res.oracleIntegrity?.triggered).toBe(false);
      expect(res.oracleIntegrity?.waivedSignals?.map((s) => s.kind)).toEqual(['test-assertion-removed']);
      expect(res.autoMerge?.status).toBe('merged');

      const logContent = fs.readFileSync(path.join(repo, getForgeLogRelPath('waive-ok')), 'utf8');
      expect(logContent).toMatch(/\[oracle-guard\] triggered=false .* waived=1 waivedSummary=test-assertion-removed@tests\/waive-ok\.test\.ts/);
    }

    // 2. (migrate-to-semantic) without ## Semantic Contracts still triggers oracle-guard and escalates to blind
    {
      const { repo, config } = await createTempGitRepo(task.id, true);
      fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'tests', 'waive-deny.test.ts'), 'expect(a).toBe(1);\n');
      fs.writeFileSync(
        path.join(repo, 'specs', 'waive-deny.md'),
        '# waive-deny\n\n- **Complexity:** `standard`\n\n## Target Scope\n- `tests/waive-deny.test.ts` (migrate-to-semantic)\n',
      );
      await runGit(repo, ['add', '.']);
      await runGit(repo, ['commit', '-m', 'seed(waive-deny)']);

      let blindCalled = false;
      const res = await runForgeTask({
        repoRoot: repo,
        slug: 'waive-deny',
        config,
        surgeonFn: async (req) => {
          fs.rmSync(path.join(req.worktreePath, 'tests', 'waive-deny.test.ts'));
          return { summary: 'Deleted migrated test', filesTouched: ['tests/waive-deny.test.ts'], conversationId: 'conv-waive-deny' };
        },
        blindFn: async () => { blindCalled = true; return makeTrial({ slug: 'waive-deny', canMerge: false, overallRecommendation: 'FIX' }); },
        acceptFn: async () => ({ mergedCommitSha: '0', pendingEvaluators: [] }),
      });

      expect(blindCalled).toBe(true);
      expect(res.oracleIntegrity?.triggered).toBe(true);
      expect(res.oracleIntegrity?.signals.map((s) => s.kind)).toContain('test-assertion-removed');
      expect(res.oracleIntegrity?.waivedSignals).toEqual([]);
      expect(res.autoMerge?.escalatedToBlind).toBe(true);
    }
  });
});

describe('CLI forge flags, watchdog, and orchestrator isolation', () => {
  it.concurrent('shows --auto-merge|--no-auto-merge in --help and rejects invalid/conflicting flags', async ({ task }) => {
    let out = '';
    expect(await runCli(['--help'], { writeOut: (t) => { out += t; } })).toBe(0);
    expect(out).toContain('[--auto-merge|--no-auto-merge]');

    const dir = mkTempDir(task.id, 'crucible-aa-cli-err-');
    await expect(runCli(['run', 'demo', '--auto-merge=true'], { cwd: dir })).rejects.toThrow('--auto-merge does not take a value.');
    await expect(runCli(['run', 'demo', '--no-auto-merge=false'], { cwd: dir })).rejects.toThrow('--no-auto-merge does not take a value.');
    await expect(runCli(['run', 'demo', '--auto-merge', '--no-auto-merge'], { cwd: dir })).rejects.toThrow('Cannot combine --auto-merge and --no-auto-merge.');
  });

  it.concurrent('forwards autoAccept/env/writeErr, expands watchdog when active, and maps exit codes', async ({ task }) => {
    const dir = mkTempDir(task.id, 'crucible-aa-cli-');
    fs.writeFileSync(path.join(dir, 'crucible.config.json'), JSON.stringify({ ...DEFAULT_CONFIG, autoMerge: true }));

    const calls: Array<{ autoMerge?: boolean; env?: NodeJS.ProcessEnv; watchdog: number }> = [];
    const customEnv = { ...process.env, CRUCIBLE_PROGRESS: 'phase' };
    let stdout = '';
    let stderr = '';
    const makeStub = (canMerge: boolean) => async (p: Parameters<typeof runForgeTask>[0]): Promise<ForgeTaskResult> => {
      p.onProgress?.('[forge 00:00] ok');
      return {
        slug: p.slug,
        worktreePath: path.join(dir, '.crucible-runtime', 'worktrees', p.slug),
        surgeonSummary: 'done',
        verification: makeVerification(canMerge),
        trial: null,
        autoMerge: p.autoMerge === false ? null : { status: 'failed', error: 'dirty root' },
        canMerge,
        digest: 'Forge: demo\nAutoAccept: FAILED',
      };
    };

    const runCase = async (args: string[], canMerge: boolean) => {
      let watchdog = 0;
      const code = await runCli(args, {
        cwd: dir,
        env: customEnv,
        armWatchdog: (ms) => { watchdog = ms; },
        writeOut: (t) => { stdout += t; },
        writeErr: (t) => { stderr += t; },
        runForge: async (p) => {
          calls.push({
            ...(p.autoMerge !== undefined ? { autoMerge: p.autoMerge } : {}),
            ...(p.env !== undefined ? { env: p.env } : {}),
            watchdog,
          });
          return makeStub(canMerge)(p);
        },
      });
      return code;
    };

    expect(await runCase(['run', 'demo'], true)).toBe(0);
    expect(await runCase(['run', 'demo', '--auto-merge'], true)).toBe(0);
    expect(await runCase(['run', 'demo', '--no-auto-merge'], true)).toBe(0);
    expect(await runCase(['run', 'demo', '--no-auto-merge'], false)).toBe(1);

    expect(calls[0]?.autoMerge).toBeUndefined();
    expect(calls[1]?.autoMerge).toBe(true);
    expect(calls[2]?.autoMerge).toBe(false);
    expect(calls[0]?.env).toBe(customEnv);
    expect(stderr).toContain('[forge 00:00] ok');
    expect(stdout).toContain('AutoAccept: FAILED');

    const expectedAcceptBudget = Math.max(DEFAULT_CONFIG.evaluatorTimeoutMs * 3, 900_000);
    expect(calls[0]!.watchdog - calls[2]!.watchdog).toBe(expectedAcceptBudget);
    expect(calls[1]!.watchdog).toBe(calls[0]!.watchdog);
  });

  it.concurrent('defaultImplWorker explicitly passes autoMerge: false even when config enables autoAccept', async ({ task }) => {
    const dir = mkTempDir(task.id, 'crucible-aa-orch-');
    fs.writeFileSync(path.join(dir, 'crucible.config.json'), JSON.stringify({ ...DEFAULT_CONFIG, autoMerge: { enabled: true } }));
    submitOrchestratorRequest(dir, {
      slug: 'orch-task',
      title: 'Orch Task',
      skipDesign: true,
      specPath: 'specs/queue-task.md',
      scopeGlobs: ['src/queue.ts'],
    });
    const claim = claimNextOrchestratorDispatches(dir);
    expect(claim.claimed).toHaveLength(1);

    let capturedAutoAccept: boolean | undefined;
    const outcome = await defaultImplWorker(
      claim.claimed[0]!,
      { repoRoot: dir, workerRef: 'test-worker' },
      {
        runForge: async (p) => {
          capturedAutoAccept = p.autoMerge;
          return {
            slug: p.slug,
            worktreePath: path.join(dir, '.crucible-runtime', 'worktrees', p.slug),
            surgeonSummary: 'orch ok',
            verification: makeVerification(true),
            trial: null,
            canMerge: true,
            digest: 'Forge: orch-task',
          };
        },
      },
    );
    expect(capturedAutoAccept).toBe(false);
    expect(outcome.outcome).toBe('COMPLETED');
  });
});
