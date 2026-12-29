import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureChatWorktree } from '../../../src/execution/worktree/chat-worktree.js';
import { integrateChatWorker, resolveOrCreateActiveBatchForChat } from '../../../src/orchestration/integration/integration-batch.js';
import {
  cancelOrchestratorItem,
  claimNextOrchestratorDispatches,
  completeOrchestratorSession,
  reconcileStaleOrchestratorSessions,
  retryOrchestratorItem,
  submitOrchestratorRequest,
} from '../../../src/orchestration/queue/orchestrator.js';
import {
  cancelWorkOrder,
  issueOrReviseWorkOrder,
  recordHumanDecision,
  recordProductQualityAlert,
  recordProductRuling,
  recordQualityVerdict,
  requestHumanDecision,
} from '../../../src/governance/protocol/protocol-ledger.js';
import { withStateDb, type OrchestratorItemRecord } from '../../../src/infrastructure/database/state-db.js';
import { checkStateInvariants, type StateInvariantCode, type StateInvariantViolation } from '../../../src/infrastructure/database/state-invariants.js';
import type { VerificationResult } from '../../../src/types.js';
import { getWorktreePath, removeWorktreeSafely, startWorktree } from '../../../src/execution/worktree/worktree.js';

const tempDirs: string[] = [];

function makeRepo(prefix = 'crucible-sm-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, 'docs', 'ontology'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'ESSENTIAL.md'), '# Essential\n\nExhaustive state machine invariants.\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'docs', 'ontology', 'core.md'),
    '# Ontology: Core\n- **Status:** active\n- **AppliesTo:** src/**\n## Responsibility\nCore\n',
    'utf8',
  );
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makeGitRepo(): string {
  const repo = makeRepo('crucible-sm-git-');
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'test@crucible.local']);
  git(repo, ['config', 'user.name', 'Crucible Test']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n.crucible-runtime/\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n', 'utf8');
  fs.writeFileSync(
    path.join(repo, 'crucible.config.json'),
    JSON.stringify({
      schemaVersion: 'crucible-config-v1',
      maxProductionLines: 0,
      maxTaskNetLines: 0,
      evaluatorTimeoutMs: 30000,
      verifyCommands: [],
    }),
    'utf8',
  );
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'init main']);
  return repo;
}

const okVerify = async (targetDir: string): Promise<VerificationResult> => ({
  targetDir,
  passed: true,
  productionFiles: 1,
  productionLines: 1,
  maxProductionLines: 0,
  steps: [{ step: 'test', passed: true, durationMs: 1, detail: 'ok' }],
});

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    const wtRoot = path.join(dir, '.crucible-runtime', 'worktrees');
    if (fs.existsSync(wtRoot)) {
      for (const name of fs.readdirSync(wtRoot)) {
        await removeWorktreeSafely(dir, path.join(wtRoot, name)).catch(() => {});
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface ViolationFinding {
  code: StateInvariantCode;
  source: string;
  slug: string | null;
  detail: string;
  trace: string[];
}

function createClock(startMs = Date.parse('2026-12-24T10:00:00.000Z')): () => string {
  let current = startMs;
  return () => {
    current += 1000;
    return new Date(current).toISOString();
  };
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function printFindings(title: string, findings: readonly ViolationFinding[]): void {
  console.log(`\n=== ${title}: ${findings.length} unique violation code(s) ===`);
  for (const f of findings) {
    console.log(`- [${f.code}] source=${f.source} slug=${f.slug ?? 'null'}`);
    console.log(`  detail: ${f.detail}`);
    console.log(`  trace (${f.trace.length}): ${f.trace.join(' -> ')}`);
  }
}

function recordFirstViolations(
  seen: Map<StateInvariantCode, ViolationFinding>,
  violations: readonly StateInvariantViolation[],
  source: string,
  trace: readonly string[],
): void {
  for (const v of violations) {
    if (!seen.has(v.code)) {
      seen.set(v.code, {
        code: v.code,
        source,
        slug: v.slug,
        detail: v.detail,
        trace: [...trace],
      });
    }
  }
}

function issueWo(repo: string, id: string, chatId: string, now: string) {
  return issueOrReviseWorkOrder(repo, {
    id,
    title: `WO ${id}`,
    purpose: `Purpose for ${id}.`,
    acceptanceCriteria: [`Criterion for ${id}.`],
    domainIds: ['core'],
    sourceChatId: chatId,
    now,
  });
}

function approveCurrentWo(repo: string, id: string, headSha: string, now: string) {
  const wo = withStateDb(repo, (db) => db.getWorkOrder(id)!);
  return recordQualityVerdict(repo, {
    workOrderId: id,
    revision: wo.revision,
    baselineHash: wo.baselineHash,
    headSha,
    summary: 'Looks good.',
    now,
  });
}

function attachBatch(repo: string, batchId: string, chatId: string, slugs: string[], now: string, stagedSlugs: string[] = [], status: 'COLLECTING' | 'STAGING' | 'FAILED' | 'PROMOTED' | 'DISCARDED' = 'STAGING') {
  withStateDb(repo, (db) => {
    db.upsertIntegrationBatch({
      batchId,
      chatSessionId: chatId,
      chatWorktreeSlug: `chat-${chatId}`,
      stagingSlug: `stage-${batchId}`,
      stagingBranch: `crucible/stage-${batchId}`,
      baseCommitSha: '0000000000000000000000000000000000000001',
      status,
      stagedSlugs,
      integrationHeadSha: null,
      triageAttempts: 0,
      failureReason: status === 'FAILED' ? 'Integration failed.' : null,
      createdAt: now,
      updatedAt: now,
    });
    for (const s of slugs) {
      const it = db.getOrchestratorItemBySlug(s);
      if (it) {
        db.upsertOrchestratorItem({ ...it, integrationBatchId: batchId, updatedAt: now });
      }
    }
  });
}

describe('Exhaustive State Machine Audit (Phase 1: Discovery)', () => {
  it('keeps the remaining product hold through a ruling and a human decision until explicitly resolved', () => {
    const repo = makeRepo(), clock = createClock(), slug = 'multi-hold';
    issueWo(repo, slug, 'chat-test', clock());
    const alert = (reason: string) => recordProductQualityAlert(repo, {
      workOrderId: slug, category: 'contract-gap', productImpactSummary: reason, contractGap: reason, now: clock(),
    });
    const resolve = (triggerId: string) => recordProductRuling(repo, {
      triggerKind: 'product_quality_alert', triggerId, affectedWorkOrders: [slug],
      decisionSummary: 'Resolve a single gap.', rationale: 'Requirement clarified.', now: clock(),
    });
    const first = alert('Missing units'), second = alert('Missing rounding rule');
    const item = () => withStateDb(repo, db => db.getOrchestratorItemBySlug(slug));
    resolve(first.id);
    expect(item()).toMatchObject({ stage: 'BLOCKED', blockedReason: expect.stringContaining(second.id) });
    const request = requestHumanDecision(repo, {
      workOrderId: slug, reason: 'manual_check', summary: 'Approve units', options: ['Approve'], now: clock(),
    });
    recordHumanDecision(repo, { requestId: request.id, approved: true, decisionSummary: 'Approved units', now: clock() });
    expect(item()?.stage).toBe('BLOCKED');
    expect(() => retryOrchestratorItem(repo, slug)).toThrow(/ProductQualityAlert/);
    resolve(second.id);
    expect(item()).toMatchObject({ stage: 'IMPL_QUEUED', blockedReason: null });
  });

  it('Layer 1: pairwise transition matrix probes known and suspected split-brain paths', () => {
    const seen = new Map<StateInvariantCode, ViolationFinding>();

    const scenarios: Array<{ name: string; run: (repo: string, nextNow: () => string, trace: string[]) => void }> = [
      {
        name: 'approved-merge-rebase-conflict-autoRecover',
        run: (repo, nextNow, trace) => {
          issueWo(repo, 'wo-rc-a', 'chat-1', nextNow());
          trace.push('issue(wo-rc-a)');
          const c1 = claimNextOrchestratorDispatches(repo, { workerRef: 'pid:1', now: nextNow() }).claimed[0]!;
          trace.push('claim(impl)');
          approveCurrentWo(repo, 'wo-rc-a', 'sha1', nextNow());
          completeOrchestratorSession(repo, { sessionId: c1.session.id, outcome: 'COMPLETED', now: nextNow() });
          trace.push('approve+impl_ok');
          const c2 = claimNextOrchestratorDispatches(repo, { workerRef: 'pid:2', now: nextNow() }).claimed[0]!;
          trace.push('claim(merge)');
          completeOrchestratorSession(repo, {
            sessionId: c2.session.id,
            outcome: 'FAILED',
            blockedReason: 'Rebase conflict for "wo-rc-a" onto "crucible/stage-b1"',
            autoRecover: true,
            maxAutoRecoveries: 2,
            now: nextNow(),
          });
          trace.push('merge_rebase_conflict(autoRecover=true)');
        },
      },
      {
        name: 'approved-merge-rebase-conflict-blocked',
        run: (repo, nextNow, trace) => {
          issueWo(repo, 'wo-rc-b', 'chat-1', nextNow());
          trace.push('issue(wo-rc-b)');
          const c1 = claimNextOrchestratorDispatches(repo, { workerRef: 'pid:1', now: nextNow() }).claimed[0]!;
          approveCurrentWo(repo, 'wo-rc-b', 'sha1', nextNow());
          completeOrchestratorSession(repo, { sessionId: c1.session.id, outcome: 'COMPLETED', now: nextNow() });
          trace.push('approve+impl_ok');
          const c2 = claimNextOrchestratorDispatches(repo, { workerRef: 'pid:2', now: nextNow() }).claimed[0]!;
          completeOrchestratorSession(repo, {
            sessionId: c2.session.id,
            outcome: 'FAILED',
            blockedReason: 'Rebase conflict for "wo-rc-b" onto "crucible/stage-b1"',
            autoRecover: false,
            now: nextNow(),
          });
          trace.push('merge_rebase_conflict(autoRecover=false)');
        },
      },
      {
        name: 'multi-wo-alert-ruling-unblock-and-cancel',
        run: (repo, nextNow, trace) => {
          issueWo(repo, 'wo-m1', 'chat-1', nextNow());
          issueWo(repo, 'wo-m2', 'chat-1', nextNow());
          trace.push('issue(wo-m1,wo-m2)');
          const alert = recordProductQualityAlert(repo, {
            workOrderId: 'wo-m1',
            affectedWorkOrders: ['wo-m1', 'wo-m2'],
            affectedDomains: ['core'],
            category: 'contract-gap',
            productImpactSummary: 'Cross-order conflict.',
            contractGap: 'Shared gap.',
            now: nextNow(),
          });
          trace.push('alert(wo-m1,wo-m2)');
          recordProductRuling(repo, {
            triggerKind: 'product_quality_alert',
            triggerId: alert.id,
            affectedWorkOrders: ['wo-m1', 'wo-m2'],
            decisionSummary: 'Cancel wo-m2 and proceed with wo-m1.',
            rationale: 'Simplify scope.',
            cancelWorkOrderIds: ['wo-m2'],
            now: nextNow(),
          });
          trace.push('ruling(cancel=wo-m2)');
        },
      },
      {
        name: 'alert-while-running-then-impl-complete',
        run: (repo, nextNow, trace) => {
          issueWo(repo, 'wo-ar', 'chat-1', nextNow());
          const c1 = claimNextOrchestratorDispatches(repo, { workerRef: 'pid:1', now: nextNow() }).claimed[0]!;
          trace.push('claim(impl)');
          recordProductQualityAlert(repo, {
            workOrderId: 'wo-ar',
            affectedWorkOrders: ['wo-ar'],
            affectedDomains: ['core'],
            category: 'contract-gap',
            productImpactSummary: 'Alert during impl.',
            contractGap: 'Gap.',
            now: nextNow(),
          });
          trace.push('alert(while_running)');
          try {
            approveCurrentWo(repo, 'wo-ar', 'sha1', nextNow());
          } catch {
            trace.push('approve_rejected_by_open_alert');
          }
          completeOrchestratorSession(repo, { sessionId: c1.session.id, outcome: 'COMPLETED', now: nextNow() });
          trace.push('impl_ok(with_open_alert)');
        },
      },
      {
        name: 'hreq-request-then-reject',
        run: (repo, nextNow, trace) => {
          issueWo(repo, 'wo-hr-rej', 'chat-1', nextNow());
          const req = requestHumanDecision(repo, {
            workOrderId: 'wo-hr-rej',
            reason: 'manual_check',
            summary: 'Need confirmation.',
            options: ['Approve', 'Reject'],
            now: nextNow(),
          });
          trace.push('requestHumanDecision');
          recordHumanDecision(repo, {
            requestId: req.id,
            approved: false,
            decisionSummary: 'Revise approach.',
            now: nextNow(),
          });
          trace.push('recordHumanDecision(approved=false)');
        },
      },
      {
        name: 'hreq-request-then-approve',
        run: (repo, nextNow, trace) => {
          issueWo(repo, 'wo-hr-app', 'chat-1', nextNow());
          const req = requestHumanDecision(repo, {
            workOrderId: 'wo-hr-app',
            reason: 'manual_check',
            summary: 'Need confirmation.',
            options: ['Approve', 'Reject'],
            now: nextNow(),
          });
          trace.push('requestHumanDecision');
          recordHumanDecision(repo, {
            requestId: req.id,
            approved: true,
            decisionSummary: 'Approved.',
            now: nextNow(),
          });
          trace.push('recordHumanDecision(approved=true)');
        },
      },
      {
        name: 'cancel-workorder-while-running',
        run: (repo, nextNow, trace) => {
          issueWo(repo, 'wo-cwo', 'chat-1', nextNow());
          claimNextOrchestratorDispatches(repo, { workerRef: 'pid:1', now: nextNow() });
          trace.push('claim(impl)');
          cancelWorkOrder(repo, 'wo-cwo', 'Cancelled from coordinator.', { now: nextNow() });
          trace.push('cancelWorkOrder');
        },
      },
      {
        name: 'cancel-item-while-running',
        run: (repo, nextNow, trace) => {
          issueWo(repo, 'wo-cit', 'chat-1', nextNow());
          claimNextOrchestratorDispatches(repo, { workerRef: 'pid:1', now: nextNow() });
          trace.push('claim(impl)');
          cancelOrchestratorItem(repo, 'wo-cit', 'Cancelled from queue.', { now: nextNow() });
          trace.push('cancelOrchestratorItem');
        },
      },
      {
        name: 'staged-in-failed-batch-then-revise',
        run: (repo, nextNow, trace) => {
          issueWo(repo, 'wo-sb', 'chat-1', nextNow());
          attachBatch(repo, 'b-sb', 'chat-1', ['wo-sb'], nextNow(), ['wo-sb'], 'FAILED');
          withStateDb(repo, (db) => {
            const it = db.getOrchestratorItemBySlug('wo-sb')!;
            db.upsertOrchestratorItem({ ...it, stage: 'STAGED', updatedAt: nextNow() });
          });
          trace.push('staged(b-sb,FAILED)');
          issueWo(repo, 'wo-sb', 'chat-1', nextNow());
          trace.push('revise(wo-sb)');
        },
      },
      {
        name: 'merge-completed-with-workorder',
        run: (repo, nextNow, trace) => {
          issueWo(repo, 'wo-mg', 'chat-1', nextNow());
          const c1 = claimNextOrchestratorDispatches(repo, { workerRef: 'pid:1', now: nextNow() }).claimed[0]!;
          approveCurrentWo(repo, 'wo-mg', 'sha1', nextNow());
          completeOrchestratorSession(repo, { sessionId: c1.session.id, outcome: 'COMPLETED', now: nextNow() });
          trace.push('approve+impl_ok');
          const c2 = claimNextOrchestratorDispatches(repo, { workerRef: 'pid:2', now: nextNow() }).claimed[0]!;
          completeOrchestratorSession(repo, { sessionId: c2.session.id, outcome: 'COMPLETED', now: nextNow() });
          trace.push('merge_ok(MERGED)');
        },
      },
      {
        name: 'crash-during-impl-and-reconcile',
        run: (repo, nextNow, trace) => {
          issueWo(repo, 'wo-cr', 'chat-1', nextNow());
          claimNextOrchestratorDispatches(repo, { workerRef: 'pid:999999', now: nextNow() });
          trace.push('claim(impl)');
          reconcileStaleOrchestratorSessions(repo, {
            deadOnly: true,
            autoRetryDeadWorkers: true,
            isWorkerAlive: () => false,
            now: nextNow(),
          });
          trace.push('reconcile_dead');
        },
      },
    ];

    for (const sc of scenarios) {
      const repo = makeRepo();
      const nextNow = createClock();
      const trace: string[] = [];
      sc.run(repo, nextNow, trace);
      recordFirstViolations(seen, checkStateInvariants(repo), sc.name, trace);
    }

    const findings = [...seen.values()];
    printFindings('Layer 1 (Pairwise Matrix)', findings);
    expect(findings.map((f) => f.code)).toEqual([]);
  });

  it('Layer 2: seeded model-based random explorer (20 seeds x 45 steps = 900 transitions)', () => {
    const seen = new Map<StateInvariantCode, ViolationFinding>();
    const slugs = ['wo-a', 'wo-b', 'wo-c'] as const;
    const chatId = 'chat-explore';
    const batchId = 'b-explore';

    for (let seed = 1; seed <= 20; seed += 1) {
      const rng = mulberry32(seed);
      const repo = makeRepo(`crucible-sm-s${seed}-`);
      const nextNow = createClock(Date.parse('2026-12-24T10:00:00.000Z') + seed * 3600_000);
      const trace: string[] = [];

      for (const s of slugs) {
        issueWo(repo, s, chatId, nextNow());
      }
      attachBatch(repo, batchId, chatId, [...slugs], nextNow(), [], 'STAGING');
      trace.push('init(wo-a,wo-b,wo-c,batch=b-explore)');

      const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)]!;

      for (let step = 0; step < 45; step += 1) {
        const state = withStateDb(repo, (db) => ({
          wos: db.listWorkOrders({ includeTerminal: true }),
          items: db.listOrchestratorItems({ includeTerminal: true }),
          running: db.listOrchestratorSessions({ status: 'RUNNING' }),
          openAlerts: db.listProtocolMessages({ kind: 'product_quality_alert', status: 'OPEN' }),
          openHreqs: db.listProtocolMessages({ kind: 'human_decision_request', status: 'OPEN' }),
          batch: db.getIntegrationBatch(batchId),
        }));

        const actions: Array<{ label: string; exec: () => void }> = [];

        const liveWos = state.wos.filter((w) => w.status !== 'MERGED' && w.status !== 'CANCELLED');
        const liveItems = state.items.filter((i) => i.stage !== 'MERGED' && i.stage !== 'DISCARDED');
        const queuedItems = state.items.filter((i) => i.stage === 'DESIGN_QUEUED' || i.stage === 'IMPL_QUEUED' || i.stage === 'MERGE_QUEUED');
        const retryableItems = state.items.filter((i) => i.stage === 'VERIFY_FAILED' || i.stage === 'BLOCKED');

        for (const w of liveWos) {
          actions.push({
            label: `revise(${w.id})`,
            exec: () => { issueWo(repo, w.id, chatId, nextNow()); },
          });
          actions.push({
            label: `alert_single(${w.id})`,
            exec: () => {
              recordProductQualityAlert(repo, {
                workOrderId: w.id,
                affectedWorkOrders: [w.id],
                affectedDomains: ['core'],
                category: 'contract-gap',
                productImpactSummary: `Alert on ${w.id}.`,
                contractGap: 'Gap.',
                now: nextNow(),
              });
            },
          });
          actions.push({
            label: `request_hreq(${w.id})`,
            exec: () => {
              requestHumanDecision(repo, {
                workOrderId: w.id,
                reason: rng() < 0.5 ? 'manual_check' : 'orchestrator_non_convergence',
                summary: `Decision for ${w.id}.`,
                options: ['Approve', 'Cancel'],
                now: nextNow(),
              });
            },
          });
          actions.push({
            label: `cancel_wo(${w.id})`,
            exec: () => { cancelWorkOrder(repo, w.id, 'Explorer cancel WO.', { now: nextNow() }); },
          });
        }
        if (liveWos.length >= 2) {
          const w1 = liveWos[0]!;
          const w2 = liveWos[1]!;
          actions.push({
            label: `alert_multi(${w1.id},${w2.id})`,
            exec: () => {
              recordProductQualityAlert(repo, {
                workOrderId: w1.id,
                affectedWorkOrders: [w1.id, w2.id],
                affectedDomains: ['core'],
                category: 'integrity-anomaly',
                productImpactSummary: 'Multi alert.',
                contractGap: 'Shared gap.',
                now: nextNow(),
              });
            },
          });
        }
        if (queuedItems.length > 0) {
          actions.push({
            label: 'claim_next',
            exec: () => { claimNextOrchestratorDispatches(repo, { workerRef: 'pid:99999', now: nextNow() }); },
          });
        }
        for (const sess of state.running) {
          if (sess.lane === 'impl') {
            actions.push({
              label: `impl_ok(${sess.slug})`,
              exec: () => {
                const wo = withStateDb(repo, (db) => db.getWorkOrder(sess.slug));
                if (wo && wo.status !== 'MERGED' && wo.status !== 'CANCELLED') {
                  approveCurrentWo(repo, sess.slug, `sha${step}`, nextNow());
                }
                completeOrchestratorSession(repo, { sessionId: sess.id, outcome: 'COMPLETED', now: nextNow() });
              },
            });
            actions.push({
              label: `impl_fail_rec(${sess.slug})`,
              exec: () => {
                completeOrchestratorSession(repo, {
                  sessionId: sess.id,
                  outcome: 'FAILED',
                  blockedReason: `transient failure ${step}`,
                  autoRecover: true,
                  maxAutoRecoveries: 2,
                  now: nextNow(),
                });
              },
            });
            actions.push({
              label: `impl_fail_fatal(${sess.slug})`,
              exec: () => {
                completeOrchestratorSession(repo, {
                  sessionId: sess.id,
                  outcome: 'FAILED',
                  blockedReason: 'fatal error',
                  recoverable: false,
                  now: nextNow(),
                });
              },
            });
          } else if (sess.lane === 'merge') {
            actions.push({
              label: `merge_staged(${sess.slug})`,
              exec: () => {
                const now = nextNow();
                completeOrchestratorSession(repo, {
                  sessionId: sess.id,
                  outcome: 'COMPLETED',
                  nextStageOverride: 'STAGED',
                  now,
                });
                withStateDb(repo, (db) => {
                  const b = db.getIntegrationBatch(batchId);
                  if (b && b.status !== 'PROMOTED' && b.status !== 'DISCARDED' && !b.stagedSlugs.includes(sess.slug)) {
                    db.upsertIntegrationBatch({ ...b, stagedSlugs: [...b.stagedSlugs, sess.slug], updatedAt: now });
                  }
                });
              },
            });
            actions.push({
              label: `merge_merged(${sess.slug})`,
              exec: () => {
                completeOrchestratorSession(repo, { sessionId: sess.id, outcome: 'COMPLETED', now: nextNow() });
              },
            });
            actions.push({
              label: `merge_rebase_conflict(${sess.slug})`,
              exec: () => {
                completeOrchestratorSession(repo, {
                  sessionId: sess.id,
                  outcome: 'FAILED',
                  blockedReason: `Rebase conflict for "${sess.slug}" onto "crucible/stage-${batchId}"`,
                  autoRecover: true,
                  maxAutoRecoveries: 2,
                  now: nextNow(),
                });
              },
            });
          }
          actions.push({
            label: `reconcile_dead`,
            exec: () => {
              reconcileStaleOrchestratorSessions(repo, {
                deadOnly: true,
                autoRetryDeadWorkers: true,
                isWorkerAlive: () => false,
                now: nextNow(),
              });
            },
          });
        }
        for (const alert of state.openAlerts) {
          actions.push({
            label: `ruling_resolve(${alert.workOrderId})`,
            exec: () => {
              recordProductRuling(repo, {
                triggerKind: 'product_quality_alert',
                triggerId: alert.id,
                affectedWorkOrders: [alert.workOrderId],
                decisionSummary: 'Resolve alert and retry.',
                rationale: 'Explorer ruling.',
                now: nextNow(),
              });
            },
          });
          actions.push({
            label: `ruling_cancel(${alert.workOrderId})`,
            exec: () => {
              recordProductRuling(repo, {
                triggerKind: 'product_quality_alert',
                triggerId: alert.id,
                affectedWorkOrders: [alert.workOrderId],
                decisionSummary: 'Cancel task.',
                rationale: 'Explorer cancel ruling.',
                cancelWorkOrderIds: [alert.workOrderId],
                now: nextNow(),
              });
            },
          });
        }
        for (const hreq of state.openHreqs) {
          actions.push({
            label: `hreq_approve(${hreq.workOrderId})`,
            exec: () => {
              recordHumanDecision(repo, {
                requestId: hreq.id,
                approved: true,
                decisionSummary: 'Approved.',
                now: nextNow(),
              });
            },
          });
          actions.push({
            label: `hreq_reject(${hreq.workOrderId})`,
            exec: () => {
              recordHumanDecision(repo, {
                requestId: hreq.id,
                approved: false,
                decisionSummary: 'Rejected.',
                now: nextNow(),
              });
            },
          });
        }
        for (const it of retryableItems) {
          actions.push({
            label: `retry(${it.slug})`,
            exec: () => { retryOrchestratorItem(repo, it.slug, { now: nextNow() }); },
          });
        }
        for (const it of liveItems) {
          actions.push({
            label: `cancel_item(${it.slug})`,
            exec: () => { cancelOrchestratorItem(repo, it.slug, 'Explorer cancel item.', { now: nextNow() }); },
          });
        }
        if (state.batch && state.batch.status !== 'PROMOTED' && state.batch.status !== 'DISCARDED') {
          actions.push({
            label: 'mark_batch_failed',
            exec: () => {
              withStateDb(repo, (db) => {
                const b = db.getIntegrationBatch(batchId)!;
                db.upsertIntegrationBatch({ ...b, status: 'FAILED', failureReason: 'Explorer failure.', updatedAt: nextNow() });
              });
            },
          });
          if (state.batch.stagedSlugs.length > 0) {
            const batchMembers = state.items.filter((i) => i.integrationBatchId === batchId && i.stage !== 'DISCARDED' && i.stage !== 'MERGED');
            const allStaged = batchMembers.length > 0 && batchMembers.every((i) => i.stage === 'STAGED');
            if (allStaged) {
              actions.push({
                label: 'mark_batch_promoted',
                exec: () => {
                  const ts = nextNow();
                  withStateDb(repo, (db) => {
                    const b = db.getIntegrationBatch(batchId)!;
                    db.upsertIntegrationBatch({ ...b, status: 'PROMOTED', updatedAt: ts });
                    for (const m of batchMembers) {
                      const cur = db.getOrchestratorItem(m.id);
                      if (cur && cur.stage === 'STAGED') {
                        db.upsertOrchestratorItem({ ...cur, stage: 'MERGED', activeSessionId: null, updatedAt: ts });
                      }
                      const wo = db.getWorkOrder(m.slug);
                      if (wo && wo.status !== 'MERGED' && wo.status !== 'CANCELLED') {
                        db.upsertWorkOrder({ ...wo, status: 'MERGED', updatedAt: ts });
                      }
                    }
                  });
                },
              });
            }
          }
        }

        if (actions.length === 0) break;
        const chosen = pick(actions);
        trace.push(chosen.label);
        try {
          chosen.exec();
        } catch {
          // Rejected transitions (e.g., stale verdict or invalid cancel) are valid guards; skip invariant check only if unchanged.
          continue;
        }
        recordFirstViolations(seen, checkStateInvariants(repo), `seed=${seed},step=${step}`, trace);
      }
    }

    const findings = [...seen.values()];
    printFindings('Layer 2 (Model-Based Explorer)', findings);
    expect(findings.map((f) => f.code)).toEqual([]);
  });

  it('Layer 3: real-Git batch re-staging probe detects sync-specification self-rebase conflict', async () => {
    const repo = makeGitRepo();
    fs.writeFileSync(
      path.join(repo, 'crucible.config.json'),
      JSON.stringify({
        schemaVersion: 'crucible-config-v1',
        maxProductionLines: 0,
        maxTaskNetLines: 0,
        evaluatorTimeoutMs: 30000,
        integrationMode: 'atomic',
        verifyCommands: [],
      }),
      'utf8',
    );
    git(repo, ['add', 'crucible.config.json']);
    git(repo, ['commit', '-m', 'chore: atomic mode for re-staging probe']);
    const sessionId = 's-probe';
    const chatWt = await ensureChatWorktree({ repoRoot: repo, sessionId });
    const batch = resolveOrCreateActiveBatchForChat(repo, sessionId);

    const itemA = submitOrchestratorRequest(repo, {
      slug: 'w-alpha',
      title: 'Worker Alpha',
      sourceChatId: sessionId,
      scopeGlobs: ['alpha.txt'],
      gatePolicy: { designApproval: 'auto', mergeApproval: 'auto' },
      skipDesign: true,
      specPath: 'specs/w-alpha.md',
      integrationBatchId: batch.batchId,
      targetBranch: chatWt.branchName,
    });
    submitOrchestratorRequest(repo, {
      slug: 'w-beta',
      title: 'Worker Beta',
      sourceChatId: sessionId,
      scopeGlobs: ['beta.txt'],
      gatePolicy: { designApproval: 'auto', mergeApproval: 'auto' },
      skipDesign: true,
      specPath: 'specs/w-beta.md',
      integrationBatchId: batch.batchId,
      targetBranch: chatWt.branchName,
    });

    // Initial w-alpha worktree with spec sync commit + feature commit.
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'w-alpha.md'), '# w-alpha\n\nRevision 1.\n', 'utf8');
    const wtA = await startWorktree({ repoRoot: repo, slug: 'w-alpha', baseRef: chatWt.branchName });
    fs.mkdirSync(path.join(wtA.worktreePath, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(wtA.worktreePath, 'specs', 'w-alpha.md'), '# w-alpha\n\nRevision 1.\n', 'utf8');
    git(wtA.worktreePath, ['add', 'specs/w-alpha.md']);
    git(wtA.worktreePath, ['commit', '-m', 'chore(w-alpha): sync specification']);
    fs.writeFileSync(path.join(wtA.worktreePath, 'alpha.txt'), 'alpha v1\n', 'utf8');
    git(wtA.worktreePath, ['add', 'alpha.txt']);
    git(wtA.worktreePath, ['commit', '-m', 'feat(w-alpha): v1']);

    const firstStage = await integrateChatWorker({ repoRoot: repo, item: itemA, verifyFn: okVerify });
    expect(firstStage.outcome).toBe('STAGED');
    if (firstStage.outcome !== 'STAGED') return;
    withStateDb(repo, (db) => {
      db.upsertOrchestratorItem({ ...itemA, stage: 'STAGED', updatedAt: new Date().toISOString() });
    });

    // Simulate revising w-alpha on a fresh worker worktree branched from chatWt (not staging)
    // and re-integrating onto the existing staging branch that already carries w-alpha's rev-1 sync commit.
    fs.writeFileSync(path.join(repo, 'specs', 'w-alpha.md'), '# w-alpha\n\nRevision 2.\n', 'utf8');
    const wtA2 = await startWorktree({ repoRoot: repo, slug: 'w-alpha', baseRef: chatWt.branchName });
    fs.mkdirSync(path.join(wtA2.worktreePath, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(wtA2.worktreePath, 'specs', 'w-alpha.md'), '# w-alpha\n\nRevision 2.\n', 'utf8');
    git(wtA2.worktreePath, ['add', 'specs/w-alpha.md']);
    git(wtA2.worktreePath, ['commit', '-m', 'chore(w-alpha): sync specification']);
    fs.writeFileSync(path.join(wtA2.worktreePath, 'alpha.txt'), 'alpha v2\n', 'utf8');
    git(wtA2.worktreePath, ['add', 'alpha.txt']);
    git(wtA2.worktreePath, ['commit', '-m', 'feat(w-alpha): v2']);

    const revisedItemA: OrchestratorItemRecord = {
      ...itemA,
      stage: 'MERGE_QUEUED',
      updatedAt: new Date().toISOString(),
    };
    withStateDb(repo, (db) => { db.upsertOrchestratorItem(revisedItemA); });

    const secondStage = await integrateChatWorker({ repoRoot: repo, item: revisedItemA, verifyFn: okVerify });
    console.log('\n=== Layer 3 (Real-Git Re-Staging Probe - Sole Staged) ===');
    console.log(JSON.stringify(secondStage, null, 2));
    expect(secondStage.outcome).toBe('STAGED');
    if (secondStage.outcome !== 'STAGED') return;
    withStateDb(repo, (db) => {
      db.upsertOrchestratorItem({ ...revisedItemA, stage: 'STAGED', updatedAt: new Date().toISOString() });
    });

    // Case 2: Stage sibling w-beta as well, then revise and restage w-alpha while w-beta stays staged.
    const wtA2Path = getWorktreePath(repo, 'w-alpha');
    expect(fs.existsSync(wtA2Path)).toBe(false);
    fs.writeFileSync(path.join(repo, 'specs', 'w-beta.md'), '# w-beta\n\nSibling spec.\n', 'utf8');
    const betaWt = await startWorktree({ repoRoot: repo, slug: 'w-beta', baseRef: secondStage.stagingBranch });
    fs.writeFileSync(path.join(betaWt.worktreePath, 'beta.txt'), 'beta v1\n', 'utf8');
    git(betaWt.worktreePath, ['add', 'beta.txt']);
    git(betaWt.worktreePath, ['commit', '-m', 'feat(w-beta): v1']);
    const stagingWtPath = getWorktreePath(repo, secondStage.stagingSlug);
    git(stagingWtPath, ['merge', '--no-ff', '-m', 'stage w-beta', 'crucible/w-beta']);
    await removeWorktreeSafely(repo, betaWt.worktreePath).catch(() => {});
    withStateDb(repo, (db) => {
      const b = db.getIntegrationBatch(batch.batchId)!;
      db.upsertIntegrationBatch({ ...b, stagedSlugs: ['w-alpha', 'w-beta'], updatedAt: new Date().toISOString() });
      const itB = db.getOrchestratorItemBySlug('w-beta')!;
      db.upsertOrchestratorItem({ ...itB, stage: 'STAGED', updatedAt: new Date().toISOString() });
    });

    fs.writeFileSync(path.join(repo, 'specs', 'w-alpha.md'), '# w-alpha\n\nRevision 3.\n', 'utf8');
    const wtA3 = await startWorktree({ repoRoot: repo, slug: 'w-alpha', baseRef: chatWt.branchName });
    fs.mkdirSync(path.join(wtA3.worktreePath, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(wtA3.worktreePath, 'specs', 'w-alpha.md'), '# w-alpha\n\nRevision 3.\n', 'utf8');
    git(wtA3.worktreePath, ['add', 'specs/w-alpha.md']);
    git(wtA3.worktreePath, ['commit', '-m', 'chore(w-alpha): sync specification']);
    fs.writeFileSync(path.join(wtA3.worktreePath, 'alpha.txt'), 'alpha v3\n', 'utf8');
    git(wtA3.worktreePath, ['add', 'alpha.txt']);
    git(wtA3.worktreePath, ['commit', '-m', 'feat(w-alpha): v3']);

    const thirdItemA: OrchestratorItemRecord = {
      ...revisedItemA,
      stage: 'MERGE_QUEUED',
      updatedAt: new Date().toISOString(),
    };
    withStateDb(repo, (db) => { db.upsertOrchestratorItem(thirdItemA); });
    // Keep the Git re-staging probe independent of live evaluator credentials.
    // Approve only when the combined staging checkout contains both expected changes.
    let reviewed = false;
    const thirdStage = await integrateChatWorker({
      repoRoot: repo, item: thirdItemA, verifyFn: okVerify,
      reviewFn: async ({ stagingWorktreePath }) => {
        reviewed = true;
        const read = (name: string) => fs.readFileSync(path.join(stagingWorktreePath, name), 'utf8');
        const passed = read('alpha.txt') === 'alpha v3\n' && read('beta.txt') === 'beta v1\n'
          && read('specs/w-alpha.md').includes('Revision 3.');
        return { passed, summary: 'Review revised alpha and retained beta' };
      },
    });
    expect(reviewed).toBe(true);
    console.log('\n=== Layer 3 (Real-Git Re-Staging Probe - With Sibling) ===');
    console.log(JSON.stringify(thirdStage, null, 2));
    expect(thirdStage.outcome).toBe('PROMOTED');
    expect(fs.readFileSync(path.join(chatWt.worktreePath, 'specs', 'w-alpha.md'), 'utf8')).toContain('Revision 3.');
    expect(fs.readFileSync(path.join(chatWt.worktreePath, 'alpha.txt'), 'utf8')).toBe('alpha v3\n');
    expect(fs.readFileSync(path.join(chatWt.worktreePath, 'beta.txt'), 'utf8')).toBe('beta v1\n');
  });

  it('maintains zero state invariant violations across decoupled REVIEW_QUEUED / REVIEWING / review lane transitions', () => {
    const repo = makeRepo();
    const item = submitOrchestratorRequest(repo, {
      slug: 'review-inv',
      title: 'Review Invariant Check',
      skipDesign: true,
      specPath: 'specs/review-inv.md',
      scopeGlobs: ['src/review-inv.ts'],
      gatePolicy: { mergeApproval: 'auto' },
    });
    expect(checkStateInvariants(repo)).toEqual([]);

    const implClaim = claimNextOrchestratorDispatches(repo);
    expect(implClaim.claimed[0]?.session.lane).toBe('impl');
    expect(checkStateInvariants(repo)).toEqual([]);

    const toReview = completeOrchestratorSession(repo, {
      sessionId: implClaim.claimed[0]!.session.id,
      outcome: 'COMPLETED',
      nextStageOverride: 'REVIEW_QUEUED',
    });
    expect(toReview.item.stage).toBe('REVIEW_QUEUED');
    expect(checkStateInvariants(repo)).toEqual([]);

    const revClaim = claimNextOrchestratorDispatches(repo);
    expect(revClaim.claimed[0]?.session.lane).toBe('review');
    expect(revClaim.claimed[0]?.item.stage).toBe('REVIEWING');
    expect(checkStateInvariants(repo)).toEqual([]);

    const failedRev = completeOrchestratorSession(repo, {
      sessionId: revClaim.claimed[0]!.session.id,
      outcome: 'FAILED',
      blockedReason: 'Review requested action (FIX)',
      autoRecover: false,
    });
    expect(failedRev.item.stage).toBe('VERIFY_FAILED');
    expect(checkStateInvariants(repo)).toEqual([]);

    const retried = retryOrchestratorItem(repo, item.id);
    expect(retried.stage).toBe('IMPL_QUEUED');
    expect(checkStateInvariants(repo)).toEqual([]);
  });

  it('Layer 3: real-Git Streaming Promotion probe maintains zero invariant violations through deferred failure, ruling, fix task, and promotion', async () => {
    const repo = makeGitRepo();
    fs.writeFileSync(path.join(repo, 'ESSENTIAL.md'), '# Essential\nStreaming invariant probe.\n', 'utf8');
    fs.mkdirSync(path.join(repo, 'docs', 'ontology'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'docs', 'ontology', 'core.md'),
      '# Ontology: Core\n- **Status:** active\n- **AppliesTo:** src/**\n## Responsibility\nCore domain.\n',
      'utf8',
    );
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'chore: ontology']);

    const sessionId = 's-stream-probe';
    const chatWt = await ensureChatWorktree({ repoRoot: repo, sessionId });
    const now = '2026-12-25T10:00:00.000Z';

    const woA = issueWo(repo, 'sp-a', sessionId, now).workOrder;
    const woB = issueWo(repo, 'sp-b', sessionId, now).workOrder;
    const batchId = withStateDb(repo, (db) => db.getOrchestratorItemBySlug('sp-a')!.integrationBatchId!);

    const writeAndCommit = async (slug: string, rel: string, content: string): Promise<string> => {
      fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'specs', `${slug}.md`), `# ${slug}\n\n## Goal\n${slug}\n`, 'utf8');
      const wt = await startWorktree({ repoRoot: repo, slug, baseRef: chatWt.branchName });
      const abs = path.join(wt.worktreePath, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, 'utf8');
      git(wt.worktreePath, ['add', '-A']);
      git(wt.worktreePath, ['commit', '-m', `feat(${slug})`]);
      return git(wt.worktreePath, ['rev-parse', 'HEAD']);
    };

    const shaA = await writeAndCommit('sp-a', 'src/sp-a.ts', 'export const a = 1;\n');
    const shaB = await writeAndCommit('sp-b', 'src/sp-b.ts', 'export const b = 2;\n');
    recordQualityVerdict(repo, { workOrderId: 'sp-a', revision: woA.revision, baselineHash: woA.baselineHash, headSha: shaA, changedFiles: ['src/sp-a.ts'], summary: 'OK A', now });
    recordQualityVerdict(repo, { workOrderId: 'sp-b', revision: woB.revision, baselineHash: woB.baselineHash, headSha: shaB, changedFiles: ['src/sp-b.ts'], summary: 'OK B', now });

    const itemA = withStateDb(repo, (db) => db.getOrchestratorItemBySlug('sp-a')!);
    const itemB = withStateDb(repo, (db) => db.getOrchestratorItemBySlug('sp-b')!);

    const resA = await integrateChatWorker({ repoRoot: repo, item: itemA, verifyFn: okVerify });
    expect(resA.outcome).toBe('PROMOTED');
    expect(checkStateInvariants(repo)).toEqual([]);

    const resB = await integrateChatWorker({
      repoRoot: repo,
      item: itemB,
      verifyFn: okVerify,
      reviewFn: async () => ({ passed: false, summary: 'Deferred mismatch' }),
    });
    expect(resB.outcome).toBe('INTEGRATION_FAILED');
    expect(checkStateInvariants(repo)).toEqual([]);

    const alert = withStateDb(repo, (db) => db.listProtocolMessages({ kind: 'product_quality_alert', status: 'OPEN' })[0]!);
    expect(alert).toBeDefined();
    const ruling = recordProductRuling(repo, {
      triggerKind: 'product_quality_alert',
      triggerId: alert.id,
      affectedWorkOrders: ['sp-a', 'sp-b'],
      decisionSummary: 'Issue targeted fix task',
      rationale: 'Align A and B',
      retryBatchOnly: true,
      now: '2026-12-25T10:01:00.000Z',
    });
    expect(ruling.retryableBatchIds).toEqual([batchId]);
    expect(checkStateInvariants(repo)).toEqual([]);

    const woFix = issueWo(repo, 'sp-fix', sessionId, '2026-12-25T10:02:00.000Z').workOrder;
    const shaFix = await writeAndCommit('sp-fix', 'src/sp-fix.ts', 'export const fixed = true;\n');
    recordQualityVerdict(repo, { workOrderId: 'sp-fix', revision: woFix.revision, baselineHash: woFix.baselineHash, headSha: shaFix, changedFiles: ['src/sp-fix.ts'], summary: 'OK fix', now: '2026-12-25T10:02:00.000Z' });
    const itemFix = withStateDb(repo, (db) => db.getOrchestratorItemBySlug('sp-fix')!);
    expect(itemFix.integrationBatchId).toBe(batchId);

    const resFix = await integrateChatWorker({
      repoRoot: repo,
      item: itemFix,
      verifyFn: okVerify,
      reviewFn: async () => ({ passed: true, summary: 'Deferred OK' }),
    });
    expect(resFix.outcome).toBe('PROMOTED');
    if (resFix.outcome !== 'PROMOTED') return;
    expect(resFix.batch.status).toBe('PROMOTED');
    expect(checkStateInvariants(repo)).toEqual([]);
  });
});
