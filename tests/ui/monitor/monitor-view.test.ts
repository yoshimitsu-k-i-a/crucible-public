import { expect, it } from 'vitest';
import { monitorSeries } from '../../../src/observability/monitor/runtime-monitor.js';
import { monitorScript } from '../../../vscode-extension/src/monitor/monitor-view.js';

function monitor() {
  const content = { innerHTML: '', querySelectorAll: () => [], addEventListener() {} };
  const time = (ms: number) => new Date(ms).toISOString().slice(11, 19);
  const receive = new Function('$', 'content', 'status', 'time', 'fmt', 'esc', 'color',
    monitorScript + '\nreturn receiveMonitor;')(() => ({}), content, {}, time, String, String, String);
  return (seconds: number, mib: number | null, samples?: unknown[]) => {
    const until = Date.parse('2026-01-01T00:10:30Z') + seconds * 1000;
    receive({
      until, sampledAt: until + 2000, bins: monitorSeries([], [], until), samples,
      tasks: [], sessions: [], models: [], waits: [], history: [],
      state: mib === null ? 'unavailable' : 'ok',
      processes: mib === null ? [] : [{ pid: 10, born: 1, name: 'node.exe', bytes: mib * 2 ** 20, cpuMs: seconds * 100 }],
    });
    const charts = content.innerHTML.split('class="mon-chart"').slice(1).map(s => s.split('</section>')[0]!);
    const dots = [...content.innerHTML.matchAll(/<circle\b[^>]*\bcx="([^"]+)"[^>]*>\s*<title>([^<]+)<\/title>/g)];
    const series = (name: string) => dots.filter(m => m[2]!.startsWith(name + ' ')).map(m => Number(m[1]));
    const memory = [...content.innerHTML.matchAll(/<title>node\.exe [^<]*?([\d.]+) MiB<\/title>/g)].map(m => Number(m[1]));
    return { charts, series, memory };
  };
}

it('shares the hour across midnight and plots the first OS observation at the newest minute', () => {
  const { charts, series, memory } = monitor()(0, 42);
  expect(charts).toHaveLength(3);
  for (const chart of charts) {
    const axis = chart.slice(chart.indexOf('</svg>'));
    expect(axis).toMatch(/23:10:30.*00:10:30/);
  }
  const minutes = series('AI stages');
  expect(new Set(minutes).size).toBe(60);
  expect(series('Implementation')).toEqual(minutes);
  expect(series('node.exe')).toEqual(minutes.slice(-1));
  expect(memory).toEqual([42]);
  expect(series('CPU delta')).toHaveLength(0);
});

it('keeps the last successful value in a minute, leaves gaps and expires old samples', () => {
  const sample = monitor();
  sample(0, 42);
  expect(sample(15, 50).series('CPU delta')).toHaveLength(1);
  expect(sample(30, null).memory).toEqual([50]);
  const gap = sample(150, 81);
  expect(gap.memory).toEqual([50, 81]);
  expect(gap.charts[1]!.match(/<polyline\b/g)).toHaveLength(2);
  expect(sample(3590, 22).memory).toEqual([50, 81, 22]);
  expect(sample(3650, 23).memory).toEqual([81, 22, 23]);
});

it('loads persisted readings on first open, preserves gaps and replaces reports without double counting CPU', () => {
  const until = Date.parse('2026-01-01T00:10:30Z');
  const reading = (ago: number, mib: number) => {
    const at = until - ago * 1000;
    return { at, sampledAt: at, start: at - 15000, memory: [['node.exe', mib]], cpu: 3 };
  };
  const history = [reading(3600, 14), reading(140, 41), reading(130, 42), reading(0, 50)];
  const sample = monitor();
  const first = sample(0, null, history);
  expect(first.memory).toEqual([42, 50]);
  expect(first.charts[1]).toContain('Background sampling');
  expect(first.charts[1]).toContain('retained for 24 hours');
  expect(first.charts[1]).toContain('Last sample 00:10:30');
  expect(first.charts[1]).toContain('Sampled 2 / 60 min');
  expect(first.charts[1]).toContain('Could not collect OS data');
  expect(sample(0, 50, history).charts[0]).toBe(first.charts[0]);
  expect(sample(0, null, []).memory).toEqual([]);
});

it('keeps visible-only sampling separate for legacy CLI responses', () => {
  const sample = monitor();
  const memoryNote = (seconds: number, value: number | null) => sample(seconds, value).charts[1]!;
  expect(memoryNote(0, null)).toContain('Last sample —');
  expect(memoryNote(15, 50)).toContain('Sampling only while the monitor is open');
  const paused = memoryNote(150, null);
  expect(paused).toContain('Could not collect OS data');
  expect(paused).toContain('Last sample 00:10:47');
  expect(paused).toContain('Sampled 1 / 60 min');
  expect(memoryNote(3800, null)).toContain('Last sample —');
});

it('keeps the empty axis and aligns every memory point after an hour of readings', () => {
  const sample = monitor();
  const empty = sample(0, null);
  expect(empty.memory).toEqual([]);
  expect(empty.charts[1]).toMatch(/23:10:30.*00:10:30/);
  for (let minute = 1; minute < 60; minute++) sample(minute * 60, minute);
  const full = sample(3600, 60);
  expect(full.series('node.exe')).toEqual(full.series('Implementation'));
  expect(full.memory).toHaveLength(60);
  expect(full.series('CPU delta')).toHaveLength(0);
});
