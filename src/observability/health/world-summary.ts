import { existsSync } from 'node:fs';
import { loadProjectEssential } from '../../intelligence/context/crucible-guidance.js';
import { projectLogicalOntologyForOrchestrator } from '../../governance/ontology/ontology-catalog.js';
import { assertSafeSessionId } from '../../intelligence/context/session-attachments.js';
import { getStateDbPath, withStateDb } from '../../infrastructure/database/state-db.js';
import type { CrucibleConfig } from '../../types.js';
import { sanitizeVisualSummaryForOrchestrator } from '../../verification/visual/visual-inspector.js';

function clip(text: string, limit: number): string {
  return text.length <= limit ? text : text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

// Logical fields can still contain Markdown, project-specific paths and snippets.
function excerpt(text: string, limit = 160): string {
  const safe = sanitizeVisualSummaryForOrchestrator(text)
    .replace(/`[^`]*`/g, '[omitted]')
    .replace(/\s+/g, ' ').trim();
  if (/[{}`]|=>|\w+\(|\b(?:api[_-]?key|password|secret|token|authorization)\s*[:=]|\batt_[a-f0-9]+\b/i.test(safe)) return '[omitted]';
  return clip(safe.split(' ').map(s => /[\\/]/.test(s) ? '[omitted]' : s).join(' '), limit);
}

/** Bounded input to the coordinator. No git scans, chat bodies or implementation rules. */
export function buildWorldSummary(repoRoot: string, config: CrucibleConfig, sessionId?: string): string {
  const session = sessionId ? assertSafeSessionId(sessionId) : undefined;
  const { domains } = projectLogicalOntologyForOrchestrator({
    repoRoot, ...(config.rules ? { config: config.rules } : {}),
  });
  const essential = loadProjectEssential(repoRoot).content.trim();
  const purpose = essential.split(/\r?\n/).map(s => s.trim()).find(s => s && !s.startsWith('#'));
  const lines = [
    `ESSENTIAL ${purpose ? excerpt(purpose, 320) : essential ? 'present' : 'missing or empty'}`,
    `Active domains=${domains.length}. Use coord_get_state for full contracts, tasks and decisions.`,
  ];
  const relevant = new Set<string>();
  if (existsSync(getStateDbPath(repoRoot))) {
    withStateDb(repoRoot, db => db.runInTransaction(() => {
      const active = db.listWorkOrders({ includeTerminal: false });
      const open = (kind: 'product_quality_alert' | 'scope_escalation' | 'human_decision_request') =>
        db.listProtocolMessages({ kind, status: 'OPEN' }).length;
      lines.push(`Project totals — activeOrders=${active.length} openAlerts=${open('product_quality_alert')} openEscalations=${open('scope_escalation')} pendingHuman=${open('human_decision_request')}`);
      if (!session) return;
      for (const order of active) {
        if (order.sessionId === session) for (const id of order.domainIds) relevant.add(id);
      }
      // Rulings have no session column. Mixed, missing and unowned targets must stay out.
      const recent = db.listProductRulings({ limit: 30 }).filter(r =>
        r.affectedWorkOrders.length && r.affectedWorkOrders.every(id => db.getWorkOrder(id)?.sessionId === session),
      ).slice(0, 3);
      for (const r of recent) {
        lines.push(`Session decision — ${excerpt(r.decisionSummary)}`);
        for (const update of r.criteriaUpdates.slice(0, 2)) lines.push(`  Updated criterion — ${excerpt(update, 120)}`);
      }
    }), { readonly: true });
  }
  domains.sort((a, b) => Number(relevant.has(b.id)) - Number(relevant.has(a.id)));
  for (const d of domains) {
    const contracts = d.publicContracts;
    const invariants = d.productInvariants.sort((a, b) => Number(b.blocking) - Number(a.blocking));
    lines.push(`Domain ${d.id} — ${d.responsibility ? excerpt(d.responsibility) : 'responsibility missing'} (public contracts=${contracts.length}, product invariants=${invariants.length})`);
    for (const c of contracts.slice(0, 2)) lines.push(`  Contract ${excerpt(c.id, 64)} — ${excerpt(c.description)}`);
    for (const i of invariants.slice(0, 3)) lines.push(`  [${i.blocking ? 'blocking' : 'advisory'}] ${excerpt(i.id, 80)} — ${excerpt(i.rule)}`);
  }
  // Keep below the extension's 4,000 UTF-16 character prompt limit.
  return clip(lines.join('\n'), 3900);
}
