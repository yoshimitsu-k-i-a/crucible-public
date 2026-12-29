import { SAFE_SLUG_PATTERN } from '../../config.js';
import { isSubSpanStage } from '../telemetry/execution-telemetry.js';
import { validateInterval, type Interval } from '../telemetry/interval-report.js';
import type { StateDbHandle } from '../../infrastructure/database/state-db.js';
import { DEFAULT_USD_TO_JPY } from '../cost/usage-cost-core.js';

type TrialSummary = ReturnType<StateDbHandle['listTrialSummaries']>[number];
type Acceptance = { workOrderId: string; decidedAt: string };
const FULL_SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

function verdict(row: TrialSummary): boolean | null {
  if (!row.complete || !row.deterministicPassed) return null;
  if (row.recommendation === 'APPROVE') return row.canMerge ? true : null;
  return ['FIX', 'SIMPLIFY', 'CANCEL'].includes(row.recommendation) ? false : null;
}

/** Pin the review at the time of human feedback. Re-review may overwrite the DB row later. */
export function projectHealthAiApproved(db: StateDbHandle, workOrderId: string, candidateSha: string, decidedAt: string) {
  if (!FULL_SHA.test(candidateSha)) return null;
  const row = db.listTrialSummaries({ slug: workOrderId })[0];
  return row && row.candidateSha.toLowerCase() === candidateSha.toLowerCase() && Date.parse(row.updatedAt) <= Date.parse(decidedAt)
    ? verdict(row) : null;
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return values.length % 2 === 1 ? values[middle]! : (values[middle - 1]! + values[middle]!) / 2;
}

function humanInterventions(db: StateDbHandle, { from, until }: Interval) {
  const requests = db.listProtocolMessages({ kind: 'human_decision_request' });
  const byId = new Map(requests.map(request => [request.id, request]));
  const firstReply = new Map<string, number>();
  for (const decision of db.listProtocolMessages({ kind: 'human_decision' })) {
    if (decision.status !== 'APPROVED' && decision.status !== 'REJECTED') continue;
    let requestId: unknown;
    try { requestId = JSON.parse(decision.payloadJson)?.requestId; } catch { continue; }
    if (typeof requestId !== 'string') continue;
    const request = byId.get(requestId);
    if (!request || request.workOrderId !== decision.workOrderId) continue;
    const reply = Date.parse(decision.createdAt);
    if (reply >= Date.parse(request.createdAt) && reply < (firstReply.get(requestId) ?? Infinity)) {
      firstReply.set(requestId, reply);
    }
  }
  const waits: number[] = [];
  for (const [id, reply] of firstReply) {
    if (reply >= from && reply < until) waits.push(reply - Date.parse(byId.get(id)!.createdAt));
  }
  return {
    count: waits.length, medianWaitMs: median(waits),
    pending: requests.filter(r => r.status === 'OPEN' && !firstReply.has(r.id)).length,
  };
}

// Each work order is attributed to its first explicit acceptance. Count time before
// the reporting window too, without double-counting parallel execution or child spans.
function deliveryStats(db: StateDbHandle, accepted: readonly Acceptance[], rate: number) {
  const durations: number[] = [];
  let priced = 0, partial = 0, jpy = 0;
  for (const { workOrderId, decidedAt } of accepted) {
    const cutoff = Date.parse(decidedAt);
    let first = Infinity, cost = 0, missing = false;
    for (const span of db.listExecutionSpans({ workOrderId, topLevelOnly: true })) {
      const start = Date.parse(span.startedAt);
      if (!(start <= cutoff) || isSubSpanStage(span.stage)) continue;
      first = Math.min(first, start);
      const end = Date.parse(span.endedAt ?? '');
      const done = span.status !== 'RUNNING' && end >= start && end <= cutoff;
      if (done && span.costJpy > 0) cost += span.costJpy;
      else if (span.inputTokens || span.outputTokens || span.cachedTokens || span.model ||
        ['run', 'run_fix', 'run_review_fix', 'review_diff', 'review_product', 'coord_turn', 'coord_inspect', 'scout'].includes(span.stage)) {
        missing = true;
      }
    }
    if (first !== Infinity) durations.push(cutoff - first);
    if (cost > 0 && rate > 0) {
      priced++;
      jpy += cost;
      if (missing) partial++;
    }
  }
  return { timed: durations.length, medianMs: median(durations), priced, partial, usd: priced ? jpy / rate : null };
}

export function projectHealthHistory(db: StateDbHandle, range: Interval, accepted: readonly Acceptance[], rate = DEFAULT_USD_TO_JPY) {
  validateInterval(range);
  const rows = db.listTrialSummaries({
    fromIso: new Date(range.from).toISOString(), untilIso: new Date(range.until).toISOString(),
  }).filter(row => row.slug.length <= 200 && SAFE_SLUG_PATTERN.test(row.slug) && FULL_SHA.test(row.candidateSha));
  return {
    total: rows.length,
    approved: rows.filter(row => verdict(row) === true).length,
    candidates: rows.slice(0, 100).map(row => ({
      workOrderId: row.slug, candidateSha: row.candidateSha.toLowerCase(), reviewedAt: row.updatedAt, aiApproved: verdict(row),
    })),
    interventions: humanInterventions(db, range),
    delivery: deliveryStats(db, accepted, rate),
  };
}
