import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  computePanelDisposition,
  detectHarnessPayloadTruncation,
  getEvaluatorTransportMaxBytes,
  resolveEffectiveTrialDisposition,
} from '../../../src/verification/blind/blind-decision.js';
import { computePanelVerdict, reverifyTrial, runBlindTrial, type ComputePanelVerdictOptions } from '../../../src/verification/blind/blind-engine.js';
import { buildAuditBundle } from '../../../src/verification/review/bundle-builder.js';
import type { RunnerRegistry } from '../../../src/execution/runners/process-runner.js';
import type { BlackboxExecutionOutcome, CrucibleConfig, EvaluatorTrialResult, TrialRecord } from '../../../src/types.js';
import { readLedgerEntries } from '../../../src/observability/cost/usage-cost.js';
import { executeBlackboxTestFile } from '../../../src/verification/evidence/verifier.js';
import { acceptWorktree, assertTrialAcceptableForMerge, readTrialRecord, runGit, startWorktree, verifyWorktreeTask, writeTrialRecord } from '../../../src/execution/worktree/worktree.js';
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

describe('reverifyTrial concurrency & lock safety', () => {
  it('merges reverifyTrial lock-safely with concurrent acceptWorktree, rejects candidateCommitSha changes, and skips deleted trials', async () => {
    const { repo, config } = await createSampleTargetRepo();
    const emptyBrain = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-rev-brain-'));
    tempRepos.push(emptyBrain);
    const noConsCfg: CrucibleConfig = { ...config, reviewConsensus: { ...config.reviewConsensus, enabled: false } };

    // 1. Concurrent acceptWorktree runs mid-flight during reverifyTrial -> preserves mergedCommitSha, sets postAcceptRegression, commits trial
    await prepareCandidateWorktree(repo, 'rev-merge', 'export function divide(a: number, b: number): number { if (b === 0) throw new Error("zero"); return a / b; }\n');
    const qRunners: RunnerRegistry = {
      agy: async () => ({ parsedJson: acceptAudit, observedModel: 'gemini-4-carbon-high' }),
      codex: async () => { throw new Error('429 usage limit'); },
      claude: async () => ({ parsedJson: acceptAudit, observedModel: 'opus-5-5' }),
    };
    const initial = await runBlindTrial({ repoRoot: repo, slug: 'rev-merge', config: noConsCfg, mode: 'audit', runners: qRunners });
    expect(initial.pendingEvaluators).toEqual(['codex']);
    expect(initial.canMerge).toBe(true);

    const fixL4 = {
      recommendation: 'FIX', conceptualIntegrityScore: 5, summary: 'Post-accept issue', discardRationale: '',
      findings: [{ id: 'F-REV', severity: 4, category: 'correctness', filePath: 'src/math.ts', summary: 'Issue', action: 'Fix' }],
    };
    let mergedShaDuringRace = '';
    const revMerged = await reverifyTrial({
      repoRoot: repo, slug: 'rev-merge', config: noConsCfg,
      runners: {
        ...qRunners,
        codex: async () => {
          const acc = await acceptWorktree({ repoRoot: repo, slug: 'rev-merge', brainDir: emptyBrain });
          mergedShaDuringRace = acc.mergedCommitSha;
          return { parsedJson: fixL4, observedModel: 'gpt-6.2-sol', usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 20 } };
        },
      },
    });
    expect(revMerged.mergedCommitSha).toBe(mergedShaDuringRace);
    expect(revMerged.postMergeRegression).toBe(true);
    expect(revMerged.canMerge).toBe(false);
    expect(readTrialRecord(repo, 'rev-merge', noConsCfg)?.mergedCommitSha).toBe(mergedShaDuringRace);
    expect(readTrialRecord(repo, 'rev-merge', noConsCfg)?.postMergeRegression).toBe(true);
    expect(await runGit(repo, ['status', '--short'])).toBe('');
    expect(readLedgerEntries(repo, noConsCfg).some((e) => e.kind === 'usage' && e.slug === 'rev-merge' && e.role === 'recheck')).toBe(true);

    // 2. Concurrent candidateCommitSha change throws without overwriting newer trial record, while still recording usage
    await prepareCandidateWorktree(repo, 'rev-cand', 'export function divide(a: number, b: number): number { return a / b; }\n');
    const candInitial = await runBlindTrial({ repoRoot: repo, slug: 'rev-cand', config: noConsCfg, mode: 'audit', runners: qRunners });
    const newerSha = 'deadbeef'.repeat(5);
    await expect(reverifyTrial({
      repoRoot: repo, slug: 'rev-cand', config: noConsCfg,
      runners: {
        ...qRunners,
        codex: async () => {
          writeTrialRecord(repo, { ...candInitial, candidateCommitSha: newerSha, updatedAt: new Date().toISOString() }, noConsCfg.minBlockingSeverity, noConsCfg);
          return { parsedJson: acceptAudit, observedModel: 'gpt-6.2-sol', usage: { inputTokens: 120, cachedInputTokens: 0, outputTokens: 15 } };
        },
      },
    })).rejects.toThrow(/candidate commit changed during reverify/);
    expect(readTrialRecord(repo, 'rev-cand', noConsCfg)?.candidateCommitSha).toBe(newerSha);
    expect(readLedgerEntries(repo, noConsCfg).some((e) => e.kind === 'usage' && e.slug === 'rev-cand' && e.role === 'recheck')).toBe(true);

    // 3. Concurrent trial deletion mid-flight returns without recreating deleted trial files while still recording usage
    await prepareCandidateWorktree(repo, 'rev-del', 'export function divide(a: number, b: number): number { return a / b; }\n');
    await runBlindTrial({ repoRoot: repo, slug: 'rev-del', config: noConsCfg, mode: 'audit', runners: qRunners });
    const trialJson = path.join(repo, 'docs', 'trials', 'rev-del.json');
    const trialMd = path.join(repo, 'docs', 'trials', 'rev-del.md');
    await reverifyTrial({
      repoRoot: repo, slug: 'rev-del', config: noConsCfg,
      runners: {
        ...qRunners,
        codex: async () => {
          fs.unlinkSync(trialJson);
          fs.unlinkSync(trialMd);
          return { parsedJson: acceptAudit, observedModel: 'gpt-6.2-sol', usage: { inputTokens: 130, cachedInputTokens: 0, outputTokens: 15 } };
        },
      },
    });
    // 4. Concurrent reverify on default 2-model trial with deferred codex preserves triageOnly=false without invoking opt-in claude
    await prepareCandidateWorktree(repo, 'rev-default-2m', 'export function divide(a: number, b: number): number { if (b === 0) throw new Error("zero"); return a / b; }\n');
    let optInClaudeCalled = false;
    const defInitial = await runBlindTrial({
      repoRoot: repo, slug: 'rev-default-2m', config: noConsCfg, mode: 'audit',
      runners: {
        agy: async () => ({ parsedJson: acceptAudit, observedModel: 'gemini-4-carbon-high' }),
        codex: async () => { throw new Error('429 usage limit'); },
        claude: async () => { optInClaudeCalled = true; return { parsedJson: acceptAudit, observedModel: 'claude-fable-5-2' }; },
      },
    });
    expect(defInitial.quickOnly).toBe(false);
    expect(defInitial.pendingEvaluators).toEqual(['codex']);
    expect(optInClaudeCalled).toBe(false);

    const defRecovered = await reverifyTrial({
      repoRoot: repo, slug: 'rev-default-2m', config: noConsCfg,
      runners: {
        agy: async () => ({ parsedJson: acceptAudit, observedModel: 'gemini-4-carbon-high' }),
        codex: async () => ({ parsedJson: acceptAudit, observedModel: 'gpt-6.3-astra' }),
        claude: async () => { optInClaudeCalled = true; return { parsedJson: acceptAudit, observedModel: 'claude-fable-5-2' }; },
      },
    });
    expect(defRecovered.quickOnly).toBe(false);
    expect(defRecovered.canMerge).toBe(true);
    expect(defRecovered.pendingEvaluators).toEqual([]);
    expect(defRecovered.evaluatorResults.map((e) => e.evaluatorId)).toEqual(['antigravity', 'codex']);
    expect(optInClaudeCalled).toBe(false);
  });
});

describe('blind evidence completeness gate', () => {
  const mkEv = (
    id: string,
    opts?: {
      required?: boolean;
      status?: EvaluatorTrialResult['status'];
      rec?: 'APPROVE' | 'SIMPLIFY';
      withAudit?: boolean;
      bb?: Partial<BlackboxExecutionOutcome> | null;
    },
  ): EvaluatorTrialResult => {
    const required = opts?.required ?? id === 'antigravity';
    const status = opts?.status ?? 'COMPLETED';
    const withAudit = opts?.withAudit ?? true;
    const bbOutcome: BlackboxExecutionOutcome | null = opts?.bb === null
      ? null
      : opts?.bb
        ? { compiled: true, executed: true, passedTests: 1, failedTests: 0, failureSummary: null, generatedTestRelPath: `tests/__crucible_blind_${id}__.test.ts`, ...opts.bb }
        : null;
    return {
      evaluatorId: id, label: id, provider: id === 'codex' ? 'codex' : 'agy', model: 'm', effort: 'high',
      required, quotaExempt: !required, status, durationMs: 1, observedModel: status === 'COMPLETED' ? 'm' : null,
      quotaReason: status === 'DEFERRED_QUOTA' ? '429' : null, errorMessage: null,
      audit: status === 'COMPLETED' && withAudit
        ? { recommendation: opts?.rec ?? 'APPROVE', conceptualIntegrityScore: 9, summary: 'ok', discardRationale: null, findings: opts?.rec === 'SIMPLIFY' ? [{ id: 'P1', severity: 4, category: 'over-engineering', filePath: 'src/math.ts', summary: 'prune', action: 'trim' }] : [] }
        : null,
      blackbox: status === 'COMPLETED' && bbOutcome ? { generated: { targetedRisks: ['risk'], testFileContent: 'it("x", () => {})' }, outcome: bbOutcome } : null,
    };
  };

  const verdictCases: Array<{ name: string; results: EvaluatorTrialResult[]; options?: ComputePanelVerdictOptions; expectedCanAccept: boolean }> = [
    { name: 'triageOnly=true forces canAccept=false', results: [mkEv('antigravity')], options: { requiredEvaluatorIds: ['antigravity'], quickOnly: true, mode: 'audit' }, expectedCanAccept: false },
    { name: 'missing required evaluator from requiredEvaluatorIds blocks', results: [mkEv('codex', { required: false })], options: { requiredEvaluatorIds: ['antigravity'], mode: 'audit' }, expectedCanAccept: false },
    { name: 'deferred required evaluator in requiredEvaluatorIds blocks', results: [mkEv('antigravity', { status: 'DEFERRED_QUOTA' }), mkEv('codex', { required: false })], options: { requiredEvaluatorIds: ['antigravity'], mode: 'audit' }, expectedCanAccept: false },
    { name: 'blackbox mode with compiled=false blocks', results: [mkEv('antigravity', { withAudit: false, bb: { compiled: false, executed: false, passedTests: 0 } })], options: { requiredEvaluatorIds: ['antigravity'], mode: 'blackbox' }, expectedCanAccept: false },
    { name: 'both mode with 0 executed tests blocks', results: [mkEv('antigravity', { bb: { compiled: true, executed: false, passedTests: 0, failedTests: 0 } })], options: { requiredEvaluatorIds: ['antigravity'], mode: 'both' }, expectedCanAccept: false },
    { name: 'both mode blocks if required evaluator has 0 blackbox tests even when optional passes', results: [mkEv('antigravity', { bb: { compiled: true, executed: false, passedTests: 0 } }), mkEv('codex', { required: false, bb: { passedTests: 2 } })], options: { requiredEvaluatorIds: ['antigravity'], mode: 'both' }, expectedCanAccept: false },
    { name: 'audit mode with requiredDiffTruncated=true blocks', results: [mkEv('antigravity')], options: { requiredEvaluatorIds: ['antigravity'], mode: 'audit', requiredDiffTruncated: true }, expectedCanAccept: false },
    { name: 'blackbox-only mode ignores requiredDiffTruncated when no audit ran', results: [mkEv('antigravity', { withAudit: false, bb: { passedTests: 1 } })], options: { requiredEvaluatorIds: ['antigravity'], mode: 'blackbox', requiredDiffTruncated: true }, expectedCanAccept: true },
    { name: '4-arg positional backwards compatibility preserves legacy behavior when options omitted', results: [mkEv('codex', { required: false, bb: { compiled: false, executed: false, passedTests: 0 } })], expectedCanAccept: true },
  ];
  it.each(verdictCases)('computePanelVerdict: $name', ({ results, options, expectedCanAccept }) => {
    const verdict = computePanelVerdict(true, results, 4, undefined, options);
    expect(verdict.canMerge).toBe(expectedCanAccept);
  });

  it('executeBlackboxTestFile rejects 0-test (all-skipped) suites as executed=false', async () => {
    const { repo } = await createSampleTargetRepo();
    const wt = await prepareCandidateWorktree(repo, 'empty-bb', 'export function divide(a: number, b: number): number { return a / b; }\n');
    const outcome = await executeBlackboxTestFile({
      worktreePath: wt,
      evaluatorId: 'antigravity',
      timeoutMs: 30_000,
      testFileContent: 'import { expect, it } from "vitest";\nit.skip("skipped", () => expect(1).toBe(1));\n',
    });
    expect(outcome).toMatchObject({ compiled: true, executed: false, passedTests: 0, failedTests: 0, failureSummary: 'Blackbox test file executed 0 tests.' });
  });

  it('buildAuditBundle distinguishes optional discard trimming from requiredDiffTruncated', async () => {
    const { repo } = await createSampleTargetRepo();
    fs.mkdirSync(path.join(repo, 'docs', 'discards'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'docs', 'discards', '20261120-0000-old.md'), `Lesson ${'d'.repeat(1100)}\n`);
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'add discard note']);
    const baseSha = await runGit(repo, ['rev-parse', 'HEAD']);
    const wt = await prepareCandidateWorktree(repo, 'bundle-req', 'export const X = 1;\n');

    const full = await buildAuditBundle({ repoRoot: repo, worktreePath: wt, baseCommitSha: baseSha, specRelPath: 'specs/bundle-req.md', maxBundleBytes: 64_000 });
    expect(full.requiredDiffTruncated).toBe(false);

    // Budget fits prompt + spec + diff + file, trims only optional Prior Discard Lessons
    const optionalOnlyLen = Buffer.byteLength(full.prompt.split('\n\n## Prior Discard Lessons')[0]!, 'utf8') + 10;
    const optTrimmed = await buildAuditBundle({ repoRoot: repo, worktreePath: wt, baseCommitSha: baseSha, specRelPath: 'specs/bundle-req.md', maxBundleBytes: optionalOnlyLen });
    expect(optTrimmed.truncated).toBe(true);
    expect(optTrimmed.requiredDiffTruncated).toBe(false);

    // Tight budget drops/truncates unified diff -> requiredDiffTruncated=true
    const tight = await buildAuditBundle({ repoRoot: repo, worktreePath: wt, baseCommitSha: baseSha, specRelPath: 'specs/bundle-req.md', maxBundleBytes: 500 });
    expect(tight.requiredDiffTruncated).toBe(true);
  });

  it('blocks partial/triage/truncated runBlindTrial (and cache hits) and records blackboxDegraded distinct from audit', async () => {
    const { repo, config: baseConfig } = await createSampleTargetRepo();
    const config = makeThreeActiveAgyOpusConfig(baseConfig);
    const wt = await prepareCandidateWorktree(repo, 'gate-blind', 'export function divide(a: number, b: number): number { if (b === 0) throw new Error("zero"); return a / b; }\n');
    const runners: RunnerRegistry = {
      agy: async (r) => ({ parsedJson: 'testFileContent' in (r.jsonSchema['properties'] as object) ? passingBlackbox : acceptAudit, observedModel: r.model }),
      codex: async (r) => ({ parsedJson: 'testFileContent' in (r.jsonSchema['properties'] as object) ? passingBlackbox : acceptAudit, observedModel: r.model }),
      claude: async (r) => ({ parsedJson: 'testFileContent' in (r.jsonSchema['properties'] as object) ? passingBlackbox : acceptAudit, observedModel: r.model }),
    };

    const triageTrial = await runBlindTrial({ repoRoot: repo, slug: 'gate-blind', config, mode: 'audit', quick: true, runners });
    expect(triageTrial.quickOnly).toBe(true);
    expect(triageTrial.canMerge).toBe(false);
    await expect(acceptWorktree({ repoRoot: repo, slug: 'gate-blind' })).rejects.toThrow(/triage-only/i);

    const partialTrial = await runBlindTrial({ repoRoot: repo, slug: 'gate-blind', config, mode: 'audit', evaluatorIds: ['codex'], runners });
    expect(partialTrial.canMerge).toBe(false);
    await expect(acceptWorktree({ repoRoot: repo, slug: 'gate-blind' })).rejects.toThrow(/triage-only|missing completed required evaluator/i);

    // Truncated required diff blocks even full panel and persists on cache hit
    fs.writeFileSync(path.join(wt, 'src', 'big.ts'), `export const BIG = "${'x'.repeat(2600)}";\n`);
    await runGit(wt, ['add', '.']);
    await runGit(wt, ['commit', '-m', 'add big']);
    const tightCfg: CrucibleConfig = { ...config, maxBundleBytes: 2200, reviewConsensus: { enabled: false } };
    const truncTrial = await runBlindTrial({ repoRoot: repo, slug: 'gate-blind', config: tightCfg, mode: 'audit', runners });
    expect(truncTrial.requiredDiffTruncated).toBe(true);
    expect(truncTrial.canMerge).toBe(false);
    const cachedTrunc = await runBlindTrial({ repoRoot: repo, slug: 'gate-blind', config: tightCfg, mode: 'audit', runners });
    expect(cachedTrunc.cacheHit).toBe(false);
    expect(cachedTrunc.requiredDiffTruncated).toBe(true);
    expect(cachedTrunc.canMerge).toBe(false);
    await expect(acceptWorktree({ repoRoot: repo, slug: 'gate-blind' })).rejects.toThrow(/required changed-file diffs truncated/i);
    await expect(acceptWorktree({ repoRoot: repo, slug: 'gate-blind', allowPrune: true })).rejects.toThrow(/required changed-file diffs truncated/i);

    // Non-TS degradation records blackboxDegraded=true + reason, unlike intentional audit mode
    const nonTsCfg: CrucibleConfig = { ...config, maxProductionLines: 0, loc: { roots: ['src'], extensions: ['.cs'] }, evaluators: config.evaluators.filter((e) => e.id === 'antigravity') };
    await startWorktree({ repoRoot: repo, slug: 'cs-degrade', config: nonTsCfg, initSpec: true });
    const csWt = path.join(repo, '.crucible-runtime', 'worktrees', 'cs-degrade');
    fs.writeFileSync(path.join(csWt, 'specs', 'cs-degrade.md'), '# CS\nMove.');
    fs.writeFileSync(path.join(csWt, 'src', 'Move.cs'), 'public class Move {}\n');
    await runGit(csWt, ['add', '.']);
    await runGit(csWt, ['commit', '-m', 'cs']);

    const degraded = await runBlindTrial({ repoRoot: repo, slug: 'cs-degrade', config: nonTsCfg, mode: 'both', runners });
    expect(degraded.mode).toBe('audit');
    expect(degraded.blackboxDegraded).toBe(true);
    expect(degraded.blackboxDegradedReason).toMatch(/No changed TypeScript\/JavaScript/);
    expect(degraded.canMerge).toBe(true);

    const intentionalAudit = await runBlindTrial({ repoRoot: repo, slug: 'cs-degrade', config: nonTsCfg, mode: 'audit', noCache: true, runners });
    expect(intentionalAudit.mode).toBe('audit');
    expect(intentionalAudit.blackboxDegraded).toBeUndefined();
    expect(intentionalAudit.blackboxDegradedReason).toBeUndefined();
  });

  it('acceptWorktree enforces missing required evaluator and allowPrune blackbox completeness', async () => {
    const { repo, config } = await createSampleTargetRepo();
    const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-gate-brain-'));
    tempRepos.push(brainDir);
    const wt = await prepareCandidateWorktree(repo, 'acc-gate', 'export function divide(a: number, b: number): number { if (b === 0) throw new Error("zero"); return a / b; }\n');
    await verifyWorktreeTask({ repoRoot: repo, slug: 'acc-gate', config });
    const headSha = await runGit(wt, ['rev-parse', 'HEAD']);
    const baseSha = await runGit(repo, ['rev-parse', 'main']);

    const baseTrial: TrialRecord = {
      schemaVersion: 'crucible-task-review-v1', slug: 'acc-gate', specPath: 'specs/acc-gate.md', baseRef: 'main',
      baseCommitSha: baseSha, candidateCommitSha: headSha, mergedCommitSha: null, mode: 'both',
      quickOnly: false, requiredDiffTruncated: false, deterministicPassed: true, overallRecommendation: 'SIMPLIFY',
      canMerge: false, postMergeRegression: false, pendingEvaluators: [],
      evaluatorResults: [mkEv('codex', { required: false, rec: 'SIMPLIFY', bb: { passedTests: 1 } })],
      createdAt: '2026-11-20T00:00:00Z', updatedAt: '2026-11-20T00:00:00Z',
    };
    writeTrialRecord(repo, baseTrial, 4, config);
    await expect(acceptWorktree({ repoRoot: repo, slug: 'acc-gate', brainDir })).rejects.toThrow(/missing completed required evaluator.*antigravity/i);

    // allowPrune rejects uncompiled/0-test blackbox
    expect(() => assertTrialAcceptableForMerge({
      ...baseTrial,
      evaluatorResults: [mkEv('antigravity', { rec: 'SIMPLIFY', bb: { compiled: false, executed: false, passedTests: 0 } })],
    }, config, 'acc-gate', 'docs/trials', true)).toThrow(/lacks valid executed black-box/i);

    // allowPrune succeeds when required evaluator completed with valid passing blackbox
    writeTrialRecord(repo, {
      ...baseTrial,
      evaluatorResults: [mkEv('antigravity', { rec: 'SIMPLIFY', bb: { passedTests: 1 } })],
    }, 4, config);
    const merged = await acceptWorktree({ repoRoot: repo, slug: 'acc-gate', allowPrune: true, brainDir });
    expect(merged.mergedCommitSha).toBeTruthy();
  });

  it('retries agy progressively before invoking claude quotaFallback and isolates blackbox/audit calls', async () => {
    const { repo, config: baseConfig } = await createSampleTargetRepo();
    const config = makeThreeActiveAgyOpusConfig(baseConfig);
    await prepareCandidateWorktree(repo, 'agy-retry', 'export function divide(a: number, b: number): number { if (b === 0) throw new Error("zero"); return a / b; }\n');

    // 1. Both mode: blackbox succeeds once; audit fails twice (503, 429) and succeeds on 3rd attempt -> no claude fallback
    let bbCalls = 0, auditCalls = 0, claudeCalls = 0;
    const sleeps1: number[] = [];
    const t1 = await runBlindTrial({
      repoRoot: repo, slug: 'agy-retry', config, mode: 'both', evaluatorIds: ['claude'], noCache: true,
      sleep: async (ms) => { sleeps1.push(ms); },
      runners: {
        agy: async (r) => {
          if ('testFileContent' in (r.jsonSchema['properties'] as object)) {
            bbCalls += 1;
            return { parsedJson: passingBlackbox, observedModel: r.model };
          }
          auditCalls += 1;
          if (auditCalls === 1) throw new Error('HTTP 503 Service Unavailable');
          if (auditCalls === 2) throw new Error('HTTP 429 MODEL_CAPACITY_EXHAUSTED');
          return { parsedJson: acceptAudit, observedModel: r.model };
        },
        codex: async () => ({ parsedJson: acceptAudit, observedModel: 'm' }),
        claude: async () => { claudeCalls += 1; return { parsedJson: acceptAudit, observedModel: 'claude-opus-5-5' }; },
      },
    });
    expect(bbCalls).toBe(1);
    expect(auditCalls).toBe(3);
    expect(claudeCalls).toBe(0);
    expect(sleeps1).toEqual([2_000, 5_000]);
    const ev1 = t1.evaluatorResults.find((e) => e.evaluatorId === 'claude')!;
    expect(ev1.status).toBe('COMPLETED');
    expect(ev1.provider).toBe('agy');
    expect(ev1.fallbackFrom).toBeUndefined();

    // 2. Failing all 4 agy attempts triggers claude fallback only after 3 progressive sleeps
    let agyFailCalls = 0;
    claudeCalls = 0;
    const sleeps2: number[] = [];
    const t2 = await runBlindTrial({
      repoRoot: repo, slug: 'agy-retry', config, mode: 'audit', evaluatorIds: ['claude'], noCache: true,
      sleep: async (ms) => { sleeps2.push(ms); },
      runners: {
        agy: async () => { agyFailCalls += 1; throw new Error('MODEL_CAPACITY_EXHAUSTED'); },
        codex: async () => ({ parsedJson: acceptAudit, observedModel: 'm' }),
        claude: async () => { claudeCalls += 1; return { parsedJson: acceptAudit, observedModel: 'claude-opus-5-5' }; },
      },
    });
    expect(agyFailCalls).toBe(4);
    expect(claudeCalls).toBe(1);
    expect(sleeps2).toEqual([2_000, 5_000, 10_000]);
    expect(t2.evaluatorResults.find((e) => e.evaluatorId === 'claude')?.fallbackFrom).toBe('agy');

    // 3. Hard non-retryable errors do not sleep or retry
    for (const [errMsg, expectedFb] of [['Model "x" is not recognized as a known model', true], ['401 Unauthorized', false]] as const) {
      let calls = 0, fb = 0;
      const sleeps3: number[] = [];
      await runBlindTrial({
        repoRoot: repo, slug: 'agy-retry', config, mode: 'audit', evaluatorIds: ['claude'], noCache: true,
        sleep: async (ms) => { sleeps3.push(ms); },
        runners: {
          agy: async () => { calls += 1; throw new Error(errMsg); },
          codex: async () => ({ parsedJson: acceptAudit, observedModel: 'm' }),
          claude: async () => { fb += 1; return { parsedJson: acceptAudit, observedModel: 'claude-opus-5-5' }; },
        },
      });
      expect(calls).toBe(1);
      expect(sleeps3).toEqual([]);
      expect(fb > 0).toBe(expectedFb);
    }
  });

  it.each([
    {
      name: 'deterministic-failed',
      deterministicPassed: false,
      results: [mkEv('antigravity')],
      opts: { mode: 'audit' as const },
      expectedReasons: ['deterministic-failed'],
    },
    {
      name: 'triage-only',
      deterministicPassed: true,
      results: [mkEv('antigravity')],
      opts: { quickOnly: true, mode: 'audit' as const },
      expectedReasons: ['triage-only'],
    },
    {
      name: 'required-diff-truncated',
      deterministicPassed: true,
      results: [mkEv('antigravity')],
      opts: { requiredDiffTruncated: true, mode: 'audit' as const },
      expectedReasons: ['required-diff-truncated'],
    },
    {
      name: 'blackbox-incomplete',
      deterministicPassed: true,
      results: [mkEv('antigravity')],
      opts: { mode: 'both' as const },
      expectedReasons: ['blackbox-incomplete'],
    },
    {
      name: 'evaluator-error',
      deterministicPassed: true,
      results: [mkEv('antigravity'), mkEv('codex', { required: false, status: 'ERROR' })],
      opts: { mode: 'audit' as const },
      expectedReasons: ['evaluator-error'],
    },
    {
      name: 'required-evaluator-missing',
      deterministicPassed: true,
      results: [mkEv('codex', { required: false })],
      opts: { requiredEvaluatorIds: ['antigravity'], mode: 'audit' as const },
      expectedReasons: ['required-evaluator-missing'],
    },
    {
      name: 'no-completed-evaluators',
      deterministicPassed: true,
      results: [mkEv('codex', { required: false, status: 'DEFERRED_QUOTA' })],
      opts: { mode: 'audit' as const },
      expectedReasons: ['no-completed-evaluators'],
    },
    {
      name: 'consensus-error',
      deterministicPassed: true,
      results: [mkEv('antigravity')],
      consensus: {
        status: 'FALLBACK_ERROR' as const,
        roundsExecuted: 1,
        maxRounds: 2,
        includeBlackboxFailures: false,
        twoModelTieBreak: 'block' as const,
        participatingEvaluators: ['antigravity'],
        rounds: [],
        issues: [],
        outcomes: [],
      },
      opts: { mode: 'audit' as const },
      expectedReasons: ['consensus-error'],
    },
  ])('computePanelDisposition reports unevaluable reason $name with exact canAccept parity', ({ deterministicPassed, results, consensus, opts, expectedReasons }) => {
    const verdict = computePanelVerdict(deterministicPassed, results, 4, consensus, opts);
    const disp = computePanelDisposition(deterministicPassed, results, 4, consensus, opts);
    expect(disp.canMerge).toBe(verdict.canMerge);
    expect(disp.overallRecommendation).toBe(verdict.overallRecommendation);
    expect(disp.pendingEvaluators).toEqual(verdict.pendingEvaluators);
    for (const r of expectedReasons) {
      expect(disp.unevaluableReasons).toContain(r);
    }
    const trial: TrialRecord = {
      schemaVersion: 'crucible-task-review-v1', slug: 'disp-test', specPath: 'specs/disp-test.md', baseRef: 'main',
      baseCommitSha: 'a', candidateCommitSha: 'b', mergedCommitSha: null, mode: opts.mode ?? 'audit',
      ...(opts.quickOnly !== undefined ? { quickOnly: opts.quickOnly } : {}),
      ...(opts.requiredDiffTruncated !== undefined ? { requiredDiffTruncated: opts.requiredDiffTruncated } : {}),
      deterministicPassed, ...verdict, postMergeRegression: false, evaluatorResults: results,
      ...(consensus ? { consensus } : {}),
      createdAt: '2026-12-23T00:00:00Z', updatedAt: '2026-12-23T00:00:00Z',
    };
    const fromTrial = resolveEffectiveTrialDisposition(trial, 4, opts.requiredEvaluatorIds ? { requiredEvaluatorIds: opts.requiredEvaluatorIds } : undefined);
    expect(fromTrial.unevaluableReasons).toEqual(disp.unevaluableReasons);
  });

  it.each([
    {
      name: 'pre-flight AUDIT_PAYLOAD_TOO_LARGE',
      ev: { ...mkEv('antigravity', { status: 'ERROR' }), errorMessage: 'AUDIT_PAYLOAD_TOO_LARGE: agy prompt (220000 bytes) exceeds transport ceiling (180000 bytes).', audit: null },
      requiredDiffTruncated: false,
      expectedCode: 'AUDIT_PAYLOAD_TOO_LARGE' as const,
      expectPayloadReason: true,
    },
    {
      name: 'codex input_too_large error',
      ev: { ...mkEv('codex', { status: 'ERROR' }), errorMessage: 'Error: turn/start failed: Input exceeds the maximum length of 1048576 characters. {"input_error_code":"input_too_large"}', audit: null },
      requiredDiffTruncated: false,
      expectedCode: 'INPUT_TOO_LARGE' as const,
      expectPayloadReason: true,
    },
    {
      name: 'downstream truncation marker in audit summary',
      ev: { ...mkEv('antigravity'), audit: { recommendation: 'FIX' as const, conceptualIntegrityScore: 6, summary: 'Payload truncated mid-diff (<truncated 1120160 bytes>).', discardRationale: '', findings: [] } },
      requiredDiffTruncated: false,
      expectedCode: 'DOWNSTREAM_TRUNCATED' as const,
      expectPayloadReason: true,
    },
    {
      name: 'required-diff-truncated flag',
      ev: mkEv('antigravity'),
      requiredDiffTruncated: true,
      expectedCode: 'REQUIRED_DIFF_TRUNCATED' as const,
      expectPayloadReason: false,
    },
    {
      name: 'ordinary L4 code defect remains retryable',
      ev: { ...mkEv('antigravity'), audit: { recommendation: 'FIX' as const, conceptualIntegrityScore: 6, summary: 'Missing boundary check.', discardRationale: '', findings: [{ id: 'F-1', severity: 4 as const, category: 'correctness' as const, filePath: 'src/a.ts', summary: 'Check null', action: 'Guard null' }] } },
      requiredDiffTruncated: false,
      expectedCode: null,
      expectPayloadReason: false,
    },
  ])('detectHarnessPayloadTruncation classifies $name', ({ ev, requiredDiffTruncated, expectedCode, expectPayloadReason }) => {
    const trial: TrialRecord = {
      schemaVersion: 'crucible-task-review-v1', slug: 'payload-guard', specPath: 'specs/payload-guard.md', baseRef: 'main',
      baseCommitSha: 'a', candidateCommitSha: 'b', mergedCommitSha: null, mode: 'audit',
      requiredDiffTruncated, deterministicPassed: true, overallRecommendation: 'FIX', canMerge: false, pendingEvaluators: [],
      postMergeRegression: false, evaluatorResults: [ev],
      createdAt: '2026-12-23T00:00:00Z', updatedAt: '2026-12-23T00:00:00Z',
    };
    const detected = detectHarnessPayloadTruncation(trial, 4);
    if (expectedCode === null) {
      expect(detected).toBeNull();
    } else {
      expect(detected?.code).toBe(expectedCode);
    }
    const disp = resolveEffectiveTrialDisposition(trial, 4);
    expect(disp.unevaluableReasons.includes('payload-too-large')).toBe(expectPayloadReason);
    if (expectPayloadReason) expect(disp.canMerge).toBe(false);
  });

  it('blocks runner invocation pre-flight with AUDIT_PAYLOAD_TOO_LARGE when prompt exceeds provider transport ceiling', async () => {
    const { repo, config } = await createSampleTargetRepo();
    await prepareCandidateWorktree(repo, 'oversize-preflight', 'export function divide(a: number, b: number): number { if (b === 0) throw new Error("zero"); return a / b; }\n');
    const wt = path.join(repo, '.crucible-runtime', 'worktrees', 'oversize-preflight');
    fs.writeFileSync(path.join(wt, 'src', 'huge.ts'), `export const HUGE = "${'A'.repeat(getEvaluatorTransportMaxBytes('agy') + 10_000)}";\n`);
    await runGit(wt, ['add', 'src/huge.ts']);
    await runGit(wt, ['commit', '-m', 'add oversized file']);

    let agyInvoked = false;
    const trial = await runBlindTrial({
      repoRoot: repo,
      slug: 'oversize-preflight',
      config: {
        ...config,
        maxBundleBytes: 0,
        evaluators: config.evaluators.filter((e) => e.id === 'antigravity'),
        reviewConsensus: { enabled: false },
      },
      mode: 'audit',
      runners: {
        agy: async () => { agyInvoked = true; return { parsedJson: acceptAudit, observedModel: 'agy-m' }; },
        codex: async () => ({ parsedJson: acceptAudit, observedModel: 'codex-m' }),
        claude: async () => ({ parsedJson: acceptAudit, observedModel: 'claude-m' }),
      },
    });
    expect(agyInvoked).toBe(false);
    expect(trial.canMerge).toBe(false);
    expect(detectHarnessPayloadTruncation(trial, 4)?.code).toBe('AUDIT_PAYLOAD_TOO_LARGE');
    expect(resolveEffectiveTrialDisposition(trial, 4).unevaluableReasons).toContain('payload-too-large');
  });

  it('caps finite maxBundleBytes to evaluator transport ceiling so optional file bodies do not self-trigger AUDIT_PAYLOAD_TOO_LARGE', async () => {
    const { repo, config } = await createSampleTargetRepo();
    const wt = await prepareCandidateWorktree(repo, 'capped-budget-ok', 'export function divide(a: number, b: number): number { if (b === 0) throw new Error("zero"); return a / b; }\n');
    const padLines = Array.from({ length: 2400 }, (_, i) => `export const PAD_${i} = "${'z'.repeat(80)}";`).join('\n');
    fs.writeFileSync(path.join(wt, 'src', 'big-existing.ts'), `${padLines}\nexport const CHANGED_FLAG = false;\n`, 'utf8');
    await runGit(wt, ['add', 'src/big-existing.ts']);
    await runGit(wt, ['commit', '-m', 'seed large file']);
    const seededBaseSha = (await runGit(wt, ['rev-parse', 'HEAD'])).trim();
    fs.writeFileSync(path.join(wt, 'src', 'big-existing.ts'), `${padLines}\nexport const CHANGED_FLAG = true;\n`, 'utf8');
    await runGit(wt, ['add', 'src/big-existing.ts']);
    await runGit(wt, ['commit', '-m', 'toggle flag']);

    let seenPromptBytes = 0;
    const trial = await runBlindTrial({
      repoRoot: repo,
      slug: 'capped-budget-ok',
      baseRefOverride: seededBaseSha,
      config: {
        ...config,
        maxBundleBytes: 350_000,
        evaluators: config.evaluators.filter((e) => e.id === 'antigravity'),
        reviewConsensus: { enabled: false },
      },
      mode: 'audit',
      runners: {
        agy: async (req) => {
          seenPromptBytes = Buffer.byteLength(req.prompt, 'utf8');
          return { parsedJson: acceptAudit, observedModel: 'agy-m' };
        },
        codex: async () => ({ parsedJson: acceptAudit, observedModel: 'codex-m' }),
        claude: async () => ({ parsedJson: acceptAudit, observedModel: 'claude-m' }),
      },
    });
    expect(seenPromptBytes).toBeGreaterThan(0);
    expect(seenPromptBytes).toBeLessThanOrEqual(getEvaluatorTransportMaxBytes('agy'));
    expect(trial.evaluatorResults[0]?.status).toBe('COMPLETED');
    expect(trial.canMerge).toBe(true);
  });

  it('formatTrialVerdictSummary never returns APPROVE when canMerge is false', async () => {
    const { formatTrialVerdictSummary } = await import('../../../src/verification/blind/blind-decision.js');
    const errTrial: TrialRecord = {
      schemaVersion: 'crucible-task-review-v1',
      slug: 'verdict-err',
      specPath: 'specs/verdict-err.md',
      baseRef: 'main',
      baseCommitSha: 'a',
      candidateCommitSha: 'b',
      mergedCommitSha: null,
      mode: 'audit',
      deterministicPassed: true,
      overallRecommendation: 'APPROVE',
      canMerge: false,
      pendingEvaluators: [],
      postMergeRegression: false,
      evaluatorResults: [
        { ...mkEv('antigravity', { status: 'ERROR' }), audit: null, errorMessage: 'boom evaluator timeout' },
      ],
      createdAt: '2026-12-24T00:00:00Z',
      updatedAt: '2026-12-24T00:00:00Z',
    };
    const summary = formatTrialVerdictSummary(errTrial, 4);
    expect(summary).not.toBe('APPROVE');
    expect(summary).toContain('INCOMPLETE');
    expect(summary).toContain('boom evaluator timeout');

    expect(formatTrialVerdictSummary({ ...errTrial, canMerge: true }, 4)).toBe('APPROVE');
  });
});
