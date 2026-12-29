import { deriveChatWorktreeSlug } from '../../execution/worktree/chat-worktree-id.js';
import { loadConfig } from '../../config.js';
import { containsSubscopeGlob, loadOntologyCatalog } from '../../governance/ontology/ontology-catalog.js';
import type { OrchestratorItemRecord, StateDbHandle } from '../../infrastructure/database/state-db.js';

export interface ImplementationTarget {
  branch: string;
  domainWide: boolean;
}

function sameSet(paths: readonly string[], expected: ReadonlySet<string>): boolean {
  return paths.length === expected.size && paths.every(path => expected.has(path)) && new Set(paths).size === expected.size;
}

/**
 * Establish which grants are local to a dedicated integration destination. A caller-supplied
 * chat ID or branch alone is insufficient. A missing or stale mapping keeps global locks.
 * Read the catalog once and only when different chats could actually compete for a slot.
 */
export function resolveImplementationTargets(
  root: string,
  db: Pick<StateDbHandle, 'getIntegrationBatch' | 'getWorkOrder'>,
  items: readonly OrchestratorItemRecord[],
): Map<string, ImplementationTarget> {
  const targets = new Map<string, ImplementationTarget>();
  const candidates = items.filter(i => (i.stage === 'IMPL_QUEUED' || i.stage === 'IMPLEMENTING')
    && i.integrationBatchId && i.targetBranch && i.sourceChatId && i.sourceChatId !== 'orchestrator-main');
  if (!candidates.some(i => i.stage === 'IMPL_QUEUED') || new Set(candidates.map(i => i.targetBranch)).size < 2) return targets;

  let domains: Map<string, readonly string[]>;
  try {
    const { rules } = loadConfig(root);
    const catalog = loadOntologyCatalog({ repoRoot: root, ...(rules ? { config: rules } : {}) });
    domains = new Map(catalog.filter(d => d.status === 'active').map(d => [d.id, d.appliesTo]));
  } catch {
    return targets;
  }
  for (const item of candidates) {
    const { sourceChatId, integrationBatchId, targetBranch } = item;
    if (!sourceChatId || !integrationBatchId || !targetBranch || item.slug.startsWith('chat-')) continue;
    const batch = db.getIntegrationBatch(integrationBatchId);
    if (!batch || batch.chatSessionId !== sourceChatId || !['COLLECTING', 'STAGING'].includes(batch.status)) continue;
    let slug: string;
    try { slug = deriveChatWorktreeSlug(sourceChatId); } catch { continue; }
    if (batch.chatWorktreeSlug !== slug || targetBranch !== `crucible/${slug}`) continue;
    const order = db.getWorkOrder(item.slug);
    if (!order || order.sessionId !== sourceChatId || order.status !== 'ACTIVE'
      || !order.domainIds.length || !order.domainIds.every(id => domains.has(id))
      || !sameSet(item.scopeGlobs, new Set(order.physicalScopeGlobs))) continue;
    const grant = new Set(order.domainIds.flatMap(id => domains.get(id)!));
    if (item.scopeGlobs.some(g => !grant.has(g) && ![...grant].some(d => containsSubscopeGlob(d, g)))) continue;
    // Literal file lists and explicit narrower subscopes remain concrete reservations.
    const domainWide = sameSet(item.scopeGlobs, grant) && item.scopeGlobs.some(g => g.split('/').includes('**'));
    targets.set(item.id, { branch: targetBranch, domainWide });
  }
  return targets;
}
