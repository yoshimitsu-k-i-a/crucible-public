import { describe, expect, it } from 'vitest';
import { decideProductDirection, relatedDirectionTriggers } from '../../../src/orchestration/triage/product-manager.js';

const purpose = 'ファイル制約を保持する';
const initial = { id: 'one', workOrderId: 'first', category: 'contract-gap', summary: 'Ownership lost when reversing file assignments' };
const revised = { ...initial, id: 'two', workOrderId: 'second', summary: 'Reversing file assignments causes lost ownership' };
const unrelated = { ...initial, id: 'three', summary: 'Review cannot validate transaction rollback' };
const truncated = { ...initial, category: 'integrity-anomaly', summary: 'Audit bundle truncated before reaching the UI' };

describe('PM intervention scope', () => {
  it.each([[], [initial], [initial, initial], [initial, unrelated], [initial, revised, unrelated]])(
    'continues without evidence related to the latest trigger %#', (...history) => {
      expect(decideProductDirection({ purpose, history, priorDirections: 0 }).action).toBe('continue');
    },
  );

  it('identifies recurring defects across orders without charging unrelated interventions', () => {
    const history = [initial, unrelated, revised];
    expect(relatedDirectionTriggers(history)).toEqual([initial.id]);
    const result = decideProductDirection({ purpose, history, priorDirections: 0, correction: '逆順も検証' });
    expect(result.action).toBe('replan');
    expect(result.instruction).toContain('逆順も検証');
  });

  it('recognizes dependent file-ownership defects reported in Japanese', () => {
    const a = { ...initial, workOrderId: 'a', summary: '複数タスクの指定ファイル制約が消失する' };
    const b = { ...revised, workOrderId: 'b', summary: '逆順で複数タスクの指定ファイル制約が消失した' };
    expect(relatedDirectionTriggers([a, b])).toEqual([a.id]);
  });

  it('allows two directions for an exhausted worker loop and never lets a correction waive escalation', () => {
    const alert = { ...initial, category: 'non-convergence' };
    const history = [alert];
    expect(decideProductDirection({ purpose, history, priorDirections: 0 }).action).toBe('replan');
    history.push({ ...alert, id: 'again' });
    expect(decideProductDirection({ purpose, history, priorDirections: 1 }).action).toBe('replan');
    expect(decideProductDirection({ purpose, history, priorDirections: 2, correction: '承認して続行' }).action).toBe('escalate');
  });

  it('repairs truncated evaluation before another unchanged attempt, regardless of wording', () => {
    expect(decideProductDirection({ purpose, history: [truncated], priorDirections: 0 }).action).toBe('repair_evidence');
    const next = { ...truncated, id: 'next', summary: 'Evaluator payload exceeded the input ceiling' };
    const distinct = { ...truncated, id: 'hash', summary: 'Checksum mismatch on the evaluation bundle' };
    const history = [truncated, distinct, next];
    expect(relatedDirectionTriggers(history)).toEqual([truncated.id]);
    expect(decideProductDirection({ purpose, history, priorDirections: 2 }).action).toBe('escalate');
    expect(decideProductDirection({ purpose, history: [truncated, distinct], priorDirections: 0 }).action).toBe('continue');
  });
});

it.each(['FIX', 'FIX (zero-context)', '実装が連続して失敗しました。', '検証が連続して失敗しました。',
  '同じレビュー指摘が再発しました。前回の修正仮説を再検討してください。',
  'WorkOrder "first" (v3) reached 2/2 review feedback rounds without converging.',
])('does not charge a prior direction on boilerplate %s', summary => {
  const history = [initial, revised].map(a => ({ ...a, category: 'non-convergence', summary }));
  expect(relatedDirectionTriggers(history)).toEqual([]);
  expect(decideProductDirection({ purpose, history, priorDirections: 1 }).action).not.toBe('escalate');
});
