// @crucible-layer unit
import { it, expect } from 'vitest';
import { detectDrift, type ProgressEvent } from '../../../src/orchestration/triage/drift.js';

const event = (id: string, summary: string, stage: ProgressEvent['stage'] = 'review'): ProgressEvent =>
  ({ id, workOrderId: 'a', at: new Date(Number(id)).toISOString(), stage, summary, outcome: stage === 'plan' ? 'pending' : 'fail' });

it('distinguishes a repeated finding from a new finding without carrying failures across success or tasks', () => {
  const a = event('1', 'ownership');
  const b = event('2', 'ordering');
  expect(detectDrift([a, a])).toBeNull();
  expect(detectDrift([a, { ...b, workOrderId: 'b' }])).toBeNull();
  expect(detectDrift([a, { ...b, outcome: 'pass' }, event('3', 'ordering')])).toBeNull();
  expect(detectDrift([a, b])?.signal).toBe('chain');
  expect(detectDrift([a, { ...b, summary: a.summary }])?.signal).toBe('repeat');
});

it('spots a reversal but not three identical plans', () => {
  const plans = ['A', 'B', 'A'].map((s, i) => event(String(i), s, 'plan'));
  expect(detectDrift(plans)?.signal).toBe('reversal');
  expect(detectDrift(plans.map(p => ({ ...p, summary: 'A' })))).toBeNull();
});

it.each(['FIX', ' FIX (zero-context) ', 'Zero-context review: FIX', 'CHANGES_REQUESTED', '要修正', ''])(
  'reports insufficient evidence for a bare verdict %s even when labels match', summary => {
    const a = event('1', summary);
    const b = event('2', summary);
    expect(detectDrift([a, b])?.signal).toBe('insufficient');
    expect(detectDrift([{ ...a, summary: 'Fix missing input validation' }, b])?.signal).toBe('insufficient');
    expect(detectDrift([a, { ...b, summary: 'Missing input validation' }])?.signal).toBe('insufficient');
  },
);
