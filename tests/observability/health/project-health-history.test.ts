import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { projectHealthAiApproved, projectHealthHistory } from '../../../src/observability/health/project-health-history.js';
import { withStateDb, type StateDbHandle, type ExecutionSpanRecord } from '../../../src/infrastructure/database/state-db.js';

const range = { from: 1000, until: 2000 };
const iso = (time: number) => new Date(time).toISOString();
const sha = 'a'.repeat(40);

function fixture(setup: (db: StateDbHandle) => void, inspect: (db: StateDbHandle) => void) {
  const root = mkdtempSync(join(tmpdir(), 'crucible-health-history-'));
  try {
    withStateDb(root, setup);
    withStateDb(root, inspect, { readonly: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function trial(db: StateDbHandle, slug: string, time: number, overrides: Record<string, unknown> = {}) {
  const payload = {
    slug, candidateCommitSha: sha, overallRecommendation: 'APPROVE', canMerge: true, deterministicPassed: true,
    evaluatorResults: [{ status: 'COMPLETED' }], pendingEvaluators: [], ...overrides,
  };
  db.upsertTrialRecord({
    slug, overallRecommendation: payload.overallRecommendation, mergedCommitSha: null, pendingEvaluators: [],
    payloadJson: JSON.stringify(payload), reportMd: 'private text', createdAt: iso(0), updatedAt: iso(time),
  });
}

it('uses the latest trial per task, full SHA and decision timestamp, excluding quick, incomplete and unrelated evidence', () => {
  fixture(db => {
    trial(db, 'pass', 1000);
    trial(db, 'fail', 1200, { canMerge: false, overallRecommendation: 'FIX' });
    trial(db, 'skipped', 1300, { evaluatorResults: [] });
    trial(db, 'broken', 1400, { evaluatorResults: ['bad'] });
    trial(db, 'quick', 1500, { quickOnly: true });
    trial(db, 'blocked', 1600, { canMerge: false });
    trial(db, 'obsolete', 1700);
    trial(db, 'obsolete', 1800, { candidateCommitSha: 'f'.repeat(40), deterministicPassed: false });
    trial(db, 'out', 2000);
    db.upsertTrialRecord({ slug: 'corrupt', overallRecommendation: 'APPROVE', mergedCommitSha: null, pendingEvaluators: [],
      payloadJson: '{', reportMd: 'private text', createdAt: iso(0), updatedAt: iso(1000) });
  }, db => {
    const report = projectHealthHistory(db, range, []);
    expect(report).toMatchObject({ total: 7, approved: 1 });
    expect(report.candidates.map(c => c.aiApproved)).toEqual([null, null, null, null, null, false, true]);
    expect(JSON.stringify(report)).not.toContain('private text');
    expect(projectHealthAiApproved(db, 'pass', sha, iso(1000))).toBe(true);
    expect(projectHealthAiApproved(db, 'pass', sha, iso(999))).toBeNull();
    expect(projectHealthAiApproved(db, 'pass', sha.slice(0, 7), iso(1100))).toBeNull();
    expect(projectHealthAiApproved(db, 'obsolete', sha, iso(1900))).toBeNull();
    expect(projectHealthAiApproved(db, 'fail', sha, iso(1200))).toBe(false);
  });
});

it('caps suggestions without lowering the number of reviewed and approved tasks', () => {
  fixture(db => {
    for (let i = 0; i < 103; i++) trial(db, 'case-' + i, 1000 + i);
  }, db => {
    const report = projectHealthHistory(db, range, []);
    expect(report).toMatchObject({ total: 103, approved: 103 });
    expect(report.candidates).toHaveLength(100);
    expect(report.candidates[0]?.workOrderId).toBe('case-102');
  });
});

it('deduplicates requests across reporting windows, counting first responses and measuring wall time', () => {
  fixture(db => {
    function message(id: string, time: number, requestId?: string, workOrderId = 'task') {
      db.upsertProtocolMessage({
        id, kind: requestId ? 'human_decision' : 'human_decision_request', workOrderId, revision: 1,
        status: id === 'open' ? 'OPEN' : 'REJECTED', headSha: null, baselineHash: null,
        payloadJson: id === 'malformed' ? '{' : JSON.stringify({ requestId }), createdAt: iso(time), updatedAt: iso(time),
      });
    }
    message('one', 100);
    message('two', 400);
    message('three', 800);
    message('open', 900);
    message('early', 999, 'one');
    message('again', 1120, 'one');
    message('reply', 1000, 'two');
    message('bad', 1020, 'three', 'other');
    message('malformed', 1200, 'three');
    message('last', 1800, 'three');
    message('orphan', 1900, 'unknown');
  }, db => {
    expect(projectHealthHistory(db, range, []).interventions).toEqual({ count: 2, medianWaitMs: 800, pending: 1 });
    expect(projectHealthHistory(db, { from: 2000, until: 3000 }, []).interventions)
      .toEqual({ count: 0, medianWaitMs: null, pending: 1 });
  });
});

it('measures from first parent activity and sums observed task costs only through acceptance, with explicit gaps', () => {
  const accepted = ['task', 'unpriced', 'no-activity'].map(workOrderId => ({ workOrderId, decidedAt: iso(1500) }));
  fixture(db => {
    function span(spanId: string, start: number, end: number, extra: Partial<ExecutionSpanRecord> = {}) {
      db.insertExecutionSpan({
        spanId, workOrderId: 'task', chatSessionId: null, parentSpanId: null, stage: 'run', actor: 'A', revision: 1,
        startedAt: iso(start), endedAt: iso(end), status: 'PASSED', durationMs: end - start,
        inputTokens: 5, cachedTokens: 0, outputTokens: 10, costJpy: 160, attemptNo: 1, model: 'model', detailSummary: null,
        ...extra,
      });
    }
    span('nested', 0, 400, { parentSpanId: 'initial' });
    span('detail', 0, 300, { stage: 'self_check' });
    span('initial', 100, 600, { status: 'FAILED' });
    span('latest', 500, 1500);
    span('overlaps', 1000, 1800);
    span('unknown', 1100, 1200, { workOrderId: 'unpriced', costJpy: 0 });
    span('late', 1600, 1900);
  }, db => {
    expect(projectHealthHistory(db, range, accepted, 160).delivery)
      .toEqual({ timed: 2, medianMs: 900, priced: 1, partial: 1, usd: 2 });
    expect(projectHealthHistory(db, range, accepted, 0).delivery).toMatchObject({ usd: null, priced: 0 });
    expect(projectHealthHistory(db, range, []).delivery)
      .toEqual({ timed: 0, medianMs: null, priced: 0, partial: 0, usd: null });
  });
});
