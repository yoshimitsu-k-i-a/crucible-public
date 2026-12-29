import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { runCli, VALUE_FLAGS } from '../../../src/cli.js';
import {
  classifyForgeExitReason,
  DEFAULT_AUTO_RESUME_MAX_TIMEOUT_MS,
  DEFAULT_MAX_FORGE_RESUMES,
  DEFAULT_SURGEON_TIMEOUT_MS,
  ForgeCircuitBreakerError,
  getForgeHandoffRelPath,
  getForgeLogRelPath,
  resolveAutoResumeTimeoutMs,
  runForgeTask,
} from '../../../src/execution/forge/forge.js';
import { ProcessRunError } from '../../../src/execution/runners/process-runner.js';
import { cancelWorkOrder, issueOrReviseWorkOrder, requestHumanDecision, recordHumanDecision } from '../../../src/governance/protocol/protocol-ledger.js';
import { defaultImplWorker, runOrchestratorTick } from '../../../src/orchestration/dispatch/orchestrator-runner.js';
import { readTaskWorkerPid } from '../../../src/governance/protocol/lifecycle.js';
import type { Worker } from 'node:worker_threads';
import { withStateDb } from '../../../src/infrastructure/database/state-db.js';
import { readTaskStatus, renderOverviewMarkdown } from '../../../src/infrastructure/database/state-snapshot.js';
import type { CrucibleConfig } from '../../../src/types.js';
import { classifyContextPackCohort, readLedgerEntries, type UsageLedgerEntry } from '../../../src/observability/cost/usage-cost.js';
import { assertGitIdentity, runGit } from '../../../src/execution/worktree/git-client.js';
import { retryOrchestratorItem } from '../../../src/orchestration/queue/orchestrator.js';
import { cleanupTempDirs, createForgeTempRepoFactory } from '../../helpers/git-repo-fixture.js';

const tempDirs: string[] = [];
const forgeRepoFactory = createForgeTempRepoFactory();
const createTempGitRepo = () => forgeRepoFactory.createTempGitRepo(tempDirs);

afterEach(() => cleanupTempDirs(tempDirs));
afterAll(() => forgeRepoFactory.dispose());

describe('forge telemetry, persistent logs, WIP checkpoint/handoff, and circuit breaker', () => {
  async function prepareOrder(publicContracts: string[] = []) {
    const { repo, config } = await createTempGitRepo();
    fs.mkdirSync(path.join(repo, 'docs/ontology'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'docs/ontology/math.md'), [
      '# Ontology: Math', '- **Status:** active', '- **AppliesTo:** src/**',
      '## Responsibility', 'Compute squares.',
    ].join('\n'));
    const order = { id: 'changed-task', publicContracts, title: 'Runtime task', purpose: 'Implement square.',
      acceptanceCriteria: ['Returns the square of a number.'], domainIds: ['math'] };
    issueOrReviseWorkOrder(repo, order);
    return { repo, config, order };
  }

  it.each([1, 2])('refreshes a shared baseline at most once before launch (%i updates)', async updates => {
    const { repo, config, order } = await prepareOrder(['math-contract']);
    const current = () => withStateDb(repo, db => db.getWorkOrder(order.id))!;
    const before = current();
    let changes = 0, launches = 0;
    const result = runForgeTask({
      repoRoot: repo, slug: order.id, config, env: {}, noScout: true, progressMode: 'phase', maxResumes: 0,
      onProgress: msg => {
        if (msg.includes('surgeon implementing') && changes < updates) {
          issueOrReviseWorkOrder(repo, { ...order, id: 'sibling-' + ++changes });
        }
      },
      surgeonFn: async req => {
        launches++;
        expect(req.prompt).toContain(current().baselineHash.slice(0, 16));
        fs.writeFileSync(path.join(req.worktreePath, 'src/calc.ts'), 'export const square = (n: number) => n * n;\n');
        return { summary: 'ok', filesTouched: ['src/calc.ts'], conversationId: 'local' };
      },
    });
    if (updates === 2) await expect(result).rejects.toThrow('Stale WorkOrder');
    else await result;
    expect(changes).toBe(updates);
    expect(current().revision).toBe(before.revision);
    expect(current().baselineHash).not.toBe(before.baselineHash);
    expect(launches).toBe(updates === 1 ? 1 : 0);
  }, 30000);

  it('blocks a new worktree with a branch-specific missing identity before AI and allows retry', async () => {
    const { repo, order: { id: slug } } = await prepareOrder();
    const include = path.join(repo, '.git', 'branch-identity');
    fs.writeFileSync(include, '[user]\n email = ""\n');
    await runGit(repo, ['config', '--local', 'includeIf.onbranch:crucible/**.path', 'branch-identity']);
    const surgeonFn = vi.fn(async () => { throw new Error('Unexpected launch'); });
    try {
      vi.stubEnv('GIT_AUTHOR_EMAIL', undefined);
      vi.stubEnv('GIT_COMMITTER_EMAIL', undefined);
      await assertGitIdentity(repo);
      await runOrchestratorTick(repo, {
        autoRecover: true,
        adapters: { runImpl: (d, ctx) => defaultImplWorker(d, ctx, {
          runForge: p => runForgeTask({ ...p, noScout: true, surgeonFn }),
        }) },
      });
      const item = withStateDb(repo, db => db.getOrchestratorItemBySlug(slug));
      expect(item?.stage).toBe('BLOCKED');
      expect(item?.blockedReason).toContain('Git identity missing');
      expect(surgeonFn).not.toHaveBeenCalled();
      expect(readTaskWorkerPid(repo, slug)).toBeNull();
      expect(readTaskStatus(repo, slug)).toMatchObject({ phase: 'STARTED', verifyAttempts: 0 });
      fs.writeFileSync(include, '[user]\n email = worker@example.test\n');
      await assertGitIdentity(path.join(repo, '.crucible-runtime', 'worktrees', slug));
      expect(retryOrchestratorItem(repo, slug).stage).toBe('IMPL_QUEUED');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('uses effective Git identities without writing configuration or guessing missing values', async () => {
    const { repo } = await createTempGitRepo();
    await runGit(repo, ['config', '--local', 'user.useConfigOnly', 'true']);
    await runGit(repo, ['config', '--local', '--unset', 'user.email']);
    const config = path.join(repo, '.git', 'config');
    const before = fs.readFileSync(config, 'utf8');
    try {
      vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
      vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(repo, 'no-global-config'));
      vi.stubEnv('GIT_AUTHOR_EMAIL', undefined);
      vi.stubEnv('GIT_COMMITTER_EMAIL', undefined);
      await expect(assertGitIdentity(repo)).rejects.toThrow('Git identity missing (Author)');
      vi.stubEnv('GIT_AUTHOR_EMAIL', 'author@example.test');
      await expect(assertGitIdentity(repo)).rejects.toThrow('Git identity missing (Committer)');
      vi.stubEnv('GIT_COMMITTER_EMAIL', 'committer@example.test');
      await assertGitIdentity(repo);
      expect(fs.readFileSync(config, 'utf8')).toBe(before);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ['GIT_AUTHOR_NAME', 'Author'],
    ['GIT_COMMITTER_EMAIL', 'Committer'],
  ])('blocks before creating a worktree or launching AI when %s is blank', async (variable, role) => {
    const { repo, order } = await prepareOrder();
    const slug = order.id;
    const surgeonFn = vi.fn(async () => { throw new Error('Unexpected launch'); });
    try {
      vi.stubEnv(variable, ' ');
      await runOrchestratorTick(repo, {
        autoRecover: true,
        adapters: { runImpl: (d, ctx) => defaultImplWorker(d, ctx, {
          runForge: p => runForgeTask({ ...p, noScout: true, surgeonFn }),
        }) },
      });
      const item = withStateDb(repo, db => db.getOrchestratorItemBySlug(slug));
      expect(item?.stage).toBe('BLOCKED');
      expect(item?.blockedReason).toContain('Git identity missing (' + role + ')');
      expect(item?.blockedReason).not.toContain('forge@crucible.local');
      expect(surgeonFn).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(repo, '.crucible-runtime', 'worktrees', slug))).toBe(false);
      expect(readTaskStatus(repo, slug)).toBeNull();
      expect(readTaskWorkerPid(repo, slug)).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
    await assertGitIdentity(repo);
    expect(retryOrchestratorItem(repo, slug).stage).toBe('IMPL_QUEUED');
  });

  it.each(['hold', 'reject', 'reject-now', 'hold-abort', 'reject-after-abort', 'abort', 'cancel'] as const)('settles the queue and task when interrupted during indexing (%s)', async mode => {
    const { repo, order: { id: slug } } = await prepareOrder();
    const controller = new AbortController();
    let launched = false, interrupted = false, requestId = '';
    const interrupt = (worker: Worker) => worker.once('online', () => {
      interrupted = true;
      if (mode === 'abort') controller.abort();
      if (mode === 'cancel') cancelWorkOrder(repo, slug, 'stop indexing');
      if (mode === 'abort' || mode === 'cancel') return;
      requestId = requestHumanDecision(repo, {
        workOrderId: slug, summary: 'Check scope', reason: 'scope', options: ['approve', 'reject'],
      }).id;
      if (mode === 'reject-now') recordHumanDecision(repo, { requestId, approved: false, decisionSummary: 'Revise scope' });
      if (mode === 'hold-abort' || mode === 'reject-after-abort') controller.abort();
    });
    process.once('worker', interrupt);
    try {
      const tick = await runOrchestratorTick(repo, {
        signal: controller.signal, autoRecover: true,
        adapters: { runImpl: (d, ctx) => defaultImplWorker(d, ctx, {
          runForge: p => runForgeTask({ ...p, env: {}, noScout: true,
            surgeonFn: async () => { launched = true; throw new Error('Unexpected launch'); } }),
        }) },
      });
      if (mode === 'cancel') {
        expect(tick.results[0]?.session.status).toBe('CANCELLED');
        expect(tick.results[0]?.error).not.toContain('not RUNNING');
      }
    } finally {
      process.off('worker', interrupt);
    }
    expect(interrupted).toBe(true);
    expect(launched).toBe(false);
    expect(readTaskWorkerPid(repo, slug)).toBeNull();
    const item = () => withStateDb(repo, db => db.getOrchestratorItemBySlug(slug));
    expect(item()?.activeSessionId).toBeNull();
    const task = readTaskStatus(repo, slug);
    if (mode === 'cancel') {
      expect(item()?.stage).toBe('DISCARDED');
      expect(task).toBeNull();
    } else if (mode === 'abort') {
      expect(item()?.stage).toBe('VERIFY_FAILED');
      expect(task?.phase).toBe('VERIFY_FAILED');
      expect(task?.verifyAttempts).toBe(0);
    } else if (mode === 'reject-now') {
      expect(item()?.stage).toBe('BLOCKED');
      expect(item()?.blockedReason).toContain('Revise scope');
      expect(task?.phase).toBe('STARTED');
    } else {
      expect(item()?.stage).toBe('AWAITING_MERGE_APPROVAL');
      expect(task?.phase).toBe('STARTED');
      expect(item()?.blockedReason).toBe('Check scope');
      const approved = mode === 'hold' || mode === 'hold-abort';
      recordHumanDecision(repo, { requestId, approved, decisionSummary: 'Scope decision' });
      expect(item()?.stage).toBe(approved ? 'IMPL_QUEUED' : 'BLOCKED');
    }
  });

  it.each(['revision', 'cancel'] as const)('refuses to launch a worker when the ledger changes during preparation (%s)', async change => {
    const { repo, config, order } = await prepareOrder();
    let launched = false;
    await expect(runForgeTask({
      repoRoot: repo, slug: order.id, config, env: {},
      onProgress: msg => {
        if (change === 'cancel' && msg.includes('context-pack:')) {
          cancelWorkOrder(repo, order.id, 'cancel during preparation');
        } else if (change === 'revision' && msg.includes('start: changed-task')) {
          issueOrReviseWorkOrder(repo, { ...order, purpose: 'Reject non-finite inputs.' });
        }
      },
      surgeonFn: async () => { launched = true; throw new Error('Unexpected launch'); },
    })).rejects.toThrow('Stale WorkOrder');
    expect(launched).toBe(false);
  }, 30000);

  it('uses a local WorkOrder without committing it or overwriting a same-name document', async () => {
    const { repo, config } = await createTempGitRepo();
    const rel = '.crucible-runtime/work-orders/local-task.md';
    const doc = path.join(repo, 'specs/local-task.md');
    fs.mkdirSync(path.dirname(doc), { recursive: true });
    fs.writeFileSync(doc, 'Existing product documentation');
    fs.mkdirSync(path.join(repo, 'docs/ontology'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'docs/ontology/math.md'), [
      '# Ontology: Math', '- **Status:** active', '- **AppliesTo:** src/**',
      '## Responsibility', 'Compute squares.',
    ].join('\n'));
    const issued = issueOrReviseWorkOrder(repo, {
      id: 'local-task', title: 'Runtime task', purpose: 'Implement square.',
      acceptanceCriteria: ['Returns the square of a number.'], domainIds: ['math'],
    });
    expect(issued.specPath).toBe(rel);
    fs.unlinkSync(path.join(repo, rel));
    let wt = '';
    await runForgeTask({
      repoRoot: repo, slug: 'local-task', config, env: {},
      surgeonFn: async req => {
        wt = req.worktreePath;
        expect(req.prompt).toContain('Runtime task');
        fs.writeFileSync(path.join(wt, 'src/calc.ts'), 'export const square = (n: number) => n * n;\n');
        return { summary: 'ok', filesTouched: ['src/calc.ts'], conversationId: 'local' };
      },
    });
    expect(await runGit(wt, ['ls-files', rel, 'specs/local-task.md'])).toBe('');
    expect(fs.readFileSync(doc, 'utf8')).toBe('Existing product documentation');
  }, 30000);

  it('classifies exit reasons, resolves log/handoff paths, and records durationMs + exitReason on ledger entries', async () => {
    expect(DEFAULT_MAX_FORGE_RESUMES).toBe(2);
    expect(getForgeLogRelPath('demo-slug')).toBe('.crucible-runtime/forge-logs/demo-slug.log');
    expect(getForgeHandoffRelPath('demo-slug')).toBe('.crucible-runtime/forge-logs/demo-slug-handoff.md');

    const cases: Array<[unknown, string]> = [
      [new ForgeCircuitBreakerError('s', 2, 2), 'breaker'],
      [new ProcessRunError('timed out', { isTimeout: true }), 'timeout'],
      [new Error('Process timed out after 5000ms: agy'), 'timeout'],
      [new Error('HTTP 429 rate limit exceeded'), 'quota'],
      [new Error('unexpected failure'), 'crash'],
    ];
    for (const [err, expected] of cases) expect(classifyForgeExitReason(err)).toBe(expected);

    const { repo, config } = await createTempGitRepo();
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });

    // 1. Passing run -> Time Budget hint after 5 ordered markers + exitReason='completed' + durationMs
    fs.writeFileSync(path.join(repo, 'specs', 'tele-pass.md'), '# Pass\nImplement square.');
    let passPrompt = '';
    await runForgeTask({
      repoRoot: repo,
      slug: 'tele-pass',
      config,
      env: {},
      surgeonFn: async (req) => {
        passPrompt = req.prompt;
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export const square = (n: number) => n * n;\n');
        return { summary: 'ok', filesTouched: ['src/calc.ts'], conversationId: 'c-pass', usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 20 } };
      },
    });
    const markerOrder = ['Verification efficiency:', 'Concise Plan:', 'Minimal-Anchor Edits:', 'Concise Tests:', 'Checkpoint:', 'Time Budget:'];
    const idxs = markerOrder.map((m) => passPrompt.indexOf(m));
    idxs.forEach((idx, i) => {
      expect(idx).toBeGreaterThan(-1);
      if (i > 0) expect(idx).toBeGreaterThan(idxs[i - 1]!);
    });
    expect(passPrompt).toContain('20 min (1200000ms)');

    // 2. Verify failure (maxFixes=0) -> exitReason='verify_failed', untruncated task_events, quiet-mode persistent log
    fs.writeFileSync(path.join(repo, 'specs', 'tele-vfail.md'), '# VerifyFail\nBreak bad test.');
    const longDetailFail = `FAIL_DETAIL_${'x'.repeat(110)}_END`;
    const vfailConfig: CrucibleConfig = {
      ...config,
      verifyCommands: [{ name: 'test', command: `node -e "console.error('${longDetailFail}'); process.exit(1)"` }],
    };
    await runForgeTask({
      repoRoot: repo,
      slug: 'tele-vfail',
      config: vfailConfig,
      maxFixes: 0,
      progressMode: 'quiet',
      surgeonFn: async (req) => {
        req.onProgress?.({ kind: 'tool', stepIndex: 1, toolName: 'edit_file', state: 'running', detail: 'tests/bad.test.ts' });
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'bad2.ts'), 'export const BAD_TYPED = 1;\n');
        return { summary: 'wrote failing code', filesTouched: ['src/bad2.ts'], conversationId: 'c-vf', usage: { inputTokens: 200, cachedInputTokens: 0, outputTokens: 30 } };
      },
    });
    const vfLog = fs.readFileSync(path.join(repo, getForgeLogRelPath('tele-vfail')), 'utf8');
    expect(vfLog).toContain('=== forge start: slug=tele-vfail');
    expect(vfLog).toContain('[tool] edit_file: tests/bad.test.ts');
    expect(vfLog).toContain('[verify] step=test passed=false');
    const vfStatus = readTaskStatus(repo, 'tele-vfail');
    expect(vfStatus?.lastExitReason).toBe('verify_failed');
    expect(vfStatus?.lastLogPath).toBe(getForgeLogRelPath('tele-vfail'));
    expect(vfStatus?.note.length).toBeLessThanOrEqual(80);
    const vfEvent = withStateDb(repo, (db) => db.listTaskEvents({ slug: 'tele-vfail' }).find((e) => e.eventType === 'verify_failed'));
    expect(vfEvent?.detail).toContain(longDetailFail);
    expect(vfEvent?.detail).toContain(getForgeLogRelPath('tele-vfail'));

    // 3. Quota and crash errors with partial usage -> exitReason='quota' / 'crash'
    for (const [slug, errMsg, expectedReason] of [
      ['tele-quota', 'HTTP 429 rate limit exceeded', 'quota'],
      ['tele-crash', 'segfault in surgeon worker', 'crash'],
    ] as const) {
      fs.writeFileSync(path.join(repo, 'specs', `${slug}.md`), `# ${slug}`);
      await expect(runForgeTask({
        repoRoot: repo,
        slug,
        config,
        maxFixes: 0,
        surgeonFn: async () => {
          const e = new ProcessRunError(errMsg);
          e.usage = { inputTokens: 50, cachedInputTokens: 0, outputTokens: 5 };
          throw e;
        },
      })).rejects.toThrow();
      const entry = readLedgerEntries(repo).find((e): e is UsageLedgerEntry => e.kind === 'usage' && e.slug === slug);
      expect(entry?.exitReason).toBe(expectedReason);
      expect(typeof entry?.durationMs).toBe('number');
    }

    const passEntry = readLedgerEntries(repo).find((e): e is UsageLedgerEntry => e.kind === 'usage' && e.slug === 'tele-pass');
    const vfailEntry = readLedgerEntries(repo).find((e): e is UsageLedgerEntry => e.kind === 'usage' && e.slug === 'tele-vfail');
    expect(passEntry?.exitReason).toBe('completed');
    expect(typeof passEntry?.durationMs).toBe('number');
    expect(vfailEntry?.exitReason).toBe('verify_failed');
  });

  it('creates WIP checkpoint commits and bounded handoff notes on timeout/crash, injects into forge-resume, and cleans up on pass', async () => {
    const { repo, config } = await createTempGitRepo();
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'wip-handoff.md'), '# WIP Handoff\nImplement square.');

    let attempt = 0;
    const prompts: string[] = [];
    const res = await runForgeTask({
      repoRoot: repo,
      slug: 'wip-handoff',
      config,
      maxFixes: 1,
      surgeonFn: async (req) => {
        attempt += 1;
        prompts.push(req.prompt);
        if (attempt === 1) {
          for (let i = 1; i <= 18; i += 1) {
            req.onProgress?.({ kind: 'tool', stepIndex: i, toolName: 'read_file', state: 'running', detail: `src/f${i}.ts` });
          }
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'wip.ts'), 'export const STEP = 1;\n');
          const err = new ProcessRunError('Process timed out after 5000ms: agy', { isTimeout: true });
          err.usage = { inputTokens: 400, cachedInputTokens: 0, outputTokens: 40 };
          throw err;
        }
        // Verify WIP commit was made before auto-resume and worktree started clean
        const logOut = await runGit(req.worktreePath, ['log', '-1', '--pretty=%s']);
        expect(logOut).toBe('wip(wip-handoff): checkpoint after surgeon timeout');
        expect(await runGit(req.worktreePath, ['status', '--short'])).toBe('');
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export const square = (n: number) => n * n;\n');
        return { summary: 'finished from handoff', filesTouched: ['src/calc.ts'], conversationId: 'c-wip-2', usage: { inputTokens: 150, cachedInputTokens: 0, outputTokens: 20 } };
      },
    });

    expect(res.canMerge).toBe(true);
    expect(attempt).toBe(2);
    expect(prompts[1]).toContain('## Previous Checkpoint Handoff');
    withStateDb(repo, db => {
      const turns = db.listTaskEvents({ stream: 'measurements', slug: 'wip-handoff', order: 'asc' })
        .filter(e => e.eventType === 'forge_input').map(e => JSON.parse(e.detail!));
      expect(turns.map(t => t.autoResume)).toEqual([false, true]);
      expect(turns[1].promptChars.pack).toBe(turns[0].promptChars.pack);
      expect(db.listExecutionSpans({ workOrderId: 'wip-handoff' }).filter(s => s.stage === 'context_pack')).toHaveLength(1);
    });
    expect(prompts[1]).toContain('- **Exit Reason:** timeout');
    expect(prompts[1]).toContain('read_file: src/f18.ts');
    expect(prompts[1]).not.toContain('read_file: src/f1.ts');
    expect(prompts[1]).not.toContain('read_file: src/f3.ts');
    // Handoff file is deleted after pass
    expect(fs.existsSync(path.join(repo, getForgeHandoffRelPath('wip-handoff')))).toBe(false);
    const cpEvents = withStateDb(repo, (db) => db.listTaskEvents({ slug: 'wip-handoff' }).filter((e) => e.eventType === 'forge_checkpoint'));
    expect(cpEvents).toHaveLength(1);
    const wipUsage = readLedgerEntries(repo).filter((e): e is UsageLedgerEntry => e.kind === 'usage' && e.slug === 'wip-handoff');
    expect(wipUsage.map((e) => ({ role: e.role, exitReason: e.exitReason }))).toEqual([
      { role: 'run', exitReason: 'timeout' },
      { role: 'run-resume', exitReason: 'completed' },
    ]);

    // Crash checkpoint + oversized handoff truncation (<= 8000 chars) on subsequent resume
    fs.writeFileSync(path.join(repo, 'specs', 'crash-handoff.md'), '# Crash\nImplement square.');
    await expect(runForgeTask({
      repoRoot: repo,
      slug: 'crash-handoff',
      config,
      maxFixes: 0,
      surgeonFn: async (req) => {
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'partial.ts'), 'export const PARTIAL = 1;\n');
        throw new Error('boom during editing');
      },
    })).rejects.toThrow(/boom during editing/);

    const handoffAbs = path.join(repo, getForgeHandoffRelPath('crash-handoff'));
    expect(fs.existsSync(handoffAbs)).toBe(true);
    expect(fs.readFileSync(handoffAbs, 'utf8')).toContain('- **Exit Reason:** crash');
    fs.writeFileSync(handoffAbs, `${'# Large Handoff\n'}${'a'.repeat(9500)}\n`, 'utf8');

    let resumedPrompt = '';
    const crashResumed = await runForgeTask({
      repoRoot: repo,
      slug: 'crash-handoff',
      config,
      surgeonFn: async (req) => {
        resumedPrompt = req.prompt;
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export const square = (n: number) => n * n;\n');
        return { summary: 'recovered', filesTouched: ['src/calc.ts'], conversationId: 'c-crash-2' };
      },
    });
    expect(crashResumed.canMerge).toBe(true);
    const handoffAndRules = resumedPrompt.split('## Previous Checkpoint Handoff\n')[1]!;
    const injectedHandoff = handoffAndRules.split('\n\nIf domain write restrictions')[0]!;
    expect(handoffAndRules).toContain('WRITE_SCOPE_BLOCKED');
    expect(injectedHandoff).toMatch(/^# Large Handoff\na+\n\.\.\.\(truncated\)$/);
    expect(injectedHandoff.length).toBeLessThanOrEqual(8000);
    expect(injectedHandoff).toContain('...(truncated)');
    expect(fs.existsSync(handoffAbs)).toBe(false);
  });

  it('enforces cumulative forge-resume circuit breaker, overview breaker text, and CLI --max-resumes', async () => {
    expect(VALUE_FLAGS).toContain('--max-resumes');
    let helpOut = '';
    expect(await runCli(['--help'], { writeOut: (s) => { helpOut += s; } })).toBe(0);
    expect(helpOut).toContain('--max-resumes');

    const { repo, config } = await createTempGitRepo();
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'breaker-task.md'), '# Breaker\nImplement square.');

    for (const badArgs of [
      ['run', 'breaker-task', '--max-resumes', '--repo', repo],
      ['run', 'breaker-task', '--max-resumes', '-1', '--repo', repo],
      ['run', 'breaker-task', '--max-resumes', '1.5', '--repo', repo],
    ]) {
      await expect(runCli(badArgs)).rejects.toThrow(/--max-resumes/);
    }

    let invocations = 0;
    const crashFn = async (req: { worktreePath: string }) => {
      invocations += 1;
      fs.writeFileSync(path.join(req.worktreePath, 'src', 'WIP.ts'), `export const V = ${invocations};\n`);
      throw new Error(`crash #${invocations}`);
    };

    // Initial forge (resumeCount=0), resume #1 (resumeCount=1), resume #2 (resumeCount=2)
    await expect(runForgeTask({ repoRoot: repo, slug: 'breaker-task', config, maxFixes: 0, surgeonFn: crashFn })).rejects.toThrow(/crash #1/);
    await expect(runForgeTask({ repoRoot: repo, slug: 'breaker-task', config, maxFixes: 0, surgeonFn: crashFn })).rejects.toThrow(/crash #2/);
    expect(readTaskStatus(repo, 'breaker-task')?.resumeCount).toBe(1);
    await expect(runForgeTask({ repoRoot: repo, slug: 'breaker-task', config, maxFixes: 0, surgeonFn: crashFn })).rejects.toThrow(/crash #3/);
    expect(readTaskStatus(repo, 'breaker-task')?.resumeCount).toBe(2);
    expect(invocations).toBe(3);

    // Next resume hits default maxResumes=2 without invoking surgeonFn
    let tripped: unknown;
    try {
      await runForgeTask({ repoRoot: repo, slug: 'breaker-task', config, maxFixes: 0, surgeonFn: crashFn });
    } catch (err) {
      tripped = err;
    }
    expect(tripped).toBeInstanceOf(ForgeCircuitBreakerError);
    expect((tripped as ForgeCircuitBreakerError).exitReason).toBe('breaker');
    expect((tripped as ForgeCircuitBreakerError).resumeCount).toBe(2);
    expect((tripped as ForgeCircuitBreakerError).maxResumes).toBe(2);
    expect(invocations).toBe(3);

    const breakerStatus = readTaskStatus(repo, 'breaker-task');
    expect(breakerStatus?.phase).toBe('VERIFY_FAILED');
    expect(breakerStatus?.lastExitReason).toBe('breaker');
    expect(breakerStatus?.lastLogPath).toBe(getForgeLogRelPath('breaker-task'));
    expect(fs.readFileSync(path.join(repo, getForgeLogRelPath('breaker-task')), 'utf8')).toContain('[breaker]');
    expect(withStateDb(repo, (db) => db.listTaskEvents({ slug: 'breaker-task' }).some((e) => e.eventType === 'forge_breaker'))).toBe(true);
    const overviewMd = renderOverviewMarkdown(repo);
    expect(overviewMd).toContain('`forge-resume` サーキットブレーカー発動');
    expect(overviewMd).toContain('specs/breaker-task.md');
    expect(overviewMd).toContain('crucible discard breaker-task');

    // CLI --max-resumes 0 with --resume also trips ForgeCircuitBreakerError cleanly before invoking Surgeon
    await expect(runCli(['run', 'breaker-task', '--resume', '--max-resumes', '0', '--quiet', '--repo', repo], { env: {} })).rejects.toThrow(ForgeCircuitBreakerError);

    // Auto-resume after timeout also respects maxResumes=0
    fs.writeFileSync(path.join(repo, 'specs', 'auto-breaker.md'), '# Auto Breaker\nImplement square.');
    await expect(runForgeTask({
      repoRoot: repo,
      slug: 'auto-breaker',
      config,
      maxFixes: 1,
      maxResumes: 0,
      surgeonFn: async (req) => {
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'wip-ab.ts'), 'export const AB = 1;\n');
        const err = new ProcessRunError('Process timed out after 5000ms: agy', { isTimeout: true });
        err.conversationId = 'c-ab';
        throw err;
      },
    })).rejects.toThrow(ForgeCircuitBreakerError);
  });

  it('bounds auto-resume timeout, aborts 0-edit timeouts without resume, and uses fresh session + Context Pack after timeout', async () => {
    expect(DEFAULT_AUTO_RESUME_MAX_TIMEOUT_MS).toBe(900_000);
    for (const [input, expected] of [
      [DEFAULT_SURGEON_TIMEOUT_MS.simple, 360_000],
      [DEFAULT_SURGEON_TIMEOUT_MS.standard, 600_000],
      [DEFAULT_SURGEON_TIMEOUT_MS.complex, 900_000],
      [3_000_000, 900_000],
      [1, 1],
    ] as const) {
      expect(resolveAutoResumeTimeoutMs(input)).toBe(expected);
    }

    const { repo, config } = await createTempGitRepo();
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'zero-edit-to.md'), '# Zero Edit Timeout\n## Target Scope\n- `src/seed.ts`\n- `src/calc.ts`\n## Details\nUpdate `SEED`.');

    let zeroCalls = 0;
    const zeroPhases: string[] = [];
    await expect(runForgeTask({
      repoRoot: repo,
      slug: 'zero-edit-to',
      config,
      maxFixes: 1,
      progressMode: 'phase',
      onProgress: (l) => zeroPhases.push(l),
      surgeonFn: async () => {
        zeroCalls += 1;
        const err = new ProcessRunError('Process timed out after 720000ms: agy', { isTimeout: true });
        err.conversationId = 'conv-zero-to';
        throw err;
      },
    })).rejects.toThrow(/timed out/);

    expect(zeroCalls).toBe(1);
    expect(zeroPhases.some((p) => p.includes('surgeon timeout with 0 edits -> stopping without auto-resume'))).toBe(true);
    const zeroStatus = readTaskStatus(repo, 'zero-edit-to');
    expect(zeroStatus?.resumeCount ?? 0).toBe(0);
    expect(zeroStatus?.lastExitReason).toBe('timeout');
    expect(fs.readFileSync(path.join(repo, getForgeLogRelPath('zero-edit-to')), 'utf8')).toContain(
      '[forge] skipping auto-resume: timeout occurred with no worktree edits',
    );

    // Subsequent manual resume after timeout starts a fresh session and injects Context Pack
    let manualReq: { resumeId?: string; prompt: string } | undefined;
    const manualRes = await runForgeTask({
      repoRoot: repo,
      slug: 'zero-edit-to',
      config,
      resume: true,
      surgeonFn: async (req) => {
        manualReq = { prompt: req.prompt, ...(req.resumeConversationId ? { resumeId: req.resumeConversationId } : {}) };
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export const square = (n: number) => n * n;\n');
        return { summary: 'recovered fresh', filesTouched: ['src/calc.ts'], conversationId: 'conv-fresh-1' };
      },
    });
    expect(manualRes.canMerge).toBe(true);
    expect(manualRes.contextPack?.mode).toBe('sliced');
    expect(manualReq?.resumeId).toBeUndefined();
    expect(manualReq?.prompt).toContain('## Auto Context Pack (Tier 0/1)');

    // Crash -> resume (skips initial Context Pack) -> timeout with edit -> auto-resume drops resumeId & rebuilds Context Pack
    fs.writeFileSync(path.join(repo, 'specs', 'rebuilt-cp.md'), '# Rebuilt CP\n## Target Scope\n- `src/seed.ts`\n- `src/wip1.ts`\n- `src/wip2.ts`\n- `src/calc.ts`\n## Details\nUpdate `SEED`.');
    await expect(runForgeTask({
      repoRoot: repo,
      slug: 'rebuilt-cp',
      config,
      maxFixes: 0,
      surgeonFn: async (req) => {
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'wip1.ts'), 'export const W1 = 1;\n');
        const err = new ProcessRunError('HTTP 429 rate limit exceeded');
        err.conversationId = 'conv-crash-1';
        throw err;
      },
    })).rejects.toThrow(/HTTP 429 rate limit exceeded/);

    const turnReqs: Array<{ resumeId?: string; prompt: string }> = [];
    const rebuiltRes = await runForgeTask({
      repoRoot: repo,
      slug: 'rebuilt-cp',
      config,
      resume: true,
      maxFixes: 1,
      surgeonFn: async (req) => {
        turnReqs.push({ prompt: req.prompt, ...(req.resumeConversationId ? { resumeId: req.resumeConversationId } : {}) });
        if (turnReqs.length === 1) {
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'wip2.ts'), 'export const W2 = 2;\n');
          const err = new ProcessRunError('Process timed out after 720000ms: agy', { isTimeout: true });
          err.conversationId = 'conv-crash-1';
          throw err;
        }
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export const square = (n: number) => n * n;\n');
        return { summary: 'finished with rebuilt cp', filesTouched: ['src/calc.ts'], conversationId: 'conv-fresh-2' };
      },
    });
    expect(rebuiltRes.canMerge).toBe(true);
    const inputs = withStateDb(repo, db => db.listTaskEvents({ stream: 'measurements', slug: 'rebuilt-cp', order: 'asc' })
      .filter(e => e.eventType === 'forge_input').map(e => JSON.parse(e.detail!)));
    expect(inputs.map(i => i.autoResume)).toEqual([false, false, true]);
    expect(new Set(inputs.map(i => i.spanId)).size).toBe(3);
    expect(inputs.slice(1).map(({ promptChars: c }) => c.instructions + c.supporting + c.pack))
      .toEqual(turnReqs.map(r => r.prompt.length));
    expect(inputs[1].promptChars.pack).toBe(0);
    expect(inputs[2].promptChars.pack).toBeGreaterThan(0);
    const packSpans = withStateDb(repo, db => db.listExecutionSpans({ workOrderId: 'rebuilt-cp' })
      .filter(s => s.stage === 'context_pack'));
    expect(packSpans.find(s => s.parentSpanId === inputs[2].spanId)?.detailSummary).toContain(' files, ');
    expect(JSON.stringify(inputs)).not.toContain('conv-crash-1');
    expect(turnReqs).toHaveLength(2);
    expect(turnReqs[0]!.resumeId).toBe('conv-crash-1');
    expect(turnReqs[0]!.prompt).not.toContain('## Auto Context Pack');
    expect(turnReqs[1]!.resumeId).toBeUndefined();
    expect(turnReqs[1]!.prompt).toContain('## Auto Context Pack (Tier 0/1)');
  });

  it('persists Context Pack & 1-hop telemetry on forge and timeout forge-resume entries while omitting forge-fix', async () => {
    const { repo, config } = await createTempGitRepo();
    fs.writeFileSync(path.join(repo, 'src', 'dep-helper.ts'), 'export function helperSquare(n: number): number {\n  return n * n;\n}\n');
    fs.writeFileSync(path.join(repo, 'src', 'consumer.ts'), "import { helperSquare } from './dep-helper.js';\nexport const compute = (n: number) => helperSquare(n);\n");
    await runGit(repo, ['add', 'src/dep-helper.ts', 'src/consumer.ts']);
    await runGit(repo, ['commit', '-m', 'add dep helper and consumer']);

    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    const specBody = '# Context Pack Telemetry\n## Target Scope\n- `src/consumer.ts`\n- `src/calc.ts`\n## Details\nImplement `square` and keep `compute` aligned with `helperSquare`.';

    // 1. 1-hop enabled (default) + verify failure -> auto-fix: forge has 1hop-injected, forge-fix omits contextPack
    fs.writeFileSync(path.join(repo, 'specs', 'cp-1hop-on.md'), specBody);
    let onAttempt = 0;
    let initialChars = 0;
    const resOn = await runForgeTask({
      repoRoot: repo,
      slug: 'cp-1hop-on',
      config,
      maxFixes: 1,
      surgeonFn: async (req) => {
        onAttempt += 1;
        if (onAttempt === 1) initialChars = req.prompt.length;
        fs.writeFileSync(
          path.join(req.worktreePath, 'src', 'calc.ts'),
          onAttempt === 1 ? 'export const square = (n: number) => n + 1;\n' : 'export const square = (n: number) => n * n;\n',
        );
        return {
          summary: onAttempt === 1 ? 'bad impl' : 'fixed impl',
          filesTouched: ['src/calc.ts'],
          conversationId: 'conv-cp-1',
          usage: onAttempt === 1
            ? { inputTokens: 120, cachedInputTokens: 30, outputTokens: 20 }
            : { inputTokens: 80, cachedInputTokens: 20, outputTokens: 15 },
        };
      },
    });
    expect(resOn.canMerge).toBe(true);
    const onEntries = readLedgerEntries(repo).filter((e): e is UsageLedgerEntry => e.kind === 'usage' && e.slug === 'cp-1hop-on');
    expect(onEntries).toHaveLength(2);
    const forgeOn = onEntries.find((e) => e.role === 'run')!;
    const fixOn = onEntries.find((e) => e.role === 'run-fix')!;
    withStateDb(repo, db => {
      const events = db.listTaskEvents({ slug: 'cp-1hop-on' }).filter(e => e.eventType.startsWith('forge_') && e.eventType.endsWith('_requested'));
      expect(events.map(e => e.eventType)).toEqual(['forge_verify_requested', 'forge_fix_requested', 'forge_verify_requested']);
      const spans = db.listExecutionSpans({ workOrderId: 'cp-1hop-on' });
      expect(events.map(e => spans.find(s => s.spanId === e.detail)?.stage)).toEqual(['verify_unit', 'run_fix', 'verify_unit']);
    }, { readonly: true });
    expect(forgeOn.contextPack?.mode).toBe('sliced');
    expect(forgeOn.contextPack?.depSignaturesEnabled).toBe(true);
    expect(forgeOn.contextPack?.depSignatureFiles).toBeGreaterThanOrEqual(1);
    expect(forgeOn.contextPack?.depSignatureSymbols).toBeGreaterThanOrEqual(1);
    expect(forgeOn.contextPack?.depSignatureTokens).toBeGreaterThan(0);
    const chars = forgeOn.contextPack!.promptChars!;
    expect(chars.instructions + chars.supporting + chars.pack).toBe(initialChars);
    expect(chars.pack).toBeGreaterThan(0);
    expect(chars.repeated).toBeLessThan(initialChars);
    expect(classifyContextPackCohort(forgeOn.contextPack!)).toBe('1hop-injected');
    expect(fixOn.contextPack).toBeUndefined();

    // 2. 1-hop disabled -> cohort is 1hop-disabled
    fs.writeFileSync(path.join(repo, 'specs', 'cp-1hop-off.md'), specBody);
    await runForgeTask({
      repoRoot: repo,
      slug: 'cp-1hop-off',
      config: { ...config, context: { enable1HopSignatures: false } },
      surgeonFn: async (req) => {
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export const square = (n: number) => n * n;\n');
        return { summary: 'off impl', filesTouched: ['src/calc.ts'], conversationId: 'conv-cp-off', usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 10 } };
      },
    });
    const forgeOff = readLedgerEntries(repo).find((e): e is UsageLedgerEntry => e.kind === 'usage' && e.slug === 'cp-1hop-off' && e.role === 'run')!;
    expect(forgeOff.contextPack?.depSignaturesEnabled).toBe(false);
    expect(forgeOff.contextPack?.depSignatureFiles).toBe(0);
    expect(classifyContextPackCohort(forgeOff.contextPack!)).toBe('1hop-disabled');

    // 3. Crash -> resume (skips initial CP) -> timeout -> auto-resume rebuilds CP and records it on forge-resume
    fs.writeFileSync(path.join(repo, 'specs', 'cp-auto-resume.md'), specBody);
    await expect(runForgeTask({
      repoRoot: repo,
      slug: 'cp-auto-resume',
      config,
      maxFixes: 0,
      surgeonFn: async (req) => {
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export const square = (n: number) => n + 1;\n');
        const err = new ProcessRunError('HTTP 429 rate limit exceeded');
        err.conversationId = 'conv-cp-r1';
        err.usage = { inputTokens: 50, cachedInputTokens: 0, outputTokens: 5 };
        throw err;
      },
    })).rejects.toThrow(/HTTP 429 rate limit exceeded/);

    let resumeTurn = 0;
    const resumed = await runForgeTask({
      repoRoot: repo,
      slug: 'cp-auto-resume',
      config,
      resume: true,
      maxFixes: 1,
      surgeonFn: async (req) => {
        resumeTurn += 1;
        if (resumeTurn === 1) {
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export const square = (n: number) => n + 2;\n');
          const err = new ProcessRunError('Process timed out after 720000ms: agy', { isTimeout: true });
          err.conversationId = 'conv-cp-r1';
          err.usage = { inputTokens: 60, cachedInputTokens: 0, outputTokens: 6 };
          throw err;
        }
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export const square = (n: number) => n * n;\n');
        return { summary: 'recovered', filesTouched: ['src/calc.ts'], conversationId: 'conv-cp-r2', usage: { inputTokens: 90, cachedInputTokens: 10, outputTokens: 12 } };
      },
    });
    expect(resumed.canMerge).toBe(true);
    const resumeEntries = readLedgerEntries(repo).filter((e): e is UsageLedgerEntry => e.kind === 'usage' && e.slug === 'cp-auto-resume');
    const measured = withStateDb(repo, db => db.listTaskEvents({ stream: 'measurements', slug: 'cp-auto-resume', order: 'asc' })
      .filter(e => e.eventType === 'forge_input').map(e => JSON.parse(e.detail!)));
    expect(measured).toHaveLength(3);
    expect(measured.map(i => i.spanId)).toEqual(resumeEntries.map(e => e.contextPack?.inputSpanId));
    expect(measured.map(i => i.promptChars)).toEqual(resumeEntries.map(e => e.contextPack?.promptChars));
    expect(resumeEntries.map((e) => ({
      role: e.role,
      exitReason: e.exitReason,
      mode: e.contextPack?.mode,
      depFiles: e.contextPack?.depSignatureFiles,
    }))).toEqual([
      { role: 'run', exitReason: 'quota', mode: 'sliced', depFiles: 1 },
      { role: 'run-resume', exitReason: 'timeout', mode: 'skipped', depFiles: undefined },
      { role: 'run-resume', exitReason: 'completed', mode: 'sliced', depFiles: 1 },
    ]);
  });
});
