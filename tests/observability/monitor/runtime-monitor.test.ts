import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { loadConfig } from '../../../src/config.js';
import { monitorSeries, ownedProcesses, queryRuntimeMonitor, sampleRuntimeMonitor } from '../../../src/observability/monitor/runtime-monitor.js';
import { withStateDb } from '../../../src/infrastructure/database/state-db.js';
import { withVerifyLock } from '../../../src/execution/worktree/worktree-locks.js';

it('attributes nested children once and rejects reused, unrelated and ambiguous roots', () => {
  const p = (pid: number, parent: number, born: number) => ({ pid, parent, born, name: 'node', cpuMs: 1, bytes: 10 });
  const rows = [p(1,0,10), p(2,1,20), p(3,2,30), p(4,1,5), p(5,0,45), p(6,0,3)];
  const roots = [{ task: 'a', pid: 1, start: 11 }, { task: 'b', pid: 2, start: 21 }, { task: 'c', pid: 5, start: 40 }];
  expect(ownedProcesses(rows, roots).map(p => [p.pid, p.task])).toEqual([[1,'a'], [2,'b'], [3,'b']]);
  expect(ownedProcesses(rows, [roots[0]!, { task: 'shared', pid: 1, start: 12 }])).toEqual([]);
});

it('shares one OS probe across windows, retains history after idle and expires it after 24 hours', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crucible-sampling-'));
  const start = Date.parse('2026-12-26T00:00:00Z');
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
  const probe = vi.fn(async () => ({
    state: 'ok',
    processes: [1, 2].map(pid => ({
      pid, parent: pid - 1, rootPid: 1, born: start - 100, task: 'unit', name: 'node.exe',
      bytes: pid * 1048576, cpuMs: Date.now() - start,
    })),
  }));
  const path = join(repo, '.crucible-runtime', 'monitor.sqlite');
  try {
    expect(await sampleRuntimeMonitor(repo, probe)).toEqual({ state: 'no-roots' });
    expect(existsSync(join(repo, '.crucible-runtime'))).toBe(false);
    withStateDb(repo, db => {
      db.insertExecutionSpan({
        spanId: 'env', workOrderId: 'unit', chatSessionId: null, parentSpanId: null, revision: 1,
        actor: 'A', stage: 'environment', status: 'RUNNING', startedAt: new Date(start - 10).toISOString(),
        endedAt: null, durationMs: null, inputTokens: 0, cachedTokens: 0, outputTokens: 0, costJpy: 0,
        attemptNo: 1, model: null, detailSummary: null,
      });
      db.setCache('span_pid:env', 'pid:1');
    });
    await Promise.all([sampleRuntimeMonitor(repo, probe), sampleRuntimeMonitor(repo, probe)]);
    expect(probe).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(start + 15000);
    await sampleRuntimeMonitor(repo, probe);
    const report = await queryRuntimeMonitor(repo, loadConfig(repo), probe);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(report.samples).toMatchObject([
      { memory: [['node.exe', 3]], cpu: null },
      { memory: [['node.exe', 3]], cpu: 30, start },
    ]);
    clock.mockReturnValue(start + 90000);
    await sampleRuntimeMonitor(repo, probe);
    withStateDb(repo, db => db.deleteCache('span_pid:env'));
    const idle = await queryRuntimeMonitor(repo, loadConfig(repo), probe);
    expect(idle.state).toBe('no-roots');
    expect(idle.samples).toHaveLength(3);
    expect(idle.samples.at(-1)?.cpu).toBeNull();
    clock.mockReturnValue(start + 3600000);
    expect((await queryRuntimeMonitor(repo, loadConfig(repo), probe)).samples).toHaveLength(2);
    clock.mockReturnValue(start + 86400000 + 15000);
    await sampleRuntimeMonitor(repo, probe);
    expect(probe).toHaveBeenCalledTimes(3);
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      expect(db.prepare('SELECT at FROM samples').all()).toEqual([{ at: start + 90000 }]);
    } finally { db.close(); }
  } finally {
    clock.mockRestore();
    rmSync(repo, { recursive: true, force: true });
  }
});

it('clips sessions to 60 consecutive one-minute intervals across midnight', () => {
  const until = Date.parse('2026-12-26T00:20:30Z');
  const bins = monitorSeries([], [{
    id: 's', slug: 'unit', itemId: 'item', lane: 'impl', status: 'COMPLETED',
    claimedScopes: [], workerRef: null, note: null,
    startedAt: '2026-12-25T23:19:00Z', endedAt: '2026-12-25T23:21:00Z',
  }], until);
  expect(bins).toHaveLength(60);
  expect(bins[0]).toMatchObject({ at: Date.parse('2026-12-25T23:20:30Z'), impl: 0.5 });
  expect(bins.slice(1).every((b, i) => b.at - bins[i]!.at === 60000 && b.impl === 0)).toBe(true);
  expect(bins.at(-1)?.at).toBe(until - 60000);
});

it('tracks lock contention, uses one hour of sessions and charges 24 hours of completed parent usage once', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crucible-monitor-'));
  try {
    const now = Date.now();
    const at = (ms: number) => new Date(now - ms).toISOString();
    withStateDb(repo, db => {
      db.upsertOrchestratorItem({ id: 'item', slug: 'unit', title: 'test', requestText: '', sourceChatId: null, complexity: 'standard',
        stage: 'IMPLEMENTING', scopeGlobs: [], dependsOn: [], gatePolicy: { designApproval: 'auto', mergeApproval: 'auto' },
        priority: 0, activeSessionId: null, specPath: null, blockedReason: null, createdAt: at(24 * 3600000), updatedAt: at(0) });
      const session = { slug: 'unit', itemId: 'item', claimedScopes: [], workerRef: null, note: null };
      db.upsertOrchestratorSession({ ...session, id: 's', lane: 'impl', status: 'RUNNING', startedAt: at(70 * 60000), endedAt: null });
      for (const minutes of [45, 75]) db.upsertOrchestratorSession({
        ...session, id: 'review-' + minutes, lane: 'review', status: 'COMPLETED',
        startedAt: at((minutes + 1) * 60000), endedAt: at(minutes * 60000),
      });
      for (const [id, age] of [['parent', 0], ['child', 0], ['earlier', 23 * 3600000]] as const) db.insertExecutionSpan({
        spanId: id, workOrderId: 'unit', chatSessionId: null, parentSpanId: id === 'child' ? 'parent' : null,
        revision: 1, actor: 'A', stage: 'run', status: 'PASSED', startedAt: at(age + 110000), endedAt: at(age + 20000),
        durationMs: 90000, inputTokens: 1000, cachedTokens: 2000, outputTokens: 3000, costJpy: 0, attemptNo: 1, model: 'sample', detailSummary: null,
      });
    });
    const env = { CRUCIBLE_VERIFY_LOCK: '1' };
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    let ready!: () => void;
    const acquired = new Promise<void>(resolve => { ready = resolve; });
    const first = withVerifyLock(repo, async () => { ready(); await blocked; }, { env });
    await acquired;
    await withVerifyLock(repo, async () => 1, { env, observation: { slug: 'unit', spanId: 'parent' }, onWait: release, timeoutMs: 3000 });
    await first;
    const config = loadConfig(repo);
    config.cost = { modelRates: { sample: { inputPer1M: 1, cachedInputPer1M: 2, outputPer1M: 3 } } };
    const report = await queryRuntimeMonitor(repo, config);
    expect(report.waits).toMatchObject([{ task: 'unit', state: 'ended', lock: 'verify.lock' }]);
    expect(report.models).toEqual([{ model: 'sample', input: 2000, cache: 4000, output: 6000, usd: 0.028 }]);
    expect(report.sessions.map(s => s.id).sort()).toEqual(['review-45', 's']);
    expect(report.bins.reduce((sum,b) => sum + b.review, 0)).toBeCloseTo(1);
    expect(report.bins.every(b => b.impl === 1)).toBe(true);
    expect(report.bins.reduce((sum,b) => sum+b.ai,0)).toBeCloseTo(90);
    expect(report.state).toBe('no-roots');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
