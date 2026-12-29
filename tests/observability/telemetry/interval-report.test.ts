import { expect, it } from 'vitest';
import { intervalReport } from '../../../src/observability/telemetry/interval-report.js';
import type { ExecutionSpanRecord } from '../../../src/infrastructure/database/state-db.js';

function span(id: string, start: number, end: number): ExecutionSpanRecord {
  return { spanId: id, workOrderId: 'task', chatSessionId: null, parentSpanId: null, stage: 'run', actor: 'A',
    revision: 1, startedAt: new Date(start).toISOString(), endedAt: new Date(end).toISOString(),
    status: 'PASSED', durationMs: end-start, inputTokens: 20, cachedTokens: 5, outputTokens: 3,
    costJpy: 160, attemptNo: 1, model: 'example', detailSummary: null };
}

it('splits elapsed load at the boundary and charges each completion and its full duration only once', () => {
  const first = span('first',100,1000), second = span('next',500,1500);
  const rows = [first, first, second, { ...second, spanId: 'nested', parentSpanId: 'next' }, span('later',2000,3000)];
  const a = intervalReport({ from: 0, until: 1000 }, rows, [], [], 160);
  const b = intervalReport({ from: 1000, until: 2000 }, rows, [], [], 160);
  expect(a.totals).toMatchObject({ count: 0, elapsed: 1400, mean: null, usd: null, output: 0 });
  expect(b.totals).toMatchObject({ count: 2, elapsed: 500, mean: 950, usd: 2, output: 6, p95: null });
  for (const report of [a,b]) {
    expect(report.buckets.reduce((sum,v) => sum+v.work,0)).toBe(report.totals.elapsed);
    for (const group of Object.values(report.groups)) expect(group.reduce((s,v) => s+v.elapsed,0)).toBe(report.totals.elapsed);
  }
});

it('uses nearest rank over individual durations and separates stops from failures and missing costs', () => {
  const rows = Array.from({length: 20}, (_,i) => span(String(i),0,i+1));
  rows[0]!.status = 'FAILED';
  rows[1]!.status = 'HALTED';
  rows[2]!.status = 'BLOCKED';
  rows[3]!.costJpy = 0;
  const r = intervalReport({from:0,until:100},[...rows, { ...span('running',1,2), endedAt:null, status:'RUNNING' }],[],[],160);
  expect(r.totals).toMatchObject({ count:20, p95:19, failed:1, halted:1, blocked:1, failureRate:1/18, missingCost:1, usd:19 });
  expect(r.unconfirmed).toBe(1);
  expect(r.aas).toBeNull();
  expect(() => intervalReport({from:5,until:5},[],[],[],160)).toThrow(RangeError);
});
