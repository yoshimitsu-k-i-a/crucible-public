import { isSubSpanStage } from './execution-telemetry.js';
import { lockActivity } from '../monitor/runtime-monitor.js';
import { withStateDb, type ExecutionSpanRecord, type OrchestratorSessionRecord, type TaskEventRecord } from '../../infrastructure/database/state-db.js';
import { DEFAULT_USD_TO_JPY } from '../cost/usage-cost.js';

export interface Interval { from: number; until: number }
export function validateInterval({ from, until }: Interval) {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(until) || from < 0 || until <= from || until > 8640000000000000) {
    throw new RangeError('Invalid report interval');
  }
}

function overlap(start: number, end: number, range: Interval) {
  return Math.max(0, Math.min(end, range.until) - Math.max(start, range.from));
}

export function intervalReport(range: Interval, spans: ExecutionSpanRecord[], sessions: OrchestratorSessionRecord[],
  events: TaskEventRecord[], rate: number, firstEvent?: TaskEventRecord) {
  validateInterval(range);
  const { from, until } = range;
  const step = [1,2,5,10,15,30,60,120,180,360,720,1440].map(minutes => minutes*60000)
    .find(ms => 36*ms >= until-from) ?? Math.ceil((until-from)/36);
  const buckets = Array.from({ length: Math.ceil((until-from)/step) }, (_, i) => ({
    from: from + i*step, until: Math.min(until, from+(i+1)*step), work: 0, audit: 0, machine: 0, other: 0,
  }));
  const seen = new Set<string>();
  const records: {
    id: string; task: string; stage: string; role: string; model: string; start: number; end: number;
    elapsed: number; duration: number | null; outcome: string; attempt: number; revision: number;
    input: number; output: number; cache: number; usd: number | null;
  }[] = [];
  const environment = { ready: 0, repairs: 0, recovered: 0, retries: 0, blocked: 0 };
  let unconfirmed = 0;
  for (const s of spans) {
    if (s.parentSpanId || isSubSpanStage(s.stage) || seen.has(s.spanId)) continue;
    seen.add(s.spanId);
    const start = Date.parse(s.startedAt);
    if (!(start < until)) continue;
    if (!s.endedAt || s.status === 'RUNNING') { unconfirmed++; continue; }
    const end = Date.parse(s.endedAt);
    if (!(end >= from && end >= start)) continue;
    const done = end < until;
    if (done && s.stage === 'environment') {
      const attempts = Number(/attempts=(\d+)$/.exec(s.detailSummary ?? '')?.[1] ?? 0);
      if (s.status === 'BLOCKED') environment.blocked++;
      if (attempts > 0) {
        environment.repairs++;
        environment.retries += attempts - 1;
        if (s.status === 'PASSED') environment.recovered++;
      } else if (s.status === 'PASSED') environment.ready++;
    }
    const group = s.stage.startsWith('run') ? 'work' : s.stage.startsWith('review') ? 'audit'
      : ['environment','verify_unit','verify_integration','merge','e2e'].includes(s.stage) ? 'machine' : 'other';
    for (const bucket of buckets) bucket[group] += overlap(start, end, bucket);
    records.push({
      id: s.spanId, task: s.workOrderId, stage: s.stage, role: s.actor, model: s.model || '記録なし',
      start, end, elapsed: overlap(start, end, range), duration: done ? s.durationMs ?? end-start : null,
      outcome: done ? s.status : 'CARRY', attempt: s.attemptNo, revision: s.revision,
      input: done ? s.inputTokens : 0, output: done ? s.outputTokens : 0, cache: done ? s.cachedTokens : 0,
      usd: done && rate > 0 && (s.costJpy > 0 || !(s.inputTokens+s.outputTokens+s.cachedTokens)) ? s.costJpy / rate : null,
    });
  }
  type RecordRow = typeof records[number];
  function summary(rows: RecordRow[]) {
    const durations = rows.flatMap(r => r.duration === null ? [] : [r.duration]).sort((a,b) => a-b);
    const count = durations.length;
    const failed = rows.filter(r => r.outcome === 'FAILED').length;
    const passed = rows.filter(r => r.outcome === 'PASSED').length;
    const missingCost = rows.filter(r => r.duration !== null && r.usd === null).length;
    return {
      count, failed, passed, missingCost, halted: rows.filter(r => r.outcome === 'HALTED').length,
      blocked: rows.filter(r => r.outcome === 'BLOCKED').length,
      elapsed: rows.reduce((a,r) => a+r.elapsed,0),
      mean: count ? durations.reduce((a,b) => a+b,0)/count : null,
      p95: count >= 20 ? durations[Math.ceil(count*0.95)-1]! : null,
      failureRate: passed+failed ? failed/(passed+failed) : null,
      usd: count > missingCost ? rows.reduce((a,r) => a+(r.usd ?? 0),0) : null,
      input: rows.reduce((a,r) => a+r.input,0), output: rows.reduce((a,r) => a+r.output,0), cache: rows.reduce((a,r) => a+r.cache,0),
      perHour: count*3600000/(until-from),
    };
  }
  function groupBy(key: 'stage' | 'task' | 'role' | 'model' | 'outcome') {
    const groups = new Map<string, RecordRow[]>();
    for (const r of records) {
      const rows = groups.get(r[key]) ?? [];
      rows.push(r);
      groups.set(r[key], rows);
    }
    return [...groups].map(([name, rows]) => ({ name, ...summary(rows) }));
  }
  const waits = lockActivity(events, new Set()).flatMap(w => {
    if (w.start >= until || (w.end !== null && w.end < from)) return [];
    return [{ task: w.task, lock: w.lock, start: w.start, end: w.end,
      elapsed: w.end === null ? null : overlap(w.start,w.end,range) }];
  });
  const sessionMs = sessions.reduce((sum,s) => s.endedAt ? sum+overlap(Date.parse(s.startedAt),Date.parse(s.endedAt),range) : sum,0);
  const incomplete = sessions.some(s => !s.endedAt && Date.parse(s.startedAt)<until);
  return {
    from, until, records, buckets, unconfirmed, waits, environment,
    waitHistoryPartial: Boolean(firstEvent && firstEvent.id > 1 && Date.parse(firstEvent.timestamp) >= from),
    aas: incomplete || !sessions.length ? null : sessionMs/(until-from),
    totals: summary(records), groups: { stage: groupBy('stage'), task: groupBy('task'), role: groupBy('role'),
      model: groupBy('model'), outcome: groupBy('outcome') },
  };
}

export function queryIntervalReports(root: string, ranges: Interval[], task?: string, rate = DEFAULT_USD_TO_JPY) {
  if (ranges.length < 1 || ranges.length > 2) throw new RangeError('Expected one or two intervals');
  ranges.forEach(validateInterval);
  return withStateDb(root, db => db.runInTransaction(() => {
    const { items, orders, batches } = db.observationMembership();
    const owners = new Set([...items.map(i => i.slug), ...orders.map(o => o.id), ...batches.map(b => b.chatWorktreeSlug)]);
    owners.delete('repo-main');
    owners.delete('workspace');
    const environmentSpans = db.listExecutionSpans({ stage: 'environment', topLevelOnly: true });
    for (const s of environmentSpans) if (s.workOrderId !== 'repo-main') owners.add(s.workOrderId);
    if (task && !owners.has(task) && task !== 'repo-main') throw new Error('Unknown report task');
    const tasks = [...owners].sort();
    const events = db.listTaskEvents({ order: 'asc' });
    const scopedEvents = events.filter(e => task ? e.slug === task : owners.has(e.slug));
    const reports = ranges.map(range => {
      const observation = { ownerIds: task ? [task] : [...tasks, 'repo-main'], fromIso: new Date(range.from).toISOString(), untilIso: new Date(range.until).toISOString() };
      const spans = db.listExecutionSpans({ observation, topLevelOnly: true }).filter(s =>
        s.stage === 'environment' || s.workOrderId !== 'repo-main' || Boolean(s.chatSessionId?.trim()));
      return intervalReport(range, spans,
        db.listOrchestratorSessions({ observation }), scopedEvents, rate, events[0]);
    });
    return { version: 1, generated: Date.now(), task: task ?? null, tasks: [...tasks, 'repo-main'], rate, reports };
  }), { readonly: true });
}
