import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildSwarmMermaidDiagram,
  computeSpanUsage,
  extractProtocolDetail,
  finishExecutionSpanSafe,
  queryExecutionTelemetry,
  recordCompletedSpanSafe,
  renderExecutionTelemetryMarkdown,
  startExecutionSpanSafe,
} from '../../../src/observability/telemetry/execution-telemetry.js';
import { getStateDbPath, STATE_DB_SCHEMA_VERSION, withStateDb } from '../../../src/infrastructure/database/state-db.js';
import { renderMermaidSvg } from '../../../vscode-extension/src/shared/mermaid.js';
import { OrchestratorAutoDrainController } from '../../../vscode-extension/src/orchestration/orchestrator-autodrain.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

const tempDirs: string[] = [];

function mkRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-exec-tele-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('execution_spans schema & STATSPACK telemetry', () => {
  it('migrates an existing v4 DB to v5 idempotently and tracks attempt_no + durationMs', () => {
    const repo = mkRepo();
    const dbPath = getStateDbPath(repo);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
        INSERT INTO meta (key, value, updated_at) VALUES ('keep-v4', 'yes', '2026-12-24T00:00:00.000Z');
        PRAGMA user_version = 4;
      `);
    } finally {
      raw.close();
    }

    withStateDb(repo, (db) => {
      expect(db.getMeta('keep-v4')).toBe('yes');
      expect(db.getNextExecutionAttempt('task-a', 'run')).toBe(1);
      db.insertExecutionSpan({
        spanId: 'sp-1',
        chatSessionId: 'chat-1',
        workOrderId: 'task-a',
        revision: 1,
        parentSpanId: null,
        actor: 'A',
        stage: 'run',
        status: 'RUNNING',
        startedAt: '2026-12-24T00:00:00.000Z',
        endedAt: null,
        durationMs: null,
        inputTokens: 0,
        cachedTokens: 0,
        outputTokens: 0,
        costJpy: 0,
        attemptNo: 1,
        model: 'gemini-pro-orchestrator-neon',
        detailSummary: 'initial',
      });
      expect(db.getNextExecutionAttempt('task-a', 'run')).toBe(2);
      const finished = db.finishExecutionSpan('sp-1', {
        status: 'PASSED',
        endedAt: '2026-12-24T00:00:12.500Z',
        inputTokens: 1000,
        cachedTokens: 200,
        outputTokens: 300,
        costJpy: 4.5,
      });
      expect(finished?.durationMs).toBe(12_500);
      expect(finished?.status).toBe('PASSED');
      expect(finished?.inputTokens).toBe(1000);
    });

    const check = new DatabaseSync(dbPath);
    try {
      expect(check.prepare('PRAGMA user_version').get()?.['user_version']).toBe(STATE_DB_SCHEMA_VERSION);
      const tables = (check.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name);
      expect(tables).toContain('execution_spans');
    } finally {
      check.close();
    }
  });

  it('aggregates active ball holders, worker fan-out, stage rollups, filtering, and Mermaid badges without path leaks', () => {
    const repo = mkRepo();
    const s1 = startExecutionSpanSafe(repo, {
      workOrderId: 'alpha-task',
      chatSessionId: 'c1',
      actor: 'A',
      stage: 'run',
      startedAt: '2026-12-24T01:00:00.000Z',
      model: 'm1',
      detailSummary: 'impl 1',
    });
    finishExecutionSpanSafe(repo, s1, {
      status: 'PASSED',
      endedAt: '2026-12-24T01:00:10.000Z',
      durationMs: 10_000,
      inputTokens: 2000,
      cachedTokens: 500,
      outputTokens: 400,
      costJpy: 12.34,
    });
    recordCompletedSpanSafe(repo, {
      workOrderId: 'alpha-task',
      chatSessionId: 'c1',
      actor: 'M',
      stage: 'verify_unit',
      status: 'FAILED',
      durationMs: 3000,
      endedAt: '2026-12-24T01:00:15.000Z',
      detailSummary: 'test:unit',
    });
    recordCompletedSpanSafe(repo, {
      workOrderId: 'alpha-task',
      chatSessionId: 'c1',
      actor: 'M',
      stage: 'verify_unit',
      status: 'PASSED',
      durationMs: 2000,
      endedAt: '2026-12-24T01:00:25.000Z',
      detailSummary: 'test:unit',
    });
    // Live ball-holder on a parallel second task
    startExecutionSpanSafe(repo, {
      workOrderId: 'beta-task',
      chatSessionId: 'c2',
      actor: 'Q',
      stage: 'review_diff',
      startedAt: '2026-12-24T01:00:20.000Z',
      model: 'm-neon',
      detailSummary: 'audit running',
    });
    recordCompletedSpanSafe(repo, {
      workOrderId: 'repo-main',
      chatSessionId: 'c1',
      actor: 'R',
      stage: 'coord_inspect',
      status: 'PASSED',
      durationMs: 1500,
      inputTokens: 500,
      outputTokens: 100,
      costJpy: 1.5,
      endedAt: '2026-12-24T01:00:22.000Z',
      detailSummary: 'inspect c:\\secret\\file.ts',
    });

    const report = queryExecutionTelemetry(repo, { nowMs: Date.parse('2026-12-24T01:00:30.000Z') });
    const scoped = queryExecutionTelemetry(repo, { chatSessionId: 'c1', includeSidebar: true });
    expect(scoped.sidebar?.running).toEqual(['c2']);
    expect(scoped.activeBallHolders).toHaveLength(0);
    expect(report.activeBallHolders).toHaveLength(1);
    expect(report.activeBallHolders[0]).toMatchObject({
      workOrderId: 'beta-task',
      actor: 'Q',
      stage: 'review_diff',
      elapsedMs: 10_000,
    });
    expect(report.workerFanOut).toEqual({
      totalTasks: 3,
      activeWorkers: 1,
      activeByActor: { Q: 1 },
    });
    expect(report.totals.spanCount).toBe(5);
    expect(report.totals.totalTokens).toBe(3500);
    expect(report.totals.costJpy).toBe(13.84);

    // Chronological order: oldest firstStartedAt at top -> newest at bottom
    // (`beta-task` started at 01:00:20.000Z; `repo-main` duration=1500ms ended 01:00:22.000Z -> started 01:00:20.500Z)
    expect(report.taskSummaries.map((t) => t.workOrderId)).toEqual(['alpha-task', 'beta-task', 'repo-main']);
    expect(report.taskSummaries.find((t) => t.workOrderId === 'beta-task')?.status).toBe('RUNNING');

    // Process-type breakdown (`実装` / `コードテスト` / `調査` / `レビュー単体`) in chronological order
    expect(report.processSummaries.map((p) => `${p.workOrderId}:${p.category}`)).toEqual([
      'alpha-task:実装',
      'alpha-task:コードテスト',
      'beta-task:レビュー単体',
      'repo-main:調査',
    ]);
    const alphaTest = report.processSummaries.find((p) => p.workOrderId === 'alpha-task' && p.category === 'コードテスト');
    expect(alphaTest).toMatchObject({ count: 2, totalDurationMs: 5000, status: 'PASSED' });

    const verifyStage = report.stageSummary.find((s) => s.stage === 'verify_unit');
    expect(verifyStage).toMatchObject({
      actor: 'M',
      count: 2,
      passedCount: 1,
      failedCount: 1,
      totalDurationMs: 5000,
      avgDurationMs: 2500,
    });

    expect(report.mermaid).toContain('flowchart LR');
    expect(report.mermaid).toContain('R: Inspect ×1');
    expect(report.mermaid).toContain('M: verify ×2');
    expect(report.mermaid).toContain('Q: audit ×1"]:::active');
    expect(report.mermaid).not.toContain('c:\\secret');

    const md = renderExecutionTelemetryMarkdown(report);
    expect(md).toContain('```mermaid');
    expect(md).toContain('#### Tasks and processes in execution order');
    expect(md).toContain('#### Stage totals');
    expect(md).toContain('beta-task');

    // Rounding boundary: 479.7s must format as `8m 00s`, never `7m 60s`.
    recordCompletedSpanSafe(repo, {
      workOrderId: 'round-task',
      actor: 'A',
      stage: 'run',
      status: 'PASSED',
      durationMs: 479_700,
      endedAt: '2026-12-24T01:08:00.000Z',
    });
    const roundMd = renderExecutionTelemetryMarkdown(queryExecutionTelemetry(repo, { slug: 'round-task' }));
    expect(roundMd).toContain('8m 00s');
    expect(roundMd).not.toContain('7m 60s');

    // Sub-spans must populate subStageSummary/subStagesByTask without double-counting totals/taskSummaries/processSummaries.
    const parentSpan = startExecutionSpanSafe(repo, {
      workOrderId: 'sub-task',
      chatSessionId: 'c-sub',
      actor: 'A',
      stage: 'run',
      startedAt: '2026-12-24T02:00:00.000Z',
    });
    finishExecutionSpanSafe(repo, parentSpan, {
      status: 'PASSED',
      endedAt: '2026-12-24T02:00:20.000Z',
      durationMs: 20_000,
      inputTokens: 1000,
      outputTokens: 200,
      costJpy: 5,
    });
    recordCompletedSpanSafe(repo, {
      workOrderId: 'sub-task',
      chatSessionId: 'c-sub',
      actor: 'R',
      stage: 'scout',
      status: 'PASSED',
      durationMs: 4_000,
      endedAt: '2026-12-24T01:59:59.000Z',
    });
    recordCompletedSpanSafe(repo, {
      workOrderId: 'sub-task',
      chatSessionId: 'c-sub',
      parentSpanId: parentSpan,
      actor: 'A',
      stage: 'agy_boot',
      status: 'PASSED',
      durationMs: 3_000,
      endedAt: '2026-12-24T02:00:03.000Z',
    });
    recordCompletedSpanSafe(repo, {
      workOrderId: 'sub-task',
      chatSessionId: 'c-sub',
      parentSpanId: parentSpan,
      actor: 'A',
      stage: 'implement_edit',
      status: 'PASSED',
      durationMs: 12_000,
      endedAt: '2026-12-24T02:00:15.000Z',
      inputTokens: 500,
      costJpy: 2,
    });
    const subReport = queryExecutionTelemetry(repo, { slug: 'sub-task', nowMs: Date.parse('2026-12-24T02:01:00.000Z') });
    expect(subReport.totals.spanCount).toBe(2);
    expect(subReport.totals.totalDurationMs).toBe(24_000);
    expect(subReport.totals.costJpy).toBe(5);
    expect(subReport.processSummaries.map((p) => `${p.workOrderId}:${p.category}`)).toEqual([
      'sub-task:調査',
      'sub-task:実装',
    ]);
    expect(subReport.subStageSummary.map((s) => s.stage)).toEqual(['implement_edit', 'agy_boot']);
    expect(subReport.subStagesByTask['sub-task']?.map((s) => s.stage)).toEqual(['implement_edit', 'agy_boot']);
    withStateDb(repo, (db) => {
      const allSubTaskSpans = db.listExecutionSpans({ workOrderId: 'sub-task' });
      const topOnlySubTaskSpans = db.listExecutionSpans({ workOrderId: 'sub-task', topLevelOnly: true });
      expect(allSubTaskSpans.length).toBe(4);
      expect(topOnlySubTaskSpans.length).toBe(2);
      expect(topOnlySubTaskSpans.every((s) => s.parentSpanId === null)).toBe(true);
    }, { readonly: true });
    const subMd = renderExecutionTelemetryMarkdown(subReport);
    expect(subMd).toContain('#### Bottlenecks by phase');
    expect(subMd).toContain('`implement_edit`');
    expect(subMd).toContain('`agy_boot`');

    const filtered = queryExecutionTelemetry(repo, { slug: 'alpha-task', nowMs: Date.parse('2026-12-24T01:00:30.000Z') });
    expect(filtered.taskSummaries.map((t) => t.workOrderId)).toEqual(['alpha-task']);
    expect(filtered.activeBallHolders).toEqual([]);

    // Governance telemetry (escalations, alerts, rulings, human decision requests, inspections)
    withStateDb(repo, (db) => {
      db.upsertProtocolMessage({
        id: 'pm-esc-1',
        kind: 'scope_escalation',
        workOrderId: 'alpha-task',
        revision: 1,
        baselineHash: null,
        headSha: null,
        status: 'open',
        payloadJson: '{}',
        createdAt: '2026-12-24T01:00:26.000Z',
        updatedAt: '2026-12-24T01:00:26.000Z',
      });
      db.upsertProtocolMessage({
        id: 'pm-alert-1',
        kind: 'product_quality_alert',
        workOrderId: 'beta-task',
        revision: 1,
        baselineHash: null,
        headSha: null,
        status: 'resolved',
        payloadJson: '{}',
        createdAt: '2026-12-24T01:00:27.000Z',
        updatedAt: '2026-12-24T01:00:27.000Z',
      });
      db.upsertProtocolMessage({
        id: 'pm-hreq-1',
        kind: 'human_decision_request',
        workOrderId: 'alpha-task',
        revision: 1,
        baselineHash: null,
        headSha: null,
        status: 'pending',
        payloadJson: '{}',
        createdAt: '2026-12-24T01:00:28.000Z',
        updatedAt: '2026-12-24T01:00:28.000Z',
      });
      db.insertProductRuling({
        id: 'rul-1',
        authorityTier: 'tier2_orchestrator',
        triggerKind: 'scope_escalation',
        triggerId: 'pm-esc-1',
        affectedWorkOrders: ['alpha-task'],
        decisionSummary: 'Expand scope',
        rationale: 'Needed for fix',
        criteriaUpdates: [],
        humanDecisionRef: null,
        createdAt: '2026-12-24T01:00:29.000Z',
      });
      db.insertProductRuling({
        id: 'rul-2',
        authorityTier: 'tier3_human',
        triggerKind: 'human_decision_request',
        triggerId: 'pm-hreq-1',
        affectedWorkOrders: ['beta-task'],
        decisionSummary: 'Approve policy',
        rationale: 'User approved',
        criteriaUpdates: [],
        humanDecisionRef: 'pm-hreq-1',
        createdAt: '2026-12-24T01:00:30.000Z',
      });
    });
    const govReport = queryExecutionTelemetry(repo, { nowMs: Date.parse('2026-12-24T01:00:35.000Z') });
    expect(govReport.governance).toEqual({
      escalationCount: 1,
      openEscalationCount: 1,
      alertCount: 1,
      openAlertCount: 0,
      decisionCount: 2,
      tier2DecisionCount: 1,
      tier3DecisionCount: 1,
      humanDecisionRequestCount: 1,
      pendingHumanDecisionCount: 1,
      inspectCount: 2,
      escalationsByWorkOrder: { 'alpha-task': 1 },
    });
    const govMd = renderExecutionTelemetryMarkdown(govReport);
    expect(govMd).toContain('Orchestrator decisions:');
    expect(govMd).toContain('Escalations: 1 (open: 1)');
    expect(govMd).toContain('Decisions: 2 (O:1 / H:1)');

    // Interactions, hotspots, integration stats, and timeline events
    withStateDb(repo, (db) => {
      db.upsertProtocolMessage({
        id: 'pm-fb-1',
        kind: 'code_review_feedback',
        workOrderId: 'alpha-task',
        revision: 1,
        baselineHash: null,
        headSha: null,
        status: 'open',
        payloadJson: JSON.stringify({ feedback: 'Fix leak at c:\\secret\\path.ts' }),
        createdAt: '2026-12-24T01:00:31.000Z',
        updatedAt: '2026-12-24T01:00:31.000Z',
      });
      db.upsertProtocolMessage({
        id: 'pm-qv-1',
        kind: 'review_result',
        workOrderId: 'alpha-task',
        revision: 1,
        baselineHash: null,
        headSha: null,
        status: 'rejected',
        payloadJson: JSON.stringify({ verdict: 'Needs rework' }),
        createdAt: '2026-12-24T01:00:32.000Z',
        updatedAt: '2026-12-24T01:00:32.000Z',
      });
      db.upsertProtocolMessage({
        id: 'pm-io-1',
        kind: 'integration_outcome',
        workOrderId: 'beta-task',
        revision: 1,
        baselineHash: null,
        headSha: null,
        status: 'merged',
        payloadJson: JSON.stringify({ summary: 'Merged cleanly' }),
        createdAt: '2026-12-24T01:00:33.000Z',
        updatedAt: '2026-12-24T01:00:33.000Z',
      });
    });
    recordCompletedSpanSafe(repo, {
      workOrderId: 'alpha-task',
      actor: 'A',
      stage: 'run_fix',
      status: 'PASSED',
      durationMs: 2500,
      endedAt: '2026-12-24T01:00:34.000Z',
      detailSummary: 'fix unit test',
    });
    const ixReport = queryExecutionTelemetry(repo, { nowMs: Date.parse('2026-12-24T01:00:40.000Z') });
    expect(ixReport.taskInteractions['alpha-task']).toMatchObject({
      workOrderId: 'alpha-task',
      directivesFromO: 2, // base 1 + 1 ruling
      requestsToO: 2, // scope_escalation + human_decision_request
      openRequestsToO: 2,
      reviewFeedbackCount: 1,
      reworkCount: 2, // forge_fix(1) + max(forge_blind_fix(0), feedback(1))
      isHotspot: true,
    });
    expect(ixReport.taskInteractions['repo-main']).toBeUndefined();
    expect(ixReport.integrationInteractions).toMatchObject({
      productReviewCount: 1,
      integrationOutcomeCount: 1,
      alertCount: 1,
      openAlertCount: 0,
      rejectedCount: 1,
    });
    expect(ixReport.integrationInteractions.exchangesByWorkOrder['alpha-task']).toBe(1);
    expect(ixReport.integrationInteractions.exchangesByWorkOrder['beta-task']).toBe(2);

    const decisionEvents = ixReport.timelineEvents.filter((e) => e.category === 'decision');
    const logEvents = ixReport.timelineEvents.filter((e) => e.category === 'log');
    expect(decisionEvents.length).toBeGreaterThanOrEqual(7);
    expect(logEvents.length).toBeGreaterThanOrEqual(7);
    // Chronological order & path sanitization
    for (let i = 1; i < ixReport.timelineEvents.length; i += 1) {
      expect(ixReport.timelineEvents[i]!.timestamp >= ixReport.timelineEvents[i - 1]!.timestamp).toBe(true);
    }
    expect(JSON.stringify(ixReport.timelineEvents)).not.toContain('c:\\secret');
    expect(renderExecutionTelemetryMarkdown(ixReport)).toContain('Hotspots:');

    // Filtered query scopes timeline events & interactions to requested slug
    const alphaIx = queryExecutionTelemetry(repo, { slug: 'alpha-task', nowMs: Date.parse('2026-12-24T01:00:40.000Z') });
    expect(Object.keys(alphaIx.taskInteractions)).toEqual(['alpha-task']);
    expect(alphaIx.timelineEvents.every((e) => e.workOrderId === 'alpha-task')).toBe(true);

    expect(buildSwarmMermaidDiagram([])).toContain('idle');
    expect(computeSpanUsage(undefined, undefined)).toEqual({ inputTokens: 0, cachedTokens: 0, outputTokens: 0, costJpy: 0 });
  });

  it('renders Mermaid state classes safely without inline styles and attaches host-rendered SVG in AutoDrain', async () => {
    const mmd = [
      'flowchart LR',
      '  A["Impl"]:::active --> B["Done"]:::done --> C["Err"]:::failed --> D["Other"]:::bogus',
      '  class B blocked',
    ].join('\n');
    const out = renderMermaidSvg(mmd);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.svg).toContain('mmd-node mmd-state-active');
    expect(out.svg).toContain('mmd-node mmd-state-blocked');
    expect(out.svg).toContain('mmd-node mmd-state-failed');
    expect(out.svg).not.toContain('bogus');
    expect(out.svg).not.toContain('style=');

    const emitted: Array<{ mermaidSvg?: string | undefined }> = [];
    const ctrl = new OrchestratorAutoDrainController({
      getRepoRoot: () => 'c:/fake/repo',
      getCliPath: () => undefined,
      isEnabled: () => false,
      runCliFn: async () => ({
        items: [],
        activeSessions: [],
        plan: { launchable: [], deferred: [], activeCounts: { design: 0, impl: 0, merge: 0 } },
        telemetry: {
          generatedAt: '2026-12-24T00:00:00.000Z',
          activeBallHolders: [],
          workerFanOut: { totalTasks: 1, activeWorkers: 0, activeByActor: {} },
          stageSummary: [],
          taskSummaries: [],
          totals: { spanCount: 1, totalDurationMs: 100, inputTokens: 10, cachedTokens: 0, outputTokens: 5, totalTokens: 15, costJpy: 0.1 },
          mermaid: 'flowchart LR\n  H(["H"]) --> O["O"]:::done',
        },
      }) as never,
      onStateChange: (s) => emitted.push({ mermaidSvg: s.telemetry?.mermaidSvg }),
      onItemNotification: () => undefined,
    });
    ctrl.start();
    await new Promise((r) => setTimeout(r, 20));
    ctrl.dispose();
    expect(emitted.some((e) => typeof e.mermaidSvg === 'string' && e.mermaidSvg.includes('mmd-state-done'))).toBe(true);
  });

  it('scopes queryExecutionTelemetry strictly to chatSessionId and auto-attributes worker spans', () => {
    const repo = mkRepo();
    withStateDb(repo, (db) => {
      db.upsertWorkOrder({
        id: 'wo-owned',
        revision: 1,
        title: 'Owned Task',
        purpose: 'Owned by s-other',
        acceptanceCriteria: ['works'],
        domainIds: ['core'],
        publicContracts: [],
        dependsOn: [],
        nonGoals: [],
        status: 'ACTIVE',
        rulingRef: null,
        baselineHash: 'hash1',
        physicalScopeGlobs: ['src/a.ts'],
        complexity: 'simple',
        attachmentIds: [],
        sessionId: 's-other',
        createdAt: '2026-12-24T01:00:00.000Z',
        updatedAt: '2026-12-24T01:00:00.000Z',
      });
      db.upsertOrchestratorItem({
        id: 'orch-owned',
        slug: 'wo-owned',
        title: 'Owned Task',
        requestText: 'req',
        sourceChatId: 's-other',
        complexity: 'simple',
        stage: 'IMPLEMENTING',
        scopeGlobs: ['src/a.ts'],
        dependsOn: [],
        gatePolicy: { designApproval: 'auto', mergeApproval: 'manual' },
        priority: 1,
        activeSessionId: null,
        specPath: null,
        blockedReason: null,
        createdAt: '2026-12-24T01:00:00.000Z',
        updatedAt: '2026-12-24T01:00:01.000Z',
      });
      db.upsertProtocolMessage({
        id: 'pm-other-alert',
        kind: 'product_quality_alert',
        workOrderId: 'wo-owned',
        revision: 1,
        baselineHash: null,
        headSha: null,
        status: 'open',
        payloadJson: JSON.stringify({ reason: 'alert on s-other' }),
        createdAt: '2026-12-24T01:00:02.000Z',
        updatedAt: '2026-12-24T01:00:02.000Z',
      });
      db.insertProductRuling({
        id: 'rul-other',
        authorityTier: 'tier2_orchestrator',
        triggerKind: 'product_quality_alert',
        triggerId: 'pm-other-alert',
        affectedWorkOrders: ['wo-owned'],
        decisionSummary: 'Pause owned',
        rationale: 'testing isolation',
        criteriaUpdates: [],
        humanDecisionRef: null,
        createdAt: '2026-12-24T01:00:03.000Z',
      });
      // Legacy worker span with null chatSessionId owned via work_orders / orchestrator_items
      db.insertExecutionSpan({
        spanId: 'span-legacy-null',
        chatSessionId: null,
        workOrderId: 'wo-owned',
        revision: 1,
        parentSpanId: null,
        actor: 'A',
        stage: 'run',
        status: 'RUNNING',
        startedAt: '2026-12-24T01:00:04.000Z',
        endedAt: null,
        durationMs: null,
        inputTokens: 0,
        cachedTokens: 0,
        outputTokens: 0,
        costJpy: 0,
        attemptNo: 1,
        model: 'm',
        detailSummary: 'legacy',
      });
    });

    // New span without explicit chatSessionId auto-attributes to s-other via work_orders.session_id
    const autoSpanId = startExecutionSpanSafe(repo, {
      workOrderId: 'wo-owned',
      actor: 'M',
      stage: 'verify_unit',
      startedAt: '2026-12-24T01:00:05.000Z',
    });
    expect(autoSpanId).toBeTruthy();

    const emptyView = queryExecutionTelemetry(repo, { chatSessionId: 's-empty', nowMs: Date.parse('2026-12-24T01:00:10.000Z') });
    expect(emptyView.chatSessionId).toBe('s-empty');
    expect(emptyView.taskSummaries).toEqual([]);
    expect(emptyView.activeBallHolders).toEqual([]);
    expect(emptyView.timelineEvents).toEqual([]);
    expect(emptyView.governance).toMatchObject({
      escalationCount: 0,
      alertCount: 0,
      decisionCount: 0,
      humanDecisionRequestCount: 0,
      inspectCount: 0,
    });

    const otherView = queryExecutionTelemetry(repo, { chatSessionId: 's-other', nowMs: Date.parse('2026-12-24T01:00:10.000Z') });
    expect(otherView.chatSessionId).toBe('s-other');
    expect(otherView.taskSummaries.map((t) => t.workOrderId)).toEqual(['wo-owned']);
    expect(otherView.activeBallHolders).toHaveLength(2);
    expect(otherView.governance.alertCount).toBe(1);
    expect(otherView.governance.openAlertCount).toBe(1);
    expect(otherView.governance.decisionCount).toBe(1);
    expect(otherView.timelineEvents.length).toBeGreaterThanOrEqual(4);
  });

  it('tracks live verify_unit parent span and rolls child step spans into subStageSummary without double counting', () => {
    const repo = mkRepo();
    const t0 = '2026-12-24T09:44:00.000Z';
    const verifySpanId = startExecutionSpanSafe(repo, {
      workOrderId: 'wo-verify',
      actor: 'M',
      stage: 'verify_unit',
      startedAt: t0,
      detailSummary: 'verify (fast)',
    });
    expect(verifySpanId).toBeTruthy();

    const liveView = queryExecutionTelemetry(repo, {
      slug: 'wo-verify',
      nowMs: Date.parse('2026-12-24T09:44:30.000Z'),
    });
    expect(liveView.activeBallHolders).toHaveLength(1);
    expect(liveView.activeBallHolders[0]).toMatchObject({
      spanId: verifySpanId,
      workOrderId: 'wo-verify',
      actor: 'M',
      stage: 'verify_unit',
      elapsedMs: 30_000,
    });

    finishExecutionSpanSafe(repo, verifySpanId, {
      status: 'PASSED',
      endedAt: '2026-12-24T09:45:00.000Z',
      durationMs: 60_000,
      detailSummary: 'build, unit',
    });
    recordCompletedSpanSafe(repo, {
      workOrderId: 'wo-verify',
      actor: 'M',
      stage: 'verify_unit',
      parentSpanId: verifySpanId,
      status: 'PASSED',
      durationMs: 12_000,
      endedAt: '2026-12-24T09:45:00.000Z',
      detailSummary: 'build',
    });
    recordCompletedSpanSafe(repo, {
      workOrderId: 'wo-verify',
      actor: 'M',
      stage: 'verify_unit',
      parentSpanId: verifySpanId,
      status: 'PASSED',
      durationMs: 48_000,
      endedAt: '2026-12-24T09:45:00.000Z',
      detailSummary: 'unit',
    });

    const doneView = queryExecutionTelemetry(repo, {
      slug: 'wo-verify',
      nowMs: Date.parse('2026-12-24T09:45:05.000Z'),
    });
    expect(doneView.activeBallHolders).toEqual([]);
    const topVerify = doneView.stageSummary.find((s) => s.stage === 'verify_unit');
    expect(topVerify).toMatchObject({
      stage: 'verify_unit',
      actor: 'M',
      count: 1,
      totalDurationMs: 60_000,
    });
    expect(doneView.totals.spanCount).toBe(1);
    expect(doneView.totals.totalDurationMs).toBe(60_000);
    const subVerify = doneView.subStageSummary.find((s) => s.stage === 'verify_unit');
    expect(subVerify).toMatchObject({
      stage: 'verify_unit',
      actor: 'M',
      count: 2,
      totalDurationMs: 60_000,
    });
  });

  it('aggregates hourlyBuckets (inferMs vs localMs + attachment rollups), actorSummaries, and sanitized integration batches', () => {
    const repo = mkRepo();
    const hour1Start = '2026-12-25T01:10:00.000Z';
    const hour1End = '2026-12-25T01:10:30.000Z';
    const hour1Verify = '2026-12-25T01:20:00.000Z';
    const hour2Start = '2026-12-25T03:05:00.000Z';
    const attTime = '2026-12-25T01:40:00.000Z';

    const sInfer = startExecutionSpanSafe(repo, {
      workOrderId: 'task-alpha',
      chatSessionId: 's-v4',
      actor: 'A',
      stage: 'run',
      startedAt: hour1Start,
    });
    finishExecutionSpanSafe(repo, sInfer, {
      status: 'PASSED',
      endedAt: hour1End,
      durationMs: 30_000,
      inputTokens: 1200,
      cachedTokens: 300,
      outputTokens: 400,
      costJpy: 4.2,
    });
    recordCompletedSpanSafe(repo, {
      workOrderId: 'task-alpha',
      chatSessionId: 's-v4',
      actor: 'M',
      stage: 'verify_unit',
      status: 'FAILED',
      durationMs: 12_000,
      endedAt: hour1Verify,
    });
    recordCompletedSpanSafe(repo, {
      workOrderId: 'task-beta',
      chatSessionId: 's-v4',
      actor: 'Q',
      stage: 'review_diff',
      status: 'PASSED',
      durationMs: 8_000,
      inputTokens: 500,
      cachedTokens: 0,
      outputTokens: 200,
      costJpy: 1.8,
      endedAt: hour2Start,
    });

    withStateDb(repo, (db) => {
      db.insertSessionAttachment({
        id: 'att-img-1',
        sessionId: 's-v4',
        orderIndex: 1,
        mediaType: 'image/png',
        sizeBytes: 245_000,
        sha256: 'abc123',
        physicalPath: 'c:\\secret\\img.png',
        createdAt: attTime,
      });
      db.upsertIntegrationBatch({
        batchId: 'b-fail-1',
        chatSessionId: 's-v4',
        chatWorktreeSlug: 'chat-s-v4',
        stagingSlug: 'stage-b-fail-1',
        stagingBranch: 'crucible/stage-b-fail-1',
        baseCommitSha: 'deadbeef',
        status: 'FAILED',
        stagedSlugs: ['task-alpha', 'task-beta'],
        integrationHeadSha: 'cafebabe',
        triageAttempts: 2,
        failureReason: 'Failed at c:\\secret\\repo\\src\\a.ts',
        createdAt: '2026-12-25T02:00:00.000Z',
        updatedAt: '2026-12-25T03:10:00.000Z',
      });
      db.upsertIntegrationBatch({
        batchId: 'b-other-1',
        chatSessionId: 's-other',
        chatWorktreeSlug: 'chat-s-other',
        stagingSlug: null,
        stagingBranch: null,
        baseCommitSha: null,
        status: 'PROMOTED',
        stagedSlugs: ['other-wo'],
        integrationHeadSha: null,
        triageAttempts: 0,
        failureReason: null,
        createdAt: '2026-12-25T03:00:00.000Z',
        updatedAt: '2026-12-25T03:05:00.000Z',
      });
    });

    const report = queryExecutionTelemetry(repo, {
      chatSessionId: 's-v4',
      nowMs: Date.parse('2026-12-25T03:15:00.000Z'),
    });

    expect(report.hourlyBuckets).toHaveLength(2);
    const b1 = report.hourlyBuckets![0]!;
    const b2 = report.hourlyBuckets![1]!;
    expect(b1).toMatchObject({
      spans: 2,
      failCount: 1,
      inferMs: 30_000,
      localMs: 12_000,
      inputTokens: 1200,
      cachedTokens: 300,
      outputTokens: 400,
      attachmentBytes: 245_000,
      attachmentCount: 1,
    });
    expect(b1.byTask['task-alpha']).toEqual({
      inferMs: 30_000,
      localMs: 12_000,
      spans: 2,
      failCount: 1,
    });
    expect(b2).toMatchObject({
      spans: 1,
      failCount: 0,
      inferMs: 8_000,
      localMs: 0,
      attachmentBytes: 0,
      attachmentCount: 0,
    });
    expect(report.attachments).toEqual([
      {
        id: 'att-img-1',
        mediaType: 'image/png',
        sizeBytes: 245_000,
        createdAt: attTime,
        hourKey: b1.hourKey,
      },
    ]);
    expect(report.actorSummaries?.map((a) => a.actor)).toEqual(['A', 'M', 'Q']);
    expect(report.actorSummaries?.find((a) => a.actor === 'M')).toMatchObject({
      count: 1,
      failedCount: 1,
      totalDurationMs: 12_000,
    });
    expect(report.batches).toHaveLength(1);
    expect(report.batches![0]).toMatchObject({
      batchId: 'b-fail-1',
      status: 'FAILED',
      stagedSlugs: ['task-alpha', 'task-beta'],
      triageAttempts: 2,
    });
    expect(report.batches![0]!.failureReason).not.toContain('c:\\secret');
  });

  it('extractProtocolDetail joins up to 2 finding summaries with round prefix and redacts paths within 260 chars', () => {
    const payload = JSON.stringify({
      roundNumber: 2,
      maxRounds: 3,
      findings: [
        { summary: 'Missing trait on c:\\secret\\repo\\EngineTests.cs' },
        { summary: 'Budget check conflates static cache initialization across suites' },
        { summary: 'Third finding should be omitted' },
      ],
    });
    const detail = extractProtocolDetail(payload);
    expect(detail).toBeTruthy();
    expect(detail!).toContain('round 2/3: ');
    expect(detail!).toContain(' / Budget check conflates static cache initialization across suites');
    expect(detail!).not.toContain('c:\\secret');
    expect(detail!).not.toContain('Third finding');
    expect(detail!.length).toBeLessThanOrEqual(260);
  });
});

it('closes only unfinished inspection spans in the cancelled chat turn', async () => {
  const { runCli } = await import('../../../src/cli.js');
  const repo = mkRepo();
  const start = Date.now() - 10000;
  const add = (id: string, offset: number, stage: 'coord_inspect' | 'coord_turn' = 'coord_inspect') =>
    startExecutionSpanSafe(repo, { workOrderId: 'chat-' + id, chatSessionId: id, actor: 'R', stage,
      startedAt: new Date(start + offset).toISOString() })!;
  const first = add('s-one', 1), second = add('s-one', 2), completed = add('s-one', 3);
  const untouched = [add('s-other', 1), add('s-one', -5), add('s-one', 5001), add('s-one', 3, 'coord_turn')];
  finishExecutionSpanSafe(repo, completed, { status: 'PASSED' });
  for (const count of [2, 0]) {
    let output = '';
    expect(await runCli(['coord-interrupt', '--session', 's-one', '--started-ms', String(start), '--ended-ms', String(start + 5000)],
      { cwd: repo, env: {}, writeOut: text => { output += text; } })).toBe(0);
    expect(JSON.parse(output)).toEqual({ halted: count });
  }
  const spans = withStateDb(repo, db => db.listExecutionSpans(), { readonly: true });
  expect(spans.filter(s => s.status === 'HALTED').map(s => s.spanId).sort()).toEqual([first, second].sort());
  expect(spans.filter(s => s.status === 'RUNNING').map(s => s.spanId).sort()).toEqual(untouched.sort());
  expect(spans.find(s => s.spanId === completed)?.status).toBe('PASSED');
});
