import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { loadConfig } from '../../config.js';
import { collectDomainSubscopes, loadOntologyCatalog } from '../ontology/ontology-catalog.js';
import { planStoredDispatches } from '../../orchestration/queue/orchestrator.js';
import { getStateDbPath, withStateDb } from '../../infrastructure/database/state-db.js';

export interface ScopeUsageRow {
  scope: string;
  workOrders: number;
  queuedImpl: number;
  scopeConflicts: number;
  measuredSpans: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  contextPacks: number;
  contextFiles: number;
  estimatedContextTokens: number;
  investigationSamples: number;
  investigationMs: number;
}

export interface ScopeUsageReport {
  rows: ScopeUsageRow[];
  unmatchedSpans: number;
  previousRevisionSpans: number;
}

const canonical = (values: readonly string[]) => [...new Set(values)].sort();
const keyOf = (domains: string[], grants: string[]) => JSON.stringify([canonical(domains), canonical(grants)]);

/** Group by exact grants. A logical name is only a label when its current grants match uniquely. */
export function readScopeUsage(repoRoot: string): ScopeUsageReport {
  const report: ScopeUsageReport = { rows: [], unmatchedSpans: 0, previousRevisionSpans: 0 };
  if (!existsSync(getStateDbPath(repoRoot))) return report;
  const config = loadConfig(repoRoot);
  const labels = new Map<string, string | null>();
  for (const doc of loadOntologyCatalog({ repoRoot, ...(config.rules ? { config: config.rules } : {}) })) {
    if (doc.status !== 'active') continue;
    labels.set(keyOf([doc.id], doc.appliesTo), doc.id);
    for (const sub of collectDomainSubscopes(doc, config.subsystems)) {
      const key = keyOf([doc.id], sub.globs);
      labels.set(key, labels.has(key) ? null : doc.id + '/' + sub.id);
    }
  }
  const rows = new Map<string, ScopeUsageRow>();
  const byId = new Map<string, { revision: number; grants: string; row: ScopeUsageRow }>();
  withStateDb(repoRoot, db => db.runInTransaction(() => {
    for (const order of db.listWorkOrders()) {
      if (!order.domainIds.length || !order.physicalScopeGlobs.length) continue;
      const key = keyOf(order.domainIds, order.physicalScopeGlobs);
      const row = rows.get(key) ?? {
        scope: labels.get(key) ?? canonical(order.domainIds).join('+') + '#' + createHash('sha256').update(key).digest('hex').slice(0, 12),
        workOrders: 0, queuedImpl: 0, scopeConflicts: 0, measuredSpans: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0,
        contextPacks: 0, contextFiles: 0, estimatedContextTokens: 0, investigationSamples: 0, investigationMs: 0,
      };
      rows.set(key, row);
      row.workOrders++;
      byId.set(order.id, { revision: order.revision, grants: JSON.stringify(canonical(order.physicalScopeGlobs)), row });
    }
    // Deferrals are not persisted. Use the same read-only planner as queue
    // status on this snapshot, including chat isolation and dependency waits.
    const items = db.listOrchestratorItems({ includeTerminal: true });
    const queued = items.filter(i => i.stage === 'IMPL_QUEUED');
    if (queued.length) {
      const plan = planStoredDispatches(repoRoot, db, {
        items, sessions: db.listOrchestratorSessions({ status: 'RUNNING' }),
      });
      const conflicts = new Set(plan.deferred.filter(d => d.reason === 'scope_conflict').map(d => d.itemId));
      for (const item of queued) {
        const match = byId.get(item.slug);
        if (!match || match.grants !== JSON.stringify(canonical(item.scopeGlobs))) continue;
        match.row.queuedImpl++;
        if (conflicts.has(item.id)) match.row.scopeConflicts++;
      }
    }
    // Only the latest WorkOrder grants survive revision. Never reassign old usage to new grants.
    for (const span of db.listExecutionSpans()) {
      const match = byId.get(span.workOrderId);
      if (!match) { report.unmatchedSpans++; continue; }
      if (match.revision !== span.revision) { report.previousRevisionSpans++; continue; }
      const { row } = match;
      if (span.inputTokens + span.cachedTokens + span.outputTokens > 0) row.measuredSpans++;
      row.inputTokens += span.inputTokens;
      row.cachedTokens += span.cachedTokens;
      row.outputTokens += span.outputTokens;
      if (span.stage === 'investigate_plan' && span.durationMs !== null) {
        row.investigationSamples++;
        row.investigationMs += span.durationMs;
      }
      if (span.stage === 'context_pack' && span.status === 'PASSED') {
        const pack = /^(\d+) files, (\d+) tok$/.exec(span.detailSummary ?? '');
        if (!pack) continue;
        row.contextPacks++;
        row.contextFiles += Number(pack[1]);
        row.estimatedContextTokens += Number(pack[2]);
      }
    }
  }), { readonly: true });
  report.rows = [...rows.values()].sort((a, b) => a.scope.localeCompare(b.scope));
  return report;
}

export function formatScopeUsage(report: ScopeUsageReport): string {
  return [
    '## Scope usage (current WorkOrder revisions)',
    '',
    '| Scope | Orders | Scope conflicts / queued impl | Token samples | Input / cached / output | Packs | Files / estimated pack tokens | Explore + plan (ms) |',
    '|---|---:|---:|---:|---:|---:|---:|---:|',
    ...report.rows.map(r => [
      r.scope, r.workOrders, r.queuedImpl ? r.scopeConflicts + ' / ' + r.queuedImpl : '-', r.measuredSpans,
      r.measuredSpans ? [r.inputTokens, r.cachedTokens, r.outputTokens].join(' / ') : '-',
      r.contextPacks, r.contextPacks ? [r.contextFiles, r.estimatedContextTokens].join(' / ') : '-',
      r.investigationSamples ? r.investigationMs : '-',
    ].join(' | ')).map(line => '| ' + line + ' |'),
    '',
    'Scope conflicts are current implementation deferrals under default queue limits, for matching grants only.',
    'File counts include repeats across packs. Pack estimates are separate from provider tokens. A dash means no samples.',
    'Excluded ' + report.unmatchedSpans + ' unmatched spans and ' + report.previousRevisionSpans + ' spans with a different revision.',
  ].join('\n');
}
