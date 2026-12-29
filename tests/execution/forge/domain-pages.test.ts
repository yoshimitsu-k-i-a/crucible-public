import { expect, it } from 'vitest';
import { pageIndex, runPagedWorker } from '../../../src/execution/workers/domain-pages.js';
import { isolatedTurn } from '../../../src/execution/workers/domain-selection.js';

function replay(replacements: string[]) {
  const files = [{ path: 'Head.cs', content: 'class Head {\r\n  string S = @"\r\nplaceholder\r\n";\r\n}\r\n' }];
  const pages = pageIndex(files)!;
  const patch = (first: number, replacement: string) => ({ id: 0, hash: pages[0]!.hash, first, last: first, replacement });
  const recoveries: string[] = [];
  let step = 0;
  const turn = isolatedTurn(async ({ prompt }) => {
    const { receipt, recovery, staged } = JSON.parse(prompt.split('\n').at(-1)!);
    if (recovery) {
      recoveries.push(recovery);
      expect(staged[0][1]).toHaveLength(1);
    }
    const base = { receipt, memory: '', rationale: '', read: [0], edits: [] };
    const parsedJson = ++step === 1 ? { ...base, action: 'READ' }
      : step === 2 ? { ...base, action: 'STAGE', edits: [patch(1, 'class Face {\r\n')] }
      : { ...base, action: 'CHANGED', read: [], edits: [
        patch(3, 'literal\\r\\n\\r\\n\r\n'), patch(5, replacements[step - 3]!),
      ] };
    return { observedModel: 'test', parsedJson };
  }, { worktreePath: '.', prompt: '', model: 'test', effort: 'low', timeoutMs: 5000 });
  return { recoveries, result: runPagedWorker(turn, {}, files, pages, ['Head.cs'], () => {}) };
}

const broken = '}\\r\\n\\r\\npublic class Grid {}\\r\\n';
it('retries only the rejected batch and preserves quoted escapes, comments and prior edits', async () => {
  const valid = '  string B = "\\r\\n\\r\\n"; // \\n\\n\r\n}\r\n';
  const { result, recoveries } = replay([broken, valid]);
  expect(await result).toMatchObject({ parsedJson: { edits: [
    { path: 'Head.cs', content: 'class Face {\r\n  string S = @"\r\nliteral\\r\\n\\r\\n\r\n";\r\n' + valid },
  ] } });
  expect(recoveries).toHaveLength(1);
});

it('stops without a result after two unsuccessful escape repairs', async () => {
  const { result, recoveries } = replay([broken, broken, broken]);
  await expect(result).rejects.toThrow(/escaped line endings/);
  expect(recoveries).toHaveLength(2);
});
