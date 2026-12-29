import { execFileSync } from 'node:child_process';
import { handleMcpJsonRpcRequestAsync } from '../../../src/orchestration/dispatch/orchestrator-mcp.js';
import { runOrchestratorInspection } from '../../../src/orchestration/dispatch/orchestrator-inspector.js';
import { logicalScopeChanges, scopeChangeAction } from '../../../src/governance/scope/scope-change.js';
import { getWorktreePath } from '../../../src/execution/worktree/worktree.js';

import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { issueOrReviseWorkOrder, requestHumanDecision, recordProductQualityAlert, recordScopeEscalation } from '../../../src/governance/protocol/protocol-ledger.js';
import { validateScopeTasks, resumeScopeTasks, scopeTaskFingerprint } from '../../../src/governance/scope/scope-retry.js';
import { withStateDb } from '../../../src/infrastructure/database/state-db.js';

const roots: string[] = [];
const session = 's-00cb6d20';
const slugs = ['cliff', 'snow'];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(subscope = '') {
  const root = mkdtempSync(join(tmpdir(), 'scope-retry-'));
  roots.push(root);
  mkdirSync(join(root, 'docs', 'ontology'), { recursive: true });
  const change = (extra = '') => writeFileSync(join(root, 'docs', 'ontology', 'engine.md'), [
    '# Ontology: Engine', '- **Status:** active', '- **AppliesTo:** engine/**' + (extra ? ', ' + extra : ''),
    '## Responsibility', 'Render terrain.', '## Subscopes',
    '- `terrain` | Terrain rendering | `engine/terrain/**`' + (extra ? ', `' + extra + '`' : ''),
  ].join('\n'));
  change();
  for (const id of slugs) issueOrReviseWorkOrder(root, {
    id, title: id, purpose: 'Render terrain', acceptanceCriteria: ['Looks realistic'], domainIds: ['engine'],
    sessionId: session, sourceChatId: session, mergeApproval: 'manual', subscopeIds: subscope ? [subscope] : [],
  });
  withStateDb(root, db => db.upsertTaskStatus({
    slug: 'cliff', phase: 'VERIFY_FAILED', headSha: null, verifiedSha: null, verifyPassed: false,
    verifyAttempts: 2, lastConversationId: 'old', resumeCount: 2, lastExitReason: 'breaker',
    note: 'Retry limit reached', updatedAt: new Date().toISOString(),
  }, false));
  recordProductQualityAlert(root, {
    workOrderId: 'cliff', category: 'non-convergence', productImpactSummary: 'forge-resume circuit breaker tripped',
    contractGap: 'Retry limit reached',
  });
  requestHumanDecision(root, {
    workOrderId: 'cliff', affectedWorkOrders: slugs, reason: 'Domain write-scope boundary exclusion',
    summary: 'Expand domain scope', options: ['Expand', 'Cancel'],
  });
  return { root, change };
}

it.each(['', 'terrain'])('refreshes both revisions without granting merge approval for scope "%s"', subscope => {
  const { root, change } = fixture(subscope);
  const args = [root, session, slugs, 'engine'] as const;
  validateScopeTasks(...args, subscope);
  const fingerprint = scopeTaskFingerprint(...args);
  const path = 'assets/cliff.png';
  change(path);
  expect(() => resumeScopeTasks(...args, [path], 'stale', subscope)).toThrow(/changed/);
  resumeScopeTasks(...args, [path], fingerprint, subscope);
  withStateDb(root, db => {
    for (const slug of slugs) {
      const scopeGlobs = [subscope ? 'engine/terrain/**' : 'engine/**', path];
      expect(db.getWorkOrder(slug)).toMatchObject({ revision: 2, status: 'ACTIVE', physicalScopeGlobs: scopeGlobs });
      expect(db.getOrchestratorItemBySlug(slug)).toMatchObject({ scopeGlobs, stage: 'IMPL_QUEUED', gatePolicy: { mergeApproval: 'manual' } });
    }
    const status = db.getTaskStatus('cliff')!;
    expect(status.phase).toBe('STARTED');
    expect(status.lastConversationId).toBeUndefined();
    expect(status.resumeCount ?? 0).toBe(0);
    expect(db.listProtocolMessages({ kind: 'human_decision', status: 'APPROVED' })).toHaveLength(1);
    expect(db.listProtocolMessages({ kind: 'product_quality_alert', status: 'OPEN' })).toHaveLength(0);
  });
});

it('prevents cross-chat, partial, already covered, and unrelated approvals', () => {
  const { root, change } = fixture();
  const args = [root, session, slugs, 'engine'] as const;
  expect(() => validateScopeTasks(root, 's-11111111', slugs, 'engine')).toThrow(/owner/);
  expect(() => validateScopeTasks(root, session, ['cliff'], 'engine')).toThrow();
  change('engine/existing.ts');
  expect(() => resumeScopeTasks(...args, ['engine/existing.ts'])).toThrow(/unchanged/);
  requestHumanDecision(root, { workOrderId: 'snow', reason: 'release', summary: 'Allow release', options: ['Yes', 'No'] });
  expect(() => resumeScopeTasks(...args, ['engine/existing.ts'])).toThrow(/Unrelated/);
  expect(withStateDb(root, db => db.getWorkOrder('cliff')?.revision)).toBe(1);
});

it('applies a reviewed plan on both main and the owning chat and queues fresh implementation', async () => {
  const { root } = fixture();
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: 'pipe' }).trim();
  git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.email', 'test@example.invalid');
  git(root, 'config', 'user.name', 'Fixture');
  git(root, 'config', 'commit.gpgsign', 'false');
  mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'assets', 'cliff.png'), 'fixture');
  git(root, 'add', 'assets', 'docs');
  git(root, 'commit', '-m', 'initial');
  const head = git(root, 'rev-parse', 'HEAD');
  const chat = getWorktreePath(root, 'chat-' + session);
  git(root, 'worktree', 'add', '-b', 'crucible/chat-' + session, chat);
  const call = (args: object) => handleMcpJsonRpcRequestAsync(root, {
    id: 10, method: 'tools/call', params: { name: 'coord_request_scope_change', arguments: args },
  }, { sessionId: session, inspectFn: input => runOrchestratorInspection({ ...input, runner: async req => {
    expect(req.allowMcpTools).toBeUndefined();
    return { observedModel: 'test-inspector', parsedJson: { edits: ['assets/cliff.png'], confidence: 'high',
      logicalSummary: 'Proposal ready.', logicalFindings: [], humanReportMarkdown: 'Check shared texture', evidenceRefs: [] } };
  } }) });
  const request = { domain: 'engine', slugs, request: 'Render terrain', waitSeconds: 15 };
  expect((await call({ ...request, approved: true }))?.result).toMatchObject({ isError: true });
  const reply = await call(request);
  expect(JSON.stringify(reply)).toContain('Pending native scope change approval');
  expect(JSON.stringify(reply)).not.toContain('assets/cliff.png');
  const id = logicalScopeChanges(root, session)[0]!.id;
  expect(logicalScopeChanges(root, 's-other')).toEqual([]);
  expect(git(root, 'rev-parse', 'HEAD')).toBe(head);
  const plan = await scopeChangeAction(root, session, 'preview', id);
  if (!('digest' in plan)) throw new Error('Missing proposal digest');
  await expect(scopeChangeAction(root, session, 'apply', id, 'wrong')).rejects.toThrow();
  expect(git(root, 'rev-parse', 'HEAD')).toBe(head);
  await expect(scopeChangeAction(root, session, 'apply', id, plan.digest)).resolves.toMatchObject({ status: 'APPLIED' });
  for (const cwd of [root, chat]) {
    expect(git(cwd, 'diff', '--name-only', head, 'HEAD')).toBe('docs/ontology/engine.md');
    expect(git(cwd, 'show', 'HEAD:docs/ontology/engine.md')).toContain('assets/cliff.png');
  }
  withStateDb(root, db => {
    for (const slug of slugs) expect(db.getOrchestratorItemBySlug(slug)?.stage).toBe('IMPL_QUEUED');
  });
}, 30000);

it('ties a non-convergence decision to the current scope escalation by id', () => {
  const { root, change } = fixture();
  const trigger = recordScopeEscalation(root, {
    workOrderId: 'snow', blockerKind: 'unmapped-area', rawBlockedPaths: ['assets/snow.png'],
    summary: 'Domain write scope blocked.',
  });
  requestHumanDecision(root, {
    workOrderId: 'snow', reason: 'orchestrator_non_convergence',
    summary: `Stopped without resolving scope_escalation "${trigger.id}". Root cause: Domain write scope blocked.`,
    options: ['Expand', 'Cancel'],
  });
  change('assets/snow.png');
  resumeScopeTasks(root, session, slugs, 'engine', ['assets/snow.png']);
  expect(withStateDb(root, db => db.getProtocolMessage(trigger.id)?.status)).toBe('RESOLVED');
});
