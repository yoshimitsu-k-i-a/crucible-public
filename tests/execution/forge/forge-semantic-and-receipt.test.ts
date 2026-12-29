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
  shouldInferWorkOrderFocus,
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

describe('semantic-contract forge integration & GateReceipt compatibility', () => {
  it('refocuses a revised WorkOrder only on a fresh, changed-contract retry without Scout or explicit focus', () => {
    const retry = { adaptiveSkippedScout: true, generatedOrder: true, spec: '# Freesound検索',
      isResume: true, revisedOrder: true, contractChanged: true, reuseConversation: false };
    expect(shouldInferWorkOrderFocus(retry)).toBe(true);
    expect(shouldInferWorkOrderFocus({ ...retry, isResume: false, revisedOrder: false, contractChanged: false })).toBe(true);
    for (const override of [{ reuseConversation: true }, { revisedOrder: false }, { contractChanged: false },
      { generatedOrder: false }, { adaptiveSkippedScout: false }, { spec: '# Freesound検索\n## Context Focus' }]) {
      expect(shouldInferWorkOrderFocus({ ...retry, ...override })).toBe(false);
    }
  });

  const expectedHashes = {
    baseSha: 'base123',
    candidateSha: 'cand456',
    contractHash: 'contract789',
    verifyConfigHash: 'vcfg000',
    surfaceHash: 'surf111',
  };

  it.each<{
    name: string;
    e2eStatus?: GateReceiptE2eStatus;
    expectedE2eStatus?: GateReceiptE2eStatus;
    receiptStatus?: GateReceiptSemanticContractStatus;
    expectedStatus?: GateReceiptSemanticContractStatus;
    omitSemanticStatus?: boolean;
    wantOk: boolean;
    reasonPattern?: RegExp;
  }>([
    { name: 'omitted semanticContractStatus normalized to not-required on buildGateReceipt', wantOk: true },
    { name: 'legacy receipt missing semanticContractStatus rejected', omitSemanticStatus: true, wantOk: false, reasonPattern: /legacy gate receipt missing semanticContractStatus/ },
    { name: 'not-required accepted', receiptStatus: 'not-required', expectedStatus: 'not-required', wantOk: true },
    { name: 'passed accepted', receiptStatus: 'passed', expectedStatus: 'passed', wantOk: true },
    { name: 'passed rejected when expected not-required', receiptStatus: 'passed', expectedStatus: 'not-required', wantOk: false, reasonPattern: /semanticContractStatus mismatch/ },
    { name: 'semantic failed always rejected', receiptStatus: 'failed', wantOk: false, reasonPattern: /Semantic contract verification failed/ },
    { name: 'semantic pending rejected', receiptStatus: 'pending', wantOk: false, reasonPattern: /Semantic contract verification pending/ },
    { name: 'e2e pending rejected', e2eStatus: 'pending', wantOk: false, reasonPattern: /Layer-2 E2E verification pending/ },
    { name: 'e2e mismatch rejected', e2eStatus: 'not-required', expectedE2eStatus: 'passed', wantOk: false, reasonPattern: /e2eStatus mismatch/ },
    { name: 'invalid status rejected', receiptStatus: 'bogus' as GateReceiptSemanticContractStatus, wantOk: false, reasonPattern: /invalid semanticContractStatus/ },
  ])('matchesGateReceipt: $name', ({ e2eStatus, expectedE2eStatus, receiptStatus, expectedStatus, omitSemanticStatus, wantOk, reasonPattern }) => {
    const built = buildGateReceipt({
      ...expectedHashes,
      governanceApplied: true,
      writeGuardMode: 'scoped-strict',
      writeGuardEnabled: true,
      e2eStatus: e2eStatus ?? 'not-required',
      ...(receiptStatus !== undefined ? { semanticContractStatus: receiptStatus } : {}),
    });
    if (receiptStatus === undefined) expect(built.semanticContractStatus).toBe('not-required');
    const receipt: GateReceipt = omitSemanticStatus
      ? (({ semanticContractStatus: _omitted, ...rest }) => rest)(built)
      : built;

    const check = matchesGateReceipt(receipt, {
      ...expectedHashes,
      ...(expectedE2eStatus !== undefined ? { e2eStatus: expectedE2eStatus } : {}),
      ...(expectedStatus !== undefined ? { semanticContractStatus: expectedStatus } : {}),
    });
    expect(check.ok).toBe(wantOk);
    if (reasonPattern) expect(check.reason).toMatch(reasonPattern);
  });

  it('computeVerifyConfigHash normalizes defaults and invalidates on E2E or semanticContracts policy changes', () => {
    const base: CrucibleConfig = { ...structuredClone(DEFAULT_CONFIG) };
    const explicitDefaults: CrucibleConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      e2e: { enabled: false },
      semanticContracts: { enabled: true, attachMedia: 'auto', maxMediaFiles: 6, maxMediaBytes: 20 * 1024 * 1024, baselineManifestPaths: [] },
    };
    const baseHash = computeVerifyConfigHash(base);
    expect(computeVerifyConfigHash(explicitDefaults)).toBe(baseHash);

    const changedConfigs: Array<[string, CrucibleConfig]> = [
      ['e2e enabled', { ...base, e2e: { enabled: true, command: 'node -e "0"' } }],
      ['e2e requireEvidence', { ...base, e2e: { enabled: true, command: 'node -e "0"', requireEvidence: true } }],
      ['e2e whenChanged', { ...base, e2e: { enabled: true, command: 'node -e "0"', whenChanged: ['src/**'] } }],
      ['semanticContracts disabled', { ...base, semanticContracts: { enabled: false } }],
      ['semanticContracts attachMedia', { ...base, semanticContracts: { attachMedia: 'always' } }],
      ['semanticContracts baselineManifestPaths', { ...base, semanticContracts: { baselineManifestPaths: ['docs/io.json'] } }],
      ['semanticContracts evaluator', { ...base, semanticContracts: { evaluator: { provider: 'codex', model: 'm', effort: 'high' } } }],
    ];
    for (const [label, cfg] of changedConfigs) {
      expect(computeVerifyConfigHash(cfg), label).not.toBe(baseHash);
    }
    expect(computeVerifyConfigHash({ ...base, e2e: { enabled: true, command: 'node -e "0"', requireEvidence: true } }))
      .not.toBe(computeVerifyConfigHash({ ...base, e2e: { enabled: true, command: 'node -e "0"', requireEvidence: false } }));
    expect(computeVerifyConfigHash({ ...base, run: { verifyTier: 'fast' } }))
      .not.toBe(computeVerifyConfigHash({ ...base, run: { verifyTier: 'full' } }));
  });

  it('enforces unified GateReceipt policy across verifyWorktreeTask and acceptWorktree', async () => {
    const { repo, config } = await createTempGitRepo();
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    const scSpec = '# SC Policy\n\n## Semantic Contracts\n- [blocking] `SC-P` | Pure helper.\n';

    // 1. Standalone verify emits pending for required semantic contracts & accept rejects until qualified
    fs.writeFileSync(path.join(repo, 'specs', 'sc-pending.md'), scSpec);
    await runGit(repo, ['add', 'specs/sc-pending.md']);
    await runGit(repo, ['commit', '-m', 'add sc-pending spec']);
    const pendingWt = await startWorktree({ repoRoot: repo, slug: 'sc-pending', config });
    fs.writeFileSync(path.join(pendingWt.worktreePath, 'src', 'p.ts'), 'export const P = 1;\n');
    await runGit(pendingWt.worktreePath, ['add', '.']);
    await runGit(pendingWt.worktreePath, ['commit', '-m', 'feat p']);
    const pendingVerify = await verifyWorktreeTask({ repoRoot: repo, slug: 'sc-pending', config });
    expect(pendingVerify.gateReceipt?.semanticContractStatus).toBe('pending');
    expect(readTaskStatus(repo, 'sc-pending')?.phase).toBe('STARTED');
    await expect(acceptWorktree({ repoRoot: repo, slug: 'sc-pending' })).rejects.toThrow(/requalification/i);

    // 2. Persisted historical semanticContractStatus='failed' carries across Layer-1 verifyWorktreeTask and blocks acceptWorktree
    const failSlug = 'sc-persist-fail';
    fs.writeFileSync(path.join(repo, 'specs', `${failSlug}.md`), scSpec);
    await runGit(repo, ['add', `specs/${failSlug}.md`]);
    await runGit(repo, ['commit', '-m', 'add sc-persist-fail spec']);
    const failWt = await startWorktree({ repoRoot: repo, slug: failSlug, config });
    fs.writeFileSync(path.join(failWt.worktreePath, 'src', 'f.ts'), 'export const F = 1;\n');
    await runGit(failWt.worktreePath, ['add', '.']);
    await runGit(failWt.worktreePath, ['commit', '-m', 'feat f']);
    const failBaseline = await verifyWorktreeTask({ repoRoot: repo, slug: failSlug, config });
    const failReceipt = failBaseline.gateReceipt!;
    writeTaskStatus(repo, {
      ...readTaskStatus(repo, failSlug)!,
      phase: 'VERIFY_FAILED',
      verifiedSha: null,
      verifyPassed: false,
      verification: {
        ...failBaseline,
        passed: false,
        steps: [...failBaseline.steps, { step: 'semantic-contracts', passed: false, durationMs: 5, detail: 'semantic-contracts FAIL: not pure' }],
        gateReceipt: { ...failReceipt, semanticContractStatus: 'failed' },
      },
    });
    const reverifiedFail = await verifyWorktreeTask({ repoRoot: repo, slug: failSlug, config });
    expect(reverifiedFail.passed).toBe(false);
    expect(reverifiedFail.gateReceipt?.semanticContractStatus).toBe('failed');
    expect(readTaskStatus(repo, failSlug)?.phase).toBe('VERIFY_FAILED');
    await expect(acceptWorktree({ repoRoot: repo, slug: failSlug })).rejects.toThrow(/Semantic contract verification/i);

    // 3. Policy change invalidates a passed GateReceipt on both verifyWorktreeTask and acceptWorktree
    const passSlug = 'sc-policy-change';
    fs.writeFileSync(path.join(repo, 'specs', `${passSlug}.md`), scSpec);
    await runGit(repo, ['add', `specs/${passSlug}.md`]);
    await runGit(repo, ['commit', '-m', 'add sc-policy-change spec']);
    let semanticCalls = 0;
    const passRes = await runForgeTask({
      repoRoot: repo,
      slug: passSlug,
      config,
      noEvalCache: true,
      surgeonFn: async (req) => {
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'ok.ts'), 'export const OK = 1;\n');
        return { summary: 'ok', filesTouched: ['src/ok.ts'], conversationId: 'conv-spc' };
      },
      semanticContractEvaluatorFn: async () => {
        semanticCalls += 1;
        throw new Error('routine forge must not invoke semantic contracts');
      },
    });
    expect(semanticCalls).toBe(0);
    expect(passRes.canMerge).toBe(true);
    expect(passRes.verification.gateReceipt?.semanticContractStatus).toBe('passed');
    const changedCfg: CrucibleConfig = { ...config, semanticContracts: { attachMedia: 'always' } };
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(changedCfg, null, 2));
    await runGit(repo, ['add', 'crucible.config.json']);
    await runGit(repo, ['commit', '-m', 'change sc policy']);
    const afterPolicyVerify = await verifyWorktreeTask({ repoRoot: repo, slug: passSlug, config: changedCfg });
    expect(afterPolicyVerify.gateReceipt?.semanticContractStatus).toBe('pending');
    expect(readTaskStatus(repo, passSlug)?.phase).toBe('STARTED');
    await expect(acceptWorktree({ repoRoot: repo, slug: passSlug })).rejects.toThrow(/requalification|Rebased/i);

    // 4. Legacy status without gateReceipt carrying a failed semantic-contracts step is rejected without silent pass conversion
    const legacyFailStatus = readTaskStatus(repo, failSlug)!;
    const strippedVer = {
      ...legacyFailStatus.verification!,
      steps: [...legacyFailStatus.verification!.steps.filter((s) => s.step !== 'semantic-contracts'), { step: 'semantic-contracts', passed: false, durationMs: 1, detail: 'failed' }],
    };
    delete strippedVer.gateReceipt;
    writeTaskStatus(repo, { ...legacyFailStatus, verification: strippedVer, verifyPassed: false });
    await expect(acceptWorktree({ repoRoot: repo, slug: failSlug })).rejects.toThrow(/Semantic contract verification/i);
  });

  it('exposes --skip-semantic-contracts in CLI help/flags and distinguishes Tier 1 vs Semantic Contracts in guardrails', async () => {
    let helpOut = '';
    expect(await runCli(['--help'], { writeOut: (s) => { helpOut += s; } })).toBe(0);
    expect(helpOut).toContain('--skip-semantic-contracts');
    expect(VALUE_FLAGS as readonly string[]).not.toContain('--skip-semantic-contracts');

    const forwardedFlags: Array<boolean | undefined> = [];
    const stubForge: typeof runForgeTask = async (p) => {
      forwardedFlags.push(p.skipSemanticContracts);
      return {
        slug: p.slug,
        worktreePath: p.repoRoot,
        surgeonSummary: 'ok',
        verification: { targetDir: p.repoRoot, passed: true, productionFiles: 1, productionLines: 1, maxProductionLines: 1000, steps: [] },
        trial: null,
        canMerge: true,
        digest: 'Forge: ok',
      };
    };

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-sc-cli-'));
    tempDirs.push(dir);
    fs.writeFileSync(path.join(dir, 'crucible.config.json'), JSON.stringify(DEFAULT_CONFIG));
    expect(await runCli(['run', 'sc-flag', '--skip-semantic-contracts', '--repo', dir], { runForge: stubForge, writeOut: () => {}, writeErr: () => {} })).toBe(0);
    expect(await runCli(['run', 'sc-noflag', '--repo', dir], { runForge: stubForge, writeOut: () => {}, writeErr: () => {} })).toBe(0);
    expect(forwardedFlags).toEqual([true, undefined]);

    expect(SURGEON_CONCISE_TESTS_GUARDRAIL.startsWith('Concise Tests:')).toBe(true);
    expect(SURGEON_CONCISE_TESTS_GUARDRAIL).toContain('Tier 1');
    expect(SURGEON_CONCISE_TESTS_GUARDRAIL).toContain('## Semantic Contracts');
  });

  it('retires routine semantic-contract gate from runForgeTask and unlocks both accept and blind with checklist injection', async () => {
    const { repo, config } = await createTempGitRepo();
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });

    // 1. No ## Semantic Contracts -> 0 evaluator calls, not-required
    fs.writeFileSync(path.join(repo, 'specs', 'sc-none.md'), '# No SC\nAdd `calc.ts`.');
    let evalCalls = 0;
    const noneRes = await runForgeTask({
      repoRoot: repo,
      slug: 'sc-none',
      config,
      surgeonFn: async (req) => {
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export const square = (n: number) => n * n;\n');
        return { summary: 'ok', filesTouched: ['src/calc.ts'], conversationId: 'sc-none-c' };
      },
      semanticContractEvaluatorFn: async () => {
        evalCalls += 1;
        throw new Error('routine forge must never invoke semanticContractEvaluatorFn');
      },
    });
    expect(evalCalls).toBe(0);
    expect(noneRes.canMerge).toBe(true);
    expect(noneRes.semanticContracts).toBeNull();
    expect(noneRes.digest).not.toContain('SemanticContracts:');
    expect(noneRes.verification.gateReceipt?.semanticContractStatus).toBe('not-required');

    // 2. Tier 1 fails -> semanticContractStatus='not-required', canAccept=false
    fs.writeFileSync(
      path.join(repo, 'specs', 'sc-t1fail.md'),
      '# Tier 1 Fail\n\n## Semantic Contracts\n- [blocking] `SC-T1` | Code is clear.\n',
    );
    const t1FailRes = await runForgeTask({
      repoRoot: repo,
      slug: 'sc-t1fail',
      config,
      maxFixes: 0,
      surgeonFn: async (req) => {
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export const square = (n: number) => n + 1;\n');
        return { summary: 'bad square', filesTouched: ['src/calc.ts'], conversationId: 'sc-t1-c' };
      },
      semanticContractEvaluatorFn: async () => {
        evalCalls += 1;
        throw new Error('should not run when Tier 1 fails');
      },
    });
    expect(evalCalls).toBe(0);
    expect(t1FailRes.canMerge).toBe(false);
    expect(t1FailRes.verification.passed).toBe(false);
    expect(t1FailRes.semanticContracts).toBeNull();
    expect(t1FailRes.verification.gateReceipt?.semanticContractStatus).toBe('not-required');

    // 3. [blocking] ## Semantic Contracts in routine forge -> 0 semantic LLM calls, unlocks blind (with checklist) and accept
    fs.writeFileSync(
      path.join(repo, 'specs', 'sc-routed.md'),
      '# Routed SC\n\n## Semantic Contracts\n- [blocking] `SC-ROUTE` | Clear user-facing validation message.\n',
    );
    const routedRes = await runForgeTask({
      repoRoot: repo,
      slug: 'sc-routed',
      config,
      surgeonFn: async (req) => {
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export const square = (n: number) => n * n;\n');
        return { summary: 'routed', filesTouched: ['src/calc.ts'], conversationId: 'sc-routed-c' };
      },
      semanticContractEvaluatorFn: async () => {
        evalCalls += 1;
        throw new Error('routine forge must not invoke semantic contracts');
      },
    });
    expect(evalCalls).toBe(0);
    expect(routedRes.canMerge).toBe(true);
    expect(routedRes.verification.passed).toBe(true);
    expect(routedRes.semanticContracts).toBeNull();
    expect(routedRes.digest).not.toContain('SemanticContracts:');
    expect(routedRes.verification.gateReceipt?.semanticContractStatus).toBe('passed');

    const blindPrompts: string[] = [];
    const blindTrial = await runBlindTrial({
      repoRoot: repo,
      slug: 'sc-routed',
      config,
      mode: 'audit',
      runners: {
        agy: async (r) => {
          blindPrompts.push(r.prompt);
          return { parsedJson: { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'ok', discardRationale: '', findings: [] }, observedModel: r.model };
        },
        codex: async (r) => {
          blindPrompts.push(r.prompt);
          return { parsedJson: { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'ok', discardRationale: '', findings: [] }, observedModel: r.model };
        },
        claude: async () => { throw new Error('opt-in claude must not run'); },
      },
    });
    expect(blindTrial.canMerge).toBe(true);
    expect(blindTrial.evaluatorResults.map((e) => e.evaluatorId)).toEqual(['antigravity']);
    expect(blindPrompts).toHaveLength(1);
    for (const p of blindPrompts) {
      expect(p).toContain('## Semantic Contracts Checklist (Qualitative Review)');
      expect(p).toContain('SC-ROUTE');
    }

    const accepted = await acceptWorktree({ repoRoot: repo, slug: 'sc-routed' });
    expect(accepted.mergedCommitSha).toBeTruthy();
  });

  it('injects strengthened CONTEXT_PACK_REUSE_NOTE and SURGEON_VISUAL_BATCH_GUARDRAIL when Auto Context Pack is present', async () => {
    const { repo, config } = await createTempGitRepo();
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'specs', 'cp-visual-guidance.md'),
      ['# Specification: cp-visual-guidance', '- **Complexity:** simple', '## Goal', 'Update `SEED` in `src/seed.ts`.', '## Target Scope', '- `src/seed.ts`', '## Acceptance Criteria', '- Verified.'].join('\n'),
    );

    let capturedPrompt = '';
    const res = await runForgeTask({
      repoRoot: repo,
      slug: 'cp-visual-guidance',
      config,
      surgeonFn: async (req) => {
        capturedPrompt = req.prompt;
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'seed.ts'), 'export const SEED = 2;\n');
        return { summary: 'updated seed', filesTouched: ['src/seed.ts'], conversationId: 'conv-cp-vis' };
      },
    });
    expect(res.canMerge).toBe(true);
    expect(capturedPrompt).toContain(SURGEON_VISUAL_BATCH_GUARDRAIL);
    expect(capturedPrompt).toContain('## Auto Context Pack');
    expect(capturedPrompt).toContain(CONTEXT_PACK_REUSE_NOTE);
    expect(CONTEXT_PACK_REUSE_NOTE).toContain('Do NOT re-read already-sliced files in Auto Context Pack in full');
    expect(CONTEXT_PACK_REUSE_NOTE).toContain('non-truncated');
    expect(CONTEXT_PACK_REUSE_NOTE).toContain('read_file');
  });

  it.each([
    {
      name: 'plain spec emits no dynamic guardrails',
      md: '# Plain\n## Target Scope\n- `src/a.ts`\n## Acceptance Criteria\n- Ok.\n',
      expectSemantic: false,
      expectRefactorTargets: [] as string[],
    },
    {
      name: '## Semantic Contracts only emits Layer 2 non-duplication guardrail',
      md: '# SC Only\n## Target Scope\n- `src/a.ts`\n## Semantic Contracts\n- [blocking] `SC-1` | Readable error.\n',
      expectSemantic: true,
      expectRefactorTargets: [] as string[],
    },
    {
      name: 'consolidate and retire directives emit Authorized Test Refactoring guardrail',
      md: '# Refactor Only\n## Target Scope\n- `tests/a.test.ts` (consolidate)\n- `tests/b.test.ts` (retire)\n',
      expectSemantic: false,
      expectRefactorTargets: ['`tests/a.test.ts` (consolidate)', '`tests/b.test.ts` (retire)'],
    },
    {
      name: '## Semantic Contracts + migrate-to-semantic emit both guardrails',
      md: '# Both\n## Target Scope\n- `tests/ui.test.ts` (migrate-to-semantic)\n## Semantic Contracts\n- [blocking] `SC-UI` | Consistent spacing.\n',
      expectSemantic: true,
      expectRefactorTargets: ['`tests/ui.test.ts` (migrate-to-semantic)'],
    },
    {
      name: 'ignores tags inside Out of Scope and fenced code blocks',
      md: [
        '# Ignored',
        '## Target Scope',
        '- `src/a.ts`',
        '- **Out of Scope:**',
        '  - `tests/forbidden.test.ts` (retire)',
        '```md',
        '- `tests/fenced.test.ts` (migrate-to-semantic)',
        '## Semantic Contracts',
        '- [blocking] `SC-FAKE` | Ignored.',
        '```',
      ].join('\n'),
      expectSemantic: false,
      expectRefactorTargets: [] as string[],
    },
  ])('buildSpecTwoLayerTestGuardrails: $name', ({ md, expectSemantic, expectRefactorTargets }) => {
    const guardrails = buildSpecTwoLayerTestGuardrails(md);
    const semanticLine = guardrails.find((g) => g.startsWith('Semantic Contracts (Layer 2):'));
    const refactorLine = guardrails.find((g) => g.startsWith('Authorized Test Refactoring:'));

    if (expectSemantic) {
      expect(semanticLine).toBeDefined();
      expect(semanticLine).toContain('implementation-mirror');
    } else {
      expect(semanticLine).toBeUndefined();
    }

    if (expectRefactorTargets.length > 0) {
      expect(refactorLine).toBeDefined();
      for (const target of expectRefactorTargets) {
        expect(refactorLine).toContain(target);
      }
      expect(refactorLine).toContain('never skip, comment out, or relax remaining assertions');
    } else {
      expect(refactorLine).toBeUndefined();
    }
  });

  it('injects dynamic Layer 2 and authorized-refactoring guardrails in runForgeTask only when declared', async () => {
    const { repo, config } = await createTempGitRepo();
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tests', 'legacy-ui.test.ts'), 'export {};\n');
    await runGit(repo, ['add', 'tests/legacy-ui.test.ts']);
    await runGit(repo, ['commit', '-m', 'add legacy ui test stub']);

    const capturePrompt = async (slug: string, specMd: string): Promise<string> => {
      fs.writeFileSync(path.join(repo, 'specs', `${slug}.md`), specMd);
      let prompt = '';
      const res = await runForgeTask({
        repoRoot: repo,
        slug,
        config,
        skipSemanticContracts: true,
        surgeonFn: async (req) => {
          prompt = req.prompt;
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'seed.ts'), `export const SEED = "${slug}";\n`);
          return { summary: `done ${slug}`, filesTouched: ['src/seed.ts'], conversationId: `conv-${slug}` };
        },
      });
      expect(res.canMerge).toBe(true);
      return prompt;
    };

    const plainPrompt = await capturePrompt(
      'tl-plain',
      ['# Plain', '- **Complexity:** simple', '## Goal', 'Update `SEED`.', '## Target Scope', '- `src/seed.ts`', '## Acceptance Criteria', '- Verified.'].join('\n'),
    );
    expect(plainPrompt).toContain(SURGEON_CONCISE_TESTS_GUARDRAIL);
    expect(plainPrompt).not.toContain('Semantic Contracts (Layer 2):');
    expect(plainPrompt).not.toContain('Authorized Test Refactoring:');

    const twoLayerPrompt = await capturePrompt(
      'tl-both',
      [
        '# Two Layer',
        '- **Complexity:** simple',
        '## Goal',
        'Update `SEED`.',
        '## Target Scope',
        '- `src/seed.ts`',
        '- `tests/legacy-ui.test.ts` (migrate-to-semantic)',
        '## Acceptance Criteria',
        '- Verified.',
        '## Semantic Contracts',
        '- [blocking] `SC-UI` | Message reads clearly.',
      ].join('\n'),
    );
    expect(twoLayerPrompt).toContain(SURGEON_CONCISE_TESTS_GUARDRAIL);
    expect(twoLayerPrompt).toContain('Semantic Contracts (Layer 2):');
    expect(twoLayerPrompt).toContain('Authorized Test Refactoring:');
    expect(twoLayerPrompt).toContain('`tests/legacy-ui.test.ts` (migrate-to-semantic)');
  });

  it.each<{
    name: string;
    isResume: boolean;
    prevProvider: ProviderKind | null | undefined;
    targetProvider: ProviderKind;
    lastExitReason: ForgeExitReason | undefined;
    expected: boolean;
  }>([
    { name: 'not a resume', isResume: false, prevProvider: 'agy', targetProvider: 'agy', lastExitReason: 'verify_failed', expected: false },
    { name: 'missing prevProvider', isResume: true, prevProvider: undefined, targetProvider: 'agy', lastExitReason: 'verify_failed', expected: false },
    { name: 'null prevProvider', isResume: true, prevProvider: null, targetProvider: 'agy', lastExitReason: 'verify_failed', expected: false },
    { name: 'different provider', isResume: true, prevProvider: 'codex', targetProvider: 'agy', lastExitReason: 'verify_failed', expected: false },
    { name: 'timeout exit reason', isResume: true, prevProvider: 'agy', targetProvider: 'agy', lastExitReason: 'timeout', expected: false },
    { name: 'crash exit reason', isResume: true, prevProvider: 'agy', targetProvider: 'agy', lastExitReason: 'crash', expected: false },
    { name: 'verify_failed same provider', isResume: true, prevProvider: 'agy', targetProvider: 'agy', lastExitReason: 'verify_failed', expected: true },
    { name: 'quota same provider', isResume: true, prevProvider: 'codex', targetProvider: 'codex', lastExitReason: 'quota', expected: true },
    { name: 'breaker same provider', isResume: true, prevProvider: 'claude', targetProvider: 'claude', lastExitReason: 'breaker', expected: true },
    { name: 'completed same provider', isResume: true, prevProvider: 'agy', targetProvider: 'agy', lastExitReason: 'completed', expected: true },
    { name: 'undefined exit reason same provider', isResume: true, prevProvider: 'agy', targetProvider: 'agy', lastExitReason: undefined, expected: true },
  ])('shouldReuseResumeConversation: $name -> $expected', ({ isResume, prevProvider, targetProvider, lastExitReason, expected }) => {
    expect(shouldReuseResumeConversation({ isResume, prevProvider, targetProvider, lastExitReason })).toBe(expected);
  });

  it('starts a fresh session and clears stale lastConversationId when resuming after crash', async () => {
    const { repo, config } = await createTempGitRepo();
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'crash-resume.md'), '# Crash Resume\nAdd `CRASH_OK = 1`.');

    await expect(runForgeTask({
      repoRoot: repo,
      slug: 'crash-resume',
      config,
      maxFixes: 0,
      surgeonFn: async () => {
        const err = new ProcessRunError('INVALID_ARGUMENT (code 400)');
        err.conversationId = 'conv-crashed-400';
        throw err;
      },
    })).rejects.toThrow(/INVALID_ARGUMENT \(code 400\)/);

    const crashedStatus = readTaskStatus(repo, 'crash-resume');
    expect(crashedStatus?.lastExitReason).toBe('crash');
    expect(crashedStatus?.lastConversationId).toBe('conv-crashed-400');

    let observedResumeId: string | undefined = 'sentinel';
    let observedInFlightConvId: string | null | undefined = 'sentinel';
    const resumed = await runForgeTask({
      repoRoot: repo,
      slug: 'crash-resume',
      config,
      resume: true,
      surgeonFn: async (req) => {
        observedResumeId = req.resumeConversationId;
        observedInFlightConvId = readTaskStatus(repo, 'crash-resume')?.lastConversationId;
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'crash.ts'), 'export const CRASH_OK = 1;\n');
        fs.writeFileSync(path.join(req.worktreePath, 'tests', 'crash.test.ts'), 'import { expect, it } from "vitest";\nimport { CRASH_OK } from "../src/crash.js";\nit("crash", () => expect(CRASH_OK).toBe(1));\n');
        return { summary: 'recovered with fresh session', filesTouched: ['src/crash.ts', 'tests/crash.test.ts'], conversationId: 'conv-fresh-1' };
      },
    });

    expect(observedResumeId).toBeUndefined();
    expect(observedInFlightConvId).toBeUndefined();
    expect(resumed.canMerge).toBe(true);
    expect(readTaskStatus(repo, 'crash-resume')?.lastConversationId).toBe('conv-fresh-1');
    const forgeLog = fs.readFileSync(path.join(repo, getForgeLogRelPath('crash-resume')), 'utf8');
    expect(forgeLog).toContain('[resume] previous attempt exited with crash; starting fresh agy session and re-injecting Context Pack');
  });

  it.each([
    {
      label: 'non-ancestor stale initialHeadSha',
      slug: 'resume-stale-non-ancestor',
      preCommitSpec: false,
      expectedReason: /is not an ancestor of HEAD/,
    },
    {
      label: 'ancestor stale initialHeadSha predating merge-base',
      slug: 'resume-stale-pre-merge-base',
      preCommitSpec: true,
      expectedReason: /predates merge-base/,
    },
  ])('resyncs $label on resume without reverting main edits to docs/ontology/**', async ({ slug, preCommitSpec, expectedReason }) => {
    const { repo, config } = await createTempGitRepo();
    const ontologyDir = path.join(repo, 'docs', 'ontology');
    fs.mkdirSync(ontologyDir, { recursive: true });
    fs.writeFileSync(path.join(ontologyDir, 'existing.md'), '# Ontology v1\n', 'utf8');
    await runGit(repo, ['add', 'docs/ontology/existing.md']);
    await runGit(repo, ['commit', '-m', 'add initial ontology']);

    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'specs', `${slug}.md`),
      ['# Resume Baseline Sync', '- **Complexity:** simple', '## Target Scope', '- `src/calc.ts`', '## Acceptance Criteria', '- `square(4) === 16`.'].join('\n'),
      'utf8',
    );
    if (preCommitSpec) {
      await runGit(repo, ['add', `specs/${slug}.md`]);
      await runGit(repo, ['commit', '-m', `add spec ${slug}`]);
    }

    const first = await runForgeTask({
      repoRoot: repo,
      slug,
      config,
      maxFixes: 0,
      surgeonFn: async (req) => {
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export function square(n: number): number { return n + n; }\n', 'utf8');
        return { summary: 'initial broken impl', filesTouched: ['src/calc.ts'], conversationId: `conv-${slug}-1` };
      },
    });
    expect(first.verification.passed).toBe(false);
    const staleInitialSha = readTaskStatus(repo, slug)?.initialHeadSha;
    expect(staleInitialSha).toMatch(/^[0-9a-f]{40}$/);

    const updatedOntology = '# Ontology v2 (from main)\n';
    const addedOntology = '# Added Ontology (from main)\n';
    fs.writeFileSync(path.join(ontologyDir, 'existing.md'), updatedOntology, 'utf8');
    fs.writeFileSync(path.join(ontologyDir, 'added.md'), addedOntology, 'utf8');
    await runGit(repo, ['add', 'docs/ontology']);
    await runGit(repo, ['commit', '-m', 'update ontology on main']);
    const rebasedMainSha = await runGit(repo, ['rev-parse', 'main']);

    await runGit(first.worktreePath, ['rebase', 'main']);

    const resumed = await runForgeTask({
      repoRoot: repo,
      slug,
      config,
      resume: true,
      surgeonFn: async (req) => {
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export function square(n: number): number { return n * n; }\n', 'utf8');
        return { summary: 'fixed square impl', filesTouched: ['src/calc.ts'], conversationId: `conv-${slug}-2` };
      },
    });

    expect(resumed.canMerge).toBe(true);
    expect(resumed.verification.passed).toBe(true);
    expect(fs.readFileSync(path.join(resumed.worktreePath, 'docs', 'ontology', 'existing.md'), 'utf8')).toBe(updatedOntology);
    expect(fs.readFileSync(path.join(resumed.worktreePath, 'docs', 'ontology', 'added.md'), 'utf8')).toBe(addedOntology);
    const changedVsMain = await runGit(resumed.worktreePath, ['diff', '--name-only', 'main..HEAD']);
    expect(changedVsMain.split(/\r?\n/).filter((p) => p.startsWith('docs/ontology/'))).toEqual([]);
    expect(readTaskStatus(repo, slug)?.initialHeadSha).toBe(rebasedMainSha);

    const forgeLog = fs.readFileSync(path.join(repo, getForgeLogRelPath(slug)), 'utf8');
    expect(forgeLog).toContain(`[resume] stale initialHeadSha ${staleInitialSha!.slice(0, 12)}`);
    expect(forgeLog).toMatch(expectedReason);
    expect(forgeLog).toContain(`resynced baseline to ${rebasedMainSha.slice(0, 12)}`);
    expect(forgeLog).not.toContain('restored protected expectation path');
  });
});
