import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { deriveChatWorktreeSlug } from './chat-worktree-id.js';
import { getStateDbPath, withStateDb } from '../../infrastructure/database/state-db.js';

export function chatReviewScope(repoRoot: string, sessionId: string) {
  const slug = deriveChatWorktreeSlug(sessionId);
  const lines = [
    '# Chat product review', '', '## Goal',
    'Review the combined result, including direct edits, against project purpose and product invariants. Check interactions and regressions across the entire change.',
    '', '## Acceptance Criteria',
    '- Preserve existing product behavior outside the intended changes. For configured visual views, judge the rendered output against its target.',
  ];
  if (existsSync(getStateDbPath(repoRoot))) {
    withStateDb(repoRoot, db => db.runInTransaction(() => {
      // A task with this slug would inject its own unrelated evaluation baseline and attachments.
      if (db.getWorkOrder(slug)) throw new Error(`Chat review slug "${slug}" is already a managed task.`);
      const orders = db.listWorkOrders({ status: 'MERGED' }).filter(w => w.sessionId === sessionId);
      const ids = new Set(orders.map(w => w.id));
      for (const w of orders) {
        lines.push('', `### ${w.title} (${w.id} v${w.revision})`, w.purpose, ...w.acceptanceCriteria.map(c => '- ' + c));
      }
      for (const r of db.listProductRulings()) {
        if (!r.affectedWorkOrders.length || !r.affectedWorkOrders.every(id => ids.has(id))) continue;
        lines.push('', '### Product ruling', r.decisionSummary, ...r.criteriaUpdates.map(c => '- ' + c));
      }
    }), { readonly: true });
  }
  const spec = lines.join('\n');
  return { spec, scopeHash: createHash('sha256').update(spec).digest('hex') };
}
