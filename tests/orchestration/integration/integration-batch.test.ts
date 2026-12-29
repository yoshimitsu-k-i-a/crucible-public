import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { classifyMergeFailure } from '../../../src/orchestration/queue/orchestrator.js';
import { buildAuditBundle } from '../../../src/verification/review/bundle-builder.js';
import { discardChatWorktree, ensureChatWorktree } from '../../../src/execution/worktree/chat-worktree.js';
import {
  buildCombinedBatchSpecMarkdown,
  deriveBatchFailureKey,
  discardIntegrationBatch,
  findOrphanedStagedSlugs,
  formatBatchProductReviewSummary,
  integrateChatWorker,
  resolveOrCreateActiveBatchForChat,
  resolveWorkerBaseRef,
  retryPromoteIntegrationBatch,
  runDeferredChatIntegrationCheck,
} from '../../../src/orchestration/integration/integration-batch.js';
import { cancelOrchestratorItem, completeOrchestratorSession, planOrchestratorDispatch, submitOrchestratorRequest } from '../../../src/orchestration/queue/orchestrator.js';
import { runOrchestratorTick } from '../../../src/orchestration/dispatch/orchestrator-runner.js';
import {
  cancelWorkOrder,
  getOrchestratorLogicalView,
  issueOrReviseWorkOrder,
  recordProductQualityAlert,
  recordProductRuling,
  recordQualityVerdict,
} from '../../../src/governance/protocol/protocol-ledger.js';
import { checkStateInvariants } from '../../../src/infrastructure/database/state-invariants.js';
import { withStateDb, type OrchestratorItemRecord } from '../../../src/infrastructure/database/state-db.js';
import type { TrialRecord, VerificationResult } from '../../../src/types.js';
import { getBranchName, getWorktreePath, removeWorktreeSafely, startWorktree } from '../../../src/execution/worktree/worktree.js';

const tempRepos: string[] = [];

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makeGitRepo(integrationMode?: 'streaming' | 'atomic'): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-integ-batch-'));
  tempRepos.push(repo);
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'test@crucible.local']);
  git(repo, ['config', 'user.name', 'Crucible Test']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n.crucible-runtime/\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify({
    schemaVersion: 'crucible-config-v1',
    maxProductionLines: 0,
    maxTaskNetLines: 0,
    evaluatorTimeoutMs: 30000,
    verifyCommands: [],
    ...(integrationMode ? { integrationMode } : {}),
  }), 'utf8');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'init main']);
  return repo;
}
const makeAtomicGitRepo = (): string => makeGitRepo('atomic');

function writeSpecAndStartWorker(repo: string, slug: string, baseRef: string, fileName: string, content: string): Promise<string> {
  fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'specs', `${slug}.md`), `# ${slug}\n\n## Goal\n\nImplement ${slug}.\n`, 'utf8');
  return startWorktree({ repoRoot: repo, slug, baseRef }).then(({ worktreePath }) => {
    const absFile = path.join(worktreePath, fileName);
    fs.mkdirSync(path.dirname(absFile), { recursive: true });
    fs.writeFileSync(absFile, content, 'utf8');
    git(worktreePath, ['add', '-A']);
    git(worktreePath, ['commit', '-m', `feat(${slug}): add ${fileName}`]);
    return worktreePath;
  });
}

const okVerify = async (targetDir: string): Promise<VerificationResult> => ({
  targetDir,
  passed: true,
  productionFiles: 1,
  productionLines: 1,
  maxProductionLines: 0,
  steps: [{ step: 'test', passed: true, durationMs: 1, detail: 'ok' }],
});

const failVerify = async (targetDir: string): Promise<VerificationResult> => ({
  targetDir,
  passed: false,
  productionFiles: 1,
  productionLines: 1,
  maxProductionLines: 0,
  steps: [{ step: 'test', passed: false, durationMs: 1, detail: 'integration mismatch' }],
});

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

function setItemStage(repo: string, item: OrchestratorItemRecord, stage: OrchestratorItemRecord['stage']): OrchestratorItemRecord {
  const updated: OrchestratorItemRecord = { ...item, stage, updatedAt: new Date().toISOString() };
  withStateDb(repo, (db) => { db.upsertOrchestratorItem(updated); });
  return updated;
}

describe('Lazy Staging Integration Worktree (2-3 layer auto-switch)', () => {
  it('uses 2-layer fast path for a single worker without creating any staging worktree', async () => {
    const repo = makeGitRepo();
    const mainHeadBefore = git(repo, ['rev-parse', 'HEAD']);
    const sessionId = 's-single';
    const chatWt = await ensureChatWorktree({ repoRoot: repo, sessionId });
    const batch = resolveOrCreateActiveBatchForChat(repo, sessionId);

    const item = submitOrchestratorRequest(repo, {
      slug: 'wo-solo',
      title: 'Solo Task',
      sourceChatId: sessionId,
      complexity: 'simple',
      scopeGlobs: ['solo.txt'],
      gatePolicy: { designApproval: 'auto', mergeApproval: 'auto' },
      integrationBatchId: batch.batchId,
      targetBranch: chatWt.branchName,
    });
    const baseRef = await resolveWorkerBaseRef(repo, item);
    expect(baseRef).toBe(chatWt.branchName);

    await writeSpecAndStartWorker(repo, 'wo-solo', baseRef, 'solo.txt', 'hello solo\n');
    const res = await integrateChatWorker({ repoRoot: repo, item, verifyFn: okVerify });

    expect(res.outcome).toBe('PROMOTED');
    if (res.outcome !== 'PROMOTED') return;
    expect(res.batch.stagingSlug).toBeNull();
    expect(res.batch.status).toBe('PROMOTED');
    expect(fs.readFileSync(path.join(chatWt.worktreePath, 'solo.txt'), 'utf8')).toBe('hello solo\n');
    expect(fs.existsSync(getWorktreePath(repo, 'wo-solo'))).toBe(false);
    expect(git(repo, ['branch', '--list', getBranchName('wo-solo')])).toBe('');
    expect(git(repo, ['rev-parse', 'HEAD'])).toBe(mainHeadBefore);
    const wtDirs = fs.readdirSync(path.join(repo, '.crucible-runtime', 'worktrees'));
    expect(wtDirs.some((d) => d.startsWith('stage-'))).toBe(false);
  });

  it('lazily creates staging worktree for 2+ workers, runs verify+review once, promotes once, and cleans up', async () => {
    const repo = makeAtomicGitRepo();
    const mainHeadBefore = git(repo, ['rev-parse', 'HEAD']);
    const sessionId = 's-multi';
    const chatWt = await ensureChatWorktree({ repoRoot: repo, sessionId });
    const batch = resolveOrCreateActiveBatchForChat(repo, sessionId);

    const itemA = submitOrchestratorRequest(repo, {
      slug: 'wo-a',
      title: 'Worker A',
      sourceChatId: sessionId,
      complexity: 'simple',
      scopeGlobs: ['a.txt'],
      gatePolicy: { designApproval: 'auto', mergeApproval: 'auto' },
      integrationBatchId: batch.batchId,
      targetBranch: chatWt.branchName,
    });
    const itemB = submitOrchestratorRequest(repo, {
      slug: 'wo-b',
      title: 'Worker B',
      sourceChatId: sessionId,
      complexity: 'simple',
      scopeGlobs: ['b.txt'],
      gatePolicy: { designApproval: 'auto', mergeApproval: 'auto' },
      integrationBatchId: batch.batchId,
      targetBranch: chatWt.branchName,
    });

    await writeSpecAndStartWorker(repo, 'wo-a', chatWt.branchName, 'a.txt', 'alpha\n');
    await writeSpecAndStartWorker(repo, 'wo-b', chatWt.branchName, 'b.txt', 'beta\n');

    // Before first merge, no staging worktree exists.
    const wtRoot = path.join(repo, '.crucible-runtime', 'worktrees');
    expect(fs.readdirSync(wtRoot).some((d) => d.startsWith('stage-'))).toBe(false);

    let verifyCalls = 0;
    let reviewCalls = 0;
    const resA = await integrateChatWorker({
      repoRoot: repo,
      item: itemA,
      verifyFn: async (dir) => { verifyCalls += 1; return okVerify(dir); },
      reviewFn: async () => { reviewCalls += 1; return { passed: true, summary: 'LGTM' }; },
    });
    expect(resA.outcome).toBe('STAGED');
    if (resA.outcome !== 'STAGED') return;
    expect(resA.stagedCount).toBe(1);
    expect(resA.totalCount).toBe(2);
    expect(fs.existsSync(getWorktreePath(repo, resA.stagingSlug))).toBe(true);
    expect(fs.existsSync(getWorktreePath(repo, 'wo-a'))).toBe(false);
    expect(fs.existsSync(path.join(chatWt.worktreePath, 'a.txt'))).toBe(false);
    setItemStage(repo, itemA, 'STAGED');

    const resB = await integrateChatWorker({
      repoRoot: repo,
      item: itemB,
      verifyFn: async (dir) => { verifyCalls += 1; return okVerify(dir); },
      reviewFn: async () => { reviewCalls += 1; return { passed: true, summary: 'Combined LGTM' }; },
    });
    expect(resB.outcome).toBe('PROMOTED');
    expect(verifyCalls).toBe(1);
    expect(reviewCalls).toBe(1);
    expect(fs.readFileSync(path.join(chatWt.worktreePath, 'a.txt'), 'utf8')).toBe('alpha\n');
    expect(fs.readFileSync(path.join(chatWt.worktreePath, 'b.txt'), 'utf8')).toBe('beta\n');
    expect(fs.existsSync(getWorktreePath(repo, resA.stagingSlug))).toBe(false);
    expect(fs.existsSync(getWorktreePath(repo, 'wo-b'))).toBe(false);
    expect(git(repo, ['rev-parse', 'HEAD'])).toBe(mainHeadBefore);

    const spans = withStateDb(repo, (db) => db.listExecutionSpans({ chatSessionId: sessionId }));
    const stages = new Set(spans.map((s) => s.stage));
    expect(stages.has('verify_integration')).toBe(true);
    expect(stages.has('review_product')).toBe(true);
    expect(stages.has('merge')).toBe(true);
  });

  it('unlocks intra-batch dependsOn once dependency is STAGED and branches dependent from staging', async () => {
    const repo = makeAtomicGitRepo();
    const sessionId = 's-deps';
    const chatWt = await ensureChatWorktree({ repoRoot: repo, sessionId });
    const batch = resolveOrCreateActiveBatchForChat(repo, sessionId);

    const itemA = submitOrchestratorRequest(repo, {
      slug: 'dep-a',
      title: 'Dep A',
      sourceChatId: sessionId,
      complexity: 'simple',
      scopeGlobs: ['dep-a.txt'],
      specPath: 'specs/dep-a.md',
      skipDesign: true,
      gatePolicy: { designApproval: 'auto', mergeApproval: 'auto' },
      integrationBatchId: batch.batchId,
      targetBranch: chatWt.branchName,
    });
    const itemB = submitOrchestratorRequest(repo, {
      slug: 'dep-b',
      title: 'Dep B',
      sourceChatId: sessionId,
      complexity: 'simple',
      scopeGlobs: ['dep-b.txt'],
      dependsOn: ['dep-a'],
      specPath: 'specs/dep-b.md',
      skipDesign: true,
      gatePolicy: { designApproval: 'auto', mergeApproval: 'auto' },
      integrationBatchId: batch.batchId,
      targetBranch: chatWt.branchName,
    });

    // Before dep-a is staged, dep-b is deferred.
    const planBefore = planOrchestratorDispatch({ items: [itemA, itemB], sessions: [] });
    expect(planBefore.launchable.map((d) => d.slug)).toEqual(['dep-a']);

    await writeSpecAndStartWorker(repo, 'dep-a', chatWt.branchName, 'dep-a.txt', 'from-a\n');
    const stageA = await integrateChatWorker({ repoRoot: repo, item: itemA, verifyFn: okVerify });
    expect(stageA.outcome).toBe('STAGED');
    if (stageA.outcome !== 'STAGED') return;
    const itemAStaged = setItemStage(repo, itemA, 'STAGED');

    // Once dep-a is STAGED in the same batch, dep-b becomes launchable and branches from staging!
    const planAfter = planOrchestratorDispatch({ items: [itemAStaged, itemB], sessions: [] });
    expect(planAfter.launchable.map((d) => d.slug)).toEqual(['dep-b']);

    const baseForB = await resolveWorkerBaseRef(repo, itemB);
    expect(baseForB).toBe(stageA.stagingBranch);

    const wtB = await writeSpecAndStartWorker(repo, 'dep-b', baseForB, 'dep-b.txt', 'from-b\n');
    expect(fs.readFileSync(path.join(wtB, 'dep-a.txt'), 'utf8')).toBe('from-a\n');
  });

  it('keeps dedicated chat worktree untouched on integration failure and cleans up on discardIntegrationBatch', async () => {
    const repo = makeAtomicGitRepo();
    const sessionId = 's-fail';
    const chatWt = await ensureChatWorktree({ repoRoot: repo, sessionId });
    const chatHeadBefore = git(chatWt.worktreePath, ['rev-parse', 'HEAD']);
    const batch = resolveOrCreateActiveBatchForChat(repo, sessionId);

    const itemA = submitOrchestratorRequest(repo, {
      slug: 'fail-a',
      title: 'Fail A',
      sourceChatId: sessionId,
      scopeGlobs: ['fa.txt'],
      gatePolicy: { designApproval: 'auto', mergeApproval: 'auto' },
      integrationBatchId: batch.batchId,
      targetBranch: chatWt.branchName,
    });
    const itemB = submitOrchestratorRequest(repo, {
      slug: 'fail-b',
      title: 'Fail B',
      sourceChatId: sessionId,
      scopeGlobs: ['fb.txt'],
      gatePolicy: { designApproval: 'auto', mergeApproval: 'auto' },
      integrationBatchId: batch.batchId,
      targetBranch: chatWt.branchName,
    });

    await writeSpecAndStartWorker(repo, 'fail-a', chatWt.branchName, 'fa.txt', 'a\n');
    await writeSpecAndStartWorker(repo, 'fail-b', chatWt.branchName, 'fb.txt', 'b\n');

    const resA = await integrateChatWorker({ repoRoot: repo, item: itemA, verifyFn: failVerify });
    expect(resA.outcome).toBe('STAGED');
    setItemStage(repo, itemA, 'STAGED');

    const resB = await integrateChatWorker({ repoRoot: repo, item: itemB, verifyFn: failVerify });
    expect(resB.outcome).toBe('INTEGRATION_FAILED');
    withStateDb(repo, db => {
      const alert = db.listProtocolMessages({ kind: 'product_quality_alert' })[0]!;
      const verification = db.listExecutionSpans({ stage: 'verify_integration', status: 'FAILED' })[0]!;
      expect(JSON.parse(alert.payloadJson)).toMatchObject({
        batchPhase: 'verify', integrationBatchId: batch.batchId, verificationSpanId: verification.spanId,
      });
    }, { readonly: true });
    if (resB.outcome !== 'INTEGRATION_FAILED') return;
    expect(resB.batch.status).toBe('FAILED');
    expect(git(chatWt.worktreePath, ['rev-parse', 'HEAD'])).toBe(chatHeadBefore);
    expect(fs.existsSync(path.join(chatWt.worktreePath, 'fa.txt'))).toBe(false);

    const stagingSlug = resB.batch.stagingSlug!;
    expect(fs.existsSync(getWorktreePath(repo, stagingSlug))).toBe(true);

    const discarded = await discardIntegrationBatch(repo, batch.batchId, 'abort batch');
    expect(discarded.removedStagingWorktree).toBe(true);
    expect(fs.existsSync(getWorktreePath(repo, stagingSlug))).toBe(false);
    expect(git(repo, ['branch', '--list', getBranchName(stagingSlug)])).toBe('');
    expect(git(chatWt.worktreePath, ['rev-parse', 'HEAD'])).toBe(chatHeadBefore);
  });

  it('stops safely in READY_TO_PROMOTE when dedicated chat worktree has uncommitted edits, then retries cleanly', async () => {
    const repo = makeGitRepo();
    const sessionId = 's-dirty';
    const chatWt = await ensureChatWorktree({ repoRoot: repo, sessionId });
    const batch = resolveOrCreateActiveBatchForChat(repo, sessionId);

    const item = submitOrchestratorRequest(repo, {
      slug: 'wo-dirty',
      title: 'Dirty Guard Task',
      sourceChatId: sessionId,
      scopeGlobs: ['feature.txt'],
      gatePolicy: { designApproval: 'auto', mergeApproval: 'auto' },
      integrationBatchId: batch.batchId,
      targetBranch: chatWt.branchName,
    });
    await writeSpecAndStartWorker(repo, 'wo-dirty', chatWt.branchName, 'feature.txt', 'worker output\n');

    // Simulate human editing a file inside the dedicated chat worktree.
    const humanFile = path.join(chatWt.worktreePath, 'human.txt');
    fs.writeFileSync(humanFile, 'human wip\n', 'utf8');

    const res = await integrateChatWorker({ repoRoot: repo, item, verifyFn: okVerify });
    expect(res.outcome).toBe('READY_TO_PROMOTE');
    if (res.outcome !== 'READY_TO_PROMOTE') return;
    expect(res.batch.status).toBe('READY_TO_PROMOTE');
    expect(fs.readFileSync(humanFile, 'utf8')).toBe('human wip\n');
    expect(fs.existsSync(path.join(chatWt.worktreePath, 'feature.txt'))).toBe(false);

    // Human commits their edit, then retries promote.
    git(chatWt.worktreePath, ['add', 'human.txt']);
    git(chatWt.worktreePath, ['commit', '-m', 'chore: human wip']);

    const retried = await retryPromoteIntegrationBatch(repo, batch.batchId, { verifyFn: okVerify });
    expect(retried.outcome).toBe('PROMOTED');
    expect(fs.readFileSync(path.join(chatWt.worktreePath, 'feature.txt'), 'utf8')).toBe('worker output\n');
    expect(fs.readFileSync(humanFile, 'utf8')).toBe('human wip\n');
  });

  it('merges worker -> staging -> chat worktree even when main (repoRoot) has uncommitted changes', async () => {
    const repo = makeGitRepo();
    const sessionId = 's-dirty-main';
    const chatWt = await ensureChatWorktree({ repoRoot: repo, sessionId });
    const batch = resolveOrCreateActiveBatchForChat(repo, sessionId);

    // Dirty repoRoot (main).
    fs.writeFileSync(path.join(repo, 'base.txt'), 'dirty main edit\n', 'utf8');

    const item = submitOrchestratorRequest(repo, {
      slug: 'wo-main-dirty',
      title: 'Main Dirty OK',
      sourceChatId: sessionId,
      scopeGlobs: ['ok.txt'],
      gatePolicy: { designApproval: 'auto', mergeApproval: 'auto' },
      integrationBatchId: batch.batchId,
      targetBranch: chatWt.branchName,
    });
    await writeSpecAndStartWorker(repo, 'wo-main-dirty', chatWt.branchName, 'ok.txt', 'clean merge\n');
    const res = await integrateChatWorker({ repoRoot: repo, item, verifyFn: okVerify });

    expect(res.outcome).toBe('PROMOTED');
    expect(fs.readFileSync(path.join(chatWt.worktreePath, 'ok.txt'), 'utf8')).toBe('clean merge\n');
    expect(fs.readFileSync(path.join(repo, 'base.txt'), 'utf8')).toBe('dirty main edit\n');
  });

  it('cleans up dedicated, staging, and grandchild worktrees/branches on discardChatWorktree', async () => {
    const repo = makeAtomicGitRepo();
    const sessionId = 's-cleanup';
    const chatWt = await ensureChatWorktree({ repoRoot: repo, sessionId });
    const batch = resolveOrCreateActiveBatchForChat(repo, sessionId);

    const itemA = submitOrchestratorRequest(repo, {
      slug: 'cl-a',
      title: 'CL A',
      sourceChatId: sessionId,
      scopeGlobs: ['ca.txt'],
      gatePolicy: { designApproval: 'auto', mergeApproval: 'auto' },
      integrationBatchId: batch.batchId,
      targetBranch: chatWt.branchName,
    });
    submitOrchestratorRequest(repo, {
      slug: 'cl-b',
      title: 'CL B',
      sourceChatId: sessionId,
      scopeGlobs: ['cb.txt'],
      gatePolicy: { designApproval: 'auto', mergeApproval: 'auto' },
      integrationBatchId: batch.batchId,
      targetBranch: chatWt.branchName,
    });

    await writeSpecAndStartWorker(repo, 'cl-a', chatWt.branchName, 'ca.txt', 'a\n');
    await writeSpecAndStartWorker(repo, 'cl-b', chatWt.branchName, 'cb.txt', 'b\n');
    const stagedA = await integrateChatWorker({ repoRoot: repo, item: itemA, verifyFn: okVerify });
    expect(stagedA.outcome).toBe('STAGED');
    if (stagedA.outcome !== 'STAGED') return;

    await discardChatWorktree({ repoRoot: repo, sessionId });

    expect(fs.existsSync(chatWt.worktreePath)).toBe(false);
    expect(fs.existsSync(getWorktreePath(repo, stagedA.stagingSlug))).toBe(false);
    expect(fs.existsSync(getWorktreePath(repo, 'cl-b'))).toBe(false);
    expect(git(repo, ['branch', '--list', stagedA.stagingBranch])).toBe('');
    expect(git(repo, ['branch', '--list', getBranchName('cl-b')])).toBe('');
    expect(withStateDb(repo, (db) => db.getIntegrationBatch(batch.batchId)?.status)).toBe('DISCARDED');
  });

  it('supports nextStageOverride=STAGED in completeOrchestratorSession', () => {
    const repo = makeGitRepo();
    const item = submitOrchestratorRequest(repo, {
      slug: 'wo-stage-override',
      title: 'Stage Override',
      sourceChatId: 's-ovr',
      specPath: 'specs/wo-stage-override.md',
      skipDesign: true,
      gatePolicy: { designApproval: 'auto', mergeApproval: 'auto' },
    });
    const now = new Date().toISOString();
    withStateDb(repo, (db) => {
      db.upsertOrchestratorItem({ ...item, stage: 'MERGING', activeSessionId: 'osess_1', updatedAt: now });
      db.upsertOrchestratorSession({
        id: 'osess_1',
        itemId: item.id,
        slug: item.slug,
        lane: 'merge',
        status: 'RUNNING',
        claimedScopes: [],
        workerRef: 'test',
        startedAt: now,
        endedAt: null,
        note: null,
      });
    });
    const completed = completeOrchestratorSession(repo, {
      sessionId: 'osess_1',
      outcome: 'COMPLETED',
      nextStageOverride: 'STAGED',
      note: 'Staged',
    });
    expect(completed.item.stage).toBe('STAGED');
  });

  it('emits union Target Scope in combined batch spec and keeps all targeted multi-domain test diffs in audit bundle', () => {
    const now = new Date().toISOString();
    const specMd = buildCombinedBatchSpecMarkdown(
      {
        batchId: 'b-test',
        chatSessionId: 's-test',
        chatWorktreeSlug: 'chat-s-test',
        stagingSlug: 'stage-b-test',
        stagingBranch: 'crucible/stage-b-test',
        stagedSlugs: ['wo-sim', 'wo-3d', 'wo-audio'],
        status: 'INTEGRATION_REVIEWING',
        baseCommitSha: 'base0',
        integrationHeadSha: null,
        verifiedChatHeadSha: null,
        verifiedStagingHeadSha: null,
        failureReason: null,
        triageAttempts: 0,
        createdAt: now,
        updatedAt: now,
      },
      [
        {
          id: 'wo-sim', title: 'Sim', purpose: 'Prune sim tests', acceptanceCriteria: ['Keep quantitative tests'],
          domainIds: ['sim'], physicalScopeGlobs: ['simulation/Tests/**'], publicContracts: [], dependsOn: [],
          complexity: 'simple', revision: 1, baselineHash: 'h1', status: 'APPROVED', rulingRef: null,
          nonGoals: [], attachmentIds: [], sessionId: 's-test',
          createdAt: now, updatedAt: now,
        },
        {
          id: 'wo-3d', title: '3D', purpose: 'Prune 3d tests', acceptanceCriteria: ['Keep invariants'],
          domainIds: ['forge-3d'], physicalScopeGlobs: ['forge/3d/verification-test-suites/**', 'simulation/Tests/**'], publicContracts: [], dependsOn: [],
          complexity: 'simple', revision: 1, baselineHash: 'h2', status: 'APPROVED', rulingRef: null,
          nonGoals: [], attachmentIds: [], sessionId: 's-test',
          createdAt: now, updatedAt: now,
        },
        {
          id: 'wo-audio', title: 'Audio', purpose: 'Prune audio tests', acceptanceCriteria: ['Keep contracts'],
          domainIds: ['forge-audio'], physicalScopeGlobs: ['forge/audio/test/**'], publicContracts: [], dependsOn: [],
          complexity: 'simple', revision: 1, baselineHash: 'h3', status: 'APPROVED', rulingRef: null,
          nonGoals: [], attachmentIds: [], sessionId: 's-test',
          createdAt: now, updatedAt: now,
        },
      ],
    );
    expect(specMd).toContain('## Target Scope');
    expect(specMd).toContain('- `simulation/Tests/**`');
    expect(specMd).toContain('- `forge/3d/verification-test-suites/**`');
    expect(specMd).toContain('- `forge/audio/test/**`');
    expect(specMd.match(/`simulation\/Tests\/\*\*`/g)).toHaveLength(1);
  });

  it('builds a scope-aware multi-domain batch audit bundle with companion specs and zero omitted targeted tests', async () => {
    const repo = makeGitRepo();
    const baseSha = git(repo, ['rev-parse', 'HEAD']);
    const now = new Date().toISOString();
    const specMd = buildCombinedBatchSpecMarkdown(
      {
        batchId: 'b-bundle',
        chatSessionId: 's-bundle',
        chatWorktreeSlug: 'chat-s-bundle',
        stagingSlug: 'stage-b-bundle',
        stagingBranch: 'crucible/stage-b-bundle',
        stagedSlugs: ['wo-sim', 'wo-3d', 'wo-audio'],
        status: 'INTEGRATION_REVIEWING',
        baseCommitSha: 'base0',
        integrationHeadSha: null,
        verifiedChatHeadSha: null,
        verifiedStagingHeadSha: null,
        failureReason: null,
        triageAttempts: 0,
        createdAt: now,
        updatedAt: now,
      },
      [
        {
          id: 'wo-sim', title: 'Sim', purpose: 'Prune sim tests', acceptanceCriteria: ['ok'],
          domainIds: ['sim'], physicalScopeGlobs: ['simulation/Tests/**'], publicContracts: [], dependsOn: [],
          complexity: 'simple', revision: 1, baselineHash: 'h1', status: 'APPROVED', rulingRef: null,
          nonGoals: [], attachmentIds: [], sessionId: 's-test',
          createdAt: now, updatedAt: now,
        },
        {
          id: 'wo-3d', title: '3D', purpose: 'Prune 3d tests', acceptanceCriteria: ['ok'],
          domainIds: ['forge-3d'], physicalScopeGlobs: ['forge/3d/verification-test-suites/**'], publicContracts: [], dependsOn: [],
          complexity: 'simple', revision: 1, baselineHash: 'h2', status: 'APPROVED', rulingRef: null,
          nonGoals: [], attachmentIds: [], sessionId: 's-test',
          createdAt: now, updatedAt: now,
        },
        {
          id: 'wo-audio', title: 'Audio', purpose: 'Prune audio tests', acceptanceCriteria: ['ok'],
          domainIds: ['forge-audio'], physicalScopeGlobs: ['forge/audio/test/**'], publicContracts: [], dependsOn: [],
          complexity: 'simple', revision: 1, baselineHash: 'h3', status: 'APPROVED', rulingRef: null,
          nonGoals: [], attachmentIds: [], sessionId: 's-test',
          createdAt: now, updatedAt: now,
        },
      ],
    );
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'wo-sim.md'), '# Sim spec\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'specs', 'wo-3d.md'), '# 3D spec\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'specs', 'wo-audio.md'), '# Audio spec\n', 'utf8');
    fs.mkdirSync(path.join(repo, 'simulation', 'Tests'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'simulation', 'Tests', 'SimTests.cs'), '// SIM_BATCH_MARK\n', 'utf8');
    fs.mkdirSync(path.join(repo, 'forge', '3d', 'verification-test-suites'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'forge', '3d', 'verification-test-suites', 'test_relief.py'), '# PY_BATCH_MARK\n', 'utf8');
    fs.mkdirSync(path.join(repo, 'forge', 'audio', 'test'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'forge', 'audio', 'test', 'audio.test.ts'), '// TS_BATCH_MARK\n', 'utf8');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'multi-domain test pruning batch']);

    const bundle = await buildAuditBundle({
      repoRoot: repo,
      worktreePath: repo,
      baseCommitSha: baseSha,
      specRelPath: '.crucible-runtime/staging-specs/stage-b-bundle.md',
      specContentOverride: specMd,
      maxBundleBytes: 64_000,
    });
    expect(bundle.testRefactorScopeAware).toBe(true);
    expect(bundle.requiredDiffTruncated).toBe(false);
    expect(bundle.prompt).toContain('SIM_BATCH_MARK');
    expect(bundle.prompt).toContain('PY_BATCH_MARK');
    expect(bundle.prompt).toContain('TS_BATCH_MARK');
    expect(bundle.prompt).not.toContain('omitted by default');
  });

  it('refuses retryPromoteIntegrationBatch when a previously staged slug is currently BLOCKED or VERIFY_FAILED', async () => {
    const repo = makeGitRepo();
    await ensureChatWorktree({ repoRoot: repo, sessionId: 's-stale-stage' });
    const batch = resolveOrCreateActiveBatchForChat(repo, 's-stale-stage');
    const itemA = submitOrchestratorRequest(repo, {
      slug: 'wo-a-stale',
      title: 'A',
      sourceChatId: 's-stale-stage',
      specPath: 'specs/wo-a-stale.md',
      skipDesign: true,
      integrationBatchId: batch.batchId,
      gatePolicy: { designApproval: 'auto', mergeApproval: 'auto' },
    });
    const itemB = submitOrchestratorRequest(repo, {
      slug: 'wo-b-stale',
      title: 'B',
      sourceChatId: 's-stale-stage',
      specPath: 'specs/wo-b-stale.md',
      skipDesign: true,
      integrationBatchId: batch.batchId,
      gatePolicy: { designApproval: 'auto', mergeApproval: 'auto' },
    });
    const stagingWt = await startWorktree({ repoRoot: repo, slug: 'stage-stale-check', initSpec: true });
    withStateDb(repo, (db) => {
      db.upsertIntegrationBatch({
        ...batch,
        stagingSlug: 'stage-stale-check',
        stagingBranch: stagingWt.branchName,
        stagedSlugs: ['wo-a-stale', 'wo-b-stale'],
        status: 'FAILED',
        failureReason: 'prior fail',
        updatedAt: new Date().toISOString(),
      });
    });
    setItemStage(repo, itemA, 'STAGED');
    setItemStage(repo, itemB, 'BLOCKED');

    const blockedRes = await retryPromoteIntegrationBatch(repo, batch.batchId, { verifyFn: okVerify });
    expect(blockedRes.outcome).toBe('FAILED');
    if (blockedRes.outcome === 'FAILED') {
      expect(blockedRes.error).toContain('wo-b-stale(BLOCKED)');
    }

    setItemStage(repo, itemB, 'VERIFY_FAILED');
    const failRes = await retryPromoteIntegrationBatch(repo, batch.batchId, { verifyFn: okVerify });
    expect(failRes.outcome).toBe('FAILED');
    if (failRes.outcome === 'FAILED') {
      expect(failRes.error).toContain('wo-b-stale(VERIFY_FAILED)');
    }
  });

  it('formatBatchProductReviewSummary reports unevaluable/payload failures instead of misleading APPROVE', () => {
    const baseTrial: TrialRecord = {
      schemaVersion: 'crucible-task-review-v1',
      slug: 'stage-b-test',
      specPath: 'documents/specifications/stage-b-test.md',
      baseRef: 'crucible/chat-s-test',
      baseCommitSha: '0'.repeat(40),
      candidateCommitSha: '1'.repeat(40),
      mergedCommitSha: null,
      mode: 'audit',
      roundCount: 1,
      quickOnly: false,
      bundleTruncated: false,
      requiredDiffTruncated: false,
      omittedFiles: [],
      deterministicPassed: true,
      overallRecommendation: 'APPROVE',
      canMerge: false,
      pendingEvaluators: [],
      postMergeRegression: false,
      evaluatorResults: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const payloadSummary = formatBatchProductReviewSummary({
      ...baseTrial,
      evaluatorResults: [{
        evaluatorId: 'antigravity', label: 'Gemini', provider: 'agy', model: 'm', effort: 'low', required: true,
        quotaExempt: false, observedModel: null, quotaReason: null,
        status: 'ERROR', durationMs: 0, blackbox: null, audit: null,
        errorMessage: 'AUDIT_PAYLOAD_TOO_LARGE: agy prompt (348143 bytes) exceeds transport ceiling (180000 bytes).',
      }],
    });
    expect(payloadSummary).toContain('incomplete (AUDIT_PAYLOAD_TOO_LARGE)');
    expect(payloadSummary).not.toContain('requested action (APPROVE)');

    const errSummary = formatBatchProductReviewSummary({
      ...baseTrial,
      evaluatorResults: [{
        evaluatorId: 'antigravity', label: 'Gemini', provider: 'agy', model: 'm', effort: 'low', required: true,
        quotaExempt: false, observedModel: null, quotaReason: null,
        status: 'ERROR', durationMs: 0, blackbox: null, audit: null,
        errorMessage: 'CLI connection reset',
      }],
    });
    expect(errSummary).toContain('incomplete (');
    expect(errSummary).toContain('CLI connection reset');
    expect(errSummary).not.toContain('requested action (APPROVE)');

    const fixSummary = formatBatchProductReviewSummary({
      ...baseTrial,
      overallRecommendation: 'FIX',
      evaluatorResults: [{
        evaluatorId: 'antigravity', label: 'Gemini', provider: 'agy', model: 'm', effort: 'low', required: true,
        quotaExempt: false, observedModel: 'm', quotaReason: null,
        status: 'COMPLETED', durationMs: 100, blackbox: null,
        audit: {
          recommendation: 'FIX', conceptualIntegrityScore: 5, summary: 'Real defect', discardRationale: '',
          findings: [{ id: 'F1', severity: 4, category: 'correctness', filePath: 'src/a.ts', summary: 'Bug', action: 'Fix' }],
        },
        errorMessage: null,
      }],
    });
    expect(fixSummary).toBe('Batch product review requested action (FIX).');
  });

  it.each([
    { label: 'brand-new fix worker on FAILED batch', status: 'FAILED' as const, inStaged: false, inEverStaged: false, dependsOn: [] as string[], expectStaging: true },
    { label: 'previously staged worker (in stagedSlugs) on FAILED batch', status: 'FAILED' as const, inStaged: true, inEverStaged: true, dependsOn: [] as string[], expectStaging: false },
    { label: 'previously staged worker (only in everStaged) on FAILED batch', status: 'FAILED' as const, inStaged: false, inEverStaged: true, dependsOn: [] as string[], expectStaging: false },
    { label: 'previously staged worker even with self dep', status: 'STAGING' as const, inStaged: false, inEverStaged: true, dependsOn: ['dep-a'], expectStaging: false },
    { label: 'never-staged worker depending on staged sibling', status: 'STAGING' as const, inStaged: false, inEverStaged: false, dependsOn: ['dep-a'], expectStaging: true },
  ])('resolveWorkerBaseRef: $label', async ({ status, inStaged, inEverStaged, dependsOn, expectStaging }) => {
    const repo = makeGitRepo();
    const sessionId = 's-baseref-matrix';
    const chatWt = await ensureChatWorktree({ repoRoot: repo, sessionId });
    const batch = resolveOrCreateActiveBatchForChat(repo, sessionId);
    const stagingWt = await startWorktree({ repoRoot: repo, slug: 'stage-baseref', baseRef: chatWt.branchName, initSpec: true });

    const stagedSlugs = inStaged ? ['target-wo', 'dep-a'] : ['dep-a'];
    const everStaged = inEverStaged ? ['target-wo', 'dep-a'] : ['dep-a'];
    withStateDb(repo, (db) => {
      db.upsertIntegrationBatch({
        ...batch,
        stagingSlug: 'stage-baseref',
        stagingBranch: stagingWt.branchName,
        stagedSlugs,
        status,
        updatedAt: new Date().toISOString(),
      });
      db.setCache(`batch_ever_staged:${batch.batchId}`, JSON.stringify(everStaged), new Date().toISOString());
    });

    const baseRef = await resolveWorkerBaseRef(repo, {
      slug: 'target-wo',
      sourceChatId: sessionId,
      dependsOn,
      integrationBatchId: batch.batchId,
    });
    expect(baseRef).toBe(expectStaging ? stagingWt.branchName : chatWt.branchName);
  });

  it('preserves STAGED/APPROVED tasks on batch-failure rulings, supports retryBatchOnly, handles partial revision, and includes rulings in batch spec', async () => {
    const repo = makeAtomicGitRepo();
    fs.mkdirSync(path.join(repo, 'docs', 'ontology'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'ESSENTIAL.md'), '# Essential\nTest purpose.\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'docs', 'ontology', 'core.md'),
      '# Ontology: Core\n- **Status:** active\n- **AppliesTo:** src/**\n## Responsibility\nCore domain.\n',
      'utf8',
    );
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'chore: ontology']);

    const sessionId = 's-batch-ruling';
    const chatWt = await ensureChatWorktree({ repoRoot: repo, sessionId });

    const woA = issueOrReviseWorkOrder(repo, {
      id: 'br-a',
      title: 'Batch Task A',
      purpose: 'Add module A.',
      acceptanceCriteria: ['Module A works.'],
      domainIds: ['core'],
      sourceChatId: sessionId,
      sessionId,
    }).workOrder;
    const woB = issueOrReviseWorkOrder(repo, {
      id: 'br-b',
      title: 'Batch Task B',
      purpose: 'Add module B.',
      acceptanceCriteria: ['Module B works.'],
      domainIds: ['core'],
      sourceChatId: sessionId,
      sessionId,
    }).workOrder;

    const batchId = withStateDb(repo, (db) => db.getOrchestratorItemBySlug('br-a')!.integrationBatchId!);
    const wtA = await writeSpecAndStartWorker(repo, 'br-a', chatWt.branchName, 'src/a.ts', 'export const a = 1;\n');
    const shaA = git(wtA, ['rev-parse', 'HEAD']);
    const wtB = await writeSpecAndStartWorker(repo, 'br-b', chatWt.branchName, 'src/b.ts', 'export const b = 2;\n');
    const shaB = git(wtB, ['rev-parse', 'HEAD']);

    recordQualityVerdict(repo, { workOrderId: 'br-a', revision: woA.revision, baselineHash: woA.baselineHash, headSha: shaA, changedFiles: ['src/a.ts'], summary: 'Approved A' });
    recordQualityVerdict(repo, { workOrderId: 'br-b', revision: woB.revision, baselineHash: woB.baselineHash, headSha: shaB, changedFiles: ['src/b.ts'], summary: 'Approved B' });

    const itemA = withStateDb(repo, (db) => db.getOrchestratorItemBySlug('br-a')!);
    const itemB = withStateDb(repo, (db) => db.getOrchestratorItemBySlug('br-b')!);

    const stageA = await integrateChatWorker({ repoRoot: repo, item: itemA, verifyFn: okVerify });
    expect(stageA.outcome).toBe('STAGED');
    setItemStage(repo, itemA, 'STAGED');

    const failB = await integrateChatWorker({
      repoRoot: repo,
      item: itemB,
      verifyFn: okVerify,
      reviewFn: async () => ({ passed: false, summary: 'Batch review false negative' }),
    });
    expect(failB.outcome).toBe('INTEGRATION_FAILED');
    setItemStage(repo, itemB, 'STAGED');
    // Re-trigger alert semantics via the batch alert emitted above; both items were placed on BLOCKED HOLD with 0 invariant violations.
    const alertAfterFail = withStateDb(repo, (db) =>
      db.listProtocolMessages({ kind: 'product_quality_alert', status: 'OPEN' })[0]!,
    );
    expect(alertAfterFail).toBeDefined();
    expect(JSON.parse(alertAfterFail.payloadJson)).toMatchObject({ integrationBatchId: batchId, batchPhase: 'review' });
    // Restore br-b to BLOCKED matching emitBatchFailureAlertBestEffort (simulate tick not overwriting).
    withStateDb(repo, (db) => {
      const it = db.getOrchestratorItemBySlug('br-b')!;
      if (it.stage === 'STAGED') {
        db.upsertOrchestratorItem({ ...it, stage: 'BLOCKED', blockedReason: `HOLD (${alertAfterFail.id}): Batch review false negative` });
        const b = db.getIntegrationBatch(batchId)!;
        db.upsertIntegrationBatch({ ...b, stagedSlugs: b.stagedSlugs.filter((s) => s !== 'br-b') });
      }
    });
    expect(checkStateInvariants(repo)).toEqual([]);

    // Resolve batch alert implicitly WITHOUT revision -> both stay STAGED & APPROVED, batch stays retryable!
    const ruled = recordProductRuling(repo, {
      triggerKind: 'product_quality_alert',
      triggerId: alertAfterFail.id,
      affectedWorkOrders: ['br-a', 'br-b'],
      decisionSummary: 'Retry batch after fixing review gate.',
      rationale: 'Both individual workers are already approved.',
      criteriaUpdates: ['Treat clean batch review as promotable.'],
      retryBatchOnly: true,
    });
    expect(ruled.preservedStagedWorkOrders).toEqual(['br-a', 'br-b']);
    expect(ruled.retryableBatchIds).toEqual([batchId]);
    expect(checkStateInvariants(repo)).toEqual([]);

    withStateDb(repo, (db) => {
      expect(db.getWorkOrder('br-a')?.status).toBe('APPROVED');
      expect(db.getWorkOrder('br-b')?.status).toBe('APPROVED');
      expect(db.getOrchestratorItemBySlug('br-a')?.stage).toBe('STAGED');
      expect(db.getOrchestratorItemBySlug('br-b')?.stage).toBe('STAGED');
      const b = db.getIntegrationBatch(batchId)!;
      expect(b.status).toBe('FAILED');
      expect(b.triageAttempts).toBe(0);
      expect([...b.stagedSlugs].sort()).toEqual(['br-a', 'br-b']);
    });

    // Combined batch spec includes active coordinator rulings.
    const combinedSpec = buildCombinedBatchSpecMarkdown(
      withStateDb(repo, (db) => db.getIntegrationBatch(batchId)!),
      withStateDb(repo, (db) => [db.getWorkOrder('br-a')!, db.getWorkOrder('br-b')!]),
      [ruled.ruling],
    );
    expect(combinedSpec).toContain('## Active Coordinator Rulings');
    expect(combinedSpec).toContain(ruled.ruling.id);
    expect(combinedSpec).toContain('Treat clean batch review as promotable.');

    // Partial revision test: revising br-b moves ONLY br-b to IMPL_QUEUED while keeping br-a STAGED and batch STAGING.
    const alertPartial = recordProductQualityAlert(repo, {
      workOrderId: 'br-a',
      affectedWorkOrders: ['br-a', 'br-b'],
      category: 'contract-gap',
      productImpactSummary: 'Batch integration review failed: tweak B only.',
      contractGap: 'B needs small adjustment.',
      integrationBatchId: batchId,
      batchPhase: 'review',
    });
    const partialRuling = recordProductRuling(repo, {
      triggerKind: 'product_quality_alert',
      triggerId: alertPartial.id,
      affectedWorkOrders: ['br-a', 'br-b'],
      decisionSummary: 'Revise B only and keep A staged.',
      rationale: 'A needs no changes.',
      workOrderRevisions: [{
        id: 'br-b',
        title: 'Batch Task B v2',
        purpose: 'Add adjusted module B.',
        acceptanceCriteria: ['Adjusted module B works.'],
        domainIds: ['core'],
      }],
    });
    expect(partialRuling.preservedStagedWorkOrders).toEqual(['br-a']);
    expect(partialRuling.retryableBatchIds).toBeUndefined();
    withStateDb(repo, (db) => {
      expect(db.getOrchestratorItemBySlug('br-a')?.stage).toBe('STAGED');
      expect(db.getOrchestratorItemBySlug('br-b')?.stage).toBe('IMPL_QUEUED');
      expect(db.getIntegrationBatch(batchId)?.status).toBe('STAGING');
    });
    expect(checkStateInvariants(repo)).toEqual([]);

    // Now re-run br-b and promote cleanly? Verify via a separate clean promotion test for retryBatchOnly:
    const wtB2 = await writeSpecAndStartWorker(repo, 'br-b', chatWt.branchName, 'src/b.ts', 'export const b = 22;\n');
    const woB2 = withStateDb(repo, (db) => db.getWorkOrder('br-b')!);
    recordQualityVerdict(repo, {
      workOrderId: 'br-b',
      revision: woB2.revision,
      baselineHash: woB2.baselineHash,
      headSha: git(wtB2, ['rev-parse', 'HEAD']),
      changedFiles: ['src/b.ts'],
      summary: 'Approved B v2',
    });
    const promoted = await integrateChatWorker({
      repoRoot: repo,
      item: withStateDb(repo, (db) => db.getOrchestratorItemBySlug('br-b')!),
      verifyFn: okVerify,
      reviewFn: async () => ({ passed: true, summary: 'Batch approved' }),
    });
    expect(promoted.outcome).toBe('PROMOTED');
    expect(checkStateInvariants(repo)).toEqual([]);
  });

  it('detects ghost diffs from cancelled staged tasks, fails closed, and rebuilds clean staging when all prior staged tasks are cancelled', async () => {
    const repo = makeAtomicGitRepo();
    fs.mkdirSync(path.join(repo, 'docs', 'ontology'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'ESSENTIAL.md'), '# Essential\nGhost diff test.\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'docs', 'ontology', 'core.md'),
      '# Ontology: Core\n- **Status:** active\n- **AppliesTo:** src/**\n## Responsibility\nCore domain.\n',
      'utf8',
    );
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'chore: ontology']);

    const sessionId = 's-ghost-diff';
    const chatWt = await ensureChatWorktree({ repoRoot: repo, sessionId });

    const woA = issueOrReviseWorkOrder(repo, {
      id: 'gh-a',
      title: 'Ghost A',
      purpose: 'Add A.',
      acceptanceCriteria: ['A exists.'],
      domainIds: ['core'],
      sourceChatId: sessionId,
      sessionId,
    }).workOrder;
    const woB = issueOrReviseWorkOrder(repo, {
      id: 'gh-b',
      title: 'Ghost B',
      purpose: 'Add B.',
      acceptanceCriteria: ['B exists.'],
      domainIds: ['core'],
      sourceChatId: sessionId,
      sessionId,
    }).workOrder;

    const batchId = withStateDb(repo, (db) => db.getOrchestratorItemBySlug('gh-a')!.integrationBatchId!);
    const wtA = await writeSpecAndStartWorker(repo, 'gh-a', chatWt.branchName, 'src/gh-a.ts', 'export const a = 1;\n');
    const wtB = await writeSpecAndStartWorker(repo, 'gh-b', chatWt.branchName, 'src/gh-b.ts', 'export const b = 2;\n');
    recordQualityVerdict(repo, { workOrderId: 'gh-a', revision: woA.revision, baselineHash: woA.baselineHash, headSha: git(wtA, ['rev-parse', 'HEAD']), changedFiles: ['src/gh-a.ts'], summary: 'OK A' });
    recordQualityVerdict(repo, { workOrderId: 'gh-b', revision: woB.revision, baselineHash: woB.baselineHash, headSha: git(wtB, ['rev-parse', 'HEAD']), changedFiles: ['src/gh-b.ts'], summary: 'OK B' });

    const itemA = withStateDb(repo, (db) => db.getOrchestratorItemBySlug('gh-a')!);
    const stageA = await integrateChatWorker({ repoRoot: repo, item: itemA, verifyFn: okVerify });
    expect(stageA.outcome).toBe('STAGED');
    setItemStage(repo, itemA, 'STAGED');

    // Cancel already-staged gh-a via cancelWorkOrder -> evicted from stagedSlugs & exposed as orphanedStagedSlugs.
    cancelWorkOrder(repo, 'gh-a', 'No longer needed');
    const batchAfterCancelA = withStateDb(repo, (db) => db.getIntegrationBatch(batchId)!);
    expect(batchAfterCancelA.stagedSlugs).not.toContain('gh-a');
    expect(findOrphanedStagedSlugs(repo, batchAfterCancelA)).toEqual(['gh-a']);

    const view = getOrchestratorLogicalView(repo, undefined, { sessionId });
    expect(view.integrationBatches?.find((b) => b.batchId === batchId)?.orphanedStagedSlugs).toEqual(['gh-a']);

    // Staging gh-b while gh-a was the ONLY prior staged task recreates clean staging worktree (wiping gh-a's commit!).
    const itemB = withStateDb(repo, (db) => db.getOrchestratorItemBySlug('gh-b')!);
    const stageB = await integrateChatWorker({
      repoRoot: repo,
      item: itemB,
      verifyFn: okVerify,
      reviewFn: async ({ stagingWorktreePath }) => {
        expect(fs.existsSync(path.join(stagingWorktreePath, 'src', 'gh-a.ts'))).toBe(false);
        expect(fs.existsSync(path.join(stagingWorktreePath, 'src', 'gh-b.ts'))).toBe(true);
        return { passed: true, summary: 'Clean staging verified' };
      },
    });
    expect(stageB.outcome).toBe('PROMOTED');
    expect(fs.existsSync(path.join(chatWt.worktreePath, 'src', 'gh-a.ts'))).toBe(false);
    expect(fs.existsSync(path.join(chatWt.worktreePath, 'src', 'gh-b.ts'))).toBe(true);

    // Also verify retryPromoteIntegrationBatch fails closed when one of multiple staged tasks is cancelled via cancelOrchestratorItem.
    const sessionId2 = 's-ghost-failclosed';
    const chatWt2 = await ensureChatWorktree({ repoRoot: repo, sessionId: sessionId2 });
    const woC = issueOrReviseWorkOrder(repo, { id: 'gh-c', title: 'C', purpose: 'C', acceptanceCriteria: ['C'], domainIds: ['core'], sourceChatId: sessionId2, sessionId: sessionId2 }).workOrder;
    const woD = issueOrReviseWorkOrder(repo, { id: 'gh-d', title: 'D', purpose: 'D', acceptanceCriteria: ['D'], domainIds: ['core'], sourceChatId: sessionId2, sessionId: sessionId2 }).workOrder;
    const batchId2 = withStateDb(repo, (db) => db.getOrchestratorItemBySlug('gh-c')!.integrationBatchId!);
    const wtC = await writeSpecAndStartWorker(repo, 'gh-c', chatWt2.branchName, 'src/gh-c.ts', 'export const c = 1;\n');
    const wtD = await writeSpecAndStartWorker(repo, 'gh-d', chatWt2.branchName, 'src/gh-d.ts', 'export const d = 2;\n');
    recordQualityVerdict(repo, { workOrderId: 'gh-c', revision: woC.revision, baselineHash: woC.baselineHash, headSha: git(wtC, ['rev-parse', 'HEAD']), changedFiles: ['src/gh-c.ts'], summary: 'OK C' });
    recordQualityVerdict(repo, { workOrderId: 'gh-d', revision: woD.revision, baselineHash: woD.baselineHash, headSha: git(wtD, ['rev-parse', 'HEAD']), changedFiles: ['src/gh-d.ts'], summary: 'OK D' });

    const itemC = withStateDb(repo, (db) => db.getOrchestratorItemBySlug('gh-c')!);
    const itemD = withStateDb(repo, (db) => db.getOrchestratorItemBySlug('gh-d')!);
    expect((await integrateChatWorker({ repoRoot: repo, item: itemC, verifyFn: okVerify })).outcome).toBe('STAGED');
    setItemStage(repo, itemC, 'STAGED');
    expect((await integrateChatWorker({ repoRoot: repo, item: itemD, verifyFn: okVerify, reviewFn: async () => ({ passed: false, summary: 'fail' }) })).outcome).toBe('INTEGRATION_FAILED');
    setItemStage(repo, itemD, 'STAGED');

    cancelOrchestratorItem(repo, 'gh-c', 'Cancel staged C');
    const retryRes = await retryPromoteIntegrationBatch(repo, batchId2, { verifyFn: okVerify });
    expect(retryRes.outcome).toBe('FAILED');
    if (retryRes.outcome === 'FAILED') {
      expect(retryRes.error).toContain('gh-c');
      expect(retryRes.error).toContain('crucible chat-wt batch-discard');
    }
    const orphanAlerts = withStateDb(repo, (db) =>
      db.listProtocolMessages({ kind: 'product_quality_alert', status: 'OPEN' })
        .filter((m) => m.payloadJson.includes('gh-c')),
    );
    expect(orphanAlerts.length).toBeGreaterThan(0);

    // Dirty staging worktree on a fresh clean batch must mark batch FAILED and emit a product_quality_alert.
    const dirtyRepo = makeAtomicGitRepo();
    fs.mkdirSync(path.join(dirtyRepo, 'docs', 'ontology'), { recursive: true });
    fs.writeFileSync(path.join(dirtyRepo, 'ESSENTIAL.md'), '# Essential\nDirty staging test.\n', 'utf8');
    fs.writeFileSync(path.join(dirtyRepo, 'docs', 'ontology', 'core.md'), '# Ontology: Core\n- **Status:** active\n- **AppliesTo:** src/**\n## Responsibility\nCore\n', 'utf8');
    const sessionId3 = 's-dirty-alert';
    const chatWt3 = await ensureChatWorktree({ repoRoot: dirtyRepo, sessionId: sessionId3 });
    const woE = issueOrReviseWorkOrder(dirtyRepo, { id: 'dr-e', title: 'E', purpose: 'E', acceptanceCriteria: ['E'], domainIds: ['core'], sourceChatId: sessionId3, sessionId: sessionId3 }).workOrder;
    const wtE = await writeSpecAndStartWorker(dirtyRepo, 'dr-e', chatWt3.branchName, 'src/dr-e.ts', 'export const e = 1;\n');
    recordQualityVerdict(dirtyRepo, { workOrderId: 'dr-e', revision: woE.revision, baselineHash: woE.baselineHash, headSha: git(wtE, ['rev-parse', 'HEAD']), changedFiles: ['src/dr-e.ts'], summary: 'OK E' });
    const itemE = withStateDb(dirtyRepo, (db) => db.getOrchestratorItemBySlug('dr-e')!);
    const batchId3 = itemE.integrationBatchId!;
    const woF = issueOrReviseWorkOrder(dirtyRepo, { id: 'dr-f', title: 'F', purpose: 'F', acceptanceCriteria: ['F'], domainIds: ['core'], sourceChatId: sessionId3, sessionId: sessionId3 }).workOrder;
    const wtF = await writeSpecAndStartWorker(dirtyRepo, 'dr-f', chatWt3.branchName, 'src/dr-f.ts', 'export const f = 2;\n');
    recordQualityVerdict(dirtyRepo, { workOrderId: 'dr-f', revision: woF.revision, baselineHash: woF.baselineHash, headSha: git(wtF, ['rev-parse', 'HEAD']), changedFiles: ['src/dr-f.ts'], summary: 'OK F' });
    const itemF = withStateDb(dirtyRepo, (db) => db.getOrchestratorItemBySlug('dr-f')!);
    expect((await integrateChatWorker({ repoRoot: dirtyRepo, item: itemE, verifyFn: okVerify })).outcome).toBe('STAGED');
    setItemStage(dirtyRepo, itemE, 'STAGED');
    expect((await integrateChatWorker({ repoRoot: dirtyRepo, item: itemF, verifyFn: okVerify, reviewFn: async () => ({ passed: false, summary: 'fail' }) })).outcome).toBe('INTEGRATION_FAILED');
    // Resolve the review-failure alert via retryBatchOnly so both members and batch3.stagedSlugs are restored cleanly.
    const priorAlert = withStateDb(dirtyRepo, (db) =>
      db.listProtocolMessages({ kind: 'product_quality_alert', status: 'OPEN' })[0]!,
    );
    recordProductRuling(dirtyRepo, {
      triggerKind: 'product_quality_alert',
      triggerId: priorAlert.id,
      affectedWorkOrders: ['dr-e', 'dr-f'],
      decisionSummary: 'Retry batch promotion to test dirty staging guard',
      rationale: 'Test setup',
      retryBatchOnly: true,
    });
    const batch3 = withStateDb(dirtyRepo, (db) => db.getIntegrationBatch(batchId3)!);
    const actualStagingWtPath3 = path.join(dirtyRepo, '.crucible-runtime', 'worktrees', batch3.stagingSlug!);
    fs.writeFileSync(path.join(actualStagingWtPath3, 'dirty.txt'), 'uncommitted\n', 'utf8');
    const dirtyRes = await retryPromoteIntegrationBatch(dirtyRepo, batchId3, { verifyFn: okVerify });
    expect(dirtyRes.outcome).toBe('INTEGRATION_FAILED');
    const dirtyAlerts = withStateDb(dirtyRepo, (db) =>
      db.listProtocolMessages({ kind: 'product_quality_alert', status: 'OPEN' })
        .filter((m) => m.payloadJson.includes('uncommitted changes')),
    );
    expect(dirtyAlerts.length).toBeGreaterThan(0);
  });
});

describe('Streaming Promotion + Deferred Integration Check (default)', () => {
  function setupOntologyRepo(extraConfig?: Record<string, unknown>): string {
    const repo = makeGitRepo();
    if (extraConfig) {
      fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify({
        schemaVersion: 'crucible-config-v1',
        maxProductionLines: 0,
        maxTaskNetLines: 0,
        evaluatorTimeoutMs: 30000,
        verifyCommands: [],
        ...extraConfig,
      }), 'utf8');
    }
    fs.mkdirSync(path.join(repo, 'docs', 'ontology'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'ESSENTIAL.md'), '# Essential\nStreaming integration.\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'docs', 'ontology', 'core.md'),
      '# Ontology: Core\n- **Status:** active\n- **AppliesTo:** src/**\n## Responsibility\nCore domain.\n',
      'utf8',
    );
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'chore: ontology']);
    return repo;
  }

  it('runs broad grants in separate Git worktrees and integrates one chat at a time without advancing main', async () => {
    const repo = setupOntologyRepo();
    fs.writeFileSync(path.join(repo, 'docs/ontology/core.md'),
      '# Ontology: Core\n- **Status:** active\n- **AppliesTo:** engine/**, assets/**\n## Responsibility\nScene rendering.\n');
    git(repo, ['add', 'docs/ontology/core.md']);
    git(repo, ['commit', '-m', 'chore: shared rendering domain']);
    const before = git(repo, ['rev-parse', 'main']);
    const targets = new Map<string, string>();
    for (const id of ['fish', 'map']) {
      const sessionId = 's-' + id;
      const chat = await ensureChatWorktree({ repoRoot: repo, sessionId });
      targets.set(id, chat.worktreePath);
      issueOrReviseWorkOrder(repo, {
        id, title: id, purpose: 'Improve scene', acceptanceCriteria: ['Scene renders'],
        domainIds: ['core'], sourceChatId: sessionId, sessionId,
      });
    }
    const impl = await runOrchestratorTick(repo, { adapters: { runImpl: async ({ item }) => {
      const baseRef = await resolveWorkerBaseRef(repo, item);
      const { worktreePath } = await startWorktree({ repoRoot: repo, slug: item.slug, baseRef });
      const file = 'engine/' + item.slug + '.txt';
      fs.mkdirSync(path.join(worktreePath, 'engine'), { recursive: true });
      fs.writeFileSync(path.join(worktreePath, file), item.slug);
      // Generated WorkOrders live outside the tracked product tree.
      git(worktreePath, ['add', file]);
      expect(git(worktreePath, ['diff', '--cached', '--name-only'])).toBe(file);
      git(worktreePath, ['commit', '-m', 'feat: ' + item.slug]);
      const order = withStateDb(repo, db => db.getWorkOrder(item.slug)!);
      recordQualityVerdict(repo, { workOrderId: item.slug, revision: order.revision,
        baselineHash: order.baselineHash, headSha: git(worktreePath, ['rev-parse', 'HEAD']), changedFiles: [file], summary: 'OK' });
      return { outcome: 'COMPLETED' };
    } } });
    expect(impl.results.map(r => r.error ?? r.outcome)).toEqual(['COMPLETED', 'COMPLETED']);
    for (let n = 0; n < 2; n++) {
      const pass = await runOrchestratorTick(repo, { adapters: { runMerge: async ({ item }) => {
        const result = await integrateChatWorker({ repoRoot: repo, item, verifyFn: okVerify });
        if (result.outcome !== 'PROMOTED') throw new Error(JSON.stringify(result));
        return { outcome: 'COMPLETED' };
      } } });
      expect(pass.results.map(r => r.error ?? r.lane)).toEqual(['merge']);
    }
    for (const [id, dir] of targets) {
      expect(fs.readdirSync(path.join(dir, 'engine'))).toEqual([id + '.txt']);
    }
    expect(git(repo, ['rev-parse', 'main'])).toBe(before);
  });

  it('stream-merges each approved worker immediately with zero staging worktrees, then runs deferred verify+review once', async () => {
    const repo = setupOntologyRepo();
    const mainHeadBefore = git(repo, ['rev-parse', 'HEAD']);
    const sessionId = 's-stream-basic';
    const chatWt = await ensureChatWorktree({ repoRoot: repo, sessionId });

    const woA = issueOrReviseWorkOrder(repo, { id: 'st-a', title: 'A', purpose: 'Add A', acceptanceCriteria: ['A'], domainIds: ['core'], sourceChatId: sessionId, sessionId }).workOrder;
    const woB = issueOrReviseWorkOrder(repo, { id: 'st-b', title: 'B', purpose: 'Add B', acceptanceCriteria: ['B'], domainIds: ['core'], sourceChatId: sessionId, sessionId }).workOrder;
    const wtA = await writeSpecAndStartWorker(repo, 'st-a', chatWt.branchName, 'src/st-a.ts', 'export const a = 1;\n');
    const wtB = await writeSpecAndStartWorker(repo, 'st-b', chatWt.branchName, 'src/st-b.ts', 'export const b = 2;\n');
    recordQualityVerdict(repo, { workOrderId: 'st-a', revision: woA.revision, baselineHash: woA.baselineHash, headSha: git(wtA, ['rev-parse', 'HEAD']), changedFiles: ['src/st-a.ts'], summary: 'OK A' });
    recordQualityVerdict(repo, { workOrderId: 'st-b', revision: woB.revision, baselineHash: woB.baselineHash, headSha: git(wtB, ['rev-parse', 'HEAD']), changedFiles: ['src/st-b.ts'], summary: 'OK B' });

    const itemA = withStateDb(repo, (db) => db.getOrchestratorItemBySlug('st-a')!);
    const itemB = withStateDb(repo, (db) => db.getOrchestratorItemBySlug('st-b')!);
    let verifyCalls = 0;
    let reviewCalls = 0;

    const resA = await integrateChatWorker({
      repoRoot: repo,
      item: itemA,
      verifyFn: async (dir) => { verifyCalls += 1; return okVerify(dir); },
      reviewFn: async () => { reviewCalls += 1; return { passed: true, summary: 'ok' }; },
    });
    expect(resA.outcome).toBe('PROMOTED');
    if (resA.outcome !== 'PROMOTED') return;
    expect(resA.deferredIntegrationPending).toBe(true);
    expect(resA.promotedCount).toBe(1);
    expect(resA.totalCount).toBe(2);
    expect(resA.batch.status).toBe('COLLECTING');
    expect(resA.batch.stagingSlug).toBeNull();
    expect(verifyCalls).toBe(0);
    expect(reviewCalls).toBe(0);
    expect(fs.readFileSync(path.join(chatWt.worktreePath, 'src', 'st-a.ts'), 'utf8')).toBe('export const a = 1;\n');
    expect(fs.readdirSync(path.join(repo, '.crucible-runtime', 'worktrees')).some((d) => d.startsWith('stage-'))).toBe(false);
    expect(checkStateInvariants(repo)).toEqual([]);

    const resB = await integrateChatWorker({
      repoRoot: repo,
      item: itemB,
      verifyFn: async (dir) => { verifyCalls += 1; return okVerify(dir); },
      reviewFn: async () => { reviewCalls += 1; return { passed: true, summary: 'deferred ok' }; },
    });
    expect(resB.outcome).toBe('PROMOTED');
    if (resB.outcome !== 'PROMOTED') return;
    expect(resB.batch.status).toBe('PROMOTED');
    expect(verifyCalls).toBe(1);
    expect(reviewCalls).toBe(1);
    expect(fs.readFileSync(path.join(chatWt.worktreePath, 'src', 'st-b.ts'), 'utf8')).toBe('export const b = 2;\n');
    expect(git(repo, ['rev-parse', 'HEAD'])).toBe(mainHeadBefore);
    expect(checkStateInvariants(repo)).toEqual([]);
  });

  it('unblocks dependsOn once dependency is MERGED in streaming mode and branches dependent from chat worktree', async () => {
    const repo = makeGitRepo();
    const sessionId = 's-stream-deps';
    const chatWt = await ensureChatWorktree({ repoRoot: repo, sessionId });
    const batch = resolveOrCreateActiveBatchForChat(repo, sessionId);

    const itemA = submitOrchestratorRequest(repo, {
      slug: 'sdep-a',
      title: 'SDep A',
      sourceChatId: sessionId,
      scopeGlobs: ['sdep-a.txt'],
      specPath: 'specs/sdep-a.md',
      skipDesign: true,
      gatePolicy: { designApproval: 'auto', mergeApproval: 'auto' },
      integrationBatchId: batch.batchId,
      targetBranch: chatWt.branchName,
    });
    const itemB = submitOrchestratorRequest(repo, {
      slug: 'sdep-b',
      title: 'SDep B',
      sourceChatId: sessionId,
      scopeGlobs: ['sdep-b.txt'],
      dependsOn: ['sdep-a'],
      specPath: 'specs/sdep-b.md',
      skipDesign: true,
      gatePolicy: { designApproval: 'auto', mergeApproval: 'auto' },
      integrationBatchId: batch.batchId,
      targetBranch: chatWt.branchName,
    });

    await writeSpecAndStartWorker(repo, 'sdep-a', chatWt.branchName, 'sdep-a.txt', 'from-stream-a\n');
    const resA = await integrateChatWorker({ repoRoot: repo, item: itemA, verifyFn: okVerify });
    expect(resA.outcome).toBe('PROMOTED');
    const itemAMerged = withStateDb(repo, (db) => db.getOrchestratorItemBySlug('sdep-a')!);
    expect(itemAMerged.stage).toBe('MERGED');

    const planAfter = planOrchestratorDispatch({ items: [itemAMerged, itemB], sessions: [] });
    expect(planAfter.launchable.map((d) => d.slug)).toEqual(['sdep-b']);

    const baseForB = await resolveWorkerBaseRef(repo, itemB);
    expect(baseForB).toBe(chatWt.branchName);
    const wtB = await writeSpecAndStartWorker(repo, 'sdep-b', baseForB, 'sdep-b.txt', 'from-stream-b\n');
    expect(fs.readFileSync(path.join(wtB, 'sdep-a.txt'), 'utf8')).toBe('from-stream-a\n');
  });

  it('does not send a missing committer during rebase to conflict recovery', async () => {
    const repo = makeGitRepo();
    const sessionId = 's-rebase-identity';
    const chat = await ensureChatWorktree({ repoRoot: repo, sessionId });
    const batch = resolveOrCreateActiveBatchForChat(repo, sessionId);
    const item = submitOrchestratorRequest(repo, {
      slug: 'identity-task', title: 'Identity', sourceChatId: sessionId, scopeGlobs: ['worker.txt'],
      gatePolicy: { designApproval: 'auto', mergeApproval: 'auto' },
      integrationBatchId: batch.batchId, targetBranch: chat.branchName,
    });
    const wt = await writeSpecAndStartWorker(repo, item.slug, chat.branchName, 'worker.txt', 'worker\n');
    const head = git(wt, ['rev-parse', 'HEAD']);
    git(chat.worktreePath, ['commit', '--allow-empty', '-m', 'advance chat']);
    const target = git(chat.worktreePath, ['rev-parse', 'HEAD']);
    try {
      vi.stubEnv('GIT_COMMITTER_NAME', ' ');
      const result = await integrateChatWorker({ repoRoot: repo, item, verifyFn: okVerify });
      expect(result.outcome).toBe('FAILED');
      if (result.outcome !== 'FAILED') throw new Error('expected rebase failure');
      expect(result.recoverable).toBe(false);
      expect(result.error).toMatch(/^Rebase failed for "identity-task"/);
      expect(classifyMergeFailure(result.error)).toBe('fatal');
      expect(deriveBatchFailureKey(result.error)).toBe('rebase_failed');
    } finally {
      vi.unstubAllEnvs();
    }
    expect(git(wt, ['rev-parse', 'HEAD'])).toBe(head);
    expect(git(wt, ['branch', '--show-current'])).toBe('crucible/identity-task');
    expect(git(chat.worktreePath, ['rev-parse', 'HEAD'])).toBe(target);
  });

  it('returns recoverable FAILED on second-worker rebase conflict while keeping chat worktree clean', async () => {
    const repo = makeGitRepo();
    const sessionId = 's-stream-conflict';
    const chatWt = await ensureChatWorktree({ repoRoot: repo, sessionId });
    const batch = resolveOrCreateActiveBatchForChat(repo, sessionId);

    const itemA = submitOrchestratorRequest(repo, {
      slug: 'scf-a',
      title: 'A',
      sourceChatId: sessionId,
      scopeGlobs: ['shared.txt'],
      gatePolicy: { designApproval: 'auto', mergeApproval: 'auto' },
      integrationBatchId: batch.batchId,
      targetBranch: chatWt.branchName,
    });
    const itemB = submitOrchestratorRequest(repo, {
      slug: 'scf-b',
      title: 'B',
      sourceChatId: sessionId,
      scopeGlobs: ['shared.txt'],
      gatePolicy: { designApproval: 'auto', mergeApproval: 'auto' },
      integrationBatchId: batch.batchId,
      targetBranch: chatWt.branchName,
    });

    await writeSpecAndStartWorker(repo, 'scf-a', chatWt.branchName, 'shared.txt', 'from A\n');
    await writeSpecAndStartWorker(repo, 'scf-b', chatWt.branchName, 'shared.txt', 'from B\n');

    expect((await integrateChatWorker({ repoRoot: repo, item: itemA, verifyFn: okVerify })).outcome).toBe('PROMOTED');
    const chatHeadAfterA = git(chatWt.worktreePath, ['rev-parse', 'HEAD']);

    const resB = await integrateChatWorker({ repoRoot: repo, item: itemB, verifyFn: okVerify });
    expect(resB.outcome).toBe('FAILED');
    if (resB.outcome !== 'FAILED') return;
    expect(resB.recoverable).toBe(true);
    expect(git(chatWt.worktreePath, ['rev-parse', 'HEAD'])).toBe(chatHeadAfterA);
    expect(fs.readFileSync(path.join(chatWt.worktreePath, 'shared.txt'), 'utf8')).toBe('from A\n');
  });

  it('handles deferred failure via both retryBatchOnly and fix-task reactivation, and honors deferredIntegrationReview=false', async () => {
    const repo = setupOntologyRepo();
    const sessionId = 's-stream-recover';
    const chatWt = await ensureChatWorktree({ repoRoot: repo, sessionId });

    const woA = issueOrReviseWorkOrder(repo, { id: 'srx-a', title: 'A', purpose: 'A', acceptanceCriteria: ['A'], domainIds: ['core'], sourceChatId: sessionId, sessionId }).workOrder;
    const woB = issueOrReviseWorkOrder(repo, { id: 'srx-b', title: 'B', purpose: 'B', acceptanceCriteria: ['B'], domainIds: ['core'], sourceChatId: sessionId, sessionId }).workOrder;
    const wtA = await writeSpecAndStartWorker(repo, 'srx-a', chatWt.branchName, 'src/srx-a.ts', 'export const a = 1;\n');
    const wtB = await writeSpecAndStartWorker(repo, 'srx-b', chatWt.branchName, 'src/srx-b.ts', 'export const b = 2;\n');
    recordQualityVerdict(repo, { workOrderId: 'srx-a', revision: woA.revision, baselineHash: woA.baselineHash, headSha: git(wtA, ['rev-parse', 'HEAD']), changedFiles: ['src/srx-a.ts'], summary: 'OK A' });
    recordQualityVerdict(repo, { workOrderId: 'srx-b', revision: woB.revision, baselineHash: woB.baselineHash, headSha: git(wtB, ['rev-parse', 'HEAD']), changedFiles: ['src/srx-b.ts'], summary: 'OK B' });

    const itemA = withStateDb(repo, (db) => db.getOrchestratorItemBySlug('srx-a')!);
    const itemB = withStateDb(repo, (db) => db.getOrchestratorItemBySlug('srx-b')!);
    const batchId = itemA.integrationBatchId!;

    expect((await integrateChatWorker({ repoRoot: repo, item: itemA, verifyFn: okVerify })).outcome).toBe('PROMOTED');
    const failRes = await integrateChatWorker({
      repoRoot: repo,
      item: itemB,
      verifyFn: okVerify,
      reviewFn: async () => ({ passed: false, summary: 'Need integration polish' }),
    });
    expect(failRes.outcome).toBe('INTEGRATION_FAILED');
    expect(withStateDb(repo, (db) => db.getOrchestratorItemBySlug('srx-a')?.stage)).toBe('MERGED');
    expect(withStateDb(repo, (db) => db.getOrchestratorItemBySlug('srx-b')?.stage)).toBe('MERGED');
    expect(checkStateInvariants(repo)).toEqual([]);

    // Path (a): retryBatchOnly -> retryPromoteIntegrationBatch
    const alert = withStateDb(repo, (db) => db.listProtocolMessages({ kind: 'product_quality_alert', status: 'OPEN' })[0]!);
    const ruled = recordProductRuling(repo, {
      triggerKind: 'product_quality_alert',
      triggerId: alert.id,
      affectedWorkOrders: ['srx-a', 'srx-b'],
      decisionSummary: 'Retry deferred check',
      rationale: 'Transient reviewer issue',
      retryBatchOnly: true,
    });
    expect(ruled.retryableBatchIds).toEqual([batchId]);
    const retried = await retryPromoteIntegrationBatch(repo, batchId, {
      verifyFn: okVerify,
      reviewFn: async () => ({ passed: true, summary: 'Now OK' }),
    });
    expect(retried.outcome).toBe('PROMOTED');
    expect(checkStateInvariants(repo)).toEqual([]);

    // Path (b): deferredIntegrationReview: false skips review_product
    const noRevRepo = setupOntologyRepo({ deferredIntegrationReview: false });
    const session2 = 's-stream-norev';
    const chatWt2 = await ensureChatWorktree({ repoRoot: noRevRepo, sessionId: session2 });
    const nA = issueOrReviseWorkOrder(noRevRepo, { id: 'nr-a', title: 'A', purpose: 'A', acceptanceCriteria: ['A'], domainIds: ['core'], sourceChatId: session2, sessionId: session2 }).workOrder;
    const nB = issueOrReviseWorkOrder(noRevRepo, { id: 'nr-b', title: 'B', purpose: 'B', acceptanceCriteria: ['B'], domainIds: ['core'], sourceChatId: session2, sessionId: session2 }).workOrder;
    const nWtA = await writeSpecAndStartWorker(noRevRepo, 'nr-a', chatWt2.branchName, 'src/nr-a.ts', 'export const a = 1;\n');
    const nWtB = await writeSpecAndStartWorker(noRevRepo, 'nr-b', chatWt2.branchName, 'src/nr-b.ts', 'export const b = 2;\n');
    recordQualityVerdict(noRevRepo, { workOrderId: 'nr-a', revision: nA.revision, baselineHash: nA.baselineHash, headSha: git(nWtA, ['rev-parse', 'HEAD']), changedFiles: ['src/nr-a.ts'], summary: 'OK A' });
    recordQualityVerdict(noRevRepo, { workOrderId: 'nr-b', revision: nB.revision, baselineHash: nB.baselineHash, headSha: git(nWtB, ['rev-parse', 'HEAD']), changedFiles: ['src/nr-b.ts'], summary: 'OK B' });
    let nrVerify = 0;
    let nrReview = 0;
    await integrateChatWorker({ repoRoot: noRevRepo, item: withStateDb(noRevRepo, (db) => db.getOrchestratorItemBySlug('nr-a')!), verifyFn: async (d) => { nrVerify += 1; return okVerify(d); }, reviewFn: async () => { nrReview += 1; return { passed: true, summary: 'ok' }; } });
    const nrRes = await integrateChatWorker({ repoRoot: noRevRepo, item: withStateDb(noRevRepo, (db) => db.getOrchestratorItemBySlug('nr-b')!), verifyFn: async (d) => { nrVerify += 1; return okVerify(d); }, reviewFn: async () => { nrReview += 1; return { passed: true, summary: 'ok' }; } });
    expect(nrRes.outcome).toBe('PROMOTED');
    expect(nrVerify).toBe(1);
    expect(nrReview).toBe(0);
  });

  it('settles streaming batch to READY_TO_PROMOTE on cancel of last pending member and runs deferred check on next tick', async () => {
    const repo = setupOntologyRepo({ deferredIntegrationReview: false });
    const sessionId = 's-stream-cancel';
    const chatWt = await ensureChatWorktree({ repoRoot: repo, sessionId });

    const woA = issueOrReviseWorkOrder(repo, { id: 'sc-a', title: 'A', purpose: 'A', acceptanceCriteria: ['A'], domainIds: ['core'], sourceChatId: sessionId, sessionId }).workOrder;
    const woB = issueOrReviseWorkOrder(repo, { id: 'sc-b', title: 'B', purpose: 'B', acceptanceCriteria: ['B'], domainIds: ['core'], sourceChatId: sessionId, sessionId }).workOrder;
    issueOrReviseWorkOrder(repo, { id: 'sc-c', title: 'C', purpose: 'C', acceptanceCriteria: ['C'], domainIds: ['core'], sourceChatId: sessionId, sessionId });

    const wtA = await writeSpecAndStartWorker(repo, 'sc-a', chatWt.branchName, 'src/sc-a.ts', 'export const a = 1;\n');
    const wtB = await writeSpecAndStartWorker(repo, 'sc-b', chatWt.branchName, 'src/sc-b.ts', 'export const b = 2;\n');
    recordQualityVerdict(repo, { workOrderId: 'sc-a', revision: woA.revision, baselineHash: woA.baselineHash, headSha: git(wtA, ['rev-parse', 'HEAD']), changedFiles: ['src/sc-a.ts'], summary: 'OK A' });
    recordQualityVerdict(repo, { workOrderId: 'sc-b', revision: woB.revision, baselineHash: woB.baselineHash, headSha: git(wtB, ['rev-parse', 'HEAD']), changedFiles: ['src/sc-b.ts'], summary: 'OK B' });

    const itemA = withStateDb(repo, (db) => db.getOrchestratorItemBySlug('sc-a')!);
    const itemB = withStateDb(repo, (db) => db.getOrchestratorItemBySlug('sc-b')!);
    const batchId = itemA.integrationBatchId!;

    expect((await integrateChatWorker({ repoRoot: repo, item: itemA, verifyFn: okVerify })).outcome).toBe('PROMOTED');
    expect((await integrateChatWorker({ repoRoot: repo, item: itemB, verifyFn: okVerify })).outcome).toBe('PROMOTED');
    expect(withStateDb(repo, (db) => db.getIntegrationBatch(batchId)?.status)).toBe('COLLECTING');

    cancelOrchestratorItem(repo, 'sc-c', 'No longer needed');
    const settled = withStateDb(repo, (db) => db.getIntegrationBatch(batchId)!);
    expect(settled.status).toBe('READY_TO_PROMOTE');
    expect(settled.failureReason).toBeNull();

    // Direct deferred check / orchestrator tick auto-promotes it.
    await runOrchestratorTick(repo, { autoTriage: false });
    expect(withStateDb(repo, (db) => db.getIntegrationBatch(batchId)?.status)).toBe('PROMOTED');
    expect(checkStateInvariants(repo)).toEqual([]);

    // Also confirm runDeferredChatIntegrationCheck rejects unmerged members cleanly.
    const pendingRes = await runDeferredChatIntegrationCheck({ repoRoot: repo, batchId: 'missing-batch' });
    expect(pendingRes.outcome).toBe('FAILED');
  });
});
