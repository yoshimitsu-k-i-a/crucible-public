import { retirementPreview } from '../../cli/retirement.cases.js';
import { integrationHistory } from '../../cli/integration-history.cases.js';
import { retiredOrders } from './retirement.cases.js';
import { evaluateSpecWriteGuard, formatWriteGuardPromptConstraint } from '../../../src/governance/write-guard/write-guard.js';
import { execFileSync } from 'node:child_process';
import { reviewInspectionInput } from '../../../src/governance/scope/approve-input.js';
import { captureInput, resolveInspectionInput } from '../../../src/governance/scope/inspection-input.js';
import { domainWorker } from '../../../src/execution/workers/domain-worker.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cancelWorkOrder,
  buildEvaluationBaselinePromptBlock,
  containsPhysicalPathLeak,
  evaluateIntegrationEligibility,
  getEvaluationBaseline,
  getOrchestratorLogicalView,
  HumanDecisionRequiredError,
  issueOrReviseWorkOrder,
  recordCodeReviewFeedback,
  recordHumanDecision,
  recordIntegrationOutcome,
  recordProductQualityAlert,
  recordProductRuling,
  recordQualityVerdict,
  recordScopeEscalation,
  requestHumanDecision,
  submitForQualityReview,
} from '../../../src/governance/protocol/protocol-ledger.js';
import { approveOrchestratorGate, retryOrchestratorItem, claimNextOrchestratorDispatches, completeOrchestratorSession, countAutoRecoveriesSinceLastRetry } from '../../../src/orchestration/queue/orchestrator.js';
import { runCli } from '../../../src/cli.js';
import { registerSessionAttachment } from '../../../src/intelligence/context/session-attachments.js';
import { createRequire } from 'node:module';
import { getStateDbPath, withStateDb } from '../../../src/infrastructure/database/state-db.js';

const tempDirs: string[] = [];

function setupRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-proto-'));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, 'docs', 'ontology'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'ESSENTIAL.md'), '# Essential\n\nKeep billing aggregation and UI display totals consistent.\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'docs', 'ontology', 'aggregation.md'),
    [
      '# Ontology: Aggregation',
      '- **Status:** active',
      '- **AppliesTo:** src/aggregation/**',
      '## Responsibility',
      'Compute authoritative totals.',
      '## Public Contracts',
      '- `totals-contract` | Provide net and gross totals.',
      '## Product Invariants',
      '- [blocking] `agg.consistent-totals` | Totals are consistent across consumers.',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'docs', 'ontology', 'display.md'),
    [
      '# Ontology: Display',
      '- **Status:** active',
      '- **AppliesTo:** src/display/**',
      '## Responsibility',
      'Render summary screens using authoritative totals.',
      '## Public Contracts',
      '- `totals-contract` | Consume authoritative totals contract.',
      '## Product Invariants',
      '- [blocking] `disp.matches-agg` | Displayed values match authoritative totals.',
    ].join('\n'),
    'utf8',
  );
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('canonical protocol ledger (C1-C9)', () => {
  it.each([true, false])('binds inspected inputs after confirmation (explicit edits: %s)', async explicit => {
    const repo = setupRepo(), task = 'totals', session = 's-owner', inspectionId = 'insp_test';
    const cwd = path.join(repo, '.crucible-runtime/worktrees/chat-s-owner');
    const file = 'src/aggregation/totals.ts', reference = 'documents/blueprints/example.json';
    for (const p of [file, reference, 'src/aggregation/unrelated.ts']) {
      fs.mkdirSync(path.dirname(path.join(cwd, p)), { recursive: true });
      fs.writeFileSync(path.join(cwd, p), 'example');
    }
    for (const args of [['init','-q','-b','crucible/chat-s-owner'], ['add','.']]) execFileSync('git', args, { cwd, windowsHide: true });
    const commit = () => execFileSync('git', ['-c','user.name=Fixture','-c','user.email=test@example.org',
      '-c','commit.gpgsign=false','commit','-am','inputs'], { cwd, windowsHide: true });
    commit();
    issueOrReviseWorkOrder(repo, { id: task, title: 'Totals', purpose: 'Calculate totals', domainIds: ['aggregation'],
      acceptanceCriteria: ['Include net total'], sourceChatId: session, sessionId: session });
    const alert = recordProductQualityAlert(repo, { workOrderId: task, affectedWorkOrders: [task],
      affectedDomains: ['aggregation'], category: 'non-convergence', productImpactSummary: 'Repeated failure',
      contractGap: 'Packet too large', options: ['Retry'] });
    for (const reason of ['overflow','retry']) requestHumanDecision(repo,
      { workOrderId: task, reason, summary: 'Select files', options: ['Retry'] });
    const order = () => withStateDb(repo, db => db.getWorkOrder(task)!);
    const dir = path.join(repo, '.crucible-runtime/inspections');
    fs.mkdirSync(dir, { recursive: true });
    const save = (report: string) => fs.writeFileSync(path.join(dir, inspectionId + '.json'), JSON.stringify({
      question: task, sessionId: session, worktreeId: 'chat-s-owner', inspectionId, targetScope: 'session_worktree',
      humanReportMarkdown: report, inputCandidate: captureInput(cwd, report, task, repo, session),
    }));
    const proposal = (edits: string[]) => '```crucible-input\n' + JSON.stringify({ task, inputs: [file, reference], edits }) + '\n```';
    save('totals\n| Category | File path | Bytes |\n| Edit | [' + file + '](' + file + ') | 7 |\n[other](extra.ts)');
    expect(resolveInspectionInput(repo, order(), inspectionId).plan.files.map(f => f.path)).toEqual([file]);
    const args = { session, task, inspectionId, instruction: 'Preserve totals' };
    const preview = async () => {
      const view = await reviewInspectionInput(repo, args, false);
      if (!('token' in view)) throw Error('Missing preview');
      return view;
    };
    const apply = (token: string) => reviewInspectionInput(repo, { ...args, approved: true, token, resolveAlert: alert.id }, true);
    save(proposal([file, reference]));
    const held = await preview();
    expect(held.missing).toEqual([reference]);
    await expect(apply(held.token)).rejects.toThrow();
    save(proposal(explicit ? [file] : []));
    await expect(reviewInspectionInput(repo, { ...args, session: 'other' }, false)).rejects.toThrow();
    const first = await preview();
    expect(first.requests).toHaveLength(2);
    fs.writeFileSync(path.join(cwd, reference), 'changed');
    await expect(preview()).rejects.toThrow(/未コミット/);
    commit();
    await expect(apply(first.token)).rejects.toThrow();
    expect(order().status).toBe('AWAITING_HUMAN_APPROVAL');
    const fresh = await preview();
    expect(fresh.changed).toEqual([reference]);
    await expect(reviewInspectionInput(repo, { ...args, approved: true, token: fresh.token }, true)).rejects.toThrow();
    expect((await preview()).requests).toHaveLength(2);
    if (explicit) await apply(fresh.token);
    else {
      expect(fresh.proposedEdits).toEqual([file]);
      await expect(apply(fresh.token)).rejects.toThrow(/編集候補/);
      const accepted = { ...args, approved: true, token: fresh.token, resolveAlert: alert.id };
      await expect(reviewInspectionInput(repo, { ...accepted, confirmedEdits: [file, reference] }, true)).rejects.toThrow(/編集候補/);
      expect((await preview()).requests).toHaveLength(2);
      await reviewInspectionInput(repo, { ...accepted, confirmedEdits: [file] }, true);
    }
    expect(withStateDb(repo, db => db.getProtocolMessage(alert.id)?.status)).toBe('RESOLVED');
    await expect(apply(fresh.token)).rejects.toThrow();
    const revised = order();
    expect(revised).toMatchObject({ revision: 2, status: 'ACTIVE', physicalScopeGlobs: ['src/aggregation/**'] });
    expect(withStateDb(repo, db => db.getOrchestratorItemBySlug(task)?.stage)).toBe('IMPL_QUEUED');
    expect(withStateDb(repo, db => db.listProtocolMessages({ kind: 'human_decision_request', status: 'OPEN' }))).toEqual([]);
    const worker = domainWorker(cwd, '# Totals\n## Target Scope\n- src/aggregation/**', task, async r => {
      expect(r.prompt).toContain('changed');
      expect(r.prompt).not.toContain('unrelated.ts');
      return { observedModel: 'test', toolCallCount: 0, parsedJson: { memory: '', edits: [{ path: reference, content: 'bad' }] } };
    }, true, revised.inspectionInput)!;
    const turn = () => worker.turn({ worktreePath: cwd, prompt: '', model: 'test', effort: 'low', timeoutMs: 1000 }, 'run');
    await expect(turn()).rejects.toThrow('out-of-scope');
    fs.writeFileSync(path.join(cwd, reference), 'changed again');
    await expect(turn()).rejects.toThrow('inspection input changed');
  });

  it.each([true, false])('relays one explicit answer via PdM without changing human authority (%s)', approved => {
    const repo = setupRepo();
    const req = requestHumanDecision(repo, { reason: 'boundary', summary: 'Contract change', options: ['Keep', 'Replace'] });
    const answer = { requestId: req.id, approved, sourceChatId: null, expectedUpdatedAt: req.updatedAt,
      decisionSummary: 'Keep the human conditions exactly.' };
    expect(() => recordHumanDecision(repo, { ...answer, sourceChatId: 'other' })).toThrow(/chat/);
    expect(() => recordHumanDecision(repo, { ...answer, expectedUpdatedAt: 'stale' })).toThrow(/changed/);
    expect(() => recordHumanDecision(repo, { ...answer, approved: 'false' as unknown as boolean })).toThrow(/boolean/);
    const { decision } = recordHumanDecision(repo, answer);
    expect(decision.status).toBe(approved ? 'APPROVED' : 'REJECTED');
    expect(() => recordHumanDecision(repo, { ...answer, approved: !approved })).toThrow(/open/);
    const receipts = withStateDb(repo, db => db.listProtocolMessages({ kind: 'pdm_relay' })).map(m => JSON.parse(m.payloadJson));
    expect(receipts).toHaveLength(2);
    const requestRelayId = JSON.parse(req.payloadJson).pdmRelayId;
    expect(receipts).toContainEqual({ route: 'O-PdM-H', messageId: req.id, payload: JSON.parse(req.payloadJson) });
    expect(receipts).toContainEqual({ route: 'H-PdM-O', messageId: decision.id, payload: {
      approved, requestId: req.id, decisionSummary: answer.decisionSummary, requestRelayId, pdmRelayId: JSON.parse(decision.payloadJson).pdmRelayId,
    } });
  });

  it('rejects a reply from another chat or a changed request without publishing either answer', () => {
    const repo = setupRepo();
    issueOrReviseWorkOrder(repo, { id: 'totals', title: 'Totals', purpose: 'Calculate totals', domainIds: ['aggregation'],
      acceptanceCriteria: ['Include net total'], sourceChatId: 's-owner' });
    const req = requestHumanDecision(repo, { workOrderId: 'totals', reason: 'boundary', summary: 'Contract change', options: ['Keep'] });
    const input = { requestId: req.id, approved: true, decisionSummary: 'Keep' };
    for (const sourceChatId of [null, 's-other']) expect(() => recordHumanDecision(repo, { ...input, sourceChatId })).toThrow(/chat/);
    withStateDb(repo, db => db.upsertProtocolMessage({ ...req, payloadJson: req.payloadJson.replace('Contract change', 'Other') }));
    expect(() => recordHumanDecision(repo, { ...input, sourceChatId: 's-owner' })).toThrow(/receipt/);
    expect(withStateDb(repo, db => db.listProtocolMessages({ kind: 'human_decision' }))).toHaveLength(0);
  });

  it('rejects placeholder goals and criteria before issuance or revision, preserving the last valid projection', () => {
    const repo = setupRepo();
    const input = { id: 'goal-check', title: 'Totals', purpose: '未定', domainIds: ['aggregation'], acceptanceCriteria: ['合計を確認できる'] };
    const file = path.join(repo, '.crucible-runtime/work-orders/goal-check.md');
    expect(() => issueOrReviseWorkOrder(repo, input)).toThrow(/purpose/);
    expect(fs.existsSync(file)).toBe(false);
    expect(withStateDb(repo, db => db.getWorkOrder(input.id))).toBeNull();
    input.purpose = '合計を表示する';
    issueOrReviseWorkOrder(repo, input);
    const original = fs.readFileSync(file, 'utf8');
    expect(() => issueOrReviseWorkOrder(repo, { ...input, acceptanceCriteria: ['合計を確認できる', 'TODO'] })).toThrow(/criterion/);
    expect(withStateDb(repo, db => db.getWorkOrder(input.id)?.revision)).toBe(1);
    expect(fs.readFileSync(file, 'utf8')).toEqual(original);
  });

  it('handles Scenario 1 (happy path) with M-derived scope and clean O projection', () => {
    const repo = setupRepo();
    const issued = issueOrReviseWorkOrder(repo, {
      id: 'totals-calc',
      title: 'Totals calculation',
      purpose: 'Compute net totals accurately.',
      acceptanceCriteria: ['Exclude refunded entries from net total.'],
      domainIds: ['aggregation'],
      publicContracts: ['totals-contract'],
    });
    expect(issued.workOrder.revision).toBe(1);
    expect(issued.workOrder.physicalScopeGlobs).toEqual(['src/aggregation/**']);
    expect(issued.specPath).toBe('.crucible-runtime/work-orders/totals-calc.md');
    expect(fs.existsSync(path.join(repo, 'specs/totals-calc.md'))).toBe(false);
    expect(fs.existsSync(path.join(repo, issued.specPath))).toBe(true);

    // Reject path leaks in O-issued WorkOrders
    expect(() => issueOrReviseWorkOrder(repo, {
      id: 'leaky-wo',
      title: 'Fix src/aggregation/calc.ts',
      purpose: 'Edit file directly.',
      acceptanceCriteria: ['Done.'],
      domainIds: ['aggregation'],
    })).toThrow(/forbidden implementation details/i);

    const sub = submitForQualityReview(repo, {
      workOrderId: 'totals-calc',
      revision: 1,
      headSha: 'sha1111',
      verificationPassed: true,
      writeGuardPassed: true,
    });
    expect(sub.status).toBe('SUBMITTED');

    const verd = recordQualityVerdict(repo, {
      workOrderId: 'totals-calc',
      revision: 1,
      baselineHash: issued.workOrder.baselineHash,
      headSha: 'sha1111',
      changedFiles: ['src/aggregation/calc.ts'],
      summary: 'Meets requirement and product invariants.',
    });
    expect(verd.workOrder.status).toBe('APPROVED');

    const elig = evaluateIntegrationEligibility(repo, {
      workOrderId: 'totals-calc',
      candidateSha: 'sha1111',
      changedFiles: ['src/aggregation/calc.ts'],
    });
    expect(elig.eligible).toBe(true);
    expect(elig.status).toBe('READY');

    recordIntegrationOutcome(repo, {
      workOrderId: 'totals-calc',
      outcome: 'MERGED',
      mergedCommitSha: 'merge1111',
      summary: 'Merged cleanly.',
    });

    const view = getOrchestratorLogicalView(repo);
    expect(containsPhysicalPathLeak(JSON.stringify(view.workOrders))).toBe(false);
    expect(view.workOrders[0]?.status).toBe('MERGED');
    expect(() => issueOrReviseWorkOrder(repo, {
      id: 'totals-calc', title: 'Follow up', purpose: 'Calculate totals',
      acceptanceCriteria: ['Totals match'], domainIds: ['aggregation'],
    })).toThrow(/Already merged/);
  });

  it('handles Scenario 2 (Axis 1 code defects) and auto-escalates to C6 after retry limit', () => {
    const repo = setupRepo();
    issueOrReviseWorkOrder(repo, {
      id: 'calc-fix',
      title: 'Calc fix',
      purpose: 'Ensure rounding matches rule.',
      acceptanceCriteria: ['Round half up.'],
      domainIds: ['aggregation'],
    });
    const r1 = recordCodeReviewFeedback(repo, {
      workOrderId: 'calc-fix',
      revision: 1,
      headSha: 's1',
      findings: [{ id: 'F1', severity: 4, summary: 'Wrong rounding mode', action: 'Fix rounding' }],
      maxFeedbackRounds: 2,
    });
    expect(r1.escalatedAlert).toBeUndefined();
    expect(getOrchestratorLogicalView(repo).openAlerts).toHaveLength(0);

    const r2 = recordCodeReviewFeedback(repo, {
      workOrderId: 'calc-fix',
      revision: 1,
      headSha: 's2',
      findings: [{ id: 'F2', severity: 4, summary: 'Still wrong rounding mode', action: 'Fix rounding' }],
      maxFeedbackRounds: 2,
    });
    expect(r2.escalatedAlert).toBeDefined();
    expect(getOrchestratorLogicalView(repo).openAlerts).toHaveLength(1);
    expect(getEvaluationBaseline(repo, 'calc-fix')?.workOrder.status).toBe('PAUSED');
  });

  it('handles Scenario 3 (C7 scope escalation) reverse-mapping paths to domains without leaking paths', () => {
    const repo = setupRepo();
    issueOrReviseWorkOrder(repo, {
      id: 'agg-only',
      title: 'Agg only',
      purpose: 'Update totals logic.',
      acceptanceCriteria: ['Totals updated.'],
      domainIds: ['aggregation'],
    });
    const esc = recordScopeEscalation(repo, {
      workOrderId: 'agg-only',
      blockerKind: 'cross-domain-dependency',
      rawBlockedPaths: ['src/display/view.ts', 'src/unmapped/helper.ts'],
      summary: 'Need update inside src/display/view.ts to match totals contract.',
    });
    expect(esc.status).toBe('OPEN');
    expect(esc.payloadJson).toContain('display');
    expect(esc.payloadJson).not.toContain('src/display/view.ts');
    expect(esc.payloadJson).not.toContain('helper.ts');
    expect(getEvaluationBaseline(repo, 'agg-only')?.workOrder.status).toBe('BLOCKED_ON_RULING');
  });

  it('keeps an approved scope escalation blocked until the revised scope is published', () => {
    const repo = setupRepo();
    const order = { id: 'duration', title: 'Duration', purpose: 'Validate duration.',
      acceptanceCriteria: ['Reject invalid duration.'], domainIds: ['aggregation'] };
    issueOrReviseWorkOrder(repo, order);
    const esc = recordScopeEscalation(repo, {
      workOrderId: order.id, blockerKind: 'governance-protected',
      rawBlockedPaths: ['src/display/view.ts'], summary: 'Need display scope.',
    });
    const req = requestHumanDecision(repo, { workOrderId: order.id, reason: 'write_scope',
      summary: 'Approve scope revision?', options: ['Revise', 'Cancel'] });
    const { decision } = recordHumanDecision(repo, {
      requestId: req.id, approved: true, decisionSummary: 'Approve display scope.',
    });
    const item = () => withStateDb(repo, db => db.getOrchestratorItemBySlug(order.id));
    expect(item()?.stage).toBe('BLOCKED');
    expect(getEvaluationBaseline(repo, order.id)?.workOrder.status).toBe('BLOCKED_ON_RULING');
    recordProductRuling(repo, {
      triggerKind: 'scope_escalation', triggerId: esc.id, humanDecisionRef: decision.id,
      affectedWorkOrders: [order.id], decisionSummary: 'Approve display scope.',
      rationale: 'Display owns duration input.', workOrderRevisions: [{ ...order, domainIds: ['display'] }],
    });
    expect(item()?.stage).toBe('IMPL_QUEUED');
    expect(getEvaluationBaseline(repo, order.id)?.workOrder).toMatchObject({ revision: 2, domainIds: ['display'] });
  });

  it('handles Scenario 4 (A vs B contradiction): C6 HOLD -> O ruling -> v2 -> stale approval invalidated -> re-eval', () => {
    const repo = setupRepo();
    const woA = issueOrReviseWorkOrder(repo, {
      id: 'wo-agg',
      title: 'Aggregation gross',
      purpose: 'Report gross totals.',
      acceptanceCriteria: ['Output gross total.'],
      domainIds: ['aggregation'],
      publicContracts: ['totals-contract'],
    });
    const woB = issueOrReviseWorkOrder(repo, {
      id: 'wo-disp',
      title: 'Display net',
      purpose: 'Show net totals.',
      acceptanceCriteria: ['Display net total.'],
      domainIds: ['display'],
      publicContracts: ['totals-contract'],
    });

    // Simulate A already approved on v1 before contradiction caught for B
    const baseA_v1 = getEvaluationBaseline(repo, 'wo-agg')!;
    recordQualityVerdict(repo, {
      workOrderId: 'wo-agg',
      revision: 1,
      baselineHash: baseA_v1.baselineHash,
      headSha: 'shaA1',
      summary: 'A looked fine in isolation.',
    });
    expect(getEvaluationBaseline(repo, 'wo-agg')?.workOrder.status).toBe('APPROVED');

    // Q discovers contradiction across shared totals-contract and emits C6 alert
    const alert = recordProductQualityAlert(repo, {
      workOrderId: 'wo-disp',
      affectedWorkOrders: ['wo-agg', 'wo-disp'],
      affectedDomains: ['aggregation', 'display'],
      category: 'requirement-contradiction',
      productImpactSummary: 'Aggregation reports gross while Display renders net in src/display/view.ts.',
      contractGap: 'totals-contract did not disambiguate gross vs net.',
      options: ['Standardize on net totals', 'Expose both net and gross explicitly'],
    });
    expect(alert.payloadJson).not.toContain('src/display/view.ts');
    expect(getEvaluationBaseline(repo, 'wo-agg')?.workOrder.status).toBe('PAUSED');
    expect(getEvaluationBaseline(repo, 'wo-disp')?.workOrder.status).toBe('PAUSED');

    // M refuses integration while HOLD / OPEN alert exists
    expect(evaluateIntegrationEligibility(repo, { workOrderId: 'wo-agg', candidateSha: 'shaA1' }).eligible).toBe(false);

    // O issues Tier 2 ruling standardizing on net totals, revising A and updating Q baseline for both
    const ruled = recordProductRuling(repo, {
      triggerKind: 'product_quality_alert',
      triggerId: alert.id,
      affectedWorkOrders: ['wo-agg', 'wo-disp'],
      decisionSummary: 'Standardize totals-contract on net totals.',
      rationale: 'Matches product accounting intent.',
      criteriaUpdates: ['All totals-contract producers and consumers must use net totals.'],
      workOrderRevisions: [
        {
          id: 'wo-agg',
          title: 'Aggregation net',
          purpose: 'Report net totals.',
          acceptanceCriteria: ['Output net total matching totals-contract.'],
          domainIds: ['aggregation'],
          publicContracts: ['totals-contract'],
        },
      ],
    });
    expect(ruled.ruling.authorityTier).toBe('tier2_orchestrator');
    expect(getOrchestratorLogicalView(repo).openAlerts).toHaveLength(0);

    // Q independently sees the updated ruling in EvaluationBaseline for B
    const promptB = buildEvaluationBaselinePromptBlock(repo, 'wo-disp')!;
    expect(promptB.markdown).toContain('Standardize totals-contract on net totals.');
    expect(promptB.markdown).toContain('Aggregation net');

    // Stale v1 verdict on A is rejected by M
    expect(() => recordQualityVerdict(repo, {
      workOrderId: 'wo-agg',
      revision: 1,
      baselineHash: woA.workOrder.baselineHash,
      headSha: 'shaA1',
      summary: 'Old approval',
    })).toThrow(/Stale QualityVerdict/);

    // Re-evaluating both against new baseline succeeds and unlocks integration
    const baseA_v2 = getEvaluationBaseline(repo, 'wo-agg')!;
    const baseB_v2 = getEvaluationBaseline(repo, 'wo-disp')!;
    expect(baseA_v2.workOrder.revision).toBe(2);
    expect(baseB_v2.baselineHash).not.toBe(woB.workOrder.baselineHash);

    recordQualityVerdict(repo, {
      workOrderId: 'wo-agg',
      revision: baseA_v2.workOrder.revision,
      baselineHash: baseA_v2.baselineHash,
      headSha: 'shaA2',
      summary: 'Re-verified v2 net totals.',
    });
    recordQualityVerdict(repo, {
      workOrderId: 'wo-disp',
      revision: baseB_v2.workOrder.revision,
      baselineHash: baseB_v2.baselineHash,
      headSha: 'shaB2',
      summary: 'Re-verified v2 net totals.',
    });
    expect(evaluateIntegrationEligibility(repo, { workOrderId: 'wo-agg', candidateSha: 'shaA2' }).eligible).toBe(true);
    expect(evaluateIntegrationEligibility(repo, { workOrderId: 'wo-disp', candidateSha: 'shaB2' }).eligible).toBe(true);
  });

  it('supersedes only an obsolete single-task governance prompt when revising its verdict', () => {
    const repo = setupRepo();
    const issue = () => issueOrReviseWorkOrder(repo, { id: 'guarded', title: 'Guarded', purpose: 'Adjust policy',
      acceptanceCriteria: ['Keep the guard'], domainIds: ['aggregation'] }).workOrder;
    const first = issue();
    const old = recordQualityVerdict(repo,{workOrderId:first.id,revision:first.revision,baselineHash:first.baselineHash,
      headSha:'first',changedFiles:['crucible.config.json'],summary:'Reviewed'}).humanRequest!;
    const shared = {...old, id:old.id+'-shared',payloadJson:JSON.stringify({...JSON.parse(old.payloadJson),
      affectedWorkOrders:[first.id,'sibling']})};
    withStateDb(repo,db=>db.upsertProtocolMessage(shared));
    const next = issue();
    const current = recordQualityVerdict(repo,{workOrderId:next.id,revision:next.revision,baselineHash:next.baselineHash,
      headSha:'second',changedFiles:['crucible.config.json'],summary:'Reviewed'}).humanRequest!;
    withStateDb(repo,db=>{
      expect(db.getProtocolMessage(old.id)?.status).toBe('SUPERSEDED');
      expect(db.getProtocolMessage(shared.id)?.status).toBe('OPEN');
      expect(db.getProtocolMessage(current.id)?.status).toBe('OPEN');
    });
  });

  it('handles Scenario 5 (rebase/verify failure invalidates prior verdict) and Scenario 6 (Tier 3 governance gate)', () => {
    const repo = setupRepo();
    const wo = issueOrReviseWorkOrder(repo, {
      id: 'gov-change',
      title: 'Policy update',
      purpose: 'Update governance policy.',
      acceptanceCriteria: ['Policy aligned.'],
      domainIds: ['aggregation'],
    });

    // Tier 3 ruling without human approval throws HumanDecisionRequiredError
    expect(() => recordProductRuling(repo, {
      triggerKind: 'manual',
      affectedWorkOrders: ['gov-change'],
      decisionSummary: 'Relax blocking invariant.',
      rationale: 'Want faster merges.',
      changesGovernanceOrDomainBoundary: true,
    })).toThrow(HumanDecisionRequiredError);

    // Governance path touch routes C8 verdict to AWAITING_HUMAN_APPROVAL
    const verd = recordQualityVerdict(repo, {
      workOrderId: 'gov-change',
      revision: 1,
      baselineHash: wo.workOrder.baselineHash,
      headSha: 'shaGov',
      changedFiles: ['crucible.config.json'],
      summary: 'Looks clean but touches governance.',
    });
    expect(verd.workOrder.status).toBe('AWAITING_HUMAN_APPROVAL');
    expect(verd.humanRequest).toBeDefined();
    expect(evaluateIntegrationEligibility(repo, {
      workOrderId: 'gov-change',
      candidateSha: 'shaGov',
      changedFiles: ['crucible.config.json'],
    }).status).toBe('AWAITING_HUMAN_APPROVAL');

    // Approving C1 request unlocks integration
    recordHumanDecision(repo, {
      requestId: verd.humanRequest!.id,
      approved: true,
      decisionSummary: 'Approved policy update.',
      candidateSha: 'shaGov',
    });
    expect(evaluateIntegrationEligibility(repo, {
      workOrderId: 'gov-change',
      candidateSha: 'shaGov',
      changedFiles: ['crucible.config.json'],
    }).eligible).toBe(true);

    // Rebase/verify failure clears approval so old SHA cannot merge
    recordIntegrationOutcome(repo, {
      workOrderId: 'gov-change',
      outcome: 'REBASE_OR_VERIFY_FAILED',
      summary: 'Post-rebase check failed.',
    });
    expect(evaluateIntegrationEligibility(repo, {
      workOrderId: 'gov-change',
      candidateSha: 'shaGov',
    }).eligible).toBe(false);

    // Unused helper sanity check
    const req = requestHumanDecision(repo, {
      workOrderId: 'gov-change',
      reason: 'manual_check',
      summary: 'Confirm direction change.',
      options: ['Proceed', 'Cancel'],
    });
    expect(req.status).toBe('OPEN');
  });

  it('rejects invalid workOrderRevisions before mutating ruling or closing the triggering C6 alert', () => {
    const repo = setupRepo();
    issueOrReviseWorkOrder(repo, {
      id: 'wo-valid',
      title: 'Valid order',
      purpose: 'Keep totals valid.',
      acceptanceCriteria: ['Valid total.'],
      domainIds: ['aggregation'],
    });
    const alert = recordProductQualityAlert(repo, {
      workOrderId: 'wo-valid',
      affectedWorkOrders: ['wo-valid'],
      affectedDomains: ['aggregation'],
      category: 'contract-gap',
      productImpactSummary: 'Needs ruling.',
      contractGap: 'Contract missing rule.',
    });
    expect(() => recordProductRuling(repo, {
      triggerKind: 'product_quality_alert',
      triggerId: alert.id,
      affectedWorkOrders: ['wo-valid'],
      decisionSummary: 'Apply bad revision.',
      rationale: 'Should fail pre-validation.',
      workOrderRevisions: [
        {
          id: 'wo-valid',
          title: 'Bad scope',
          purpose: 'Targets unknown domain.',
          acceptanceCriteria: ['Never persisted.'],
          domainIds: ['nonexistent-domain'],
        },
      ],
    })).toThrow(/Unknown or inactive ontology domain/i);

    const view = getOrchestratorLogicalView(repo);
    expect(view.openAlerts.map((a) => a.id)).toContain(alert.id);
    expect(view.activeRulings).toHaveLength(0);
    expect(view.auditBudgetPolicy.maxRecommendedDomainsPerWorkOrder).toBe(1);
    expect(view.auditBudgetPolicy.maxRecommendedCriteriaPerWorkOrder).toBe(3);
    expect(view.auditBudgetPolicy.defaultEvaluatorCount).toBe(1);
    expect(getEvaluationBaseline(repo, 'wo-valid')?.workOrder.status).toBe('PAUSED');
  });

  it('pins chat-* session WorkOrders to sourceChatId and manual mergeApproval while keeping non-chat WorkOrders auto', () => {
    const repo = setupRepo();
    issueOrReviseWorkOrder(repo, {
      id: 'chat-s-123',
      title: 'Session worktree order',
      purpose: 'Work inside dedicated chat worktree.',
      acceptanceCriteria: ['Waits for human merge button.'],
      domainIds: ['aggregation'],
      sourceChatId: 's-123',
    });
    issueOrReviseWorkOrder(repo, {
      id: 'auto-wo',
      title: 'Standard work order',
      purpose: 'Default auto merge gate.',
      acceptanceCriteria: ['Keeps auto gate.'],
      domainIds: ['aggregation'],
    });
    const items = withStateDb(repo, (db) => ({
      chatItem: db.getOrchestratorItemBySlug('chat-s-123'),
      autoItem: db.getOrchestratorItemBySlug('auto-wo'),
    }));
    expect(items.chatItem?.sourceChatId).toBe('s-123');
    expect(items.chatItem?.gatePolicy.mergeApproval).toBe('manual');
    expect(items.autoItem?.sourceChatId).toBe('orchestrator-main');
    expect(items.autoItem?.gatePolicy.mergeApproval).toBe('auto');
  });

  it('binds session-owned logical attachments to WorkOrders, pins baselineHash, rejects cross-session binding, and strips untrusted CLI sessionId', async () => {
    const repo = setupRepo();
    const pngA = path.join(repo, 'ref-a.png');
    const pngB = path.join(repo, 'ref-b.png');
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x01]);
    fs.writeFileSync(pngA, pngBytes);
    fs.writeFileSync(pngB, Buffer.concat([pngBytes, Buffer.from([0x02])]));

    const attA = registerSessionAttachment(repo, { sessionId: 'sess-1', filePath: pngA });
    const attB = registerSessionAttachment(repo, { sessionId: 'sess-1', filePath: pngB });
    const attOther = registerSessionAttachment(repo, { sessionId: 'sess-2', filePath: pngA });

    expect(() => issueOrReviseWorkOrder(repo, {
      id: 'cross-bind',
      title: 'Cross session',
      purpose: 'Must fail.',
      acceptanceCriteria: ['Rejected.'],
      domainIds: ['aggregation'],
      sessionId: 'sess-1',
      attachmentIds: [attOther.logicalRef.attachmentId],
    })).toThrow(/not available in the current session/i);

    const wo1 = issueOrReviseWorkOrder(repo, {
      id: 'visual-wo',
      title: 'Visual order',
      purpose: 'Match reference layout.',
      acceptanceCriteria: ['Matches attached image.'],
      domainIds: ['aggregation'],
      sessionId: 'sess-1',
      attachmentIds: [attA.logicalRef.attachmentId],
    });
    expect(wo1.workOrder.attachmentIds).toEqual([attA.logicalRef.attachmentId]);

    const view1 = getOrchestratorLogicalView(repo, undefined, { sessionId: 'sess-1' });
    expect(view1.sessionAttachments?.map((a) => a.attachmentId)).toEqual([
      attA.logicalRef.attachmentId,
      attB.logicalRef.attachmentId,
    ]);
    expect(JSON.stringify(view1.sessionAttachments)).not.toContain('.crucible-runtime');
    expect(JSON.stringify(view1.sessionAttachments)).not.toContain('ref-a.png');

    const wo2 = issueOrReviseWorkOrder(repo, {
      id: 'visual-wo',
      title: 'Visual order',
      purpose: 'Match reference layout.',
      acceptanceCriteria: ['Matches attached image.'],
      domainIds: ['aggregation'],
      sessionId: 'sess-1',
      attachmentIds: [attA.logicalRef.attachmentId, attB.logicalRef.attachmentId],
    });
    expect(wo2.workOrder.baselineHash).not.toBe(wo1.workOrder.baselineHash);

    const wo3 = issueOrReviseWorkOrder(repo, {
      id: 'visual-wo',
      title: 'Visual order',
      purpose: 'Match reference layout.',
      acceptanceCriteria: ['Matches attached image.'],
      domainIds: ['aggregation'],
      sessionId: 'sess-1',
      attachmentIds: [attB.logicalRef.attachmentId, attA.logicalRef.attachmentId],
    });
    expect(wo3.workOrder.baselineHash).not.toBe(wo2.workOrder.baselineHash);

    const baselineBlock = buildEvaluationBaselinePromptBlock(repo, 'visual-wo');
    expect(baselineBlock?.markdown).toContain(attA.logicalRef.attachmentId);
    expect(baselineBlock?.markdown).toContain(attB.logicalRef.attachmentId);

    // Ruling revision cannot override trusted sessionId
    expect(() => recordProductRuling(repo, {
      triggerKind: 'manual',
      affectedWorkOrders: ['visual-wo'],
      decisionSummary: 'Attempt session override.',
      rationale: 'Must be blocked.',
      sessionId: 'sess-2',
      workOrderRevisions: [
        {
          id: 'visual-wo',
          title: 'Override attempt',
          purpose: 'Try overriding session.',
          acceptanceCriteria: ['Rejected.'],
          domainIds: ['aggregation'],
          attachmentIds: [attA.logicalRef.attachmentId],
          sessionId: 'sess-1',
        },
      ],
    })).toThrow(/cannot override trusted sessionId/i);

    const issueJsonPath = path.join(repo, 'issue-spoof.json');
    fs.writeFileSync(issueJsonPath, JSON.stringify({
      id: 'cli-spoof-wo',
      title: 'CLI spoof test',
      purpose: 'Verify untrusted JSON sessionId is ignored.',
      acceptanceCriteria: ['Must fail without trusted session.'],
      domainIds: ['aggregation'],
      sessionId: 'sess-1',
      attachmentIds: [attA.logicalRef.attachmentId],
    }), 'utf8');
    await expect(runCli(['proto', 'issue', '--repo', repo, '--file', issueJsonPath], { reviewPdmInstruction: async () => ({ route: 'forward', reason: 'Consistent' }), env: {} })).rejects.toThrow(/sessionId/i);

    const rulingJsonPath = path.join(repo, 'ruling-spoof.json');
    fs.writeFileSync(rulingJsonPath, JSON.stringify({
      triggerKind: 'manual',
      affectedWorkOrders: ['visual-wo'],
      decisionSummary: 'CLI ruling spoof test.',
      rationale: 'Untrusted revision sessionId must be stripped.',
      workOrderRevisions: [{
        id: 'visual-wo',
        title: 'CLI ruling override',
        purpose: 'Should fail under sess-2.',
        acceptanceCriteria: ['Rejected.'],
        domainIds: ['aggregation'],
        sessionId: 'sess-1',
        attachmentIds: [attA.logicalRef.attachmentId],
      }],
    }), 'utf8');
    await expect(runCli(['proto', 'ruling', '--repo', repo, '--session', 'sess-2', '--file', rulingJsonPath], { reviewPdmInstruction: async () => ({ route: 'forward', reason: 'Consistent' }), env: {} })).rejects.toThrow(/different session|not available/i);
  });

  it('keeps baselineHash stable when unrelated parallel or downstream WorkOrders and rulings are added', () => {
    const repo = setupRepo();
    const wo1 = issueOrReviseWorkOrder(repo, {
      id: 'wo-1',
      title: 'Parallel slice 1',
      purpose: 'Independent domain 1.',
      acceptanceCriteria: ['Slice 1 works.'],
      domainIds: ['aggregation'],
      publicContracts: ['agg-contract'],
    });
    const wo2 = issueOrReviseWorkOrder(repo, {
      id: 'wo-2',
      title: 'Parallel slice 2',
      purpose: 'Independent domain 2.',
      acceptanceCriteria: ['Slice 2 works.'],
      domainIds: ['display'],
      publicContracts: ['disp-contract'],
    });
    const wo3 = issueOrReviseWorkOrder(repo, {
      id: 'wo-3',
      title: 'Downstream slice',
      purpose: 'Depends on parallel slices.',
      acceptanceCriteria: ['Downstream works.'],
      domainIds: ['display'],
      publicContracts: ['cli-contract'],
      dependsOn: ['wo-1', 'wo-2'],
    });

    const base1 = getEvaluationBaseline(repo, 'wo-1')!;
    const base2 = getEvaluationBaseline(repo, 'wo-2')!;
    expect(base1.baselineHash).toBe(wo1.workOrder.baselineHash);
    expect(base2.baselineHash).toBe(wo2.workOrder.baselineHash);

    const v1 = recordQualityVerdict(repo, {
      workOrderId: 'wo-1',
      revision: 1,
      baselineHash: base1.baselineHash,
      headSha: 'sha1',
      summary: 'Approved parallel slice 1.',
    });
    const v2 = recordQualityVerdict(repo, {
      workOrderId: 'wo-2',
      revision: 1,
      baselineHash: base2.baselineHash,
      headSha: 'sha2',
      summary: 'Approved parallel slice 2.',
    });
    expect(v1.verdict.status).toBe('APPROVED');
    expect(v2.verdict.status).toBe('APPROVED');

    // A ruling affecting only wo-2 must not drift wo-1's baselineHash.
    recordProductRuling(repo, {
      triggerKind: 'manual',
      affectedWorkOrders: ['wo-2'],
      decisionSummary: 'Refine display formatting note.',
      rationale: 'Display-only adjustment.',
      criteriaUpdates: ['Use compact labels.'],
    });
    expect(getEvaluationBaseline(repo, 'wo-1')!.baselineHash).toBe(wo1.workOrder.baselineHash);

    // Revising upstream wo-1 must invalidate downstream wo-3's baselineHash.
    issueOrReviseWorkOrder(repo, {
      id: 'wo-1',
      title: 'Parallel slice 1 revised',
      purpose: 'Updated independent domain 1.',
      acceptanceCriteria: ['Slice 1 v2 works.'],
      domainIds: ['aggregation'],
      publicContracts: ['agg-contract'],
    });
    expect(getEvaluationBaseline(repo, 'wo-3')!.baselineHash).not.toBe(wo3.workOrder.baselineHash);
  });

  it('preserves active stage on HOLD alert while session is RUNNING and transitions to BLOCKED on completion', () => {
    const repo = setupRepo();
    issueOrReviseWorkOrder(repo, {
      id: 'wo-sibling',
      title: 'Running sibling',
      purpose: 'Keep running state accurate across sibling HOLD alert.',
      acceptanceCriteria: ['Stays IMPLEMENTING until session completes.'],
      domainIds: ['aggregation'],
    });

    const claimed = claimNextOrchestratorDispatches(repo, { workerRef: 'pid:12345' });
    expect(claimed.claimed).toHaveLength(1);
    const dispatch = claimed.claimed[0]!;
    expect(dispatch.item.stage).toBe('IMPLEMENTING');
    expect(dispatch.session.status).toBe('RUNNING');

    const alert = recordProductQualityAlert(repo, {
      workOrderId: 'wo-sibling',
      affectedWorkOrders: ['wo-sibling'],
      affectedDomains: ['aggregation'],
      category: 'requirement-contradiction',
      productImpactSummary: 'Sibling alert raised while worker is running.',
      contractGap: 'Pending ruling.',
    });

    const pausedWo = getEvaluationBaseline(repo, 'wo-sibling')?.workOrder;
    expect(pausedWo?.status).toBe('PAUSED');
    const duringRunItem = withStateDb(repo, (db) => db.getOrchestratorItemBySlug('wo-sibling'));
    expect(duringRunItem?.stage).toBe('IMPLEMENTING');
    expect(duringRunItem?.blockedReason).toContain(`HOLD (${alert.id})`);

    const completed = completeOrchestratorSession(repo, {
      sessionId: dispatch.session.id,
      outcome: 'COMPLETED',
      note: 'Worker finished while HOLD was pending.',
    });
    expect(completed.item.stage).toBe('BLOCKED');
    expect(completed.item.blockedReason).toContain(`HOLD (${alert.id})`);
  });

  it('releases orphaned trigger-held sibling WorkOrders, resets auto-recover count, and exposes live batch/queue state', () => {
    const repo = setupRepo();
    issueOrReviseWorkOrder(repo, {
      id: 'wo-agg',
      title: 'Agg task',
      purpose: 'Aggregate totals.',
      acceptanceCriteria: ['Accurate total.'],
      domainIds: ['aggregation'],
      sessionId: 's-live',
    });
    issueOrReviseWorkOrder(repo, {
      id: 'wo-disp',
      title: 'Disp task',
      purpose: 'Display totals.',
      acceptanceCriteria: ['Clear display.'],
      domainIds: ['display'],
      sessionId: 's-live',
    });

    const aggItem = withStateDb(repo, (db) => db.getOrchestratorItemBySlug('wo-agg')!);
    const dispItem = withStateDb(repo, (db) => db.getOrchestratorItemBySlug('wo-disp')!);

    // Seed exhausted prior auto-recoveries on wo-agg.
    const tOld = '2026-12-24T07:43:00.000Z';
    withStateDb(repo, (db) => {
      for (let i = 1; i <= 2; i += 1) {
        db.claimLifecycleAction({
          actionKey: `orch-recover:${aggItem.id}:old_${i}`,
          actionKind: 'orchestrator-auto-recover',
          targetRef: aggItem.id,
          triggerSource: 'orchestrate',
          initialStatus: 'COMPLETED',
          evidenceJson: '{}',
          detail: `${aggItem.id} lane=impl attempt=${i}/2`,
          now: tOld,
        });
      }
    });
    expect(withStateDb(repo, (db) => countAutoRecoveriesSinceLastRetry(db, aggItem))).toBe(2);

    // Multi-WO alert places BOTH wo-agg and wo-disp into PAUSED / BLOCKED.
    const alert = recordProductQualityAlert(repo, {
      workOrderId: 'wo-agg',
      affectedWorkOrders: ['wo-agg', 'wo-disp'],
      affectedDomains: ['aggregation', 'display'],
      category: 'contract-gap',
      productImpactSummary: 'Both tasks held pending ruling.',
      contractGap: 'Shared contract gap.',
    });
    expect(getEvaluationBaseline(repo, 'wo-agg')?.workOrder.status).toBe('PAUSED');
    expect(getEvaluationBaseline(repo, 'wo-disp')?.workOrder.status).toBe('PAUSED');

    // Ruling lists ONLY wo-agg in affectedWorkOrders -> wo-disp MUST still be released!
    recordProductRuling(repo, {
      triggerKind: 'product_quality_alert',
      triggerId: alert.id,
      affectedWorkOrders: ['wo-agg'],
      decisionSummary: 'Resolved contract gap.',
      rationale: 'Unblock all held work orders.',
    });
    expect(getEvaluationBaseline(repo, 'wo-agg')?.workOrder.status).toBe('ACTIVE');
    expect(getEvaluationBaseline(repo, 'wo-disp')?.workOrder.status).toBe('ACTIVE');
    const dispAfter = withStateDb(repo, (db) => db.getOrchestratorItemBySlug('wo-disp')!);
    expect(dispAfter.stage).toBe('IMPL_QUEUED');
    expect(dispAfter.blockedReason).toBeNull();
    expect(withStateDb(repo, (db) => countAutoRecoveriesSinceLastRetry(db, aggItem))).toBe(0);
    expect(withStateDb(repo, (db) => countAutoRecoveriesSinceLastRetry(db, dispItem))).toBe(0);

    // Simulate stale batch.stagedSlugs claiming both are staged while live queue shows 1 STAGED and 1 VERIFY_FAILED.
    withStateDb(repo, (db) => {
      const batch = db.listIntegrationBatches({ includeTerminal: true })[0]!;
      db.upsertIntegrationBatch({
        ...batch,
        status: 'STAGING',
        stagedSlugs: ['wo-agg', 'wo-disp'],
      });
      db.upsertOrchestratorItem({ ...db.getOrchestratorItemBySlug('wo-agg')!, stage: 'STAGED' });
      db.upsertOrchestratorItem({ ...db.getOrchestratorItemBySlug('wo-disp')!, stage: 'VERIFY_FAILED' });
    });

    const view = getOrchestratorLogicalView(repo);
    const batchView = view.integrationBatches?.find((b) => b.chatSessionId === 's-live');
    expect(batchView).toMatchObject({
      stagedCount: 1,
      totalCount: 2,
      runningCount: 0,
      blockedCount: 0,
      failedCount: 1,
      nonStagedMembers: [{ workOrderId: 'wo-disp', stage: 'VERIFY_FAILED' }],
    });
    expect(view.workOrders.find((w) => w.id === 'wo-agg')?.queueStage).toBe('STAGED');
    expect(view.workOrders.find((w) => w.id === 'wo-disp')?.queueStage).toBe('VERIFY_FAILED');
  });

  it('resets task_status resumeCount and breaker exit reason on WorkOrder revision and ruling re-queue', () => {
    const repo = setupRepo();
    issueOrReviseWorkOrder(repo, {
      id: 'wo-breaker',
      title: 'Breaker reset v1',
      purpose: 'Test breaker reset.',
      acceptanceCriteria: ['Resets on revision.'],
      domainIds: ['aggregation'],
    });
    const seedBreaker = () => {
      withStateDb(repo, (db) => {
        db.upsertTaskStatus({
          slug: 'wo-breaker',
          phase: 'VERIFY_FAILED',
          baseRef: 'main',
          headSha: 'sha-1',
          verifiedSha: null,
          verifyPassed: false,
          verifyAttempts: 2,
          resumeCount: 2,
          lastExitReason: 'breaker',
          note: 'Breaker tripped',
          updatedAt: '2026-12-24T10:35:00.000Z',
        }, false);
      });
    };

    // 1. Revising the WorkOrder clears resumeCount and breaker.
    seedBreaker();
    issueOrReviseWorkOrder(repo, {
      id: 'wo-breaker',
      title: 'Breaker reset v2',
      purpose: 'Test breaker reset after revision.',
      acceptanceCriteria: ['Resets on revision v2.'],
      domainIds: ['aggregation'],
    });
    const afterRev = withStateDb(repo, (db) => db.getTaskStatus('wo-breaker')!);
    expect(afterRev.resumeCount).toBeUndefined();
    expect(afterRev.lastExitReason).toBeUndefined();

    // 2. Resolving a HOLD ruling re-queues to IMPL_QUEUED and clears resumeCount and breaker.
    const alert = recordProductQualityAlert(repo, {
      workOrderId: 'wo-breaker',
      affectedWorkOrders: ['wo-breaker'],
      affectedDomains: ['aggregation'],
      category: 'contract-gap',
      productImpactSummary: 'Needs ruling.',
      contractGap: 'Gap.',
    });
    seedBreaker();
    recordProductRuling(repo, {
      triggerKind: 'product_quality_alert',
      triggerId: alert.id,
      affectedWorkOrders: ['wo-breaker'],
      decisionSummary: 'Unblock and retry.',
      rationale: 'Reset breaker.',
    });
    const afterRuling = withStateDb(repo, (db) => db.getTaskStatus('wo-breaker')!);
    expect(afterRuling.resumeCount).toBeUndefined();
    expect(afterRuling.lastExitReason).toBeUndefined();
  });

  it('keeps blocked implementation out of merge despite an open request', () => {
    const repo = setupRepo();
    const id = 'terrain-blocked';
    issueOrReviseWorkOrder(repo, { id, title: 'Terrain', purpose: 'Test', acceptanceCriteria: ['Render'], domainIds: ['aggregation'] });
    const { session } = claimNextOrchestratorDispatches(repo).claimed[0]!;
    requestHumanDecision(repo, { workOrderId: id, reason: 'input', summary: 'Previous failure', options: ['Retry'] });
    const { item } = completeOrchestratorSession(repo, {
      sessionId: session.id, outcome: 'FAILED', nextStageOverride: 'BLOCKED', blockedReason: 'Input truncated',
    });
    expect(item).toMatchObject({ stage: 'BLOCKED', blockedReason: 'Input truncated' });
    expect(() => approveOrchestratorGate(repo, id)).toThrow();
    expect(() => retryOrchestratorItem(repo, id, { stage: 'merge' })).toThrow();
  });

  it('excludes older decisions from dispatch without deleting their history', () => {
    const repo = setupRepo();
    const id = 'terrain-revision';
    issueOrReviseWorkOrder(repo, { id, title: 'Terrain', purpose: 'Test', acceptanceCriteria: ['Render'], domainIds: ['aggregation'] });
    requestHumanDecision(repo, { workOrderId: id, reason: 'input', summary: 'Old failure', options: ['Retry'], preserveItemStage: true });
    withStateDb(repo, db => {
      const wo = db.getWorkOrder(id)!;
      const active = () => db.listProtocolMessages({ kind: 'human_decision_request', status: 'OPEN' });
      expect(active()).toHaveLength(1);
      db.upsertWorkOrder({ ...wo, revision: wo.revision + 1 });
      expect(active()).toHaveLength(0);
      expect(db.listProtocolMessages({ kind: 'human_decision_request' })).toHaveLength(1);
    });
  });

  it('deduplicates OPEN human_decision_request rows for matching (workOrderId, reason) and honors preserveItemStage', () => {
    const repo = setupRepo();
    issueOrReviseWorkOrder(repo, {
      id: 'wo-dedup-a',
      title: 'Dedup A',
      purpose: 'Verify hreq dedup.',
      acceptanceCriteria: ['Single open hreq per reason.'],
      domainIds: ['aggregation'],
    });
    issueOrReviseWorkOrder(repo, {
      id: 'wo-dedup-b',
      title: 'Dedup B',
      purpose: 'Verify sibling merge.',
      acceptanceCriteria: ['Merges affectedWorkOrders.'],
      domainIds: ['aggregation'],
    });
    withStateDb(repo, (db) => {
      const it = db.getOrchestratorItemBySlug('wo-dedup-a')!;
      db.upsertOrchestratorItem({ ...it, stage: 'VERIFY_FAILED', blockedReason: 'original failure' });
    });

    const r1 = requestHumanDecision(repo, {
      workOrderId: 'wo-dedup-a',
      reason: 'death_spiral_detected',
      summary: 'First occurrence.',
      options: ['Retry', 'Cancel'],
      preserveItemStage: true,
      now: '2026-12-24T11:00:00.000Z',
    });
    const r2 = requestHumanDecision(repo, {
      workOrderId: 'wo-dedup-a',
      affectedWorkOrders: ['wo-dedup-b'],
      reason: 'death_spiral_detected',
      summary: 'Second occurrence.',
      options: ['Retry', 'Cancel'],
      preserveItemStage: true,
      now: '2026-12-24T11:05:00.000Z',
    });

    expect(r2.id).toBe(r1.id);
    const payload = JSON.parse(r2.payloadJson) as { occurrenceCount: number; summary: string; affectedWorkOrders: string[] };
    expect(payload.occurrenceCount).toBe(2);
    expect(payload.summary).toBe('Second occurrence.');
    expect(payload.affectedWorkOrders).toEqual(['wo-dedup-a', 'wo-dedup-b']);
    expect(withStateDb(repo, (db) => db.listProtocolMessages({ kind: 'human_decision_request', status: 'OPEN' }))).toHaveLength(1);
    const preserved = withStateDb(repo, (db) => db.getOrchestratorItemBySlug('wo-dedup-a')!);
    expect(preserved.stage).toBe('VERIFY_FAILED');
    expect(preserved.blockedReason).toBe('original failure');

    // Different reason creates a separate OPEN request.
    const other = requestHumanDecision(repo, {
      workOrderId: 'wo-dedup-a',
      reason: 'manual_check',
      summary: 'Different reason.',
      options: ['Approve'],
      now: '2026-12-24T11:06:00.000Z',
    });
    expect(other.id).not.toBe(r1.id);

    // Resolving the first request allows a fresh one for the same reason.
    recordHumanDecision(repo, {
      requestId: r1.id,
      approved: false,
      decisionSummary: 'Reset and retry.',
      now: '2026-12-24T11:07:00.000Z',
    });
    const r3 = requestHumanDecision(repo, {
      workOrderId: 'wo-dedup-a',
      reason: 'death_spiral_detected',
      summary: 'Recurred after resolution.',
      options: ['Cancel'],
      now: '2026-12-24T11:08:00.000Z',
    });
    expect(r3.id).not.toBe(r1.id);
  });

  describe('explicit file constraints across chat turns and rulings', () => {
    const sessionId = 's-review';
    const task = { id: 'detail', title: 'Detail', purpose: 'Show totals.',
      domainIds: ['display'], acceptanceCriteria: ['Show totals.'] };
    const file = 'src/display/a.ts';
    function save(repo: string, ...requests: string[]) {
      const dir = path.join(repo, '.crucible-runtime', 'chat-sessions');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, sessionId + '.json'), JSON.stringify({ id: sessionId,
        messages: requests.map(markdown => ({ role: 'user', markdown })) }));
    }

    it.each(['対象ファイル:', '**対象ファイル:**', '### **対象ファイル**：', '## Target files'])(
      'retains %s across confirmation but stops at a subsequent task', heading => {
        const repo = setupRepo();
        const request = '**ID:** detail\n' + heading + '\n- `' + file + '`';
        save(repo, request, 'その条件で進めてください');
        expect(issueOrReviseWorkOrder(repo, { ...task, sessionId }).workOrder.physicalScopeGlobs).toEqual([file]);
        save(repo, request, 'ID: another\n別の案件です。', 'お願いします');
        expect(issueOrReviseWorkOrder(repo, { ...task, sessionId, id: 'another' }).workOrder.physicalScopeGlobs)
          .toEqual(['src/display/**']);
      });

    it('separates adjacent requirements from each task file list without blank lines', () => {
      const repo = setupRepo();
      const tasks = [
        ['detail', 'decodeL16ToMonoFloat32 の sampleRate を検証する。'],
        ['drum', 'renderDrumTrack の velocity を検証する。'],
        ['voice', 'QA有効時の maxAttempts を外部API呼び出し前に検証する。'],
      ] as const;
      save(repo, tasks.map(([id, goal]) => [
        'ID: ' + id, '対象ファイル', 'src/display/' + id + '.ts', 'src/display/' + id + '.test.ts',
        goal, '既定値と有限値の処理を維持する。',
      ].join('\r\n')).join('\r\n'), 'その条件で進めてください');
      for (const [id] of tasks) {
        const { workOrder } = issueOrReviseWorkOrder(repo, { ...task, id, sessionId });
        expect(workOrder.physicalScopeGlobs).toEqual(['src/display/' + id + '.test.ts', 'src/display/' + id + '.ts']);
      }
    });

    it.each(['実装要件：\n・既定値0.96を維持する。', 'Requirements:\n- Preserve the default value.'])(
      'preserves quoted and extensionless paths before %s', tail => {
        const repo = setupRepo();
        save(repo, 'ID: detail\nTarget files:\n- `src/display/README`\n- ' + file + '\n' + tail);
        expect(issueOrReviseWorkOrder(repo, { ...task, sessionId }).workOrder.physicalScopeGlobs)
          .toEqual(['src/display/README', file]);
      });

    it.each(['../escape.ts', 'outside/b.ts', 'src/display/**', 'outside/検証する。'])(
      'rejects a suspect path adjacent to requirement text: %s', bad => {
        const repo = setupRepo();
        const request = 'ID: detail\n対象ファイル\n' + file + '\n';
        for (const tail of [bad + '\n境界値を検証する。', '境界値を検証する。\n' + bad]) {
          save(repo, request + tail);
          expect(() => issueOrReviseWorkOrder(repo, { ...task, sessionId })).toThrow();
        }
      });

    it('retains the matching list across a clarification and rejects a mismatched confirmation ID', () => {
      const repo = setupRepo();
      const request = 'ID: detail\n対象ファイル:\n' + file;
      save(repo, request, 'その条件で進めてください');
      expect(() => issueOrReviseWorkOrder(repo, { ...task, id: 'another', sessionId })).toThrow(/task ID/);
      save(repo, request, 'テストは既存のものを使ってください。', 'はい');
      expect(issueOrReviseWorkOrder(repo, { ...task, sessionId }).workOrder.physicalScopeGlobs).toEqual([file]);
    });

    it('does not assign an unbound list to either of two tasks', () => {
      const repo = setupRepo();
      save(repo, '対象ファイル:\n' + file);
      for (const id of ['detail', 'another']) {
        expect(() => issueOrReviseWorkOrder(repo, { ...task, id, sessionId })).toThrow(/task ID/);
      }
      expect(withStateDb(repo, db => db.listWorkOrders())).toHaveLength(0);
    });

    it.each(['one message', 'separate messages'])('binds parallel file lists across later clarifications (%s)', mode => {
      const repo = setupRepo();
      const second = 'src/display/b.ts';
      const requests = ['ID: detail\n対象ファイル:\n' + file, 'ID: other\n対象ファイル:\n' + second];
      save(repo, ...(mode === 'one message' ? [requests.join('\n\n')] : requests),
        'ID: other\n説明を補足します。', '両方を並列で進めてください');
      for (const [id, target, outside] of [['other', second, file], ['detail', file, second]] as const) {
        const issued = issueOrReviseWorkOrder(repo, { ...task, id, sessionId });
        expect(issued.workOrder.physicalScopeGlobs).toEqual([target]);
        expect(withStateDb(repo, db => db.getOrchestratorItemBySlug(id)?.scopeGlobs)).toEqual([target]);
        const specMarkdown = fs.readFileSync(path.join(repo, issued.specPath), 'utf8');
        expect(evaluateSpecWriteGuard({ specMarkdown, changedFiles: [outside] }).passed).toBe(false);
      }
    });

    it.each(['', 'ID: other\n'])('holds unresolved lists after arbitrary follow-ups (%s)', prefix => {
      const repo = setupRepo();
      const request = prefix + '対象ファイル:\n' + file;
      save(repo, request, 'テストもお願いします', 'その条件で進めてください');
      expect(() => issueOrReviseWorkOrder(repo, { ...task, sessionId })).toThrow(/task ID/);
      withStateDb(repo, db => {
        expect(db.getWorkOrder(task.id)).toBeFalsy();
        expect(db.getOrchestratorItemBySlug(task.id)).toBeFalsy();
      });
      save(repo, request, 'ID: detail\n対象ファイル:\n' + file);
      expect(issueOrReviseWorkOrder(repo, { ...task, sessionId }).workOrder.physicalScopeGlobs).toEqual([file]);
    });

    it('requires an explicit correction for a duplicate task ID or an orphan list', () => {
      const repo = setupRepo();
      const request = 'ID: detail\n対象ファイル:\n' + file;
      for (const invalid of [request + '\n\n' + request, '対象ファイル:\nsrc/display/b.ts\n\n' + request]) {
        save(repo, invalid, 'ID: other\n説明の補足');
        expect(() => issueOrReviseWorkOrder(repo, { ...task, sessionId })).toThrow(/task ID/);
      }
    });

    it('keeps a missing list on hold until that task supplies its own files', () => {
      const repo = setupRepo();
      const mixed = 'ID: detail\n対象ファイル:\n' + file + '\n\nID: beta\nテストの調整';
      const beta = { ...task, id: 'beta', sessionId };
      const followup = 'ID: beta\nエラー文言も確認してください';
      save(repo, mixed, followup, 'お願いします');
      expect(() => issueOrReviseWorkOrder(repo, beta)).toThrow(/task ID/);
      expect(withStateDb(repo, db => db.getOrchestratorItemBySlug(beta.id))).toBeFalsy();
      expect(issueOrReviseWorkOrder(repo, { ...task, sessionId }).workOrder.physicalScopeGlobs).toEqual([file]);
      save(repo, mixed, followup, 'ID: beta\n対象ファイル:\nsrc/display/b.ts');
      const issued = issueOrReviseWorkOrder(repo, beta);
      expect(issued.workOrder.physicalScopeGlobs).toEqual(['src/display/b.ts']);
      const specMarkdown = fs.readFileSync(path.join(repo, issued.specPath), 'utf8');
      expect(evaluateSpecWriteGuard({ specMarkdown, changedFiles: [file] }).passed).toBe(false);
    });

    it.each(['same request', 'later request'])('isolates a duplicate ID and its correction (%s)', mode => {
      const repo = setupRepo();
      const original = 'ID: detail\n対象ファイル:\n' + file;
      const other = 'ID: newer\n対象ファイル:\nsrc/display/b.ts';
      const duplicate = other + '\n\n' + other;
      const requests = mode === 'same request' ? [original + '\n\n' + duplicate] : [original, duplicate];
      const older = { ...task, sessionId };
      const newer = { ...older, id: 'newer' };
      save(repo, original);
      issueOrReviseWorkOrder(repo, older);
      save(repo, ...requests, 'ID: newer\n補足です');
      expect(() => issueOrReviseWorkOrder(repo, newer)).toThrow(/task ID/);
      expect(issueOrReviseWorkOrder(repo, older).workOrder.physicalScopeGlobs).toEqual([file]);
      save(repo, ...requests, other);
      expect(issueOrReviseWorkOrder(repo, newer).workOrder.physicalScopeGlobs).toEqual(['src/display/b.ts']);
      expect(issueOrReviseWorkOrder(repo, older).workOrder.physicalScopeGlobs).toEqual([file]);
    });

    it('retains a separately described task across later file lists for other IDs', () => {
      const repo = setupRepo();
      save(repo, 'ID: first\n対象ファイル:\n' + file, 'ID: detail\n独立した依頼です。',
        'ID: last\n対象ファイル:\nsrc/display/b.ts');
      expect(issueOrReviseWorkOrder(repo, { ...task, sessionId }).workOrder.physicalScopeGlobs).toEqual(['src/display/**']);
    });

    it('holds a split request across another task and binds the correction to its own queue and guard', () => {
      const repo = setupRepo();
      const alpha = { ...task, id: 'alpha', sessionId };
      const first = 'ID: alpha\n表示の検証を追加してください。';
      const orphan = '対象ファイル:\n' + file;
      const second = 'src/display/b.ts';
      const beta = 'ID: beta\n対象ファイル:\n' + second;
      save(repo, first, orphan);
      expect(() => issueOrReviseWorkOrder(repo, alpha)).toThrow(/task ID/);
      save(repo, first, orphan, beta);
      const other = issueOrReviseWorkOrder(repo, { ...task, id: 'beta', sessionId });
      expect(other.workOrder.physicalScopeGlobs).toEqual([second]);
      expect(() => issueOrReviseWorkOrder(repo, alpha)).toThrow(/task ID/);
      withStateDb(repo, db => {
        expect(db.getWorkOrder('alpha')).toBeFalsy();
        expect(db.getOrchestratorItemBySlug('alpha')).toBeFalsy();
        expect(db.getOrchestratorItemBySlug('beta')?.scopeGlobs).toEqual([second]);
      });
      save(repo, first, orphan, beta, 'ID: alpha\n' + orphan);
      const issued = issueOrReviseWorkOrder(repo, alpha);
      expect(issued.workOrder.physicalScopeGlobs).toEqual([file]);
      expect(withStateDb(repo, db => db.getOrchestratorItemBySlug('alpha')?.scopeGlobs)).toEqual([file]);
      const specMarkdown = fs.readFileSync(path.join(repo, issued.specPath), 'utf8');
      expect(evaluateSpecWriteGuard({ specMarkdown, changedFiles: [file] }).passed).toBe(true);
      expect(evaluateSpecWriteGuard({ specMarkdown, changedFiles: [second] }).passed).toBe(false);
    });

    it('does not release the held ID through a different list or the same list assigned elsewhere', () => {
      const repo = setupRepo();
      const first = 'ID: detail\n表示の検証';
      const orphan = '対象ファイル:\n' + file;
      const other = 'ID: other\n' + orphan;
      save(repo, first, orphan, other);
      expect(issueOrReviseWorkOrder(repo, { ...task, sessionId, id: 'other' }).workOrder.physicalScopeGlobs).toEqual([file]);
      expect(() => issueOrReviseWorkOrder(repo, { ...task, sessionId })).toThrow(/task ID/);
      save(repo, first, orphan, 'ID: detail\n対象ファイル:\nsrc/display/b.ts');
      expect(() => issueOrReviseWorkOrder(repo, { ...task, sessionId })).toThrow(/task ID/);
      save(repo, first, orphan, 'ID: detail\n' + orphan);
      expect(issueOrReviseWorkOrder(repo, { ...task, sessionId }).workOrder.physicalScopeGlobs).toEqual([file]);
    });

    it.each([
      ['ID first', 'ID: detail\n表示の検証'], ['list first', 'ID: detail\n表示の検証'],
      ['ID first', 'ID: detail'], ['list first', 'ID: detail'],
    ])('requires the original file set in either order (%s, %s)', (order, declaration) => {
      const repo = setupRepo();
      const list = '対象ファイル:\n' + file;
      const requests = order === 'ID first' ? [declaration, list] : [list, declaration];
      const issue = () => issueOrReviseWorkOrder(repo, { ...task, sessionId });
      save(repo, ...requests);
      expect(issue).toThrow(/task ID/);
      save(repo, ...requests, 'ID: detail\n対象ファイル:\nsrc/display/b.ts');
      expect(issue).toThrow(/task ID/);
      withStateDb(repo, db => {
        expect(db.getWorkOrder(task.id)).toBeFalsy();
        expect(db.getOrchestratorItemBySlug(task.id)).toBeFalsy();
      });
      save(repo, ...requests, 'ID: detail\n対象ファイル:\nsrc/display/b.ts', 'ID: detail\n' + list);
      expect(issue().workOrder.physicalScopeGlobs).toEqual([file]);
    });

    it.each([
      ['ab', 'ab'], ['ab', 'ba'], ['ba', 'ab'], ['ba', 'ba'],
    ])('matches multiple held tasks with list order %s and correction order %s', (lists, corrections) => {
      const repo = setupRepo();
      const requests = ['ID: alpha\n表示の検証\nID: beta\n集計の検証'];
      const list = (key: string) => '対象ファイル:\nsrc/display/' + key + '.ts';
      for (const key of lists) requests.push(list(key));
      for (const key of corrections) {
        const id = key === 'a' ? 'alpha' : 'beta';
        const target = 'src/display/' + key + '.ts';
        const outside = key === 'a' ? 'src/display/b.ts' : file;
        const issue = () => issueOrReviseWorkOrder(repo, { ...task, id, sessionId });
        save(repo, ...requests, 'ID: ' + id + '\n' + list('unrelated'));
        expect(issue).toThrow(/task ID/);
        requests.push('ID: ' + id + '\n' + list(key));
        save(repo, ...requests);
        const issued = issue();
        expect(issued.workOrder.physicalScopeGlobs).toEqual([target]);
        expect(withStateDb(repo, db => db.getOrchestratorItemBySlug(id)?.scopeGlobs)).toEqual([target]);
        const specMarkdown = fs.readFileSync(path.join(repo, issued.specPath), 'utf8');
        expect(evaluateSpecWriteGuard({ specMarkdown, changedFiles: [target] }).passed).toBe(true);
        expect(evaluateSpecWriteGuard({ specMarkdown, changedFiles: [outside] }).passed).toBe(false);
      }
    });

    it('matches each ownerless list in full before allowing a later unrestricted request', () => {
      const repo = setupRepo();
      const plain = 'ID: detail\n独立した依頼です。';
      const orphan = '対象ファイル:\n' + file + '\nsrc/display/b.ts';
      const another = '対象ファイル:\nsrc/display/c.ts';
      const first = 'ID: first\nTarget files:\n- src\\display\\b.ts\n- `' + file + '`';
      const second = 'ID: second\n' + another;
      for (const correction of ['ID: first\n対象ファイル:\n' + file, first + '\nsrc/display/extra.ts',
        first + '\n\n' + first]) {
        save(repo, orphan, correction, plain);
        expect(() => issueOrReviseWorkOrder(repo, { ...task, sessionId })).toThrow(/task ID/);
      }
      save(repo, orphan, another, first, plain);
      expect(() => issueOrReviseWorkOrder(repo, { ...task, sessionId })).toThrow(/task ID/);
      save(repo, orphan, another, first, second, plain);
      expect(issueOrReviseWorkOrder(repo, { ...task, sessionId }).workOrder.physicalScopeGlobs).toEqual(['src/display/**']);
    });

    it('does not let an ownerless request block a later independent task after correction', () => {
      const repo = setupRepo();
      const orphan = '対象ファイル:\n' + file;
      const plain = 'ID: detail\n別の依頼です。';
      save(repo, orphan, plain);
      expect(() => issueOrReviseWorkOrder(repo, { ...task, sessionId })).toThrow(/task ID/);
      save(repo, orphan, 'ID: first\n' + orphan, plain);
      expect(issueOrReviseWorkOrder(repo, { ...task, sessionId }).workOrder.physicalScopeGlobs).toEqual(['src/display/**']);
    });

    it.each(['scope', 'late revision'])('keeps alert, ruling, queue and spec unchanged on %s failure', failure => {
      const repo = setupRepo();
      save(repo, 'ID: detail\n対象ファイル:\n' + file);
      const original = issueOrReviseWorkOrder(repo, { ...task, sessionId });
      const spec = path.join(repo, original.specPath);
      const before = fs.readFileSync(spec, 'utf8');
      const alert = recordProductQualityAlert(repo, { workOrderId: task.id, category: 'contract-gap',
        productImpactSummary: 'Wrong amount.', contractGap: 'Mismatch.' });
      const other = { ...task, id: 'another' };
      if (failure === 'late revision') {
        const merged = issueOrReviseWorkOrder(repo, other).workOrder;
        withStateDb(repo, db => db.upsertWorkOrder({ ...merged, status: 'MERGED' }));
        save(repo, '確認しました。');
      } else save(repo, 'ID: detail\n対象ファイル:\nsrc/display/b.ts');
      const item = withStateDb(repo, db => db.getOrchestratorItemBySlug(task.id));
      expect(() => recordProductRuling(repo, { sessionId, triggerKind: 'product_quality_alert', triggerId: alert.id,
        affectedWorkOrders: [task.id], decisionSummary: 'Update totals.', rationale: 'Fix mismatch.',
        workOrderRevisions: failure === 'scope' ? [task] : [task, other],
      })).toThrow(failure === 'scope' ? /widen/ : /already merged/i);
      withStateDb(repo, db => {
        expect(db.getProtocolMessage(alert.id)?.status).toBe('OPEN');
        expect(db.listProductRulings()).toHaveLength(0);
        expect(db.getWorkOrder(task.id)?.revision).toBe(1);
        expect(db.getOrchestratorItemBySlug(task.id)).toEqual(item);
      });
      expect(fs.readFileSync(spec, 'utf8')).toBe(before);
    });
  });

  it.each(['sibling projection', 'deferred commit'])('rolls back the complete ruling on %s failure and permits retry', failure => {
    const repo = setupRepo();
    const task = { id: 'detail', title: 'Detail', purpose: 'Show totals.',
      domainIds: ['display'], acceptanceCriteria: ['Show totals.'] };
    const ids = ['detail', 'sibling', 'obsolete'];
    const specs = ids.map(id => path.join(repo, issueOrReviseWorkOrder(repo, { ...task, id }).specPath));
    const original = specs.map(file => fs.readFileSync(file, 'utf8'));
    const mirror = path.join(repo, '.crucible-runtime', 'status', 'obsolete.json');
    fs.mkdirSync(path.dirname(mirror), { recursive: true });
    fs.writeFileSync(mirror, '{"slug":"obsolete"}');
    const createdSpec = path.join(path.dirname(specs[0]!), 'fresh.md');
    const alert = recordProductQualityAlert(repo, { workOrderId: task.id, category: 'contract-gap',
      productImpactSummary: 'Wrong amount.', contractGap: 'Mismatch.' });
    const snapshot = () => withStateDb(repo, db => ({
      trigger: db.getProtocolMessage(alert.id), rulings: db.listProductRulings(),
      orders: ids.map(id => db.getWorkOrder(id)), queue: ids.map(id => db.getOrchestratorItemBySlug(id)),
      messages: ids.map(workOrderId => db.listProtocolMessages({ workOrderId })),
    }));
    const before = snapshot();
    const apply = () => recordProductRuling(repo, {
      triggerKind: 'product_quality_alert', triggerId: alert.id, affectedWorkOrders: ids,
      decisionSummary: 'Update amounts.', rationale: 'Fix mismatch.', cancelWorkOrderIds: ['obsolete'],
      workOrderRevisions: [{ ...task, title: 'Corrected totals' }, { ...task, id: 'fresh' }],
    });
    const sibling = specs[1]!;
    const sql = (statement: string) => {
      const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
      const db = new DatabaseSync(getStateDbPath(repo));
      try { db.exec(statement); } finally { db.close(); }
    };
    if (failure === 'sibling projection') {
      fs.renameSync(sibling, sibling + '.bak');
      fs.mkdirSync(sibling);
    } else {
      // Fail COMMIT after all projected files have been published.
      sql(`CREATE TABLE missing_parent(id INTEGER PRIMARY KEY);
        CREATE TABLE fail_commit(id INTEGER REFERENCES missing_parent(id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TRIGGER fail_ruling AFTER INSERT ON product_rulings
        BEGIN INSERT INTO fail_commit VALUES (1); END;`);
    }
    expect(apply).toThrow(failure === 'sibling projection' ? /unsafe workorder projection/i : /foreign key/i);
    expect(snapshot()).toEqual(before);
    expect(fs.existsSync(createdSpec)).toBe(false);
    expect(fs.existsSync(mirror)).toBe(true);
    expect(withStateDb(repo, db => db.getWorkOrder('fresh'))).toBeFalsy();
    if (failure === 'sibling projection') {
      fs.rmdirSync(sibling);
      fs.renameSync(sibling + '.bak', sibling);
    } else sql('DROP TRIGGER fail_ruling');
    expect(specs.map(file => fs.readFileSync(file, 'utf8'))).toEqual(original);
    const result = apply();
    const after = snapshot();
    expect(after.trigger?.status).toBe('RESOLVED');
    expect(fs.existsSync(createdSpec)).toBe(true);
    expect(fs.existsSync(mirror)).toBe(false);
    expect(after.rulings).toHaveLength(1);
    expect(after.orders[0]?.revision).toBe(2);
    expect(after.orders[0]?.baselineHash).toBe(result.revisedWorkOrders[0]?.baselineHash);
    expect(after.orders[2]?.status).toBe('CANCELLED');
    expect(after.queue.map(item => item?.stage)).toEqual(['IMPL_QUEUED', 'IMPL_QUEUED', 'DISCARDED']);
    expect(fs.readFileSync(specs[0]!, 'utf8')).toContain('Corrected totals');
  });

  it('reads legacy v16 orders without migration and narrows them on the next writable revision', () => {
    const repo = setupRepo();
    const task = { id: 'legacy-files', title: 'Totals', purpose: 'Display totals.',
      domainIds: ['display'], acceptanceCriteria: ['Show totals.'] };
    issueOrReviseWorkOrder(repo, task);
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(getStateDbPath(repo));
    try {
      db.exec('ALTER TABLE work_orders DROP COLUMN file_scope_grants_json; PRAGMA user_version = 16;');
    } finally { db.close(); }
    expect(withStateDb(repo, state => state.getWorkOrder(task.id)?.physicalScopeGlobs, { readonly: true })).toEqual(['src/display/**']);
    const targetFiles = ['src/display/total.ts'];
    issueOrReviseWorkOrder(repo, { ...task, targetFiles });
    expect(issueOrReviseWorkOrder(repo, task).workOrder.physicalScopeGlobs).toEqual(targetFiles);
  });

  it('binds only user-listed files per ID across revisions and rejects sibling tests even with extra grants', () => {
    const repo = setupRepo();
    const sessionId = 's-files';
    const dir = path.join(repo, '.crucible-runtime', 'chat-sessions');
    fs.mkdirSync(dir, { recursive: true });
    const markdown = ['ID: totals-detail', '対象ファイル:', 'src/display/detail/a.ts', 'src/display/detail/a.test.ts',
      '', 'ID: totals-other', '対象ファイル：', '- src/display/detail/b.ts'].join('\r\n');
    fs.writeFileSync(path.join(dir, sessionId + '.json'), JSON.stringify({ id: sessionId, messages: [
      { role: 'user', markdown }, { role: 'assistant', markdown: '対象ファイル:\nsrc/display/detail/c.ts' },
    ] }));
    const task = { id: 'totals-detail', title: 'Totals', purpose: 'Display totals.', domainIds: ['display'],
      acceptanceCriteria: ['Show exact amounts.'], sessionId, subscopeIds: ['detail'],
      config: { subsystems: [{ id: 'detail', globs: ['src/display/detail/**'] }] } };
    const issued = issueOrReviseWorkOrder(repo, task);
    const files = ['src/display/detail/a.test.ts', 'src/display/detail/a.ts'];
    expect(issued.workOrder.physicalScopeGlobs).toEqual(files);
    expect(withStateDb(repo, db => db.getOrchestratorItemBySlug(task.id)?.scopeGlobs)).toEqual(files);
    expect(issueOrReviseWorkOrder(repo, { ...task, id: 'totals-other' }).workOrder.physicalScopeGlobs).toEqual(['src/display/detail/b.ts']);
    expect(() => issueOrReviseWorkOrder(repo, { ...task, id: 'unknown' })).toThrow(/task ID/);
    const specMarkdown = fs.readFileSync(path.join(repo, issued.specPath), 'utf8');
    const config = { extraAllowedGlobs: ['src/**'], allowTestFiles: true };
    const guard = (changedFiles: string[]) => evaluateSpecWriteGuard({ specMarkdown, config, changedFiles });
    expect(guard(files).passed).toBe(true);
    expect(guard(['src/display/detail/b.test.ts']).passed).toBe(false);
    expect(formatWriteGuardPromptConstraint({ specMarkdown, config })).toContain(files[0]);
    fs.writeFileSync(path.join(dir, sessionId + '.json'), JSON.stringify({ id: sessionId, messages: [
      { role: 'user', markdown: 'ID: totals-detail\n対象ファイル:\nsrc/display/detail/b.ts' },
    ] }));
    expect(() => issueOrReviseWorkOrder(repo, task)).toThrow(/widen/);
    fs.writeFileSync(path.join(dir, sessionId + '.json'), JSON.stringify({ id: sessionId, messages: [] }));
    for (const subscopeIds of [[], ['detail']]) {
      expect(issueOrReviseWorkOrder(repo, { ...task, subscopeIds }).workOrder.physicalScopeGlobs).toEqual(files);
    }
    expect(() => issueOrReviseWorkOrder(repo, { ...task, targetFiles: ['src/display/detail/b.ts'] })).toThrow(/widen/);
  });

  it.each(['src/display/**', 'src/display/../x.ts', 'C:/x.ts', 'src/other.ts', 'src/display/a.ts:stream'])(
    'rejects the entire explicit file set containing %s', bad => {
      const repo = setupRepo();
      expect(() => issueOrReviseWorkOrder(repo, { id: 'bad-files', title: 'Totals', purpose: 'Display totals.',
        domainIds: ['display'], acceptanceCriteria: ['Show totals.'], targetFiles: ['src/display/a.ts', bad] })).toThrow(/target file/);
      expect(withStateDb(repo, db => db.getWorkOrder('bad-files'))).toBeFalsy();
    });

  it('rejects new unowned targets before writing a WorkOrder and allows correction without changing its grants', () => {
    const repo = setupRepo();
    const config = {
      verifyCommands: [{ name: 'management-boundaries', command: 'node check.mjs --ratchet' }],
      subsystems: [{ id: 'display', globs: ['src/display/detail/**'] }],
    };
    const task = { id: 'display-files', title: 'Totals', purpose: 'Show totals.', domainIds: ['display'],
      acceptanceCriteria: ['Show totals.'], targetFiles: ['src/display/layout.json', 'src/display/GridTests.cs'], config };
    expect(() => issueOrReviseWorkOrder(repo, task)).toThrow(/GridTests\.cs[\s\S]*layout\.json/);
    expect(withStateDb(repo, db => db.getWorkOrder(task.id))).toBeFalsy();
    config.subsystems[0]!.globs.push('src/display/*.json', 'src/display/*Tests.cs');
    expect(issueOrReviseWorkOrder(repo, task).workOrder.physicalScopeGlobs).toEqual([...task.targetFiles].sort());
  });

  it('lets the coordinator correct a missing test scope before launching a worker', () => {
    const repo = setupRepo();
    const config = { paths: { tests: 'src/display/Tests' }, subsystems: [
      { id: 'detail', globs: ['src/display/detail/**'] },
      { id: 'unrelated', globs: ['src/display/Tests/Rocks.cs'] },
    ] };
    const task = { id: 'grid', title: 'Grid', purpose: 'Load grid.', domainIds: ['display'], config,
      acceptanceCriteria: ['最小限の単体テストを追加し、検証を通過すること'], coordinatorScope: { fullDomainReason: '' },
      subscopeIds: ['detail'] };
    expect(() => issueOrReviseWorkOrder(repo, task)).toThrow(/project-tests/);
    expect(withStateDb(repo, db => db.getWorkOrder(task.id))).toBeFalsy();
    const corrected = { ...task, subscopeIds: ['detail', 'project-tests'] };
    const explicit = { ...corrected, id: 'explicit-grid', targetFiles: ['src/display/detail/Grid.cs'] };
    expect(() => issueOrReviseWorkOrder(repo, explicit)).toThrow(/explicit target list/);
    expect(withStateDb(repo, db => db.getWorkOrder(explicit.id))).toBeFalsy();
    const targetFiles = [...explicit.targetFiles, 'src/display/Tests/GridTests.cs'];
    expect(issueOrReviseWorkOrder(repo, { ...explicit, targetFiles }).workOrder.physicalScopeGlobs.sort())
      .toEqual([...targetFiles].sort());
    expect(issueOrReviseWorkOrder(repo, { ...explicit, id: 'negative', acceptanceCriteria: ['単体テストを追加しません'] })
      .workOrder.physicalScopeGlobs).toEqual(explicit.targetFiles);
    expect(issueOrReviseWorkOrder(repo, corrected).workOrder.physicalScopeGlobs.sort())
      .toEqual(['src/display/Tests/**', 'src/display/detail/**']);
    expect(() => issueOrReviseWorkOrder(repo, { ...corrected, config: { ...config, paths: { tests: 'other/tests' } } }))
      .toThrow(/out-of-domain/);
    expect(issueOrReviseWorkOrder(repo, { ...task, id: 'run-only', acceptanceCriteria: ['単体テストを実行'] })
      .workOrder.physicalScopeGlobs).toEqual(['src/display/detail/**']);
  });

  it('retains exact scopes and dependencies across review revisions, even if a subsystem gains more paths', () => {
    const repo = setupRepo();
    const task = {
      id: 'totals-detail', title: 'Totals detail', purpose: 'Display totals.',
      domainIds: ['display'], acceptanceCriteria: ['Show exact amounts.'],
    };
    const config = {
      subsystems: [
        { id: 'detail', globs: ['src/display/detail/**'] },
        { id: 'summary', globs: ['src/display/summary/**'] },
      ],
    };
    const original = issueOrReviseWorkOrder(repo, { ...task, config, subscopeIds: ['detail'], dependsOn: ['compute'] });
    const alert = recordProductQualityAlert(repo, {
      workOrderId: task.id, category: 'contract-gap', productImpactSummary: 'Wrong precision.', contractGap: 'Rounding.',
    });
    config.subsystems[0]!.globs.push('src/display/extra/**');
    recordProductRuling(repo, {
      triggerKind: 'product_quality_alert', triggerId: alert.id, affectedWorkOrders: [task.id],
      decisionSummary: 'Preserve exact amounts.', rationale: 'Avoid rounding.', config, workOrderRevisions: [task],
    });
    const queued = withStateDb(repo, db => db.getOrchestratorItemBySlug(task.id));
    expect(queued).toMatchObject({ stage: 'IMPL_QUEUED', scopeGlobs: original.workOrder.physicalScopeGlobs, dependsOn: ['compute'] });
    expect(claimNextOrchestratorDispatches(repo).deferred[0]?.reason).toBe('dependency_unmet');
    const retry = issueOrReviseWorkOrder(repo, { ...task, config, subscopeIds: [], dependsOn: [] });
    expect(retry.workOrder).toMatchObject({ revision: 3, physicalScopeGlobs: ['src/display/detail/**'], dependsOn: [] });
    const spec = fs.readFileSync(path.join(repo, retry.specPath), 'utf8');
    expect(spec).toContain('src/display/detail/**');
    expect(spec).not.toContain('src/display/extra/**');
    const changed = issueOrReviseWorkOrder(repo, { ...task, config, subscopeIds: ['summary'] });
    expect(changed.workOrder.physicalScopeGlobs).toEqual(['src/display/summary/**']);
    cancelWorkOrder(repo, task.id, 'Replan the complete display.');
    expect(issueOrReviseWorkOrder(repo, { ...task, config }).workOrder.physicalScopeGlobs).toEqual(['src/display/**']);
  });

  it('rejects stale grants before closing an alert when a domain narrows inside a prior subscope', () => {
    const repo = setupRepo();
    const task = { id: 'detail', title: 'Detail', purpose: 'Show totals.', acceptanceCriteria: ['Show totals.'], domainIds: ['display'] };
    const config = { subsystems: [{ id: 'detail', globs: ['src/display/detail/**'] }] };
    issueOrReviseWorkOrder(repo, { ...task, config, subscopeIds: ['detail'] });
    const alert = recordProductQualityAlert(repo, {
      workOrderId: task.id, category: 'contract-gap', productImpactSummary: 'Wrong amount.', contractGap: 'Mismatch.',
    });
    const file = path.join(repo, 'docs', 'ontology', 'display.md');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('src/display/**', 'src/display/detail/inline/**'));
    expect(() => recordProductRuling(repo, {
      triggerKind: 'product_quality_alert', triggerId: alert.id, affectedWorkOrders: [task.id], config,
      decisionSummary: 'Update amounts.', rationale: 'Fix mismatch.', workOrderRevisions: [task],
    })).toThrow(/previous workorder scope/i);
    expect(() => issueOrReviseWorkOrder(repo, { ...task, config, subscopeIds: ['detail'] })).toThrow(/out-of-domain/i);
    withStateDb(repo, db => {
      expect(db.getProtocolMessage(alert.id)?.status).toBe('OPEN');
      expect(db.getWorkOrder(task.id)?.revision).toBe(1);
      expect(db.listProductRulings()).toHaveLength(0);
    });
  });

  it('projects logical subscopes without path leaks, allows disjoint subscope concurrency, and rejects out-of-domain subscopes', () => {
    const repo = setupRepo();
    fs.writeFileSync(
      path.join(repo, 'docs', 'ontology', 'engine.md'),
      [
        '# Ontology: Engine',
        '- **Status:** active',
        '- **AppliesTo:** engine/**',
        '## Responsibility',
        'Engine rendering and visual runtime.',
        '## Subscopes',
        '- `shaders` | Shader compilation and contracts | `engine/shaders/**`',
      ].join('\n'),
      'utf8',
    );
    const config = {
      rules: { dir: 'docs/ontology' },
      paths: { specs: 'specs' },
      subsystems: [
        { id: 'visual-core', label: 'Visual Core', globs: ['engine/visual/**'] },
        { id: 'outside', label: 'Outside', globs: ['other/**'] },
      ],
    };

    const view = getOrchestratorLogicalView(repo, config);
    const engineDomain = view.logicalDomains.find((d) => d.id === 'engine')!;
    expect(engineDomain.subscopes).toEqual([
      { id: 'shaders', description: 'Shader compilation and contracts' },
      { id: 'visual-core', description: 'Visual Core' },
    ]);
    // Zero physical glob/path leak into O-facing logical subscope projection.
    expect(JSON.stringify(engineDomain.subscopes)).not.toContain('engine/shaders');
    expect(JSON.stringify(engineDomain.subscopes)).not.toContain('engine/visual');

    const w1 = issueOrReviseWorkOrder(repo, {
      id: 'eng-shaders-task',
      title: 'Shaders Task',
      purpose: 'Clean up shader contracts.',
      acceptanceCriteria: ['Shader contracts stay deterministic.'],
      domainIds: ['engine'],
      subscopeIds: ['shaders'],
      config,
    });
    const w2 = issueOrReviseWorkOrder(repo, {
      id: 'eng-visual-task',
      title: 'Visual Task',
      purpose: 'Clean up visual runtime checks.',
      acceptanceCriteria: ['Visual runtime checks stay deterministic.'],
      domainIds: ['engine'],
      subscopeIds: ['visual-core'],
      config,
    });
    expect(w1.workOrder.physicalScopeGlobs).toEqual(['engine/shaders/**']);
    expect(w2.workOrder.physicalScopeGlobs).toEqual(['engine/visual/**']);

    const claimed = claimNextOrchestratorDispatches(repo);
    expect(claimed.claimed.map((c) => c.item.slug).sort()).toEqual(['eng-shaders-task', 'eng-visual-task']);

    expect(() =>
      issueOrReviseWorkOrder(repo, {
        id: 'eng-bad-subscope',
        title: 'Bad Subscope',
        purpose: 'Should fail closed.',
        acceptanceCriteria: ['Rejected.'],
        domainIds: ['engine'],
        subscopeIds: ['outside'],
        config,
      }),
    ).toThrow(/Unknown or out-of-domain logical subscope/i);
  });

  it('keeps wildcard subscopes within the current domain even when their directory prefixes overlap', () => {
    const repo = setupRepo();
    const file = path.join(repo, 'docs', 'ontology', 'display.md');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('src/display/**', 'src/display/**/*.ts'));
    const config = {
      subsystems: [{ id: 'detail', globs: ['src/display/**', 'src/display/view/*.css', 'src/display/view/Detail*.ts'] }],
    };
    const task = { id: 'detail', title: 'Detail', purpose: 'Show totals.', acceptanceCriteria: ['Show totals.'], domainIds: ['display'], config };
    issueOrReviseWorkOrder(repo, { ...task, subscopeIds: ['detail'] });
    expect(issueOrReviseWorkOrder(repo, task).workOrder.physicalScopeGlobs).toEqual(['src/display/view/Detail*.ts']);
  });
});

it('requeues explicitly reissued siblings into a fresh batch after promotion', () => {
  const repo = setupRepo();
  const input = { title: 'Totals', purpose: 'Calculate totals', domainIds: ['aggregation'],
    acceptanceCriteria: ['Totals match'], sessionId: 's-12345678', sourceChatId: 's-12345678' };
  const first = { ...input, id: 'first' };
  const second = { ...input, id: 'second', dependsOn: ['first'] };
  for (const task of [first, second]) {
    issueOrReviseWorkOrder(repo, task);
    cancelWorkOrder(repo, task.id, 'scope update');
  }
  const old = withStateDb(repo, db => {
    const batch = db.getIntegrationBatch(db.getOrchestratorItemBySlug('first')!.integrationBatchId!)!;
    db.upsertIntegrationBatch({ ...batch, status: 'PROMOTED' });
    return batch.batchId;
  });
  for (const task of [first, second]) issueOrReviseWorkOrder(repo, task);
  withStateDb(repo, db => {
    const batch = db.getActiveIntegrationBatchForChat(input.sessionId)!;
    expect(batch.batchId).not.toBe(old);
    for (const task of [first, second]) expect(db.getOrchestratorItemBySlug(task.id)).toMatchObject({
      stage: 'IMPL_QUEUED', blockedReason: null, sourceChatId: input.sessionId, integrationBatchId: batch.batchId,
    });
  });
  expect(claimNextOrchestratorDispatches(repo).claimed.map(c => c.item.slug)).toEqual(['first']);
});

describe('retired orders', retiredOrders);
describe('integration history', integrationHistory);
describe('retirement preview', retirementPreview);
