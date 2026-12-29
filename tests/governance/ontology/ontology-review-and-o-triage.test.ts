// @crucible-layer unit
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildAuditBundle } from '../../../src/verification/review/bundle-builder.js';
import { DEFAULT_CONFIG } from '../../../src/config.js';
import { runForgeScout } from '../../../src/execution/forge/forge-scout.js';
import { runOrchestratorLoop } from '../../../src/orchestration/dispatch/orchestrator-runner.js';
import {
  buildAutonomousTriagePrompt,
  buildCoordinatorAgyInvocationSpec,
  listPendingTriageTriggers,
  runAutonomousOrchestratorTriage,
} from '../../../src/orchestration/triage/orchestrator-triage.js';
import {
  EXCESSIVE_REVIEW_FINDINGS_THRESHOLD,
  getEvaluationBaseline,
  issueOrReviseWorkOrder,
  recordCodeReviewFeedback,
  recordProductQualityAlert,
  recordProductRuling,
  HumanDecisionRequiredError,
  submitForQualityReview,
} from '../../../src/governance/protocol/protocol-ledger.js';
import { claimNextOrchestratorDispatches, submitOrchestratorRequest } from '../../../src/orchestration/queue/orchestrator.js';
import { ProcessRunError } from '../../../src/execution/runners/process-runner.js';
import { withStateDb } from '../../../src/infrastructure/database/state-db.js';
import { runGit } from '../../../src/execution/worktree/git-client.js';

const tempDirs: string[] = [];

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-otriage-'));
  tempDirs.push(dir);
  return dir;
}

async function initMinimalGitRepo(dir: string): Promise<string> {
  await runGit(dir, ['init', '-b', 'main']);
  await runGit(dir, ['config', 'user.name', 'Test User']);
  await runGit(dir, ['config', 'user.email', 'test@example.com']);
  fs.mkdirSync(path.join(dir, 'docs', 'ontology'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'docs', 'discards'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'specs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'ESSENTIAL.md'), '# Essential\nKeep products reliable.\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'docs', 'ontology', 'core.md'),
    [
      '# Ontology: Core',
      '- **Status:** active',
      '- **AppliesTo:** src/**',
      '## Responsibility',
      'Core logic.',
      '## Product Invariants',
      '- [blocking] `core.no-crash` | Never throw on valid input.',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'docs', 'discards', 'old.md'), 'Prior discard lesson text\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'index.ts'), 'export const value = 1;\n', 'utf8');
  await runGit(dir, ['add', '.']);
  await runGit(dir, ['commit', '-m', 'init']);
  return (await runGit(dir, ['rev-parse', 'HEAD'])).trim();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore cleanup errors */ }
  }
});

describe('ontology-scoped review vs zero-context free review', () => {
  it('defaults config review mode to audit', () => {
    expect(DEFAULT_CONFIG.defaultReviewMode).toBe('audit');
  });

  it('separates ontology-scoped audit prompt from zeroContext free-review prompt', async () => {
    const repo = makeTempRepo();
    const baseSha = await initMinimalGitRepo(repo);
    fs.writeFileSync(path.join(repo, 'specs', 'demo.md'), '# Demo\n## Acceptance Criteria\n- Export value 2.\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src', 'index.ts'), 'export const value = 2;\n', 'utf8');
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'change']);

    const ontologyBundle = await buildAuditBundle({
      repoRoot: repo,
      worktreePath: repo,
      baseCommitSha: baseSha,
      specRelPath: 'specs/demo.md',
      maxBundleBytes: 120_000,
      ontologyPromptBlock: '- [blocking] `core.no-crash` | Never throw on valid input.',
      evaluationBaselineMarkdown: '## Canonical Evaluation Baseline\nActive rulings...',
    });
    expect(ontologyBundle.prompt).toContain('Workspace Ontology [blocking] rules');
    expect(ontologyBundle.prompt).toContain('[WAIVED: ...]');
    expect(ontologyBundle.prompt).toContain('Canonical Evaluation Baseline');
    expect(ontologyBundle.prompt).toContain('Prior Discard Lessons');
    expect(ontologyBundle.prompt).not.toContain('Fred Brooks');

    const zeroBundle = await buildAuditBundle({
      repoRoot: repo,
      worktreePath: repo,
      baseCommitSha: baseSha,
      specRelPath: 'specs/demo.md',
      maxBundleBytes: 120_000,
      ontologyPromptBlock: '- [blocking] `core.no-crash` | Never throw on valid input.',
      evaluationBaselineMarkdown: '## Canonical Evaluation Baseline\nActive rulings...',
      zeroContext: true,
    });
    expect(zeroBundle.prompt).toContain('zero-context free-form software quality reviewer');
    expect(zeroBundle.prompt).not.toContain('Canonical Evaluation Baseline');
    expect(zeroBundle.prompt).not.toContain('Binding Workspace Ontology Evaluation Criteria');
    expect(zeroBundle.prompt).not.toContain('Prior Discard Lessons');
  });

  it('marks Scout allCreateOnly=true when targetFiles contain only create and read-only entries', async () => {
    const repo = makeTempRepo();
    await initMinimalGitRepo(repo);
    const res = await runForgeScout({
      repoRoot: repo,
      worktreePath: repo,
      slug: 'new-calc',
      feature: 'calc',
      specRelPath: 'specs/new-calc.md',
      specContent: '# New Calc',
      config: DEFAULT_CONFIG,
      scoutFn: async () => ({
        observedModel: 'gemini-helium-high',
        parsedJson: {
          summary: 'Create new files only',
          targetFiles: [
            { path: 'src/calc.ts', action: 'create', reason: 'engine' },
            { path: 'tsconfig.json', action: 'read-only', reason: 'reference' },
          ],
          conventions: [],
          implementationPlan: ['write src/calc.ts'],
          testPlan: ['unit test'],
          risks: [],
        },
      }),
    });
    expect(res.allCreateOnly).toBe(true);
  });

  it('records usage, observedModel, and >140-char diagnostics on failed Scout spans', async () => {
    const repo = makeTempRepo();
    await initMinimalGitRepo(repo);
    const longMsg = 'Headless permission denied: Model returned empty output instead of JSON. (stderr="agy: no output produced — auto-denied command permission", exitCode=0, completeResult=true, toolCalls=3)';
    await expect(
      runForgeScout({
        repoRoot: repo,
        worktreePath: repo,
        slug: 'scout-fail',
        feature: 'calc',
        specRelPath: 'specs/scout-fail.md',
        specContent: '# Scout Fail',
        config: DEFAULT_CONFIG,
        scoutFn: async () => {
          const err = new ProcessRunError(longMsg);
          err.observedModel = 'gemini-4-neon-low';
          err.usage = { inputTokens: 321, cachedInputTokens: 45, outputTokens: 67 };
          throw err;
        },
      }),
    ).rejects.toThrow(/Headless permission denied/);

    const spans = withStateDb(repo, (db) => db.listExecutionSpans({ limit: 5 }), { readonly: true });
    const scoutSpan = spans.find((s) => s.stage === 'scout' && s.status === 'FAILED');
    expect(scoutSpan).toBeDefined();
    expect(scoutSpan?.model).toBe('gemini-4-neon-low');
    expect(scoutSpan?.inputTokens).toBe(321);
    expect(scoutSpan?.cachedTokens).toBe(45);
    expect(scoutSpan?.outputTokens).toBe(67);
    expect(scoutSpan?.detailSummary?.length ?? 0).toBeGreaterThan(140);
    expect(scoutSpan?.detailSummary).toContain('auto-denied command permission');
  });
});

describe('Tier 2 O review triage and autonomous escalation loop', () => {
  function pendingTriage() {
    const repo = makeTempRepo();
    const workOrderId = 'calc-owner';
    const alert = recordProductQualityAlert(repo, {
      workOrderId, category: 'contract-gap', productImpactSummary: 'Missing cases', contractGap: 'Check limits',
    });
    const claims = () => withStateDb(repo, db => db.listLifecycleActionClaims({ actionKind: 'orchestrator-auto-triage' }));
    return { repo, workOrderId, alert, claims };
  }

  it('keeps the owning triage claim until the coordinator returns and skips a duplicate without escalation', async () => {
    const { repo, workOrderId, alert, claims } = pendingTriage();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const owner = runAutonomousOrchestratorTriage(repo, {
      workOrderId,
      invokeFn: async () => {
        await gate;
        withStateDb(repo, db => db.upsertProtocolMessage({ ...alert, status: 'RESOLVED' }));
        return { text: 'Resolved' };
      },
    });
    try {
      const [claim] = claims();
      expect(claim?.status).toBe('CLAIMED');
      expect(JSON.parse(claim!.evidenceJson).workerRef).toBe(`pid:${process.pid}`);
      let invoked = false;
      const duplicate = await runAutonomousOrchestratorTriage(repo, {
        workOrderId, maxAttemptsPerRevision: 1,
        invokeFn: async () => { invoked = true; return { text: 'Duplicate' }; },
      });
      expect(invoked).toBe(false);
      expect(duplicate).toMatchObject({ status: 'skipped_no_trigger', attempt: 0 });
      expect(claims()).toEqual([claim]);
      submitOrchestratorRequest(repo, {
        slug: workOrderId, title: 'Revised', skipDesign: true, scopeGlobs: ['src/a.ts'], specPath: 'specs/a.md',
      });
      expect(claimNextOrchestratorDispatches(repo).claimed).toHaveLength(0);
    } finally {
      release();
      await owner;
    }
    expect((await owner).status).toBe('resolved_tier2');
    expect(claims().map(c => c.status)).toEqual(['COMPLETED']);
    expect(claimNextOrchestratorDispatches(repo).claimed).toHaveLength(1);
  });

  it('releases a failed initialization and allows the next bounded attempt', async () => {
    const { repo, workOrderId, claims } = pendingTriage();
    const failed = await runAutonomousOrchestratorTriage(repo, {
      workOrderId,
      get cliPath(): string { throw new Error('Coordinator setup failed'); },
      invokeFn: async () => ({ text: 'Unexpected invocation' }),
    });
    expect(failed).toMatchObject({ status: 'unresolved', attempt: 1, summary: 'Coordinator setup failed' });
    expect(claims().map(c => c.status)).toEqual(['FAILED']);
    const retry = await runAutonomousOrchestratorTriage(repo, {
      workOrderId, maxAttemptsPerRevision: 3, invokeFn: async () => ({ text: 'Still open' }),
    });
    expect(retry).toMatchObject({ status: 'unresolved', attempt: 2, summary: 'Still open' });
    expect(claims().map(c => c.status)).toEqual(['FAILED', 'FAILED']);
  });

  it('emits sanitized ProductQualityAlert on feedback round limit and allows Tier 2 waive-and-approve', async () => {
    const repo = makeTempRepo();
    await initMinimalGitRepo(repo);

    issueOrReviseWorkOrder(repo, {
      id: 'calc-triage',
      title: 'Calculator',
      purpose: 'Provide basic arithmetic',
      acceptanceCriteria: ['Supports +, -, *, /'],
      domainIds: ['core'],
      complexity: 'simple',
    });
    submitForQualityReview(repo, {
      workOrderId: 'calc-triage',
      revision: 1,
      headSha: 'abc1234',
      verificationPassed: true,
      writeGuardPassed: true,
    });

    const fb = recordCodeReviewFeedback(repo, {
      workOrderId: 'calc-triage',
      revision: 1,
      headSha: 'abc1234',
      maxFeedbackRounds: 1,
      findings: [
        {
          id: 'F-NIT-1',
          severity: 4,
          category: 'edge-case',
          summary: 'Style preference in src/index.ts should rename variable',
          action: 'rename',
          filePath: 'src/index.ts',
        },
      ],
    });
    expect(fb.escalatedAlert).toBeDefined();
    expect(fb.escalatedAlert!.payloadJson).not.toContain('src/index.ts');
    expect(EXCESSIVE_REVIEW_FINDINGS_THRESHOLD).toBe(5);

    expect(() =>
      recordProductRuling(repo, {
        triggerKind: 'product_quality_alert',
        triggerId: fb.escalatedAlert!.id,
        affectedWorkOrders: ['calc-triage'],
        decisionSummary: 'Waive breaking contract',
        rationale: 'Needs human',
        breakingContractOrGateWaiver: true,
      }),
    ).toThrow(HumanDecisionRequiredError);

    const ruled = recordProductRuling(repo, {
      triggerKind: 'product_quality_alert',
      triggerId: fb.escalatedAlert!.id,
      affectedWorkOrders: ['calc-triage'],
      decisionSummary: 'Waive non-essential style critique',
      rationale: 'Outside acceptance criteria and ontology invariants',
      waivedFindings: [{ findingId: 'F-NIT-1', reason: 'Cosmetic preference outside spec' }],
      approveWaivedCandidate: true,
    });
    expect(ruled.ruling.authorityTier).toBe('tier2_orchestrator');
    expect(ruled.ruling.criteriaUpdates.some((c) => c.includes('[WAIVED: F-NIT-1]'))).toBe(true);

    const baseline = getEvaluationBaseline(repo, 'calc-triage');
    expect(baseline?.workOrder.status).toBe('APPROVED');
    expect(listPendingTriageTriggers(repo, { workOrderId: 'calc-triage' })).toHaveLength(0);
  });

  it('builds blind triage prompt and escalates to human after maxAttemptsPerRevision', async () => {
    const repo = makeTempRepo();
    await initMinimalGitRepo(repo);

    issueOrReviseWorkOrder(repo, {
      id: 'calc-bound',
      title: 'Calculator Bound',
      purpose: 'Test bounded triage',
      acceptanceCriteria: ['Works'],
      domainIds: ['core'],
      complexity: 'simple',
    });
    const alert = recordProductQualityAlert(repo, {
      workOrderId: 'calc-bound',
      category: 'non-convergence',
      productImpactSummary: 'Review did not converge.',
      contractGap: 'Repeated critique',
      findingsSummary: [{ id: 'F1', severity: 4, category: 'edge-case', summary: 'Check src/index.ts behavior' }],
    });
    const trigger = listPendingTriageTriggers(repo, { workOrderId: 'calc-bound' })[0]!;
    expect(trigger.id).toBe(alert.id);
    const promptFor = (payload = trigger.payload) => buildAutonomousTriagePrompt({
      trigger: { ...trigger, payload },
      logicalView: {
        essentialPurpose: 'Keep reliable',
        logicalDomains: [],
        auditBudgetPolicy: {
          maxRecommendedDomainsPerWorkOrder: 1,
          maxRecommendedCriteriaPerWorkOrder: 3,
          maxBundleBytes: 180000,
          defaultEvaluatorCount: 1,
          recommendedComplexity: 'simple',
        },
        chatWorktrees: [],
        workOrders: [],
        openAlerts: [],
        openEscalations: [],
        pendingHumanDecisions: [],
        activeRulings: [],
        recentVerdicts: [],
        recentIntegrations: [],
      },
    });
    expect(promptFor()).not.toContain('src/index.ts');
    expect(promptFor()).not.toContain('1 MiB');
    for (const reason of ['packet too large', 'no suitable files selected']) {
      const prompt = promptFor({ ...trigger.payload, productImpactSummary: 'Domain worker: ' + reason });
      expect(prompt).toContain('1 MiB');
      expect(prompt).not.toContain('src/index.ts');
    }

    const orchSpec = buildCoordinatorAgyInvocationSpec({
      model: 'gemini-pro-orchestrator-neon-medium',
      effort: 'medium',
      permissionAllowRules: ['mcp__crucible-coord__*'],
      settingsPath: '/tmp/settings.json',
    });
    const modelFlagIdx = orchSpec.args.indexOf('--model');
    expect(modelFlagIdx).toBeGreaterThanOrEqual(0);
    expect(orchSpec.args[modelFlagIdx + 1]).toBe('gemini-pro-orchestrator-neon');
    expect(orchSpec.args).not.toContain('--effort');
    expect(orchSpec.settingsObj['orchestrator']).toEqual({ planner: 'Gemini 4 Neon (Medium)' });
    expect(orchSpec.settingsObj['permissions']).toEqual({ allow: ['mcp__crucible-coord__*'] });

    const directSpec = buildCoordinatorAgyInvocationSpec({
      model: 'gemini-4-neon-low',
      effort: 'low',
      permissionAllowRules: ['mcp__crucible-coord__*'],
      settingsPath: '/tmp/settings.json',
    });
    expect(directSpec.args[directSpec.args.indexOf('--model') + 1]).toBe('gemini-4-neon-low');
    expect(directSpec.args[directSpec.args.indexOf('--effort') + 1]).toBe('low');
    expect(directSpec.settingsObj['orchestrator']).toBeUndefined();

    const first = await runAutonomousOrchestratorTriage(repo, {
      workOrderId: 'calc-bound',
      maxAttemptsPerRevision: 2,
      invokeFn: async () => ({ text: 'still investigating' }),
    });
    expect(first.status).toBe('unresolved');
    expect(first.attempt).toBe(1);

    const second = await runAutonomousOrchestratorTriage(repo, {
      workOrderId: 'calc-bound',
      maxAttemptsPerRevision: 2,
      invokeFn: async () => ({ text: 'still investigating' }),
    });
    expect(second.status).toBe('escalated_human');
    expect(second.attempt).toBe(2);
    expect(second.summary).toContain('Review did not converge.');

    const hreqBeforeThird = withStateDb(repo, (db) =>
      db.listProtocolMessages({ kind: 'human_decision_request', workOrderId: 'calc-bound', status: 'OPEN' }),
    );
    expect(hreqBeforeThird.length).toBe(1);
    const occBefore = (JSON.parse(hreqBeforeThird[0]!.payloadJson) as { occurrenceCount?: number }).occurrenceCount;

    const third = await runAutonomousOrchestratorTriage(repo, {
      workOrderId: 'calc-bound',
      maxAttemptsPerRevision: 2,
      invokeFn: async () => { throw new Error('must not invoke beyond bound'); },
    });
    expect(third.status).toBe('escalated_human');
    const openHreq = withStateDb(repo, (db) =>
      db.listProtocolMessages({ kind: 'human_decision_request', workOrderId: 'calc-bound', status: 'OPEN' }),
    );
    expect(openHreq.length).toBe(1);
    expect((JSON.parse(openHreq[0]!.payloadJson) as { occurrenceCount?: number }).occurrenceCount).toBe(occBefore);

    // Prior resolved Tier 2 triage on v1 must NOT block a subsequent new trigger on v1.
    const alert2 = recordProductQualityAlert(repo, {
      workOrderId: 'calc-bound',
      category: 'contract-gap',
      productImpactSummary: 'Second distinct alert on v1.',
      contractGap: 'New contract gap',
    });
    withStateDb(repo, (db) => {
      db.upsertProtocolMessage({ ...db.getProtocolMessage(alert.id)!, status: 'RESOLVED' });
      db.upsertProtocolMessage({ ...openHreq[0]!, status: 'APPROVED' });
    });
    let resolvedCalled = false;
    const freshAfterResolved = await runAutonomousOrchestratorTriage(repo, {
      workOrderId: 'calc-bound',
      maxAttemptsPerRevision: 2,
      invokeFn: async () => {
        resolvedCalled = true;
        return { text: 'triaged new alert' };
      },
    });
    expect(resolvedCalled).toBe(true);
    expect(freshAfterResolved.triggerId).toBe(alert2.id);
    expect(freshAfterResolved.attempt).toBe(1);
  });

  it('re-queues and completes when autonomous triage resolves at Tier 2 during drain loop', async () => {
    const repo = makeTempRepo();
    await initMinimalGitRepo(repo);

    fs.writeFileSync(path.join(repo, 'specs', 'calc-loop.md'), '# Loop\n- **Complexity:** `simple`\n', 'utf8');
    issueOrReviseWorkOrder(repo, {
      id: 'calc-loop',
      title: 'Loop Test',
      purpose: 'Verify loop re-queue',
      acceptanceCriteria: ['Passes'],
      domainIds: ['core'],
      complexity: 'simple',
    });
    submitOrchestratorRequest(repo, {
      slug: 'calc-loop-extra',
      title: 'Ignore',
      skipDesign: true,
      specPath: 'specs/calc-loop.md',
      scopeGlobs: ['src/other.ts'],
      gatePolicy: { designApproval: 'auto', mergeApproval: 'manual' },
    });

    let implCalls = 0;
    const loopRes = await runOrchestratorLoop(repo, {
      mode: 'drain',
      maxTicks: 4,
      autoTriage: true,
      skipMerge: true,
      adapters: {
        runImpl: async (dispatch) => {
          if (dispatch.item.slug !== 'calc-loop') return { outcome: 'COMPLETED', note: 'ok' };
          implCalls += 1;
          if (implCalls === 1) {
            recordProductQualityAlert(repo, {
              workOrderId: 'calc-loop',
              category: 'non-convergence',
              productImpactSummary: 'Too many review critiques',
              contractGap: 'Needs triage',
            });
            return { outcome: 'FAILED', blockedReason: 'alert raised', recoverable: false };
          }
          return { outcome: 'COMPLETED', note: 'resolved' };
        },
      },
      triageFn: async (r, opts) => {
        const trig = listPendingTriageTriggers(r, { workOrderId: opts.workOrderId })[0]!;
        recordProductRuling(r, {
          triggerKind: trig.kind,
          triggerId: trig.id,
          affectedWorkOrders: [opts.workOrderId],
          decisionSummary: 'Clarify scope and retry',
          rationale: 'Tier 2 adjustment',
          waivedFindings: [{ findingId: 'F-1', reason: 'Out of ontology' }],
        });
        return {
          workOrderId: opts.workOrderId,
          triggerId: trig.id,
          triggerKind: trig.kind,
          status: 'resolved_tier2',
          attempt: 1,
          summary: 're-queued',
        };
      },
    });
    expect(implCalls).toBe(2);
    expect(loopRes.completed.some((c) => c.item.slug === 'calc-loop')).toBe(true);
  });

  it('includes failed integration batch context and coord_retry_batch guidance in triage prompt and detects sibling human escalation', async () => {
    const repo = makeTempRepo();
    await initMinimalGitRepo(repo);

    for (const slug of ['batch-t-a', 'batch-t-b']) {
      issueOrReviseWorkOrder(repo, {
        id: slug,
        title: slug,
        purpose: 'Batch prompt test',
        acceptanceCriteria: ['Passes'],
        domainIds: ['core'],
        complexity: 'simple',
      });
    }
    const now = '2026-12-24T13:10:00.000Z';
    withStateDb(repo, (db) => {
      db.upsertIntegrationBatch({
        batchId: 'b-triage-1',
        chatSessionId: 's-triage',
        chatWorktreeSlug: 'chat-s-triage',
        stagingSlug: 'stage-b-triage-1',
        stagingBranch: 'crucible/stage-b-triage-1',
        baseCommitSha: '0000000000000000000000000000000000000001',
        stagedSlugs: ['batch-t-a', 'batch-t-b'],
        integrationHeadSha: 'abc123',
        status: 'FAILED',
        triageAttempts: 0,
        failureReason: 'Batch product review incomplete (REQUIRED_DIFF_TRUNCATED): too large.',
        createdAt: now,
        updatedAt: now,
      });
      for (const slug of ['batch-t-a', 'batch-t-b']) {
        const it = db.getOrchestratorItemBySlug(slug)!;
        db.upsertOrchestratorItem({ ...it, integrationBatchId: 'b-triage-1' });
      }
    });
    recordProductQualityAlert(repo, {
      workOrderId: 'batch-t-a',
      affectedWorkOrders: ['batch-t-a', 'batch-t-b'],
      category: 'contract-gap',
      productImpactSummary: 'Batch failed on REQUIRED_DIFF_TRUNCATED',
      contractGap: 'Oversized batch diff',
      integrationBatchId: 'b-triage-1',
      batchPhase: 'review',
      now,
    });

    const { requestHumanDecision } = await import('../../../src/governance/protocol/protocol-ledger.js');
    let capturedPrompt = '';
    const outcome = await runAutonomousOrchestratorTriage(repo, {
      workOrderId: 'batch-t-a',
      maxAttemptsPerRevision: 2,
      invokeFn: async (req) => {
        capturedPrompt = req.prompt;
        // Simulate O escalating via sibling member batch-t-b while listing batch-t-a in affectedWorkOrders.
        requestHumanDecision(repo, {
          workOrderId: 'batch-t-b',
          affectedWorkOrders: ['batch-t-a', 'batch-t-b'],
          reason: 'batch_integration_non_convergence',
          summary: 'Escalated via sibling member.',
          options: ['Split tasks', 'Discard batch'],
          now,
        });
        return { text: 'Escalated batch to human.' };
      },
    });
    expect(capturedPrompt).toContain('## Failed Integration Batch');
    expect(capturedPrompt).toContain('b-triage-1');
    expect(capturedPrompt).toContain('REQUIRED_DIFF_TRUNCATED');
    expect(capturedPrompt).toContain('coord_retry_batch');
    expect(outcome.status).toBe('escalated_human');
  });

  it('builds zero-bias diagnostic Scout prompt/brief and inherits originating chat sessionId in auto-triage', async () => {
    const repo = makeTempRepo();
    await initMinimalGitRepo(repo);

    let seenScoutPrompt = '';
    const diagScout = await runForgeScout({
      repoRoot: repo,
      worktreePath: repo,
      slug: 'diag-scout-case',
      feature: 'core',
      specRelPath: 'specs/diag.md',
      specContent: '# Diag Spec\nFix deadlock safely.',
      config: DEFAULT_CONFIG,
      diagnosticContext: {
        reason: 'Repeated blind review rejection',
        reviewFeedback: 'F1: lock inversion between gate and cache',
        verificationFailure: '- [game-rocks-heavy] InvalidOperationException',
        attemptNumber: 2,
      },
      scoutFn: async (req) => {
        seenScoutPrompt = req.prompt;
        return {
          parsedJson: {
            summary: 'Pre-warm cache outside exclusive gate.',
            targetFiles: [{ path: 'src/index.ts', action: 'edit', reason: 'avoid AB-BA deadlock' }],
            conventions: ['Keep lock hierarchy acyclic'],
            implementationPlan: ['Warm cache before entering gate'],
            testPlan: ['Run game-rocks-heavy'],
            risks: ['None'],
          },
          observedModel: 'gemini-4-neon-medium',
        };
      },
    });
    expect(seenScoutPrompt).toContain('ZERO-BIAS ROOT-CAUSE DIAGNOSIS');
    expect(seenScoutPrompt).toContain('attempt #2');
    expect(seenScoutPrompt).toContain('F1: lock inversion between gate and cache');
    expect(seenScoutPrompt).toContain('game-rocks-heavy');
    expect(diagScout.markdown).toContain('## Diagnostic Investigation Brief (Scout — Zero-Bias Root-Cause Analysis)');

    issueOrReviseWorkOrder(repo, {
      id: 'sess-inherit',
      title: 'Session Inherit',
      purpose: 'Keep auto-triage in originating chat session.',
      acceptanceCriteria: ['Inherits sessionId'],
      domainIds: ['core'],
      complexity: 'simple',
      sourceChatId: 's-13bbeb0a',
    });
    recordProductQualityAlert(repo, {
      workOrderId: 'sess-inherit',
      category: 'non-convergence',
      productImpactSummary: 'Exhausted review loop',
      contractGap: 'Needs R inspection and O ruling',
    });

    let capturedIsolationDir = '';
    let capturedPrompt = '';
    const outcome = await runAutonomousOrchestratorTriage(repo, {
      workOrderId: 'sess-inherit',
      invokeFn: async (req) => {
        capturedIsolationDir = req.isolationDir;
        capturedPrompt = req.prompt;
        return { text: 'inspected' };
      },
    });
    expect(outcome.status).toBe('unresolved');
    expect(capturedIsolationDir).toContain('s-13bbeb0a');
    expect(capturedIsolationDir).not.toContain('triage-');
    const mcpCfgPath = path.join(capturedIsolationDir, '.agents', 'plugins', 'crucible-coord', 'mcp_config.json');
    const mcpCfg = fs.readFileSync(mcpCfgPath, 'utf8');
    expect(mcpCfg).toContain('s-13bbeb0a');
    expect(mcpCfg).not.toContain('triage-sess-inherit');
    expect(capturedPrompt).toContain('coord_inspect');
    expect(capturedPrompt).toContain('workOrderRevisions');
    const spans = withStateDb(repo, (db) => db.listExecutionSpans({ workOrderId: 'sess-inherit' }));
    expect(spans.some((s) => s.actor === 'O' && s.stage === 'coord_turn' && s.chatSessionId === 's-13bbeb0a')).toBe(true);
  });
});
