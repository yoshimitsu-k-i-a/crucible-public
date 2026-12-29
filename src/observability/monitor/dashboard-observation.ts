import { isSubSpanStage, verifiedImplementations } from '../telemetry/execution-telemetry.js';
import {
  withStateDb, type ExecutionSpanRecord, type ExecutionStage, type IntegrationBatchRecord,
  type OrchestratorItemRecord, type ProtocolMessageRecord, type TaskEventRecord, type WorkOrderRecord,
} from '../../infrastructure/database/state-db.js';

type Span = Pick<ExecutionSpanRecord, 'spanId' | 'workOrderId' | 'parentSpanId' | 'stage' | 'status' | 'startedAt' | 'endedAt'>
  & Partial<Pick<ExecutionSpanRecord, 'chatSessionId' | 'detailSummary' | 'outputTokens' | 'costJpy' | 'inputTokens'>>;
type Message = Pick<ProtocolMessageRecord, 'id' | 'workOrderId' | 'kind' | 'createdAt' | 'status'> & { payloadJson?: string };
function messageSource(m: Message): string {
  if (m.kind === 'product_quality_alert' && m.payloadJson) {
    try {
      const p = JSON.parse(m.payloadJson);
      if (p?.integrationBatchId && p.batchPhase === 'verify' && typeof p.verificationSpanId === 'string' && p.verificationSpanId) {
        return 'integration_verify_alert';
      }
      if (p?.integrationBatchId && p.batchPhase === 'review') return 'product_review_alert';
    } catch { /* Legacy alerts without structured evidence remain unclassified. */ }
  }
  return m.kind;
}
interface Sources {
  items: (Pick<OrchestratorItemRecord, 'slug' | 'stage' | 'createdAt'> & Partial<Pick<OrchestratorItemRecord, 'sourceChatId' | 'blockedReason' | 'dependsOn'>>)[];
  orders: (Pick<WorkOrderRecord, 'id' | 'status'> & Partial<Pick<WorkOrderRecord, 'sessionId' | 'createdAt'>>)[];
  batches: (Pick<IntegrationBatchRecord, 'chatWorktreeSlug' | 'stagedSlugs' | 'status'> & Partial<Pick<IntegrationBatchRecord, 'chatSessionId' | 'createdAt' | 'updatedAt'>>)[];
  spans: Span[];
  earlierSpans?: Span[];
  performanceSpans?: Span[];
  messages: Message[];
  openDecisions?: Message[];
  events: TaskEventRecord[];
  firstRetained?: TaskEventRecord | null;
  dispatches?: { id: string; slug: string; startedAt: string }[];
}
type Batch = Sources['batches'][number];

export interface ObservationWindow {
  fromMs: number;
  untilMs: number;
  taskId?: string;
  chatIds?: readonly string[];
}

const nodes = ['E', 'PdM', 'O', 'R', 'A', 'M', 'Q', 'T', 'product', 'merge'] as const;
type Node = typeof nodes[number];
const stageNode: Partial<Record<ExecutionStage, Node>> = {
  environment: 'E', coord_turn: 'O', coord_inspect: 'R', scout: 'R', run: 'A', run_fix: 'A', run_review_fix: 'A',
  verify_unit: 'M', review_diff: 'Q', verify_integration: 'T', e2e: 'T', review_product: 'product', merge: 'merge',
};

function spanRole(span: Span): Node | undefined {
  return span.stage === 'coord_turn' && span.detailSummary === 'PM consultation' ? 'PdM' : stageNode[span.stage];
}

// A missing source is different from zero records in an observed channel.
const channels = {
  request: ['O', 'H', 'human_decision_request'], answer: ['H', 'O', 'human_decision'],
  scope: ['A', 'O', 'scope_escalation'], submission: ['A', 'Q', 'review_submission'],
  feedback: ['Q', 'A', 'code_review_feedback'], rework: ['Q', 'A', 'blind_fix_started'],
  quality: ['quality', 'O', 'product_quality_alert'],
  investigation: ['O', 'R', null], report: ['R', 'O', null], dispatch: ['O', 'A', 'impl_claim'],
  verify: ['A', 'M', 'forge_verify_requested'], verifyReturn: ['M', 'A', 'forge_fix_requested'], audit: ['M', 'Q', null],
  integration: ['Q', 'T', null], integrationFailure: ['T', 'O', 'integration_verify_alert'],
  productFailure: ['product', 'O', 'product_review_alert'],
  mergeReport: ['merge', 'O', 'integration_outcome'],
  productAudit: ['T', 'product', null], promote: ['product', 'merge', null],
} as const;

function counters() {
  return { passed: 0, failed: 0, blocked: 0, halted: 0, running: 0, elapsedMs: 0, failureRate: null as number | null };
}

// The reference population includes finished tasks. Select by completion time
// and keep the full duration, even when the attempt began before the window.
function stageTimings(spans: Span[], { fromMs, untilMs }: ObservationWindow) {
  const durations = new Map<ExecutionStage, number[]>();
  const seen = new Set<string>();
  for (const span of spans) {
    if (span.status !== 'PASSED' || span.endedAt === null || span.parentSpanId !== null ||
        !Object.hasOwn(stageNode, span.stage) || !span.spanId || seen.has(span.spanId)) continue;
    const start = Date.parse(span.startedAt), end = Date.parse(span.endedAt);
    if (!(end >= fromMs && end < untilMs && start < end)) continue;
    seen.add(span.spanId);
    const values = durations.get(span.stage) ?? [];
    values.push(end - start);
    durations.set(span.stage, values);
  }
  const result: Partial<Record<ExecutionStage, { samples: number; medianMs: number }>> = {};
  for (const [stage, values] of durations) {
    values.sort((a, b) => a - b);
    const samples = values.length, mid = Math.floor(samples / 2);
    const medianMs = samples % 2 ? values[mid]! : (values[mid - 1]! + values[mid]!) / 2;
    result[stage] = { samples, medianMs };
  }
  return result;
}

function activeTasks(data: Pick<Sources, 'items' | 'orders' | 'batches'>) {
  const ids = new Set<string>();
  const integration = new Map<string, Batch>();
  const cancelled = new Set<string>();
  const terminal = new Set<string>();
  const activeSince = new Map<string, number>();
  for (const item of data.items) {
    if (item.stage === 'DISCARDED') cancelled.add(item.slug);
    if (item.stage === 'MERGED' || item.stage === 'DISCARDED') terminal.add(item.slug);
    else {
      ids.add(item.slug);
      activeSince.set(item.slug, Math.max(activeSince.get(item.slug) ?? -Infinity, Date.parse(item.createdAt)));
    }
  }
  const reused = new Map([...activeSince].filter(([id]) => terminal.has(id)));
  for (const id of activeSince.keys()) terminal.delete(id);
  for (const order of data.orders) {
    if (order.status === 'CANCELLED') cancelled.add(order.id);
    if (order.status === 'MERGED' || order.status === 'CANCELLED') terminal.add(order.id);
    else ids.add(order.id);
  }
  for (const batch of data.batches) {
    terminal.add(batch.chatWorktreeSlug); // shared verification has no unique task owner
    if (batch.status !== 'PROMOTED' && batch.status !== 'DISCARDED') {
      for (const id of batch.stagedSlugs) {
        ids.add(id);
        // A merge into staging is not the end of shared verification.
        if (batch.status !== 'FAILED' && !cancelled.has(id) && !activeSince.has(id)) {
          terminal.delete(id);
          const previous = integration.get(id);
          if (!previous || (previous.createdAt ?? '') <= (batch.createdAt ?? '')) integration.set(id, batch);
        }
      }
    }
  }
  for (const id of [...terminal, 'repo-main', 'workspace']) ids.delete(id);
  return { ids, reused, integration };
}

// A chat worktree can be used by multiple consecutive integration batches.
function sharedBatch(batches: Batch[], span: Span, start: number) {
  if (!['verify_integration', 'e2e', 'review_product', 'merge'].includes(span.stage)) return;
  return batches.filter(b => b.chatWorktreeSlug === span.workOrderId &&
    (!b.createdAt || Date.parse(b.createdAt) <= start) &&
    (!b.updatedAt || !['PROMOTED','DISCARDED'].includes(b.status) || start <= Date.parse(b.updatedAt)))
    .sort((a,b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''))[0];
}

// Sum parent attempts across the whole active task, keeping shared work separate.
// The historical query can also include attempts crossing the left boundary.
function cumulativeDurations(data: Sources, ids: Set<string>, integration: Map<string, Batch>,
  liveChats: Set<string>, inspections: Span[], untilMs: number) {
  const since = new Map<string, number>();
  for (const item of data.items) {
    if (ids.has(item.slug) && !liveChats.has(item.slug)) {
      since.set(item.slug, Math.max(since.get(item.slug) ?? -Infinity, Date.parse(item.createdAt)));
    }
  }
  const totals = new Map<string, number>();
  const shared = new Map<Batch, { members: string[]; elapsedMs: number | null }>();
  for (const id of ids) {
    const batch = integration.get(id);
    if (!batch) continue;
    const group = shared.get(batch);
    if (group) group.members.push(id);
    else shared.set(batch, { members: [id], elapsedMs: null });
  }
  const seen = new Set<string>();
  for (const span of data.spans.concat(data.earlierSpans ?? [])) {
    if (span.parentSpanId !== null || !Object.hasOwn(stageNode, span.stage) || !span.spanId || seen.has(span.spanId) ||
        (span.status === 'RUNNING') !== (span.endedAt === null)) continue;
    const start = Date.parse(span.startedAt);
    const end = span.endedAt === null ? untilMs : Math.min(untilMs, Date.parse(span.endedAt));
    if (!(start < untilMs && start <= end)) continue;
    const owner = span.workOrderId;
    if (ids.has(owner) && (!liveChats.has(owner) || (span.status === 'RUNNING' && inspections.includes(span)))) {
      if (!(start >= (since.get(owner) ?? -Infinity))) continue;
      totals.set(owner, (totals.get(owner) ?? 0) + (end - start));
    } else {
      if (!shared.size) continue;
      const batch = sharedBatch(data.batches, span, start);
      const group = batch && shared.get(batch);
      if (!group) continue;
      group.elapsedMs = (group.elapsedMs ?? 0) + (end - start);
    }
    seen.add(span.spanId);
  }
  const sharedDurations = [...shared.values()].flatMap(({ members, elapsedMs }) =>
    elapsedMs === null ? [] : [{ members, elapsedMs }]);
  return { totals, sharedDurations };
}

// Non-chat WorkOrders use this queue marker even when the workspace has no chat sessions.
const MAIN_QUEUE = 'orchestrator-main';

// Keep role history independent of the current task placement and the 24h counters.
function chatOwners(data: Pick<Sources, 'items' | 'orders'>) {
  const owners = new Map<string, { chat: string; since: number }>();
  function bind(id: string, chat: string | null | undefined, created?: string) {
    const since = created ? Date.parse(created) : -Infinity;
    const prior = owners.get(id);
    if (chat && (!prior || since > prior.since || (since === prior.since && chat !== MAIN_QUEUE))) {
      owners.set(id, { chat, since });
    }
  }
  for (const o of data.orders) bind(o.id, o.sessionId, o.createdAt);
  for (const i of data.items) bind(i.slug, i.sourceChatId, i.createdAt);
  return owners;
}

function roleHistory(data: Sources, chatIds: readonly string[], untilMs: number,
  active: ReadonlySet<string>, reused: ReadonlyMap<string, number>) {
  const chats = new Set(chatIds);
  const owners = chatOwners(data);
  const totals: Partial<Record<Node, number>> = {};
  const seen = new Set<string>();
  for (const span of data.spans.concat(data.earlierSpans ?? [])) {
    const node = spanRole(span);
    if (!node || span.parentSpanId !== null || !span.spanId || seen.has(span.spanId) ||
        (span.status === 'RUNNING') !== (span.endedAt === null)) continue;
    const start = Date.parse(span.startedAt);
    const end = span.endedAt === null ? untilMs : Math.min(untilMs, Date.parse(span.endedAt));
    if (!(start < untilMs && start <= end)) continue;
    // Recorded ownership survives slug reuse. Only infer ownership for legacy spans.
    const owner = owners.get(span.workOrderId);
    const chat = span.chatSessionId || sharedBatch(data.batches, span, start)?.chatSessionId ||
      (owner && start >= owner.since ? owner.chat : null);
    // CLI tasks may have no chat. Keep their current lifetime only.
    if (chat && chat !== MAIN_QUEUE ? !chats.has(chat) : !active.has(span.workOrderId) ||
        start < (reused.get(span.workOrderId) ?? -Infinity)) continue;
    seen.add(span.spanId);
    totals[node] = (totals[node] ?? 0) + end - start;
  }
  return { totals, ids: seen };
}

// Membership is evaluated at read time. The window limits activity, not membership.
export function aggregateDashboard(data: Sources, window: ObservationWindow) {
  const { fromMs, untilMs, taskId } = window;
  if (!Number.isFinite(fromMs) || !Number.isFinite(untilMs) || untilMs <= fromMs) {
    throw new RangeError('Invalid observation window');
  }
  // Historical load is independent of current queue membership and slug reuse.
  const performanceRecords = (data.performanceSpans ?? data.spans).flatMap(span => {
    const node = spanRole(span);
    const start = Date.parse(span.startedAt);
    const end = span.endedAt === null ? null : Date.parse(span.endedAt);
    if (!node || span.parentSpanId || isSubSpanStage(span.stage) || start >= untilMs ||
        (end !== null && end < untilMs - 3600000)) return [];
    const complete = end !== null && end < untilMs && span.status !== 'RUNNING';
    return [{ node, start, end: complete ? end : null, output: complete ? span.outputTokens : null,
      costJpy: complete ? span.costJpy : null }];
  });
  const { ids: active, reused, integration } = activeTasks(data);
  const history = window.chatIds ? roleHistory(data, window.chatIds, untilMs, active, reused) : undefined;
  // Chat inspections can run without a queue item, even in a shared chat worktree.
  const inspections = data.spans.filter(s => ['coord_inspect','environment'].includes(s.stage) && !s.parentSpanId &&
    (s.stage === 'environment' || (s.chatSessionId && s.workOrderId === 'chat-' + s.chatSessionId)) &&
    (!taskId || s.workOrderId === taskId) && Date.parse(s.startedAt) < untilMs &&
    (Date.parse(s.startedAt) >= fromMs || (s.status === 'RUNNING' && s.endedAt === null)));
  const liveChats = new Set(inspections.filter(s => s.status === 'RUNNING' && s.endedAt === null && !active.has(s.workOrderId)).map(s => s.workOrderId));
  for (const id of liveChats) active.add(id);
  const tasks = new Map([...active].filter(id => taskId === undefined || taskId === id).map(id => [id, counters()]));
  const { totals, sharedDurations } = cumulativeDurations(data, new Set(tasks.keys()), integration, liveChats, inspections, untilMs);
  const stages = new Map(nodes.map(node => [node, counters()]));
  const chatSlugs = new Set(window.chatIds?.map(id => 'chat-' + id));
  const inspectionPolls = data.events.filter(e => e.eventType === 'coord_inspect_poll' &&
    chatSlugs.has(e.slug) && (!taskId || taskId === e.slug) &&
    Date.parse(e.timestamp) >= fromMs && Date.parse(e.timestamp) < untilMs).length;
  const seen = new Set<string>();
  const records = [];
  for (const span of data.spans) {
    if (taskId && taskId !== span.workOrderId) continue;
    const start = Date.parse(span.startedAt);
    const current = start >= (reused.get(span.workOrderId) ?? -Infinity) &&
      (!liveChats.has(span.workOrderId) || inspections.includes(span));
    const task = current ? tasks.get(span.workOrderId) : undefined;
    // A completed inspection has no active queue item. Count it without reviving it.
    const includeRole = history ? history.ids.has(span.spanId) : !!task;
    const node = spanRole(span);
    if ((!task && !includeRole) || !node || span.parentSpanId || isSubSpanStage(span.stage) || seen.has(span.spanId)) continue;
    seen.add(span.spanId);
    const end = span.endedAt === null ? untilMs : Date.parse(span.endedAt);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start >= untilMs || end < fromMs || end < start) continue;
    const elapsedMs = Math.min(end, untilMs) - Math.max(start, fromMs);
    const completed = span.endedAt !== null && end < untilMs && span.status !== 'RUNNING';
    const outcome = completed ? span.status : 'RUNNING';
    for (const row of [task, includeRole ? stages.get(node) : undefined]) {
      if (!row) continue;
      row.elapsedMs += elapsedMs;
      switch (outcome) {
        case 'PASSED': row.passed++; break;
        case 'FAILED': row.failed++; break;
        case 'BLOCKED': row.blocked++; break;
        case 'HALTED': row.halted++; break;
        case 'RUNNING': row.running++; break;
      }
      const total = row.passed + row.failed;
      row.failureRate = total ? row.failed / total : null;
    }
    records.push({ ...(includeRole ? {} : { outsideRole: true }), id: span.spanId, taskId: span.workOrderId, node, stage: span.stage, outcome, elapsedMs, start, end: completed ? end : null,
      output: completed ? span.outputTokens : null, input: completed ? span.inputTokens : null, costJpy: completed ? span.costJpy : null });
  }

  // Shared work is drawn once, separately from each member's counters.
  const sharedTimeline = data.spans.flatMap(span => {
    if (span.parentSpanId) return [];
    const start = Date.parse(span.startedAt);
    const end = span.endedAt === null ? null : Date.parse(span.endedAt);
    if (start >= untilMs || (end ?? untilMs) <= fromMs) return [];
    const batch = sharedBatch(data.batches, span, start);
    if (!batch?.stagedSlugs.length || (taskId && !batch.stagedSlugs.includes(taskId))) return [];
    if (!batch.stagedSlugs.some(id => tasks.has(id)) && (end ?? untilMs) <= untilMs - 3600000) return [];
    return [{ id: span.spanId, members: batch.stagedSlugs, node: spanRole(span)!, stage: span.stage, start,
      end: end !== null && end < untilMs ? end : null }];
  });
  const activityRecords = data.spans.flatMap(s => {
    const node = spanRole(s);
    const at = Date.parse(s.endedAt ?? s.startedAt);
    if (!node || s.parentSpanId || isSubSpanStage(s.stage) || at < fromMs || at >= untilMs ||
        (taskId && taskId !== s.workOrderId)) return [];
    return [{ id: s.spanId, taskId: s.workOrderId, node, stage: s.stage, at, outcome: s.status }];
  });
  const activityTransitions: { id: string; taskId: string; at: number; source: string }[] = [];
  const transitions: { id: string; taskId: string; at: number; source: string; outcome?: string }[] = [];
  const counts = new Map<string, number>();
  const sources = new Set<string | null>(Object.values(channels).map(([, , source]) => source));
  const observed = new Set<string>();
  function add(id: string, owner: string, timestamp: string, source: string, outcome?: string) {
    if ((taskId && taskId !== owner) || !sources.has(source) || observed.has(id)) return;
    const at = Date.parse(timestamp);
    if (!(at >= fromMs && at < untilMs)) return;
    observed.add(id);
    activityTransitions.push({ id, taskId: owner, at, source });
    // C9 reports can arrive as the work order leaves the active set.
    if ((!tasks.has(owner) && source !== 'integration_outcome') || at < (reused.get(owner) ?? -Infinity)) return;
    transitions.push({ id, taskId: owner, at, source, ...(outcome ? { outcome } : {}) });
    counts.set(source, (counts.get(source) ?? 0) + 1);
  }
  for (const d of data.dispatches ?? []) add('session:' + d.id, d.slug, d.startedAt, 'impl_claim');
  for (const m of data.messages) add('protocol:' + m.id, m.workOrderId, m.createdAt, messageSource(m), m.kind === 'integration_outcome' ? m.status : undefined);
  for (const e of data.events) add('event:' + e.id, e.slug, e.timestamp, e.eventType);
  transitions.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  // task_events is pruned. Never present an incomplete window as an exact count.
  const first = data.firstRetained === undefined ? data.events[0] : data.firstRetained;
  const truncated = first != null && first.id > 1 && Date.parse(first.timestamp) > fromMs;
  const edges = Object.entries(channels).map(([key, [from, to, source]]) => {
    const forge = source === 'forge_verify_requested' || source === 'forge_fix_requested';
    const partial = (source === 'blind_fix_started' || forge) && truncated;
    const unknown = source === null || partial || (source === 'impl_claim' && !data.dispatches);
    const count = unknown ? null : counts.get(source) ?? (forge || source === 'integration_verify_alert' ? null : 0);
    return { key, from, to, source, partial, count };
  });
  const integrationOutcomes = data.messages.filter(m => m.kind === 'integration_outcome' && tasks.has(m.workOrderId)
    && Date.parse(m.createdAt) >= Math.max(fromMs, reused.get(m.workOrderId) ?? -Infinity)
    && Date.parse(m.createdAt) < untilMs)
    .map(m => ({ id: m.id, taskId: m.workOrderId, status: m.status, at: Date.parse(m.createdAt) }));
  // Current ownership is independent of the time window and the last queue result.
  const pending = new Set<string>();
  for (const request of data.openDecisions ?? data.messages) {
    if (request.kind !== 'human_decision_request' || request.status !== 'OPEN') continue;
    const targets = new Set([request.workOrderId]);
    try {
      const affected: unknown = JSON.parse(request.payloadJson ?? '{}')?.affectedWorkOrders;
      if (Array.isArray(affected)) for (const id of affected) if (typeof id === 'string') targets.add(id);
    } catch { /* Keep the explicit owner when an older payload is malformed. */ }
    for (const id of targets) {
      if (/^chat-s-/.test(id) && (!taskId || taskId === id) && !tasks.has(id)) {
        tasks.set(id, counters());
        active.add(id);
      }
      if (tasks.has(id) && Date.parse(request.createdAt) >= (reused.get(id) ?? -Infinity)) pending.add(id);
    }
  }
  // A decision can cover unrelated chats. Resolve each task from its own current
  // records, leaving conflicting or unavailable ownership unassigned.
  const owners = new Map<string, string | null>();
  const external = new Set<string>();
  function bind(id: string, raw: string | null | undefined) {
    const chat = raw?.trim();
    if (!tasks.has(id) || !chat) return;
    if (chat === MAIN_QUEUE) { external.add(id); return; }
    owners.set(id, owners.has(id) && owners.get(id) !== chat ? null : chat);
  }
  for (const [id, batch] of integration) bind(id, batch.chatSessionId);
  for (const batch of data.batches) {
    if (pending.has(batch.chatWorktreeSlug) && !['PROMOTED', 'DISCARDED'].includes(batch.status)) {
      bind(batch.chatWorktreeSlug, batch.chatSessionId);
    }
  }
  for (const span of inspections) {
    if (span.status === 'RUNNING' && span.endedAt === null) bind(span.workOrderId, span.chatSessionId);
  }
  const states = new Map<string, string>();
  for (const order of data.orders) {
    states.set(order.id, order.status);
    const since = reused.get(order.id);
    if (order.status !== 'MERGED' && order.status !== 'CANCELLED' &&
        (since === undefined || (order.createdAt && Date.parse(order.createdAt) >= since))) bind(order.id, order.sessionId);
  }
  for (const i of data.items) if (i.stage !== 'DISCARDED' && i.stage !== 'MERGED') {
    bind(i.slug, i.sourceChatId);
    if (i.stage === 'AWAITING_MERGE_APPROVAL' && pending.has(i.slug) && i.blockedReason === 'Awaiting human decision.') {
      states.set(i.slug, 'AWAITING_HUMAN_APPROVAL');
      continue;
    }
    const scopeHeld = ['AWAITING_MERGE_APPROVAL', 'BLOCKED', 'VERIFY_FAILED'].includes(i.stage) &&
      /domain write scope|write-scope|scope boundary/i.test(i.blockedReason ?? '');
    states.set(i.slug, scopeHeld ? 'AWAITING_SCOPE_CHANGE' : i.stage === 'AWAITING_MERGE_APPROVAL' && /uncommitted changes|dirty|未コミット/i.test(i.blockedReason ?? '')
      ? 'INTEGRATION_HELD' : i.stage);
  }
  for (const i of data.items) {
    if (states.get(i.slug) === 'IMPL_QUEUED' && i.dependsOn?.some(dep =>
      /^(INTEGRATION_HELD|AWAITING_.*|VERIFY_FAILED|BLOCKED)$/.test(states.get(dep) ?? '') || pending.has(dep))) {
      states.set(i.slug, 'DEPENDENCY_WAIT');
    }
  }
  const claims = (data.dispatches ?? []).filter(d => states.get(d.slug) === 'IMPLEMENTING' &&
    Date.parse(d.startedAt) >= (reused.get(d.slug) ?? -Infinity));
  const verified = verifiedImplementations(claims, data.spans, untilMs);
  return {
    ...(history ? { roleTotalsMs: history.totals, inspectionPolls } : {}),
    chatTimeline: inspections.filter(s => s.stage === 'coord_inspect' &&
      (!s.endedAt || Date.parse(s.endedAt) > untilMs - 3600000)).map(s => ({
      id: s.spanId, taskId: s.workOrderId, node: 'R', start: Date.parse(s.startedAt),
      end: s.endedAt && Date.parse(s.endedAt) < untilMs ? Date.parse(s.endedAt) : null,
    })),
    chatInspections: inspections.filter(s => !active.has(s.workOrderId) && s.endedAt && Date.parse(s.endedAt) < untilMs)
      .map(s => ({ id: s.spanId, taskId: s.workOrderId, at: Date.parse(s.endedAt!), stage: s.stage, outcome: s.status }))
      .sort((a, b) => b.at - a.at).slice(0, 50),
    sharedTimeline, sharedDurations, activityRecords, activityTransitions, fromMs, untilMs, performanceRecords,
    tasks: [...tasks].map(([id, row]) => ({
      id, sourceChatId: owners.get(id) ?? null,
      ...(external.has(id) && !owners.has(id) ? { externalMain: true } : {}),
      awaitingHuman: pending.has(id), cumulativeMs: totals.get(id) ?? null,
      state: pending.has(id) && id.startsWith('chat-') ? 'AWAITING_HUMAN_APPROVAL' : liveChats.has(id) ? 'RUNNING' : integration.get(id)?.status ??
        (states.get(id) === 'IMPLEMENTING' && verified.has(id) && !row.running ? 'POST_VERIFY' : states.get(id) ?? 'STAGED'),
      ...row,
    })),
    stageTimings: stageTimings(data.spans, window),
    nodes: [...stages].map(([id, row]) => ({ id, ...row })), records, edges, transitions, integrationOutcomes,
  };
}

// Separate from orchestrator status, which truncates task summaries for display.
// Read errors propagate so callers cannot mistake an unavailable DB for an idle system.
export function queryDashboardObservation(repoRoot: string, window: ObservationWindow) {
  const data = withStateDb(repoRoot, db => db.runInTransaction(() => {
    const membership = db.observationMembership();
    const { ids, integration } = activeTasks(membership);
    const selected = (id: string) => window.taskId === undefined || id === window.taskId;
    const ownerIds = [...new Set([...ids, ...membership.items.map(i => i.slug), ...membership.orders.map(o => o.id)])].filter(selected);
    const historyOwners = new Set([...ids].filter(selected));
    for (const [id, batch] of integration) if (historyOwners.has(id)) historyOwners.add(batch.chatWorktreeSlug);
    const chats = new Set(window.chatIds);
    if (chats.size) {
      for (const [id, owner] of chatOwners(membership)) if (chats.has(owner.chat)) historyOwners.add(id);
      for (const b of membership.batches) if (b.chatSessionId && chats.has(b.chatSessionId)) historyOwners.add(b.chatWorktreeSlug);
    }
    const observation = { ownerIds, fromIso: new Date(window.fromMs).toISOString(), untilIso: new Date(window.untilMs).toISOString() };
    return {
      ...membership,
      performanceSpans: db.listExecutionSpans({ topLevelOnly: true, overlap: {
        fromIso: new Date(window.untilMs - 3600000).toISOString(), untilIso: observation.untilIso,
      } }),
      spans: db.listExecutionSpans({ topLevelOnly: true, overlap: observation }),
      earlierSpans: chats.size ? db.listExecutionSpans({ topLevelOnly: true,
        historyFor: { chatIds: [...chats], ownerIds: [...historyOwners] },
        overlap: { fromIso: new Date(0).toISOString(), untilIso: observation.fromIso },
      }) : historyOwners.size ? db.listExecutionSpans({ topLevelOnly: true, observation: {
        ownerIds: [...historyOwners], fromIso: new Date(0).toISOString(), untilIso: observation.fromIso,
      } }) : [],
      openDecisions: db.listProtocolMessages({ kind: 'human_decision_request', status: 'OPEN' }),
      messages: db.listProtocolMessages({ observation }),
      dispatches: db.listOrchestratorSessions({ lane: 'impl', observation }),
      firstRetained: db.listTaskEvents({ order: 'asc', limit: 1 })[0] ?? null,
      events: db.listTaskEvents({ observation: { ...observation,
        ownerIds: [...ownerIds, ...[...chats].map(id => 'chat-' + id).filter(selected)] }, order: 'asc' }),
    };
  }), { readonly: true });
  return aggregateDashboard(data, window);
}
