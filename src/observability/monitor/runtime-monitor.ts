import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isSubSpanStage } from '../telemetry/execution-telemetry.js';
import { getStateDbPath, withStateDb, type StateDbHandle, type ExecutionSpanRecord, type OrchestratorSessionRecord, type TaskEventRecord } from '../../infrastructure/database/state-db.js';
import { assertSafeContainedSpecPath } from '../../execution/worktree/worktree-paths.js';
import { observeRuntime } from './runtime-samples.js';
import { computeUsageCostUsd, resolveModelRate } from '../cost/usage-cost.js';
import type { CrucibleConfig } from '../../types.js';

export interface ProcessRow {
  pid: number; parent: number; born: number; name: string; cpuMs: number; bytes: number;
}
interface Root { pid: number; task: string; start: number }

// Resolve ownership once per PID. A reused PID or ambiguous shared runner is not a task sample.
export function ownedProcesses(rows: ProcessRow[], roots: Root[]) {
  const byId = new Map(rows.map(p => [p.pid, p]));
  const owners = new Map<number, Set<string>>();
  for (const r of roots) {
    const p = byId.get(r.pid);
    if (!p || !(p.born > 0 && p.born <= r.start)) continue;
    const ids = owners.get(r.pid) ?? new Set<string>();
    ids.add(r.task);
    owners.set(r.pid, ids);
  }
  const result = [];
  for (const p of rows) {
    if (!Number.isFinite(p.cpuMs) || !Number.isFinite(p.bytes) || !(p.born > 0)) continue;
    const seen = new Set<number>();
    let current: ProcessRow | undefined = p;
    while (current && !seen.has(current.pid)) {
      seen.add(current.pid);
      const ids = owners.get(current.pid);
      if (ids) {
        if (ids.size === 1) result.push({ ...p, task: [...ids][0]!, rootPid: current.pid });
        break;
      }
      const parent: ProcessRow | undefined = byId.get(current.parent);
      if (!parent || parent.born > current.born) break;
      current = parent;
    }
  }
  return result;
}

export async function sampleTools(roots: Root[]) {
  if (!roots.length) return { state: 'no-roots', processes: [] };
  if (process.platform !== 'win32') return { state: 'unsupported', processes: [] };
  try {
    const script = [
      "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.Encoding]::UTF8;",
      'Get-CimInstance Win32_Process | Where-Object { $_.CreationDate } | ForEach-Object {',
      '[pscustomobject]@{pid=$_.ProcessId;parent=$_.ParentProcessId;name=$_.Name;',
      'born=([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds();bytes=[double]$_.WorkingSetSize;',
      'cpuMs=([double]$_.UserModeTime+[double]$_.KernelModeTime)/10000.0}',
      '} | ConvertTo-Json -Compress',
    ].join(' ');
    const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 6500, maxBuffer: 4 * 1024 * 1024 });
    const processes = ownedProcesses(JSON.parse(stdout) as ProcessRow[], roots);
    return { state: processes.length ? 'ok' : 'unconfirmed', processes };
  } catch { return { state: 'unavailable', processes: [] }; }
}

const minute = 60000;
const monitorMinutes = 60;
export function monitorSeries(spans: ExecutionSpanRecord[], sessions: OrchestratorSessionRecord[], until: number) {
  const bins = Array.from({ length: monitorMinutes }, (_, i) => ({
    at: until - (monitorMinutes - i) * minute, ai: 0, tools: 0, design: 0, impl: 0, review: 0, merge: 0,
  }));
  function add(started: string, ended: string | null, key: 'ai' | 'tools' | OrchestratorSessionRecord['lane']) {
    const start = Date.parse(started), end = ended ? Date.parse(ended) : until;
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= bins[0]!.at) return;
    for (const b of bins) {
      const overlap = Math.max(0, Math.min(b.at + minute, end) - Math.max(b.at, start));
      b[key] += overlap / (key === 'ai' || key === 'tools' ? 1000 : minute);
    }
  }
  for (const s of spans) {
    if (s.parentSpanId || isSubSpanStage(s.stage)) continue;
    add(s.startedAt, s.endedAt, ['environment','verify_unit','verify_integration','e2e','merge'].includes(s.stage) ? 'tools' : 'ai');
  }
  for (const s of sessions) add(s.startedAt, s.endedAt, s.lane);
  return bins;
}

export function lockActivity(events: TaskEventRecord[], running: Set<string>) {
  const waits = new Map<string, { task: string; lock: string; start: number; end: number | null; spanId: string }>();
  for (const e of events) {
    if (e.eventType !== 'verify_wait_start' && e.eventType !== 'verify_wait_end') continue;
    try {
      const { waitId, lockName, spanId } = JSON.parse(e.detail ?? '');
      if (![waitId, lockName, spanId].every(v => typeof v === 'string' && v)) continue;
      const at = Date.parse(e.timestamp);
      if (e.eventType === 'verify_wait_start') waits.set(waitId, { task: e.slug, lock: lockName, start: at, end: null, spanId });
      else {
        const w = waits.get(waitId);
        if (w && w.task === e.slug && w.spanId === spanId) w.end = at;
      }
    } catch { /* malformed historical event */ }
  }
  return [...waits.values()].map(w => ({ ...w, state: w.end !== null ? 'ended' : running.has(w.spanId) ? 'waiting' : 'unknown' }));
}

export function modelUsage(spans: ExecutionSpanRecord[], config: CrucibleConfig) {
  const totals = new Map<string, { model: string; input: number; output: number; cache: number; usd: number | null }>();
  for (const s of spans) {
    if (!s.endedAt || s.parentSpanId || isSubSpanStage(s.stage) || !(s.inputTokens + s.outputTokens + s.cachedTokens)) continue;
    const model = s.model || 'モデル不明';
    const v = totals.get(model) ?? { model, input: 0, output: 0, cache: 0, usd: null };
    v.input += s.inputTokens;
    v.output += s.outputTokens;
    v.cache += s.cachedTokens;
    const rate = s.model ? resolveModelRate(model, config) : null;
    if (rate && (rate.source === 'custom' || rate.tier !== 'fallback')) {
      v.usd = computeUsageCostUsd(model, { inputTokens: v.input, cachedInputTokens: v.cache, outputTokens: v.output }, config);
    }
    totals.set(model, v);
  }
  return [...totals.values()].sort((a, b) => (b.usd ?? -1) - (a.usd ?? -1));
}

function monitorOwners(db: StateDbHandle) {
  const { items, orders, batches } = db.observationMembership();
  const owners = new Set([...items.map(i => i.slug), ...orders.map(o => o.id), ...batches.map(b => b.chatWorktreeSlug)]);
  owners.delete('repo-main');
  owners.delete('workspace');
  return owners;
}

function rootPid(db: StateDbHandle, span: ExecutionSpanRecord) {
  return Number(/^pid:(\d+)$/.exec(db.getCache('span_pid:' + span.spanId) ?? '')?.[1]) || null;
}

// The idle path only checks the indexed RUNNING set. Never create a queue DB or
// load 24 hours of execution history to take a background sample.
export async function sampleRuntimeMonitor(repoRoot: string, probe = sampleTools) {
  if (assertSafeContainedSpecPath(repoRoot, getStateDbPath(repoRoot)) === 'missing') return { state: 'no-roots' };
  const roots = withStateDb(repoRoot, db => db.runInTransaction(() => {
    const live = db.listExecutionSpans({ status: 'RUNNING', topLevelOnly: true })
      .filter(s => !s.endedAt && !isSubSpanStage(s.stage));
    if (!live.length) return [];
    const owners = monitorOwners(db);
    return live.flatMap(s => {
      const pid = rootPid(db, s);
      return pid && (s.stage === 'environment' || owners.has(s.workOrderId))
        ? [{ pid, task: s.workOrderId, start: Date.parse(s.startedAt) }] : [];
    });
  }), { readonly: true, busyTimeoutMs: 500 });
  const { state } = await observeRuntime(repoRoot, roots, Date.now(), probe, false);
  return { state };
}

export async function queryRuntimeMonitor(repoRoot: string, config: CrucibleConfig, probe = sampleTools) {
  const until = Date.now(), from = until - 1440 * minute;
  const report = withStateDb(repoRoot, db => db.runInTransaction(() => {
    const owners = monitorOwners(db);
    const observation = { ownerIds: [...owners], fromIso: new Date(from).toISOString(), untilIso: new Date(until).toISOString() };
    const spans = db.listExecutionSpans({ observation, topLevelOnly: true }).filter(s => !isSubSpanStage(s.stage));
    for (const s of db.listExecutionSpans({ stage: 'environment', topLevelOnly: true, sinceIso: observation.fromIso })) {
      if (!owners.has(s.workOrderId) && Date.parse(s.startedAt) < until) spans.push(s);
    }
    spans.sort((a,b) => a.startedAt.localeCompare(b.startedAt));
    const sessions = db.listOrchestratorSessions({ observation: { ...observation, fromIso: new Date(until - monitorMinutes * minute).toISOString() } });
    const live = spans.filter(s => s.status === 'RUNNING' && !s.endedAt);
    const roots: Root[] = [];
    const tasks = live.map(s => {
      const pid = rootPid(db, s);
      if (pid) roots.push({ pid, task: s.workOrderId, start: Date.parse(s.startedAt) });
      return { id: s.spanId, task: s.workOrderId, pid, stage: s.stage, start: Date.parse(s.startedAt), model: s.model };
    });
    return {
      roots, tasks, bins: monitorSeries(spans, sessions, until),
      waits: lockActivity(db.listTaskEvents({ observation }), new Set(live.map(s => s.spanId))),
      sessions: sessions.map(s => ({ id: s.id, task: s.slug, lane: s.lane, status: s.status, start: Date.parse(s.startedAt) })),
      models: modelUsage(spans.filter(s => s.endedAt && Date.parse(s.endedAt) < until), config),
      history: spans.slice(-60).reverse().map(s => ({ task: s.workOrderId, start: Date.parse(s.startedAt), stage: s.stage, status: s.status })),
    };
  }), { readonly: true });
  const { roots, ...summary } = report;
  const os = await observeRuntime(repoRoot, roots, until, probe, true);
  return { ...summary, ...os, until };
}
