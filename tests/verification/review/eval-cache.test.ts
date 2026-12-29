import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { runBlindTrial } from '../../../src/verification/blind/blind-engine.js';
import { runCli } from '../../../src/cli.js';
import { DEFAULT_CONFIG, loadConfig, parseEvalCacheConfig } from '../../../src/config.js';
import { runE2eVerification } from '../../../src/verification/evidence/e2e-runner.js';
import {
  clearEvalCache, computeEvalCacheKey, computeFilesContentHash, computeTextSha256,
  computeWorktreeDiffHash, evaluateDeterministicMetricTargets, getEvalCacheStats,
  isCacheableEvalPayload, readEvalCache, writeEvalCache,
} from '../../../src/verification/review/eval-cache.js';
import { runForgeTask } from '../../../src/execution/forge/forge.js';
import type { RunnerRegistry } from '../../../src/execution/runners/process-runner.js';
import { withStateDb } from '../../../src/infrastructure/database/state-db.js';
import type { CrucibleConfig, MetricTarget } from '../../../src/types.js';
import { readLedgerEntries } from '../../../src/observability/cost/usage-cost.js';
import { runGit, startWorktree } from '../../../src/execution/worktree/worktree.js';
import { cleanupTempDirs, createCachedGitRepoFactory } from '../../helpers/git-repo-fixture.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'crucible-ec-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function buildEvalCacheDefaultConfig(): CrucibleConfig {
  return {
    ...structuredClone(DEFAULT_CONFIG),
    verifyCommands: [{ name: 'pass', command: 'node -e "process.exit(0)"', tier: 'full' }],
  };
}

const evalCacheRepoFactory = createCachedGitRepoFactory({
  prefix: 'crucible-ec-repo-',
  userName: 'Eval Cache Test',
  userEmail: 'ec@crucible.local',
  populate: (repo) => {
    const config = buildEvalCacheDefaultConfig();
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'ec-demo', version: '0.1.0', type: 'module' }));
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(config, null, 2));
    fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n.crucible-runtime/\n');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const add = (a: number, b: number) => a + b;\n');
  },
});

afterEach(() => cleanupTempDirs(tempDirs));
afterAll(() => evalCacheRepoFactory.dispose());

async function createGitRepo(configOverride?: Partial<CrucibleConfig>): Promise<{ repo: string; config: CrucibleConfig }> {
  const repo = await evalCacheRepoFactory.cloneRepo();
  fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
  tempDirs.push(repo);
  const config: CrucibleConfig = {
    ...buildEvalCacheDefaultConfig(),
    ...configOverride,
  };
  if (configOverride && Object.keys(configOverride).length > 0) {
    const nextConfigJson = JSON.stringify(config, null, 2);
    const configPath = path.join(repo, 'crucible.config.json');
    if (nextConfigJson !== fs.readFileSync(configPath, 'utf8')) {
      fs.writeFileSync(configPath, nextConfigJson);
      await runGit(repo, ['add', 'crucible.config.json']);
      await runGit(repo, ['commit', '-m', 'override config']);
    }
  }
  return { repo, config };
}

describe('eval-cache config, hashing, CRUD, and deterministic metric targets', () => {
  it('validates parseEvalCacheConfig, preserves DEFAULT_CONFIG key parity, and rejects bad inputs', () => {
    const dir = makeTempDir();
    const absent = loadConfig(dir, {});
    expect(absent.evalCache).toBeUndefined();
    expect('evalCache' in absent).toBe(false);
    expect(Object.keys(absent)).toEqual(Object.keys(DEFAULT_CONFIG));

    expect(parseEvalCacheConfig(undefined)).toBeUndefined();
    expect(parseEvalCacheConfig({})).toEqual({});
    expect(parseEvalCacheConfig({ enabled: false, ttlHours: 24, maxEntries: 50, shortCircuitOnMetricFail: false })).toEqual({
      enabled: false, ttlHours: 24, maxEntries: 50, shortCircuitOnMetricFail: false,
    });

    const badValues: unknown[] = [
      'bad', [], null,
      { enabled: 'yes' }, { shortCircuitOnMetricFail: 1 },
      { ttlHours: 0 }, { ttlHours: -5 }, { ttlHours: 1.5 },
      { maxEntries: 0 }, { maxEntries: '10' },
    ];
    for (const bad of badValues) {
      expect(() => parseEvalCacheConfig(bad)).toThrow();
      fs.writeFileSync(path.join(dir, 'crucible.config.json'), JSON.stringify({ evalCache: bad }));
      expect(() => loadConfig(dir)).toThrow();
    }
  });

  it('computes canonical hashes, worktree diffs, hitCount, TTL expiry, LRU eviction, stats, and clear', async () => {
    const { repo } = await createGitRepo();
    expect(computeTextSha256('a\r\nb\rc')).toBe(computeTextSha256('a\nb\nc'));

    fs.mkdirSync(path.join(repo, 'ev'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'ev', 'b.txt'), 'B');
    fs.writeFileSync(path.join(repo, 'ev', 'a.txt'), 'A');
    const h1 = computeFilesContentHash(repo, ['ev/b.txt', 'ev/a.txt', 'ev/a.txt', 'ev/missing.txt', '../outside']);
    const h2 = computeFilesContentHash(repo, ['ev/a.txt', 'ev/b.txt']);
    expect(h1).toHaveLength(64);
    expect(h1).toBe(h2);
    expect(computeFilesContentHash(repo, ['ev/missing.txt'])).toBe('');

    const diffBefore = await computeWorktreeDiffHash(repo);
    expect(diffBefore).toHaveLength(64);
    fs.writeFileSync(path.join(repo, 'src', 'extra.ts'), 'export const X = 1;\n');
    const diffUntracked = await computeWorktreeDiffHash(repo);
    expect(diffUntracked).not.toBe(diffBefore);
    expect(await computeWorktreeDiffHash(makeTempDir('non-git-'))).toBe('');

    const baseInputs = { kind: 'e2e' as const, diffHash: diffBefore, ontologyHash: 'o1', evidenceHash: h1, specHash: 's1', configFingerprint: 'c1' };
    const k1 = computeEvalCacheKey(baseInputs);
    expect(k1).toBe(computeEvalCacheKey({ ...baseInputs }));
    expect(computeEvalCacheKey({ ...baseInputs, ontologyHash: 'o2' })).not.toBe(k1);

    const cfg = { enabled: true, ttlHours: 24, maxEntries: 2 };
    writeEvalCache(repo, { ...baseInputs, cacheKey: 'k1', slug: 's1', payload: { n: 1 } }, cfg);
    await new Promise((r) => setTimeout(r, 10));
    writeEvalCache(repo, { ...baseInputs, kind: 'review', cacheKey: 'k2', slug: 's2', payload: { n: 2 } }, cfg);
    await new Promise((r) => setTimeout(r, 10));

    // Touch k1 so k2 becomes least-recently-used before writing k3
    const hit1 = readEvalCache<{ n: number }>(repo, 'e2e', 'k1', cfg);
    expect(hit1?.hitCount).toBe(1);
    expect(hit1?.lastHitAt).toBeTruthy();
    await new Promise((r) => setTimeout(r, 10));
    writeEvalCache(repo, { ...baseInputs, cacheKey: 'k3', slug: 's3', payload: { n: 3 } }, cfg);

    expect(readEvalCache(repo, 'review', 'k2', cfg)).toBeNull();
    expect(readEvalCache<{ n: number }>(repo, 'e2e', 'k1', cfg)?.hitCount).toBe(2);
    expect(readEvalCache<{ n: number }>(repo, 'e2e', 'k3', cfg)?.payload).toEqual({ n: 3 });

    const stats = getEvalCacheStats(repo, cfg);
    expect(stats).toMatchObject({ enabled: true, ttlHours: 24, maxEntries: 2, totalEntries: 2, e2eEntries: 2, blindEntries: 0, totalHits: 3 });
    expect(stats.oldestEntryAt).toBeTruthy();
    expect(stats.newestEntryAt).toBeTruthy();

    // TTL expiry deletes expired entry on read
    withStateDb(repo, (db) => {
      const oldIso = new Date(Date.now() - 48 * 3_600_000).toISOString();
      const raw = JSON.parse(db.getCache('eval_cache:e2e:k1')!) as Record<string, unknown>;
      raw['createdAt'] = oldIso;
      db.setCache('eval_cache:e2e:k1', JSON.stringify(raw), oldIso);
    });
    expect(readEvalCache(repo, 'e2e', 'k1', cfg)).toBeNull();

    writeEvalCache(repo, { ...baseInputs, kind: 'review', cacheKey: 'k4', payload: { n: 4 } }, cfg);
    expect(clearEvalCache(repo, 'review')).toBe(1);
    expect(clearEvalCache(repo)).toBe(1);
    expect(getEvalCacheStats(repo, cfg).totalEntries).toBe(0);
  });

  it('evaluates deterministic metric targets safely across operators, nested keys, unmeasured nulls, and traversal/prototype guards', () => {
    const dir = makeTempDir('crucible-metrics-');
    fs.mkdirSync(path.join(dir, 'ev'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'ev', 'bench.json'), JSON.stringify({
      fps: 62,
      perf: { latencyMs: 18 },
      badText: 'fast',
    }));
    const evFiles = [{ relPath: 'ev/bench.json', kind: 'text' as const, bytes: 50 }];
    const targets: MetricTarget[] = [
      { key: 'fps', operator: '>=', target: 60, unit: 'fps' },
      { key: 'perf.latencyMs', operator: '<', target: 15, unit: 'ms', source: 'ev/bench.json' },
      { key: 'missingMetric', operator: '>', target: 0 },
      { key: 'badText', operator: '<=', target: 10 },
      { key: '__proto__.polluted', operator: '>=', target: 1 },
      { key: 'fps', operator: '>=', target: 1, source: '../secret.json' },
    ];

    const res = evaluateDeterministicMetricTargets({ repoRoot: dir, targets, evidenceDirAbs: dir, evidenceFiles: evFiles });
    expect(res.map((m) => ({ key: m.key, value: m.value, passed: m.passed }))).toEqual([
      { key: 'fps', value: 62, passed: true },
      { key: 'perf.latencyMs', value: 18, passed: false },
      { key: 'missingMetric', value: null, passed: null },
      { key: 'badText', value: null, passed: null },
      { key: '__proto__.polluted', value: null, passed: null },
      { key: 'fps', value: null, passed: null },
    ]);

    // Symlink rejection (best-effort when OS permits file symlinks)
    const outside = path.join(makeTempDir('crucible-sym-'), 'out.json');
    fs.writeFileSync(outside, JSON.stringify({ fps: 120 }));
    const linkPath = path.join(dir, 'ev', 'link.json');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(outside, linkPath);
      symlinkCreated = true;
    } catch { /* Windows without Developer Mode may forbid file symlinks */ }
    if (symlinkCreated) {
      const symRes = evaluateDeterministicMetricTargets({
        repoRoot: dir,
        targets: [{ key: 'fps', operator: '>=', target: 60, source: 'ev/link.json' }],
        evidenceDirAbs: dir,
      });
      expect(symRes[0]?.passed).toBeNull();
    }
  });
});

describe('E2E short-circuit, E2E/Blind/Forge eval cache, and CLI cache command', () => {
  it('short-circuits E2E on measured metric failure with 0 LLM calls, skips on null metrics, and caches E2E hits', async () => {
    const { repo, config } = await createGitRepo({
      e2e: { enabled: true, evidenceGlobs: ['e2e-out/**'], requireEvidence: true },
    });
    fs.writeFileSync(path.join(repo, 'specs', 'ec-e2e.md'), '# E2E Cache\n## E2E Verification\n- [blocking] `C1` | Check metrics.');
    await runGit(repo, ['add', 'specs/ec-e2e.md']);
    await runGit(repo, ['commit', '-m', 'add spec']);
    const wt = await startWorktree({ repoRoot: repo, slug: 'ec-e2e' });
    const specContent = fs.readFileSync(path.join(repo, 'specs', 'ec-e2e.md'), 'utf8');

    fs.mkdirSync(path.join(wt.worktreePath, 'e2e-out'), { recursive: true });
    fs.writeFileSync(path.join(wt.worktreePath, 'e2e-out', 'metrics.json'), JSON.stringify({ fps: 30, memMb: 120 }));

    let llmCalls = 0;
    const passEval = async () => {
      llmCalls += 1;
      return {
        observedModel: 'gemini-4-carbon-high',
        parsedJson: {
          verdict: 'PASS', summary: 'All ok', checkedScenarios: ['C1'], missingScenarios: [], findings: [],
          checks: [{ id: 'C1', pass: true, evidencePath: 'e2e-out/metrics.json', reason: 'ok' }],
        },
        usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 20 },
      };
    };

    // 1. Measured failure short-circuits with 0 LLM calls
    const scFail = await runE2eVerification({
      repoRoot: repo, worktreePath: wt.worktreePath, slug: 'ec-e2e', specContent, config,
      metricTargets: [{ key: 'fps', operator: '>=', target: 60, unit: 'fps' }],
      evaluatorFn: passEval,
    });
    expect(scFail.passed).toBe(false);
    expect(llmCalls).toBe(0);
    expect(scFail.evalStep?.step).toBe('e2e-metrics');
    expect(scFail.blockingFindings[0]?.id).toBe('METRIC-1');

    // 2. Unmeasured metric (passed: null) does NOT short-circuit; shortCircuitOnMetricFail: false also proceeds
    const noScCfg: CrucibleConfig = { ...config, evalCache: { shortCircuitOnMetricFail: false } };
    const noScRes = await runE2eVerification({
      repoRoot: repo, worktreePath: wt.worktreePath, slug: 'ec-e2e', specContent, config: noScCfg,
      metricTargets: [{ key: 'fps', operator: '>=', target: 60 }, { key: 'unknownKey', operator: '<=', target: 5 }],
      evaluatorFn: passEval,
    });
    expect(noScRes.passed).toBe(true);
    expect(llmCalls).toBe(1);

    // 3. Fix evidence to pass metric -> Miss (#2 LLM call), then identical 2nd run -> Cache Hit (0 new LLM calls)
    fs.writeFileSync(path.join(wt.worktreePath, 'e2e-out', 'metrics.json'), JSON.stringify({ fps: 65, memMb: 120 }));
    const first = await runE2eVerification({
      repoRoot: repo, worktreePath: wt.worktreePath, slug: 'ec-e2e', specContent, config, ontologyHash: 'ont-v1',
      metricTargets: [{ key: 'fps', operator: '>=', target: 60 }, { key: 'unmeasured', operator: '<', target: 10 }],
      evaluatorFn: passEval,
    });
    expect(first.passed).toBe(true);
    expect(first.cacheHit).toBe(false);
    expect(llmCalls).toBe(2);

    const hit = await runE2eVerification({
      repoRoot: repo, worktreePath: wt.worktreePath, slug: 'ec-e2e', specContent, config, ontologyHash: 'ont-v1',
      metricTargets: [{ key: 'fps', operator: '>=', target: 60 }],
      evaluatorFn: passEval,
    });
    expect(hit.passed).toBe(true);
    expect(hit.cacheHit).toBe(true);
    expect(hit.evalStep?.detail).toContain('[cache hit]');
    expect(hit.usage).toBeUndefined();
    expect(llmCalls).toBe(2);

    // 4. Cache misses on ontologyHash change, evidence change, diffHash change, and noCache: true
    await runE2eVerification({
      repoRoot: repo, worktreePath: wt.worktreePath, slug: 'ec-e2e', specContent, config, ontologyHash: 'ont-v2', evaluatorFn: passEval,
    });
    expect(llmCalls).toBe(3);

    await runE2eVerification({
      repoRoot: repo, worktreePath: wt.worktreePath, slug: 'ec-e2e', specContent, config, ontologyHash: 'ont-v2', noCache: true, evaluatorFn: passEval,
    });
    expect(llmCalls).toBe(4);

    fs.writeFileSync(path.join(wt.worktreePath, 'e2e-out', 'metrics.json'), JSON.stringify({ fps: 70, memMb: 120 }));
    await runE2eVerification({
      repoRoot: repo, worktreePath: wt.worktreePath, slug: 'ec-e2e', specContent, config, ontologyHash: 'ont-v2', evaluatorFn: passEval,
    });
    expect(llmCalls).toBe(5);

    await runE2eVerification({
      repoRoot: repo, worktreePath: wt.worktreePath, slug: 'ec-e2e', specContent, config, ontologyHash: 'ont-v2', diffHash: 'custom-diff-2', evaluatorFn: passEval,
    });
    expect(llmCalls).toBe(6);
  });

  it('caches sound Blind runs (0 LLM & 0 usage on hit), invalidates on commit/ontology/noCache, and skips caching fallback/deferred runs', async () => {
    const { repo, config } = await createGitRepo();
    fs.mkdirSync(path.join(repo, 'docs', 'ontology'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'docs', 'ontology', 'core.md'), '# Ontology: Core\n- **Status:** active\n- **AppliesTo:** `src/**`\n## Concepts\n- `X` | Y\n');
    fs.writeFileSync(path.join(repo, 'specs', 'ec-blind.md'), '# Blind Cache\nAdd sub.');
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'seed ontology and spec']);

    const wt = await startWorktree({ repoRoot: repo, slug: 'ec-blind' });
    fs.writeFileSync(path.join(wt.worktreePath, 'src', 'sub.ts'), 'export const sub = (a: number, b: number) => a - b;\n');
    await runGit(wt.worktreePath, ['add', '.']);
    await runGit(wt.worktreePath, ['commit', '-m', 'feat: sub']);

    let calls = 0;
    const acceptAudit = { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'Clean', discardRationale: null, findings: [] };
    const mkRunners = (opts?: { claudeQuota?: boolean; codexQuota?: boolean }): RunnerRegistry => ({
      agy: async (r) => {
        if (opts?.claudeQuota && r.model === 'orchestrator-claude-opus-5-5-high') throw new Error("You've hit your limit");
        calls += 1;
        return { parsedJson: acceptAudit, observedModel: r.model, usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 20 } };
      },
      codex: async () => {
        if (opts?.codexQuota) throw new Error('HTTP 429 usage limit');
        calls += 1;
        return { parsedJson: acceptAudit, observedModel: 'gpt-6.2-sol', usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 20 } };
      },
      claude: async (r) => {
        calls += 1;
        return { parsedJson: acceptAudit, observedModel: r.model, usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 20 } };
      },
    });

    // 1. Incomplete/fallback/DEFERRED_QUOTA run (using explicit 3-active config with quotaFallback) must NOT be cached
    const twoModelCfg: CrucibleConfig = {
      ...config,
      evaluators: config.evaluators.map((e) => (e.id === 'codex' ? { ...e, optIn: false } : e)),
    };
    const fallbackCfg: CrucibleConfig = {
      ...twoModelCfg,
      evaluators: [
        ...twoModelCfg.evaluators.filter((e) => e.id !== 'claude'),
        { id: 'claude', label: 'Agy Opus', provider: 'agy', model: 'orchestrator-claude-opus-5-5-high', effort: 'high', required: false, quotaExempt: true, quotaFallback: { provider: 'claude', model: 'opus', effort: 'high' } },
      ],
    };
    const deferred = await runBlindTrial({ repoRoot: repo, slug: 'ec-blind', config: fallbackCfg, mode: 'audit', runners: mkRunners({ claudeQuota: true, codexQuota: true }) });
    expect(deferred.pendingEvaluators).toEqual(['codex']);
    expect(deferred.evaluatorResults.find((e) => e.evaluatorId === 'claude')?.fallbackFrom).toBe('agy');
    expect(getEvalCacheStats(repo, config.evalCache).blindEntries).toBe(0);

    // 2. Explicit 2-model panel (opt-in claude excluded) populates cache -> 2nd run is a cache hit with 0 LLM calls and 0 new usage entries
    calls = 0;
    const usageBefore = readLedgerEntries(repo).filter((e) => e.kind === 'usage' && e.slug === 'ec-blind').length;
    const first = await runBlindTrial({ repoRoot: repo, slug: 'ec-blind', config: twoModelCfg, mode: 'audit', runners: mkRunners() });
    expect(first.canMerge).toBe(true);
    expect(first.quickOnly).toBe(false);
    expect(first.cacheHit).toBe(false);
    expect(first.evaluatorResults.map((e) => e.evaluatorId)).toEqual(['antigravity', 'codex']);
    expect(calls).toBe(2);
    const usageAfterFirst = readLedgerEntries(repo).filter((e) => e.kind === 'usage' && e.slug === 'ec-blind').length;
    expect(usageAfterFirst).toBe(usageBefore + 2);

    const hit = await runBlindTrial({ repoRoot: repo, slug: 'ec-blind', config: twoModelCfg, mode: 'audit', runners: mkRunners() });
    expect(hit.canMerge).toBe(true);
    expect(hit.cacheHit).toBe(true);
    expect(calls).toBe(2);
    expect(readLedgerEntries(repo).filter((e) => e.kind === 'usage' && e.slug === 'ec-blind')).toHaveLength(usageAfterFirst);

    // Explicit 3-model opt-in does not collide with default 2-model cache entry, and caches separately
    const optInRun = await runBlindTrial({ repoRoot: repo, slug: 'ec-blind', config: twoModelCfg, mode: 'audit', evaluatorIds: ['antigravity', 'codex', 'claude'], runners: mkRunners() });
    expect(optInRun.cacheHit).toBe(false);
    expect(optInRun.evaluatorResults.map((e) => e.evaluatorId)).toEqual(['antigravity', 'codex', 'claude']);
    expect(calls).toBe(5);
    const optInHit = await runBlindTrial({ repoRoot: repo, slug: 'ec-blind', config, mode: 'audit', evaluatorIds: ['antigravity', 'codex', 'claude'], runners: mkRunners() });
    expect(optInHit.cacheHit).toBe(true);
    expect(calls).toBe(5);

    // 3. Miss on noCache, ontology edit, and new commit (explicit 2-model panel)
    await runBlindTrial({ repoRoot: repo, slug: 'ec-blind', config: twoModelCfg, mode: 'audit', noCache: true, runners: mkRunners() });
    expect(calls).toBe(7);

    fs.writeFileSync(path.join(repo, 'docs', 'ontology', 'core.md'), '# Ontology: Core\n- **Status:** active\n- **AppliesTo:** `src/**`\n## Concepts\n- `X` | Updated\n');
    await runBlindTrial({ repoRoot: repo, slug: 'ec-blind', config: twoModelCfg, mode: 'audit', runners: mkRunners() });
    expect(calls).toBe(9);

    fs.writeFileSync(path.join(wt.worktreePath, 'src', 'sub.ts'), 'export const sub = (a: number, b: number) => a - b - 0;\n');
    await runGit(wt.worktreePath, ['add', '.']);
    await runGit(wt.worktreePath, ['commit', '-m', 'tweak sub']);
    await runBlindTrial({ repoRoot: repo, slug: 'ec-blind', config: twoModelCfg, mode: 'audit', runners: mkRunners() });
    expect(calls).toBe(11);
  });

  it('wires ontology metrics & cache through runForgeTask and exposes CLI cache stats/clear commands', async () => {
    const { repo, config } = await createGitRepo({
      e2e: { enabled: true, evidenceGlobs: ['logs/${slug}.json'], requireEvidence: true, maxFixes: 1 },
    });
    fs.mkdirSync(path.join(repo, 'docs', 'ontology'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'docs', 'ontology', 'perf.md'), [
      '# Ontology: Perf',
      '- **Status:** active',
      '- **AppliesTo:** `src/**`',
      '## Metrics',
      '- `latencyMs` | <= 50 | unit: ms',
    ].join('\n'));
    fs.writeFileSync(path.join(repo, 'specs', 'ec-forge.md'), '# Forge Cache\n- **Complexity:** simple\nWrite src/work.ts.');
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'seed forge test']);

    let e2eCalls = 0;
    const forgeRes = await runForgeTask({
      repoRoot: repo,
      slug: 'ec-forge',
      config,
      surgeonFn: async (req) => {
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'work.ts'), 'export const OK = true;\n');
        const latencyMs = req.prompt.includes('Layer 2 E2E verification failed') ? 20 : 120;
        fs.mkdirSync(path.join(req.worktreePath, 'logs'), { recursive: true });
        fs.writeFileSync(path.join(req.worktreePath, 'logs', 'ec-forge.json'), JSON.stringify({ latencyMs }));
        return { summary: `latency=${latencyMs}`, filesTouched: ['src/work.ts'], conversationId: 'conv-ec-f' };
      },
      e2eEvaluatorFn: async () => {
        e2eCalls += 1;
        return {
          observedModel: 'gemini-4-carbon-high',
          parsedJson: { verdict: 'PASS', summary: 'Fast', checkedScenarios: ['perf'], missingScenarios: [], findings: [] },
        };
      },
    });
    expect(forgeRes.canMerge).toBe(true);
    expect(e2eCalls).toBe(1);
    expect(getEvalCacheStats(repo, config.evalCache).e2eEntries).toBe(1);

    let statsOut = '';
    expect(await runCli(['cache', 'stats', '--json', '--repo', repo], { writeOut: (s) => { statsOut += s; } })).toBe(0);
    expect(JSON.parse(statsOut)).toMatchObject({ totalEntries: 1, e2eEntries: 1, blindEntries: 0 });

    let clearOut = '';
    expect(await runCli(['cache', 'clear', '--kind', 'e2e', '--json', '--repo', repo], { writeOut: (s) => { clearOut += s; } })).toBe(0);
    expect(JSON.parse(clearOut)).toEqual({ deleted: 1, kind: 'e2e' });
    expect(getEvalCacheStats(repo, config.evalCache).totalEntries).toBe(0);

    await expect(runCli(['cache', 'clear', '--kind', 'invalid', '--repo', repo])).rejects.toThrow(/Invalid --kind/);

    // semantic-contract cache clear + help text
    let helpOut = '';
    expect(await runCli(['--help'], { writeOut: (s) => { helpOut += s; } })).toBe(0);
    expect(helpOut).toContain('cache clear [--kind e2e|review|semantic-contract]');

    const baseKey = { diffHash: 'd1', ontologyHash: '', evidenceHash: '', specHash: 's1', configFingerprint: 'c1' };
    writeEvalCache(repo, { ...baseKey, kind: 'e2e', cacheKey: 'k-e2e', payload: { passed: true } }, config.evalCache);
    writeEvalCache(repo, { ...baseKey, kind: 'review', cacheKey: 'k-blind', payload: { ok: true } }, config.evalCache);
    writeEvalCache(repo, { ...baseKey, kind: 'semantic-contract', cacheKey: 'k-sc', payload: { passed: true, overallStatus: 'VERIFIED' } }, config.evalCache);

    let scClearOut = '';
    expect(await runCli(['cache', 'clear', '--kind', 'semantic-contract', '--json', '--repo', repo], { writeOut: (s) => { scClearOut += s; } })).toBe(0);
    expect(JSON.parse(scClearOut)).toEqual({ deleted: 1, kind: 'semantic-contract' });
    expect(getEvalCacheStats(repo, config.evalCache)).toMatchObject({ totalEntries: 2, e2eEntries: 1, blindEntries: 1, semanticContractEntries: 0 });
    expect(clearEvalCache(repo)).toBe(2);
  });

  it.each<{ name: string; payload: unknown; cacheable: boolean }>([
    { name: 'generic passing payload', payload: { n: 1 }, cacheable: true },
    { name: 'semantic pass with advisory failure', payload: { passed: true, overallStatus: 'VERIFIED', evalOutput: { verdict: 'PASS', overallStatus: 'VERIFIED', checks: [{ id: 'A1', blocking: false, status: 'VIOLATED', pass: false }] }, blockingFailures: [], advisoryFailures: [{ id: 'A1' }] }, cacheable: true },
    { name: 'passed=false', payload: { passed: false }, cacheable: false },
    { name: 'canAccept=false', payload: { canMerge: false }, cacheable: false },
    { name: 'VIOLATED overallStatus', payload: { passed: true, overallStatus: 'VIOLATED' }, cacheable: false },
    { name: 'INSUFFICIENT_EVIDENCE overallStatus', payload: { overallStatus: 'INSUFFICIENT_EVIDENCE' }, cacheable: false },
    { name: 'verdict=FAIL', payload: { verdict: 'FAIL' }, cacheable: false },
    { name: 'blocking check violated in evalOutput', payload: { evalOutput: { verdict: 'PASS', checks: [{ id: 'B1', blocking: true, status: 'VIOLATED', pass: false }] } }, cacheable: false },
    { name: 'non-empty blockingFailures', payload: { blockingFailures: [{ id: 'B1' }] }, cacheable: false },
    { name: 'non-empty blockingFindings', payload: { blockingFindings: [{ id: 'E1' }] }, cacheable: false },
    { name: 'overallRecommendation FIX', payload: { overallRecommendation: 'FIX' }, cacheable: false },
    { name: 'triageOnly true', payload: { quickOnly: true }, cacheable: false },
    { name: 'requiredDiffTruncated true', payload: { requiredDiffTruncated: true }, cacheable: false },
    { name: 'requiredDiffTruncated covered by AST scope-aware summary', payload: { requiredDiffTruncated: true, testRefactorScopeAware: true, astSummaryIncluded: true }, cacheable: true },
    { name: 'pendingEvaluators non-empty', payload: { pendingEvaluators: ['codex'] }, cacheable: false },
    {
      name: 'unsettled evaluator L4 finding',
      payload: {
        minBlockingSeverity: 4,
        evaluatorResults: [{
          evaluatorId: 'antigravity',
          status: 'COMPLETED',
          audit: { findings: [{ id: 'F1', severity: 4 }] },
          blackbox: null,
        }],
      },
      cacheable: false,
    },
    {
      name: 'failed blackbox run without consensus',
      payload: {
        evaluatorResults: [{
          evaluatorId: 'antigravity',
          status: 'COMPLETED',
          audit: null,
          blackbox: { outcome: { compiled: true, executed: true, passedTests: 2, failedTests: 1 } },
        }],
      },
      cacheable: false,
    },
    {
      name: 'uncompiled blackbox run',
      payload: {
        evaluatorResults: [{
          evaluatorId: 'antigravity',
          status: 'COMPLETED',
          audit: null,
          blackbox: { outcome: { compiled: false, executed: false, passedTests: 0, failedTests: 0 } },
        }],
      },
      cacheable: false,
    },
    {
      name: 'consensus round ballot ERROR',
      payload: {
        evaluatorResults: [{ evaluatorId: 'antigravity', status: 'COMPLETED', audit: { findings: [] }, blackbox: null }],
        consensus: {
          status: 'CONVERGED_UNANIMOUS',
          issues: [],
          outcomes: [],
          rounds: [{ round: 1, ballots: [{ evaluatorId: 'codex', status: 'ERROR' }] }],
        },
      },
      cacheable: false,
    },
    {
      name: 'settled consensus clearing L4 finding',
      payload: {
        canMerge: true,
        overallRecommendation: 'APPROVE',
        quickOnly: false,
        evaluatorResults: [{
          evaluatorId: 'antigravity',
          status: 'COMPLETED',
          audit: { findings: [{ id: 'F1', severity: 4 }] },
          blackbox: null,
        }],
        consensus: {
          status: 'CONVERGED_UNANIMOUS',
          issues: [{ issueId: 'C1', kind: 'audit-finding', sourceEvaluatorId: 'antigravity' }],
          outcomes: [{ issueId: 'C1', blocking: false, finalDecision: 'DOWNGRADE_ADVISORY' }],
          rounds: [{ round: 1, ballots: [{ evaluatorId: 'antigravity', status: 'COMPLETED' }] }],
        },
      },
      cacheable: true,
    },
    {
      name: 'visualEvaluationStatus unavailable',
      payload: {
        canMerge: true,
        overallRecommendation: 'APPROVE',
        visualEvaluationStatus: 'unavailable',
        evaluatorResults: [{ evaluatorId: 'antigravity', status: 'COMPLETED', audit: { findings: [] }, blackbox: null }],
      },
      cacheable: false,
    },
    {
      name: 'visualEvaluationUnavailable flag true',
      payload: {
        canMerge: true,
        overallRecommendation: 'APPROVE',
        visualEvaluationUnavailable: true,
        evaluatorResults: [{ evaluatorId: 'antigravity', status: 'COMPLETED', audit: { findings: [] }, blackbox: null }],
      },
      cacheable: false,
    },
    {
      name: 'status UNAVAILABLE',
      payload: {
        status: 'UNAVAILABLE',
        evaluatorResults: [{ evaluatorId: 'antigravity', status: 'COMPLETED', audit: { findings: [] }, blackbox: null }],
      },
      cacheable: false,
    },
    {
      name: 'bound visuals missing evaluated status',
      payload: {
        canMerge: true,
        overallRecommendation: 'APPROVE',
        visualAttachmentIds: ['att_01234567'],
        visualAttachmentsHash: 'hash-a',
        evaluatorResults: [{ evaluatorId: 'antigravity', status: 'COMPLETED', audit: { findings: [] }, blackbox: null }],
      },
      cacheable: false,
    },
    {
      name: 'bound visuals mismatched evaluator hash',
      payload: {
        canMerge: true,
        overallRecommendation: 'APPROVE',
        visualAttachmentIds: ['att_01234567'],
        visualAttachmentsHash: 'hash-b',
        visualEvaluationStatus: 'evaluated',
        evaluatorResults: [{
          evaluatorId: 'antigravity',
          status: 'COMPLETED',
          visualEvaluationStatus: 'evaluated',
          visualAttachmentsHash: 'hash-a',
          audit: { findings: [] },
          blackbox: null,
        }],
      },
      cacheable: false,
    },
    {
      name: 'bound visuals fully evaluated with matching hash',
      payload: {
        canMerge: true,
        overallRecommendation: 'APPROVE',
        visualAttachmentIds: ['att_01234567'],
        visualAttachmentsHash: 'hash-b',
        visualEvaluationStatus: 'evaluated',
        evaluatorResults: [{
          evaluatorId: 'antigravity',
          status: 'COMPLETED',
          visualEvaluationStatus: 'evaluated',
          visualAttachmentsHash: 'hash-b',
          audit: { findings: [] },
          blackbox: null,
        }],
      },
      cacheable: true,
    },
  ])('eval-cache hygiene: $name (cacheable=$cacheable)', ({ payload, cacheable }) => {
    expect(isCacheableEvalPayload(payload)).toBe(cacheable);
    const repo = makeTempDir('crucible-hygiene-');
    const inputs = { kind: 'semantic-contract' as const, diffHash: 'd', ontologyHash: '', evidenceHash: '', specHash: 's', configFingerprint: 'c' };
    writeEvalCache(repo, { ...inputs, cacheKey: 'k-item', payload });
    expect(readEvalCache(repo, 'semantic-contract', 'k-item') !== null).toBe(cacheable);

    if (!cacheable) {
      // Seed pre-existing negative/inconclusive entry directly in SQLite -> read returns null & purges
      const nowIso = new Date().toISOString();
      withStateDb(repo, (db) => {
        db.setCache('eval_cache:semantic-contract:k-legacy', JSON.stringify({
          schemaVersion: 'crucible-eval-cache-v1', ...inputs, cacheKey: 'k-legacy', createdAt: nowIso, hitCount: 0, payload,
        }), nowIso);
      });
      expect(getEvalCacheStats(repo).totalEntries).toBe(0);
      expect(readEvalCache(repo, 'semantic-contract', 'k-legacy')).toBeNull();
      expect(withStateDb(repo, (db) => db.getCache('eval_cache:semantic-contract:k-legacy'))).toBeNull();
    }
  });

  it('does not cache E2E FAIL or negative/triage Blind verdicts', async () => {
    const { repo, config } = await createGitRepo({
      e2e: { enabled: true, evidenceGlobs: ['e2e-out/**'], requireEvidence: true },
    });
    const specContent = '# Negative Cache\nAdd negative cache checks.\n';
    fs.writeFileSync(path.join(repo, 'specs', 'neg-cache.md'), specContent);
    await runGit(repo, ['add', 'specs/neg-cache.md']);
    await runGit(repo, ['commit', '-m', 'add neg-cache spec']);
    const wt = await startWorktree({ repoRoot: repo, slug: 'neg-cache' });
    fs.writeFileSync(path.join(wt.worktreePath, 'src', 'neg.ts'), 'export const NEG = 1;\n');
    await runGit(wt.worktreePath, ['add', 'src/neg.ts']);
    await runGit(wt.worktreePath, ['commit', '-m', 'add neg']);
    fs.mkdirSync(path.join(wt.worktreePath, 'e2e-out'), { recursive: true });
    fs.writeFileSync(path.join(wt.worktreePath, 'e2e-out', 'ok.json'), '{"ok":true}');

    let e2eCalls = 0;
    const failE2e = async () => {
      e2eCalls += 1;
      return {
        observedModel: 'm',
        parsedJson: { verdict: 'FAIL', summary: 'bad', checkedScenarios: [], missingScenarios: ['flow'], findings: [] },
      };
    };
    const e1 = await runE2eVerification({ repoRoot: repo, worktreePath: wt.worktreePath, slug: 'neg-cache', specContent, config, evaluatorFn: failE2e });
    const e2 = await runE2eVerification({ repoRoot: repo, worktreePath: wt.worktreePath, slug: 'neg-cache', specContent, config, evaluatorFn: failE2e });
    expect([e1.passed, e2.passed, e2eCalls, getEvalCacheStats(repo, config.evalCache).e2eEntries]).toEqual([false, false, 2, 0]);
    fs.rmSync(path.join(wt.worktreePath, 'e2e-out'), { recursive: true, force: true });

    // Single-evaluator non-consensus FIX (L4) must NOT be cached
    let fixCalls = 0;
    const singleEvalCfg: CrucibleConfig = { ...config, evaluators: config.evaluators.filter((e) => e.id === 'antigravity') };
    const fixRunners: RunnerRegistry = {
      agy: async () => {
        fixCalls += 1;
        return {
          observedModel: 'm',
          parsedJson: {
            recommendation: 'FIX',
            conceptualIntegrityScore: 6,
            summary: 'L4 bug',
            discardRationale: null,
            findings: [{ id: 'F1', severity: 4, category: 'correctness', filePath: 'src/neg.ts', summary: 'bug', action: 'fix' }],
          },
        };
      },
      codex: async () => { throw new Error('unused'); },
      claude: async () => { throw new Error('unused'); },
    };
    const f1 = await runBlindTrial({ repoRoot: repo, slug: 'neg-cache', config: singleEvalCfg, mode: 'audit', runners: fixRunners });
    const f2 = await runBlindTrial({ repoRoot: repo, slug: 'neg-cache', config: singleEvalCfg, mode: 'audit', runners: fixRunners });
    expect([f1.canMerge, f2.cacheHit, fixCalls, getEvalCacheStats(repo, config.evalCache).blindEntries]).toEqual([false, false, 2, 0]);

    // Triage ACCEPT must NOT be cached
    let triageCalls = 0;
    const acceptRunners: RunnerRegistry = {
      agy: async () => {
        triageCalls += 1;
        return { observedModel: 'm', parsedJson: { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'ok', discardRationale: null, findings: [] } };
      },
      codex: async () => { throw new Error('unused'); },
      claude: async () => { throw new Error('unused'); },
    };
    const t1 = await runBlindTrial({ repoRoot: repo, slug: 'neg-cache', config, mode: 'audit', quick: true, runners: acceptRunners });
    const t2 = await runBlindTrial({ repoRoot: repo, slug: 'neg-cache', config, mode: 'audit', quick: true, runners: acceptRunners });
    expect([t1.quickOnly, t1.canMerge, t2.cacheHit, triageCalls, getEvalCacheStats(repo, config.evalCache).blindEntries]).toEqual([true, false, false, 2, 0]);
  });
});
