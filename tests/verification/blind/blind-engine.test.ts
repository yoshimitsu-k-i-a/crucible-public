import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { resolveBlindConsensusConfig } from '../../../src/verification/blind/blind-consensus.js';
import { computePanelVerdict, normalizeDeterministicVerificationForBlind, reverifyTrial, runBlindTrial, specHasSemanticContractsSection } from '../../../src/verification/blind/blind-engine.js';
import { issueOrReviseWorkOrder } from '../../../src/governance/protocol/protocol-ledger.js';
import { DEFAULT_CONFIG, loadConfig } from '../../../src/config.js';
import { verifyWorkspace } from '../../../src/verification/evidence/verifier.js';
import { withStateDb } from '../../../src/infrastructure/database/state-db.js';
import { withVerifyLock } from '../../../src/execution/worktree/worktree-locks.js';
import { getE2eArchiveManifestRelPath, getE2eEvidenceDirRelPath } from '../../../src/verification/evidence/e2e-runner.js';
import { computeEvalCacheKey, computeFilesContentHash, computeTextSha256, computeWorktreeDiffHash } from '../../../src/verification/review/eval-cache.js';
import { buildWorkspaceOntologyPromptBlock, resolveOntologyForPaths } from '../../../src/governance/ontology/ontology-catalog.js';
import { renderTrialMarkdown } from '../../../src/observability/telemetry/report-renderer.js';
import type { RunnerRegistry } from '../../../src/execution/runners/process-runner.js';
import { readTaskStatus, renderOverviewMarkdown, writeTaskStatus } from '../../../src/infrastructure/database/state-snapshot.js';
import type { CrucibleConfig, EvaluatorTrialResult } from '../../../src/types.js';
import { readLedgerEntries } from '../../../src/observability/cost/usage-cost.js';
import { acceptWorktree, normalizeTrialRecord, runGit, startWorktree, verifyWorktreeTask, writeTrialRecord } from '../../../src/execution/worktree/worktree.js';
import { createBlindSampleRepoFactory } from './blind-fixture.js';
import { cleanupTempDirs } from '../../helpers/git-repo-fixture.js';

const tempRepos: string[] = [];
const blindRepoFactory = createBlindSampleRepoFactory();
const createSampleTargetRepo = (maxProductionLines = 3000) => blindRepoFactory.createSampleTargetRepo(tempRepos, maxProductionLines);
const prepareCandidateWorktree = blindRepoFactory.prepareCandidateWorktree;

afterEach(() => cleanupTempDirs(tempRepos));
afterAll(() => blindRepoFactory.dispose());

const makeThreeActiveAgyOpusConfig = (
  base: CrucibleConfig,
  claudeFallback: CrucibleConfig['evaluators'][number]['quotaFallback'] = { provider: 'claude', model: 'opus', effort: 'high' },
): CrucibleConfig => ({
  ...base,
  evaluators: [
    ...base.evaluators.filter((e) => e.id !== 'claude'),
    { id: 'claude', label: 'Orchestrator Claude Opus 5.5 High', provider: 'agy', model: 'orchestrator-claude-opus-5-5-high', effort: 'high', required: false, quotaExempt: true, quotaFallback: claudeFallback },
  ],
});

const acceptAudit = { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'Clean and crisp', discardRationale: '', findings: [] };
const passingBlackbox = {
  targetedRisks: ['division by zero'],
  testFileContent: 'import { expect, it } from "vitest";\nimport { divide } from "../src/math.js";\nit("handles basic divide", () => expect(divide(6, 2)).toBe(3));',
};

describe('computePanelVerdict & runBlindTrial', () => {
  it('rejects a concurrent WorkOrder revision, then verifies its new contract just once through merge', async () => {
    const { repo, config } = await createSampleTargetRepo();
    const slug = 'manual-audit';
    const trace = path.join(repo, '.crucible-runtime', 'check-count');
    config.verifyCommands = [{ name: 'integration', tier: 'full',
      command: `node -e "require('fs').appendFileSync(process.argv[1], 'x')" "${trace.replaceAll('\\', '/')}"` }];
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(config));
    fs.mkdirSync(path.join(repo, 'docs/ontology'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'docs/ontology/engine.md'),
      '# Ontology: Engine\n- **Status:** active\n- **AppliesTo:** src/**\n## Responsibility\nCompute values.\n');
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'prepare']);
    const issue = (criterion: string) => issueOrReviseWorkOrder(repo, {
      id: slug, title: 'Improve math', purpose: 'Expose numeric constant', acceptanceCriteria: [criterion],
      domainIds: ['engine'], targetFiles: ['src/math.ts'], mergeApproval: 'manual',
    });
    issue('Export correct value');
    const { worktreePath } = await startWorktree({ repoRoot: repo, slug, baseRef: 'main' });
    fs.writeFileSync(path.join(worktreePath, 'src/math.ts'), 'export const value = 3;\n');
    await runGit(worktreePath, ['add', '.']);
    await runGit(worktreePath, ['commit', '-m', 'candidate']);
    const runner: RunnerRegistry['agy'] = async r => ({ parsedJson: acceptAudit, observedModel: r.model });
    const review = () => runBlindTrial({ repoRoot: repo, slug, config: loadConfig(repo), mode: 'audit', noCache: true,
      runners: { agy: runner, codex: runner, claude: runner } });
    let first: ReturnType<typeof review> | undefined;
    await withVerifyLock(repo, async () => {
      first = review();
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && !withStateDb(repo, db => db.listTaskEvents({ slug })
        .some(e => e.eventType === 'verify_wait_start'), { readonly: true })) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      issue('Export the exact value three');
    });
    expect((await first)?.canMerge).toBe(false);
    expect(readTaskStatus(repo, slug)?.note).toContain('revised during review');
    expect((await review()).canMerge).toBe(true);
    expect(fs.readFileSync(trace, 'utf8')).toBe('xx');
    await acceptWorktree({ repoRoot: repo, slug, brainDir: path.join(repo, '.crucible-runtime', 'brain') });
    expect(fs.readFileSync(trace, 'utf8')).toBe('xx');
    const receipt = JSON.parse(fs.readFileSync(path.join(repo, '.crucible-runtime/verify-evidence', slug + '.json'), 'utf8'));
    expect(receipt.mergeVerification.mode).toBe('reused');
    withStateDb(repo, db => {
      expect(db.getWorkOrder(slug)?.status).toBe('MERGED');
      expect(db.getOrchestratorItemBySlug(slug)?.stage).toBe('MERGED');
      expect(db.listProtocolMessages({kind:'integration_outcome', workOrderId:slug})).toMatchObject([
        {status:'MERGED', headSha:receipt.commitSha},
      ]);
    }, {readonly:true});
  });

  it.each(['cached', 'provided', 'raw', 'unbound', 'semantic', 'loc-cap', 'unchanged', 'accept', 'rebase'])('checks npm fallback reuse against the current config (%s)', async stage => {
    const { repo, config } = await createSampleTargetRepo();
    const slug = 'changed-verification';
    delete config.verifyCommands;
    config.run = { ...config.run, verifyTier: 'fast' };
    // Model a local config change independently of the candidate and base commits.
    const save = () => fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(config));
    save();
    fs.appendFileSync(path.join(repo, '.gitignore'), 'crucible.config.json\n');
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'demo', scripts: { build: 'node -e "process.exit(0)"' } }));
    await runGit(repo, ['rm', '--cached', 'crucible.config.json']);
    await runGit(repo, ['add', '.gitignore', 'package.json']);
    await runGit(repo, ['commit', '-m', 'use local config']);
    const worktree = await prepareCandidateWorktree(repo, slug, 'export const value = 1;\nexport const other = 2;\n');
    const opts = { repoRoot: repo, slug, config };
    const raw = ['raw', 'unbound', 'semantic', 'loc-cap', 'unchanged'].includes(stage);
    const initial = raw
      ? await verifyWorkspace(worktree, config, { tier: 'full', changedFiles: ['src/math.ts'], baseRef: 'main',
          specPath: path.join(worktree, 'specs', slug + '.md') })
      : await verifyWorktreeTask({ ...opts, tier: 'fast' });
    expect(initial.passed).toBe(true);
    if (raw) expect(initial.gateReceipt).toBeUndefined();
    if (stage === 'unbound') delete initial.verifyConfigHash;
    if (stage === 'semantic') {
      initial.passed = false;
      initial.steps.push({ step: 'semantic-contracts', passed: false, durationMs: 1, detail: 'failed' });
    }
    const change = () => {
      config.verifyCommands = [{ name: 'new-check', tier: 'full', command: 'node -e "process.exit(1)"' }];
      save();
    };
    const beforeReview = ['cached', 'provided', 'raw', 'unbound', 'semantic'].includes(stage);
    if (stage === 'loc-cap') {
      expect(initial.productionLines).toBeGreaterThan(1);
      config.maxProductionLines = 1;
      save();
    } else if (beforeReview) change();
    const runner: RunnerRegistry['agy'] = async r => ({ parsedJson: acceptAudit, observedModel: r.model });
    const trial = await runBlindTrial({ ...opts, mode: 'audit', noCache: true,
      ...(stage === 'provided' || raw ? { preVerified: initial } : {}),
      runners: { agy: runner, codex: runner, claude: runner } });
    if (stage === 'unchanged') {
      expect(trial?.canMerge).toBe(true);
      const timing = withStateDb(repo, db => db.listTaskEvents({ stream: 'measurements', slug })
        .find(e => e.eventType === 'review_timing'));
      expect(JSON.parse(timing!.detail!).verification).toBe('provided');
      return;
    }
    if (stage === 'loc-cap') {
      expect(trial?.canMerge).toBe(false);
      expect(readTaskStatus(repo, slug)?.verification?.steps).toContainEqual(
        expect.objectContaining({ step: 'loc-cap', passed: false }));
      return;
    }
    if (beforeReview) {
      expect(trial?.deterministicPassed).toBe(false);
      expect(trial?.canMerge).toBe(false);
      return;
    }
    expect(trial?.canMerge).toBe(true);
    change();
    if (stage === 'rebase') await runGit(repo, ['commit', '--allow-empty', '-m', 'advance base']);
    const head = await runGit(repo, ['rev-parse', 'HEAD']);
    await expect(acceptWorktree({ repoRoot: repo, slug, brainDir: path.join(repo, '.crucible-runtime', 'brain') }))
      .rejects.toThrow(/new-check/);
    expect(await runGit(repo, ['rev-parse', 'HEAD'])).toBe(head);
  });

  it.each(['build', 'typecheck', 'legacy'] as const)('blocks a full-only npm failure without a test script (%s)', async kind => {
    const { repo, config } = await createSampleTargetRepo();
    delete config.verifyCommands;
    const slug = 'npm-tier';
    const step = kind === 'legacy' ? 'build' : kind;
    const command = `node -e "process.exit(process.env.CRUCIBLE_VERIFY_TIER === 'full' ? 1 : 0)"`;
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'demo', scripts: { [step]: command } }));
    await runGit(repo, ['add', 'package.json']);
    await runGit(repo, ['commit', '-m', 'tier-sensitive npm script']);
    await prepareCandidateWorktree(repo, slug, 'export const value = 1;\n');
    if (kind === 'legacy') {
      const seed = structuredClone(config);
      seed.verifyCommands = [{ name: step, command: 'node -e "process.exit(0)"' }];
      await verifyWorktreeTask({ repoRoot: repo, slug, config: seed, tier: 'fast' });
      expect(readTaskStatus(repo, slug)?.verifyPassed).toBe(true);
    } else {
      const result = await verifyWorktreeTask({ repoRoot: repo, slug, config, tier: 'fast' });
      expect(result.steps.find(s => s.step === step)?.passed).toBe(false);
    }
    const runner: RunnerRegistry['agy'] = async r => ({ parsedJson: acceptAudit, observedModel: r.model });
    const trial = await runBlindTrial({ repoRoot: repo, slug, config, mode: 'audit', noCache: true,
      runners: { agy: runner, codex: runner, claude: runner } });
    expect(trial?.deterministicPassed).toBe(false);
    expect(trial?.canMerge).toBe(false);
  });

  it.each([
    ['unrelated/**', 'unrelated/**', 'cached'],
    ['src/**', 'src/**', 'fresh-incomplete'],
    ['unrelated/**', 'src/**', 'fresh-incomplete'],
  ])('checks fast verification reuse before independent audit for %s -> %s', async (trigger, current, expected) => {
    const { repo, config } = await createSampleTargetRepo();
    const slug = 'fast-review';
    await prepareCandidateWorktree(repo, slug, 'export const divide = (a: number, b: number) => a / b;\n');
    config.verifyCommands = [
      { name: 'unit', command: 'node -e "process.exit(0)"' },
      { name: 'heavy', command: 'node -e "process.exit(0)"', tier: 'full', whenChanged: [trigger] },
    ];
    const fast = await verifyWorktreeTask({ repoRoot: repo, slug, config, tier: 'fast' });
    expect(fast.passed).toBe(true);
    config.verifyCommands[1]!.whenChanged = [current];
    const runner: RunnerRegistry['agy'] = async r => ({ parsedJson: acceptAudit, observedModel: r.model });
    await runBlindTrial({ repoRoot: repo, slug, config, mode: 'audit', noCache: true,
      runners: { agy: runner, codex: runner, claude: runner } });
    const detail = withStateDb(repo, db => JSON.parse(db.listTaskEvents({ slug, stream: 'measurements' })
      .find(e => e.eventType === 'review_timing')!.detail!));
    expect(detail.verification).toBe(expected);
    expect(detail.evaluation).toBe('panel');
  });

  it('measures a contended fresh check without counting it as evaluator time', async () => {
    const { repo, config } = await createSampleTargetRepo();
    const slug = 'timed-review';
    await prepareCandidateWorktree(repo, slug, 'export const divide = (a: number, b: number) => a / b;\n');
    const events = () => withStateDb(repo, db => db.listTaskEvents({ slug }), { readonly: true });
    const runner: RunnerRegistry['agy'] = async r => ({ parsedJson: acceptAudit, observedModel: r.model });
    let trial: ReturnType<typeof runBlindTrial> | undefined;
    await withVerifyLock(repo, async () => {
      trial = runBlindTrial({ repoRoot: repo, slug, config, mode: 'audit', noCache: true,
        runners: { agy: runner, codex: runner, claude: runner } });
      const deadline = Date.now() + 5000;
      while (!events().some(e => e.eventType === 'verify_wait_start') && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    });
    expect((await trial)?.deterministicPassed).toBe(true);
    const detail = withStateDb(repo, db => JSON.parse(db.listTaskEvents({ slug, stream: 'measurements' })
      .find(e => e.eventType === 'review_timing')!.detail!));
    expect(detail.verification).toMatch(/^fresh-/);
    expect(detail.evaluation).toBe('panel');
    expect(detail.lockWaitMs).toBeGreaterThan(0);
    expect(detail.ms.verify).toBeGreaterThanOrEqual(detail.lockWaitMs);
    expect(events().some(e => e.eventType === 'verify_wait_end')).toBe(true);
  });

  it('defaults to 2-model panel excluding opt-in claude, supports explicit opt-in merge/3-model runs, and marks missing default evaluators as triageOnly', async () => {
    const { repo, config } = await createSampleTargetRepo();
    await prepareCandidateWorktree(repo, 'safe-math', 'export function divide(a: number, b: number): number { if (b === 0) throw new Error("zero"); return a / b; }\n');

    const claudeCalls: Array<{ model: string; effort: string }> = [];
    const runners: RunnerRegistry = {
      agy: async (r) => ({ parsedJson: 'testFileContent' in (r.jsonSchema['properties'] as object) ? passingBlackbox : acceptAudit, observedModel: 'gemini-pro-orchestrator' }),
      codex: async (r) => ({ parsedJson: 'testFileContent' in (r.jsonSchema['properties'] as object) ? passingBlackbox : acceptAudit, observedModel: 'gpt-6.1-sol/ultra' }),
      claude: async (r) => {
        claudeCalls.push({ model: r.model, effort: r.effort });
        return { parsedJson: 'testFileContent' in (r.jsonSchema['properties'] as object) ? passingBlackbox : acceptAudit, observedModel: 'claude-fable-5-2' };
      },
    };

    // 1. Default panel runs only [antigravity, codex] (zero claude calls) and unlocks accept
    const trial = await runBlindTrial({ repoRoot: repo, slug: 'safe-math', config, mode: 'both', runners });
    expect(trial.canMerge).toBe(true);
    expect(trial.quickOnly).toBe(false);
    expect(trial.overallRecommendation).toBe('APPROVE');
    expect(trial.pendingEvaluators).toEqual([]);
    expect(trial.evaluatorResults.map((e) => e.evaluatorId)).toEqual(['antigravity', 'codex']);
    expect(trial.evaluatorResults.every((e) => e.status === 'COMPLETED')).toBe(true);
    expect(claudeCalls).toHaveLength(0);

    // 2. Targeted opt-in (--evaluators claude) merges onto existing default trial on the same commit SHA
    const mergedOptIn = await runBlindTrial({ repoRoot: repo, slug: 'safe-math', config, mode: 'both', evaluatorIds: ['claude'], runners });
    expect(claudeCalls).toEqual([
      { model: 'claude-fable-5-2', effort: 'high' },
      { model: 'claude-fable-5-2', effort: 'high' },
    ]);
    expect(mergedOptIn.quickOnly).toBe(false);
    expect(mergedOptIn.canMerge).toBe(true);
    expect(mergedOptIn.evaluatorResults.map((e) => e.evaluatorId)).toEqual(['antigravity', 'codex', 'claude']);

    // 3. Explicit 3-model invocation runs all 3 evaluators cleanly
    claudeCalls.length = 0;
    const explicitAll = await runBlindTrial({ repoRoot: repo, slug: 'safe-math', config, mode: 'audit', evaluatorIds: ['antigravity', 'codex', 'claude'], noCache: true, runners });
    expect(claudeCalls).toEqual([{ model: 'claude-fable-5-2', effort: 'high' }]);
    expect(explicitAll.quickOnly).toBe(false);
    expect(explicitAll.canMerge).toBe(true);
    expect(explicitAll.evaluatorResults.map((e) => e.evaluatorId)).toEqual(['antigravity', 'codex', 'claude']);

    // 4. Omitting a default evaluator (e.g. ['antigravity', 'claude'] without 'codex') on a fresh commit marks triageOnly=true and blocks accept
    await prepareCandidateWorktree(repo, 'missing-default', 'export function divide(a: number, b: number): number { if (b === 0) throw new Error("zero"); return a / b; }\n');
    const partialMissingDefault = await runBlindTrial({ repoRoot: repo, slug: 'missing-default', config, mode: 'audit', evaluatorIds: ['antigravity', 'claude'], runners });
    expect(partialMissingDefault.quickOnly).toBe(true);
    expect(partialMissingDefault.canMerge).toBe(false);
    expect(partialMissingDefault.evaluatorResults.map((e) => e.evaluatorId)).toEqual(['antigravity', 'claude']);
  });

  it('invokes blackbox and audit prompts concurrently inside each evaluator in both mode', async () => {
    const { repo, config } = await createSampleTargetRepo();
    await prepareCandidateWorktree(repo, 'parallel-mode', 'export function divide(a: number, b: number): number { if (b === 0) throw new Error("zero"); return a / b; }\n');

    let inFlight = 0;
    let maxInFlight = 0;
    const onlyAgy = config.evaluators.filter((e) => e.id === 'antigravity');
    const singlePanelConfig: CrucibleConfig = { ...config, evaluators: onlyAgy };

    const runners: RunnerRegistry = {
      agy: async (r) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 60));
        inFlight -= 1;
        return {
          parsedJson: 'testFileContent' in (r.jsonSchema['properties'] as object) ? passingBlackbox : acceptAudit,
          observedModel: 'gemini-pro-orchestrator',
        };
      },
      codex: async () => ({ parsedJson: acceptAudit, observedModel: 'gpt-6.1-sol/ultra' }),
      claude: async () => ({ parsedJson: acceptAudit, observedModel: 'opus-5-5' }),
    };

    const trial = await runBlindTrial({ repoRoot: repo, slug: 'parallel-mode', config: singlePanelConfig, mode: 'both', runners });
    expect(trial.canMerge).toBe(true);
    expect(maxInFlight).toBe(2);
  });

  it('defers quota-exhausted codex/claude while allowing antigravity ACCEPT to pass', async () => {
    const { repo, config } = await createSampleTargetRepo();
    await prepareCandidateWorktree(repo, 'quota-case', 'export function divide(a: number, b: number): number { if (b === 0) throw new Error("zero"); return a / b; }\n');

    const noFallbackConfig = makeThreeActiveAgyOpusConfig(config, null);
    const runners: RunnerRegistry = {
      agy: async (r) => {
        if (r.model === 'orchestrator-claude-opus-5-5-high') throw new Error("You've hit your limit · out of extra usage");
        return { parsedJson: 'testFileContent' in (r.jsonSchema['properties'] as object) ? passingBlackbox : acceptAudit, observedModel: 'gemini-pro-orchestrator-carbon-high' };
      },
      codex: async () => { throw new Error('HTTP 429 usage limit reached; resets at 18:00'); },
      claude: async () => { throw new Error("You've hit your limit · out of extra usage"); },
    };

    const trial = await runBlindTrial({ repoRoot: repo, slug: 'quota-case', config: noFallbackConfig, runners, sleep: async () => {} });
    expect(trial.canMerge).toBe(true);
    expect(trial.overallRecommendation).toBe('APPROVE');
    expect(trial.pendingEvaluators).toEqual(['codex', 'claude']);
    expect(fs.existsSync(path.join(repo, '.crucible-runtime', 'trials', 'quota-case.md'))).toBe(true);
  });

  it('blocks accept when DISCARD is recommended or blackbox adversarial test catches a real bug', async () => {
    const { repo, config } = await createSampleTargetRepo();
    const wt = await prepareCandidateWorktree(repo, 'buggy-math', 'export function divide(a: number, b: number): number { return a / b; }\n');

    const catchingBlackbox = {
      targetedRisks: ['divide by zero must throw'],
      testFileContent: 'import { expect, it } from "vitest";\nimport { divide } from "../src/math.js";\nit("throws on zero", () => expect(() => divide(4, 0)).toThrow());',
    };

    const runners: RunnerRegistry = {
      agy: async (r) => {
        if (r.model === 'orchestrator-claude-opus-5-5-high') {
          return { parsedJson: 'testFileContent' in (r.jsonSchema['properties'] as object) ? passingBlackbox : acceptAudit, observedModel: r.model };
        }
        return { parsedJson: 'testFileContent' in (r.jsonSchema['properties'] as object) ? catchingBlackbox : acceptAudit, observedModel: 'gemini-pro-orchestrator-carbon-high' };
      },
      codex: async (r) => ({
        parsedJson: 'testFileContent' in (r.jsonSchema['properties'] as object)
          ? passingBlackbox
          : {
              recommendation: 'CANCEL',
              conceptualIntegrityScore: 3,
              summary: 'Wrong error contract',
              discardRationale: 'Needs throw guard design',
              findings: [{ id: 'D1', severity: 5, category: 'spec-mismatch', filePath: 'src/math.ts', summary: 'Division by zero returns Infinity', action: 'Discard and redesign' }],
            },
        observedModel: 'gpt-6.1-sol/ultra',
      }),
      claude: async () => { throw new Error('rate limit reached'); },
    };

    const trial = await runBlindTrial({ repoRoot: repo, slug: 'buggy-math', config, mode: 'both', runners });
    expect(trial.canMerge).toBe(false);
    expect(trial.overallRecommendation).toBe('CANCEL');
    const agyRes = trial.evaluatorResults.find((e) => e.evaluatorId === 'antigravity');
    expect(agyRes?.blackbox?.outcome.compiled).toBe(true);
    expect(agyRes?.blackbox?.outcome.failedTests).toBe(1);
    expect(fs.existsSync(path.join(wt, 'tests', '__crucible_blind_antigravity__.test.ts'))).toBe(false);
  });

  it('fails deterministic check without invoking models when LOC cap is exceeded', async () => {
    const { repo, config } = await createSampleTargetRepo(2);
    await prepareCandidateWorktree(repo, 'loc-bloat', 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n');

    let called = false;
    const runners: RunnerRegistry = {
      agy: async () => { called = true; return { parsedJson: acceptAudit, observedModel: 'x' }; },
      codex: async () => { called = true; return { parsedJson: acceptAudit, observedModel: 'x' }; },
      claude: async () => { called = true; return { parsedJson: acceptAudit, observedModel: 'x' }; },
    };

    const trial = await runBlindTrial({ repoRoot: repo, slug: 'loc-bloat', config, mode: 'audit', runners });
    expect(trial.deterministicPassed).toBe(false);
    expect(trial.canMerge).toBe(false);
    expect(called).toBe(false);
  });

  it('requires required evaluator completion and forbids ERROR status', () => {
    const requiredMissing: EvaluatorTrialResult[] = [
      {
        evaluatorId: 'antigravity', label: 'Agy', provider: 'agy', model: 'm', effort: 'high',
        required: true, quotaExempt: false, status: 'ERROR', durationMs: 1,
        observedModel: null, quotaReason: null, errorMessage: 'boom', audit: null, blackbox: null,
      },
      {
        evaluatorId: 'codex', label: 'Codex', provider: 'codex', model: 'm', effort: 'ultra',
        required: false, quotaExempt: true, status: 'COMPLETED', durationMs: 1,
        observedModel: 'm', quotaReason: null, errorMessage: null,
        audit: { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'ok', discardRationale: null, findings: [] },
        blackbox: null,
      },
    ];
    expect(computePanelVerdict(true, requiredMissing).canMerge).toBe(false);
  });

  it('allows acceptance when findings are strictly Levels 1-3 and blocks only on Levels 4-5', () => {
    const makeEv = (
      id: string,
      recommendation: 'APPROVE' | 'FIX' | 'SIMPLIFY' | 'CANCEL',
      severities: Array<1 | 2 | 3 | 4 | 5>,
    ): EvaluatorTrialResult => ({
      evaluatorId: id, label: id, provider: 'agy', model: 'm', effort: 'high',
      required: id === 'antigravity', quotaExempt: id !== 'antigravity', status: 'COMPLETED', durationMs: 1,
      observedModel: 'm', quotaReason: null, errorMessage: null, blackbox: null,
      audit: {
        recommendation, conceptualIntegrityScore: 8, summary: 'Evaluated', discardRationale: null,
        findings: severities.map((severity, idx) => ({
          id: `F-${idx + 1}`, severity, category: 'edge-case', filePath: 'src/a.ts', summary: `Sev ${severity}`, action: 'note',
        })),
      },
    });

    const lowOnly = computePanelVerdict(true, [
      makeEv('antigravity', 'FIX', [3, 2]),
      makeEv('codex', 'SIMPLIFY', [1]),
    ]);
    expect(lowOnly.overallRecommendation).toBe('APPROVE');
    expect(lowOnly.canMerge).toBe(true);

    const level4Blocks = computePanelVerdict(true, [
      makeEv('antigravity', 'APPROVE', [4, 2]),
    ]);
    expect(level4Blocks.overallRecommendation).toBe('FIX');
    expect(level4Blocks.canMerge).toBe(false);

    const level5Discard = computePanelVerdict(true, [
      makeEv('antigravity', 'APPROVE', [2]),
      makeEv('codex', 'CANCEL', [5]),
    ]);
    expect(level5Discard.overallRecommendation).toBe('CANCEL');
    expect(level5Discard.canMerge).toBe(false);
  });

  it('normalizes legacy string severities (CRITICAL/MAJOR/MINOR) so stored blocking trials stay blocked', () => {
    const legacyTrial = normalizeTrialRecord({
      schemaVersion: 'crucible-task-review-v1',
      slug: 'legacy',
      specPath: 'specs/legacy.md',
      baseRef: 'main',
      baseCommitSha: 'aaa',
      candidateCommitSha: 'bbb',
      mergedCommitSha: null,
      mode: 'audit',
      deterministicPassed: true,
      overallRecommendation: 'FIX',
      canMerge: false,
      postMergeRegression: false,
      pendingEvaluators: ['claude'],
      evaluatorResults: [
        {
          evaluatorId: 'antigravity', label: 'Agy', provider: 'agy', model: 'm', effort: 'high',
          required: true, quotaExempt: false, status: 'COMPLETED', durationMs: 1,
          observedModel: 'm', quotaReason: null, errorMessage: null, blackbox: null,
          audit: {
            recommendation: 'FIX', conceptualIntegrityScore: 7, summary: 'legacy', discardRationale: null,
            findings: [
              { id: 'F1', severity: 'MAJOR' as unknown as 4, category: 'correctness', filePath: 'src/a.ts', summary: 'bug', action: 'fix' },
              { id: 'F2', severity: 'MINOR' as unknown as 2, category: 'edge-case', filePath: 'src/b.ts', summary: 'nit', action: 'ignore' },
            ],
          },
        },
      ],
      createdAt: '2026-11-18T00:00:00Z',
      updatedAt: '2026-11-18T00:00:00Z',
    });
    expect(legacyTrial.evaluatorResults[0]?.audit?.findings.map((f) => f.severity)).toEqual([4, 2]);
    const verdict = computePanelVerdict(true, legacyTrial.evaluatorResults, 4);
    expect(verdict.overallRecommendation).toBe('FIX');
    expect(verdict.canMerge).toBe(false);
  });

  it('skips Vitest blackbox cleanly on non-TS repos during mode=both and mode=blackbox while filtering auditExcludeGlobs', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-poly-blind-'));
    tempRepos.push(repo);
    await runGit(repo, ['init', '-b', 'main']);
    await runGit(repo, ['config', 'user.name', 'Crucible Poly']);
    await runGit(repo, ['config', 'user.email', 'poly@crucible.local']);

    const config: CrucibleConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      maxProductionLines: 0,
      loc: { roots: ['src'], extensions: ['.cs', '.gd'], excludeDirs: ['bin', 'obj'], excludeSuffixes: ['.generated.cs'] },
      verifyCommands: [{ name: 'cs-check', command: 'node -e "process.exit(0)"' }],
      auditExcludeGlobs: ['**/*.import', '.godot/**'],
      evaluators: DEFAULT_CONFIG.evaluators.filter((e) => e.id === 'antigravity'),
    };
    fs.writeFileSync(path.join(repo, 'project.godot'), 'config_version=5\n');
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(config, null, 2));
    fs.writeFileSync(path.join(repo, '.gitignore'), '.crucible-runtime/\n');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'Seed.cs'), 'public class Seed {}\n');
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'init']);

    const { worktreePath } = await startWorktree({ repoRoot: repo, slug: 'csharp-move', initSpec: true });
    fs.mkdirSync(path.join(worktreePath, '.godot', 'imported'), { recursive: true });
    fs.writeFileSync(path.join(worktreePath, 'specs', 'csharp-move.md'), '# Move\nPlayer moves.');
    fs.writeFileSync(path.join(worktreePath, 'src', 'Player.cs'), 'public class Player { public int Speed = 5; }\n');
    fs.writeFileSync(path.join(worktreePath, 'src', 'icon.png.import'), 'EXCLUDED_IMPORT_TOKEN\n');
    fs.writeFileSync(path.join(worktreePath, 'src', 'sprite.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x02]));
    fs.writeFileSync(path.join(worktreePath, '.godot', 'imported', 'cache.dat'), 'GODOT_CACHE_EXCLUDED\n');
    await runGit(worktreePath, ['add', '.']);
    await runGit(worktreePath, ['commit', '-m', 'add player']);

    const seenPrompts: string[] = [];
    const runners: RunnerRegistry = {
      agy: async (r) => {
        seenPrompts.push(r.prompt);
        expect('testFileContent' in (r.jsonSchema['properties'] as object)).toBe(false);
        return { parsedJson: acceptAudit, observedModel: 'gemini-pro-orchestrator' };
      },
      codex: async () => ({ parsedJson: acceptAudit, observedModel: 'x' }),
      claude: async () => ({ parsedJson: acceptAudit, observedModel: 'x' }),
    };

    const bothTrial = await runBlindTrial({ repoRoot: repo, slug: 'csharp-move', config, mode: 'both', runners });
    expect(bothTrial.deterministicPassed).toBe(true);
    expect(bothTrial.canMerge).toBe(true);
    expect(bothTrial.evaluatorResults[0]?.blackbox).toBeNull();
    expect(bothTrial.evaluatorResults[0]?.audit?.recommendation).toBe('APPROVE');
    expect(seenPrompts[0]).toContain('public class Player');
    expect(seenPrompts[0]).toContain('(binary file omitted, 6 bytes)');
    expect(seenPrompts[0]).not.toContain('EXCLUDED_IMPORT_TOKEN');
    expect(seenPrompts[0]).not.toContain('GODOT_CACHE_EXCLUDED');

    const bbFallbackTrial = await runBlindTrial({ repoRoot: repo, slug: 'csharp-move', config, mode: 'blackbox', runners });
    expect(bbFallbackTrial.canMerge).toBe(true);
    expect(bbFallbackTrial.evaluatorResults[0]?.blackbox).toBeNull();
    expect(bbFallbackTrial.evaluatorResults[0]?.audit?.recommendation).toBe('APPROVE');
  });

  it('supports --quick, subset merge on identical candidate SHA, 3-round circuit breaker, and bundle truncation warnings', async () => {
    const { repo, config } = await createSampleTargetRepo();
    await prepareCandidateWorktree(repo, 'triage-flow', 'export function divide(a: number, b: number): number { if (b === 0) throw new Error("zero"); return a / b; }\n');

    const invoked: string[] = [];
    const fixAudit = {
      recommendation: 'FIX',
      conceptualIntegrityScore: 6,
      summary: 'Need hardening',
      discardRationale: '',
      findings: [{ id: 'F1', severity: 4, category: 'edge-case', filePath: 'src/math.ts', summary: 'NaN input', action: 'Guard NaN' }],
    };
    const runners: RunnerRegistry = {
      agy: async (r) => {
        const who = r.model === 'orchestrator-claude-opus-5-5-high' ? 'claude' : 'agy';
        invoked.push(who);
        return { parsedJson: acceptAudit, observedModel: r.model };
      },
      codex: async () => { invoked.push('codex'); return { parsedJson: acceptAudit, observedModel: 'gpt-6.2-sol/ultra' }; },
      claude: async () => { invoked.push('claude'); return { parsedJson: acceptAudit, observedModel: 'opus-5-5' }; },
    };

    // Round 1: triage runs ONLY required evaluator (antigravity)
    const r1 = await runBlindTrial({ repoRoot: repo, slug: 'triage-flow', config, mode: 'audit', quick: true, runners });
    expect(invoked).toEqual(['agy']);
    expect(r1.roundCount).toBe(1);
    expect(r1.quickOnly).toBe(true);
    expect(r1.bundleTruncated).toBe(false);
    expect(r1.evaluatorResults.map((e) => e.evaluatorId)).toEqual(['antigravity']);
    expect(fs.readFileSync(path.join(repo, '.crucible-runtime', 'trials', 'triage-flow.md'), 'utf8')).toContain('`audit` (triage) | **Round:** 1');

    // Round 2: escalate remaining evaluators on identical candidate SHA -> merges onto existing in config order
    invoked.length = 0;
    const r2 = await runBlindTrial({ repoRoot: repo, slug: 'triage-flow', config, mode: 'audit', evaluatorIds: ['codex', 'claude'], runners });
    expect(invoked).toEqual(['codex', 'claude']);
    expect(r2.roundCount).toBe(2);
    expect(r2.quickOnly).toBe(false);
    expect(r2.evaluatorResults.map((e) => e.evaluatorId)).toEqual(['antigravity', 'codex', 'claude']);
    expect(r2.canMerge).toBe(true);

    // Round 3: commit a large file so bundle exceeds maxBundleBytes -> roundCount >= 3 + bundleTruncated warnings
    const wt = path.join(repo, '.crucible-runtime', 'worktrees', 'triage-flow');
    fs.writeFileSync(path.join(wt, 'src', 'extra.ts'), `export const BIG = "${'x'.repeat(2500)}";\n`);
    await runGit(wt, ['add', '.']);
    await runGit(wt, ['commit', '-m', 'add large file']);

    const tightConfig: CrucibleConfig = { ...config, maxBundleBytes: 2200 };
    const r3 = await runBlindTrial({
      repoRoot: repo, slug: 'triage-flow', config: tightConfig, mode: 'audit', quick: true,
      runners: {
        ...runners,
        agy: async () => ({ parsedJson: fixAudit, observedModel: 'gemini-4-carbon-high' }),
      },
    });
    expect(r3.roundCount).toBe(3);
    expect(r3.canMerge).toBe(false);
    expect(r3.bundleTruncated).toBe(true);
    expect(r3.omittedFiles?.length).toBeGreaterThan(0);

    const md = renderTrialMarkdown(r3, 4);
    expect(md).toContain('BLIND_LOOP_CIRCUIT_BREAKER');
    expect(md).toContain('AUDIT_BUNDLE_TRUNCATED');

    const ov = renderOverviewMarkdown(repo);
    expect(ov).toContain('(R3)');
    expect(ov).toContain('(切詰)');
  });

  it('falls back from agy orchestrator-claude-opus-5-5-high to claude/opus on quota or unavailability, handles double failure/schema/null opt-out, and works in reverify', async () => {
    const { repo, config: baseConfig } = await createSampleTargetRepo();
    const config = makeThreeActiveAgyOpusConfig(baseConfig);
    await prepareCandidateWorktree(repo, 'claude-fb', 'export function divide(a: number, b: number): number { if (b === 0) throw new Error("zero"); return a / b; }\n');

    // 1. Primary agy orchestrator-claude-opus-5-5-high rate limit -> falls back to claude/opus, bills usage to claude, renders provenance
    const claudeCalls: Array<{ model: string; effort: string }> = [];
    const fbRunners: RunnerRegistry = {
      agy: async (r) => {
        if (r.model === 'orchestrator-claude-opus-5-5-high') throw new Error("You've hit your limit · resets 5pm");
        return {
          parsedJson: acceptAudit,
          observedModel: r.model,
          usage: { inputTokens: 1000, cachedInputTokens: 500, outputTokens: 100 },
        };
      },
      codex: async () => ({ parsedJson: acceptAudit, observedModel: 'gpt-6.2-sol/ultra' }),
      claude: async (r) => {
        claudeCalls.push({ model: r.model, effort: r.effort });
        return {
          parsedJson: acceptAudit,
          observedModel: 'claude-opus-5-5',
          usage: { inputTokens: 1000, cachedInputTokens: 500, outputTokens: 100 },
        };
      },
    };

    const fbTrial = await runBlindTrial({ repoRoot: repo, slug: 'claude-fb', config, mode: 'audit', runners: fbRunners, sleep: async () => {} });
    expect(fbTrial.canMerge).toBe(true);
    expect(fbTrial.pendingEvaluators).toEqual([]);
    expect(claudeCalls).toEqual([{ model: 'opus', effort: 'high' }]);
    const claudeEv = fbTrial.evaluatorResults.find((e) => e.evaluatorId === 'claude')!;
    expect(claudeEv.status).toBe('COMPLETED');
    expect(claudeEv.provider).toBe('claude');
    expect(claudeEv.observedModel).toBe('claude-opus-5-5');
    expect(claudeEv.fallbackFrom).toBe('agy');
    expect(claudeEv.fallbackReason).toContain('hit your limit');

    const trialMd = fs.readFileSync(path.join(repo, '.crucible-runtime', 'trials', 'claude-fb.md'), 'utf8');
    expect(trialMd).toContain('claude-opus-5-5 (fallback from agy)');
    expect(trialMd).toContain('- **Fallback:** `agy` quota exhausted -> ran `claude-opus-5-5`');

    const usageEntries = readLedgerEntries(repo).filter((e) => e.kind === 'usage');
    expect(usageEntries.some((u) => u.provider === 'claude' && u.model === 'claude-opus-5-5')).toBe(true);
    expect(usageEntries.some((u) => u.model === 'orchestrator-claude-opus-5-5-high')).toBe(false);

    // 1b. Model unavailability on primary agy/orchestrator-claude-opus-5-5-high also falls back to claude/opus
    claudeCalls.length = 0;
    const unavailTrial = await runBlindTrial({
      repoRoot: repo, slug: 'claude-fb', config, mode: 'audit', evaluatorIds: ['claude'],
      runners: {
        ...fbRunners,
        agy: async () => { throw new Error('Model "orchestrator-claude-opus-5-5-high" is not recognized as a known model'); },
      },
    });
    expect(claudeCalls).toEqual([{ model: 'opus', effort: 'high' }]);
    const unavailEv = unavailTrial.evaluatorResults.find((e) => e.evaluatorId === 'claude')!;
    expect(unavailEv.status).toBe('COMPLETED');
    expect(unavailEv.provider).toBe('claude');
    expect(unavailEv.fallbackFrom).toBe('agy');
    expect(unavailEv.fallbackReason).toContain('is not recognized as a known model');

    // 2. Double failure: quota + fallback failure -> DEFERRED_QUOTA; unavailability + fallback failure -> ERROR
    const doubleFailUnavail = await runBlindTrial({
      repoRoot: repo, slug: 'claude-fb', config, mode: 'audit', evaluatorIds: ['claude'], sleep: async () => {},
      runners: {
        agy: async () => { throw new Error('HTTP 503 unavailable'); },
        codex: async () => ({ parsedJson: acceptAudit, observedModel: 'gpt-6.2-sol/ultra' }),
        claude: async () => { throw new Error('claude fallback network failure'); },
      },
    });
    const dfUnavailEv = doubleFailUnavail.evaluatorResults.find((e) => e.evaluatorId === 'claude')!;
    expect(dfUnavailEv.status).toBe('ERROR');
    expect(dfUnavailEv.errorMessage).toContain('fallback claude/opus failed');

    const doubleFail = await runBlindTrial({
      repoRoot: repo, slug: 'claude-fb', config, mode: 'audit', evaluatorIds: ['claude'], sleep: async () => {},
      runners: {
        agy: async () => { throw new Error('MODEL_CAPACITY_EXHAUSTED'); },
        codex: async () => ({ parsedJson: acceptAudit, observedModel: 'gpt-6.2-sol/ultra' }),
        claude: async () => { throw new Error('claude fallback network failure'); },
      },
    });
    const dfEv = doubleFail.evaluatorResults.find((e) => e.evaluatorId === 'claude')!;
    expect(dfEv.status).toBe('DEFERRED_QUOTA');
    expect(dfEv.quotaReason).toContain('fallback claude/opus failed');

    // Reverify on that deferred claude evaluator triggers fallback cleanly too
    const revTrial = await reverifyTrial({ repoRoot: repo, slug: 'claude-fb', config, runners: fbRunners, sleep: async () => {} });
    expect(revTrial.pendingEvaluators).toEqual([]);
    expect(revTrial.evaluatorResults.find((e) => e.evaluatorId === 'claude')?.fallbackFrom).toBe('agy');

    // 3. Non-quota/non-unavailability error (schema bug) must NOT trigger fallback
    let claudeFbCalled = false;
    const nonQuota = await runBlindTrial({
      repoRoot: repo, slug: 'claude-fb', config, mode: 'audit', evaluatorIds: ['claude'],
      runners: {
        agy: async () => { throw new Error('invalid_json_schema syntax mismatch'); },
        codex: async () => ({ parsedJson: acceptAudit, observedModel: 'gpt-6.2-sol/ultra' }),
        claude: async () => { claudeFbCalled = true; return { parsedJson: acceptAudit, observedModel: 'claude-opus-5-5' }; },
      },
    });
    expect(claudeFbCalled).toBe(false);
    expect(nonQuota.evaluatorResults.find((e) => e.evaluatorId === 'claude')?.status).toBe('ERROR');

    // 4. Explicit quotaFallback: null skips fallback and defers immediately
    let claudeNullCalled = false;
    const nullCfg: CrucibleConfig = {
      ...config,
      evaluators: config.evaluators.map((e) => (e.id === 'claude' ? { ...e, quotaFallback: null } : e)),
    };
    const nullFb = await runBlindTrial({
      repoRoot: repo, slug: 'claude-fb', config: nullCfg, mode: 'audit', evaluatorIds: ['claude'], sleep: async () => {},
      runners: {
        agy: async () => { throw new Error('You have exhausted your quota'); },
        codex: async () => ({ parsedJson: acceptAudit, observedModel: 'gpt-6.2-sol/ultra' }),
        claude: async () => { claudeNullCalled = true; return { parsedJson: acceptAudit, observedModel: 'claude-opus-5-5' }; },
      },
    });
    expect(claudeNullCalled).toBe(false);
    expect(nullFb.evaluatorResults.find((e) => e.evaluatorId === 'claude')?.status).toBe('DEFERRED_QUOTA');
  });

  it('enforces spec-write-guard in runBlindTrial directly and ignores cached verify --no-write-guard passes', async () => {
    const { repo, config } = await createSampleTargetRepo();
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'guard-blind.md'), '# Guard\n## Target Scope\n- `src/base.ts`\n- Do **NOT** modify `src/forbidden.ts`.\n');
    fs.writeFileSync(path.join(repo, 'src', 'forbidden.ts'), 'export const LOCKED = 1;\n');
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'add spec and forbidden file']);

    const { worktreePath } = await startWorktree({ repoRoot: repo, slug: 'guard-blind', config });
    fs.writeFileSync(path.join(worktreePath, 'src', 'forbidden.ts'), 'export const LOCKED = 2;\n');
    await runGit(worktreePath, ['add', '.']);
    await runGit(worktreePath, ['commit', '-m', 'forbidden edit']);

    let evalCalls = 0;
    const runners: RunnerRegistry = {
      agy: async () => { evalCalls += 1; return { parsedJson: acceptAudit, observedModel: 'm' }; },
      codex: async () => { evalCalls += 1; return { parsedJson: acceptAudit, observedModel: 'm' }; },
      claude: async () => { evalCalls += 1; return { parsedJson: acceptAudit, observedModel: 'm' }; },
    };

    // 1. Direct blind run without prior verify blocks fail-fast with 0 evaluator calls
    const directTrial = await runBlindTrial({ repoRoot: repo, slug: 'guard-blind', config, mode: 'audit', runners });
    expect(directTrial.deterministicPassed).toBe(false);
    expect(directTrial.canMerge).toBe(false);
    expect(directTrial.overallRecommendation).toBe('FIX');
    expect(evalCalls).toBe(0);

    // 2. Prior verify --no-write-guard cannot poison cachedVerify for subsequent blind run and retains VERIFY_FAILED
    const bypassedVerify = await verifyWorktreeTask({ repoRoot: repo, slug: 'guard-blind', config, noWriteGuard: true });
    expect(bypassedVerify.passed).toBe(true);
    const retainedStatus = readTaskStatus(repo, 'guard-blind');
    expect(retainedStatus?.phase).toBe('VERIFY_FAILED');
    expect(retainedStatus?.verifyPassed).toBe(false);
    expect(retainedStatus?.verifiedSha).toBeNull();
    expect(retainedStatus?.verification?.steps.some((s) => s.step === 'spec-write-guard' && !s.passed)).toBe(true);

    const afterBypassTrial = await runBlindTrial({ repoRoot: repo, slug: 'guard-blind', config, mode: 'audit', runners });
    expect(afterBypassTrial.deterministicPassed).toBe(false);
    expect(afterBypassTrial.canMerge).toBe(false);
    expect(afterBypassTrial.overallRecommendation).toBe('FIX');
    expect(evalCalls).toBe(0);

    // 3. Paired recovery: revert forbidden edit, commit, full verify releases failure and unlocks blind
    fs.writeFileSync(path.join(worktreePath, 'src', 'forbidden.ts'), 'export const LOCKED = 1;\n');
    await runGit(worktreePath, ['add', 'src/forbidden.ts']);
    await runGit(worktreePath, ['commit', '-m', 'revert forbidden edit']);
    const recoveredVerify = await verifyWorktreeTask({ repoRoot: repo, slug: 'guard-blind', config });
    expect(recoveredVerify.passed).toBe(true);
    expect(readTaskStatus(repo, 'guard-blind')?.phase).toBe('VERIFIED_READY');
    const recoveredTrial = await runBlindTrial({ repoRoot: repo, slug: 'guard-blind', config, mode: 'audit', runners });
    expect(recoveredTrial.deterministicPassed).toBe(true);
    expect(recoveredTrial.canMerge).toBe(true);
    expect(evalCalls).toBeGreaterThan(0);
  });

  it.each([
    { name: 'plain spec', md: '# Plain\n## Goal\nNone.\n', expected: false },
    { name: '## Semantic Contracts', md: '# Spec\n## Semantic Contracts\n- [blocking] `SC-1` | ok\n', expected: true },
    { name: '### Semantic Contract singular', md: '# Spec\n### Semantic Contract\n- [advisory] `SC-2` | ok\n', expected: true },
    { name: 'ignores fenced heading', md: '# Spec\n```md\n## Semantic Contracts\n- fake\n```\n', expected: false },
  ])('specHasSemanticContractsSection: $name -> $expected', ({ md, expected }) => {
    expect(specHasSemanticContractsSection(md)).toBe(expected);
  });

  it('normalizes semantic-only failures as deterministic passes in runBlindTrial while failing closed on real deterministic/E2E failures', async () => {
    const { repo, config } = await createSampleTargetRepo();
    const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-sc-blind-brain-'));
    tempRepos.push(brainDir);
    const scSpec = '# SC Norm\n\n## Semantic Contracts\n- [blocking] `SC-N` | Errors are descriptive.\n';
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'sc-norm.md'), scSpec);
    await runGit(repo, ['add', 'specs/sc-norm.md']);
    await runGit(repo, ['commit', '-m', 'add sc-norm spec']);
    const wt = await startWorktree({ repoRoot: repo, slug: 'sc-norm', config });
    fs.writeFileSync(path.join(wt.worktreePath, 'src', 'math.ts'), 'export function divide(a: number, b: number): number { if (b === 0) throw new Error("zero"); return a / b; }\n');
    await runGit(wt.worktreePath, ['add', 'src/math.ts']);
    await runGit(wt.worktreePath, ['commit', '-m', 'feat sc-norm']);

    const baseline = await verifyWorktreeTask({ repoRoot: repo, slug: 'sc-norm', config });
    const semFailedVr = {
      ...baseline,
      passed: false,
      steps: [...baseline.steps, { step: 'semantic-contracts', passed: false, durationMs: 10, detail: 'semantic-contracts FAIL: stale' }],
      gateReceipt: { ...baseline.gateReceipt!, semanticContractStatus: 'failed' as const },
    };
    const normalized = normalizeDeterministicVerificationForBlind(semFailedVr, 'passed');
    expect(normalized.passed).toBe(true);
    expect(normalized.gateReceipt?.semanticContractStatus).toBe('passed');
    expect(normalized.steps.some((s) => s.step === 'semantic-contracts')).toBe(false);

    // Real deterministic or E2E failures stay blocking
    const realFail = normalizeDeterministicVerificationForBlind({
      ...baseline,
      passed: false,
      steps: [...baseline.steps, { step: 'test', passed: false, durationMs: 10, detail: 'assertion failed' }, { step: 'semantic-contracts', passed: false, durationMs: 5, detail: 'fail' }],
      gateReceipt: { ...baseline.gateReceipt!, semanticContractStatus: 'failed' as const },
    }, 'passed');
    expect(realFail.passed).toBe(false);

    const e2eFail = normalizeDeterministicVerificationForBlind({
      ...baseline,
      passed: false,
      steps: [...baseline.steps, { step: 'semantic-contracts', passed: false, durationMs: 5, detail: 'fail' }],
      gateReceipt: { ...baseline.gateReceipt!, e2eStatus: 'failed' as const, semanticContractStatus: 'failed' as const },
    }, 'passed');
    expect(e2eFail.passed).toBe(false);

    let panelCalls = 0;
    const runners: RunnerRegistry = {
      agy: async (r) => { panelCalls += 1; return { parsedJson: acceptAudit, observedModel: r.model }; },
      codex: async (r) => { panelCalls += 1; return { parsedJson: acceptAudit, observedModel: r.model }; },
      claude: async () => { throw new Error('opt-in claude must not run'); },
    };

    // 1. preVerified carrying semantic-only failure runs 2-model panel and passes
    const viaPre = await runBlindTrial({ repoRoot: repo, slug: 'sc-norm', config, mode: 'audit', preVerified: semFailedVr, noCache: true, runners });
    expect(viaPre.deterministicPassed).toBe(true);
    const timing = withStateDb(repo, db => db.listTaskEvents({ stream: 'measurements', slug: 'sc-norm' }).find(e => e.eventType === 'review_timing'));
    expect(JSON.parse(timing!.detail!)).toMatchObject({ verification: 'provided', evaluation: 'panel', lockWaitMs: 0 });
    expect(viaPre.canMerge).toBe(true);
    expect(viaPre.evaluatorResults.map((e) => e.evaluatorId)).toEqual(['antigravity', 'codex']);
    expect(panelCalls).toBe(2);

    // 2. Persisted VERIFY_FAILED status blocked only by semanticContractStatus='failed' runs 2-model panel and unlocks acceptWorktree
    const prev = readTaskStatus(repo, 'sc-norm')!;
    writeTaskStatus(repo, {
      ...prev,
      phase: 'VERIFY_FAILED',
      verifiedSha: null,
      verifyPassed: false,
      verification: semFailedVr,
    });
    const viaStatus = await runBlindTrial({ repoRoot: repo, slug: 'sc-norm', config, mode: 'audit', noCache: true, runners });
    expect(viaStatus.deterministicPassed).toBe(true);
    expect(viaStatus.canMerge).toBe(true);
    expect(panelCalls).toBe(4);
    const accepted = await acceptWorktree({ repoRoot: repo, slug: 'sc-norm', brainDir });
    expect(accepted.mergedCommitSha).toBeTruthy();
  });

  it('injects ## Semantic Contracts checklist + fresh complete CDP evidence into blind panel, excludes stale/incomplete manifests, and invalidates cache on evidence updates', async () => {
    const { repo, config: baseCfg } = await createSampleTargetRepo();
    const slug = 'sc-cdp-blind';
    const wt = await prepareCandidateWorktree(repo, slug, 'export function divide(a: number, b: number): number { if (b === 0) throw new Error("zero"); return a / b; }\n');
    const candidateSha = await runGit(wt, ['rev-parse', 'HEAD']);

    fs.mkdirSync(path.join(repo, 'docs', 'rubrics'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'docs', 'rubrics', 'ui.md'), '- [advisory] `UI.POLISH` | Clean spacing and alignment.\n');
    const specMd = [
      `# Spec: ${slug}`,
      '',
      '## Semantic Contracts',
      '- Rubrics: `UI.POLISH`',
      '- [blocking] `SC-HERO` | Hero layout renders cleanly without console errors | evidence: `hero.png`',
      '- [advisory] `SC-COPY` | Error text reads clearly.',
    ].join('\n');
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', `${slug}.md`), specMd);
    fs.writeFileSync(path.join(wt, 'specs', `${slug}.md`), specMd);
    await runGit(repo, ['add', 'docs/rubrics/ui.md', `specs/${slug}.md`]);
    await runGit(repo, ['commit', '-m', 'add rubric and sc spec']);
    await runGit(wt, ['add', `specs/${slug}.md`]);
    await runGit(wt, ['commit', '-m', 'sync sc spec']);
    const freshCandidateSha = await runGit(wt, ['rev-parse', 'HEAD']);

    // Build fresh baseline manifest, stale manifest, and unavailable manifest
    const srcHash = computeFilesContentHash(wt, ['src/math.ts']);
    const freshDir = path.join(repo, '.crucible-runtime', 'e2e', 'fresh-ui');
    const staleDir = path.join(repo, '.crucible-runtime', 'e2e', 'stale-ui');
    const unavailDir = path.join(repo, '.crucible-runtime', 'e2e', 'unavail-ui');
    for (const d of [freshDir, staleDir, unavailDir]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(freshDir, 'hero.png'), 'PNGFRESH1');
    fs.writeFileSync(path.join(staleDir, 'hero.png'), 'PNGSTALE1');

    const writeManifest = (dir: string, obj: Record<string, unknown>) =>
      fs.writeFileSync(path.join(dir, 'io-evidence-manifest.json'), JSON.stringify({
        schemaVersion: 'crucible-io-evidence-manifest-v1',
        generatedAt: '2026-12-20T00:00:00.000Z',
        sourceFiles: ['src/math.ts'],
        ...obj,
      }));
    writeManifest(freshDir, {
      sourceContentHash: srcHash,
      captureStatus: 'captured',
      cases: [{ caseId: 'fresh-case', intent: 'Verify hero', input: {}, expectedBehavior: 'Visible', outputPath: 'hero.png', captureStatus: 'captured', observations: { passed: true, assertions: [{ name: 'visible', passed: true }], consoleErrors: [], pageErrors: [], cspErrors: [] } }],
    });
    writeManifest(staleDir, {
      sourceContentHash: '0'.repeat(64),
      captureStatus: 'captured',
      cases: [{ caseId: 'stale-case', intent: 'Old capture', input: {}, expectedBehavior: 'Old', outputPath: 'hero.png', captureStatus: 'captured', observations: { passed: true, assertions: [], consoleErrors: [], pageErrors: [], cspErrors: [] } }],
    });
    writeManifest(unavailDir, {
      sourceContentHash: srcHash,
      captureStatus: 'unavailable',
      captureReason: 'browser-not-found',
      cases: [{ caseId: 'unavail-case', intent: 'Missing browser', input: {}, expectedBehavior: 'None', outputPath: 'hero.png', captureStatus: 'unavailable' }],
    });

    // Candidate archive manifest bound to freshCandidateSha
    const arcEvDir = path.join(repo, getE2eEvidenceDirRelPath(slug));
    fs.mkdirSync(arcEvDir, { recursive: true });
    fs.writeFileSync(path.join(arcEvDir, 'trace.log'), 'trace-ok');
    const arcPath = path.join(repo, getE2eArchiveManifestRelPath(slug));
    fs.writeFileSync(arcPath, JSON.stringify({
      schemaVersion: 'crucible-e2e-archive-v1',
      slug,
      timestamp: '2026-12-20T00:00:00.000Z',
      candidateSha: freshCandidateSha,
      diffHash: 'd'.repeat(64),
      evidenceDirRelPath: getE2eEvidenceDirRelPath(slug),
      evidenceHash: 'e'.repeat(64),
      totalFiles: 1,
      mediaFileCount: 0,
      mediaBytes: 0,
      files: [{ relPath: 'trace.log', archivedPath: `${getE2eEvidenceDirRelPath(slug)}/trace.log`, kind: 'text', bytes: 8 }],
    }));

    const config: CrucibleConfig = {
      ...baseCfg,
      semanticContracts: {
        baselineManifestPaths: [
          '.crucible-runtime/e2e/fresh-ui/io-evidence-manifest.json',
          '.crucible-runtime/e2e/stale-ui/io-evidence-manifest.json',
          '.crucible-runtime/e2e/unavail-ui/io-evidence-manifest.json',
        ],
      },
    };

    const prompts: string[] = [];
    const runners: RunnerRegistry = {
      agy: async (r) => { prompts.push(r.prompt); return { parsedJson: acceptAudit, observedModel: r.model }; },
      codex: async (r) => { prompts.push(r.prompt); return { parsedJson: acceptAudit, observedModel: r.model }; },
      claude: async () => { throw new Error('opt-in claude must not run'); },
    };

    const first = await runBlindTrial({ repoRoot: repo, slug, config, mode: 'audit', runners });
    expect(first.canMerge).toBe(true);
    expect(prompts).toHaveLength(2);
    for (const p of prompts) {
      expect(p).toContain('## Semantic Contracts Checklist (Qualitative Review)');
      expect(p).toContain('SC-HERO');
      expect(p).toContain('SC-COPY');
      expect(p).toContain('UI.POLISH');
      expect(p).toContain('## Fresh Complete CDP / E2E Evidence References');
      expect(p).toContain('fresh-case');
      expect(p).toContain('assertions=1/1');
      expect(p).toContain('trace.log');
      expect(p).not.toContain('stale-case');
      expect(p).not.toContain('unavail-case');
    }

    // Mutate fresh manifest content -> cache invalidates automatically
    writeManifest(freshDir, {
      sourceContentHash: srcHash,
      captureStatus: 'captured',
      cases: [{ caseId: 'fresh-case-v2', intent: 'Verify hero v2', input: {}, expectedBehavior: 'Visible', outputPath: 'hero.png', captureStatus: 'captured', observations: { passed: true, assertions: [{ name: 'visible', passed: true }], consoleErrors: [], pageErrors: [], cspErrors: [] } }],
    });
    const second = await runBlindTrial({ repoRoot: repo, slug, config, mode: 'audit', runners });
    expect(second.cacheHit).toBe(false);
    expect(prompts).toHaveLength(4);
    expect(prompts[2]).toContain('fresh-case-v2');
    expect(candidateSha).not.toBe(freshCandidateSha);
  });

  it('propagates audit conversationId into consensus resume without re-sending audit context', async () => {
    const { repo, config } = await createSampleTargetRepo();
    const slug = 'audit-session-reuse';
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', `${slug}.md`), '# Reuse\n\n## Target Scope\n- `src/calc.ts`\n');
    await runGit(repo, ['add', `specs/${slug}.md`]);
    await runGit(repo, ['commit', '-m', 'add spec']);
    const wt = await startWorktree({ repoRoot: repo, slug, config });
    fs.mkdirSync(path.join(wt.worktreePath, 'src'), { recursive: true });
    fs.writeFileSync(path.join(wt.worktreePath, 'src', 'calc.ts'), 'export const add = (a: number, b: number) => a + b;\n');
    await runGit(wt.worktreePath, ['add', '.']);
    await runGit(wt.worktreePath, ['commit', '-m', 'impl']);

    const seenConsensusReqs: Array<{ resume?: string; hasDiffHeading: boolean }> = [];
    const trial = await runBlindTrial({
      repoRoot: repo,
      slug,
      config,
      mode: 'audit',
      runners: {
        agy: async (r) => {
          if (r.prompt.includes('Blind Panel Cross-Examination')) {
            seenConsensusReqs.push({
              ...(r.resumeConversationId ? { resume: r.resumeConversationId } : {}),
              hasDiffHeading: r.prompt.includes('## Specification & Candidate Context'),
            });
            await new Promise(resolve => setTimeout(resolve, 20));
            return { parsedJson: { summary: 'ok', votes: [{ issueId: 'C1', decision: 'REJECT_FALSE_POSITIVE', rationale: 'ok' }] }, observedModel: r.model };
          }
          return {
            parsedJson: { recommendation: 'FIX', conceptualIntegrityScore: 6, summary: 'claimed', discardRationale: '', findings: [{ id: 'F1', severity: 4, category: 'correctness', filePath: 'src/calc.ts', summary: 'test finding', action: 'check' }] },
            observedModel: r.model,
            conversationId: 'conv-audit-agy-1',
          };
        },
        codex: async (r) => {
          if (r.prompt.includes('Blind Panel Cross-Examination')) {
            return { parsedJson: { summary: 'ok', votes: [{ issueId: 'C1', decision: 'REJECT_FALSE_POSITIVE', rationale: 'ok' }] }, observedModel: r.model };
          }
          return { parsedJson: { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'clean', discardRationale: '', findings: [] }, observedModel: r.model };
        },
        claude: async () => { throw new Error('unused'); },
      },
    });
    expect(trial.canMerge).toBe(true);
    expect(seenConsensusReqs).toEqual([{ resume: 'conv-audit-agy-1', hasDiffHeading: false }]);
    const event = withStateDb(repo, db => db.listTaskEvents({ stream: 'measurements', slug }).find(e => e.eventType === 'review_timing'));
    const measured = JSON.parse(event!.detail!);
    expect(measured.consensusRounds).toBeGreaterThan(0);
    expect(measured.consensusRounds).toBe(trial.consensus?.roundsExecuted);
    expect(measured.ms.consensus).toBeGreaterThan(0);
  });

  it('injects CRUCIBLE.md and ESSENTIAL.md into audit prompt only, omits when absent, and invalidates blind cache when edited', async () => {
    const { repo, config } = await createSampleTargetRepo();
    await prepareCandidateWorktree(repo, 'guide-cache', 'export function divide(a: number, b: number): number { if (b === 0) throw new Error("zero"); return a / b; }\n');

    const seenAuditPrompts: string[] = [];
    const seenBlackboxPrompts: string[] = [];
    const runners: RunnerRegistry = {
      agy: async (r) => {
        if ('testFileContent' in (r.jsonSchema['properties'] as object)) {
          seenBlackboxPrompts.push(r.prompt);
          return { parsedJson: passingBlackbox, observedModel: r.model };
        }
        seenAuditPrompts.push(r.prompt);
        return { parsedJson: acceptAudit, observedModel: r.model };
      },
      codex: async (r) => {
        if ('testFileContent' in (r.jsonSchema['properties'] as object)) {
          return { parsedJson: passingBlackbox, observedModel: r.model };
        }
        return { parsedJson: acceptAudit, observedModel: r.model };
      },
      claude: async () => { throw new Error('unused'); },
    };

    // Absent CRUCIBLE.md and ESSENTIAL.md -> fallback:'none' omits both from both prompts
    await runBlindTrial({ repoRoot: repo, slug: 'guide-cache', config, mode: 'both', runners });
    expect(seenAuditPrompts).toHaveLength(1);
    expect(seenAuditPrompts[0]).not.toContain('Crucible Operating Doctrine');
    expect(seenAuditPrompts[0]).not.toContain('Project Essential Context');
    expect(seenBlackboxPrompts[0]).not.toContain('Crucible Operating Doctrine');
    expect(seenBlackboxPrompts[0]).not.toContain('Project Essential Context');

    // Present ESSENTIAL.md alone (CRUCIBLE.md absent) -> injected into audit only and invalidates cache
    fs.writeFileSync(path.join(repo, 'ESSENTIAL.md'), '# Essential v1\nProduct intent.\n', 'utf8');
    await runBlindTrial({ repoRoot: repo, slug: 'guide-cache', config, mode: 'both', runners });
    expect(seenAuditPrompts).toHaveLength(2);
    expect(seenAuditPrompts[1]).not.toContain('Crucible Operating Doctrine');
    expect(seenAuditPrompts[1]).toContain('## Project Essential Context (ESSENTIAL.md)');
    expect(seenAuditPrompts[1]).toContain('# Essential v1');
    // Unchanged public API reuses R1 blackbox suite instead of re-invoking the generator LLM.
    expect(seenBlackboxPrompts).toHaveLength(1);

    // Unchanged ESSENTIAL.md hits cache
    await runBlindTrial({ repoRoot: repo, slug: 'guide-cache', config, mode: 'both', runners });
    expect(seenAuditPrompts).toHaveLength(2);

    // Editing ESSENTIAL.md invalidates cache even while CRUCIBLE.md is absent
    fs.writeFileSync(path.join(repo, 'ESSENTIAL.md'), '# Essential v2\nUpdated trade-off.\n', 'utf8');
    await runBlindTrial({ repoRoot: repo, slug: 'guide-cache', config, mode: 'both', runners });
    expect(seenAuditPrompts).toHaveLength(3);
    expect(seenAuditPrompts[2]).toContain('# Essential v2');

    // Present CRUCIBLE.md -> composes both into audit only and invalidates cache
    fs.writeFileSync(path.join(repo, 'CRUCIBLE.md'), '# Doctrine v1\nFocus on essentials.\n', 'utf8');
    await runBlindTrial({ repoRoot: repo, slug: 'guide-cache', config, mode: 'both', runners });
    expect(seenAuditPrompts).toHaveLength(4);
    expect(seenAuditPrompts[3]).toContain('## Crucible Operating Doctrine (CRUCIBLE.md)');
    expect(seenAuditPrompts[3]).toContain('# Doctrine v1');
    expect(seenAuditPrompts[3]).toContain('## Project Essential Context (ESSENTIAL.md)');
    expect(seenAuditPrompts[3]).toContain('# Essential v2');
    expect(seenBlackboxPrompts).toHaveLength(1);

    // Editing CRUCIBLE.md invalidates cache again
    fs.writeFileSync(path.join(repo, 'CRUCIBLE.md'), '# Doctrine v2\nUpdated rule.\n', 'utf8');
    await runBlindTrial({ repoRoot: repo, slug: 'guide-cache', config, mode: 'both', runners });
    expect(seenAuditPrompts).toHaveLength(5);
    expect(seenAuditPrompts[4]).toContain('# Doctrine v2');
    expect(seenAuditPrompts[4]).toContain('# Essential v2');
  });

  it('invalidates blind eval cache on referenced rubric edits and keeps cache hits on unreferenced rubric edits', async () => {
    const { repo, config } = await createSampleTargetRepo();
    await prepareCandidateWorktree(repo, 'rubric-cache', 'export function divide(a: number, b: number): number { if (b === 0) throw new Error("zero"); return a / b; }\n');

    fs.mkdirSync(path.join(repo, 'docs', 'ontology'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'docs', 'rubrics'), { recursive: true });
    const ontPath = path.join(repo, 'docs', 'ontology', 'math.md');
    const mathRubricPath = path.join(repo, 'docs', 'rubrics', 'math.md');
    const unrelatedRubricPath = path.join(repo, 'docs', 'rubrics', 'unrelated.md');

    fs.writeFileSync(ontPath, [
      '# Ontology: Math',
      '- **Status:** active',
      '- **AppliesTo:** `src/**`',
      '- **Rubrics:** `math.*`',
    ].join('\n'), 'utf8');
    fs.writeFileSync(mathRubricPath, '- [blocking] `math.zero` | Reject zero divisor. | evidence: `logs/zero.json`\n', 'utf8');
    fs.writeFileSync(unrelatedRubricPath, '- [blocking] `unrelated.one` | Unrelated v1.\n', 'utf8');

    const getHashes = () => ({
      pathHash: resolveOntologyForPaths({ repoRoot: repo, paths: ['src/math.ts'] }).ontologyHash,
      wsHash: buildWorkspaceOntologyPromptBlock({ repoRoot: repo })!.ontologyHash,
    });

    const seenPrompts: string[] = [];
    const runners: RunnerRegistry = {
      agy: async (r) => { seenPrompts.push(r.prompt); return { parsedJson: acceptAudit, observedModel: r.model }; },
      codex: async (r) => ({ parsedJson: acceptAudit, observedModel: r.model }),
      claude: async () => { throw new Error('unused'); },
    };

    const baseHashes = getHashes();
    const first = await runBlindTrial({ repoRoot: repo, slug: 'rubric-cache', config, mode: 'audit', runners });
    expect(first.cacheHit).not.toBe(true);
    expect(seenPrompts).toHaveLength(1);

    const repeat = await runBlindTrial({ repoRoot: repo, slug: 'rubric-cache', config, mode: 'audit', runners });
    const timings = withStateDb(repo, db => db.listTaskEvents({ stream: 'measurements', slug: 'rubric-cache', order: 'asc' })
      .filter(e => e.eventType === 'review_timing').map(e => JSON.parse(e.detail!)));
    expect(timings.map(t => t.evaluation)).toEqual(['panel', 'cached']);
    expect(timings[1].ms.panel).toBe(0);
    expect(timings[1]).toMatchObject({ consensusRounds: 0, ms: { consensus: 0 } });
    expect(timings[0].spanId).not.toBe(timings[1].spanId);
    expect(repeat.cacheHit).toBe(true);
    expect(seenPrompts).toHaveLength(1);

    // Unreferenced rubric edit preserves ontologyHash and eval-cache hit
    fs.writeFileSync(unrelatedRubricPath, '- [advisory] `unrelated.one` | Unrelated v2. | evidence: `logs/u.json`\n', 'utf8');
    expect(getHashes()).toEqual(baseHashes);
    const afterUnrelated = await runBlindTrial({ repoRoot: repo, slug: 'rubric-cache', config, mode: 'audit', runners });
    expect(afterUnrelated.cacheHit).toBe(true);
    expect(seenPrompts).toHaveLength(1);

    // Referenced rubric mutations (criterion, blocking, evidenceHint) change ontologyHash and miss eval cache
    let prevHashes = baseHashes;
    let expectedRuns = 1;
    for (const [label, content, needle] of [
      ['criterion', '- [blocking] `math.zero` | Reject zero divisor explicitly. | evidence: `logs/zero.json`\n', 'Reject zero divisor explicitly.'],
      ['blocking', '- [advisory] `math.zero` | Reject zero divisor explicitly. | evidence: `logs/zero.json`\n', '[advisory] `math.zero`'],
      ['evidenceHint', '- [advisory] `math.zero` | Reject zero divisor explicitly. | evidence: `logs/zero-v2.json`\n', 'logs/zero-v2.json'],
    ] as const) {
      fs.writeFileSync(mathRubricPath, content, 'utf8');
      const nextHashes = getHashes();
      expect(nextHashes.pathHash, label).not.toBe(prevHashes.pathHash);
      expect(nextHashes.wsHash, label).toBe(nextHashes.pathHash);
      const trial = await runBlindTrial({ repoRoot: repo, slug: 'rubric-cache', config, mode: 'audit', runners });
      expectedRuns += 1;
      expect(trial.cacheHit, label).not.toBe(true);
      expect(seenPrompts, label).toHaveLength(expectedRuns);
      expect(seenPrompts[expectedRuns - 1], label).toContain(needle);
      prevHashes = nextHashes;
    }
  });

  it.each([false, true])('runtime=%s falls back to workspace-wide ontology, forwards it to consensus & reverify, disables appendix truncation at maxBundleBytes=0, and invalidates legacy cache keys', async (runtime) => {
    const { repo, config: baseConfig } = await createSampleTargetRepo();
    const config: CrucibleConfig = { ...baseConfig, maxBundleBytes: 0 };
    const slug = 'ont-ground-review';
    const longChecklistTail = 'CHECKLIST_UNBOUNDED_TAIL_SENTINEL';
    const specContent = [
      '# Ont Grounded Review',
      '',
      '## Target Scope',
      '- `scripts/helper.mjs`',
      '',
      '## Semantic Contracts',
      ...Array.from({ length: 420 }, (_, i) => `- Item ${i}: ${'detail '.repeat(12)}end-${i}`),
      `- Final: ${longChecklistTail}`,
    ].join('\n');
    fs.mkdirSync(path.join(repo, 'docs', 'ontology'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'docs', 'ontology', 'core.md'), [
      '# Ontology: Core',
      '- **Status:** active',
      '- **AppliesTo:** `src/only-here/**`',
      '## Invariants',
      '- [blocking] `core-harness.verify-green` | Verification must pass.',
      '- [advisory] `core-harness.task-loc-budget` | Keep diffs focused.',
    ].join('\n'), 'utf8');
    const specDir = runtime ? '.crucible-runtime/work-orders' : 'specs';
    fs.mkdirSync(path.join(repo, specDir), { recursive: true });
    const specFile = path.join(repo, specDir, `${slug}.md`);
    fs.writeFileSync(specFile, specContent, 'utf8');
    await runGit(repo, ['add', 'docs/ontology/core.md', ...(runtime ? [] : [`specs/${slug}.md`])]);
    await runGit(repo, ['commit', '-m', 'seed ontology and long spec']);

    const wt = await startWorktree({ repoRoot: repo, slug, config });
    fs.mkdirSync(path.join(wt.worktreePath, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(wt.worktreePath, 'scripts', 'helper.mjs'), 'export const helper = 1;\n', 'utf8');
    await runGit(wt.worktreePath, ['add', '.']);
    await runGit(wt.worktreePath, ['commit', '-m', 'add script outside domain glob']);

    const auditPrompts: string[] = [];
    const consensusPrompts: string[] = [];
    const isCons = (r: { prompt: string }) => r.prompt.includes('Blind Panel Cross-Examination');
    const trialRunners: RunnerRegistry = {
      agy: async (r) => {
        if (isCons(r)) {
          consensusPrompts.push(r.prompt);
          return { parsedJson: { summary: 'ok', votes: [{ issueId: 'C1', decision: 'REJECT_FALSE_POSITIVE', rationale: 'not blocking' }] }, observedModel: r.model };
        }
        auditPrompts.push(r.prompt);
        return {
          parsedJson: { recommendation: 'FIX', conceptualIntegrityScore: 7, summary: 'check', discardRationale: '', findings: [{ id: 'F-1', severity: 4, category: 'correctness', filePath: 'scripts/helper.mjs', summary: '[core-harness.verify-green] check', action: 'verify' }] },
          observedModel: r.model,
          conversationId: 'conv-ont-1',
        };
      },
      codex: async (r) => {
        if (isCons(r)) {
          consensusPrompts.push(r.prompt);
          return { parsedJson: { summary: 'ok', votes: [{ issueId: 'C1', decision: 'REJECT_FALSE_POSITIVE', rationale: 'not blocking' }] }, observedModel: r.model };
        }
        return { parsedJson: acceptAudit, observedModel: r.model };
      },
      claude: async () => { throw new Error('unused'); },
    };

    const first = await runBlindTrial({ repoRoot: repo, slug, config, mode: 'audit', runners: trialRunners });
    expect(first.cacheHit).toBe(false);
    expect(first.canMerge).toBe(true);
    expect(auditPrompts).toHaveLength(1);
    const auditP = auditPrompts[0]!;
    const ontIdx = auditP.indexOf('## Binding Workspace Ontology Evaluation Criteria');
    const specIdx = auditP.indexOf('## Specification');
    expect(ontIdx).toBeGreaterThan(-1);
    expect(ontIdx).toBeLessThan(specIdx);
    expect(auditP.indexOf('## Candidate Diff')).toBeGreaterThan(specIdx);
    expect(auditP).toContain('core-harness.verify-green');
    expect(auditP).toContain(longChecklistTail);
    expect(consensusPrompts).toHaveLength(2);
    for (const cp of consensusPrompts) {
      expect(cp).toContain('core-harness.verify-green');
      expect(cp).toContain('bound `[blocking]` Workspace Ontology');
    }

    // Repeat hits cache; legacy pre-ontology cache key (without ontologyGroundedAudit) must not collide
    const repeat = await runBlindTrial({ repoRoot: repo, slug, config, mode: 'audit', runners: trialRunners });
    expect(repeat.cacheHit).toBe(true);
    const diffHash = await computeWorktreeDiffHash(wt.worktreePath, repeat.baseCommitSha, repeat.candidateCommitSha);
    const wsHash = buildWorkspaceOntologyPromptBlock({ repoRoot: repo })!.ontologyHash;
    const legacyFingerprint = computeTextSha256(JSON.stringify({
      mode: 'audit',
      maxBundleBytes: config.maxBundleBytes,
      minBlockingSeverity: config.minBlockingSeverity,
      auditExcludeGlobs: config.auditExcludeGlobs ?? [],
      auditIncludeTests: config.auditIncludeTests === true,
      auditSuppressAdvisoryFindings: true,
      scopeAwareTestRefactor: true,
      reviewConsensus: resolveBlindConsensusConfig(config),
      evaluators: config.evaluators.filter((e) => e.optIn !== true).map((e) => ({ id: e.id, provider: e.provider, model: e.model, effort: e.effort, required: e.required })),
    }));
    const legacyKey = computeEvalCacheKey({ kind: 'review', diffHash, ontologyHash: wsHash, evidenceHash: '', specHash: computeTextSha256(specContent), configFingerprint: legacyFingerprint });
    expect(repeat.cacheKey).not.toBe(legacyKey);

    if (runtime) fs.unlinkSync(specFile);
    // Reverify also forwards ontologyPromptBlock to consensus
    const revConsensusPrompts: string[] = [];
    const revRunners: RunnerRegistry = {
      agy: async (r) => {
        if (isCons(r)) { revConsensusPrompts.push(r.prompt); return { parsedJson: { summary: 'ok', votes: [{ issueId: 'C1', decision: 'REJECT_FALSE_POSITIVE', rationale: 'ok' }] }, observedModel: r.model }; }
        return { parsedJson: acceptAudit, observedModel: r.model };
      },
      codex: async (r) => {
        if (isCons(r)) { revConsensusPrompts.push(r.prompt); return { parsedJson: { summary: 'ok', votes: [{ issueId: 'C1', decision: 'REJECT_FALSE_POSITIVE', rationale: 'ok' }] }, observedModel: r.model }; }
        return { parsedJson: acceptAudit, observedModel: r.model };
      },
      claude: async () => { throw new Error('unused'); },
    };
    const revTrial = await reverifyTrial({ repoRoot: repo, slug, config, evaluatorIds: ['codex'], runners: revRunners });
    if (runtime) expect(revTrial.workOrderSnapshot).toBe(specContent);
    expect(revTrial.canMerge).toBe(true);
    expect(revConsensusPrompts.length).toBeGreaterThan(0);
    for (const rp of revConsensusPrompts) {
      expect(rp).toContain('core-harness.verify-green');
    }
  });

  it('refuses cached fast-fallback verify and does not promote STARTED or mask VERIFY_FAILED on blind error recovery', async () => {
    const { repo, config } = await createSampleTargetRepo();
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'fast-fb-blind.md'), '# Fast FB\nAdd src/x.ts.');
    await runGit(repo, ['add', 'specs/fast-fb-blind.md']);
    await runGit(repo, ['commit', '-m', 'add spec']);
    const { worktreePath } = await startWorktree({ repoRoot: repo, slug: 'fast-fb-blind', config });
    fs.writeFileSync(path.join(worktreePath, 'src', 'x.ts'), 'export const X = 1;\n');
    await runGit(worktreePath, ['add', 'src/x.ts']);
    await runGit(worktreePath, ['commit', '-m', 'feat x']);
    const headSha = await runGit(worktreePath, ['rev-parse', 'HEAD']);

    // Seed fast-fallback skipped step with verifyPassed=true and verifiedSha=headSha -> blind must NOT reuse it
    writeTaskStatus(repo, {
      slug: 'fast-fb-blind',
      phase: 'VERIFIED_READY',
      baseRef: 'main',
      headSha,
      verifiedSha: headSha,
      verifyPassed: true,
      verifyAttempts: 0,
      note: 'spoofed',
      updatedAt: new Date().toISOString(),
      verification: {
        targetDir: worktreePath,
        passed: true,
        productionFiles: 1,
        productionLines: 1,
        maxProductionLines: 0,
        steps: [
          { step: 'spec-write-guard', passed: true, durationMs: 0, detail: 'ok' },
          { step: 'test', passed: true, durationMs: 0, detail: 'skipped (tier=fast fallback)', skipped: true },
        ],
      },
    });
    const markerFile = path.join(repo, 'fresh-verify.marker').replace(/\\/g, '/');
    const freshCfg: CrucibleConfig = {
      ...config,
      verifyCommands: [
        { name: 'build', command: `node -e "require('fs').writeFileSync('${markerFile}', 'ran')"` },
      ],
    };
    const acceptRunners: RunnerRegistry = {
      agy: async (r) => ({ parsedJson: acceptAudit, observedModel: r.model }),
      codex: async (r) => ({ parsedJson: acceptAudit, observedModel: r.model }),
      claude: async () => { throw new Error('unused'); },
    };
    const freshTrial = await runBlindTrial({ repoRoot: repo, slug: 'fast-fb-blind', config: freshCfg, mode: 'audit', runners: acceptRunners });
    expect(freshTrial.deterministicPassed).toBe(true);
    expect(fs.existsSync(markerFile)).toBe(true);

    // Timeout during verify triggers runBlindTrial's catch-block phase restoration
    const timeoutCfg: CrucibleConfig = {
      ...config,
      evaluatorTimeoutMs: 50,
      verifyCommands: [{ name: 'typecheck', command: 'node -e "setTimeout(() => {}, 500)"' }],
    };

    // When prior status is STARTED (verifyPassed: null, verifiedSha: null), catch-block keeps STARTED
    writeTaskStatus(repo, {
      slug: 'fast-fb-blind',
      phase: 'STARTED',
      baseRef: 'main',
      headSha,
      verifiedSha: null,
      verifyPassed: null,
      verifyAttempts: 0,
      note: 'partial pass',
      updatedAt: new Date().toISOString(),
    });
    await expect(runBlindTrial({ repoRoot: repo, slug: 'fast-fb-blind', config: timeoutCfg, mode: 'audit', runners: acceptRunners })).rejects.toThrow(/timed out/i);
    expect(readTaskStatus(repo, 'fast-fb-blind')?.phase).toBe('STARTED');

    // When prior status is VERIFY_FAILED (verifyPassed: false), catch-block preserves VERIFY_FAILED
    writeTaskStatus(repo, {
      slug: 'fast-fb-blind',
      phase: 'STARTED',
      baseRef: 'main',
      headSha,
      verifiedSha: null,
      verifyPassed: false,
      verifyAttempts: 1,
      note: 'prior failure',
      updatedAt: new Date().toISOString(),
    });
    await expect(runBlindTrial({ repoRoot: repo, slug: 'fast-fb-blind', config: timeoutCfg, mode: 'audit', runners: acceptRunners })).rejects.toThrow(/timed out/i);
    expect(readTaskStatus(repo, 'fast-fb-blind')?.phase).toBe('VERIFY_FAILED');

    // When prior status is VERIFIED_READY with matching verifiedSha and verifyPassed: true, catch-block restores VERIFIED_READY
    writeTaskStatus(repo, {
      slug: 'fast-fb-blind',
      phase: 'STARTED',
      baseRef: 'main',
      headSha,
      verifiedSha: headSha,
      verifyPassed: true,
      verifyAttempts: 0,
      note: 'clean verified',
      updatedAt: new Date().toISOString(),
    });
    await expect(runBlindTrial({ repoRoot: repo, slug: 'fast-fb-blind', config: timeoutCfg, mode: 'audit', runners: acceptRunners })).rejects.toThrow(/timed out/i);
    expect(readTaskStatus(repo, 'fast-fb-blind')?.phase).toBe('VERIFIED_READY');
  });

  it('prefers live task_status.baseRef over stale trial.baseRef to prevent batch diff bleed', async () => {
    const { repo, config } = await createSampleTargetRepo();
    const slug = 'task-a';
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', `${slug}.md`), '# Task A\n\n## Target Scope\n- `domain-a/**`\n', 'utf8');
    await runGit(repo, ['add', `specs/${slug}.md`]);
    await runGit(repo, ['commit', '-m', 'base commit']);
    await runGit(repo, ['branch', 'chat-main']);
    const chatBaseSha = await runGit(repo, ['rev-parse', 'chat-main']);

    // Simulate staging branch with sibling domain edits ahead of chat-main.
    await runGit(repo, ['checkout', '-b', 'stage-batch', 'chat-main']);
    fs.mkdirSync(path.join(repo, 'other'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'other', 'OtherTests.cs'), '// SIBLING_OTHER_DOMAIN_BLEED\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'specs', 'other.md'), '# Sibling Task\n', 'utf8');
    await runGit(repo, ['add', '-A']);
    await runGit(repo, ['commit', '-m', 'sibling staged work']);
    await runGit(repo, ['checkout', 'main']);

    // Seed a stale historical TrialRecord pointing at chat-main.
    const now = new Date().toISOString();
    writeTrialRecord(repo, {
      schemaVersion: 'crucible-task-review-v1',
      slug,
      specPath: `specs/${slug}.md`,
      baseRef: 'chat-main',
      baseCommitSha: chatBaseSha,
      candidateCommitSha: chatBaseSha,
      mergedCommitSha: null,
      mode: 'audit',
      roundCount: 1,
      quickOnly: false,
      bundleTruncated: false,
      requiredDiffTruncated: false,
      deterministicPassed: true,
      overallRecommendation: 'FIX',
      canMerge: false,
      pendingEvaluators: [],
      postMergeRegression: false,
      evaluatorResults: [],
      createdAt: now,
      updatedAt: now,
    }, config.minBlockingSeverity);

    // Worker worktree branched from stage-batch (records task_status.baseRef = 'stage-batch').
    const wt = await startWorktree({ repoRoot: repo, slug, baseRef: 'stage-batch', config });
    fs.mkdirSync(path.join(wt.worktreePath, 'domain-a'), { recursive: true });
    fs.writeFileSync(path.join(wt.worktreePath, 'domain-a', 'ATests.cs'), '// TASK_A_ONLY_MARK\n', 'utf8');
    await runGit(wt.worktreePath, ['add', '-A']);
    await runGit(wt.worktreePath, ['commit', '-m', 'task-a edits']);

    const seenPrompts: string[] = [];
    const trial = await runBlindTrial({
      repoRoot: repo,
      slug,
      config: {
        ...config,
        verifyCommands: [{ name: 'noop', command: 'node -e "process.exit(0)"' }],
        reviewConsensus: { enabled: false },
      },
      mode: 'audit',
      noCache: true,
      runners: {
        agy: async (r) => { seenPrompts.push(r.prompt); return { parsedJson: acceptAudit, observedModel: r.model }; },
        codex: async (r) => { seenPrompts.push(r.prompt); return { parsedJson: acceptAudit, observedModel: r.model }; },
        claude: async () => { throw new Error('unused'); },
      },
    });
    expect(trial.baseRef).toBe('stage-batch');
    expect(seenPrompts.length).toBeGreaterThan(0);
    for (const p of seenPrompts) {
      expect(p).toContain('domain-a/ATests.cs');
      expect(p).toContain('TASK_A_ONLY_MARK');
      expect(p).not.toContain('OtherTests.cs');
      expect(p).not.toContain('SIBLING_OTHER_DOMAIN_BLEED');
    }
  });
});
