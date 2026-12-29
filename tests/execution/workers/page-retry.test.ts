import { expect, it, vi } from 'vitest';
import { pageIndex, runPagedWorker } from '../../../src/execution/workers/domain-pages.js';
import { isolatedTurn } from '../../../src/execution/workers/domain-selection.js';

type Packet = {
  receipt: string;
  pages: { id: number; hash: string }[];
  recovery: string;
  memory: string;
};
type Decision = { action: string; read?: number[]; receipt?: string; edits?: unknown[] };

function exercise(decide: (packet: Packet, attempt: number) => Decision, count = 3, limit = 6000) {
  const files = Array.from({ length: count }, (_, i) => ({ path: i + '.ts', content: 'a'.repeat(3200) }));
  const packets: Packet[] = [];
  const current = vi.fn();
  const turn = isolatedTurn(async ({ prompt }) => {
    const packet: Packet = JSON.parse(prompt.split('\n').at(-1)!);
    packets.push(packet);
    return { observedModel: 'test', parsedJson: {
      receipt: packet.receipt, read: [], edits: [], rationale: 'All contracts hold', memory: 'plan',
      ...decide(packet, packets.length),
    } };
  }, { model: 'test', effort: 'low', worktreePath: '.', prompt: '', timeoutMs: 5000 }, limit);
  const result = runPagedWorker(turn, {}, files, pageIndex(files)!, ['0.ts'], current);
  return { packets, result, current };
}

const noChange = { action: 'NO_CHANGE_NEEDED' };

it('recovers incomplete no-change via explicit reads, including pages clipped by the packet budget', async () => {
  const { result, packets, current } = exercise((packet, attempt) => {
    if (attempt === 1) return { action: 'READ', read: [1] };
    if (!packet.recovery) return noChange;
    expect(packet.memory).toBe('plan');
    const read = JSON.parse(/read=(\[[\d,]+\])/.exec(packet.recovery)![1]!);
    expect(read).toEqual(attempt === 3 ? [0, 2] : [2]);
    return { action: 'READ', read };
  });
  await expect(result).resolves.toMatchObject({ parsedJson: { outcome: 'NO_CHANGE_NEEDED', edits: [] } });
  expect(packets.map(p => p.pages.map(page => page.id))).toEqual([[], [1], [], [0], [], [2]]);
  expect(current).toHaveBeenCalledTimes(6);
});

it('stops repeated omissions and never credits suggestions as inspected content', async () => {
  const { result, packets } = exercise(() => noChange, 68, 12000);
  await expect(result).rejects.toThrow(/incomplete no-change evidence/);
  expect(packets).toHaveLength(2);
  expect(packets[1]!.recovery).toContain('68 pages unread');
  expect(packets[1]!.recovery).toContain(JSON.stringify(Array.from({ length: 64 }, (_, i) => i)));
  expect(packets[1]!.pages).toEqual([]);
});

it('rejects a second incomplete declaration when only a previously seen page was reread', async () => {
  const { result, packets } = exercise((_, n) => n % 2 ? { action: 'READ', read: [0] } : noChange);
  await expect(result).rejects.toThrow(/unread page IDs: 1,2/);
  expect(packets).toHaveLength(4);
});

it('retains the original turn cap across repeated partial reads', async () => {
  const { result, packets } = exercise((_, n) => n % 2 ? { action: 'READ', read: [(n - 1) / 2] } : noChange, 13);
  await expect(result).rejects.toThrow('page turn limit');
  expect(packets).toHaveLength(24);
});

it('cannot discard staged edits using incomplete no-change recovery', async () => {
  const { result, packets } = exercise(({ pages }, n) => {
    if (n === 1) return { action: 'READ', read: [0] };
    if (n === 2) return { action: 'STAGE', edits: [
      { id: 0, hash: pages[0]!.hash, first: 1, last: 1, replacement: 'b' },
    ] };
    return noChange;
  });
  await expect(result).rejects.toThrow('incomplete no-change evidence');
  expect(packets).toHaveLength(3);
});
