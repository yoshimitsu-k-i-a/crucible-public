import { promotePmSignal } from '../../governance/protocol/protocol-ledger.js';
import type { ProgressEvent } from './drift.js';
import { progressHistory, saveProgress } from './progress.js';
import { randomUUID } from 'node:crypto';
import { SAFE_SLUG_PATTERN } from '../../config.js';
import { assertOrchestratorPayloadClean, sanitizeTextForOrchestrator } from '../../governance/protocol/payload-filter.js';
import { withStateDb, type StateDbHandle, type ProtocolMessageRecord } from '../../infrastructure/database/state-db.js';
import { allowedDirections, decideProductDirection, relatedDirectionTriggers, type ProductDirection, type ProductDirectionInput } from './product-manager.js';

export interface PmDecision extends ProductDirection {
  id: string;
  goalId: string;
  purpose: string;
  workOrderId: string;
  triggerId: string;
  createdAt: string;
  correction?: string;
  evidenceIds: string[];
  source: 'policy' | 'model' | 'fallback';
}

interface GoalCriteria { success: string; avoid: string; pivot: string }
interface Plan { hypothesis: string; expected: string }
interface Goal extends Partial<GoalCriteria> { goalId: string; purpose: string; workOrderIds: string[] }
interface Correction { decisionId: string; text: string }

function clean(value: string) {
  const text = value.trim();
  if (!text || text.length > 1000) throw new Error('PM text must contain 1 to 1000 characters.');
  assertOrchestratorPayloadClean(text, 'PM');
  return text;
}

function append(db: StateDbHandle, kind: 'pm_goal' | 'pm_direction' | 'pm_correction' | 'pm_plan', id: string,
  workOrderId: string, payload: unknown, now: string) {
  const wo = db.getWorkOrder(workOrderId);
  db.upsertProtocolMessage({ id, kind, workOrderId, revision: wo?.revision ?? 1, baselineHash: wo?.baselineHash ?? null,
    headSha: null, status: 'RECORDED', payloadJson: JSON.stringify(payload), createdAt: now, updatedAt: now });
}

function goals(db: StateDbHandle): Goal[] {
  return db.listProtocolMessages({ kind: 'pm_goal' }).map(m => JSON.parse(m.payloadJson) as Goal);
}

export function readPmIntent(db: StateDbHandle, workOrderId: string): GoalCriteria & Plan {
  const goal = goals(db).find(g => g.workOrderIds.includes(workOrderId));
  const latest = db.listProtocolMessages({ kind: 'pm_plan', workOrderId, limit: 1 })[0];
  const plan = latest ? JSON.parse(latest.payloadJson) as Plan : null;
  return { success: goal?.success ?? '', avoid: goal?.avoid ?? '', pivot: goal?.pivot ?? '',
    hypothesis: plan?.hypothesis ?? '', expected: plan?.expected ?? '' };
}

// Protocol reads sort by timestamp then random ID. Keep successive writes ordered even within the same millisecond.
function nextTimestamp(previous?: ProtocolMessageRecord): string {
  return new Date(Math.max(Date.now(), previous ? Date.parse(previous.createdAt) + 1 : 0)).toISOString();
}

export function recordPmPlan(root: string, workOrderId: string, hypothesis: string, expected: string) {
  const plan: Plan = { hypothesis: clean(hypothesis), expected: clean(expected) };
  withStateDb(root, db => db.runInTransaction(() => {
    const wo = db.getWorkOrder(workOrderId);
    if (!wo) throw new Error('Unknown WorkOrder: ' + workOrderId);
    if (wo.status === 'CANCELLED' || wo.status === 'MERGED') throw new Error('Cannot plan a terminal WorkOrder.');
    const previous = db.listProtocolMessages({ kind: 'pm_plan', workOrderId, limit: 1 })[0];
    append(db, 'pm_plan', 'pmp_' + randomUUID(), workOrderId, plan, nextTimestamp(previous));
  }));
}

export function assignPmGoal(root: string, goalId: string, workOrderIds: string[], purpose: string,
  criteria: Partial<GoalCriteria> = {}) {
  if (!SAFE_SLUG_PATTERN.test(goalId) || !workOrderIds.length) throw new Error('Expected a goal slug and WorkOrders.');
  const label = clean(purpose);
  withStateDb(root, db => db.runInTransaction(() => {
    const all = goals(db);
    const members = new Set(workOrderIds);
    for (const existing of all) {
      if (existing.goalId === goalId) {
        if (existing.purpose !== label) throw new Error('Goal purpose cannot be replaced.');
        existing.workOrderIds.forEach(id => members.add(id));
      } else if (existing.workOrderIds.some(id => members.has(id))) throw new Error('WorkOrder already belongs to another goal.');
    }
    const sessions = new Set([...members].map(id => {
      const wo = db.getWorkOrder(id);
      if (!wo) throw new Error('Unknown WorkOrder: ' + id);
      return wo.sessionId ?? db.getOrchestratorItemBySlug(id)?.sourceChatId ?? null;
    }));
    if (sessions.size !== 1) throw new Error('Cannot group WorkOrders across chat sessions.');
    const original = all.find(g => g.goalId === goalId);
    const goal: Goal = { goalId, purpose: label, workOrderIds: [...members] };
    for (const key of ['success', 'avoid', 'pivot'] as const) {
      const value = criteria[key] ?? original?.[key];
      if (value !== undefined) goal[key] = clean(value);
    }
    const previous = db.listProtocolMessages({ kind: 'pm_goal', limit: 1 })[0];
    append(db, 'pm_goal', 'pmg_' + randomUUID(), workOrderIds[0]!, goal, nextTimestamp(previous));
  }));
}

function decisions(db: StateDbHandle): PmDecision[] {
  const corrections = new Map<string, string>();
  for (const m of db.listProtocolMessages({ kind: 'pm_correction' }).reverse()) {
    const c = JSON.parse(m.payloadJson) as Correction;
    corrections.set(c.decisionId, c.text);
  }
  return db.listProtocolMessages({ kind: 'pm_direction' }).map(m => {
    const item = JSON.parse(m.payloadJson) as PmDecision;
    const correction = corrections.get(item.id);
    return correction ? { ...item, correction } : item;
  });
}

export function listPmDecisions(root: string) { return withStateDb(root, decisions); }

export function correctPmDecision(root: string, id: string, reason: string) {
  const text = clean(reason);
  withStateDb(root, db => db.runInTransaction(() => {
    const m = db.getProtocolMessage(id);
    if (m?.kind !== 'pm_direction') throw new Error('Unknown PM decision: ' + id);
    append(db, 'pm_correction', 'pmc_' + randomUUID(), m.workOrderId, { decisionId: id, text }, new Date().toISOString());
  }));
}

function alert(m: ProtocolMessageRecord) {
  const payload = JSON.parse(m.payloadJson) as Record<string, unknown>;
  const findings = Array.isArray(payload['findingsSummary']) ? payload['findingsSummary']
    .flatMap(f => typeof f?.summary === 'string' ? [sanitizeTextForOrchestrator(f.summary).slice(0, 200)] : [])
    .filter(Boolean).slice(0, 3) : [];
  const impact = sanitizeTextForOrchestrator(String(payload['productImpactSummary'] ?? '')).slice(0, 800);
  return { id: m.id, workOrderId: m.workOrderId, category: String(payload['category'] ?? ''),
    summary: [impact, ...findings].filter(Boolean).join(' / ') };
}

/** Record queue recovery evidence without pausing ordinary retries. */
export function recordRecoverySignal(root: string, event: ProgressEvent, recovering = true) {
  return withStateDb(root, db => db.runInTransaction(() => {
    const wo = db.getWorkOrder(event.workOrderId);
    if (!wo || wo.status !== 'ACTIVE') return null;
    const drift = saveProgress(db, wo, event);
    if (!recovering || !drift || db.listProtocolMessages({ kind: 'product_quality_alert', workOrderId: wo.id, status: 'OPEN' }).length) return null;
    const id = 'signal_' + event.id;
    db.upsertProtocolMessage({ id, kind: 'pm_signal', status: 'OPEN', revision: wo.revision, workOrderId: wo.id,
      baselineHash: wo.baselineHash, headSha: null, createdAt: event.at, updatedAt: event.at,
      payloadJson: JSON.stringify({ category: 'non-convergence', productImpactSummary: drift.reason }) });
    return { id, wo };
  }));
}

export type PmAdvisor = (input: ProductDirectionInput, policy: ProductDirection) => Promise<ProductDirection>;

function snapshot(db: StateDbHandle, triggerId: string) {
  const current = db.getProtocolMessage(triggerId);
  if (!current || !['product_quality_alert', 'pm_signal'].includes(current.kind) || current.status !== 'OPEN') return null;
  const wo = db.getWorkOrder(current.workOrderId);
  if (!wo || wo.status === 'CANCELLED' || wo.status === 'MERGED' || current.revision !== wo.revision) return null;
  if (current.kind === 'pm_signal' && (wo.status !== 'ACTIVE' || wo.baselineHash !== current.baselineHash)) return null;
  const group = goals(db).filter(g => g.workOrderIds.includes(wo.id));
  const members = new Set([wo.id, ...group.flatMap(g => g.workOrderIds)]);
  const goalId = group[0]?.goalId ?? 'task:' + wo.id;
  const purpose = group[0]?.purpose ?? sanitizeTextForOrchestrator(wo.purpose);
  const previous = decisions(db).filter(d => members.has(d.workOrderId));
  const existing = previous.find(d => d.triggerId === triggerId);
  // A soft continue stays on its signal. Other directions use the promoted alert only.
  const continued = new Set(previous.filter(d => d.source === 'model' && d.action === 'continue').map(d => d.triggerId));
  const past = [...members].flatMap(workOrderId => [
    ...db.listProtocolMessages({ kind: 'product_quality_alert', workOrderId }),
    ...db.listProtocolMessages({ kind: 'pm_signal', workOrderId }).filter(m => continued.has(m.id)),
  ])
    .filter(m => m.createdAt < current.createdAt && m.status === 'RESOLVED')
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt)).slice(-24);
  const history = [...past, current].map(alert);
  const related = new Set(relatedDirectionTriggers(history));
  const prior = previous.filter(d => related.has(d.triggerId));
  // Different findings can still belong to one stalled task. This counts interventions,
  // without treating generic verdicts as proof of an identical defect across tasks.
  const episode = new Set(related);
  if (history.at(-1)?.category === 'non-convergence') {
    for (const h of history.slice(0, -1)) {
      if (h.workOrderId === wo.id && h.category === 'non-convergence') episode.add(h.id);
    }
  }
  const passed = progressHistory(db, wo.id).filter(e => e.stage === 'review' && e.outcome === 'pass').at(-1)?.at;
  const attempts = new Set<string>();
  for (const d of previous) {
    if (!episode.has(d.triggerId)) continue;
    if (d.action === 'escalate' || (passed && d.createdAt <= passed)) break;
    if (d.source === 'model') attempts.add(d.triggerId);
  }
  const priorDirections = attempts.size;
  const correction = prior.find(d => d.correction)?.correction;
  const summarize = (s: string) => sanitizeTextForOrchestrator(s).slice(0, 500);
  const task = {
    ...readPmIntent(db, wo.id),
    purpose: summarize(wo.purpose),
    acceptanceCriteria: wo.acceptanceCriteria.slice(0, 12).map(summarize),
    nonGoals: wo.nonGoals.slice(0, 8).map(summarize),
    priorRulings: db.listProductRulings().filter(r => r.affectedWorkOrders.some(id => members.has(id)))
      .slice(0, 6).map(r => summarize(r.decisionSummary)),
  };
  const progress = [...members].flatMap(id => progressHistory(db, id))
    .sort((a, b) => a.at.localeCompare(b.at)).slice(-16);
  const soft = current.kind === 'pm_signal';
  const early = soft || String(JSON.parse(current.payloadJson).contractGap).startsWith('PM ');
  const input = { purpose, task, progress, early, history, priorDirections, ...(correction ? { correction } : {}) };
  return { goalId, input, soft, existing, workOrderId: wo.id, revision: wo.revision };
}

/** Never hold SQLite locks while consulting the model. Recheck facts before publishing. */
export async function consultProductManager(root: string, triggerId: string, now: string, advise?: PmAdvisor): Promise<PmDecision | null> {
  const before = withStateDb(root, db => snapshot(db, triggerId));
  if (!before || before.existing) return before?.existing ?? null;
  const policy = decideProductDirection(before.input);
  let direction = policy;
  let source: PmDecision['source'] = 'policy';
  if (advise && (policy.action === 'investigate' || policy.action === 'replan' || policy.action === 'repair_evidence')) {
    try {
      const result = await advise(before.input, policy);
      if (!allowedDirections(before.input, policy).includes(result.action)) throw new Error('Invalid PM action');
      direction = { action: result.action, instruction: clean(result.instruction), reason: clean(result.reason),
        ...(result.hypothesis && result.expected ? { hypothesis: clean(result.hypothesis), expected: clean(result.expected) } : {}) };
      source = 'model';
    } catch { source = 'fallback'; }
  }
  return withStateDb(root, db => db.runInTransaction(() => {
    const latest = snapshot(db, triggerId);
    if (!latest || latest.existing) return latest?.existing ?? null;
    if (JSON.stringify(latest) !== JSON.stringify(before)) throw new Error('PM inputs changed during consultation. Retry triage.');
    let decisionTrigger = triggerId;
    if (before.soft) {
      const signal = db.getProtocolMessage(triggerId)!;
      if (source !== 'model' && policy.action !== 'escalate') {
        source = 'fallback';
        direction = { action: 'continue', reason: 'PMの独立判断を取得できないため、既存の自動復旧条件を維持します。',
          instruction: '既存の再試行上限と人間への照会条件を維持してください。' };
      }
      if (direction.action !== 'continue') decisionTrigger = promotePmSignal(db, signal, now).id;
      db.upsertProtocolMessage({ ...signal, status: 'RESOLVED', updatedAt: now });
    }
    if (direction.hypothesis && direction.expected && direction.action !== 'escalate' && direction.action !== 'investigate') {
      const previous = db.listProtocolMessages({ kind: 'pm_plan', workOrderId: before.workOrderId, limit: 1 })[0];
      append(db, 'pm_plan', 'pmp_' + randomUUID(), before.workOrderId,
        { hypothesis: direction.hypothesis, expected: direction.expected }, nextTimestamp(previous));
    }
    const decision: PmDecision = { ...direction, id: 'pm_' + randomUUID(), goalId: before.goalId,
      purpose: before.input.purpose, workOrderId: before.workOrderId, triggerId: decisionTrigger, createdAt: now,
      evidenceIds: [...before.input.history.map(h => h.id), ...before.input.progress.map(h => 'progress_' + h.id)], source };
    append(db, 'pm_direction', decision.id, decision.workOrderId, decision, now);
    return decision;
  }));
}
