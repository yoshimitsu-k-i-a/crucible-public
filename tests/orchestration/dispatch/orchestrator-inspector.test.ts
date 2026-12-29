import { parseEnvironment } from '../../../src/infrastructure/environment/environment-profile.js';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureChatWorktree, listLogicalChatWorktrees } from '../../../src/execution/worktree/chat-worktree.js';
import { DEFAULT_CONFIG } from '../../../src/config.js';
import {
  createInspectorActivityState,
  createInspectorAdaptiveTimeoutProbe,
  DEFAULT_INSPECT_SOFT_TIMEOUT_MS,
  extractAddedWorkspaceMutations,
  INSPECTIONS_REL_DIR,
  OrchestratorInspectionJobManager,
  runOrchestratorCapturePreset,
  runOrchestratorInspection,
  sanitizeInspectorTextForOrchestrator,
  type OrchestratorInspectionRunResult,
} from '../../../src/orchestration/dispatch/orchestrator-inspector.js';
import {
  buildReadOnlyInspectPermissions,
  READ_ONLY_INSPECT_DENY_RULES,
} from '../../../src/execution/runners/agy-runner.js';
import {
  handleMcpJsonRpcRequest,
  handleMcpJsonRpcRequestAsync,
  runOrchestratorMcpServer,
} from '../../../src/orchestration/dispatch/orchestrator-mcp.js';
import { containsPhysicalPathLeak, getOrchestratorLogicalView } from '../../../src/governance/protocol/protocol-ledger.js';
import { ProcessRunError } from '../../../src/execution/runners/process-runner.js';
import { withStateDb } from '../../../src/infrastructure/database/state-db.js';

const tempDirs: string[] = [];

function makeTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-insp-'));
  tempDirs.push(dir);
  const git = (...args: string[]): string =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test User');
  fs.writeFileSync(path.join(dir, 'README.md'), '# Demo\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'ESSENTIAL.md'), '# Essential\nKeep blindness strict.\n', 'utf8');
  fs.mkdirSync(path.join(dir, 'docs', 'ontology'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'docs', 'ontology', 'core.md'),
    [
      '# Ontology: Core',
      '- **Status:** active',
      '- **AppliesTo:** src/**',
      '## Responsibility',
      'Core logic.',
      '## Public Contracts',
      '- `core-api` | Public contract.',
      '## Product Invariants',
      '- [blocking] `core.blind` | Keep O blind.',
      '',
    ].join('\n'),
    'utf8',
  );
  git('add', '.');
  git('commit', '-m', 'init');
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('orchestrator dual-channel read-only inspector & logical chat worktrees', () => {
  it('lists provisioned chat worktrees logically with zero physical path leaks', async () => {
    const repo = makeTempGitRepo();
    const init = await ensureChatWorktree({ repoRoot: repo, sessionId: 's-alpha01' });
    expect(init.created).toBe(true);

    // Dirty one file in the worktree (must appear only as dirtyCount: 1, never filename).
    fs.writeFileSync(path.join(init.worktreePath, 'secret-impl.ts'), 'export const x = 1;\n', 'utf8');

    const logicalList = listLogicalChatWorktrees(repo);
    expect(logicalList).toEqual([
      {
        worktreeId: 'chat-s-alpha01',
        sessionId: 's-alpha01',
        provisioned: true,
        dirtyCount: 1,
        aheadCount: 0,
        behindMainCount: 0,
        hasChanges: true,
        conflictCount: 0,
      },
    ]);
    const listJson = JSON.stringify(logicalList);
    expect(containsPhysicalPathLeak(listJson)).toBe(false);
    expect(listJson).not.toContain('secret-impl');
    expect(listJson).not.toContain(init.worktreePath);
    expect(listJson).not.toContain('crucible/chat-s-alpha01');

    const worldView = getOrchestratorLogicalView(repo);
    expect(worldView.chatWorktrees).toEqual(logicalList);
    expect(containsPhysicalPathLeak(JSON.stringify(worldView.chatWorktrees))).toBe(false);
  });

  it('sanitizes O-facing inspection output aggressively while persisting full evidence for H', async () => {
    const leaked =
      'Checked C:\\Sandbox\\crucible\\src\\foo.ts#L12-L30, docs/ontology/core.md:10, scripts/run.mjs, and foo.yaml.\n```ts\nconst x = 1;\n```\n  at doThing (src/foo.ts:12:4)';
    const cleaned = sanitizeInspectorTextForOrchestrator(leaked);
    expect(containsPhysicalPathLeak(cleaned)).toBe(false);
    expect(cleaned).not.toContain('C:\\Sandbox');
    expect(cleaned).not.toContain('src/foo.ts');
    expect(cleaned).not.toContain('docs/ontology/core.md');
    expect(cleaned).not.toContain('foo.yaml');
    expect(cleaned).not.toContain('#L12');
    expect(cleaned).not.toContain('```');

    const repo = makeTempGitRepo();
    const init = await ensureChatWorktree({ repoRoot: repo, sessionId: 's-beta02' });
    const capturedCwds: string[] = [];

    const result = await runOrchestratorInspection({
      repoRoot: repo,
      sessionId: 's-beta02',
      question: 'Was the chat worktree created and clean?',
      runner: async (req) => {
        capturedCwds.push(req.cwd);
        return {
          observedModel: 'test-inspector-model',
          parsedJson: {
            confidence: 'high',
            logicalSummary: 'Worktree is provisioned. Also saw leak src/internal.ts#L42 and C:\\repo\\secret.ts.',
            logicalFindings: ['Clean state verified at docs/ontology/core.md#L1-L5.', 'Zero conflicts detected.'],
            humanReportMarkdown: 'Verified in [README.md](README.md#L1) — worktree exists and is clean.',
            evidenceRefs: [
              { path: 'README.md#L1', note: 'Baseline doc present' },
              { path: '../escape.ts', note: 'Must be dropped' },
              { path: 'C:\\abs\\bad.ts', note: 'Must be dropped' },
            ],
          },
        };
      },
    });

    // Binds R cwd deterministically to the session worktree
    expect(capturedCwds).toEqual([path.resolve(init.worktreePath)]);

    // Channel 1 (O-facing): strictly blind, omits humanReportMarkdown and evidenceRefs
    expect(result.logical.targetScope).toBe('session_worktree');
    expect(result.logical.worktreeId).toBe('chat-s-beta02');
    expect(result.logical.evidenceDeliveredToHuman).toBe(true);
    expect(result.logical.evidenceCount).toBe(1);
    expect(containsPhysicalPathLeak(JSON.stringify(result.logical))).toBe(false);
    expect(JSON.stringify(result.logical)).not.toContain('README.md');
    expect(JSON.stringify(result.logical)).not.toContain('humanReportMarkdown');
    expect(JSON.stringify(result.logical)).not.toContain('evidenceRefs');

    // Channel 2 (H-facing): persisted atomically with safe evidence refs only
    expect(result.evidence.reportRelPath.startsWith(`${INSPECTIONS_REL_DIR}/`)).toBe(true);
    expect(result.evidence.evidenceRefs).toEqual([{ path: 'README.md#L1', note: 'Baseline doc present' }]);
    const savedJson = path.join(repo, '.crucible-runtime', 'inspections', `${result.evidence.inspectionId}.json`);
    const savedMd = path.join(repo, '.crucible-runtime', 'inspections', `${result.evidence.inspectionId}.md`);
    expect(fs.existsSync(savedJson)).toBe(true);
    expect(fs.existsSync(savedMd)).toBe(true);
    expect(fs.readFileSync(savedMd, 'utf8')).toContain('[README.md](README.md#L1)');

    // Falls back cleanly to repo_main when session has no provisioned worktree
    const fallbackCwds: string[] = [];
    const fallback = await runOrchestratorInspection({
      repoRoot: repo,
      sessionId: 's-missing',
      question: 'Check main.',
      runner: async (req) => {
        fallbackCwds.push(req.cwd);
        return {
          observedModel: 'test-inspector-model',
          parsedJson: {
            confidence: 'medium',
            logicalSummary: 'Main repository checked.',
            logicalFindings: [],
            humanReportMarkdown: 'Checked main.',
            evidenceRefs: [],
          },
        };
      },
    });
    expect(fallbackCwds).toEqual([path.resolve(repo)]);
    expect(fallback.logical.targetScope).toBe('repo_main');
    expect(fallback.logical.worktreeId).toBeNull();
  });

  it('dispatches coord_inspect asynchronously and drains in-flight requests before EOF exit', async () => {
    const repo = makeTempGitRepo();

    // Synchronous handler rejects coord_inspect cleanly
    const syncRes = handleMcpJsonRpcRequest(repo, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'coord_inspect', arguments: { question: 'check' } },
    });
    expect((syncRes?.result as { isError?: boolean }).isError).toBe(true);

    // Async handler returns ONLY logical payload
    const asyncRes = await handleMcpJsonRpcRequestAsync(
      repo,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'coord_inspect', arguments: { question: 'check async', sessionId: 's-async' } },
      },
      {
        inspectFn: async () => ({
          logical: {
            inspectionId: 'insp_1',
            targetScope: 'repo_main',
            worktreeId: null,
            observedAt: '2026-12-23T12:00:00.000Z',
            confidence: 'high',
            logicalSummary: 'All green.',
            logicalFindings: ['No issues.'],
            evidenceDeliveredToHuman: true,
            evidenceCount: 1,
          },
          evidence: {
            inspectionId: 'insp_1',
            sessionId: 's-async',
            worktreeId: null,
            targetScope: 'repo_main',
            question: 'check async',
            observedAt: '2026-12-23T12:00:00.000Z',
            confidence: 'high',
            humanReportMarkdown: 'SECRET_H_ONLY_REPORT src/secret.ts',
            evidenceRefs: [{ path: 'src/secret.ts', note: 'secret' }],
            reportRelPath: '.crucible-runtime/inspections/insp_1.md',
          },
        }),
      },
    );
    const contentText = (asyncRes?.result as { content: Array<{ text: string }> }).content[0]!.text;
    expect(contentText).toContain('All green.');
    expect(contentText).not.toContain('SECRET_H_ONLY_REPORT');
    expect(contentText).not.toContain('src/secret.ts');

    // EOF-before-completion safety in runOrchestratorMcpServer
    const origStdin = process.stdin;
    const origWrite = process.stdout.write.bind(process.stdout);
    const linesOut: string[] = [];
    const fakeIn = Readable.from([
      `${JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'coord_inspect', arguments: { question: 'slow' } } })}\n`,
    ]);
    Object.defineProperty(process, 'stdin', { value: fakeIn, configurable: true });
    process.stdout.write = ((chunk: unknown) => {
      linesOut.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      await runOrchestratorMcpServer(repo, {
        inspectFn: async () => {
          await new Promise((r) => setTimeout(r, 40));
          return {
            logical: {
              inspectionId: 'insp_slow',
              targetScope: 'repo_main',
              worktreeId: null,
              observedAt: '2026-12-23T12:00:00.000Z',
              confidence: 'high',
              logicalSummary: 'Delayed OK.',
              logicalFindings: [],
              evidenceDeliveredToHuman: true,
              evidenceCount: 0,
            },
            evidence: {
              inspectionId: 'insp_slow',
              sessionId: null,
              worktreeId: null,
              targetScope: 'repo_main',
              question: 'slow',
              observedAt: '2026-12-23T12:00:00.000Z',
              confidence: 'high',
              humanReportMarkdown: 'done',
              evidenceRefs: [],
              reportRelPath: '.crucible-runtime/inspections/insp_slow.md',
            },
          };
        },
      });
    } finally {
      Object.defineProperty(process, 'stdin', { value: origStdin, configurable: true });
      process.stdout.write = origWrite;
    }
    expect(linesOut).toHaveLength(1);
    expect(linesOut[0]).toContain('Delayed OK.');
  });

  it('uses lightweight neon-low model with MCP-safe timeout, retries empty JSON once while recording failed-span usage, and does not retry timeouts', async () => {
    const repo = makeTempGitRepo();
    const calls: Array<{ model: string; effort: string; timeoutMs: number; prompt: string }> = [];

    const retried = await runOrchestratorInspection({
      repoRoot: repo,
      sessionId: 's-retry',
      question: 'Inspect retry behavior.',
      config: { ...DEFAULT_CONFIG, evaluatorTimeoutMs: 900_000 },
      runner: async (req) => {
        calls.push({ model: req.model, effort: req.effort, timeoutMs: req.timeoutMs, prompt: req.prompt });
        if (calls.length === 1) {
          const err = new ProcessRunError('Model returned empty output instead of JSON. (exitCode=0, completeResult=true, toolCalls=1)');
          err.observedModel = 'gemini-4-neon-low';
          err.usage = { inputTokens: 200, cachedInputTokens: 50, outputTokens: 20 };
          throw err;
        }
        return {
          observedModel: 'gemini-4-neon-low',
          usage: { inputTokens: 100, cachedInputTokens: 10, outputTokens: 30 },
          parsedJson: {
            confidence: 'high',
            logicalSummary: 'Recovered on retry.',
            logicalFindings: ['Second attempt succeeded.'],
            humanReportMarkdown: 'Recovered cleanly.',
            evidenceRefs: [],
          },
        };
      },
    });

    expect(retried.logical.logicalSummary).toBe('Recovered on retry.');
    expect(calls).toHaveLength(2);
    expect(calls[0]!.model).toBe('gemini-4-neon-low');
    expect(calls[0]!.effort).toBe('low');
    expect(calls[0]!.timeoutMs).toBe(DEFAULT_INSPECT_SOFT_TIMEOUT_MS);
    expect(calls[1]!.prompt).toContain('## Retry Notice');

    const spans = withStateDb(repo, (db) => db.listExecutionSpans({ limit: 10 }), { readonly: true });
    const failedSpan = spans.find((s) => s.status === 'FAILED');
    const passedSpan = spans.find((s) => s.status === 'PASSED');
    expect(failedSpan).toBeDefined();
    expect(failedSpan?.attemptNo).toBe(1);
    expect(failedSpan?.inputTokens).toBe(200);
    expect(failedSpan?.outputTokens).toBe(20);
    expect(failedSpan?.detailSummary).toContain('Model returned empty output instead of JSON.');
    expect(passedSpan?.attemptNo).toBe(2);

    // Timeout errors must NOT be retried
    let timeoutAttempts = 0;
    await expect(
      runOrchestratorInspection({
        repoRoot: repo,
        sessionId: 's-timeout',
        question: 'Should not retry timeout.',
        config: { ...DEFAULT_CONFIG, evaluatorTimeoutMs: 900_000 },
        runner: async () => {
          timeoutAttempts += 1;
          throw new ProcessRunError('Process timed out after 110000ms', { isTimeout: true });
        },
      }),
    ).rejects.toThrow(/timed out/i);
    expect(timeoutAttempts).toBe(1);

    // Deterministic headless permission denial errors must NOT be retried
    let permAttempts = 0;
    await expect(
      runOrchestratorInspection({
        repoRoot: repo,
        sessionId: 's-perm',
        question: 'Should not retry headless permission denial.',
        config: { ...DEFAULT_CONFIG, evaluatorTimeoutMs: 900_000 },
        runner: async () => {
          permAttempts += 1;
          throw new ProcessRunError(
            'Headless permission denied: Model returned empty output instead of JSON. (exitCode=0, completeResult=true, toolCalls=1, stderr="agy: no output produced — a tool required the \\"command\\" permission that headless mode cannot prompt for, so it was auto-denied.")',
          );
        },
      }),
    ).rejects.toThrow(/headless mode cannot prompt for/i);
    expect(permAttempts).toBe(1);
  });

  it('respects config.models.inspector provider dispatch and extracts protocol telemetry details for alert/decision/feedback payloads', async () => {
    const { resolveInspectorModel } = await import('../../../src/orchestration/dispatch/orchestrator-inspector.js');
    const { extractProtocolDetail } = await import('../../../src/observability/telemetry/execution-telemetry.js');
    const resolved = resolveInspectorModel({
      ...DEFAULT_CONFIG,
      models: {
        ...DEFAULT_CONFIG.models,
        inspector: { provider: 'codex', model: 'gpt-6.3-astra', effort: 'high', timeoutMs: 45_000 },
      },
    });
    expect(resolved).toEqual({ provider: 'codex', model: 'gpt-6.3-astra', effort: 'high', timeoutMs: 45_000 });

    const repo = makeTempGitRepo();
    await expect(
      runOrchestratorInspection({
        repoRoot: repo,
        question: 'Unsupported provider check',
        config: {
          ...DEFAULT_CONFIG,
          models: {
            ...DEFAULT_CONFIG.models,
            inspector: { provider: 'claude', model: 'claude-opus-5-6', effort: 'low' },
          },
        },
      }),
    ).rejects.toThrow(/does not support read-only repository inspection/i);

    expect(extractProtocolDetail(JSON.stringify({ productImpactSummary: 'Batch review blocked on scope gap' }))).toBe('Batch review blocked on scope gap');
    expect(extractProtocolDetail(JSON.stringify({ decisionSummary: 'Waived non-blocking style note' }))).toBe('Waived non-blocking style note');
    expect(extractProtocolDetail(JSON.stringify({ roundNumber: 2, maxRounds: 2, findings: [{ summary: 'Missing boundary check' }] }))).toBe('round 2/2: Missing boundary check');
  });

  it('extends inspector while test/build tool or OS CPU is active, stops on error loops or true stalls', async () => {
    let nowMs = 10_000;
    const activity = createInspectorActivityState(() => nowMs);
    activity.recordEvent({ kind: 'tool', stepIndex: 1, toolName: 'run_command', state: 'running', detail: 'npm test' });

    nowMs = 100_000;
    let cpu = 200;
    const probe = createInspectorAdaptiveTimeoutProbe({
      activity,
      softTimeoutMs: 90_000,
      extensionMs: 90_000,
      silenceThresholdMs: 180_000,
      testSilenceThresholdMs: 300_000,
      deltaWaitMs: 10,
      now: () => nowMs,
      sampleActivity: async () => {
        cpu += 40;
        return { rootAlive: true, processCount: 3, totalCpuMs: cpu, activeProcessNames: ['node.exe', 'vitest'], observedAtMs: nowMs };
      },
    });
    expect(
      await probe({ elapsedMs: 90_000, softTimeoutMs: 90_000, extensionCount: 0, stdoutLength: 0, stderrLength: 0, pid: 555, lastOutputAgeMs: 90_000 }),
    ).toMatchObject({ action: 'extend', extendMs: 90_000, reason: expect.stringContaining('test/build command active') });

    // Even with zero CPU delta, active test/build command within testSilenceThresholdMs extends
    const waitingTestProbe = createInspectorAdaptiveTimeoutProbe({
      activity,
      softTimeoutMs: 90_000,
      extensionMs: 90_000,
      silenceThresholdMs: 180_000,
      testSilenceThresholdMs: 300_000,
      deltaWaitMs: 10,
      now: () => nowMs,
      sampleActivity: async () => ({ rootAlive: true, processCount: 2, totalCpuMs: 200, activeProcessNames: ['node.exe'], observedAtMs: nowMs }),
    });
    expect(
      await waitingTestProbe({ elapsedMs: 90_000, softTimeoutMs: 90_000, extensionCount: 0, stdoutLength: 0, stderrLength: 0, pid: 555, lastOutputAgeMs: 90_000 }),
    ).toMatchObject({ action: 'extend', reason: expect.stringContaining('300000ms threshold') });

    // Past testSilenceThresholdMs with zero CPU delta stops with diagnostic details
    nowMs = 350_000;
    expect(
      await waitingTestProbe({ elapsedMs: 340_000, softTimeoutMs: 90_000, extensionCount: 2, stdoutLength: 0, stderrLength: 0, pid: 555, lastOutputAgeMs: 340_000 }),
    ).toMatchObject({ action: 'stop', reason: expect.stringContaining('inspector stalled') });

    // Anti-loop stops immediately on 3 consecutive identical tool errors
    activity.recordEvent({ kind: 'tool', stepIndex: 1, toolName: 'run_command', state: 'error', detail: 'npm test' });
    activity.recordEvent({ kind: 'tool', stepIndex: 2, toolName: 'run_command', state: 'error', detail: 'npm test' });
    activity.recordEvent({ kind: 'tool', stepIndex: 3, toolName: 'run_command', state: 'error', detail: 'npm test' });
    expect(
      await probe({ elapsedMs: 90_000, softTimeoutMs: 90_000, extensionCount: 0, stdoutLength: 0, stderrLength: 0, pid: 555, lastOutputAgeMs: 1_000 }),
    ).toMatchObject({ action: 'stop', reason: expect.stringContaining('anti-loop') });
  });

  it('hands off slow coord_inspect jobs as RUNNING handles, enforces session isolation, and aborts on MCP EOF', async () => {
    const repo = makeTempGitRepo();
    const jobManager = new OrchestratorInspectionJobManager();
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((r) => { releaseSlow = r; });

    const startRes = await handleMcpJsonRpcRequestAsync(
      repo,
      {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'coord_inspect', arguments: { question: 'Measure full simulation suite', sessionId: 's-job1' } },
      },
      {
        sessionId: 's-job1',
        inspectionJobs: jobManager,
        inspectSyncWaitMs: 30,
        inspectFn: async (input) => {
          input.onActivity?.({
            toolCallCount: 2,
            isTestOrBuildRunning: true,
            lastActivitySummary: 'running test/build command in src/secret.ts',
            lastToolActivityAt: Date.now(),
          });
          await slowGate;
          return {
            logical: {
              inspectionId: input.inspectionId ?? 'insp_slow_job',
              targetScope: 'repo_main',
              worktreeId: null,
              observedAt: '2026-12-24T15:00:00.000Z',
              confidence: 'high',
              logicalSummary: 'Simulation suite finished cleanly.',
              logicalFindings: ['All checks passed.'],
              evidenceDeliveredToHuman: true,
              evidenceCount: 1,
            },
            evidence: {
              inspectionId: input.inspectionId ?? 'insp_slow_job',
              sessionId: 's-job1',
              worktreeId: null,
              targetScope: 'repo_main',
              question: input.question,
              observedAt: '2026-12-24T15:00:00.000Z',
              confidence: 'high',
              humanReportMarkdown: 'SECRET_REPORT',
              evidenceRefs: [],
              reportRelPath: '.crucible-runtime/inspections/insp_slow_job.md',
            },
          };
        },
      },
    );

    const runningText = (startRes?.result as { content: Array<{ text: string }> }).content[0]!.text;
    expect(containsPhysicalPathLeak(runningText)).toBe(false);
    expect(runningText).not.toContain('src/secret.ts');
    const runningPayload = JSON.parse(runningText) as { status: string; inspectionId: string; isTestOrBuildRunning: boolean; toolCallCount: number };
    expect(runningPayload.status).toBe('RUNNING');
    expect(runningPayload.isTestOrBuildRunning).toBe(true);
    expect(runningPayload.toolCallCount).toBe(2);

    // Cross-session polling must be denied
    const crossSessionRes = await handleMcpJsonRpcRequestAsync(
      repo,
      {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'coord_inspect', arguments: { inspectionId: runningPayload.inspectionId } },
      },
      { sessionId: 's-other', inspectionJobs: jobManager, inspectSyncWaitMs: 30 },
    );
    expect((crossSessionRes?.result as { isError?: boolean }).isError).toBe(true);

    // Same session polling completes cleanly after releasing gate
    releaseSlow();
    const doneRes = await handleMcpJsonRpcRequestAsync(
      repo,
      {
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: { name: 'coord_inspect', arguments: { inspectionId: runningPayload.inspectionId } },
      },
      { sessionId: 's-job1', inspectionJobs: jobManager, inspectSyncWaitMs: 500 },
    );
    const doneText = (doneRes?.result as { content: Array<{ text: string }> }).content[0]!.text;
    expect(doneText).toContain('Simulation suite finished cleanly.');
    expect(doneText).not.toContain('SECRET_REPORT');

    // runOrchestratorMcpServer aborts uncollected running inspection jobs on stdin EOF
    let observedAbort = false;
    const origStdin = process.stdin;
    const origWrite = process.stdout.write.bind(process.stdout);
    const fakeIn = Readable.from([
      `${JSON.stringify({ jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'coord_inspect', arguments: { question: 'long background run' } } })}\n`,
    ]);
    Object.defineProperty(process, 'stdin', { value: fakeIn, configurable: true });
    process.stdout.write = (() => true) as typeof process.stdout.write;
    try {
      await runOrchestratorMcpServer(repo, {
        inspectSyncWaitMs: 25,
        inspectFn: async (input) => {
          await new Promise<void>((resolve) => {
            if (input.signal?.aborted) { observedAbort = true; resolve(); return; }
            input.signal?.addEventListener('abort', () => { observedAbort = true; resolve(); }, { once: true });
          });
          throw new ProcessRunError('aborted');
        },
      });
    } finally {
      Object.defineProperty(process, 'stdin', { value: origStdin, configurable: true });
      process.stdout.write = origWrite;
    }
    expect(observedAbort).toBe(true);
  });

  it('fans out multiple inspections concurrently with waitSeconds=0 and polls mixed results via inspectionIds', async () => {
    const repo = makeTempGitRepo();
    const jobManager = new OrchestratorInspectionJobManager();
    const startedQuestions: string[] = [];
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });
    const secondGate = new Promise<void>((r) => { releaseSecond = r; });

    const inspectFn = async (input: Parameters<typeof runOrchestratorInspection>[0]): Promise<OrchestratorInspectionRunResult> => {
      startedQuestions.push(input.question);
      if (input.question === 'q-fast') await firstGate;
      if (input.question === 'q-slow') await secondGate;
      if (input.question === 'q-fail') throw new Error('boom in q-fail');
      return {
        logical: {
          inspectionId: input.inspectionId ?? 'insp_x',
          targetScope: 'repo_main',
          worktreeId: null,
          observedAt: '2026-12-25T00:00:00.000Z',
          confidence: 'high',
          logicalSummary: `done:${input.question}`,
          logicalFindings: [],
          evidenceDeliveredToHuman: true,
          evidenceCount: 0,
        },
        evidence: {
          inspectionId: input.inspectionId ?? 'insp_x',
          sessionId: input.sessionId ?? 's-fanout',
          targetScope: 'repo_main',
          worktreeId: null,
          question: input.question,
          observedAt: '2026-12-25T00:00:00.000Z',
          confidence: 'high',
          humanReportMarkdown: 'secret',
          evidenceRefs: [],
          reportRelPath: '.crucible-runtime/inspections/x.md',
        },
      };
    };

    // Non-blocking fan-out launch (waitSeconds: 0) starts all 3 concurrently without waiting.
    const launchRes = await handleMcpJsonRpcRequestAsync(
      repo,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'coord_inspect',
          arguments: {
            waitSeconds: 0,
            questions: [
              { question: 'q-fast', focusDomains: ['simulation'] },
              { question: 'q-slow', focusDomains: ['engine'] },
              { question: 'q-fail' },
            ],
          },
        },
      },
      { sessionId: 's-fanout', inspectionJobs: jobManager, inspectFn },
    );
    const launchPayload = JSON.parse(
      (launchRes?.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as { status: string; runningCount: number; runningInspectionIds: string[]; results: Array<{ status: string; inspectionId: string }> };

    expect(launchPayload.status).toBe('RUNNING');
    expect(startedQuestions.sort()).toEqual(['q-fail', 'q-fast', 'q-slow']);
    const allIds = launchPayload.results.map((r) => r.inspectionId);
    expect(allIds).toHaveLength(3);

    // Cross-session pollManyOrWait fails closed.
    const crossRes = await handleMcpJsonRpcRequestAsync(
      repo,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'coord_inspect', arguments: { inspectionIds: [allIds[0]!] } },
      },
      { sessionId: 's-other', inspectionJobs: jobManager, inspectSyncWaitMs: 50 },
    );
    expect((crossRes?.result as { isError: boolean }).isError).toBe(true);

    // Mutual exclusion rejected.
    const badCombo = await handleMcpJsonRpcRequestAsync(
      repo,
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'coord_inspect', arguments: { question: 'a', questions: [{ question: 'b' }] } },
      },
      { sessionId: 's-fanout', inspectionJobs: jobManager },
    );
    expect((badCombo?.result as { isError: boolean }).isError).toBe(true);

    // Release gates and collect mixed COMPLETED + FAILED batch via inspectionIds.
    releaseFirst();
    releaseSecond();
    const pollRes = await handleMcpJsonRpcRequestAsync(
      repo,
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'coord_inspect', arguments: { inspectionIds: allIds, waitSeconds: 2 } },
      },
      { sessionId: 's-fanout', inspectionJobs: jobManager },
    );
    const pollPayload = JSON.parse(
      (pollRes?.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as { status: string; completedCount: number; failedCount: number; runningCount: number; results: Array<{ status: string; logical?: { logicalSummary: string }; error?: string }> };
    expect(pollPayload.status).toBe('COMPLETED');
    expect(pollPayload.completedCount).toBe(2);
    expect(pollPayload.failedCount).toBe(1);
    expect(pollPayload.runningCount).toBe(0);
    expect(pollPayload.results[0]?.logical?.logicalSummary).toBe('done:q-fast');
    expect(pollPayload.results[1]?.logical?.logicalSummary).toBe('done:q-slow');
    expect(pollPayload.results[2]?.error).toContain('boom in q-fail');
    const polls = withStateDb(repo, db => db.listTaskEvents().filter(e => e.eventType === 'coord_inspect_poll'));
    expect(polls.map(p => p.slug)).toEqual(['chat-s-fanout']);
  });

  it('opens only allowlisted MCP observation tools in buildReadOnlyInspectPermissions while keeping write denials', () => {
    const defPerms = buildReadOnlyInspectPermissions();
    expect(defPerms.denyTools).toContain('call_mcp_tool');
    expect(defPerms.denyTools).toEqual([...READ_ONLY_INSPECT_DENY_RULES]);

    const optIn = buildReadOnlyInspectPermissions([
      'law-capture_capture/capture_screenshot',
      'mcp(law-capture_capture/capture_screenshot)',
      'mcp(*/*)',
      'bad',
    ]);
    expect(optIn.allowTools).toContain('mcp(law-capture_capture/capture_screenshot)');
    expect(optIn.allowTools.filter((r) => r.startsWith('mcp('))).toHaveLength(1);
    expect(optIn.denyTools).not.toContain('call_mcp_tool');
    expect(optIn.denyTools).toContain('write_file');
    expect(optIn.denyTools).toContain('edit_file');
    expect(optIn.denyTools).toContain('command(rm *)');
  });

  it('Phase 1: provisions isolated artifact dir, registers captured PNG as att_*, embeds image for Human UI, and guards workspace mutations', async () => {
    const repo = makeTempGitRepo();
    const sessionId = 's-cap01';
    const wt = await ensureChatWorktree({ repoRoot: repo, sessionId });
    const minimalPng = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    ]);
    const config = {
      ...DEFAULT_CONFIG,
      inspector: {
        allowMcpTools: ['mcp(law-capture_capture/capture_screenshot)'],
      },
    };
    let seenTargetDir: string | undefined;
    let seenArtifactDir: string | undefined;
    let seenAllowMcp: readonly string[] | undefined;

    const cleanRes = await runOrchestratorInspection({
      repoRoot: repo,
      sessionId,
      question: 'Capture a live hero screenshot from the session worktree.',
      config,
      runner: async (req) => {
        seenTargetDir = req.env?.['CRUCIBLE_INSPECT_TARGET_DIR'];
        seenArtifactDir = req.env?.['CRUCIBLE_INSPECT_ARTIFACT_DIR'];
        seenAllowMcp = req.allowMcpTools;
        expect(req.prompt).toContain(wt.worktreePath.replace(/\\/g, '/'));
        expect(req.prompt).toContain('mcp(law-capture_capture/capture_screenshot)');
        fs.writeFileSync(path.join(seenArtifactDir!, 'hero.png'), minimalPng);
        return {
          observedModel: 'gemini-4-neon-low',
          parsedJson: {
            confidence: 'high',
            logicalSummary: 'Captured live hero view with no structural issues.',
            logicalFindings: ['Silhouette matches requirements.'],
            humanReportMarkdown: '## Visual Capture\n\nLive hero view captured cleanly.',
            evidenceRefs: [],
          },
        };
      },
    });

    expect(path.resolve(seenTargetDir!)).toBe(path.resolve(wt.worktreePath));
    expect(seenArtifactDir).toContain(path.join('.crucible-runtime', 'inspections'));
    expect(seenAllowMcp).toEqual(['mcp(law-capture_capture/capture_screenshot)']);
    expect(cleanRes.logical.capturedArtifactCount).toBe(1);
    expect(cleanRes.logical.capturedAttachments).toHaveLength(1);
    expect(cleanRes.logical.capturedAttachments![0]!.attachmentId).toMatch(/^att_[a-f0-9]+$/);
    expect(cleanRes.logical.unexpectedWorkspaceMutations).toBeUndefined();
    expect(containsPhysicalPathLeak(JSON.stringify(cleanRes.logical))).toBe(false);
    expect(cleanRes.evidence.humanReportMarkdown).toContain(`![hero.png](${INSPECTIONS_REL_DIR}/${cleanRes.logical.inspectionId}/artifacts/hero.png)`);
    expect(cleanRes.evidence.evidenceRefs.some((r) => r.path.endsWith('/artifacts/hero.png'))).toBe(true);

    // Residual mutation outside .crucible-runtime/ is flagged; .crucible-runtime/ itself is ignored.
    expect(extractAddedWorkspaceMutations('?? .crucible-runtime/x.json\n', '?? .crucible-runtime/y.json\n')).toEqual([]);
    const dirtyRes = await runOrchestratorInspection({
      repoRoot: repo,
      sessionId,
      question: 'Check residual mutation detection.',
      config,
      runner: async (req) => {
        fs.writeFileSync(path.join(req.cwd, 'override.cfg'), 'leftover=1\n', 'utf8');
        return {
          observedModel: 'gemini-4-neon-low',
          parsedJson: {
            confidence: 'medium',
            logicalSummary: 'Inspection finished.',
            logicalFindings: [],
            humanReportMarkdown: 'Finished inspection.',
            evidenceRefs: [],
          },
        };
      },
    });
    expect(dirtyRes.logical.unexpectedWorkspaceMutations).toBe(1);
    expect(dirtyRes.logical.logicalFindings.some((f) => f.includes('unexpected workspace change'))).toBe(true);
    expect(containsPhysicalPathLeak(JSON.stringify(dirtyRes.logical))).toBe(false);
    expect(dirtyRes.evidence.unexpectedWorkspaceMutations).toEqual(['override.cfg']);
    expect(dirtyRes.evidence.humanReportMarkdown).toContain('override.cfg');
  });

  it('checks the requested Worktree before capture and never prepares main as a fallback', async () => {
    const repoRoot = makeTempGitRepo();
    const sessionId = 's-envcheck';
    const config = {
      ...DEFAULT_CONFIG,
      environment: parseEnvironment({ profiles: { shot: { verify: [{ fileExists: 'app.dll' }] } } }),
      inspector: { capturePresets: [{ id: 'shot', command: 'node capture.js', environmentProfile: 'shot' }] },
    };
    fs.writeFileSync(path.join(repoRoot, 'app.dll'), 'wrong tree');
    let invoked = false;
    const capture = () => runOrchestratorCapturePreset({
      repoRoot, sessionId, config, presetId: 'shot',
      runCommandFn: async () => { invoked = true; return { exitCode: 0, stdout: '', stderr: '' }; },
    });
    await expect(capture()).rejects.toThrow('session worktree');
    await ensureChatWorktree({ repoRoot, sessionId });
    await expect(capture()).rejects.toThrow('Missing: app.dll');
    expect(invoked).toBe(false);
  });

  it('Phase 2: runs deterministic capture preset against session worktree, registers att_*, runs optional visual inspection, and hides command from O', async () => {
    const repo = makeTempGitRepo();
    const sessionId = 's-preset01';
    const wt = await ensureChatWorktree({ repoRoot: repo, sessionId });
    const minimalPng = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    ]);
    const config = {
      ...DEFAULT_CONFIG,
      inspector: {
        capturePresets: [
          {
            id: 'hero-shot',
            label: 'Hero Shot',
            description: 'Captures hero view PNG.',
            command: 'node scripts/secret-capture.mjs --out "{artifactDir}" --target "{targetDir}"',
            domains: ['core'],
            timeoutMs: 30_000,
          },
        ],
      },
    };

    const view = getOrchestratorLogicalView(repo, config, { sessionId });
    expect(view.inspectorCanCapture).toBe(true);
    expect(view.availableCapturePresets).toEqual([
      {
        id: 'hero-shot',
        label: 'Hero Shot',
        description: 'Captures hero view PNG.',
        domains: ['core'],
      },
    ]);
    expect(JSON.stringify(view.availableCapturePresets)).not.toContain('secret-capture');

    let seenAttachmentIds: readonly string[] = [];
    const res = await runOrchestratorCapturePreset({
      repoRoot: repo,
      presetId: 'hero-shot',
      sessionId,
      question: 'Evaluate overall framing and silhouette.',
      config,
      runCommandFn: async (req) => {
        expect(path.resolve(req.cwd)).toBe(path.resolve(wt.worktreePath));
        const artDir = req.env['CRUCIBLE_INSPECT_ARTIFACT_DIR']!;
        expect(req.args.join(' ')).toContain(artDir.replace(/\\/g, '/'));
        fs.writeFileSync(path.join(artDir, '01_hero.png'), minimalPng);
        return { exitCode: 0, stdout: 'captured 1 image', stderr: '' };
      },
      visualInspectFn: async (_root, params) => {
        seenAttachmentIds = params.attachmentIds;
        return {
          status: 'ok',
          available: true,
          inspectedAttachments: [],
          summary: 'Clean centered silhouette with balanced lighting.',
          images: [],
          differences: [],
        };
      },
    });

    expect(res.logical.status).toBe('PASSED');
    expect(res.logical.capturedArtifactCount).toBe(1);
    expect(res.logical.capturedAttachments).toHaveLength(1);
    expect(seenAttachmentIds).toEqual([res.logical.capturedAttachments[0]!.attachmentId]);
    expect(res.logical.visualSummary).toContain('Clean centered silhouette');
    expect(containsPhysicalPathLeak(JSON.stringify(res.logical))).toBe(false);
    expect(res.evidence.humanReportMarkdown).toContain(`![01_hero.png](${INSPECTIONS_REL_DIR}/${res.logical.inspectionId}/artifacts/01_hero.png)`);
    expect(fs.existsSync(path.join(repo, res.evidence.reportRelPath))).toBe(true);
  });
});
