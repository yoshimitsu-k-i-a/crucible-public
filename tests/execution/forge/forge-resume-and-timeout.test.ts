import { execFileSync, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess, spawn } from 'node:child_process';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { runBlindTrial } from '../../../src/verification/blind/blind-engine.js';
import { runCli, VALUE_FLAGS } from '../../../src/cli.js';
import { DEFAULT_CONFIG, loadConfig, parseSpecLintConfig, resolveSpecLintConfig } from '../../../src/config.js';
import {
  buildSpecTwoLayerTestGuardrails,
  CONTEXT_PACK_REUSE_NOTE,
  DEFAULT_SURGEON_TIMEOUT_MS,
  ForgeCircuitBreakerError,
  formatBlindFixFeedback,
  formatForgeDigest,
  getForgeHandoffRelPath,
  getForgeLogRelPath,
  MAX_FORGE_DIGEST_LINES,
  resolveAutoResumeTimeoutMs,
  runForgeTask,
  shouldReuseResumeConversation,
  SURGEON_CONCISE_TESTS_GUARDRAIL,
  SURGEON_VISUAL_BATCH_GUARDRAIL,
} from '../../../src/execution/forge/forge.js';
import { invokeAgySurgeon } from '../../../src/execution/runners/agy-runner.js';
import { ProcessRunError } from '../../../src/execution/runners/process-runner.js';
import { STATE_DB_REL_PATH, withStateDb } from '../../../src/infrastructure/database/state-db.js';
import {
  buildOverviewData,
  CRUCIBLE_DOC_FILE_NAME,
  ESSENTIAL_DOC_FILE_NAME,
  FALLBACK_SKILL_MD,
  INIT_CRUCIBLE_MD,
  INIT_SKILL_MD,
  initWorkspace,
  MAX_OVERVIEW_LINES,
  OVERVIEW_FILE_NAME,
  readTaskStatus,
  removeTaskStatus,
  renderOverviewMarkdown,
  RUNTIME_OVERVIEW_REL_PATH,
  writeTaskStatus,
} from '../../../src/infrastructure/database/state-snapshot.js';
import { buildGateReceipt, computeVerifyConfigHash, matchesGateReceipt } from '../../../src/governance/protocol/task-contract.js';
import type { CrucibleConfig, EvaluatorTrialResult, GateReceipt, GateReceiptE2eStatus, GateReceiptSemanticContractStatus, ProviderKind, TrialRecord } from '../../../src/types.js';
import { readLedgerEntries, type ForgeExitReason, type UsageLedgerEntry } from '../../../src/observability/cost/usage-cost.js';
import { acceptWorktree, createEphemeralWorktree, discardWorktree, getWorktreePath, removeWorktreeSafely, runGit, startWorktree, verifyWorktreeTask, writeTrialRecord } from '../../../src/execution/worktree/worktree.js';
import { cleanupTempDirs, createForgeTempRepoFactory, REPO_ROOT } from '../../helpers/git-repo-fixture.js';

const tempDirs: string[] = [];
const forgeRepoFactory = createForgeTempRepoFactory();
const createTempGitRepo = () => forgeRepoFactory.createTempGitRepo(tempDirs);

afterEach(() => cleanupTempDirs(tempDirs));
afterAll(() => forgeRepoFactory.dispose());

describe('forge resume, timeout, protection & SQLite status', () => {
  it('preserves retry accounting but only raises effort for actionable or unknown failures across resumes', async () => {
    const { repo, config } = await createTempGitRepo();
    const slug = 'effort-resume';
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', slug + '.md'), '# Effort resume\nAdd a function.');
    const models: string[] = [];
    const failures = [
      'WRITE_SCOPE_BLOCKED missing file', 'done', new ProcessRunError('quota exceeded'),
      new ProcessRunError('login required'), new ProcessRunError('missing', { isSpawnEnoent: true }),
      new Error('unknown failure'), new ProcessRunError('connect ECONNREFUSED'),
      new Error('test failed: expected 401'), 'done',
    ];
    for (const [i, failure] of failures.entries()) {
      await expect(runForgeTask({
        repoRoot: repo, slug, maxResumes: 12, noScout: true, noContextPack: true,
        config: { ...config, worker: { ...config.worker, provider: 'agy', model: 'gemini-4-neon-low', effort: 'low' } },
        surgeonFn: async req => {
          models.push(req.model);
          if (failure instanceof Error) throw failure;
          return { summary: failure, filesTouched: [], conversationId: null };
        },
      })).rejects.toThrow();
      expect(readTaskStatus(repo, slug)?.verifyAttempts).toBe(i + 1);
    }
    expect(models).toEqual([...Array(8).fill('gemini-4-neon-low'), 'gemini-4-neon-medium']);
    expect(readTaskStatus(repo, slug)?.effortExcludedFailures).toBe(7);
  });

  it('discounts HTTP 429 but counts assertion values and source locations containing 429', async () => {
    const { repo, config } = await createTempGitRepo();
    const slug = 'effort-quota';
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', slug + '.md'), '# Quota\nAdd a function.');
    const models: string[] = [];
    for (const message of ['HTTP 429', 'test failed: expected 429', 'TypeError at src/a.ts:429:8', 'try again later']) {
      await expect(runForgeTask({
        repoRoot: repo, slug, maxResumes: 5, noScout: true, noContextPack: true,
        config: { ...config, worker: { ...config.worker, provider: 'agy', model: 'gemini-4-neon-low', effort: 'low' } },
        surgeonFn: async req => {
          models.push(req.model);
          throw new ProcessRunError(message);
        },
      })).rejects.toThrow(message);
      expect(readTaskStatus(repo, slug)?.effortExcludedFailures).toBe(1);
    }
    expect(models).toEqual([...Array(3).fill('gemini-4-neon-low'), 'gemini-4-neon-medium']);
  });

  it('records partial usage on timeout, auto-resumes once as forge-resume, and resumes VERIFY_FAILED dirty worktrees', async () => {
    const { repo, config } = await createTempGitRepo();
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'timeout-resume.md'), '# Timeout Resume\nAdd `PART = 42`.');

    let callIdx = 0;
    const calls: Array<{ prompt: string; resumeId?: string; timeoutMs?: number }> = [];
    const res1 = await runForgeTask({
      repoRoot: repo,
      slug: 'timeout-resume',
      config,
      maxFixes: 1,
      env: { ...process.env, CRUCIBLE_TIMEOUT_MS: '' },
      surgeonFn: async (req) => {
        callIdx += 1;
        calls.push({
          prompt: req.prompt,
          ...(req.resumeConversationId ? { resumeId: req.resumeConversationId } : {}),
          ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
        });
        if (callIdx === 1) {
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'part.ts'), 'export const PART = 0;\n');
          const err = new ProcessRunError('Process timed out after 720000ms: agy', { isTimeout: true });
          err.conversationId = 'conv-auto-1';
          err.usage = { inputTokens: 1_000, cachedInputTokens: 2_000, outputTokens: 100, conversationId: 'conv-auto-1' };
          throw err;
        }
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'part.ts'), 'export const PART = 42;\n');
        fs.writeFileSync(path.join(req.worktreePath, 'tests', 'part.test.ts'), 'import { expect, it } from "vitest";\nimport { PART } from "../src/part.js";\nit("part", () => expect(PART).toBe(42));\n');
        return {
          summary: 'Auto resumed cleanly', filesTouched: ['src/part.ts', 'tests/part.test.ts'], conversationId: 'conv-auto-1',
          usage: { inputTokens: 300, cachedInputTokens: 700, outputTokens: 50, conversationId: 'conv-auto-1' },
        };
      },
    });

    expect(callIdx).toBe(2);
    expect(calls[0]!.prompt).toContain('ONLY the specific Vitest test file(s) you created or modified');
    expect(calls[0]!.prompt).toContain('Do NOT run `npm run build`');
    const orderedMarkers = ['Verification efficiency:', 'Concise Plan:', 'Minimal-Anchor Edits:', 'Concise Tests:', 'Visual/MCP Batching:', 'Checkpoint:'];
    const markerIndices = orderedMarkers.map((m) => calls[0]!.prompt.indexOf(m));
    markerIndices.forEach((idx, i) => {
      expect(idx).toBeGreaterThan(-1);
      if (i > 0) expect(idx).toBeGreaterThan(markerIndices[i - 1]!);
    });
    expect(calls[0]!.prompt).toContain(SURGEON_CONCISE_TESTS_GUARDRAIL);
    expect(calls[0]!.prompt).toContain(SURGEON_VISUAL_BATCH_GUARDRAIL);
    for (const directive of [
      'observable behavior and invariants',
      'implementation-mirror assertions',
      'extend existing in-scope domain test files',
      'unnecessary real I/O or subprocess spawns',
      'batch multiple camera/scene captures',
      '2-3 passes',
    ]) {
      expect(calls[0]!.prompt).toContain(directive);
    }
    expect(calls[0]!.timeoutMs).toBe(DEFAULT_SURGEON_TIMEOUT_MS.standard);
    expect(calls[1]!.resumeId).toBeUndefined();
    expect(calls[1]!.timeoutMs).toBe(resolveAutoResumeTimeoutMs(calls[0]!.timeoutMs!));
    expect(calls[1]!.prompt).toContain('Add `PART = 42`.');
    expect(calls[1]!.prompt).toContain('## Specification (specs/timeout-resume.md)');
    expect(calls[1]!.prompt).toContain('## Previous Checkpoint Handoff');
    expect(calls[1]!.prompt).toContain(`${calls[1]!.timeoutMs}ms`);
    expect(res1.canMerge).toBe(true);
    const ledger1 = readLedgerEntries(repo).filter((e): e is UsageLedgerEntry => e.kind === 'usage' && e.slug === 'timeout-resume');
    expect(ledger1.map((e) => ({ role: e.role, rework: e.rework, inTok: e.usage.inputTokens }))).toEqual([
      { role: 'run', rework: false, inTok: 1_000 },
      { role: 'run-resume', rework: true, inTok: 300 },
    ]);

    // Interrupted VERIFY_FAILED worktree with uncommitted changes resumes as forge-resume without preexisting-dirty error
    fs.writeFileSync(path.join(repo, 'specs', 'interrupted.md'), '# Interrupted\nAdd `WIP = 7`.');
    await expect(runForgeTask({
      repoRoot: repo,
      slug: 'interrupted',
      config,
      maxFixes: 0,
      surgeonFn: async (req) => {
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'wip.ts'), 'export const WIP = 0;\n');
        const err = new ProcessRunError('agy interrupted');
        err.conversationId = 'conv-int-1';
        err.usage = { inputTokens: 500, cachedInputTokens: 0, outputTokens: 20, conversationId: 'conv-int-1' };
        throw err;
      },
    })).rejects.toThrow(/agy interrupted/);

    const st = readTaskStatus(repo, 'interrupted');
    expect(st?.phase).toBe('VERIFY_FAILED');
    expect(st?.lastConversationId).toBe('conv-int-1');
    expect(st?.initialHeadSha).toBeTruthy();

    let resumeReq: { prompt: string; resumeId?: string } | undefined;
    const res2 = await runForgeTask({
      repoRoot: repo,
      slug: 'interrupted',
      config,
      surgeonFn: async (req) => {
        resumeReq = { prompt: req.prompt, ...(req.resumeConversationId ? { resumeId: req.resumeConversationId } : {}) };
        expect(fs.existsSync(path.join(req.worktreePath, 'src', 'wip.ts'))).toBe(true);
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'wip.ts'), 'export const WIP = 7;\n');
        fs.writeFileSync(path.join(req.worktreePath, 'tests', 'wip.test.ts'), 'import { expect, it } from "vitest";\nimport { WIP } from "../src/wip.js";\nit("wip", () => expect(WIP).toBe(7));\n');
        return {
          summary: 'Resumed interrupted worktree', filesTouched: ['src/wip.ts', 'tests/wip.test.ts'], conversationId: 'conv-int-2',
          usage: { inputTokens: 250, cachedInputTokens: 100, outputTokens: 25, conversationId: 'conv-int-2' },
        };
      },
    });
    expect(res2.canMerge).toBe(true);
    expect(resumeReq?.resumeId).toBeUndefined();
    expect(resumeReq?.prompt).toContain('RESUME NOTICE');
    const ledger2 = readLedgerEntries(repo).filter((e): e is UsageLedgerEntry => e.kind === 'usage' && e.slug === 'interrupted');
    expect(ledger2.map((e) => ({ role: e.role, rework: e.rework, inTok: e.usage.inputTokens }))).toEqual([
      { role: 'run', rework: false, inTok: 500 },
      { role: 'run-resume', rework: true, inTok: 250 },
    ]);
  });

  it('restores all 6 protected targets across committed, git-mv, and dirty tampering', async () => {
    const { repo, config } = await createTempGitRepo();
    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'docs', 'STATE.md'), 'state-v0\n');
    fs.writeFileSync(path.join(repo, 'docs', 'cost-report.md'), 'report-v0\n');
    fs.writeFileSync(path.join(repo, 'specs', 'tamper-all.md'), '# Tamper\nAdd `square`.');
    await runGit(repo, ['add', 'docs/STATE.md', 'docs/cost-report.md', 'specs/tamper-all.md']);
    await runGit(repo, ['commit', '-m', 'seed protected docs and spec']);

    const forgeRes = await runForgeTask({
      repoRoot: repo,
      slug: 'tamper-all',
      config,
      surgeonFn: async (req) => {
        const wt = req.worktreePath;
        fs.mkdirSync(path.join(wt, 'docs', 'trials'), { recursive: true });
        fs.writeFileSync(path.join(wt, 'docs', 'trials', 'committed.json'), '{"bad":1}');
        fs.writeFileSync(path.join(wt, OVERVIEW_FILE_NAME), '# Committed overview\n');
        fs.writeFileSync(path.join(wt, 'specs', 'tamper-all.md'), '# Committed spec\n');
        fs.writeFileSync(path.join(wt, 'docs', 'cost-report.md'), 'report-committed\n');
        fs.writeFileSync(path.join(wt, 'docs', 'usage.jsonl'), '{"kind":"usage"}\n');
        await runGit(wt, ['mv', 'docs/STATE.md', 'docs/MOVED_STATE.md']);
        await runGit(wt, ['add', 'docs/trials/committed.json', OVERVIEW_FILE_NAME, 'specs/tamper-all.md', 'docs/cost-report.md', 'docs/usage.jsonl']);
        await runGit(wt, ['commit', '-m', 'committed tamper']);

        fs.writeFileSync(path.join(wt, 'docs', 'trials', 'dirty.json'), '{"dirty":1}');
        fs.writeFileSync(path.join(wt, OVERVIEW_FILE_NAME), '# Dirty overview\n');
        fs.writeFileSync(path.join(wt, 'specs', 'tamper-all.md'), '# Dirty spec\n');
        fs.writeFileSync(path.join(wt, 'docs', 'cost-report.md'), 'report-dirty\n');
        fs.writeFileSync(path.join(wt, 'docs', 'usage.jsonl'), '{"dirty":1}\n');
        await runGit(wt, ['add', 'docs/usage.jsonl']);
        fs.writeFileSync(path.join(wt, 'src', 'calc.ts'), 'export function square(n: number): number { return n * n; }\n');
        return { summary: 'Tampered all 6 targets', filesTouched: ['src/calc.ts'], conversationId: 'conv-tamper' };
      },
    });

    expect(forgeRes.canMerge).toBe(true);
    expect(await runGit(forgeRes.worktreePath, ['status', '--short'])).toBe('');
    for (const [rel, expected] of [
      ['docs/STATE.md', 'state-v0\n'],
      ['docs/cost-report.md', 'report-v0\n'],
      ['specs/tamper-all.md', '# Tamper\nAdd `square`.'],
    ] as const) {
      expect(fs.readFileSync(path.join(forgeRes.worktreePath, rel), 'utf8').replace(/\r\n/g, '\n')).toBe(expected);
    }
    for (const absent of ['docs/trials/committed.json', 'docs/trials/dirty.json', OVERVIEW_FILE_NAME, 'docs/usage.jsonl']) {
      expect(fs.existsSync(path.join(forgeRes.worktreePath, absent))).toBe(false);
    }
  });

  it('renders overview fallbacks for non-git, unborn, detached HEAD, lifecycle-only ledger, and batched merge subjects', async () => {
    const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-nongit-'));
    const unborn = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-unborn-'));
    tempDirs.push(nonGit, unborn);
    expect(renderOverviewMarkdown(nonGit)).toContain('- **最終更新**: init | **Base (`main`)**: `unborn`');

    await runGit(unborn, ['init', '-b', 'main']);
    await runGit(unborn, ['config', 'user.name', 'Crucible Overview Test']);
    await runGit(unborn, ['config', 'user.email', 'overview@crucible.local']);
    fs.mkdirSync(path.join(unborn, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(unborn, 'docs', 'usage.jsonl'), `${JSON.stringify({ id: 'l1', kind: 'lifecycle', timestamp: '2026-11-20T00:00:00.000Z', event: 'merge', slug: 'task-a', feature: 'feat' })}\n`);
    const unbornMd = renderOverviewMarkdown(unborn);
    expect(unbornMd).toContain('- **最終更新**: init | **Base (`main`)**: `unborn`');
    expect(unbornMd).not.toContain('累計開発コスト');

    fs.writeFileSync(path.join(unborn, 'README.md'), 'init\n');
    await runGit(unborn, ['add', 'README.md']);
    await runGit(unborn, ['commit', '-m', 'init']);
    for (const [slug, subj] of [['task-one', 'feat: one'], ['task-two', 'feat: two']] as const) {
      await runGit(unborn, ['checkout', '-b', `feat/${slug}`]);
      fs.writeFileSync(path.join(unborn, `${slug}.txt`), `${slug}\n`);
      await runGit(unborn, ['add', `${slug}.txt`]);
      await runGit(unborn, ['commit', '-m', subj]);
      await runGit(unborn, ['checkout', 'main']);
      await runGit(unborn, ['merge', '--no-ff', `feat/${slug}`, '-m', `crucible: accept ${slug}`]);
    }
    const usageEntry: UsageLedgerEntry = {
      id: 'u1', kind: 'usage', timestamp: '2026-11-20T01:00:00.000Z', slug: 'task-one', feature: 'feat',
      role: 'run', provider: 'agy', model: 'gemini-pro-orchestrator-neon', billing: 'subscription', rework: false,
      usage: { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 500 },
    };
    fs.writeFileSync(path.join(unborn, 'docs', 'usage.jsonl'), `${JSON.stringify(usageEntry)}\n`);

    const shortSha = await runGit(unborn, ['rev-parse', '--short', 'HEAD']);
    const mainOverview = renderOverviewMarkdown(unborn);
    expect(mainOverview).toContain(`JST | **Base (\`main\`)**: \`${shortSha}\``);
    expect(mainOverview).toContain('累計開発コスト');
    expect(mainOverview).toMatch(/`¥\d[\d,]*` \*\*`task-one`\*\*.*feat: one \[手戻り0%\]/);
    expect(mainOverview).toMatch(/- `\d{4}-\d{2}-\d{2}` \*\*`task-two`\*\*.*feat: two$/m);

    await runGit(unborn, ['checkout', '--detach', 'HEAD']);
    const detachedOverview = renderOverviewMarkdown(unborn);
    expect(detachedOverview).toContain(`JST | **Base (\`HEAD\`)**: \`${shortSha}\``);
  });

  it('persists task status in SQLite with JSON mirror, records task_events, and seeds legacy status JSON', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-sqlite-status-'));
    tempDirs.push(repo);
    expect(readTaskStatus(repo, 'absent-slug')).toBeNull();
    expect(fs.existsSync(path.join(repo, STATE_DB_REL_PATH))).toBe(false);

    const legacyFile = path.join(repo, '.crucible-runtime', 'status', 'legacy-task.json');
    fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
    fs.writeFileSync(legacyFile, JSON.stringify({
      slug: 'legacy-task', phase: 'STARTED', headSha: 'abc1234', verifiedSha: null,
      verifyPassed: null, verifyAttempts: 0, note: 'seeded from json', updatedAt: '2026-11-22T01:00:00.000Z',
    }));
    expect(readTaskStatus(repo, 'legacy-task')?.note).toBe('seeded from json');

    writeTaskStatus(repo, {
      slug: 'db-task', phase: 'VERIFIED_READY', headSha: 'def5678', verifiedSha: 'def5678',
      verifyPassed: true, verifyAttempts: 1, note: 'ready in sqlite', updatedAt: '2026-11-22T02:00:00.000Z',
    });
    expect(fs.existsSync(path.join(repo, '.crucible-runtime', 'status', 'db-task.json'))).toBe(true);
    expect(readTaskStatus(repo, 'db-task')?.phase).toBe('VERIFIED_READY');

    removeTaskStatus(repo, 'db-task');
    expect(readTaskStatus(repo, 'db-task')).toBeNull();
    expect(fs.existsSync(path.join(repo, '.crucible-runtime', 'status', 'db-task.json'))).toBe(false);
    expect(withStateDb(repo, (db) => db.listTaskEvents({ slug: 'db-task' }).map((e) => e.eventType))).toEqual([
      'status_update',
      'status_delete',
    ]);
  });

  it('carries over semantic plans across 0-edit timeouts (Policy A1), manual resume, auto-resume, and overview.md', async () => {
    const { repo, config, brainDir } = await createTempGitRepo();
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });

    const writeFakeTranscript = (convId: string, plan: string, steps: Array<{ title: string; status: string }>) => {
      const logPath = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript_full.jsonl');
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      fs.writeFileSync(
        logPath,
        `${JSON.stringify({
          step_index: 0,
          type: 'PLANNER_RESPONSE',
          content: 'Prepared plan before timeout.',
          tool_calls: [
            { name: 'exit_plan_mode', args: { plan } },
            { name: 'update_steps', args: { steps } },
          ],
        })}\n`,
        'utf8',
      );
    };

    // 1. 0-edit timeout keeps Policy A1 (no auto-resume) while persisting handoff + surfacing it in overview.md
    fs.writeFileSync(path.join(repo, 'specs', 'zero-plan-to.md'), '# Zero Plan Timeout\nAdd `ZERO_VAL = 9`.');
    writeFakeTranscript('conv-zero-plan', '1. Implement ZERO_VAL in src/zero.ts\n2. Add test', [
      { title: 'Plan task', status: 'done' },
      { title: 'Edit src/zero.ts', status: 'in_progress' },
    ]);

    let zeroCalls = 0;
    await expect(runForgeTask({
      repoRoot: repo,
      slug: 'zero-plan-to',
      config,
      maxFixes: 1,
      env: { ...process.env, CRUCIBLE_AGY_BRAIN_DIR: brainDir },
      surgeonFn: async () => {
        zeroCalls += 1;
        const err = new ProcessRunError('Process timed out after 720000ms: agy', { isTimeout: true });
        err.conversationId = 'conv-zero-plan';
        throw err;
      },
    })).rejects.toThrow(/timed out/);

    expect(zeroCalls).toBe(1);
    const zeroStatus = readTaskStatus(repo, 'zero-plan-to');
    expect(zeroStatus?.resumeCount ?? 0).toBe(0);
    expect(zeroStatus?.lastExitReason).toBe('timeout');

    const zeroHandoffRel = getForgeHandoffRelPath('zero-plan-to');
    const zeroHandoffMd = fs.readFileSync(path.join(repo, zeroHandoffRel), 'utf8');
    expect(zeroHandoffMd).toContain('- **Dirty Files:** 0');
    expect(zeroHandoffMd).toContain('- **Semantic Source:** transcript_full');
    expect(zeroHandoffMd).toContain('## Latest Plan');
    expect(zeroHandoffMd).toContain('Implement ZERO_VAL in src/zero.ts');

    const overviewMd = renderOverviewMarkdown(repo);
    expect(overviewMd).toContain(zeroHandoffRel);
    expect(overviewMd).toContain(getForgeLogRelPath('zero-plan-to'));
    expect(overviewMd).toContain('crucible forge zero-plan-to');

    // Manual resume after 0-edit timeout starts fresh and injects saved plan + skip-reexploration guidance
    let manualReq: { prompt: string; resumeId?: string } | undefined;
    const manualRes = await runForgeTask({
      repoRoot: repo,
      slug: 'zero-plan-to',
      config,
      resume: true,
      env: { ...process.env, CRUCIBLE_AGY_BRAIN_DIR: brainDir },
      surgeonFn: async (req) => {
        manualReq = { prompt: req.prompt, ...(req.resumeConversationId ? { resumeId: req.resumeConversationId } : {}) };
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'zero.ts'), 'export const ZERO_VAL = 9;\n');
        fs.writeFileSync(path.join(req.worktreePath, 'tests', 'zero.test.ts'), 'import { expect, it } from "vitest";\nimport { ZERO_VAL } from "../src/zero.js";\nit("zero", () => expect(ZERO_VAL).toBe(9));\n');
        return { summary: 'done after 0-edit handoff', filesTouched: ['src/zero.ts', 'tests/zero.test.ts'], conversationId: 'conv-zero-done' };
      },
    });
    expect(manualRes.canMerge).toBe(true);
    expect(manualReq?.resumeId).toBeUndefined();
    expect(manualReq?.prompt).toContain('Skip redundant re-exploration and re-planning');
    expect(manualReq?.prompt).toContain('## Previous Checkpoint Handoff');
    expect(manualReq?.prompt).toContain('Implement ZERO_VAL in src/zero.ts');

    // 2. Timeout with dirty edits auto-resumes with semantic plan + checklist + baseline guidance
    fs.writeFileSync(path.join(repo, 'specs', 'dirty-plan-to.md'), '# Dirty Plan Timeout\nAdd `DIRTY_VAL = 11`.');
    writeFakeTranscript('conv-dirty-plan', '1. Finish DIRTY_VAL\n2. Verify tests/dirty.test.ts', [
      { title: 'Create src/dirty.ts', status: 'done' },
      { title: 'Add tests/dirty.test.ts', status: 'in_progress' },
    ]);

    const autoCalls: Array<{ prompt: string; resumeId?: string }> = [];
    const autoRes = await runForgeTask({
      repoRoot: repo,
      slug: 'dirty-plan-to',
      config,
      maxFixes: 1,
      env: { ...process.env, CRUCIBLE_AGY_BRAIN_DIR: brainDir },
      surgeonFn: async (req) => {
        autoCalls.push({ prompt: req.prompt, ...(req.resumeConversationId ? { resumeId: req.resumeConversationId } : {}) });
        if (autoCalls.length === 1) {
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'dirty.ts'), 'export const DIRTY_VAL = 0;\n');
          const err = new ProcessRunError('Process timed out after 720000ms: agy', { isTimeout: true });
          err.conversationId = 'conv-dirty-plan';
          throw err;
        }
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'dirty.ts'), 'export const DIRTY_VAL = 11;\n');
        fs.writeFileSync(path.join(req.worktreePath, 'tests', 'dirty.test.ts'), 'import { expect, it } from "vitest";\nimport { DIRTY_VAL } from "../src/dirty.js";\nit("dirty", () => expect(DIRTY_VAL).toBe(11));\n');
        return { summary: 'finished from semantic auto-handoff', filesTouched: ['src/dirty.ts', 'tests/dirty.test.ts'], conversationId: 'conv-dirty-done' };
      },
    });
    expect(autoRes.canMerge).toBe(true);
    expect(autoCalls).toHaveLength(2);
    expect(autoCalls[1]!.resumeId).toBeUndefined();
    expect(autoCalls[1]!.prompt).toContain('Skip redundant re-exploration and re-planning');
    expect(autoCalls[1]!.prompt).toContain('## Previous Checkpoint Handoff');
    expect(autoCalls[1]!.prompt).toContain('## Latest Plan');
    expect(autoCalls[1]!.prompt).toContain('Finish DIRTY_VAL');
    expect(autoCalls[1]!.prompt).toContain('## Progress Steps');
    expect(autoCalls[1]!.prompt).toContain('- [in_progress] Add tests/dirty.test.ts');
    expect(fs.existsSync(path.join(repo, getForgeHandoffRelPath('dirty-plan-to')))).toBe(false);
  });

  it('integrates adaptive timeout probe into forge: omits synthesized hardTimeoutMs, forwards explicit hardTimeoutMs, logs probe events, preserves handoff, and respects disabled mode', async () => {
    const { repo, config, brainDir } = await createTempGitRepo();
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'adaptive-probe.md'), '# Adaptive Probe\nAdd `PROBE_VAL = 5`.');

    const logFile = path.join(brainDir, 'conv-probe-int', '.system_generated', 'logs', 'transcript_full.jsonl');
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.writeFileSync(
      logFile,
      `${JSON.stringify({
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          { name: 'exit_plan_mode', args: { plan: '1. Create src/probe.ts\n2. Add test' } },
          { name: 'update_steps', args: { steps: [{ title: 'Create src/probe.ts', status: 'in_progress' }] } },
        ],
      })}\n`,
      'utf8',
    );

    const enabledCfg: CrucibleConfig = {
      ...config,
      worker: {
        ...config.worker,
        timeoutMs: 1_000,
        adaptiveTimeout: { enabled: true, extensionMs: 500, maxExtensions: 1, silenceThresholdMs: 60_000, grayZoneLlm: false },
      },
    };

    let capturedHardTimeout: number | undefined;
    let hasOnSoftTimeout = false;
    let turnCount = 0;
    const res = await runForgeTask({
      repoRoot: repo,
      slug: 'adaptive-probe',
      config: enabledCfg,
      maxFixes: 1,
      env: { ...process.env, CRUCIBLE_TIMEOUT_MS: '', CRUCIBLE_AGY_BRAIN_DIR: brainDir },
      surgeonFn: async (req) => {
        turnCount += 1;
        if (turnCount === 1) {
          capturedHardTimeout = req.hardTimeoutMs;
          hasOnSoftTimeout = typeof req.onSoftTimeout === 'function';
          req.onProgress?.({ kind: 'init', conversationId: 'conv-probe-int' });
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'probe.ts'), 'export const PROBE_VAL = 0;\n');
          req.onProgress?.({ kind: 'tool', stepIndex: 0, toolName: 'edit_file', state: 'done', detail: 'src/probe.ts' });

          const d0 = await req.onSoftTimeout!({
            elapsedMs: 1_000,
            softTimeoutMs: req.timeoutMs,
            ...(req.hardTimeoutMs !== undefined ? { hardTimeoutMs: req.hardTimeoutMs } : {}),
            extensionCount: 0,
            stdoutLength: 50,
            stderrLength: 0,
          });
          expect(d0).toMatchObject({ action: 'extend', extendMs: 500 });
          expect(fs.readFileSync(path.join(repo, RUNTIME_OVERVIEW_REL_PATH), 'utf8')).toContain('延長1/1');

          const d1 = await req.onSoftTimeout!({
            elapsedMs: 1_500,
            softTimeoutMs: req.timeoutMs,
            ...(req.hardTimeoutMs !== undefined ? { hardTimeoutMs: req.hardTimeoutMs } : {}),
            extensionCount: 1,
            stdoutLength: 60,
            stderrLength: 0,
          });
          expect(d1.action).toBe('stop');

          const err = new ProcessRunError('Process timed out after 1500ms: agy', { isTimeout: true });
          err.conversationId = 'conv-probe-int';
          throw err;
        }
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'probe.ts'), 'export const PROBE_VAL = 5;\n');
        fs.writeFileSync(path.join(req.worktreePath, 'tests', 'probe.test.ts'), 'import { expect, it } from "vitest";\nimport { PROBE_VAL } from "../src/probe.js";\nit("probe", () => expect(PROBE_VAL).toBe(5));\n');
        return { summary: 'finished probe task', filesTouched: ['src/probe.ts', 'tests/probe.test.ts'], conversationId: 'conv-probe-done' };
      },
    });

    expect(res.canMerge).toBe(true);
    expect(turnCount).toBe(2);
    expect(capturedHardTimeout).toBeUndefined();
    expect(hasOnSoftTimeout).toBe(true);
    const forgeLog = fs.readFileSync(path.join(repo, getForgeLogRelPath('adaptive-probe')), 'utf8');
    expect(forgeLog).toContain('[timeout-probe]');
    expect(forgeLog).toContain('EXTEND(+500ms)');
    expect(forgeLog).toContain('decision=STOP');
    const probeEvents = withStateDb(repo, (db) => db.listTaskEvents({ slug: 'adaptive-probe' }))
      .filter((e) => e.eventType === 'forge_timeout_probe');
    expect(probeEvents).toHaveLength(2);

    // Explicit adaptiveTimeout.hardTimeoutMs is forwarded to surgeonFn
    fs.writeFileSync(path.join(repo, 'specs', 'adaptive-explicit-hard.md'), '# Adaptive Explicit Hard\nAdd `HARD_VAL = 3`.');
    let explicitHard: number | undefined;
    let explicitHasSoft = false;
    const explicitHardCfg: CrucibleConfig = {
      ...config,
      worker: {
        ...config.worker,
        timeoutMs: 1_000,
        adaptiveTimeout: { enabled: true, hardTimeoutMs: 1_500, extensionMs: 500, maxExtensions: 1, silenceThresholdMs: 60_000, grayZoneLlm: false },
      },
    };
    const explicitHardRes = await runForgeTask({
      repoRoot: repo,
      slug: 'adaptive-explicit-hard',
      config: explicitHardCfg,
      env: { ...process.env, CRUCIBLE_TIMEOUT_MS: '' },
      surgeonFn: async (req) => {
        explicitHard = req.hardTimeoutMs;
        explicitHasSoft = typeof req.onSoftTimeout === 'function';
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'hard.ts'), 'export const HARD_VAL = 3;\n');
        fs.writeFileSync(path.join(req.worktreePath, 'tests', 'hard.test.ts'), 'import { expect, it } from "vitest";\nimport { HARD_VAL } from "../src/hard.js";\nit("hard", () => expect(HARD_VAL).toBe(3));\n');
        return { summary: 'done explicit hard', filesTouched: ['src/hard.ts', 'tests/hard.test.ts'], conversationId: 'conv-hard' };
      },
    });
    expect(explicitHardRes.canMerge).toBe(true);
    expect(explicitHard).toBe(1_500);
    expect(explicitHasSoft).toBe(true);

    // Disabled adaptiveTimeout restores single-timeout behavior (no hardTimeoutMs or onSoftTimeout)
    fs.writeFileSync(path.join(repo, 'specs', 'adaptive-off.md'), '# Adaptive Off\nAdd `OFF_VAL = 2`.');
    let offHard: number | undefined = 999;
    let offSoft: unknown = 'present';
    const disabledCfg: CrucibleConfig = {
      ...config,
      worker: { ...config.worker, timeoutMs: 2_000, adaptiveTimeout: { enabled: false } },
    };
    const offRes = await runForgeTask({
      repoRoot: repo,
      slug: 'adaptive-off',
      config: disabledCfg,
      env: { ...process.env, CRUCIBLE_TIMEOUT_MS: '' },
      surgeonFn: async (req) => {
        offHard = req.hardTimeoutMs;
        offSoft = req.onSoftTimeout;
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'off.ts'), 'export const OFF_VAL = 2;\n');
        fs.writeFileSync(path.join(req.worktreePath, 'tests', 'off.test.ts'), 'import { expect, it } from "vitest";\nimport { OFF_VAL } from "../src/off.js";\nit("off", () => expect(OFF_VAL).toBe(2));\n');
        return { summary: 'done off', filesTouched: ['src/off.ts', 'tests/off.test.ts'], conversationId: 'conv-off' };
      },
    });
    expect(offRes.canMerge).toBe(true);
    expect(offHard).toBeUndefined();
    expect(offSoft).toBeUndefined();
  });
});
