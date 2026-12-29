import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startMonitorSampler } from '../../../vscode-extension/src/monitor/monitor-sampler.js';

let root: string;
let db: string;
beforeEach(() => {
  vi.useFakeTimers();
  root = mkdtempSync(join(tmpdir(), 'monitor-sampler-'));
  mkdirSync(join(root, '.crucible-runtime'));
  db = join(root, '.crucible-runtime', 'crucible.db');
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

it('needs a trusted initialized root, wakes on WAL changes, and stops on disposal', async () => {
  let trusted = false;
  const sample = vi.fn(async () => 'no-roots');
  const sampler = startMonitorSampler(() => trusted ? root : undefined, sample);
  trusted = true;
  await vi.advanceTimersByTimeAsync(15000);
  expect(sample).not.toHaveBeenCalled();
  writeFileSync(db, '');
  await vi.advanceTimersByTimeAsync(60000);
  expect(sample).toHaveBeenCalledTimes(1);
  writeFileSync(db + '-wal', 'active');
  sample.mockResolvedValue('ok');
  await vi.advanceTimersByTimeAsync(30000);
  expect(sample).toHaveBeenCalledTimes(3);
  sampler.dispose();
  await vi.advanceTimersByTimeAsync(30000);
  expect(sample).toHaveBeenCalledTimes(3);
});

it('does not overlap samples, miss activity during a query or stop after a failed call', async () => {
  writeFileSync(db, '');
  let finish!: (state: string) => void;
  const sample = vi.fn(async () => 'ok')
    .mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve; }))
    .mockRejectedValueOnce(new Error('busy'));
  const sampler = startMonitorSampler(() => root, sample);
  await vi.advanceTimersByTimeAsync(30000);
  expect(sample).toHaveBeenCalledTimes(1);
  appendFileSync(db, 'activity');
  finish('no-roots');
  await vi.advanceTimersByTimeAsync(30000);
  expect(sample).toHaveBeenCalledTimes(3);
  sampler.dispose();
});
