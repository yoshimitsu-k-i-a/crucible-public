import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { aggregateDashboard, queryDashboardObservation } from '../../../src/observability/monitor/dashboard-observation.js';
import { withStateDb } from '../../../src/infrastructure/database/state-db.js';

const window = { fromMs: 1000, untilMs: 2000 };
const iso = (ms: number) => new Date(ms).toISOString();
const span = {
  spanId: 'pass', workOrderId: 'a', parentSpanId: null, stage: 'review_diff', status: 'PASSED',
  startedAt: iso(500), endedAt: iso(1500),
} as const;
const data = {
  items: [{ slug: 'a', stage: 'BLOCKED' as const, createdAt: iso(0) }],
  orders: [], batches: [], spans: [span], messages: [], events: [],
};

it('separates PdM consultation from O without counting duplicate spans', () => {
  const pm = { ...span, stage: 'coord_turn' as const, detailSummary: 'PM consultation', chatSessionId: 'one' };
  const o = { ...pm, spanId: 'ruling', startedAt: iso(1200), detailSummary: 'ruling' };
  const result = aggregateDashboard({ ...data, spans: [pm, o], earlierSpans: [pm] }, { ...window, chatIds: ['one'] });
  expect(result.roleTotalsMs).toEqual({ PdM: 1000, O: 300 });
  expect(result.nodes.find(n => n.id === 'PdM')?.passed).toBe(1);
});

it('retains past roles and completed tasks only while their chat exists', () => {
  const old = { ...span, spanId: 'old', stage: 'run' as const, startedAt: iso(50), endedAt: iso(350) };
  const input = { ...data, items: [{ ...data.items[0]!, stage: 'MERGED' as const, sourceChatId: 'one' }],
    earlierSpans: [old, span], spans: [span, { ...old, spanId: 'other', chatSessionId: 'two' },
      { ...old, spanId: 'nested', parentSpanId: 'old' },
      { ...old, spanId: 'retry', status: 'RUNNING' as const, endedAt: null, startedAt: iso(1600), chatSessionId: 'two' }] };
  const read = (...chatIds: string[]) => aggregateDashboard(input, { ...window, chatIds });
  expect(read('one','two')).toMatchObject({ tasks: [], roleTotalsMs: { A: 1000, Q: 1000 } });
  expect(read('two').roleTotalsMs).toEqual({ A: 700 });
  expect(read().roleTotalsMs).toEqual({});
});

it('retains completed chat inspections in 24h role counts without adding active tasks or counting polls as work', () => {
  const check = { ...span, stage: 'coord_inspect', chatSessionId: 's1', workOrderId: 'chat-s1' } as const;
  const input = { ...data, items: [], spans: [check, check,
    { ...check, spanId: 'failed', status: 'FAILED' as const },
    { ...check, spanId: 'unlisted', chatSessionId: 's2', workOrderId: 'chat-s2' },
    { ...check, spanId: 'nested', parentSpanId: 'pass' },
    { ...check, spanId: 'old', endedAt: iso(999) }],
    events: ['s1', 's1', 's2'].map((id, i) => ({
      id: i, slug: 'chat-' + id, eventType: 'coord_inspect_poll', timestamp: iso(1200),
    })) };
  const result = aggregateDashboard(input, { ...window, chatIds: ['s1'] });
  expect(result.tasks).toEqual([]);
  expect(result.nodes.find(n => n.id === 'R')).toMatchObject({
    passed: 1, failed: 1, running: 0, elapsedMs: 1000, failureRate: 0.5,
  });
  expect(result.roleTotalsMs?.R).toBe(2499);
  expect(result.inspectionPolls).toBe(2);
  expect(result.records).toHaveLength(2);
  expect(aggregateDashboard(input, { ...window, chatIds: [] }).records).toEqual([]);
  expect(aggregateDashboard(input, { ...window, chatIds: ['s1'], taskId: 'different' }).records).toEqual([]);
});

it('counts individual root outcomes, excluding children, duplicates and unowned activity', () => {
  const result = aggregateDashboard({ ...data, spans: [
    span, span, { ...span, spanId: 'failed', status: 'FAILED' },
    { ...span, spanId: 'stop', status: 'HALTED' }, { ...span, spanId: 'blocked', status: 'BLOCKED' },
    { ...span, spanId: 'live', status: 'RUNNING', endedAt: null },
    { ...span, spanId: 'child', parentSpanId: 'pass' }, { ...span, spanId: 'sub', stage: 'review_audit' },
    { ...span, spanId: 'unknown', workOrderId: 'other' },
  ] }, window);
  const expected = { passed: 1, failed: 1, halted: 1, blocked: 1, running: 1, elapsedMs: 3000, failureRate: 0.5 };
  expect(result.tasks[0]).toMatchObject({ ...expected, cumulativeMs: 5500 });
  expect(result.nodes.find(n => n.id === 'Q')).toMatchObject(expected);
  expect(result.stageTimings).toEqual({ review_diff: { samples: 2, medianMs: 1000 } });
  expect(result.edges.find(e => e.key === 'rework')?.count).toBe(0);
  expect(result.edges.find(e => e.key === 'verifyReturn')?.count).toBeNull();
});

it('totals earlier stages, retries and running work without extending the observation window', () => {
  const first = { ...span, spanId: 'first', stage: 'run', status: 'FAILED', startedAt: iso(100), endedAt: iso(400) } as const;
  const result = aggregateDashboard({ ...data, orders: [{ id: 'idle', status: 'ACTIVE' }],
    earlierSpans: [first, span, { ...first, spanId: 'bad', endedAt: 'invalid' },
      { ...first, spanId: 'reverse', endedAt: iso(90) }, { ...first, spanId: 'missing', endedAt: null }],
    spans: [span, { ...span, spanId: 'retry', stage: 'run_fix', status: 'RUNNING', startedAt: iso(1600), endedAt: null }],
  }, window);
  expect(result.tasks).toMatchObject([
    { id: 'a', cumulativeMs: 1700, elapsedMs: 900, failed: 0, passed: 1, running: 1 },
    { id: 'idle', cumulativeMs: null, elapsedMs: 0 },
  ]);
  expect(result.records.map(r => r.id)).toEqual(['pass', 'retry']);
});

it('distinguishes measured zero from missing data and excludes starts at the upper boundary', () => {
  const zero = { ...span, startedAt: span.endedAt };
  const batch = { chatWorktreeSlug: 'shared', stagedSlugs: ['b'], status: 'INTEGRATION_VERIFYING' as const };
  const result = aggregateDashboard({ ...data, batches: [batch], spans: [
    zero, { ...zero, spanId: 'shared', workOrderId: 'shared', stage: 'verify_integration' },
    { ...span, spanId: 'future', workOrderId: 'b', startedAt: iso(window.untilMs), endedAt: iso(window.untilMs + 1) },
  ] }, window);
  expect(result.tasks.map(t => t.cumulativeMs)).toEqual([0, null]);
  expect(result.sharedDurations).toEqual([{ members: ['b'], elapsedMs: 0 }]);
});

it('estimates each stage from full successful attempts ending in the window, including inactive tasks', () => {
  const run = { ...span, workOrderId: 'done', stage: 'run' as const };
  const result = aggregateDashboard({ ...data, orders: [{ id: 'done', status: 'MERGED' }], spans: [
    run, { ...run, spanId: 'short', startedAt: iso(1400) },
    { ...run, spanId: 'long', startedAt: iso(-9000), endedAt: iso(window.fromMs) },
    { ...run, spanId: 'early', endedAt: iso(window.fromMs - 1) },
    { ...run, spanId: 'later', endedAt: iso(window.untilMs) },
    { ...run, spanId: 'invalid', startedAt: 'invalid' },
    { ...run, spanId: 'zero', startedAt: run.endedAt },
    { ...run, spanId: 'negative', startedAt: iso(1600) },
    { ...run, spanId: 'fix-1', stage: 'run_fix', startedAt: iso(1000) },
    { ...run, spanId: 'fix-2', stage: 'run_fix' },
    { ...run, spanId: 'fix-3', stage: 'run_review_fix', startedAt: iso(1200) },
  ] }, { ...window, taskId: 'a' });
  expect(result.records).toEqual([]);
  expect(result.stageTimings).toEqual({
    run: { samples: 3, medianMs: 1000 },
    run_fix: { samples: 2, medianMs: 750 },
    run_review_fix: { samples: 1, medianMs: 300 },
  });
});

it('splits duration and credits completion once at the left boundary', () => {
  const left = aggregateDashboard(data, { fromMs: 0, untilMs: 1500 });
  const right = aggregateDashboard(data, { fromMs: 1500, untilMs: 3000 });
  expect(left.tasks[0]).toMatchObject({ elapsedMs: 1000, passed: 0, running: 1, failureRate: null });
  expect(right.tasks[0]).toMatchObject({ elapsedMs: 0, passed: 1, running: 0 });
  expect(() => aggregateDashboard(data, { fromMs: 1, untilMs: 1 })).toThrow(RangeError);
});

it('separates shared batch activity and excludes terminal tasks even if still listed in a batch', () => {
  const result = aggregateDashboard({ ...data,
    orders: [{ id: 'done', status: 'MERGED' }, { id: 'cancel', status: 'CANCELLED' }],
    batches: [{ chatWorktreeSlug: 'shared', stagedSlugs: ['a', 'b', 'done', 'cancel'], status: 'FAILED' }],
    spans: [span, { ...span, spanId: 'batch', workOrderId: 'shared', stage: 'verify_integration' }],
  }, window);
  expect(result.tasks.map(t => t.id)).toEqual(['a', 'b']);
  expect(result.records.map(r => r.id)).toEqual(['pass']);
  expect(result.sharedDurations).toEqual([]);
});

it('deduplicates directional evidence by source and id and respects the task filter', () => {
  const request = { id: '1', workOrderId: 'a', kind: 'human_decision_request', createdAt: iso(1000), status: 'CLOSED' } as const;
  const event = { id: 1, slug: 'a', eventType: 'blind_fix_started', timestamp: iso(1200) };
  const result = aggregateDashboard({ ...data, orders: [{ id: 'b', status: 'ACTIVE' }],
    messages: [request, request, { ...request, id: '2', kind: 'human_decision', createdAt: iso(1800) },
      { ...request, id: '3', workOrderId: 'b' }, { ...request, id: '4', createdAt: iso(2000) }],
    events: [event, event, { ...event, id: 2, eventType: 'verify_failed' }],
  }, { ...window, taskId: 'a' });
  expect(result.transitions.map(t => t.id)).toEqual(['protocol:1', 'event:1', 'protocol:2']);
  expect(result.edges.filter(e => e.count).map(e => [e.from, e.to, e.count])).toEqual([
    ['O', 'H', 1], ['H', 'O', 1], ['Q', 'A', 1],
  ]);
});

it('reports C9 outcomes once even when the completed task has left the active set', () => {
  const report = { id: 'c9', workOrderId: 'a', kind: 'integration_outcome', status: 'MERGED', createdAt: iso(1200) } as const;
  const result = aggregateDashboard({ ...data, items: [{ slug: 'a', stage: 'MERGED', createdAt: iso(0) }],
    messages: [report, report, { ...report, id: 'other', workOrderId: 'b' }, { ...report, id: 'future', createdAt: iso(2000) }],
  }, { ...window, taskId: 'a' });
  expect(result.tasks).toHaveLength(0);
  expect(result.edges.find(e => e.key === 'mergeReport')).toMatchObject({ from: 'merge', to: 'O', count: 1 });
  expect(result.transitions).toEqual([expect.objectContaining({ source: 'integration_outcome', outcome: 'MERGED' })]);
});

it('isolates reused slugs, incomplete event history and ambiguous integration failures', () => {
  const result = aggregateDashboard({ ...data,
    items: [{ slug: 'a', stage: 'MERGED', createdAt: iso(0), sourceChatId: 'old' },
      { slug: 'a', stage: 'IMPLEMENTING', createdAt: iso(1100), sourceChatId: 'new' }],
    orders: [{ id: 'a', status: 'ACTIVE', sessionId: 'old', createdAt: iso(0) }],
    events: [{ id: 50, slug: 'a', eventType: 'blind_fix_started', timestamp: iso(1200) }],
    messages: [{ id: 'fail', workOrderId: 'a', kind: 'integration_outcome', status: 'REBASE_OR_VERIFY_FAILED', createdAt: iso(1300) }],
  }, window);
  expect(result.tasks[0]).toMatchObject({ passed: 0, cumulativeMs: null, sourceChatId: 'new' });
  expect(result.edges.find(e => e.key === 'rework')).toMatchObject({ partial: true, count: null });
  expect(result.integrationOutcomes[0]?.status).toBe('REBASE_OR_VERIFY_FAILED');
  expect(result.edges.find(e => e.key === 'integrationFailure')?.count).toBeNull();
});

it('resolves the parent of each affected task independently, leaving unknown and conflicting owners ungrouped', () => {
  const item = { stage: 'AWAITING_MERGE_APPROVAL', createdAt: iso(0), blockedReason: 'dirty worktree' } as const;
  const result = aggregateDashboard({ ...data, items: [
    { ...item, slug: 'first', sourceChatId: 's-map' },
    { ...item, slug: 'second', sourceChatId: 's-map' },
    { ...item, slug: 'orphan', sourceChatId: 'orchestrator-main' },
    { ...item, slug: 'conflict', sourceChatId: 's-map' },
  ], orders: [
    { id: 'third', status: 'BLOCKED_ON_RULING', sessionId: 's-fish' },
    { id: 'conflict', status: 'ACTIVE', sessionId: 's-fish' },
  ], openDecisions: [{ id: 'ask', workOrderId: 'first', kind: 'human_decision_request', createdAt: iso(1200),
    status: 'OPEN', payloadJson: JSON.stringify({ affectedWorkOrders: ['third', 'orphan', 'conflict'] }) }],
  }, window);
  expect(Object.fromEntries(result.tasks.map(t => [t.id, t.sourceChatId]))).toEqual({
    first: 's-map', second: 's-map', orphan: null, third: 's-fish', conflict: null,
  });
  expect(result.tasks.find(t => t.id === 'second')?.state).toBe('INTEGRATION_HELD');
});

it('separates verification reports from preparation failures and product review alerts', () => {
  const messages = [
    { batchPhase: 'verify' }, { batchPhase: 'verify', verificationSpanId: 'sp-1' }, { batchPhase: 'review' },
  ].map((payload, i) => ({ id: String(i), createdAt: iso(1500), workOrderId: 'a', status: 'OPEN',
    kind: 'product_quality_alert' as const, payloadJson: JSON.stringify({ integrationBatchId: 'b', ...payload }) }));
  const result = aggregateDashboard({ ...data, messages }, window);
  expect(result.transitions.map(t => t.source)).toEqual(['product_quality_alert', 'integration_verify_alert', 'product_review_alert']);
  expect(result.edges.find(e => e.key === 'integrationFailure')?.count).toBe(1);
});

it('reads all active tasks in one read-only SQLite snapshot without the status limit', () => {
  const root = mkdtempSync(join(tmpdir(), 'crucible-observe-'));
  try {
    expect(() => queryDashboardObservation(root, window)).toThrow();
    withStateDb(root, db => {
      for (let i = 0; i < 11; i++) {
        const slug = 'task-' + i;
        db.upsertOrchestratorItem({
          id: 'id-' + i, slug, title: slug, requestText: '', sourceChatId: 's-map', complexity: 'standard',
          stage: i === 10 ? 'DISCARDED' : 'IMPLEMENTING', scopeGlobs: [], dependsOn: [],
          gatePolicy: { designApproval: 'auto', mergeApproval: 'auto' }, priority: 0, activeSessionId: null,
          specPath: null, blockedReason: null, createdAt: iso(0), updatedAt: iso(0),
        });
        db.insertExecutionSpan({ ...span, spanId: slug, workOrderId: slug, chatSessionId: null,
          revision: 1, actor: 'Q', durationMs: 1000, inputTokens: 0, cachedTokens: 0, outputTokens: 0,
          costJpy: 0, attemptNo: 1, model: null, detailSummary: null });
      }
      db.appendTaskEvent({ slug: 'task-9', eventType: 'blind_fix_started', timestamp: iso(1300) });
      db.upsertOrchestratorSession({ id: 'dispatch', itemId: 'id-9', slug: 'task-9', lane: 'impl', status: 'RUNNING',
        claimedScopes: [], workerRef: null, startedAt: iso(1000), endedAt: null, note: null });
      db.appendTaskEvent({ slug: 'task-9', eventType: 'forge_verify_requested', timestamp: iso(1400) });
      db.appendTaskEvent({ slug: 'task-9', eventType: 'forge_fix_requested', timestamp: iso(2000) });
      db.upsertProtocolMessage({ id: 'scope', workOrderId: 'task-9', kind: 'scope_escalation', revision: 1,
        baselineHash: null, headSha: null, status: 'OPEN', payloadJson: '{}', createdAt: iso(1100), updatedAt: iso(1100) });
    });
    const result = queryDashboardObservation(root, window);
    expect(result.tasks).toHaveLength(10);
    expect(result.nodes.find(n => n.id === 'Q')?.passed).toBe(10);
    expect(result.transitions[0]?.taskId).toBe('task-9');
    expect(result.transitions.map(t => t.source)).toEqual(['impl_claim', 'scope_escalation', 'blind_fix_started', 'forge_verify_requested']);
    const single = queryDashboardObservation(root, { ...window, taskId: 'task-0' });
    expect(single.records).toHaveLength(1);
    expect(result.performanceRecords).toHaveLength(11);
    expect(single.performanceRecords).toEqual(result.performanceRecords);
    expect(single.stageTimings.review_diff).toEqual({ samples: 11, medianMs: 1000 });
    expect(single.transitions).toEqual([]);
    expect(single.edges.find(e => e.key === 'dispatch')?.count).toBe(0);
    expect(single.tasks).toMatchObject([{ id: 'task-0', cumulativeMs: 1000, sourceChatId: 's-map' }]);
    const later = queryDashboardObservation(root, { fromMs: 86400000, untilMs: 172800000, taskId: 'task-0' });
    expect(later.tasks).toMatchObject([{ id: 'task-0', elapsedMs: 0, cumulativeMs: 1000, passed: 0 }]);
    expect(later.records).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('reads shared history for a selected member without adding it to its task or timeline', () => {
  const root = mkdtempSync(join(tmpdir(), 'crucible-shared-observe-'));
  try {
    withStateDb(root, db => {
      db.upsertIntegrationBatch({
        batchId: 'batch', chatSessionId: 's1', chatWorktreeSlug: 'chat-s1', stagingSlug: null,
        stagingBranch: null, baseCommitSha: null, status: 'INTEGRATION_VERIFYING', stagedSlugs: ['a', 'b'],
        integrationHeadSha: null, triageAttempts: 0, failureReason: null, createdAt: iso(0), updatedAt: iso(1500),
      });
      db.insertExecutionSpan({ ...span, stage: 'verify_integration', workOrderId: 'chat-s1', chatSessionId: 's1',
        revision: 1, actor: 'M', durationMs: 1000, inputTokens: 0, cachedTokens: 0, outputTokens: 0,
        costJpy: 0, attemptNo: 1, model: null, detailSummary: null });
    });
    const later = queryDashboardObservation(root, { fromMs: 86400000, untilMs: 172800000, taskId: 'b' });
    expect(later.tasks).toMatchObject([{ id: 'b', cumulativeMs: null, sourceChatId: 's1' }]);
    expect(later.sharedTimeline).toEqual([]);
    expect(later.sharedDurations).toEqual([{ members: ['b'], elapsedMs: 1000 }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('tracks a direct chat inspection only while live and keeps completed work in activity', () => {
  const check = { ...span, startedAt: iso(1100), stage: 'coord_inspect', workOrderId: 'chat-s1', chatSessionId: 's1' } as const;
  const source = { ...data, items: [], spans: [check] };
  const finished = aggregateDashboard(source, window);
  expect(finished.tasks).toEqual([]);
  expect(finished.chatInspections).toMatchObject([{ taskId: 'chat-s1', outcome: 'PASSED' }]);
  const running = { ...check, spanId: 'live', status: 'RUNNING', endedAt: null } as const;
  const live = aggregateDashboard({ ...source, spans: [check, running, { ...running, spanId: 'other', workOrderId: 'chat-other' }] }, window);
  expect(live.tasks).toMatchObject([{ id: 'chat-s1', sourceChatId: 's1', state: 'RUNNING', passed: 1, running: 1, cumulativeMs: 900 }]);
  expect(live.records.map(r => r.node)).toEqual(['R', 'R']);
  expect(live.chatInspections).toEqual([]);
  const later = aggregateDashboard({ ...source, spans: [running, running] }, { fromMs: 1500, untilMs: 3000 });
  expect(later.tasks).toMatchObject([{ id: 'chat-s1', elapsedMs: 1500, cumulativeMs: 1900 }]);
});

it('keeps an open handoff on the human node independently of queue failures and windowed traffic', () => {
  const request = { id: 'h', workOrderId: 'a', kind: 'human_decision_request', createdAt: iso(200), status: 'OPEN' } as const;
  const source = { ...data, items: [{ slug: 'a', stage: 'VERIFY_FAILED' as const, createdAt: iso(0) }] };
  for (const [decision, awaitingHuman] of [
    [request, true],
    [{ ...request, status: 'CLOSED' }, false],
    [{ ...request, workOrderId: 'workspace' }, false],
    [{ ...request, workOrderId: 'workspace', payloadJson: JSON.stringify({ affectedWorkOrders: ['a'] }) }, true],
  ] as const) {
    const report = aggregateDashboard({ ...source, openDecisions: [decision] }, window);
    expect(report.tasks).toMatchObject([{ id: 'a', state: 'VERIFY_FAILED', awaitingHuman }]);
    expect(report.transitions).toEqual([]);
  }
});

it('keeps the last hour of load after merge, including spans crossing the left boundary', () => {
  const spans = [{ ...span, outputTokens: 45, costJpy: 12 }, { ...span, spanId: 'old', endedAt: iso(999) }];
  const period = { fromMs: 0, untilMs: 3601000 };
  const before = aggregateDashboard({ ...data, spans }, period);
  const after = aggregateDashboard({ ...data, spans, items: [{ slug: 'a', stage: 'MERGED', createdAt: iso(0) }] }, period);
  expect(after.records).toEqual([]);
  expect(after.performanceRecords).toEqual(before.performanceRecords);
  expect(after.performanceRecords).toEqual([{ node: 'Q', start: 500, end: 1500, output: 45, costJpy: 12 }]);
});

it('retains merged siblings until batch promotion and preserves activity after promotion', () => {
  const items = ['a','b'].map(slug => ({ slug, stage: 'MERGED' as const, createdAt: iso(0) }));
  const batch = { chatWorktreeSlug: 'shared', stagedSlugs: ['a','b'] };
  const observe = (status: 'INTEGRATION_VERIFYING' | 'PROMOTED') => aggregateDashboard({
    ...data, items, batches: [{ ...batch, status }],
    dispatches: [{ id: 'one', slug: 'a', startedAt: iso(1200) }],
    spans: [span, { ...span, spanId: 'shared-test', workOrderId: 'shared', stage: 'verify_integration' }],
  }, window);
  const live = observe('INTEGRATION_VERIFYING');
  expect(live.tasks.map(t => t.state)).toEqual(['INTEGRATION_VERIFYING','INTEGRATION_VERIFYING']);
  expect(live.activityRecords).toHaveLength(2);
  expect(live.sharedTimeline).toEqual([{ id: 'shared-test', members: ['a','b'], node: 'T', stage: 'verify_integration', start: 500, end: 1500 }]);
  expect(live.sharedDurations).toEqual([{ members: ['a','b'], elapsedMs: 1000 }]);
  expect(live.tasks.map(t => t.cumulativeMs)).toEqual([1000, null]);
  expect(live.stageTimings.verify_integration).toEqual({ samples: 1, medianMs: 1000 });
  expect(live.records.map(r => r.id)).toEqual(['pass']);
  const done = observe('PROMOTED');
  expect(done.tasks).toEqual([]);
  expect(done.sharedTimeline).toEqual(live.sharedTimeline);
  expect(done.sharedDurations).toEqual([]);
  expect(done.activityRecords).toEqual(live.activityRecords);
  expect(done.activityTransitions).toEqual(live.transitions);
});

it('counts shared work only once for current integration members across reused chat worktrees', () => {
  const batch = { chatWorktreeSlug: 'chat-s1', stagedSlugs: ['a', 'b', 'b', 'c', 'cancel'] };
  const shared = { ...span, spanId: 'shared', workOrderId: batch.chatWorktreeSlug, stage: 'verify_integration' } as const;
  const source = { ...data, orders: [{ id: 'cancel', status: 'CANCELLED' as const }],
    batches: [
      { ...batch, status: 'PROMOTED' as const, createdAt: iso(0), updatedAt: iso(150) },
      { ...batch, status: 'INTEGRATION_REVIEWING' as const, createdAt: iso(200) },
    ],
    earlierSpans: [shared, { ...shared, spanId: 'old', startedAt: iso(50), endedAt: iso(110) },
      { ...shared, spanId: 'failed', startedAt: iso(250), endedAt: iso(450), status: 'FAILED' as const }],
    spans: [shared, { ...shared, spanId: 'review', stage: 'review_product' as const, status: 'RUNNING' as const,
      startedAt: iso(1700), endedAt: null }],
  };
  expect(aggregateDashboard(source, window).sharedDurations).toEqual([{ members: ['b','c'], elapsedMs: 1500 }]);
  expect(aggregateDashboard(source, { ...window, taskId: 'b' }).sharedDurations).toEqual([{ members: ['b'], elapsedMs: 1500 }]);
  expect(aggregateDashboard(source, { ...window, taskId: 'a' }).sharedDurations).toEqual([]);
});

it('counts active CLI work without restoring deleted chats or earlier task generations', () => {
  const input = { ...data, items: [{ ...data.items[0]!, stage: 'MERGED' as const }, { ...data.items[0]!, createdAt: iso(400) }],
    spans: [span, { ...span, spanId: 'removed', chatSessionId: 'gone' }, { ...span, spanId: 'old', startedAt: iso(300) }] };
  const report = aggregateDashboard(input, { ...window, chatIds: [] });
  expect(report.roleTotalsMs).toEqual({ Q: 1000 });
  expect(report.nodes.find(n => n.id === 'Q')?.passed).toBe(1);
});

it('counts current main queue activity without attributing it to a chat', () => {
  const item = { ...data.items[0]!, sourceChatId: 'orchestrator-main' };
  const spans = [span, { ...span, spanId: 'explicit', chatSessionId: 'orchestrator-main' },
    { ...span, spanId: 'removed', chatSessionId: 'removed' }];
  const active = aggregateDashboard({ ...data, items: [item], spans }, { ...window, chatIds: [] });
  expect(active.tasks[0]).toMatchObject({ sourceChatId: null, externalMain: true });
  expect(active.roleTotalsMs).toEqual({ Q: 2000 });
  expect(active.nodes.find(n => n.id === 'Q')?.passed).toBe(2);
  const complete = aggregateDashboard({ ...data, items: [{ ...item, stage: 'MERGED' }], spans },
    { ...window, chatIds: ['orchestrator-main'] });
  expect(complete.roleTotalsMs).toEqual({});
  const owned = aggregateDashboard({ ...data, items: [item], orders: [
    { id: 'a', status: 'ACTIVE', sessionId: 's-map', createdAt: iso(0) },
  ] }, { ...window, chatIds: ['s-map'] });
  expect(owned.tasks[0]?.sourceChatId).toBe('s-map');
  expect(owned.tasks[0]?.externalMain).toBeUndefined();
  expect(owned.roleTotalsMs).toEqual({ Q: 1000 });
});

it('distinguishes a human hold from genuine merge approval', () => {
  const openDecisions = [{ id: 'h', workOrderId: 'a', kind: 'human_decision_request', createdAt: iso(200), status: 'OPEN' }] as const;
  const read = (blockedReason: string) => aggregateDashboard({ ...data, openDecisions: [...openDecisions],
    items: [{ ...data.items[0]!, stage: 'AWAITING_MERGE_APPROVAL', blockedReason }] }, window).tasks[0]?.state;
  expect(read('Awaiting human decision.')).toBe('AWAITING_HUMAN_APPROVAL');
  expect(read('')).toBe('AWAITING_MERGE_APPROVAL');
});
