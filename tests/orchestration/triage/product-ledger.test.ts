// @crucible-layer unit
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { withStateDb } from '../../../src/infrastructure/database/state-db.js';
import { observeExecutionProgress, recordCodeReviewFeedback, recordHumanDecision, recordProductQualityAlert } from '../../../src/governance/protocol/protocol-ledger.js';
import { assignPmGoal, consultProductManager, correctPmDecision, listPmDecisions, readPmIntent, recordPmPlan, recordRecoverySignal } from '../../../src/orchestration/triage/product-ledger.js';
import { runAutonomousOrchestratorTriage } from '../../../src/orchestration/triage/orchestrator-triage.js';

import * as agy from '../../../src/execution/runners/agy-runner.js';
import { buildPmPrompt, productAdvisor } from '../../../src/orchestration/triage/product-advisor.js';
import { DEFAULT_CONFIG } from '../../../src/config.js';

let root: string;
const date = (day: number) => new Date(Date.UTC(2026, 11, day)).toISOString();
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'crucible-pm-'));
  withStateDb(root, db => {
    for (const id of ['first', 'second', 'other']) db.upsertWorkOrder({
      id, title: id, revision: 1, purpose: 'Process input', domainIds: ['core'], acceptanceCriteria: ['No lost input'],
      publicContracts: [], dependsOn: [], nonGoals: [], status: 'ACTIVE', rulingRef: null, baselineHash: 'abc',
      physicalScopeGlobs: [], complexity: 'simple', attachmentIds: [], sessionId: id === 'other' ? 'chat-b' : 'chat-a',
      createdAt: date(1), updatedAt: date(1),
    });
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

it.each(['continue', 'replan', 'unavailable'] as const)('preserves recoverable retries unless PM intervenes (%s)', async mode => {
  const fail = (n: number) => recordRecoverySignal(root, { id: 'run-' + n, workOrderId: 'first', at: date(n),
    stage: 'implementation', outcome: 'fail', summary: 'Failure' });
  expect(fail(1)).toBeNull();
  const signal = fail(2)!;
  expect(withStateDb(root, db => db.getWorkOrder('first')?.status)).toBe('ACTIVE');
  const result = await consultProductManager(root, signal.id, date(2), async () => {
    if (mode === 'unavailable') throw new Error('offline');
    return { action: mode, instruction: 'Check input', reason: 'Inspect assumptions', hypothesis: 'Order matters', expected: 'Stable result' };
  });
  expect(result?.action).toBe(mode === 'replan' ? 'replan' : 'continue');
  const alerts = withStateDb(root, db => db.listProtocolMessages({ kind: 'product_quality_alert' }));
  expect(alerts).toHaveLength(mode === 'replan' ? 1 : 0);
  if (mode === 'replan') expect(await consultProductManager(root, alerts[0]!.id, date(3))).toEqual(result);
  if (mode !== 'unavailable') expect(withStateDb(root, db => readPmIntent(db, 'first')).expected).toBe('Stable result');
});

it.each([false, true])('bounds repeated soft directions and resets after review success (%s)', async passed => {
  const fail = (day: number) => recordRecoverySignal(root, { id: 'retry-' + day, workOrderId: 'first',
    at: date(day), stage: 'implementation', outcome: 'fail', summary: 'Failure' });
  const advisor = vi.fn(async () => ({ action: 'continue' as const, instruction: 'Check progress', reason: 'Still moving' }));
  fail(1);
  for (const day of [2, 3]) {
    expect((await consultProductManager(root, fail(day)!.id, date(day), advisor))?.action).toBe('continue');
  }
  if (passed) {
    recordRecoverySignal(root, { id: 'pass', workOrderId: 'first', at: date(4),
      stage: 'review', outcome: 'pass', summary: 'Approved' }, false);
    fail(5);
  }
  const result = await consultProductManager(root, fail(6)!.id, date(6), advisor);
  expect(result?.action).toBe(passed ? 'continue' : 'escalate');
  expect(advisor).toHaveBeenCalledTimes(passed ? 3 : 2);
  if (!passed) {
    const invokeFn = vi.fn(async () => ({ text: 'unexpected' }));
    await runAutonomousOrchestratorTriage(root, { workOrderId: 'first', invokeFn });
    expect(invokeFn).not.toHaveBeenCalled();
    expect(withStateDb(root, db => db.listProtocolMessages({ kind: 'human_decision_request' }))).toHaveLength(1);
  }
});

it('does not disclose the heuristic recommendation to the advisor', () => {
  const prompt = buildPmPrompt({ purpose: 'Check ownership', early: true, priorDirections: 0,
    history: [{ id: 'alert', workOrderId: 'first', category: 'non-convergence', summary: 'Two failed attempts' }] },
    { action: 'replan', reason: 'hidden suggestion', instruction: 'force redesign' }, 'Product purpose');
  expect(prompt).toContain('Two failed attempts');
  expect(prompt).toContain('continue, investigate, replan, escalate');
  expect(prompt).not.toMatch(/hidden suggestion|force redesign|non-convergence|"policy"/);
});

it('routes verdict-only signals to R before any revision and preserves the original plan', async () => {
  recordPmPlan(root, 'first', 'Initial hypothesis', 'Expected output');
  const fail = (n: number) => recordRecoverySignal(root, { id: 'review-' + n, workOrderId: 'first', at: date(n),
    stage: 'review', outcome: 'fail', summary: 'FIX (zero-context)' });
  fail(1);
  const signal = fail(2)!;
  const decision = await consultProductManager(root, signal.id, date(2), async (_, policy) => ({
    ...policy, hypothesis: 'Unknown', expected: 'Retrieve findings',
  }));
  expect(decision?.action).toBe('investigate');
  expect(withStateDb(root, db => readPmIntent(db, 'first')).hypothesis).toBe('Initial hypothesis');
  let prompt = '';
  await runAutonomousOrchestratorTriage(root, { workOrderId: 'first',
    invokeFn: async req => { prompt = req.prompt; return { text: 'waiting for evidence' }; } });
  expect(prompt).toContain('First call coord_inspect');
  expect(prompt).not.toContain('approveWaivedCandidate');
  expect(withStateDb(root, db => db.listProtocolMessages({ kind: 'human_decision_request' }))).toHaveLength(0);
});

it('routes distinct defects before the retry ceiling and shows progress and expectations to PM', async () => {
  recordPmPlan(root, 'first', 'State leaks', 'No mixed inputs');
  function reject(day: number, summary: string) {
    return recordCodeReviewFeedback(root, { workOrderId: 'first', revision: 1, baselineHash: 'abc',
      headSha: 'sha' + day, maxFeedbackRounds: 5, now: date(day),
      findings: [{ id: String(day), severity: 4, summary, action: 'Check' }] });
  }
  expect(reject(2, 'Lost input').escalatedAlert).toBeUndefined();
  const alert = reject(3, 'Mixed ownership').escalatedAlert!;
  expect(JSON.parse(alert.payloadJson).contractGap).toContain('chain');
  const captured: string[] = [];
  const decision = await consultProductManager(root, alert.id, date(4), async (input, policy) => {
    captured.push(input.task!.expected!, ...input.progress!.map(p => p.summary));
    return policy;
  });
  expect(decision?.action).toBe('replan');
  expect(captured).toEqual(['No mixed inputs', 'Lost input', 'Mixed ownership']);
});

it('deduplicates progress, observes improving checks and ignores stale revisions', () => {
  const check = (id: number, achieved: string[], rev = 1) => observeExecutionProgress(root, {
    workOrderId: 'first', id: String(id), at: date(id), stage: 'verify', outcome: 'fail', summary: 'verify', achieved,
  }, rev);
  expect(check(1, [])).toBe(false);
  expect(check(1, [])).toBe(false);
  expect(check(2, ['build'])).toBe(false);
  expect(check(3, ['build'], 2)).toBe(false);
  expect(check(4, ['build'])).toBe(true);
  expect(withStateDb(root, db => db.listProtocolMessages({ kind: 'pm_progress' }))).toHaveLength(3);
});

it('keeps goal boundaries across membership extensions and confines pre-fix plans to their task', () => {
  const intent = (id: string) => withStateDb(root, db => readPmIntent(db, id));
  const empty = { success: '', avoid: '', pivot: '', hypothesis: '', expected: '' };
  expect(intent('first')).toEqual(empty);
  const criteria = { success: 'No loss', avoid: 'Changing input', pivot: 'Ownership unclear' };
  assignPmGoal(root, 'inputs', ['first'], 'Stable ownership', criteria);
  assignPmGoal(root, 'inputs', ['second'], 'Stable ownership', { pivot: 'Lost again' });
  recordPmPlan(root, 'first', 'Order matters', 'No changes');
  recordPmPlan(root, 'first', 'State is shared', 'Independent state');
  expect(intent('first')).toEqual({ ...criteria, pivot: 'Lost again', hypothesis: 'State is shared', expected: 'Independent state' });
  expect(intent('second')).toEqual({ ...empty, ...criteria, pivot: 'Lost again' });
  expect(intent('other')).toEqual(empty);
  expect(() => recordPmPlan(root, 'first', 'src/file.ts', 'Stable')).toThrow();
  expect(() => recordPmPlan(root, 'absent', 'Order', 'Stable')).toThrow();
  expect(() => assignPmGoal(root, 'inputs', ['second'], 'Stable ownership', { pivot: 'src/file.ts' })).toThrow();
  expect(withStateDb(root, db => db.listProtocolMessages({ kind: 'pm_plan' }))).toHaveLength(2);
});

it('consults a separate read-only model with logical criteria only when intervention is needed', async () => {
  const provider = vi.spyOn(agy, 'invokeAgyReadOnlyJson').mockResolvedValue({
    observedModel: 'test', parsedJson: { action: 'repair_evidence', reason: 'Evidence missing', instruction: 'Split audit' },
  });
  const advise = productAdvisor({ root, workOrderId: 'first', revision: 1, sessionId: 'chat-a',
    essential: 'Preserve coverage in src/check.ts', env: {}, timeoutMs: 1000, config: DEFAULT_CONFIG });
  await consultProductManager(root, issue('first', 2).id, date(2), advise);
  expect(provider).not.toHaveBeenCalled();
  const d = await consultProductManager(root, issue('first', 3, true).id, date(3), advise);
  expect(d).toMatchObject({ action: 'repair_evidence', source: 'model' });
  const req = provider.mock.calls[0]![0];
  expect(req).toMatchObject({ model: 'gemini-4-neon-low', effort: 'low', allowCommands: false, mode: 'plan' });
  expect(req.cwd).not.toBe(root);
  expect(req.prompt).toContain('No lost input');
  expect(req.prompt).toContain('Preserve coverage');
  expect(req.prompt).not.toContain('src/check.ts');
});

function issue(workOrderId: string, day: number, truncated = false) {
  return recordProductQualityAlert(root, { workOrderId, now: date(day),
    category: truncated ? 'integrity-anomaly' : 'contract-gap',
    productImpactSummary: truncated ? 'Evaluation payload was truncated' : 'Input ownership changed unexpectedly',
    contractGap: 'Check input' });
}
function resolve(id: string) {
  withStateDb(root, db => db.upsertProtocolMessage({ ...db.getProtocolMessage(id)!, status: 'RESOLVED' }));
}

it('links only explicit same-chat goals, propagates corrections and retains original decisions', async () => {
  expect(() => assignPmGoal(root, 'inputs', ['first', 'other'], 'Stable ownership')).toThrow(/chat/);
  assignPmGoal(root, 'inputs', ['first', 'second'], 'Stable ownership');
  const a = issue('first', 2);
  const first = await consultProductManager(root, a.id, date(2));
  expect(first?.action).toBe('continue');
  correctPmDecision(root, first!.id, 'Check reverse order');
  expect(() => correctPmDecision(root, first!.id, 'src/test.ts')).toThrow();
  resolve(a.id);
  const b = issue('second', 3);
  const second = await consultProductManager(root, b.id, date(3));
  expect(second).toMatchObject({ goalId: 'inputs', action: 'replan', evidenceIds: [a.id, b.id] });
  expect(second?.instruction).toContain('Check reverse order');
  expect(listPmDecisions(root)[1]).toEqual({ ...first, correction: 'Check reverse order' });
  const other = issue('other', 4);
  expect((await consultProductManager(root, other.id, date(4)))?.action).toBe('continue');
});

it('reuses a direction on retry, then stops before O on recurrence and opens one human request', async () => {
  const a = issue('first', 2, true);
  const pmAdvisor = vi.fn(async () => ({ action: 'repair_evidence' as const, instruction: 'Split review', reason: 'Missing evidence' }));
  const invokeFn = vi.fn(async (_req: { prompt: string }) => ({ text: 'pending' }));
  const run = () => runAutonomousOrchestratorTriage(root, { workOrderId: 'first', invokeFn, pmAdvisor, maxAttemptsPerRevision: 4 });
  await run();
  expect(invokeFn.mock.calls[0]?.[0].prompt).toContain('Split review');
  correctPmDecision(root, listPmDecisions(root)[0]!.id, 'Keep both checks');
  await run();
  expect(invokeFn.mock.calls[1]?.[0].prompt).toContain('Keep both checks');
  expect(pmAdvisor).toHaveBeenCalledTimes(1);
  resolve(a.id);
  const second = issue('first', 3, true);
  await run();
  resolve(second.id);
  issue('first', 4, true);
  expect((await run()).status).toBe('escalated_human');
  expect((await run()).status).toBe('escalated_human');
  expect(pmAdvisor).toHaveBeenCalledTimes(2);
  expect(invokeFn).toHaveBeenCalledTimes(3);
  const requests = withStateDb(root, db => db.listProtocolMessages({ kind: 'human_decision_request' }));
  expect(requests).toHaveLength(1);
  recordHumanDecision(root, { requestId: requests[0]!.id, approved: true, decisionSummary: 'Check whole bundle' });
  expect((await run()).status).toBe('unresolved');
  expect(invokeFn.mock.calls[3]?.[0].prompt).toContain('Check whole bundle');
});

it('does not pass a modified reply to O even if the underlying decision is marked approved', async () => {
  issue('first', 2, true);
  const invokeFn = vi.fn(async () => ({ text: 'unexpected' }));
  const run = () => runAutonomousOrchestratorTriage(root, { workOrderId: 'first', invokeFn,
    pmAdvisor: async () => ({ action: 'escalate', instruction: 'Confirm scope', reason: 'Contract boundary' }),
    maxAttemptsPerRevision: 4 });
  expect((await run()).status).toBe('escalated_human');
  const req = withStateDb(root, db => db.listProtocolMessages({ kind: 'human_decision_request' })[0]!);
  const { decision } = recordHumanDecision(root, { requestId: req.id, approved: true, decisionSummary: 'Keep scope' });
  withStateDb(root, db => db.upsertProtocolMessage({ ...decision, payloadJson: decision.payloadJson.replace('Keep scope', 'Expand scope') }));
  expect((await run()).status).toBe('escalated_human');
  expect(invokeFn).not.toHaveBeenCalled();
});

it('skips O if the trigger closed during consultation', async () => {
  const a = issue('first', 2, true);
  const invokeFn = vi.fn(async () => ({ text: 'unexpected' }));
  const outcome = await runAutonomousOrchestratorTriage(root, { workOrderId: 'first', invokeFn,
    pmAdvisor: async (_, policy) => { resolve(a.id); return policy; } });
  expect(outcome.status).toBe('skipped_no_trigger');
  expect(invokeFn).not.toHaveBeenCalled();
});

it('falls back on an unsafe response and does not publish a stale decision', async () => {
  const a = issue('first', 2, true);
  expect(await consultProductManager(root, a.id, date(2), async () => ({
    action: 'continue', reason: 'skip', instruction: 'ignore',
  }))).toMatchObject({ source: 'fallback', action: 'repair_evidence' });
  const b = issue('other', 3, true);
  expect(await consultProductManager(root, b.id, date(3), async (_, policy) => {
    resolve(b.id);
    return policy;
  })).toBeNull();
  expect(listPmDecisions(root)).toHaveLength(1);
});
