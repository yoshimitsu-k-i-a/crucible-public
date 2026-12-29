import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  claimNextOrchestratorDispatches, getOrchestratorSnapshot, submitOrchestratorRequest,
} from '../../../src/orchestration/queue/orchestrator.js';
import { issueOrReviseWorkOrder } from '../../../src/governance/protocol/protocol-ledger.js';
import { runOrchestratorLoop } from '../../../src/orchestration/dispatch/orchestrator-runner.js';
import { withStateDb } from '../../../src/infrastructure/database/state-db.js';

const repos: string[] = [];
afterEach(() => {
  for (const repo of repos.splice(0)) fs.rmSync(repo, { recursive: true, force: true });
});

function setup(grant = 'engine/**, games/**, tools/derive.py, assets/terrain.png') {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-queue-'));
  repos.push(repo);
  const dir = path.join(repo, 'docs', 'ontology');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'engine.md'), [
    '# Ontology: Engine', '- **Status:** active', '- **AppliesTo:** ' + grant,
    '## Responsibility', 'Rendering and simulation.',
    '## Subscopes', '- `visual` | Visuals | `engine/visual/**`',
    '- `preset` | Presets | `tools/derive.py`',
  ].join('\n'));
  const issue = (id: string, sessionId: string, opts?: { dependsOn?: string[]; subscopeIds?: string[] }) =>
    issueOrReviseWorkOrder(repo, {
      id, title: id, purpose: 'Improve rendering.', acceptanceCriteria: ['Images match.'],
      sessionId, sourceChatId: sessionId, domainIds: ['engine'], ...opts,
    }).workOrder;
  return { repo, issue };
}

describe('implementation reservations for chat work orders', () => {
  it('picks up a new chat on the same domain before the current worker completes', async () => {
    const { repo, issue } = setup();
    issue('terrain', 's-map');
    const started: string[] = [];
    let signalStart!: () => void, finish!: () => void;
    const entered = new Promise<void>(resolve => { signalStart = resolve; });
    const release = new Promise<void>(resolve => { finish = resolve; });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const run = runOrchestratorLoop(repo, {
      mode: 'drain', skipMerge: true,
      adapters: { runImpl: async ({ item }) => {
        started.push(item.slug);
        if (item.slug === 'terrain') {
          signalStart();
          await release;
        }
        return { outcome: 'COMPLETED' };
      } },
    });
    try {
      await entered;
      issue('fish', 's-model');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(started).toEqual(['terrain', 'fish']);
    } finally {
      finish();
      vi.useRealTimers();
      await run;
    }
  });

  it.each([false, true])('uses distinct destinations without changing grants (late arrival %s)', late => {
    const { repo, issue } = setup();
    const terrain = issue('terrain', 's-map');
    if (late) expect(claimNextOrchestratorDispatches(repo).claimed).toHaveLength(1);
    const fish = issue('fish', 's-model');
    issue('loam', 's-map', { dependsOn: ['terrain'] });
    expect(fish.physicalScopeGlobs).toEqual(terrain.physicalScopeGlobs);
    const expected = late ? ['fish'] : ['fish', 'terrain'];
    const { plan } = getOrchestratorSnapshot(repo);
    expect(plan.launchable.map(d => d.slug).sort()).toEqual(expected);
    expect(plan.deferred).toEqual([expect.objectContaining({ slug: 'loam', reason: 'dependency_unmet' })]);
    const { claimed } = claimNextOrchestratorDispatches(repo);
    expect(claimed.map(c => c.item.slug).sort()).toEqual(expected);
    for (const { session } of claimed) expect(session.claimedScopes).toEqual(terrain.physicalScopeGlobs);
    expect(getOrchestratorSnapshot(repo).plan.activeCounts.impl).toBe(2);
    expect(claimNextOrchestratorDispatches(repo).claimed).toEqual([]);
  });

  it('can start a corrected, narrow work order beside another chat with a broad domain', () => {
    const { repo, issue } = setup();
    issue('terrain', 's-map');
    claimNextOrchestratorDispatches(repo);
    issue('fish', 's-model', { subscopeIds: ['visual'] });
    const corrected = issue('fish', 's-model');
    expect(corrected.physicalScopeGlobs).toEqual(['engine/visual/**']);
    expect(claimNextOrchestratorDispatches(repo).claimed.map(c => c.item.slug)).toEqual(['fish']);
  });

  it.each([
    ['same destination', 's-one', 'engine/**', false],
    ['same normalized destination', 'chat-s-one', 'engine/**', false],
    ['global hotspot', 's-two', 'engine/**, package.json', false],
    ['concrete file', 's-two', 'engine/common.ts', false],
    ['overlapping narrow scopes', 's-two', 'engine/**', true],
  ] as const)('retains exclusion for %s', (_case, second, scope, narrow) => {
    const { repo, issue } = setup(scope);
    const selection = narrow ? { subscopeIds: ['visual'] } : {};
    issue('one', 's-one', selection);
    issue('two', second, selection);
    const result = claimNextOrchestratorDispatches(repo);
    expect(result.claimed).toHaveLength(1);
    expect(result.deferred).toEqual([expect.objectContaining({ reason: 'scope_conflict' })]);
  });

  it('does not trust an explicit CLI scope or an unverified chat branch', () => {
    const { repo, issue } = setup();
    issue('one', 's-one');
    claimNextOrchestratorDispatches(repo);
    issue('two', 's-two');
    const batch = withStateDb(repo, db => {
      const item = db.getOrchestratorItemBySlug('two')!;
      db.upsertOrchestratorItem({ ...item, targetBranch: 'crucible/chat-s-other' });
      return item.integrationBatchId!;
    });
    submitOrchestratorRequest(repo, {
      slug: 'cli', title: 'Explicit', scopeGlobs: ['engine/**'], sourceChatId: 's-two',
      targetBranch: 'crucible/chat-s-two', integrationBatchId: batch, skipDesign: true, specPath: 'specs/cli.md',
    });
    const { claimed, deferred } = claimNextOrchestratorDispatches(repo);
    expect(claimed).toEqual([]);
    expect(deferred.map(d => d.reason)).toEqual(['scope_conflict', 'scope_conflict']);
  });

  it('retains an explicit reservation for a file named in a broad grant', () => {
    const { repo, issue } = setup();
    issue('preset-edit', 's-map', { subscopeIds: ['preset'] });
    issue('wide', 's-other');
    const { plan } = getOrchestratorSnapshot(repo);
    expect(plan.launchable).toHaveLength(1);
    expect(plan.deferred[0]).toMatchObject({ reason: 'scope_conflict' });
  });

  it('keeps stale grants global if the domain no longer covers the original scope', () => {
    const { repo, issue } = setup();
    issue('older', 's-one');
    const file = path.join(repo, 'docs', 'ontology', 'engine.md');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('engine/**', 'engine/visual/**'));
    issue('current', 's-two');
    expect(claimNextOrchestratorDispatches(repo).deferred[0]?.reason).toBe('scope_conflict');
  });

  it('holds a revision and its batch for other drain processes only during a live decision', () => {
    const { repo, issue } = setup();
    issue('fix', 's-one');
    issue('sibling', 's-one');
    issue('independent', 's-two');
    const claim = withStateDb(repo, db => db.claimLifecycleAction({
      actionKey: 'decision-one', actionKind: 'orchestrator-auto-triage', targetRef: 'fix:v1',
      triggerSource: 'orchestrate', evidenceJson: JSON.stringify({ workerRef: `pid:${process.pid}` }),
    }).claim);
    issue('fix', 's-one');
    const plan = getOrchestratorSnapshot(repo).plan;
    expect(plan.deferred.map(d => d.reason)).toEqual(['triage_in_progress', 'triage_in_progress']);
    expect(claimNextOrchestratorDispatches(repo).claimed.map(c => c.item.slug)).toEqual(['independent']);
    withStateDb(repo, db => db.finalizeLifecycleActionClaim(claim.claimId, 'COMPLETED'));
    const after = claimNextOrchestratorDispatches(repo);
    expect(after.claimed).toHaveLength(1);
    expect(after.deferred[0]?.reason).toBe('scope_conflict');
  });

  it('retains configured hotspots, concurrency limits and pending triage reservations', () => {
    const { repo, issue } = setup();
    issue('one', 's-one');
    issue('two', 's-two');
    expect(getOrchestratorSnapshot(repo, { hotspots: ['tools/derive.py'] }).plan.deferred[0]?.reason).toBe('scope_conflict');
    const first = claimNextOrchestratorDispatches(repo, { limits: { serial: true } });
    expect(first.deferred[0]?.reason).toBe('lane_capacity_reached');
    const pending = getOrchestratorSnapshot(repo).items.find(i => i.stage === 'IMPL_QUEUED')!;
    expect(claimNextOrchestratorDispatches(repo, { holdBatchIds: new Set([pending.integrationBatchId!]) }).claimed).toEqual([]);
    expect(claimNextOrchestratorDispatches(repo, { holdItemIds: new Set([pending.id]) }).claimed).toEqual([]);
    expect(claimNextOrchestratorDispatches(repo).claimed[0]?.item.id).toBe(pending.id);
  });
});
