import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../../src/cli.js';

const ledger = vi.hoisted(() => ({
  listPmDecisions: vi.fn(),
  correctPmDecision: vi.fn(),
  assignPmGoal: vi.fn(),
  recordPmPlan: vi.fn(),
}));
vi.mock('../../src/orchestration/triage/product-ledger.js', () => ledger);

async function pm(...args: string[]): Promise<string> {
  let out = '';
  await runCli(['pm', ...args], { env: {}, writeOut: text => { out += text; } });
  return out;
}

describe('PM history and human directions', () => {
  beforeEach(() => { vi.resetAllMocks(); });

  it('describes PM operations without reading project data', async () => {
    const usage = await pm('--help');
    expect(usage).toContain('pm goal');
    expect(usage).toContain('pm correct');
    expect(usage).toContain('pm plan');
    expect(ledger.listPmDecisions).not.toHaveBeenCalled();
  });

  it('shows the original direction and correction together in text and JSON', async () => {
    const record = {
      id: 'pm-1', goalId: 'audit', purpose: 'Review full diff', workOrderId: 'alpha',
      source: 'policy', evidenceIds: ['event-1', 'event-2'],
      triggerId: 'event-1', action: 'repair_evidence', reason: 'Truncated diff',
      instruction: 'Split evidence', correction: 'Keep the joint check', createdAt: '2026-12-27T15:30:00Z',
    };
    ledger.listPmDecisions.mockReturnValue([record]);
    const output = await pm();
    for (const value of Object.values(record).flat()) expect(output).toContain(value);
    expect(JSON.parse(await pm('list', '--json'))).toEqual([record]);
  });

  it('groups tasks and records corrections by decision ID', async () => {
    await pm('goal', 'audit', '--tasks', 'alpha, beta', '--purpose=Check both domains');
    expect(ledger.assignPmGoal).toHaveBeenCalledWith(expect.any(String), 'audit', ['alpha', 'beta'], 'Check both domains', {});
    await pm('correct', 'pm-1', '--reason', 'Review both together');
    expect(ledger.correctPmDecision).toHaveBeenCalledWith(expect.any(String), 'pm-1', 'Review both together');
  });

  it('forwards goal boundaries and a planned outcome to the project ledger', async () => {
    const criteria = { success: 'All paths reviewed', avoid: 'No unrelated refactor', pivot: 'Input clipped' };
    await pm('goal', 'audit', '--tasks', 'alpha', '--purpose', 'Review coverage',
      '--success', criteria.success, '--avoid=' + criteria.avoid, '--pivot', criteria.pivot);
    expect(ledger.assignPmGoal).toHaveBeenCalledWith(expect.any(String), 'audit', ['alpha'], 'Review coverage', criteria);
    const report = await pm('plan', 'alpha', '--hypothesis=Bundle too large', '--expect', 'All paths visible', '--json');
    expect(ledger.recordPmPlan).toHaveBeenCalledWith(expect.any(String), 'alpha', 'Bundle too large', 'All paths visible');
    expect(JSON.parse(report)).toEqual({ workOrderId: 'alpha', hypothesis: 'Bundle too large', expected: 'All paths visible' });
  });

  it.each(['CRUCIBLE_CHAT_SESSION_ID', 'CRUCIBLE_CHAT_ID'])('protects project-wide decisions from chat callers (%s)', async key => {
    const env = { [key]: 'other-chat' };
    await expect(runCli(['pm'], { env })).rejects.toThrow(/chat session/);
    await expect(runCli(['pm', 'correct', 'pm-1', '--reason', 'stop'], { env })).rejects.toThrow(/chat session/);
    expect(ledger.listPmDecisions).not.toHaveBeenCalled();
    expect(ledger.correctPmDecision).not.toHaveBeenCalled();
  });

  it.each([
    ['correct', 'pm-1', '--reason', '--json'],
    ['correct', '--reason', 'missing ID'],
    ['goal', 'audit', '--tasks', 'alpha,', '--purpose', 'Check coverage'],
    ['goal', 'audit', '--tasks', 'alpha,beta'],
    ['goal', 'audit', '--tasks', 'alpha', '--purpose', 'Review', '--pivot'],
    ['plan', 'alpha', '--hypothesis', 'Missing context'],
    ['plan', 'alpha', '--expect', 'Review passes'],
  ])('rejects malformed input before writing (%s %s)', async (...args) => {
    await expect(pm(...args)).rejects.toThrow(/pm /);
    expect(ledger.assignPmGoal).not.toHaveBeenCalled();
    expect(ledger.recordPmPlan).not.toHaveBeenCalled();
    expect(ledger.correctPmDecision).not.toHaveBeenCalled();
  });
});
