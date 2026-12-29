import { execFileSync, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess, spawn } from 'node:child_process';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { runBlindTrial } from '../../../src/verification/blind/blind-engine.js';
import { runCli, VALUE_FLAGS } from '../../../src/cli.js';
import { DEFAULT_CONFIG, loadConfig, parseSpecLintConfig, resolveSpecLintConfig } from '../../../src/config.js';
import {
  buildSpecTwoLayerTestGuardrails,
  CONTEXT_PACK_REUSE_NOTE,
  DEFAULT_SURGEON_TIMEOUT_MS,
  ForgeCircuitBreakerError,
  formatBlindFixFeedback,
  formatForgeDigest,
  getForgeHandoffRelPath,
  getForgeLogRelPath,
  MAX_FORGE_DIGEST_LINES,
  resolveAutoResumeTimeoutMs,
  runForgeTask,
  shouldReuseResumeConversation,
  SURGEON_CONCISE_TESTS_GUARDRAIL,
  SURGEON_VISUAL_BATCH_GUARDRAIL,
} from '../../../src/execution/forge/forge.js';
import { invokeAgySurgeon } from '../../../src/execution/runners/agy-runner.js';
import { ProcessRunError } from '../../../src/execution/runners/process-runner.js';
import { STATE_DB_REL_PATH, withStateDb } from '../../../src/infrastructure/database/state-db.js';
import {
  buildOverviewData,
  CRUCIBLE_DOC_FILE_NAME,
  ESSENTIAL_DOC_FILE_NAME,
  FALLBACK_SKILL_MD,
  INIT_CRUCIBLE_MD,
  INIT_SKILL_MD,
  initWorkspace,
  MAX_OVERVIEW_LINES,
  OVERVIEW_FILE_NAME,
  readTaskStatus,
  removeTaskStatus,
  renderOverviewMarkdown,
  RUNTIME_OVERVIEW_REL_PATH,
  writeTaskStatus,
} from '../../../src/infrastructure/database/state-snapshot.js';
import { buildGateReceipt, computeVerifyConfigHash, matchesGateReceipt } from '../../../src/governance/protocol/task-contract.js';
import type { CrucibleConfig, EvaluatorTrialResult, GateReceipt, GateReceiptE2eStatus, GateReceiptSemanticContractStatus, ProviderKind, TrialRecord } from '../../../src/types.js';
import { readLedgerEntries, type ForgeExitReason, type UsageLedgerEntry } from '../../../src/observability/cost/usage-cost.js';
import { acceptWorktree, createEphemeralWorktree, discardWorktree, getWorktreePath, removeWorktreeSafely, runGit, startWorktree, verifyWorktreeTask, writeTrialRecord } from '../../../src/execution/worktree/worktree.js';
import { cleanupTempDirs, createForgeTempRepoFactory, REPO_ROOT } from '../../helpers/git-repo-fixture.js';

const tempDirs: string[] = [];
const forgeRepoFactory = createForgeTempRepoFactory();
const createTempGitRepo = () => forgeRepoFactory.createTempGitRepo(tempDirs);

afterEach(() => cleanupTempDirs(tempDirs));
afterAll(() => forgeRepoFactory.dispose());

describe('formatBlindFixFeedback', () => {
  const mkEv = (ov: Partial<EvaluatorTrialResult> = {}): EvaluatorTrialResult => ({
    evaluatorId: 'antigravity', label: 'Antigravity', provider: 'agy', model: 'gemini-pro-orchestrator-neon-xhigh',
    effort: 'default', required: true, quotaExempt: false, status: 'COMPLETED', durationMs: 10,
    observedModel: 'gemini-pro-orchestrator-neon-xhigh', quotaReason: null, errorMessage: null, audit: null, blackbox: null, ...ov,
  });
  const mkTrial = (ov: Partial<TrialRecord> = {}): TrialRecord => ({
    schemaVersion: 'crucible-task-review-v1', slug: 'blind-fb', specPath: 'specs/blind-fb.md', baseRef: 'main',
    baseCommitSha: 'aaaaaaa', candidateCommitSha: 'bbbbbbb', mergedCommitSha: null, mode: 'both',
    deterministicPassed: true, overallRecommendation: 'FIX', canMerge: false, postMergeRegression: false,
    pendingEvaluators: [], evaluatorResults: [], createdAt: '2026-11-18T00:00:00Z', updatedAt: '2026-11-18T00:00:00Z', ...ov,
  });
  const mkCons = (issues: NonNullable<TrialRecord['consensus']>['issues'], outcomes: NonNullable<TrialRecord['consensus']>['outcomes'], ov: Partial<NonNullable<TrialRecord['consensus']>> = {}): NonNullable<TrialRecord['consensus']> => ({
    status: 'RESOLVED_MAJORITY', roundsExecuted: 1, maxRounds: 2, includeBlackboxFailures: true,
    twoModelTieBreak: 'block', participatingEvaluators: ['antigravity', 'codex'], rounds: [], issues, outcomes, ...ov,
  });
  const mkOut = (issueId: string, blocking: boolean, finalDecision: 'UPHOLD_BLOCKING' | 'DOWNGRADE_ADVISORY' | 'REJECT_FALSE_POSITIVE') => ({
    issueId, finalDecision, blocking, upholdCount: blocking ? 2 : 0, downgradeCount: finalDecision === 'DOWNGRADE_ADVISORY' ? 2 : 0,
    rejectCount: finalDecision === 'REJECT_FALSE_POSITIVE' ? 2 : 0, totalVotes: 2, unanimous: true,
  });

  it('extracts only blocking consensus outcomes without raw fallback and skips orphaned issueIds', () => {
    const trial = mkTrial({
      consensus: mkCons([
        { issueId: 'C1', kind: 'audit-finding', sourceEvaluatorId: 'antigravity', sourceLabel: 'Antigravity', severity: 5, filePath: 'src/calc.ts', summary: 'Division by zero unguarded', action: 'Throw on zero', category: 'correctness' },
        { issueId: 'C2', kind: 'audit-finding', sourceEvaluatorId: 'codex', sourceLabel: 'Codex', severity: 4, filePath: 'src/calc.ts', summary: 'Minor style preference', action: 'Rename var', category: 'conceptual-integrity' },
        { issueId: 'C3', kind: 'audit-finding', sourceEvaluatorId: 'codex', sourceLabel: 'Codex', severity: 4, filePath: 'src/other.ts', summary: 'False positive finding', action: 'Ignore', category: 'edge-case' },
        { issueId: 'C4', kind: 'blackbox-failure', sourceEvaluatorId: 'antigravity', sourceLabel: 'Antigravity', severity: 4, filePath: 'tests/bb.test.ts', summary: 'Black-box suite failed (1 failed / 2 passed).', failureSummary: 'expected -0 to be 0', testExcerpt: 'expect(divide(0, 1)).toBe(0);' },
      ], [
        mkOut('C1', true, 'UPHOLD_BLOCKING'), mkOut('C2', false, 'DOWNGRADE_ADVISORY'),
        mkOut('C3', false, 'REJECT_FALSE_POSITIVE'), mkOut('C4', true, 'UPHOLD_BLOCKING'),
      ]),
      evaluatorResults: [mkEv({ audit: { recommendation: 'FIX', conceptualIntegrityScore: 6, summary: 'raw', discardRationale: null, findings: [{ id: 'R1', severity: 5, category: 'correctness', filePath: 'src/ignored.ts', summary: 'Raw finding must not override consensus', action: 'No' }] } })],
    });
    const fb = formatBlindFixFeedback(trial, 4);
    for (const s of ['[audit-finding/C1]', 'Division by zero unguarded', 'Throw on zero', '[blackbox-failure/C4]', 'expected -0 to be 0', 'expect(divide(0, 1)).toBe(0);']) expect(fb).toContain(s);
    for (const s of ['Minor style preference', 'False positive finding', 'Raw finding must not override consensus']) expect(fb).not.toContain(s);

    const clearedCons = mkCons([{ issueId: 'C1', kind: 'audit-finding', sourceEvaluatorId: 'codex', sourceLabel: 'Codex', severity: 4, filePath: 'src/a.ts', summary: 'Cleared' }], [mkOut('C1', false, 'REJECT_FALSE_POSITIVE')], { status: 'CONVERGED_UNANIMOUS', includeBlackboxFailures: false });
    const rawEv = mkEv({
      audit: { recommendation: 'FIX', conceptualIntegrityScore: 7, summary: 'raw', discardRationale: null, findings: [{ id: 'F1', severity: 5, category: 'correctness', filePath: 'src/a.ts', summary: 'Cleared', action: 'No' }] },
      blackbox: { generated: { targetedRisks: ['neg'], testFileContent: 'expect(fn(-1)).toBe(1);' }, outcome: { compiled: true, executed: true, passedTests: 1, failedTests: 1, failureSummary: 'received -1', generatedTestRelPath: 'tests/bb-neg.test.ts' } },
    });
    expect(formatBlindFixFeedback(mkTrial({ consensus: clearedCons, evaluatorResults: [rawEv] }), 4)).toBeNull();
    expect(formatBlindFixFeedback(mkTrial({ consensus: mkCons([], [mkOut('C_MISSING', true, 'UPHOLD_BLOCKING')]) }), 4)).toBeNull();

    const partialFb = formatBlindFixFeedback(mkTrial({ consensus: mkCons([{ issueId: 'C1', kind: 'audit-finding', sourceEvaluatorId: 'antigravity', sourceLabel: 'Antigravity', severity: 5, filePath: 'src/real.ts', summary: 'Real blocking bug', action: 'Fix it' }], [mkOut('C_MISSING', true, 'UPHOLD_BLOCKING'), mkOut('C1', true, 'UPHOLD_BLOCKING')]) }), 4);
    expect(partialFb).toContain('[audit-finding/C1]');
    expect(partialFb).toContain('Real blocking bug');
    expect(partialFb).not.toContain('C_MISSING');
    expect(partialFb).not.toContain('Consensus-upheld blocking issue');
  });

  it.each([
    { name: 'no consensus object', consensus: undefined },
    { name: 'empty consensus outcomes', consensus: mkCons([], [], { status: 'FALLBACK_ERROR' }) },
    {
      name: 'FALLBACK_ERROR consensus with stale non-empty outcomes',
      consensus: mkCons(
        [{ issueId: 'STALE', kind: 'audit-finding', sourceEvaluatorId: 'codex', sourceLabel: 'Codex', severity: 5, filePath: 'src/stale.ts', summary: 'Stale consensus finding', action: 'Ignore' }],
        [mkOut('STALE', true, 'UPHOLD_BLOCKING')],
        { status: 'FALLBACK_ERROR' },
      ),
    },
  ])('falls back to completed evaluator blocking items with $name', ({ consensus }) => {
    const fb = formatBlindFixFeedback(mkTrial({
      ...(consensus ? { consensus } : {}),
      evaluatorResults: [
        mkEv({
          audit: { recommendation: 'FIX', conceptualIntegrityScore: 6, summary: 's', discardRationale: null, findings: [{ id: 'A1', severity: 4, category: 'edge-case', filePath: 'src/calc.ts', summary: 'Blocking L4', action: 'Fix L4' }, { id: 'A2', severity: 3, category: 'edge-case', filePath: 'src/calc.ts', summary: 'Advisory L3', action: 'Skip L3' }] },
          blackbox: { generated: { targetedRisks: ['r'], testFileContent: 'it("bb", () => expect(1).toBe(2));' }, outcome: { compiled: true, executed: true, passedTests: 0, failedTests: 1, failureSummary: '1 != 2', generatedTestRelPath: 'tests/bb-1.test.ts' } },
        }),
        mkEv({ evaluatorId: 'codex', provider: 'codex', model: 'gpt-6.3-astra', required: false, quotaExempt: true, status: 'ERROR', errorMessage: 'boom', audit: { recommendation: 'CANCEL', conceptualIntegrityScore: 1, summary: 'err', discardRationale: null, findings: [{ id: 'E1', severity: 5, category: 'correctness', filePath: 'src/err.ts', summary: 'From errored evaluator', action: 'Ignore' }] } }),
        mkEv({ evaluatorId: 'claude', provider: 'claude', model: 'claude-fable-5-2', required: false, quotaExempt: true, status: 'DEFERRED_QUOTA', quotaReason: '429', blackbox: { generated: { targetedRisks: ['r2'], testFileContent: 'uncompiled' }, outcome: { compiled: false, executed: false, passedTests: 0, failedTests: 1, failureSummary: 'compile err', generatedTestRelPath: 'tests/bb-2.test.ts' } } }),
      ],
    }), 4);
    for (const s of ['[audit-finding/A1]', 'Blocking L4', '[blackbox-failure]', 'tests/bb-1.test.ts']) expect(fb).toContain(s);
    for (const s of ['Advisory L3', 'From errored evaluator', 'tests/bb-2.test.ts', 'Stale consensus finding']) expect(fb).not.toContain(s);
  });

  it('preserves summaries and actions longer than 240 chars without premature truncation', () => {
    const longSummary = `${'S'.repeat(250)} CONTRACT_INVALID_END`;
    const longAction = `${'A'.repeat(250)} FIX_ACTION_END`;
    const fb = formatBlindFixFeedback(mkTrial({
      evaluatorResults: [
        mkEv({
          audit: {
            recommendation: 'FIX', conceptualIntegrityScore: 6, summary: 's', discardRationale: null,
            findings: [{ id: 'L1', severity: 4, category: 'correctness', filePath: 'src/spec-contract.ts', summary: longSummary, action: longAction }],
          },
        }),
      ],
    }), 4);
    expect(fb).toContain('CONTRACT_INVALID_END');
    expect(fb).toContain('FIX_ACTION_END');
  });

  it('returns null when no actionable blocking items exist', () => {
    expect(formatBlindFixFeedback(mkTrial({
      evaluatorResults: [
        mkEv({ status: 'ERROR', errorMessage: 'evaluator crashed' }),
        mkEv({ evaluatorId: 'codex', required: false, quotaExempt: true, status: 'DEFERRED_QUOTA', quotaReason: 'quota exceeded' }),
        mkEv({ evaluatorId: 'claude', required: false, audit: { recommendation: 'APPROVE', conceptualIntegrityScore: 8, summary: 'ok', discardRationale: null, findings: [{ id: 'L3', severity: 3, category: 'edge-case', filePath: 'src/a.ts', summary: 'advisory', action: 'optional' }] }, blackbox: { generated: { targetedRisks: ['ok'], testFileContent: 'expect(true).toBe(true);' }, outcome: { compiled: false, executed: false, passedTests: 0, failedTests: 2, failureSummary: 'ts syntax err', generatedTestRelPath: 'tests/bb-uncompiled.test.ts' } } }),
      ],
    }), 4)).toBeNull();
  });
});

describe('runForgeTask blind auto-fix loop', () => {
  const mkBlindTrial = (slug: string, opts: { withConsensus?: boolean; canMerge?: boolean; emptyFindings?: boolean } = {}): TrialRecord => {
    const canAccept = opts.canMerge ?? false;
    const ev: EvaluatorTrialResult = opts.emptyFindings
      ? { evaluatorId: 'antigravity', label: 'Antigravity', provider: 'agy', model: 'gemini-pro-orchestrator-neon-xhigh', effort: 'default', required: true, quotaExempt: false, status: 'ERROR', durationMs: 5, observedModel: null, quotaReason: null, errorMessage: 'evaluator crashed', audit: null, blackbox: null }
      : { evaluatorId: 'antigravity', label: 'Antigravity', provider: 'agy', model: 'gemini-pro-orchestrator-neon-xhigh', effort: 'default', required: true, quotaExempt: false, status: 'COMPLETED', durationMs: 5, observedModel: 'gemini-pro-orchestrator-neon-xhigh', quotaReason: null, errorMessage: null, blackbox: null, audit: { recommendation: canAccept ? 'APPROVE' : 'FIX', conceptualIntegrityScore: canAccept ? 9 : 5, summary: canAccept ? 'clean' : 'needs fix', discardRationale: null, findings: canAccept ? [] : [{ id: 'F1', severity: 5, category: 'correctness', filePath: 'src/calc.ts', summary: 'Handle negative input', action: 'Use Math.abs' }] } };
    return {
      schemaVersion: 'crucible-task-review-v1', slug, specPath: `specs/${slug}.md`, baseRef: 'main', baseCommitSha: '1111111', candidateCommitSha: '2222222',
      mergedCommitSha: null, mode: 'audit', deterministicPassed: true, overallRecommendation: canAccept ? 'APPROVE' : 'FIX', canMerge: canAccept, postMergeRegression: false,
      pendingEvaluators: [], evaluatorResults: [ev], createdAt: '2026-11-18T00:00:00Z', updatedAt: '2026-11-18T00:00:00Z',
      ...(opts.withConsensus && !canAccept ? {
        consensus: {
          status: 'RESOLVED_MAJORITY', roundsExecuted: 1, maxRounds: 2, includeBlackboxFailures: true, twoModelTieBreak: 'block', participatingEvaluators: ['antigravity', 'codex'], rounds: [],
          issues: [
            { issueId: 'C1', kind: 'audit-finding', sourceEvaluatorId: 'antigravity', sourceLabel: 'Antigravity', severity: 5, filePath: 'src/calc.ts', summary: 'Upheld negative input bug', action: 'Clamp or abs' },
            { issueId: 'C2', kind: 'audit-finding', sourceEvaluatorId: 'codex', sourceLabel: 'Codex', severity: 4, filePath: 'src/calc.ts', summary: 'Rejected bogus finding', action: 'Ignore' },
          ],
          outcomes: [
            { issueId: 'C1', finalDecision: 'UPHOLD_BLOCKING', blocking: true, upholdCount: 2, downgradeCount: 0, rejectCount: 0, totalVotes: 2, unanimous: true },
            { issueId: 'C2', finalDecision: 'REJECT_FALSE_POSITIVE', blocking: false, upholdCount: 0, downgradeCount: 0, rejectCount: 2, totalVotes: 2, unanimous: true },
          ],
        },
      } : {}),
    };
  };
  const writeCalcSpec = (repo: string, slug: string): void => {
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', `${slug}.md`), '# Calc Spec\n- **Complexity:** simple\n## Target Scope\n- `src/calc.ts`\n## Acceptance Criteria\n- `square(4) === 16`.', 'utf8');
  };

  it('runs forge-blind-fix with upheld consensus feedback, refreshes candidateSha for autoAccept, and records usage', async () => {
    const { repo, config } = await createTempGitRepo();
    const slug = 'blind-fix-pass';
    writeCalcSpec(repo, slug);
    const calls: Array<{ prompt: string; resumeId?: string }> = [];
    let blindCalls = 0, acceptedSha = '';
    const res = await runForgeTask({
      repoRoot: repo, slug, config, runBlind: true, autoMerge: true,
      surgeonFn: async (req) => {
        calls.push({ prompt: req.prompt, ...(req.resumeConversationId ? { resumeId: req.resumeConversationId } : {}) });
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), calls.length === 1 ? 'export function square(n: number): number { return n * n; }\n' : 'export function square(n: number): number { const v = Math.abs(n); return v * v; }\n');
        return { summary: `turn-${calls.length}`, filesTouched: ['src/calc.ts'], conversationId: 'conv-bf-1', usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 20 } };
      },
      blindFn: async () => (++blindCalls === 1 ? mkBlindTrial(slug, { withConsensus: true }) : mkBlindTrial(slug, { canMerge: true })),
      acceptFn: async (p) => { acceptedSha = p.expectedSha ?? ''; return { mergedCommitSha: acceptedSha, pendingEvaluators: [], rootBuildRan: false } as unknown as Awaited<ReturnType<typeof acceptWorktree>>; },
    });
    expect(calls).toHaveLength(2);
    expect(blindCalls).toBe(2);
    expect(calls[1]!.resumeId).toBe('conv-bf-1');
    expect(calls[1]!.prompt).toContain('Upheld negative input bug');
    expect(calls[1]!.prompt).not.toContain('Rejected bogus finding');
    expect(res.canMerge).toBe(true);
    expect(res.blindFixAttempts).toBe(1);
    expect(res.autoMerge?.status).toBe('merged');
    const latestHead = await runGit(res.worktreePath, ['rev-parse', 'HEAD']);
    expect(acceptedSha).toBe(latestHead);
    expect(res.verification.gateReceipt?.candidateSha).toBe(latestHead);
    expect(fs.readFileSync(path.join(repo, getForgeLogRelPath(slug)), 'utf8')).toContain('role=forge-blind-fix');
    expect(readLedgerEntries(repo).some((e): e is UsageLedgerEntry => e.kind === 'usage' && e.slug === slug && e.role === 'run-fix' && e.rework)).toBe(true);
  });

  it('retries up to maxBlindFixes=2 and succeeds on second follow-up blind', async () => {
    const { repo, config } = await createTempGitRepo();
    const slug = 'blind-fix-multi';
    writeCalcSpec(repo, slug);
    let sCalls = 0, bCalls = 0;
    const res = await runForgeTask({
      repoRoot: repo, slug, config, runBlind: true, maxReviewFixes: 2,
      surgeonFn: async (req) => {
        sCalls += 1;
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), `export function square(n: number): number { return n * n; } // v${sCalls}\n`);
        return { summary: `turn-${sCalls}`, filesTouched: ['src/calc.ts'], conversationId: 'conv-m' };
      },
      blindFn: async () => (++bCalls < 3 ? mkBlindTrial(slug, { withConsensus: true }) : mkBlindTrial(slug, { canMerge: true })),
    });
    expect([sCalls, bCalls, res.blindFixAttempts, res.canMerge]).toEqual([3, 3, 2, true]);
  });

  it('stops blind auto-fix safely across maxBlindFixes, no-op, verify-fail, policy, triage, and empty-findings guards', async () => {
    const { repo, config } = await createTempGitRepo();
    const cases = [
      { slug: 'bf-g-param0', maxReviewFixes: 0, cfgMax: undefined, quick: false, noWriteGuard: false, mode: 'normal' as const, phase: undefined, vOk: true },
      { slug: 'bf-g-cfg0', maxReviewFixes: undefined, cfgMax: 0, quick: false, noWriteGuard: false, mode: 'normal' as const, phase: undefined, vOk: true },
      { slug: 'bf-g-noop', maxReviewFixes: 1, cfgMax: undefined, quick: false, noWriteGuard: false, mode: 'noop' as const, phase: 'REVIEW_ACTION_NEEDED' as const, vOk: true },
      { slug: 'bf-g-noop-nwg', maxReviewFixes: 1, cfgMax: undefined, quick: false, noWriteGuard: true, mode: 'noop' as const, phase: 'REVIEW_ACTION_NEEDED' as const, vOk: true },
      { slug: 'bf-g-vfail', maxReviewFixes: 1, cfgMax: undefined, quick: false, noWriteGuard: false, mode: 'break-verify' as const, phase: 'VERIFY_FAILED' as const, vOk: false },
      { slug: 'bf-g-policy', maxReviewFixes: 1, cfgMax: undefined, quick: false, noWriteGuard: false, mode: 'violate-scope' as const, phase: 'VERIFY_FAILED' as const, vOk: false },
      { slug: 'bf-g-triage', maxReviewFixes: 1, cfgMax: undefined, quick: true, noWriteGuard: false, mode: 'normal' as const, phase: undefined, vOk: true },
      { slug: 'bf-g-nofb', maxReviewFixes: 1, cfgMax: undefined, quick: false, noWriteGuard: false, mode: 'empty-findings' as const, phase: undefined, vOk: true },
    ];
    for (const c of cases) {
      writeCalcSpec(repo, c.slug);
      const effCfg: CrucibleConfig = c.cfgMax !== undefined ? { ...config, run: { ...config.run, maxReviewFixes: c.cfgMax } } : config;
      let sCalls = 0, bCalls = 0;
      const res = await runForgeTask({
        repoRoot: repo, slug: c.slug, config: effCfg, runBlind: true, quick: c.quick,
        ...(c.noWriteGuard ? { noWriteGuard: true } : {}), ...(c.maxReviewFixes !== undefined ? { maxReviewFixes: c.maxReviewFixes } : {}),
        surgeonFn: async (req) => {
          sCalls += 1;
          if (sCalls === 1) fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export function square(n: number): number { return n * n; }\n');
          else if (c.mode === 'break-verify') fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export function square(n: number): number { return n + 1; }\n');
          else if (c.mode === 'violate-scope') fs.writeFileSync(path.join(req.worktreePath, 'src', 'out-of-scope.ts'), 'export const BAD = 1;\n');
          return { summary: `turn-${sCalls}`, filesTouched: ['src/calc.ts'], conversationId: 'conv-g', ...(c.mode === 'noop' ? { usage: { inputTokens: 50, cachedInputTokens: 0, outputTokens: 10 } } : {}) };
        },
        blindFn: async () => (++bCalls, mkBlindTrial(c.slug, { withConsensus: c.mode !== 'empty-findings', emptyFindings: c.mode === 'empty-findings' })),
      });
      expect([bCalls, res.blindFixAttempts, res.canMerge, res.verification.passed]).toEqual([1, 0, false, c.vOk]);
      expect(sCalls).toBe(c.mode === 'noop' || c.mode === 'break-verify' || c.mode === 'violate-scope' ? 2 : 1);
      if (c.phase) expect(readTaskStatus(repo, c.slug)?.phase).toBe(c.phase);
      if (c.mode === 'noop') {
        expect(readTaskStatus(repo, c.slug)?.verifiedSha).toBe(c.noWriteGuard ? null : await runGit(res.worktreePath, ['rev-parse', 'HEAD']));
        const fixEntry = readLedgerEntries(repo).filter((e): e is UsageLedgerEntry => e.kind === 'usage' && e.slug === c.slug && e.role === 'run-fix');
        expect(fixEntry).toHaveLength(1);
        expect(fixEntry[0]!.exitReason).toBe('completed');
        expect(fixEntry[0]!.verifySteps).toBeUndefined();
      }
      if (c.mode === 'break-verify' || c.mode === 'violate-scope') expect(res.oracleIntegrity).toBeNull();
      if (c.mode === 'violate-scope') expect(res.verification.steps.some((s) => !s.passed && s.step === 'spec-write-guard')).toBe(true);
    }
  });

  it('halts blind auto-fix immediately (zero forge-blind-fix turns) on harness payload/truncation failures', async () => {
    const { repo, config } = await createTempGitRepo();
    const cases = [
      {
        slug: 'bf-halt-preflight',
        makeTrial: (slug: string): TrialRecord => ({
          ...mkBlindTrial(slug, { withConsensus: false, emptyFindings: true }),
          evaluatorResults: [{
            evaluatorId: 'antigravity', label: 'Agy', provider: 'agy', model: 'm', effort: 'xhigh',
            required: true, quotaExempt: false, status: 'ERROR', durationMs: 1, observedModel: null,
            quotaReason: null, errorMessage: 'AUDIT_PAYLOAD_TOO_LARGE: agy prompt (220000 bytes) exceeds transport ceiling (180000 bytes).',
            audit: null, blackbox: null,
          }],
        }),
        expectedCode: 'AUDIT_PAYLOAD_TOO_LARGE',
      },
      {
        slug: 'bf-halt-downstream',
        makeTrial: (slug: string): TrialRecord => ({
          ...mkBlindTrial(slug, { withConsensus: false, emptyFindings: false }),
          evaluatorResults: [{
            evaluatorId: 'antigravity', label: 'Agy', provider: 'agy', model: 'm', effort: 'xhigh',
            required: true, quotaExempt: false, status: 'COMPLETED', durationMs: 1, observedModel: 'm',
            quotaReason: null, errorMessage: null,
            audit: {
              recommendation: 'FIX', conceptualIntegrityScore: 6,
              summary: 'Evaluation payload truncated (<truncated 1120160 bytes>).',
              discardRationale: '',
              findings: [{ id: 'F-001', severity: 4, category: 'spec-mismatch', filePath: 'src/calc.ts', summary: 'Truncated', action: 'Split' }],
            },
            blackbox: null,
          }],
        }),
        expectedCode: 'DOWNSTREAM_TRUNCATED',
      },
      {
        slug: 'bf-halt-diff-trunc',
        makeTrial: (slug: string): TrialRecord => ({
          ...mkBlindTrial(slug, { withConsensus: false, emptyFindings: false }),
          bundleTruncated: true,
          requiredDiffTruncated: true,
        }),
        expectedCode: 'REQUIRED_DIFF_TRUNCATED',
      },
    ];
    for (const c of cases) {
      writeCalcSpec(repo, c.slug);
      let sCalls = 0, bCalls = 0;
      const res = await runForgeTask({
        repoRoot: repo, slug: c.slug, config: { ...config, run: { ...config.run, maxReviewFixes: 2 } }, runBlind: true,
        surgeonFn: async (req) => {
          sCalls += 1;
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export function square(n: number): number { return n * n; }\n');
          return { summary: `turn-${sCalls}`, filesTouched: ['src/calc.ts'], conversationId: 'conv-halt' };
        },
        blindFn: async () => (++bCalls, c.makeTrial(c.slug)),
      });
      expect(sCalls, c.slug).toBe(1);
      expect(bCalls, c.slug).toBe(1);
      expect(res.blindFixAttempts, c.slug).toBe(0);
      expect(res.canMerge, c.slug).toBe(false);
      expect(res.nonRetryableHarnessFailure?.code, c.slug).toBe(c.expectedCode);
      expect(readTaskStatus(repo, c.slug)?.phase, c.slug).toBe('REVIEW_ACTION_NEEDED');
    }
  });

  it.each([
    { name: 'PASS refreshes gateReceipt and oracleIntegrity', slug: 'bf-e2e-pass', postE2ePass: true },
    { name: 'FAIL halts before re-blind and clears oracleIntegrity', slug: 'bf-e2e-fail', postE2ePass: false },
    { name: 'UNAVAILABLE blocks merge without raising effort', slug: 'bf-e2e-unavailable', postE2ePass: false, unavailable: true },
  ])('re-runs required E2E after blind-fix commit: $name', async ({ slug, postE2ePass, unavailable = false }) => {
    const { repo, config } = await createTempGitRepo();
    writeCalcSpec(repo, slug);
    fs.writeFileSync(path.join(repo, 'e2e-check.mjs'), `import * as fs from 'node:fs'; const s = process.env.CRUCIBLE_E2E_SLUG; fs.mkdirSync(\`.crucible-runtime/e2e/\${s}\`, { recursive: true }); fs.writeFileSync(\`.crucible-runtime/e2e/\${s}/result.json\`, JSON.stringify({ step: fs.existsSync('tests/review-fix-extra.test.ts') ? 'post' : 'init' }));\n`);
    if (unavailable) fs.appendFileSync(path.join(repo, 'e2e-check.mjs'),
      "if (fs.existsSync('tests/blind-fix-extra.test.ts')) { console.error('captureStatus=unavailable'); process.exitCode = 1; }\n");
    await runGit(repo, ['add', 'e2e-check.mjs']);
    await runGit(repo, ['commit', '-m', 'add e2e script']);
    const e2eConfig: CrucibleConfig = { ...config, e2e: { enabled: true, command: 'node e2e-check.mjs', evidenceGlobs: ['.crucible-runtime/e2e/${slug}/**'], maxFixes: 0 } };
    let sCalls = 0, bCalls = 0, e2eCalls = 0;
    const res = await runForgeTask({
      repoRoot: repo, slug, config: e2eConfig, runBlind: true,
      surgeonFn: async (req) => {
        sCalls += 1;
        if (sCalls === 1) fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export function square(n: number): number { return n * n; }\n');
        else {
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export function square(n: number): number { const v = Math.abs(n); return v * v; }\n');
          fs.writeFileSync(path.join(req.worktreePath, 'tests', 'blind-fix-extra.test.ts'), 'import { expect, it } from "vitest";\nit.skip("deferred check", () => expect(true).toBe(true));\n');
        }
        return { summary: `turn-${sCalls}`, filesTouched: ['src/calc.ts'], conversationId: 'conv-e2e-bf' };
      },
      e2eEvaluatorFn: async () => ({
        parsedJson: ++e2eCalls === 1 || postE2ePass
          ? { verdict: 'PASS', summary: 'ok', checkedScenarios: ['calc'], missingScenarios: [], findings: [] }
          : { verdict: 'FAIL', summary: 'post-fix regression', checkedScenarios: [], missingScenarios: [], findings: [{ id: 'E1', severity: 4, category: 'functional-defect', evidencePath: `evidence/.crucible-runtime/e2e/${slug}/result.json`, summary: 'Post-fix E2E broken', action: 'Fix regression' }] },
        observedModel: 'gemini-4-carbon-high',
      }),
      blindFn: async () => (++bCalls === 1 ? mkBlindTrial(slug, { withConsensus: true }) : mkBlindTrial(slug, { canMerge: true })),
    });
    expect([sCalls, e2eCalls, res.verification.gateReceipt?.candidateSha]).toEqual([2, unavailable ? 1 : 2, await runGit(res.worktreePath, ['rev-parse', 'HEAD'])]);
    expect(readTaskStatus(repo, slug)?.effortExcludedFailures ?? 0).toBe(unavailable ? 1 : 0);
    if (unavailable) expect(res.verification.steps.find(s => s.step === 'e2e-deterministic')?.detail).toContain('UNAVAILABLE');
    if (postE2ePass) {
      expect([bCalls, res.blindFixAttempts, res.canMerge, res.e2e?.passed, res.verification.gateReceipt?.e2eStatus, res.oracleIntegrity?.triggered]).toEqual([2, 1, true, true, 'passed', true]);
    } else {
      expect([bCalls, res.blindFixAttempts, res.canMerge, res.e2e?.passed, res.verification.passed, res.verification.gateReceipt?.e2eStatus, res.oracleIntegrity, readTaskStatus(repo, slug)?.phase]).toEqual([1, 0, false, false, false, 'failed', null, 'VERIFY_FAILED']);
    }
  });

  it('cleans up task overview before rethrowing ForgeCircuitBreakerError during forge-blind-fix', async () => {
    const { repo, config } = await createTempGitRepo();
    const slug = 'bf-breaker';
    writeCalcSpec(repo, slug);
    let sCalls = 0;
    await expect(runForgeTask({
      repoRoot: repo, slug, config, runBlind: true,
      surgeonFn: async (req) => {
        if (++sCalls === 1) {
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export function square(n: number): number { return n * n; }\n');
          return { summary: 'init', filesTouched: ['src/calc.ts'], conversationId: 'conv-brk', usage: { inputTokens: 80, cachedInputTokens: 0, outputTokens: 10 } };
        }
        throw new ForgeCircuitBreakerError(slug, 2, 2);
      },
      blindFn: async () => mkBlindTrial(slug, { withConsensus: true }),
    })).rejects.toBeInstanceOf(ForgeCircuitBreakerError);
    const status = readTaskStatus(repo, slug);
    expect([status?.phase, status?.lastExitReason]).toEqual(['REVIEW_ACTION_NEEDED', 'breaker']);
    expect(withStateDb(repo, (db) => db.listTaskEvents({ slug })).some((e) => e.eventType === 'blind_fix_failed')).toBe(true);
  });

  it('rejects invalid maxBlindFixes values', async () => {
    await expect(runForgeTask({ repoRoot: REPO_ROOT, slug: 'bf-invalid', config: DEFAULT_CONFIG, maxReviewFixes: -1 })).rejects.toThrow(/non-negative integer/);
    await expect(runForgeTask({ repoRoot: REPO_ROOT, slug: 'bf-invalid', config: DEFAULT_CONFIG, maxReviewFixes: 1.5 })).rejects.toThrow(/non-negative integer/);
  });

  it('auto-resumes REVIEW_ACTION_NEEDED with persisted blocking findings and skips non-matching or passing trials', async () => {
    const { repo, config } = await createTempGitRepo();
    const slug = 'bf-resume-inject';
    writeCalcSpec(repo, slug);
    const { worktreePath } = await startWorktree({ repoRoot: repo, slug, config });
    const baseSha = await runGit(worktreePath, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(worktreePath, 'src', 'calc.ts'), 'export function square(n: number): number { return n * n; }\n');
    await runGit(worktreePath, ['add', 'src/calc.ts']);
    await runGit(worktreePath, ['commit', '-m', 'feat(bf-resume-inject): initial']);
    const candSha = await runGit(worktreePath, ['rev-parse', 'HEAD']);

    const blockingTrial: TrialRecord = {
      ...mkBlindTrial(slug, { withConsensus: true }),
      baseCommitSha: baseSha,
      candidateCommitSha: candSha,
    };
    writeTrialRecord(repo, blockingTrial, config.minBlockingSeverity, config);
    writeTaskStatus(repo, {
      slug,
      phase: 'REVIEW_ACTION_NEEDED',
      baseRef: 'main',
      initialHeadSha: baseSha,
      headSha: candSha,
      verifiedSha: candSha,
      verifyPassed: true,
      verifyAttempts: 0,
      lastConversationId: null,
      note: 'Blind: FIX',
      startedAt: '2026-12-22T00:00:00Z',
      updatedAt: '2026-12-22T00:00:00Z',
    });

    const prompts: string[] = [];
    await runForgeTask({
      repoRoot: repo, slug, config, maxFixes: 0, runBlind: false,
      surgeonFn: async (req) => {
        prompts.push(req.prompt);
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export function square(n: number): number { const v = Math.abs(n); return v * v; }\n');
        return { summary: 'fixed on resume', filesTouched: ['src/calc.ts'], conversationId: 'conv-ri-1' };
      },
    });
    expect(prompts[0]).toContain('RESUME NOTICE (BLIND REVIEW BLOCKED)');
    expect(prompts[0]).toContain('## Blocking Blind Review Findings');
    expect(prompts[0]).toContain('Upheld negative input bug');
    expect(prompts[0]).not.toContain('Rejected bogus finding');
    const forgeLog = fs.readFileSync(path.join(repo, getForgeLogRelPath(slug)), 'utf8');
    expect(forgeLog).toContain(`[resume] injecting blocking blind review findings (candidate=${candSha.slice(0, 7)}`);

    // Passing trial and non-ancestor candidate SHA must NOT inject findings on explicit resume
    for (const caseCfg of [
      { label: 'passing trial', trial: { ...mkBlindTrial(slug, { canMerge: true }), baseCommitSha: baseSha, candidateCommitSha: await runGit(worktreePath, ['rev-parse', 'HEAD']) } },
      { label: 'non-ancestor sha', trial: { ...mkBlindTrial(slug, { withConsensus: true }), baseCommitSha: baseSha, candidateCommitSha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' } },
    ]) {
      const curSha = await runGit(worktreePath, ['rev-parse', 'HEAD']);
      writeTrialRecord(repo, caseCfg.trial, config.minBlockingSeverity, config);
      writeTaskStatus(repo, {
        slug,
        phase: 'REVIEW_ACTION_NEEDED',
        baseRef: 'main',
        initialHeadSha: baseSha,
        headSha: curSha,
        verifiedSha: curSha,
        verifyPassed: true,
        verifyAttempts: 0,
        lastConversationId: null,
        resumeCount: 0,
        note: caseCfg.label,
        startedAt: '2026-12-22T00:00:00Z',
        updatedAt: '2026-12-22T00:00:00Z',
      });
      const nextPrompts: string[] = [];
      await runForgeTask({
        repoRoot: repo, slug, config, resume: true, maxFixes: 0, runBlind: false,
        surgeonFn: async (req) => {
          nextPrompts.push(req.prompt);
          return { summary: 'noop', filesTouched: [], conversationId: 'conv-ri-2' };
        },
      });
      expect(nextPrompts[0], caseCfg.label).not.toContain('## Blocking Blind Review Findings');
      expect(nextPrompts[0], caseCfg.label).not.toContain('RESUME NOTICE (BLIND REVIEW BLOCKED)');
    }
  });

  it('injects CRUCIBLE.md guidance on fresh forge turns and timeout auto-resume, omits blank opt-out, and skips re-injection on resumed turns', async () => {
    const { repo, config } = await createTempGitRepo();

    // Absent -> compact fallback on fresh turn
    writeCalcSpec(repo, 'guide-fallback');
    const fallbackPrompts: string[] = [];
    await runForgeTask({
      repoRoot: repo, slug: 'guide-fallback', config, maxFixes: 0,
      surgeonFn: async (req) => {
        fallbackPrompts.push(req.prompt);
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export function square(n: number): number { return n * n; }\n');
        return { summary: 'ok', filesTouched: ['src/calc.ts'], conversationId: 'conv-fb' };
      },
    });
    expect(fallbackPrompts[0]).toContain('## Crucible Operating Doctrine (Built-in Default)');

    // Present -> file content on fresh turn and timeout auto-resume
    fs.writeFileSync(path.join(repo, CRUCIBLE_DOC_FILE_NAME), '# Forge Doctrine\nMinimal changes only.\n', 'utf8');
    writeCalcSpec(repo, 'guide-file');
    const filePrompts: string[] = [];
    let call = 0;
    await runForgeTask({
      repoRoot: repo, slug: 'guide-file', config, maxFixes: 1,
      surgeonFn: async (req) => {
        filePrompts.push(req.prompt);
        call += 1;
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export function square(n: number): number { return n * n; }\n');
        if (call === 1) {
          throw new ProcessRunError('Process timed out after 1000ms: agy', { isTimeout: true });
        }
        return { summary: 'resumed', filesTouched: ['src/calc.ts'], conversationId: 'conv-f2' };
      },
    });
    expect(filePrompts[0]).toContain('## Crucible Operating Doctrine (CRUCIBLE.md)');
    expect(filePrompts[0]).toContain('# Forge Doctrine');
    expect(filePrompts[1]).toContain('## Crucible Operating Doctrine (CRUCIBLE.md)');

    // Blank -> explicit opt-out
    fs.writeFileSync(path.join(repo, CRUCIBLE_DOC_FILE_NAME), '  \n\t ', 'utf8');
    writeCalcSpec(repo, 'guide-blank');
    const blankPrompts: string[] = [];
    await runForgeTask({
      repoRoot: repo, slug: 'guide-blank', config, maxFixes: 0,
      surgeonFn: async (req) => {
        blankPrompts.push(req.prompt);
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export function square(n: number): number { return n * n; }\n');
        return { summary: 'ok', filesTouched: ['src/calc.ts'], conversationId: 'conv-blank' };
      },
    });
    expect(blankPrompts[0]).not.toContain('Crucible Operating Doctrine');
  });

  it('invalidates stale verification evidence on forge-blind-fix exceptions and post-fix throws, with paired recovery', async () => {
    const { repo, config } = await createTempGitRepo();
    const slug = 'bf-exc-inv';
    writeCalcSpec(repo, slug);
    let blindCalls = 0;
    const blockingBlind = async (p: Parameters<typeof runBlindTrial>[0]): Promise<TrialRecord> => {
      blindCalls += 1;
      const head = await runGit(path.join(p.repoRoot, '.crucible-runtime', 'worktrees', p.slug), ['rev-parse', 'HEAD']);
      const base = await runGit(p.repoRoot, ['rev-parse', 'main']);
      return {
        schemaVersion: 'crucible-task-review-v1',
        slug: p.slug,
        specPath: `specs/${p.slug}.md`,
        baseRef: 'main',
        baseCommitSha: base,
        candidateCommitSha: head,
        mergedCommitSha: null,
        mode: 'audit',
        deterministicPassed: true,
        overallRecommendation: blindCalls === 1 ? 'FIX' : 'APPROVE',
        canMerge: blindCalls > 1,
        postMergeRegression: false,
        pendingEvaluators: [],
        evaluatorResults: [{
          evaluatorId: 'antigravity',
          label: 'Agy',
          provider: 'agy',
          model: 'm',
          effort: 'high',
          required: true,
          quotaExempt: false,
          status: 'COMPLETED',
          durationMs: 1,
          observedModel: 'm',
          quotaReason: null,
          errorMessage: null,
          blackbox: null,
          audit: {
            recommendation: blindCalls === 1 ? 'FIX' : 'APPROVE',
            conceptualIntegrityScore: blindCalls === 1 ? 6 : 9,
            summary: 's',
            discardRationale: null,
            findings: blindCalls === 1
              ? [{ id: 'F1', severity: 4, category: 'edge-case', filePath: 'src/calc.ts', summary: 'Fix edge', action: 'Handle neg' }]
              : [],
          },
        }],
        createdAt: '2026-12-23T00:00:00Z',
        updatedAt: '2026-12-23T00:00:00Z',
      };
    };

    // 1. forge-blind-fix commits new HEAD then throws ordinary error -> invalidated receipt/status
    let turn = 0;
    const errRes = await runForgeTask({
      repoRoot: repo, slug, config, runBlind: true, maxReviewFixes: 1, blindFn: blockingBlind,
      surgeonFn: async (req) => {
        turn += 1;
        if (turn === 1) {
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export function square(n: number): number { return n * n; }\n');
          return { summary: 'init', filesTouched: ['src/calc.ts'], conversationId: 'c1' };
        }
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export function square(n: number): number { return n * n + 0; }\n');
        await runGit(req.worktreePath, ['add', 'src/calc.ts']);
        await runGit(req.worktreePath, ['commit', '-m', 'partial fix']);
        throw new Error('surgeon crash after commit');
      },
    });
    const movedHead = await runGit(errRes.worktreePath, ['rev-parse', 'HEAD']);
    expect(errRes.canMerge).toBe(false);
    expect(errRes.verification.passed).toBe(false);
    expect(errRes.verification.gateReceipt).toBeUndefined();
    expect(errRes.verification.contractHash).toBeUndefined();
    expect(errRes.e2e).toBeNull();
    expect(errRes.oracleIntegrity).toBeNull();
    const stErr = readTaskStatus(repo, slug)!;
    expect(stErr.phase).toBe('REVIEW_ACTION_NEEDED');
    expect(stErr.headSha).toBe(movedHead);
    expect(stErr.verifiedSha).toBeNull();
    expect(stErr.verifyPassed).toBe(false);
    expect(stErr.verification?.gateReceipt).toBeUndefined();

    // 2. Paired recovery: clean resume + passing blind produces fresh receipt and VERIFIED_READY + canAccept
    const recRes = await runForgeTask({
      repoRoot: repo, slug, config, resume: true, runBlind: true, maxReviewFixes: 0, blindFn: blockingBlind,
      surgeonFn: async () => ({ summary: 'ready', filesTouched: [], conversationId: 'c2' }),
    });
    expect(recRes.canMerge).toBe(true);
    expect(recRes.trial?.canMerge).toBe(true);
    expect(recRes.verification.gateReceipt?.candidateSha).toBe(movedHead);
    expect(readTaskStatus(repo, slug)?.phase).toBe('VERIFIED_READY');
    expect(readTaskStatus(repo, slug)?.verifiedSha).toBe(movedHead);
    expect(readTaskStatus(repo, slug)?.verifyPassed).toBe(true);

    // 3. Synchronous throw in runGitFn during HEAD probe after ForgeCircuitBreakerError still persists REVIEW_ACTION_NEEDED
    const cbSlug = 'bf-exc-sync-probe';
    writeCalcSpec(repo, cbSlug);
    blindCalls = 0;
    let cbTurn = 0;
    await expect(runForgeTask({
      repoRoot: repo, slug: cbSlug, config, runBlind: true, maxReviewFixes: 1, blindFn: blockingBlind,
      runGitFn: () => { throw new Error('sync rev-parse boom'); },
      surgeonFn: async (req) => {
        cbTurn += 1;
        if (cbTurn === 1) {
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export function square(n: number): number { return n * n; }\n');
          return { summary: 'init', filesTouched: ['src/calc.ts'], conversationId: 'cb1' };
        }
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export function square(n: number): number { return Math.abs(n) * Math.abs(n); }\n');
        await runGit(req.worktreePath, ['add', 'src/calc.ts']);
        await runGit(req.worktreePath, ['commit', '-m', 'cb commit']);
        throw new ForgeCircuitBreakerError(cbSlug, 2, 2);
      },
    })).rejects.toBeInstanceOf(ForgeCircuitBreakerError);
    const stCb = readTaskStatus(repo, cbSlug)!;
    expect(stCb.phase).toBe('REVIEW_ACTION_NEEDED');
    expect(stCb.headSha).toBeNull();
    expect(stCb.verifiedSha).toBeNull();
    expect(stCb.verifyPassed).toBe(false);
    expect(stCb.verification?.gateReceipt).toBeUndefined();

    // 4. Unchanged HEAD on blind-fix throw preserves preFixSha verification without blind-fix-invalidated
    const sameSlug = 'bf-exc-same-head';
    writeCalcSpec(repo, sameSlug);
    blindCalls = 0;
    let sameTurn = 0;
    await runForgeTask({
      repoRoot: repo, slug: sameSlug, config, runBlind: true, maxReviewFixes: 1, blindFn: blockingBlind,
      surgeonFn: async (req) => {
        sameTurn += 1;
        if (sameTurn === 1) {
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export function square(n: number): number { return n * n; }\n');
          return { summary: 'init', filesTouched: ['src/calc.ts'], conversationId: 's1' };
        }
        throw new Error('fail before edit');
      },
    });
    const stSame = readTaskStatus(repo, sameSlug)!;
    expect(stSame.phase).toBe('REVIEW_ACTION_NEEDED');
    expect(stSame.verification?.steps.some((s) => s.step === 'blind-fix-invalidated')).toBe(false);

    // 5. Post-fix E2E exception after HEAD advances transitions out of WORKER_RUNNING to VERIFY_FAILED
    const e2eSlug = 'bf-exc-postfix-e2e';
    writeCalcSpec(repo, e2eSlug);
    const e2eCfg: CrucibleConfig = { ...config, e2e: { enabled: true, whenChanged: ['src/calc.ts'], evidenceGlobs: ['e2e-out/**'] } };
    blindCalls = 0;
    let e2eTurn = 0;
    let e2eCalls = 0;
    await expect(runForgeTask({
      repoRoot: repo, slug: e2eSlug, config: e2eCfg, runBlind: true, maxReviewFixes: 1, blindFn: blockingBlind,
      e2eEvaluatorFn: async () => {
        e2eCalls += 1;
        if (e2eCalls === 2) throw new Error('post-fix e2e boom');
        return {
          observedModel: 'm',
          parsedJson: { verdict: 'PASS', summary: 'ok', checkedScenarios: ['calc'], missingScenarios: [], findings: [] },
        };
      },
      surgeonFn: async (req) => {
        e2eTurn += 1;
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), `export function square(n: number): number { return ${e2eTurn === 1 ? 'n * n' : 'Math.abs(n) * Math.abs(n)'}; }\n`);
        fs.mkdirSync(path.join(req.worktreePath, 'e2e-out'), { recursive: true });
        fs.writeFileSync(path.join(req.worktreePath, 'e2e-out', 'ev.json'), JSON.stringify({ turn: e2eTurn }));
        return { summary: `turn ${e2eTurn}`, filesTouched: ['src/calc.ts'], conversationId: `e${e2eTurn}` };
      },
    })).rejects.toThrow(/post-fix e2e boom/);
    const stPost = readTaskStatus(repo, e2eSlug)!;
    expect(stPost.phase).toBe('VERIFY_FAILED');
    expect(stPost.verifyPassed).toBe(false);
    expect(stPost.verifiedSha).toBeNull();
    expect(stPost.verifyAttempts).toBeGreaterThanOrEqual(1);
    expect(stPost.verification?.gateReceipt).toBeUndefined();
  });

  it('does not emit a bogus review non-convergence ProductQualityAlert when deterministic verification failed', async () => {
    const { repo, config: baseConfig } = await createTempGitRepo();
    const slug = 'verify-fail-no-alert';
    writeCalcSpec(repo, slug);
    fs.mkdirSync(path.join(repo, 'docs', 'ontology'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'ESSENTIAL.md'), '# Essential\nTest.\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'docs', 'ontology', 'core.md'), '# Ontology: Core\n- **Status:** active\n- **AppliesTo:** src/**\n## Responsibility\nCore\n', 'utf8');
    const { issueOrReviseWorkOrder } = await import('../../../src/governance/protocol/protocol-ledger.js');
    issueOrReviseWorkOrder(repo, {
      id: slug,
      title: slug,
      purpose: 'Ensure no bogus review alert on verify fail.',
      acceptanceCriteria: ['No bogus alert.'],
      domainIds: ['core'],
    });
    const config: CrucibleConfig = {
      ...baseConfig,
      evaluators: [{ id: 'ev-1', label: 'E1', provider: 'agy', model: 'm', effort: 'low', required: true, quotaExempt: false }],
      run: { ...baseConfig.run, maxReviewFixes: 0 },
    };
    const res = await runForgeTask({
      repoRoot: repo,
      slug,
      config,
      runBlind: true,
      maxFixes: 0,
      maxReviewFixes: 0,
      surgeonFn: async (req) => {
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export function square(n: number): number { return n + 999; }\n');
        return { summary: 'broken impl', filesTouched: ['src/calc.ts'], conversationId: 'vf1' };
      },
      blindFn: async () => ({
        schemaVersion: 'crucible-task-review-v1',
        slug,
        specPath: `specs/${slug}.md`,
        baseRef: 'main',
        baseCommitSha: '0000000000000000000000000000000000000000',
        candidateCommitSha: '0000000000000000000000000000000000000001',
        mergedCommitSha: null,
        mode: 'audit',
        deterministicPassed: false,
        canMerge: false,
        overallRecommendation: 'APPROVE',
        roundCount: 1,
        bundleTruncated: false,
        omittedFiles: [],
        pendingEvaluators: [],
        postMergeRegression: false,
        evaluatorResults: [],
        createdAt: '2026-12-24T00:00:00Z',
        updatedAt: '2026-12-24T00:00:00Z',
      }),
    });
    expect(res.verification.passed).toBe(false);
    const alerts = withStateDb(repo, (db) =>
      db.listProtocolMessages({ kind: 'product_quality_alert', workOrderId: slug, status: 'OPEN' }),
    );
    expect(alerts.length).toBe(0);
  });

  it('invalidateVerificationForHead preserves testHygiene and structuralRatchet fields', async () => {
    const { invalidateVerificationForHead } = await import('../../../src/execution/forge/forge-blind-fix-state.js');
    const baseVr = {
      targetDir: '.',
      passed: true,
      productionFiles: 1,
      productionLines: 10,
      maxProductionLines: 0,
      steps: [],
      testHygiene: { mode: 'advisory' as const, passed: true, filesChecked: 1, findings: [] },
      structuralRatchet: { mode: 'advisory' as const, passed: true, baselineCreated: false, newCycles: [], hubGrowthViolations: [] },
    };
    const inv = invalidateVerificationForHead(baseVr as unknown as Parameters<typeof invalidateVerificationForHead>[0], 'head moved');
    expect(inv.passed).toBe(false);
    expect(inv.testHygiene).toEqual(baseVr.testHygiene);
    expect(inv.structuralRatchet).toEqual(baseVr.structuralRatchet);
    expect((inv as unknown as Record<string, unknown>)['testQuality']).toBeUndefined();
    expect((inv as unknown as Record<string, unknown>)['structureChecks']).toBeUndefined();
  });
});
