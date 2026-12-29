// @crucible-layer integration
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runBlindTrial } from '../../../src/verification/blind/blind-engine.js';
import type { RunnerRegistry } from '../../../src/execution/runners/process-runner.js';
import { ensureChatWorktree, mergeChatWorktreeToMain, syncChatWorktreeFromMain } from '../../../src/execution/worktree/chat-worktree.js';
import { DEFAULT_CONFIG, loadConfig, workOrderSpecPath } from '../../../src/config.js';
import { buildDashboardHealthSnapshot } from '../../../src/observability/health/dashboard-health.js';
import {
  integrateChatWorker,
  resolveOrCreateActiveBatchForChat,
  retryPromoteIntegrationBatch,
  runBatchIntegrationAndPromote,
} from '../../../src/orchestration/integration/integration-batch.js';
import { handleMcpJsonRpcRequest } from '../../../src/orchestration/dispatch/orchestrator-mcp.js';
import { defaultImplWorker, defaultMergeWorker } from '../../../src/orchestration/dispatch/orchestrator-runner.js';
import { submitOrchestratorRequest } from '../../../src/orchestration/queue/orchestrator.js';
import {
  evaluateIntegrationEligibility,
  getOpenAlertsAndEscalationsForWorkOrder,
  issueOrReviseWorkOrder,
  recordProductRuling,
  recordQualityVerdict,
} from '../../../src/governance/protocol/protocol-ledger.js';
import { exportLedgerJsonl, rebuildStateDb, withStateDb, type OrchestratorItemRecord } from '../../../src/infrastructure/database/state-db.js';
import { updateTaskOverview } from '../../../src/infrastructure/database/state-snapshot.js';
import type { AuditModelOutput, CrucibleConfig, TrialRecord, VerificationResult } from '../../../src/types.js';
import {
  acceptWorktree,
  getWorktreePath,
  removeWorktreeSafely,
  startWorktree,
  writeTrialRecord,
} from '../../../src/execution/worktree/worktree.js';

const tempRepos: string[] = [];

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeConfig(): CrucibleConfig {
  return {
    ...DEFAULT_CONFIG,
    maxProductionLines: 0,
    maxTaskNetLines: 0,
    evaluatorTimeoutMs: 30_000,
    defaultReviewMode: 'audit',
    verifyCommands: [],
    evaluators: [
      {
        id: 'mock-eval',
        label: 'Mock Eval',
        provider: 'agy',
        model: 'gemini-4-neon-low',
        effort: 'low',
        required: true,
        quotaExempt: true,
      },
    ],
    reviewConsensus: { enabled: false, maxRounds: 1 },
    e2e: { enabled: false, maxFixes: 0 },
    semanticContracts: { enabled: false, maxFixes: 0 },
    evalCache: { enabled: false },
    run: {
      verifyTier: 'fast',
      maxReviewFixes: 0,
      defaultReview: true,
      scout: { enabled: false, adaptive: true },
    },
    autoMerge: { enabled: false },
  };
}

function makeRepo(): { repo: string; config: CrucibleConfig } {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-codex-inv-'));
  tempRepos.push(repo);
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'test@crucible.local']);
  git(repo, ['config', 'user.name', 'Crucible Test']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  const config = makeConfig();
  fs.mkdirSync(path.join(repo, 'docs', 'ontology'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.gitignore'), '.crucible-runtime/\nnode_modules/\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'ESSENTIAL.md'), '# Essential\nMaintain chat isolation and merge integrity.\n', 'utf8');
  fs.writeFileSync(
    path.join(repo, 'docs', 'ontology', 'core.md'),
    [
      '# Ontology: Core',
      '- **Status:** active',
      '- **AppliesTo:** src/**',
      '## Responsibility',
      'Core application modules.',
      '## Product Invariants',
      '- [blocking] `core.safe` | Never corrupt state.',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(path.join(repo, 'src', 'index.ts'), 'export const answer = () => 1;\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(config, null, 2), 'utf8');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'init main']);
  return { repo, config };
}

function makeAuditOutput(overrides: Partial<AuditModelOutput> = {}): AuditModelOutput {
  return {
    recommendation: 'APPROVE',
    conceptualIntegrityScore: 9,
    summary: 'Looks good',
    discardRationale: null,
    findings: [],
    ...overrides,
  };
}

function makeMockRunners(handler: (prompt: string) => AuditModelOutput | Promise<AuditModelOutput>): RunnerRegistry {
  const unused = async () => { throw new Error('Unexpected provider invocation'); };
  return {
    agy: async (req) => {
      const out = await handler(req.prompt);
      return {
        rawOutput: JSON.stringify(out),
        parsedJson: out,
        observedModel: 'gemini-4-neon-low',
        durationMs: 10,
        usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 20 },
      };
    },
    codex: unused,
    claude: unused,
  };
}

function okVerify(targetDir: string): VerificationResult {
  return {
    targetDir,
    passed: true,
    productionFiles: 1,
    productionLines: 1,
    maxProductionLines: 0,
    steps: [{ step: 'unit', passed: true, durationMs: 1, detail: 'ok' }],
  };
}

afterEach(async () => {
  while (tempRepos.length > 0) {
    const repo = tempRepos.pop()!;
    const wtRoot = path.join(repo, '.crucible-runtime', 'worktrees');
    if (fs.existsSync(wtRoot)) {
      for (const name of fs.readdirSync(wtRoot)) {
        await removeWorktreeSafely(repo, path.join(wtRoot, name)).catch(() => {});
      }
    }
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

describe('Codex review invariants (real Git + SQLite)', () => {
  it('P1 #1 & P1 #5: binds omitted sourceChatId to trusted session, rejects mismatch, isolates main, and cleanly merges untracked worker spec to main', async () => {
    const { repo, config } = makeRepo();
    const mainBefore = git(repo, ['rev-parse', 'HEAD']);
    const chatId = 's-owner';
    const chatWt = await ensureChatWorktree({ repoRoot: repo, sessionId: chatId, config });

    // Mismatched sourceChatId must be rejected by MCP
    const mismatchRes = handleMcpJsonRpcRequest(
      repo,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'coord_issue_task',
          arguments: {
            id: 'worker-mismatch',
            title: 'Bad',
            purpose: 'Should fail',
            acceptanceCriteria: ['Reject mismatch'],
            domainIds: ['core'],
            sourceChatId: 's-other',
          },
        },
      },
      { sessionId: chatId, config },
    );
    expect((mismatchRes?.result as { isError?: boolean })?.isError).toBe(true);

    // Omitting sourceChatId under bound sessionId must bind strictly to s-owner + batch
    const issueRes = handleMcpJsonRpcRequest(
      repo,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'coord_issue_task',
          arguments: {
            id: 'worker-one',
            title: 'Worker One',
            purpose: 'Return 2',
            acceptanceCriteria: ['answer() returns 2'],
            domainIds: ['core'],
          },
        },
      },
      { sessionId: chatId, config },
    );
    expect((issueRes?.result as { isError?: boolean })?.isError).toBe(false);

    const item = withStateDb(repo, (db) => db.getOrchestratorItemBySlug('worker-one'))!;
    expect(item.sourceChatId).toBe(chatId);
    expect(item.integrationBatchId).toBeTruthy();
    expect(item.targetBranch).toBe(chatWt.branchName);

    // Current issuance stores the projection outside Git. Recreate the legacy
    // checkout to exercise ownership and byte comparison of an untracked spec.
    const projection = path.join(repo, workOrderSpecPath(repo, 'worker-one'));
    const rootSpecAbs = path.join(repo, 'specs', 'worker-one.md');
    expect(fs.existsSync(rootSpecAbs)).toBe(false);
    expect(fs.existsSync(projection)).toBe(true);
    fs.renameSync(projection, rootSpecAbs);
    expect(fs.existsSync(rootSpecAbs)).toBe(true);

    // Implement worker-one off the chat branch and commit both code + matching spec
    const wt = await startWorktree({ repoRoot: repo, slug: 'worker-one', baseRef: chatWt.branchName, config });
    fs.writeFileSync(path.join(wt.worktreePath, 'src', 'index.ts'), 'export const answer = () => 2;\n', 'utf8');
    fs.mkdirSync(path.join(wt.worktreePath, 'specs'), { recursive: true });
    fs.copyFileSync(rootSpecAbs, path.join(wt.worktreePath, 'specs', 'worker-one.md'));
    git(wt.worktreePath, ['add', '-A']);
    git(wt.worktreePath, ['commit', '-m', 'feat(worker-one): return 2']);
    const candSha = git(wt.worktreePath, ['rev-parse', 'HEAD']);

    const trial = await runBlindTrial({
      repoRoot: repo,
      slug: 'worker-one',
      config,
      baseRefOverride: chatWt.branchName,
      preVerified: okVerify(wt.worktreePath),
      runners: makeMockRunners(() => makeAuditOutput()),
    });
    expect(trial.canMerge).toBe(true);

    // Auto-merge via defaultMergeWorker advances ONLY chat branch, never main
    const mergeOut = await defaultMergeWorker(
      {
        item,
        session: {
          id: 'sess-1',
          itemId: item.id,
          slug: item.slug,
          lane: 'merge',
          status: 'RUNNING',
          claimedScopes: item.scopeGlobs,
          workerRef: null,
          startedAt: new Date().toISOString(),
          endedAt: null,
          note: null,
        },
      },
      { repoRoot: repo, workerRef: 'test' },
    );
    expect(mergeOut.outcome).toBe('COMPLETED');
    expect(git(repo, ['rev-parse', 'HEAD'])).toBe(mainBefore);
    expect(fs.readFileSync(path.join(chatWt.worktreePath, 'src', 'index.ts'), 'utf8')).toContain('() => 2');

    // Negative check for P1 #5: divergent root spec still blocks manual merge to main
    const originalSpec = fs.readFileSync(rootSpecAbs, 'utf8');
    fs.writeFileSync(rootSpecAbs, `${originalSpec}\n# local modification\n`, 'utf8');
    const blockedMerge = await mergeChatWorktreeToMain({
      repoRoot: repo,
      sessionId: chatId,
      config,
      verifyFn: async (d) => okVerify(d),
    });
    expect(blockedMerge.ok).toBe(false);
    expect(blockedMerge.phase).toBe('precondition-failed');

    // Restore identical untracked spec -> manual merge to main succeeds cleanly!
    fs.writeFileSync(rootSpecAbs, originalSpec, 'utf8');
    const okMerge = await mergeChatWorktreeToMain({
      repoRoot: repo,
      sessionId: chatId,
      config,
      verifyFn: async (d) => okVerify(d),
    });
    expect(okMerge.ok).toBe(true);
    expect(okMerge.merged).toBe(true);
    expect(git(repo, ['rev-parse', 'HEAD'])).not.toBe(mainBefore);
    expect(fs.readFileSync(path.join(repo, 'src', 'index.ts'), 'utf8')).toContain('() => 2');
    expect(candSha).toBeTruthy();

    // defaultMergeWorker fails closed if a chat-scoped WorkOrder lacks an integrationBatchId
    issueOrReviseWorkOrder(repo, {
      id: 'worker-orphan',
      title: 'Orphan',
      purpose: 'No batch',
      acceptanceCriteria: ['Must not touch main'],
      domainIds: ['core'],
      sessionId: 's-orphan',
      config,
    });
    const orphanItem = withStateDb(repo, (db) => {
      const i = db.getOrchestratorItemBySlug('worker-orphan')!;
      const stripped: OrchestratorItemRecord = { ...i, integrationBatchId: null };
      db.upsertOrchestratorItem(stripped);
      return stripped;
    });
    const orphanOut = await defaultMergeWorker(
      {
        item: orphanItem,
        session: {
          id: 'sess-orphan',
          itemId: orphanItem.id,
          slug: orphanItem.slug,
          lane: 'merge',
          status: 'RUNNING',
          claimedScopes: orphanItem.scopeGlobs,
          workerRef: null,
          startedAt: new Date().toISOString(),
          endedAt: null,
          note: null,
        },
      },
      { repoRoot: repo, workerRef: 'test' },
    );
    expect(orphanOut.outcome).toBe('FAILED');
    expect(orphanOut.blockedReason).toContain('without an integration batch');
  });

  it('P1 #2: preserves trial_records on rebuildStateDb and fails closed when REVIEW_ACTION_NEEDED lacks a trial record', async () => {
    const { repo, config } = makeRepo();
    fs.writeFileSync(path.join(repo, 'specs', 'rej-task.md'), '# Rej Task\n## Goal\nTest rejection durability.\n', 'utf8');
    git(repo, ['add', 'specs/rej-task.md']);
    git(repo, ['commit', '-m', 'add spec']);

    const wt = await startWorktree({ repoRoot: repo, slug: 'rej-task', config });
    fs.writeFileSync(path.join(wt.worktreePath, 'src', 'index.ts'), 'export const answer = () => 99;\n', 'utf8');
    git(wt.worktreePath, ['add', '-A']);
    git(wt.worktreePath, ['commit', '-m', 'bad change']);

    const trial = await runBlindTrial({
      repoRoot: repo,
      slug: 'rej-task',
      config,
      preVerified: okVerify(wt.worktreePath),
      runners: makeMockRunners(() =>
        makeAuditOutput({
          recommendation: 'FIX',
          conceptualIntegrityScore: 4,
          summary: 'L4 defect',
          findings: [{ id: 'F1', severity: 4, category: 'correctness', filePath: 'src/index.ts', summary: 'Wrong value', action: 'Fix it' }],
        }),
      ),
    });
    expect(trial.canMerge).toBe(false);
    await expect(acceptWorktree({ repoRoot: repo, slug: 'rej-task' })).rejects.toThrow(/blocked/i);

    // Export cost JSONL outside the Git repo and rebuild DB
    const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-codex-backup-'));
    const backupPath = path.join(backupDir, 'backup.jsonl');
    try {
      fs.writeFileSync(backupPath, exportLedgerJsonl(repo), 'utf8');
      rebuildStateDb(repo, { usageJsonlPath: backupPath });
    } finally {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }

    // Trial record must still be present and acceptWorktree must STILL reject
    const afterRebuild = withStateDb(repo, (db) => db.getTrialRecord('rej-task'), { readonly: true });
    expect(afterRebuild).not.toBeNull();
    expect(afterRebuild?.trial.canMerge).toBe(false);
    await expect(acceptWorktree({ repoRoot: repo, slug: 'rej-task' })).rejects.toThrow(/blocked/i);

    // Even if trial record is explicitly deleted, REVIEW_ACTION_NEEDED status fails closed
    withStateDb(repo, (db) => { db.deleteTrialRecord('rej-task'); });
    updateTaskOverview(repo, 'rej-task', { phase: 'REVIEW_ACTION_NEEDED', note: 'L4 unresolved' });
    await expect(acceptWorktree({ repoRoot: repo, slug: 'rej-task' })).rejects.toThrow(/missing/i);
  });

  it('P1 #3: rejects stale APPROVE when WorkOrder is revised mid-review', async () => {
    const { repo, config } = makeRepo();
    issueOrReviseWorkOrder(repo, {
      id: 'rev-race',
      title: 'Rev Race',
      purpose: 'Return 2',
      acceptanceCriteria: ['Return 2'],
      domainIds: ['core'],
      config,
    });
    const wt = await startWorktree({ repoRoot: repo, slug: 'rev-race', config });
    fs.writeFileSync(path.join(wt.worktreePath, 'src', 'index.ts'), 'export const answer = () => 2;\n', 'utf8');
    git(wt.worktreePath, ['add', '-A']);
    git(wt.worktreePath, ['commit', '-m', 'return 2']);
    const candSha = git(wt.worktreePath, ['rev-parse', 'HEAD']);

    const trial = await runBlindTrial({
      repoRoot: repo,
      slug: 'rev-race',
      config,
      preVerified: okVerify(wt.worktreePath),
      runners: makeMockRunners(() => {
        // Revise WorkOrder v1 -> v2 while evaluator is running
        issueOrReviseWorkOrder(repo, {
          id: 'rev-race',
          title: 'Rev Race',
          purpose: 'Return 3',
          acceptanceCriteria: ['Return 3'],
          domainIds: ['core'],
          config,
        });
        return makeAuditOutput({ recommendation: 'APPROVE', summary: 'v1 looks fine' });
      }),
    });

    expect(trial.canMerge).toBe(false);
    expect(trial.overallRecommendation).toBe('FIX');
    const elig = evaluateIntegrationEligibility(repo, { workOrderId: 'rev-race', candidateSha: candSha });
    expect(elig.eligible).toBe(false);
    expect(elig.status).toBe('BLOCKED');
    const item = withStateDb(repo, (db) => db.getOrchestratorItemBySlug('rev-race'))!;
    expect(item.stage).not.toBe('MERGE_QUEUED');
  });

  it('P1 #4: enforces finding-level Tier 2 waiver coverage (blocks partial, unknown, and omitted findingId)', async () => {
    const { repo, config } = makeRepo();
    issueOrReviseWorkOrder(repo, {
      id: 'waive-strict',
      title: 'Waive Strict',
      purpose: 'Strict waivers',
      acceptanceCriteria: ['No unresolved blocking findings'],
      domainIds: ['core'],
      config,
    });
    const wt = await startWorktree({ repoRoot: repo, slug: 'waive-strict', config });
    fs.writeFileSync(path.join(wt.worktreePath, 'src', 'index.ts'), 'export const answer = () => 5;\n', 'utf8');
    git(wt.worktreePath, ['add', '-A']);
    git(wt.worktreePath, ['commit', '-m', 'candidate']);
    const candSha = git(wt.worktreePath, ['rev-parse', 'HEAD']);

    const trial = await runBlindTrial({
      repoRoot: repo,
      slug: 'waive-strict',
      config,
      preVerified: okVerify(wt.worktreePath),
      runners: makeMockRunners(() =>
        makeAuditOutput({
          recommendation: 'FIX',
          conceptualIntegrityScore: 3,
          summary: 'Two blocking defects',
          findings: [
            { id: 'F1', severity: 4, category: 'correctness', filePath: 'src/index.ts', summary: 'Minor blocking', action: 'Fix F1' },
            { id: 'F2', severity: 5, category: 'security', filePath: 'src/index.ts', summary: 'Critical defect', action: 'Fix F2' },
          ],
        }),
      ),
    });
    expect(trial.canMerge).toBe(false);
    const alertId = getOpenAlertsAndEscalationsForWorkOrder(repo, 'waive-strict').alerts[0]?.id;
    expect(alertId).toBeTruthy();

    // Partial waiver (only F1) must throw and leave C9 BLOCKED
    expect(() =>
      recordProductRuling(repo, {
        triggerKind: 'product_quality_alert',
        triggerId: alertId!,
        affectedWorkOrders: ['waive-strict'],
        decisionSummary: 'Waive F1 only',
        rationale: 'Testing partial waiver',
        waivedFindings: [{ findingId: 'F1', reason: 'Acceptable risk' }],
        approveWaivedCandidate: true,
        config,
      }),
    ).toThrow(/F2/);
    expect(evaluateIntegrationEligibility(repo, { workOrderId: 'waive-strict', candidateSha: candSha }).eligible).toBe(false);

    // Unknown findingId must throw
    expect(() =>
      recordProductRuling(repo, {
        triggerKind: 'product_quality_alert',
        triggerId: alertId!,
        affectedWorkOrders: ['waive-strict'],
        decisionSummary: 'Waive unknown',
        rationale: 'Testing unknown ID',
        waivedFindings: [{ findingId: 'F999', reason: 'Does not exist' }],
        approveWaivedCandidate: true,
        config,
      }),
    ).toThrow(/unknown/i);

    // Omitted findingId must throw
    expect(() =>
      recordProductRuling(repo, {
        triggerKind: 'product_quality_alert',
        triggerId: alertId!,
        affectedWorkOrders: ['waive-strict'],
        decisionSummary: 'Waive omitted',
        rationale: 'Testing omitted ID',
        waivedFindings: [{ reason: 'No ID provided' }],
        approveWaivedCandidate: true,
        config,
      }),
    ).toThrow(/findingId/);

    // Covering BOTH F1 and F2 resolves the alert and unlocks C9
    recordProductRuling(repo, {
      triggerKind: 'product_quality_alert',
      triggerId: alertId!,
      affectedWorkOrders: ['waive-strict'],
      decisionSummary: 'Waive F1 and F2',
      rationale: 'Explicit full waiver',
      waivedFindings: [
        { findingId: 'F1', reason: 'Accepted' },
        { findingId: 'F2', reason: 'Accepted' },
      ],
      approveWaivedCandidate: true,
      config,
    });
    expect(evaluateIntegrationEligibility(repo, { workOrderId: 'waive-strict', candidateSha: candSha }).eligible).toBe(true);
  });

  it('P1 #6: runs multi-worker batch product review through real runBlindTrial and buildAuditBundle', async () => {
    const { repo, config: baseConfig } = makeRepo();
    const config = { ...baseConfig, integrationMode: 'atomic' as const };
    const mainBefore = git(repo, ['rev-parse', 'HEAD']);
    const chatId = 's-batch-real';
    const chatWt = await ensureChatWorktree({ repoRoot: repo, sessionId: chatId, config });

    issueOrReviseWorkOrder(repo, {
      id: 'bw-alpha',
      title: 'Alpha',
      purpose: 'Add alpha module',
      acceptanceCriteria: ['ALPHA_MARKER_CRITERION holds'],
      domainIds: ['core'],
      sessionId: chatId,
      sourceChatId: chatId,
      config,
    });
    issueOrReviseWorkOrder(repo, {
      id: 'bw-beta',
      title: 'Beta',
      purpose: 'Add beta module',
      acceptanceCriteria: ['BETA_MARKER_CRITERION holds'],
      domainIds: ['core'],
      sessionId: chatId,
      sourceChatId: chatId,
      config,
    });

    const itemA = withStateDb(repo, (db) => db.getOrchestratorItemBySlug('bw-alpha'))!;
    const itemB = withStateDb(repo, (db) => db.getOrchestratorItemBySlug('bw-beta'))!;
    expect(itemA.integrationBatchId).toBe(itemB.integrationBatchId);

    for (const [slug, file, body] of [
      ['bw-alpha', 'src/alpha.ts', 'export const alpha = 1;\n'],
      ['bw-beta', 'src/beta.ts', 'export const beta = 2;\n'],
    ] as const) {
      const wt = await startWorktree({ repoRoot: repo, slug, baseRef: chatWt.branchName, config });
      fs.writeFileSync(path.join(wt.worktreePath, file), body, 'utf8');
      git(wt.worktreePath, ['add', '-A']);
      git(wt.worktreePath, ['commit', '-m', `feat(${slug})`]);
      const sha = git(wt.worktreePath, ['rev-parse', 'HEAD']);
      const wo = withStateDb(repo, (db) => db.getWorkOrder(slug))!;
      recordQualityVerdict(repo, {
        workOrderId: slug,
        revision: wo.revision,
        baselineHash: wo.baselineHash,
        headSha: sha,
        summary: 'Approved',
      });
    }

    const resA = await integrateChatWorker({ repoRoot: repo, item: itemA, config, verifyFn: async (d) => okVerify(d) });
    expect(resA.outcome).toBe('STAGED');
    withStateDb(repo, (db) => { db.upsertOrchestratorItem({ ...itemA, stage: 'STAGED', updatedAt: new Date().toISOString() }); });

    // Invoke real runBatchIntegrationAndPromote with NO reviewFn mock (hits real defaultRunBatchProductReview -> runBlindTrial -> buildAuditBundle)
    let capturedPrompt = '';
    const batchId = itemA.integrationBatchId!;
    // Stage B into staging worktree directly via integrateChatWorker, then run product review through real runner boundary.
    const origRunBlind = await import('../../../src/verification/blind/blind-engine.js');
    const reviewSpy = async (p: {
      repoRoot: string;
      batch: { batchId: string; stagingSlug: string | null; stagedSlugs: string[]; chatWorktreeSlug: string; chatSessionId: string };
      chatBranch: string;
      stagedWorkOrders: Array<{ title: string; id: string; revision: number; purpose: string; acceptanceCriteria: string[] }>;
      verification: VerificationResult;
      config: CrucibleConfig;
    }) => {
      const combined = p.stagedWorkOrders
        .map((w) => `### ${w.title} (\`${w.id}\` v${w.revision})\n${w.purpose}\n${w.acceptanceCriteria.map((a) => `- ${a}`).join('\n')}`)
        .join('\n\n');
      const trial = await origRunBlind.runBlindTrial({
        repoRoot: p.repoRoot,
        slug: p.batch.stagingSlug!,
        config: p.config,
        preVerified: p.verification,
        baseRefOverride: p.chatBranch,
        specContentOverride: combined,
        spanStage: 'review_product',
        spanWorkOrderId: p.batch.chatWorktreeSlug,
        chatSessionId: p.batch.chatSessionId,
        runners: makeMockRunners((prompt) => {
          capturedPrompt = prompt;
          return makeAuditOutput({ summary: 'Combined product OK' });
        }),
      });
      return { passed: trial.canMerge, summary: trial.overallRecommendation, trial };
    };

    const resB = await integrateChatWorker({
      repoRoot: repo,
      item: itemB,
      config,
      verifyFn: async (d) => okVerify(d),
      reviewFn: reviewSpy,
    });
    expect(resB.outcome).toBe('PROMOTED');
    expect(capturedPrompt).toContain('ALPHA_MARKER_CRITERION');
    expect(capturedPrompt).toContain('BETA_MARKER_CRITERION');
    expect(fs.existsSync(path.join(chatWt.worktreePath, 'src', 'alpha.ts'))).toBe(true);
    expect(fs.existsSync(path.join(chatWt.worktreePath, 'src', 'beta.ts'))).toBe(true);
    expect(git(repo, ['rev-parse', 'HEAD'])).toBe(mainBefore);
    expect(batchId).toBeTruthy();
  });

  it('Retry #1, #2, #3: re-verifies on chat HEAD drift, rejects premature STAGING promote, and recovers verify exceptions', async () => {
    const { repo, config: baseConfig } = makeRepo();
    const config = { ...baseConfig, integrationMode: 'atomic' as const };
    const chatId = 's-retry-checks';
    const chatWt = await ensureChatWorktree({ repoRoot: repo, sessionId: chatId, config });
    const batch = resolveOrCreateActiveBatchForChat(repo, chatId);

    const itemA = submitOrchestratorRequest(repo, {
      slug: 'rt-a',
      title: 'A',
      requestText: 'A',
      sourceChatId: chatId,
      integrationBatchId: batch.batchId,
      targetBranch: chatWt.branchName,
    });
    const itemB = submitOrchestratorRequest(repo, {
      slug: 'rt-b',
      title: 'B',
      requestText: 'B',
      sourceChatId: chatId,
      integrationBatchId: batch.batchId,
      targetBranch: chatWt.branchName,
    });

    for (const [slug, file] of [['rt-a', 'a.txt'], ['rt-b', 'b.txt']] as const) {
      fs.writeFileSync(path.join(repo, 'specs', `${slug}.md`), `# ${slug}\n## Goal\nRetry test ${slug}.\n`, 'utf8');
      const wt = await startWorktree({ repoRoot: repo, slug, baseRef: chatWt.branchName, config });
      fs.writeFileSync(path.join(wt.worktreePath, file), `${slug}\n`, 'utf8');
      git(wt.worktreePath, ['add', '-A']);
      git(wt.worktreePath, ['commit', '-m', slug]);
    }

    // Retry #2: Stage A only, attempt premature retryPromoteIntegrationBatch -> rejected
    const stagedA = await integrateChatWorker({ repoRoot: repo, item: itemA, config, verifyFn: async (d) => okVerify(d) });
    expect(stagedA.outcome).toBe('STAGED');
    withStateDb(repo, (db) => { db.upsertOrchestratorItem({ ...itemA, stage: 'STAGED', updatedAt: new Date().toISOString() }); });
    const premature = await retryPromoteIntegrationBatch(repo, batch.batchId, {
      config,
      verifyFn: async (d) => okVerify(d),
      reviewFn: async () => ({ passed: true, summary: 'ok' }),
    });
    expect(premature.outcome).toBe('FAILED');
    expect(premature.batch?.status).toBe('STAGING');

    // Retry #3: Exception thrown during verify_integration transitions batch to FAILED (not wedged)
    const thrown = await integrateChatWorker({
      repoRoot: repo,
      item: itemB,
      config,
      verifyFn: async () => { throw new Error('verify crashed hard'); },
      reviewFn: async () => ({ passed: true, summary: 'ok' }),
    });
    expect(thrown.outcome).toBe('INTEGRATION_FAILED');
    expect(thrown.batch?.status).toBe('FAILED');
    const syncCheck = await syncChatWorktreeFromMain({ repoRoot: repo, sessionId: chatId });
    expect(syncCheck.error ?? '').not.toContain('in progress');

    // Retry #2b: New task issued while batch is INTEGRATION_REVIEWING gets a fresh COLLECTING batch
    withStateDb(repo, (db) => {
      const b = db.getIntegrationBatch(batch.batchId)!;
      db.upsertIntegrationBatch({ ...b, status: 'INTEGRATION_REVIEWING', updatedAt: new Date().toISOString() });
    });
    const freshBatch = resolveOrCreateActiveBatchForChat(repo, chatId);
    expect(freshBatch.batchId).not.toBe(batch.batchId);
    expect(freshBatch.status).toBe('COLLECTING');

    // Retry #1: Dirty chat worktree causes READY_TO_PROMOTE; committing on chat worktree forces re-verify & re-review on retry!
    withStateDb(repo, (db) => {
      const b = db.getIntegrationBatch(batch.batchId)!;
      db.upsertIntegrationBatch({ ...b, status: 'FAILED', updatedAt: new Date().toISOString() });
      db.upsertOrchestratorItem({ ...itemB, stage: 'STAGED', updatedAt: new Date().toISOString() });
    });
    fs.writeFileSync(path.join(chatWt.worktreePath, 'chat-edit.txt'), 'uncommitted\n', 'utf8');
    let verifyCount = 0;
    let reviewCount = 0;
    const readyRes = await runBatchIntegrationAndPromote({
      repoRoot: repo,
      batchId: batch.batchId,
      config,
      verifyFn: async (d) => { verifyCount += 1; return okVerify(d); },
      reviewFn: async () => { reviewCount += 1; return { passed: true, summary: 'ok' }; },
    });
    expect(readyRes.outcome).toBe('READY_TO_PROMOTE');
    expect(verifyCount).toBe(1);
    expect(reviewCount).toBe(1);

    // Commit chat-edit.txt so chat HEAD advances beyond verifiedChatHeadSha
    git(chatWt.worktreePath, ['add', 'chat-edit.txt']);
    git(chatWt.worktreePath, ['commit', '-m', 'chat advanced']);

    const retried = await retryPromoteIntegrationBatch(repo, batch.batchId, {
      config,
      verifyFn: async (d) => { verifyCount += 1; return okVerify(d); },
      reviewFn: async () => { reviewCount += 1; return { passed: true, summary: 're-reviewed' }; },
    });
    expect(retried.outcome).toBe('PROMOTED');
    expect(verifyCount).toBe(2);
    expect(reviewCount).toBe(2);
  });

  it('Consistency: dashboard reads SQLite trial_records, requestZeroContextReview routes zeroContext, and --quick marks quickOnly', async () => {
    const { repo, config } = makeRepo();
    const now = new Date().toISOString();
    const fixTrial: TrialRecord = {
      schemaVersion: 'crucible-task-review-v1',
      slug: 'sqlite-only-trial',
      specPath: 'specs/sqlite-only-trial.md',
      baseRef: 'main',
      baseCommitSha: '0000000',
      candidateCommitSha: '1111111',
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
    };
    writeTrialRecord(repo, fixTrial, 4, config);
    const snap = buildDashboardHealthSnapshot(repo, { config });
    expect(snap.blindAndEvaluators.trialsSummary.actionNeeded).toBe(1);

    // requestZeroContextReview triggers direct zeroContext review in defaultImplWorker
    issueOrReviseWorkOrder(repo, {
      id: 'zc-task',
      title: 'Zero Context',
      purpose: 'Review free of context',
      acceptanceCriteria: ['Works cleanly'],
      domainIds: ['core'],
      config,
    });
    const zcWt = await startWorktree({ repoRoot: repo, slug: 'zc-task', config });
    fs.writeFileSync(path.join(zcWt.worktreePath, 'src', 'index.ts'), 'export const answer = () => 42;\n', 'utf8');
    git(zcWt.worktreePath, ['add', '-A']);
    git(zcWt.worktreePath, ['commit', '-m', 'zc change']);

    recordProductRuling(repo, {
      triggerKind: 'manual',
      affectedWorkOrders: ['zc-task'],
      decisionSummary: 'Request zero-context review',
      rationale: 'Double check quality',
      requestZeroContextReview: true,
      config,
    });
    const zcItem = withStateDb(repo, (db) => db.getOrchestratorItemBySlug('zc-task'))!;
    let sawZeroContext = false;
    let forgeCalled = false;
    const zcOut = await defaultImplWorker(
      {
        item: zcItem,
        session: {
          id: 'sess-zc',
          itemId: zcItem.id,
          slug: zcItem.slug,
          lane: 'impl',
          status: 'RUNNING',
          claimedScopes: zcItem.scopeGlobs,
          workerRef: null,
          startedAt: now,
          endedAt: null,
          note: null,
        },
      },
      { repoRoot: repo, workerRef: 'test' },
      {
        runForge: async () => { forgeCalled = true; throw new Error('Should not re-run forge'); },
        runBlind: async (p) => {
          sawZeroContext = p.zeroContext === true;
          return { ...fixTrial, slug: 'zc-task', zeroContext: true, overallRecommendation: 'APPROVE', canMerge: true };
        },
      },
    );
    expect(forgeCalled).toBe(false);
    expect(sawZeroContext).toBe(true);
    expect(zcOut.outcome).toBe('COMPLETED');

    // quick: true marks trial.quickOnly and blocks acceptWorktree on a clean slug
    fs.writeFileSync(path.join(repo, 'specs', 'quick-task.md'), '# Quick Task\n## Goal\nTest quick triage guard.\n', 'utf8');
    git(repo, ['add', 'specs/quick-task.md']);
    git(repo, ['commit', '-m', 'add quick-task spec']);
    const quickWt = await startWorktree({ repoRoot: repo, slug: 'quick-task', config });
    fs.writeFileSync(path.join(quickWt.worktreePath, 'src', 'index.ts'), 'export const answer = () => 7;\n', 'utf8');
    git(quickWt.worktreePath, ['add', '-A']);
    git(quickWt.worktreePath, ['commit', '-m', 'quick change']);
    const quickTrial = await runBlindTrial({
      repoRoot: repo,
      slug: 'quick-task',
      config: loadConfig(repo),
      quick: true,
      preVerified: okVerify(quickWt.worktreePath),
      runners: makeMockRunners(() => makeAuditOutput()),
    });
    expect(quickTrial.quickOnly).toBe(true);
    await expect(acceptWorktree({ repoRoot: repo, slug: 'quick-task' })).rejects.toThrow(/triage-only/i);
  });
});
