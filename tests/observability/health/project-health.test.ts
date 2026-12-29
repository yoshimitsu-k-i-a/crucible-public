import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { healthScript } from '../../../vscode-extension/src/cockpit/project-health-view.js';
import { runCli } from '../../../src/cli.js';
import { queryProjectHealth } from '../../../src/observability/health/project-health.js';
import { getStateDbPath, withStateDb } from '../../../src/infrastructure/database/state-db.js';

const day = 86400000, now = Date.parse('2026-12-26T12:00:00Z');
let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'crucible-ph-')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));
const read = (at = now) => queryProjectHealth(root, 7, 150, undefined, at);
const encode = (data: unknown) => Buffer.from(JSON.stringify(data)).toString('base64url');
const input = (overrides = {}) => encode({ project: read().project, workOrderId: 'art', candidateSha: 'a'.repeat(40),
  decision: 'accepted', repeatFeedback: null, repeatApproach: null, handoff: null, minutes: null, revision: 0, ...overrides });
const save = (overrides = {}, at = now) => queryProjectHealth(root, 7, 150, input(overrides), at);

it('keeps a first read non-mutating and validates workspace, IDs, period and optional counts before writing', () => {
  expect(read().current).toMatchObject({ count: 0, handoffs: 0, repeatFeedback: { total: null } });
  expect(() => queryProjectHealth(root, 0, 150)).toThrow();
  for (const invalid of [{ project: 'other' }, { candidateSha: 'aaa' }, { workOrderId: '../oops' }, { decision: 'approved' },
    { repeatFeedback: -1 }, { repeatApproach: '0' }, { minutes: 0.5 }, { handoff: true }]) {
    expect(() => save(invalid)).toThrow();
  }
  expect(existsSync(getStateDbPath(root))).toBe(false);
});

it('does not infer approval from a merge or from a supplied AI verdict and excludes missing observations', () => {
  const slug = 'art', at = new Date(now - 100).toISOString();
  const trial = (candidateCommitSha: string) => withStateDb(root, db => db.upsertTrialRecord({
    slug, overallRecommendation: 'APPROVE', mergedCommitSha: 'f'.repeat(40), pendingEvaluators: [],
    payloadJson: JSON.stringify({ slug, candidateCommitSha, canMerge: true, deterministicPassed: true,
      overallRecommendation: 'APPROVE', pendingEvaluators: [], evaluatorResults: [{ status: 'COMPLETED' }] }),
    reportMd: '', createdAt: at, updatedAt: at,
  }));
  trial('a'.repeat(40));
  expect(read().current.count).toBe(0);
  save({ decision: 'rejected', repeatFeedback: 0, handoff: 'missed' });
  trial('b'.repeat(40));
  save({ candidateSha: 'b'.repeat(40), handoff: 'matched', repeatFeedback: 2, minutes: 5 });
  save({ candidateSha: '', aiApproved: true, decision: 'rejected', repeatApproach: 0 });
  const result = save({ workOrderId: 'other', decision: 'pending', handoff: 'matched', minutes: 0 });
  expect(result.current).toEqual({
    count: 4, decided: 3, accepted: 1, aiApproved: 2, aiRejectedByHuman: 1,
    handoffs: 3, matched: 2, repeatFeedback: { count: 2, total: 2 }, repeatApproach: { count: 1, total: 0 },
    minutes: { count: 2, total: 5 },
  });
  expect(result.candidates[0]?.assessment?.decision).toBe('accepted');
  expect(result.assessments.find(r => !r.candidateSha)?.aiApproved).toBeNull();
});

it('pins corrections, moves pending decisions on resolution, and counts only the first adoption per task across windows', () => {
  save({ decision: 'pending' }, now - 15*day);
  save({ revision: 1 }, now - 7*day);
  save({ revision: 2, minutes: 1 });
  expect(() => save({ revision: 2, decision: 'rejected' })).toThrow(/changed/);
  const result = save({ candidateSha: 'b'.repeat(40) });
  expect(result.firstAccepted).toBe(0);
  expect(result.current.accepted).toBe(1);
  expect(result.previous).toMatchObject({ accepted: 1, minutes: { total: 1 } });
  expect(read(now - 1).firstAccepted).toBe(1);
  expect(queryProjectHealth(root, 30, 150, undefined, now)).toMatchObject({ firstAccepted: 1, current: { accepted: 2 } });
});

it('renders known zero, missing data, and the correct denominators while ignoring stale responses', () => {
  const content = { innerHTML: '', addEventListener() {} };
  const receive = new Function('$', 'content', 'dialog', 'status', 'fmt', 'esc', 'stamp', 'money',
    healthScript + '\nreturn receiveHealth;')(() => ({}), content, { addEventListener() {} }, {}, String, String, String, String);
  const data = queryProjectHealth(root, 30, 150, input({ decision: 'rejected', repeatFeedback: 0 }), now);
  receive({ type: 'health', seq: 1, data });
  expect(content.innerHTML).toBe('');
  receive({ type: 'health', seq: 0, data });
  expect(content.innerHTML).toContain('0.0%');
  expect(content.innerHTML).toContain('0 / 1 </small>');
  expect(content.innerHTML).toContain('No matching records');
  expect(content.innerHTML).toContain('Repeated findings</span><b class="space">0</b>');
  expect(content.innerHTML).not.toMatch(/NaN|undefined|Infinity/);
});

it('separates read and write commands and returns a fresh report on save', async () => {
  const execute = async (...args: string[]) => {
    let out = '';
    await runCli(['queue', ...args, '--json', '--repo', root], { writeOut: text => { out += text; } });
    return JSON.parse(out);
  };
  expect((await execute('health', '--assessment', input())).current.count).toBe(0);
  await expect(execute('health-record')).rejects.toThrow();
  expect(await execute('health-record', '--assessment', input())).toMatchObject({ days: 30, current: { accepted: 1 } });
  expect(await execute('health', '--days', '90')).toMatchObject({ days: 90, current: { count: 1 } });
});
