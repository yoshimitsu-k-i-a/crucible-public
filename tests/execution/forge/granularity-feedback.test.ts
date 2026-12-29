import { describe, expect, it } from 'vitest';
import {
  computeGranularityFeedback,
  type GranularityFeedbackInput,
} from '../../../src/execution/forge/granularity-feedback.js';
import type {
  ExecutionSpanRecord,
  IntegrationBatchRecord,
  OrchestratorItemRecord,
  ProtocolMessageRecord,
  WorkOrderRecord,
} from '../../../src/infrastructure/database/state-db.js';

const NOW = '2026-12-24T07:00:00.000Z';

function makeWo(id: string, overrides?: Partial<WorkOrderRecord>): WorkOrderRecord {
  return {
    id,
    revision: 1,
    title: id,
    purpose: 'test',
    acceptanceCriteria: ['works'],
    domainIds: ['core'],
    publicContracts: [],
    dependsOn: [],
    nonGoals: [],
    status: 'MERGED',
    rulingRef: null,
    baselineHash: 'h1',
    physicalScopeGlobs: ['src/**'],
    complexity: 'simple',
    attachmentIds: [],
    sessionId: 'sess-1',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeItem(slug: string, overrides?: Partial<OrchestratorItemRecord>): OrchestratorItemRecord {
  return {
    id: `oi_${slug}`,
    slug,
    title: slug,
    requestText: slug,
    sourceChatId: 'sess-1',
    complexity: 'simple',
    stage: 'MERGED',
    scopeGlobs: [],
    dependsOn: [],
    gatePolicy: { designApproval: 'auto', mergeApproval: 'auto' },
    priority: 0,
    activeSessionId: null,
    specPath: `specs/${slug}.md`,
    blockedReason: null,
    integrationBatchId: 'batch-1',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeSpan(
  id: string,
  workOrderId: string,
  stage: ExecutionSpanRecord['stage'],
  durationMs: number,
  overrides?: Partial<ExecutionSpanRecord>,
): ExecutionSpanRecord {
  return {
    spanId: id,
    chatSessionId: 'sess-1',
    workOrderId,
    revision: 1,
    parentSpanId: null,
    actor: stage === 'review_diff' || stage === 'review_product' ? 'Q' : stage === 'scout' ? 'R' : stage === 'run' || stage === 'run_fix' || stage === 'run_review_fix' ? 'A' : 'M',
    stage,
    status: 'PASSED',
    startedAt: NOW,
    endedAt: NOW,
    durationMs,
    inputTokens: 1000,
    cachedTokens: 0,
    outputTokens: 200,
    costJpy: 10,
    attemptNo: 1,
    model: 'gemini-4-neon-low',
    detailSummary: null,
    ...overrides,
  };
}

function makeBatch(batchId: string, stagedSlugs: string[], overrides?: Partial<IntegrationBatchRecord>): IntegrationBatchRecord {
  return {
    batchId,
    chatSessionId: 'sess-1',
    chatWorktreeSlug: 'chat-sess-1',
    stagingSlug: stagedSlugs.length >= 2 ? `stage-${batchId}` : null,
    stagingBranch: stagedSlugs.length >= 2 ? `crucible/stage-${batchId}` : null,
    baseCommitSha: 'base000',
    status: 'PROMOTED',
    stagedSlugs,
    integrationHeadSha: 'abc123',
    triageAttempts: 0,
    failureReason: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeMessage(id: string, workOrderId: string, kind: ProtocolMessageRecord['kind'], status: string, payload: Record<string, unknown>): ProtocolMessageRecord {
  return {
    id,
    kind,
    workOrderId,
    revision: 1,
    baselineHash: 'h1',
    headSha: null,
    status,
    payloadJson: JSON.stringify(payload),
    createdAt: NOW,
    updatedAt: NOW,
  };
}

describe('computeGranularityFeedback', () => {
  it('returns undefined when no pipeline execution spans exist', () => {
    const empty = computeGranularityFeedback({
      workOrders: [makeWo('wo-1')],
      items: [makeItem('wo-1')],
      spans: [makeSpan('s1', 'wo-1', 'coord_turn', 5000)],
      batches: [],
      messages: [],
    });
    expect(empty).toBeUndefined();
  });

  it.each([
    {
      name: 'sweet spot (1-worker fast path, low overhead, 100% Low first-pass)',
      input: (): GranularityFeedbackInput => ({
        workOrders: [makeWo('wo-fast')],
        items: [makeItem('wo-fast', { integrationBatchId: 'b-fast' })],
        spans: [
          makeSpan('s1', 'wo-fast', 'scout', 51000),
          makeSpan('s2', 'wo-fast', 'run', 100000),
          makeSpan('s3', 'wo-fast', 'verify_unit', 500, { costJpy: 0 }),
          makeSpan('s4', 'wo-fast', 'review_diff', 20000),
          makeSpan('s5', 'wo-fast', 'merge', 500, { costJpy: 0 }),
        ],
        batches: [makeBatch('b-fast', ['wo-fast'])],
        messages: [],
      }),
      expectedSignal: 'healthy_sweet_spot',
      check: (res: NonNullable<ReturnType<typeof computeGranularityFeedback>>) => {
        expect(res.singleWorkerBatchCount).toBe(1);
        expect(res.multiWorkerBatchCount).toBe(0);
        expect(res.lowFirstPassRate).toBe(1);
        expect(res.avgOverheadRatio).toBeLessThan(0.2);
      },
    },
    {
      name: 'over-split (multi-worker staging batch with chat-level review_product)',
      input: (): GranularityFeedbackInput => ({
        workOrders: [makeWo('wo-1'), makeWo('wo-2'), makeWo('wo-3')],
        items: [makeItem('wo-1'), makeItem('wo-2'), makeItem('wo-3')],
        spans: [
          makeSpan('r1', 'wo-1', 'run', 70000),
          makeSpan('r2', 'wo-2', 'run', 50000),
          makeSpan('r3', 'wo-3', 'run', 60000),
          makeSpan('d1', 'wo-1', 'review_diff', 20000),
          makeSpan('d2', 'wo-2', 'review_diff', 15000),
          makeSpan('d3', 'wo-3', 'review_diff', 20000),
          makeSpan('iv', 'chat-sess-1', 'verify_integration', 500, { costJpy: 0 }),
          makeSpan('rp', 'chat-sess-1', 'review_product', 39000, { model: 'gemini-4-neon-medium' }),
          makeSpan('mg', 'chat-sess-1', 'merge', 1500, { costJpy: 0 }),
        ],
        batches: [makeBatch('batch-1', ['wo-1', 'wo-2', 'wo-3'])],
        messages: [],
      }),
      expectedSignal: 'over_split_high_overhead',
      check: (res: NonNullable<ReturnType<typeof computeGranularityFeedback>>) => {
        expect(res.multiWorkerBatchCount).toBe(1);
        expect(res.lowFirstPassRate).toBe(1);
        expect(res.avgOverheadRatio).toBeGreaterThanOrEqual(0.30);
        expect(res.effortEscalatedWorkOrderCount).toBe(0);
      },
    },
    {
      name: 'under-split (worker escalated above Low)',
      input: (): GranularityFeedbackInput => ({
        workOrders: [makeWo('wo-esc')],
        items: [makeItem('wo-esc')],
        spans: [
          makeSpan('r1', 'wo-esc', 'run', 90000, { model: 'gemini-4-neon-medium' }),
          makeSpan('d1', 'wo-esc', 'review_diff', 15000),
        ],
        batches: [],
        messages: [],
      }),
      expectedSignal: 'under_split_effort_escalation',
      check: (res: NonNullable<ReturnType<typeof computeGranularityFeedback>>) => {
        expect(res.effortEscalatedWorkOrderCount).toBe(1);
        expect(res.lowFirstPassCount).toBe(0);
      },
    },
    {
      name: 'under-split (payload truncation integrity-anomaly alert)',
      input: (): GranularityFeedbackInput => ({
        workOrders: [makeWo('wo-trunc', { status: 'PAUSED' })],
        items: [makeItem('wo-trunc', { stage: 'BLOCKED' })],
        spans: [makeSpan('r1', 'wo-trunc', 'run', 80000)],
        batches: [],
        messages: [makeMessage('a1', 'wo-trunc', 'product_quality_alert', 'OPEN', { category: 'integrity-anomaly' })],
      }),
      expectedSignal: 'under_split_effort_escalation',
      check: (res: NonNullable<ReturnType<typeof computeGranularityFeedback>>) => {
        expect(res.signals.find((s) => s.kind === 'under_split_effort_escalation')?.workOrderIds).toEqual(['wo-trunc']);
      },
    },
    {
      name: 'under-split (high rework fix spans)',
      input: (): GranularityFeedbackInput => ({
        workOrders: [makeWo('wo-fix')],
        items: [makeItem('wo-fix')],
        spans: [
          makeSpan('r1', 'wo-fix', 'run', 60000),
          makeSpan('f1', 'wo-fix', 'run_fix', 30000),
          makeSpan('f2', 'wo-fix', 'run_review_fix', 25000),
        ],
        batches: [],
        messages: [],
      }),
      expectedSignal: 'under_split_high_rework',
      check: (res: NonNullable<ReturnType<typeof computeGranularityFeedback>>) => {
        expect(res.reworkWorkOrderCount).toBe(1);
        expect(res.totalReworkSpans).toBe(2);
        expect(res.lowFirstPassCount).toBe(0);
      },
    },
    {
      name: 'boundary mismatch (integration failure in batch and span)',
      input: (): GranularityFeedbackInput => ({
        workOrders: [makeWo('wo-a'), makeWo('wo-b')],
        items: [makeItem('wo-a'), makeItem('wo-b')],
        spans: [
          makeSpan('r1', 'wo-a', 'run', 40000),
          makeSpan('r2', 'wo-b', 'run', 40000),
          makeSpan('vi', 'chat-sess-1', 'verify_integration', 2000, { status: 'FAILED', costJpy: 0 }),
        ],
        batches: [makeBatch('batch-1', ['wo-a', 'wo-b'], { status: 'FAILED', failureReason: 'src/a.ts conflict' })],
        messages: [],
      }),
      expectedSignal: 'boundary_mismatch_integration_failure',
      check: (res: NonNullable<ReturnType<typeof computeGranularityFeedback>>) => {
        expect(res.integrationFailureCount).toBe(2);
        expect(JSON.stringify(res)).not.toContain('src/a.ts');
      },
    },
  ])('classifies $name', ({ input, expectedSignal, check }) => {
    const res = computeGranularityFeedback(input());
    expect(res).toBeDefined();
    expect(res!.signals.some((s) => s.kind === expectedSignal)).toBe(true);
    check(res!);
  });

  it('prefers session scope and falls back to repository scope for a new session', () => {
    const base = {
      workOrders: [
        makeWo('wo-s1', { sessionId: 'sess-1' }),
        makeWo('wo-s2', { sessionId: 'sess-2' }),
      ],
      items: [
        makeItem('wo-s1', { sourceChatId: 'sess-1', integrationBatchId: 'b1' }),
        makeItem('wo-s2', { sourceChatId: 'sess-2', integrationBatchId: 'b2' }),
      ],
      spans: [
        makeSpan('s1', 'wo-s1', 'run', 50000, { chatSessionId: 'sess-1' }),
        makeSpan('s2', 'wo-s2', 'run', 50000, { chatSessionId: 'sess-2', model: 'gemini-4-neon-medium' }),
      ],
      batches: [
        makeBatch('b1', ['wo-s1'], { chatSessionId: 'sess-1', chatWorktreeSlug: 'chat-sess-1' }),
        makeBatch('b2', ['wo-s2'], { chatSessionId: 'sess-2', chatWorktreeSlug: 'chat-sess-2' }),
      ],
      messages: [],
    };

    const sessRes = computeGranularityFeedback({ ...base, sessionId: 'sess-1' })!;
    expect(sessRes.scope).toBe('session');
    expect(sessRes.evaluatedWorkOrderCount).toBe(1);
    expect(sessRes.effortEscalatedWorkOrderCount).toBe(0);

    const repoRes = computeGranularityFeedback({ ...base, sessionId: 'sess-new' })!;
    expect(repoRes.scope).toBe('repository');
    expect(repoRes.evaluatedWorkOrderCount).toBe(2);
    expect(repoRes.effortEscalatedWorkOrderCount).toBe(1);
  });
});
