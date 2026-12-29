import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { sampleTools } from './runtime-monitor.js';
import { getStateDbPath } from '../../infrastructure/database/state-db.js';
import { assertSafeContainedSpecPath } from '../../execution/worktree/worktree-paths.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
type Probe = typeof sampleTools;
type Snapshot = Awaited<ReturnType<Probe>> & { sampledAt: number; at: number };
export interface Point {
  at: number;
  sampledAt: number;
  start: number | null;
  memory: [string, number][];
  cpu: number | null;
}
const hour = 3600000;

function summarize(current: Snapshot, previous?: Snapshot): Point {
  const memory = new Map<string, number>();
  let cpu = null;
  const comparable = previous && current.at > previous.at && current.sampledAt > previous.sampledAt
    && current.sampledAt - previous.sampledAt < 35000;
  const prior = new Map(comparable ? previous.processes.map(p => [p.pid, p]) : []);
  for (const p of current.processes) {
    memory.set(p.name, (memory.get(p.name) ?? 0) + p.bytes / 1048576);
    const last = prior.get(p.pid);
    if (last && last.born === p.born && last.task === p.task && p.cpuMs >= last.cpuMs) {
      cpu = (cpu ?? 0) + (p.cpuMs - last.cpuMs) / 1000;
    }
  }
  return { at: current.at, sampledAt: current.sampledAt, start: previous?.at ?? null, memory: [...memory], cpu };
}

// Keep frequently written samples outside the queue DB so collecting telemetry
// cannot wake the queue watcher. Only the latest sample needs process details.
export async function observeRuntime(repoRoot: string, roots: Parameters<Probe>[0], at: number, probe: Probe, includeHistory: boolean) {
  const idle = { state: 'no-roots', processes: [], sampledAt: at, samples: [] as Point[] };
  const path = join(dirname(getStateDbPath(repoRoot)), 'monitor.sqlite');
  if (assertSafeContainedSpecPath(repoRoot, path) === 'missing' && !roots.length) return idle;
  for (const suffix of ['-wal', '-shm', '-journal']) assertSafeContainedSpecPath(repoRoot, path + suffix);
  const db = new DatabaseSync(path, { timeout: 1000 });
  try {
    db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS samples (
        at INTEGER PRIMARY KEY, point TEXT, snapshot TEXT
      );`);
    db.prepare('DELETE FROM samples WHERE at <= ?').run(at - 24 * hour);
    let result: Snapshot = { state: roots.length ? 'unconfirmed' : 'no-roots', processes: [], sampledAt: at, at };
    if (roots.length) {
      // One atomic reservation per 15s slot, including the foreground reader.
      // Leave enough room for the 6.5s CIM timeout across a slot boundary.
      // An interrupted sampler needs no explicit unlock.
      const boundary = Math.min(Math.floor(at / 15000) * 15000, at - 7000);
      const claimed = db.prepare('INSERT INTO samples(at) SELECT ? WHERE NOT EXISTS (SELECT 1 FROM samples WHERE at >= ?)')
        .run(at, boundary).changes;
      const latest = db.prepare('SELECT snapshot FROM samples WHERE at <= ? AND snapshot IS NOT NULL ORDER BY at DESC LIMIT 1').get(at);
      const previous = latest ? JSON.parse(String(latest['snapshot'])) as Snapshot : undefined;
      if (claimed) {
        result = { ...await probe(roots), at, sampledAt: Date.now() };
        const point = summarize(result, previous);
        db.exec('BEGIN IMMEDIATE');
        db.prepare('UPDATE samples SET snapshot = NULL WHERE at < ? AND snapshot IS NOT NULL').run(at);
        db.prepare('UPDATE samples SET snapshot = ?, point = ? WHERE at = ?')
          .run(JSON.stringify(result), JSON.stringify(point), at);
        db.exec('COMMIT');
      } else if (previous && at - previous.at < 30000) {
        const processes = previous.processes.filter(p => roots.some(r => r.pid === p.rootPid && r.task === p.task && p.born <= at));
        if (processes.length || !previous.processes.length) result = { ...previous, processes };
      }
    }
    const samples = includeHistory
      ? db.prepare('SELECT point FROM samples WHERE at > ? AND at <= ? AND point IS NOT NULL ORDER BY at')
        .all(at - hour, at).map(row => JSON.parse(String(row['point'])) as Point)
      : [];
    return { state: result.state, sampledAt: result.sampledAt, processes: result.processes, samples };
  } finally {
    db.close();
  }
}
