import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { getStateDbPath, withStateDb } from '../../../src/infrastructure/database/state-db.js';
import { finishExecutionSpanSafe, recordCompletedSpanSafe, startExecutionSpanSafe } from '../../../src/observability/telemetry/execution-telemetry.js';
import { submitOrchestratorRequest } from '../../../src/orchestration/queue/orchestrator.js';
import { readScopeUsage, formatScopeUsage } from '../../../src/governance/scope/scope-usage.js';

it('attributes only matching revisions, keeps estimates separate and omits physical grants', ({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), 'crucible-scope-usage-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  expect(readScopeUsage(root).rows).toEqual([]);
  expect(existsSync(getStateDbPath(root))).toBe(false);
  mkdirSync(join(root, 'docs/ontology'), { recursive: true });
  writeFileSync(join(root, 'docs/ontology/core.md'), [
    '# Ontology: Core', '- **Status:** active', '- **AppliesTo:** src/**',
    '## Subscopes', '- ui | Visuals | src/ui/**',
  ].join('\n'));
  const now = new Date().toISOString();
  withStateDb(root, db => {
    for (const id of ['a', 'b', 'c']) db.upsertWorkOrder({
      id, revision: 2, title: id, purpose: id, acceptanceCriteria: [], domainIds: ['core'], publicContracts: [],
      dependsOn: [], nonGoals: [], status: 'ACTIVE', rulingRef: null, baselineHash: 'hash',
      physicalScopeGlobs: id === 'c' ? ['src/private'] : ['src/ui/**'],
      complexity: 'simple', attachmentIds: [], sessionId: null, createdAt: now, updatedAt: now,
    });
  });
  const base = { workOrderId: 'a', actor: 'A', stage: 'run', status: 'PASSED', durationMs: 20 } as const;
  finishExecutionSpanSafe(root, startExecutionSpanSafe(root, base),
    { status: 'FAILED', inputTokens: 10, cachedTokens: 4, outputTokens: 2 });
  recordCompletedSpanSafe(root, { ...base, revision: 1, inputTokens: 300 });
  recordCompletedSpanSafe(root, { ...base, workOrderId: 'other', inputTokens: 100 });
  recordCompletedSpanSafe(root, { ...base, workOrderId: 'b', outputTokens: 3 });
  recordCompletedSpanSafe(root, { ...base, actor: 'M', stage: 'context_pack', detailSummary: '2 files, 70 tok' });
  recordCompletedSpanSafe(root, { ...base, actor: 'M', stage: 'context_pack', detailSummary: 'skipped (disabled)' });
  recordCompletedSpanSafe(root, { ...base, stage: 'investigate_plan' });
  for (const slug of ['a', 'b', 'c']) submitOrchestratorRequest(root, {
    slug, title: slug, skipDesign: true, specPath: 'specs/' + slug + '.md', scopeGlobs: ['src/ui/**'], priority: slug === 'a' ? 2 : slug === 'b' ? 1 : 0,
  });
  const report = readScopeUsage(root);
  expect(report.rows.find(r => r.scope === 'core/ui')).toMatchObject({ queuedImpl: 2, scopeConflicts: 1 });
  // Item c has stale grants and must not count as a conflict under its current scope.
  expect(report.rows.find(r => r.scope !== 'core/ui')?.queuedImpl).toBe(0);
  expect(formatScopeUsage(report)).toContain('1 / 2');
  withStateDb(root, db => {
    const item = db.getOrchestratorItemBySlug('b')!;
    db.upsertOrchestratorItem({ ...item, dependsOn: ['a'] });
  });
  expect(readScopeUsage(root).rows.find(r => r.scope === 'core/ui')?.scopeConflicts).toBe(0);
  expect(report).toMatchObject({ unmatchedSpans: 1, previousRevisionSpans: 1 });
  expect(report.rows).toHaveLength(2);
  expect(report.rows.find(row => row.scope === 'core/ui')).toMatchObject({
    workOrders: 2, measuredSpans: 2, inputTokens: 10, cachedTokens: 4, outputTokens: 5,
    contextFiles: 2, contextPacks: 1, estimatedContextTokens: 70, investigationMs: 20,
  });
  expect(formatScopeUsage(report)).toContain('10 / 4 / 5');
  expect(JSON.stringify(report)).not.toContain('src/');
});
