import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { SAFE_SLUG_PATTERN } from '../../config.js';
import { projectHealthAiApproved, projectHealthHistory } from './project-health-history.js';
import { getStateDbPath, withStateDb, type ProjectAssessment, type StateDbHandle } from '../../infrastructure/database/state-db.js';

type AssessmentInput = Omit<ProjectAssessment, 'aiApproved' | 'decidedAt'>;
const projectKey = (root: string) => createHash('sha256').update(resolve(root)).digest('hex');
const key = (row: Pick<ProjectAssessment, 'workOrderId' | 'candidateSha'>) => row.workOrderId + ':' + row.candidateSha;

function optionalCount(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 999999) {
    throw new Error('Expected a nonnegative whole number or null');
  }
  return value;
}

// The webview supplies only the human observations. Time, project and AI verdict are host-owned.
function parseInput(encoded: string, project: string): AssessmentInput {
  if (!/^[a-zA-Z0-9_-]{1,2048}$/.test(encoded)) throw new Error('Invalid assessment');
  const input: unknown = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  if (!input || typeof input !== 'object') throw new Error('Invalid assessment');
  const data = input as Record<string, unknown>;
  const { workOrderId, candidateSha, decision, handoff, revision } = data;
  if (data['project'] !== project) throw new Error('Project changed. Refresh before saving.');
  if (typeof workOrderId !== 'string' || workOrderId.length > 200 || !SAFE_SLUG_PATTERN.test(workOrderId)
    || typeof candidateSha !== 'string' || (candidateSha && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(candidateSha))
    || (decision !== 'accepted' && decision !== 'rejected' && decision !== 'pending')
    || (handoff !== null && handoff !== 'matched' && handoff !== 'missed')
    || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) throw new Error('Invalid assessment fields');
  return { workOrderId, candidateSha, revision, decision, handoff, minutes: optionalCount(data['minutes']),
    repeatFeedback: optionalCount(data['repeatFeedback']), repeatApproach: optionalCount(data['repeatApproach']) };
}

function saveAssessment(db: StateDbHandle, input: AssessmentInput, prior: ProjectAssessment | undefined, now: number) {
  if ((prior?.revision ?? 0) !== input.revision) throw new Error('Assessment changed. Refresh before editing.');
  // A correction does not move the original outcome into a new reporting period.
  const keep = prior && !(prior.decision === 'pending' && input.decision !== 'pending');
  const decidedAt = keep ? prior.decidedAt : new Date(now).toISOString();
  const aiApproved = keep ? prior.aiApproved : input.candidateSha
    ? projectHealthAiApproved(db, input.workOrderId, input.candidateSha, decidedAt) : null;
  const saved = { ...input, decidedAt, aiApproved, revision: input.revision + 1 };
  db.saveProjectAssessment(saved);
  return saved;
}

function summarize(rows: ProjectAssessment[]) {
  const decided = rows.filter(row => row.decision !== 'pending');
  const approved = decided.filter(row => row.aiApproved === true);
  function sum(field: 'repeatFeedback' | 'repeatApproach' | 'minutes') {
    const values = rows.map(row => row[field]).filter(n => n !== null);
    return { count: values.length, total: values.length ? values.reduce((a, b) => a + b, 0) : null };
  }
  return {
    count: rows.length, decided: decided.length, accepted: decided.filter(row => row.decision === 'accepted').length,
    aiApproved: approved.length, aiRejectedByHuman: approved.filter(row => row.decision === 'rejected').length,
    handoffs: rows.filter(row => row.handoff !== null).length, matched: rows.filter(row => row.handoff === 'matched').length,
    repeatFeedback: sum('repeatFeedback'), repeatApproach: sum('repeatApproach'), minutes: sum('minutes'),
  };
}

export function queryProjectHealth(root: string, days: number, rate: number, encoded?: string, now = Date.now()) {
  if (![7, 30, 90].includes(days)) throw new RangeError('Expected 7, 30 or 90 days');
  const project = projectKey(root);
  const input = encoded === undefined ? undefined : parseInput(encoded, project);
  const interval = days * 86400000;
  const range = { from: now + 1 - interval, until: now + 1 };
  const report = (db?: StateDbHandle) => {
    const records = new Map((db?.listProjectAssessments() ?? []).map(row => [key(row), row]));
    if (input && db) records.set(key(input), saveAssessment(db, input, records.get(key(input)), now));
    const sorted = [...records.values()].sort((a, b) => b.decidedAt.localeCompare(a.decidedAt));
    const inRange = (row: ProjectAssessment, end: number) => {
      const t = Date.parse(row.decidedAt);
      return t >= end - interval && t < end;
    };
    const current = sorted.filter(row => inRange(row, range.until));
    // Cost is cumulative for a task, so count only its first accepted version, even across windows.
    const first = new Map<string, ProjectAssessment>();
    for (const row of sorted) if (row.decision === 'accepted') first.set(row.workOrderId, row);
    const accepted = [...first.values()].filter(row => inRange(row, range.until));
    const history = db ? projectHealthHistory(db, range, accepted, rate) : {
      candidates: [], total: 0, approved: 0, interventions: { count: 0, pending: 0, medianWaitMs: null },
      delivery: { timed: 0, medianMs: null, priced: 0, usd: null, partial: 0 },
    };
    return {
      project, days, ...range, generated: now, current: summarize(current),
      previous: summarize(sorted.filter(row => inRange(row, range.from))),
      assessments: current.slice(0, 200), firstAccepted: accepted.length, ...history,
      candidates: history.candidates.map(c => ({ ...c, assessment: records.get(key(c)) ?? null })),
    };
  };
  if (!input && !existsSync(getStateDbPath(root))) return report();
  return withStateDb(root, db => db.runInTransaction(() => report(db)), { readonly: !input });
}
