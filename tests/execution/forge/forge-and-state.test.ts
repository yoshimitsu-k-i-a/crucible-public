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
import { buildGateReceipt, buildTaskContract, computeVerificationSurfaceHash, computeVerifyConfigHash, matchesGateReceipt } from '../../../src/governance/protocol/task-contract.js';
import type { CrucibleConfig, EvaluatorTrialResult, GateReceipt, GateReceiptE2eStatus, GateReceiptSemanticContractStatus, ProviderKind, TrialRecord } from '../../../src/types.js';
import { readLedgerEntries, type ForgeExitReason, type UsageLedgerEntry } from '../../../src/observability/cost/usage-cost.js';
import { acceptWorktree, createEphemeralWorktree, discardWorktree, getWorktreePath, removeWorktreeSafely, runGit, startWorktree, verifyWorktreeTask, writeTrialRecord } from '../../../src/execution/worktree/worktree.js';
import { cleanupTempDirs, createForgeTempRepoFactory, REPO_ROOT } from '../../helpers/git-repo-fixture.js';

const tempDirs: string[] = [];
const forgeRepoFactory = createForgeTempRepoFactory();
const createTempGitRepo = () => forgeRepoFactory.createTempGitRepo(tempDirs);

afterEach(() => cleanupTempDirs(tempDirs));
afterAll(() => forgeRepoFactory.dispose());

describe('invokeAgySurgeon', () => {
  it('runs Orchestrator inside worktreePath without --effort, keeps schema external, and resumes --conversation', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-surgeon-'));
    tempDirs.push(dir);
    let capturedArgs: string[] = [];
    let capturedCwd = '';

    const fakeSpawn = ((_cmd: string, args: string[], opts: Record<string, unknown>) => {
      capturedArgs = args;
      capturedCwd = String(opts['cwd']);
      const child = new EventEmitter() as unknown as ChildProcess & {
        stdin: PassThrough;
        stdout: PassThrough;
        stderr: PassThrough;
        exitCode: number | null;
      };
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.exitCode = null;
      child.stdin.on('finish', () => {
        queueMicrotask(() => {
          child.stdout.write(
            [
              JSON.stringify({ event: 'init', init: { conversation_id: 'conv-123', model: 'gemini-pro-orchestrator' } }),
              JSON.stringify({
                event: 'result',
                result: { conversation_id: 'conv-123', structured_output: { summary: 'Implemented feature', filesTouched: ['src/a.ts'] } },
              }),
            ].join('\n'),
          );
          child.stdout.end();
          child.stderr.end();
          child.exitCode = 0;
          child.emit('close', 0);
        });
      });
      return child;
    }) as unknown as typeof spawn;

    const res = await invokeAgySurgeon(
      {
        worktreePath: dir,
        model: 'gemini-pro-orchestrator',
        effort: 'default',
        prompt: 'implement',
        resumeConversationId: 'conv-prev',
        timeoutMs: 5000,
      },
      { executablePath: 'fake-agy', spawnImpl: fakeSpawn },
    );

    expect(res).toEqual({ summary: 'Implemented feature', filesTouched: ['src/a.ts'], conversationId: 'conv-123' });
    expect(capturedArgs).toContain('--dangerously-skip-permissions');
    expect(capturedArgs).toContain('--conversation');
    expect(capturedArgs[capturedArgs.indexOf('--conversation') + 1]).toBe('conv-prev');
    expect(capturedArgs).not.toContain('--effort');
    const schemaPath = capturedArgs[capturedArgs.indexOf('--json-schema') + 1]!;
    expect(path.dirname(schemaPath)).not.toBe(capturedCwd);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('attaches partial transcript usage, conversationId, observedModel, and isTimeout to ProcessRunError on timeout', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-surgeon-to-'));
    const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-surgeon-brain-'));
    tempDirs.push(dir, brainDir);

    const logPath = path.join(brainDir, 'conv-to', '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.writeFileSync(logPath, `${JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator-neon', input_tokens: 9000, cache_read_tokens: 0, output_tokens: 900 })}\n`, 'utf8');

    const hangingSpawn = (() => {
      const child = new EventEmitter() as unknown as ChildProcess & {
        stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; exitCode: number | null;
        kill: () => boolean; unref: () => void;
      };
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.exitCode = null;
      child.unref = () => {};
      child.kill = () => {
        queueMicrotask(() => { child.stdout.end(); child.stderr.end(); child.emit('close', null); });
        return true;
      };
      child.stdin.on('finish', () => {
        child.stdout.write(`${JSON.stringify({ event: 'init', init: { conversation_id: 'conv-to', model: 'gemini-pro-orchestrator-neon' } })}\n`);
        fs.appendFileSync(logPath, `${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator-neon', input_tokens: 400, cache_read_tokens: 600, output_tokens: 50 })}\n`, 'utf8');
      });
      return child;
    }) as unknown as typeof spawn;

    let caught: unknown;
    try {
      await invokeAgySurgeon(
        {
          worktreePath: dir, model: 'gemini-pro-orchestrator-neon', effort: 'default', prompt: 'work',
          resumeConversationId: 'conv-to', timeoutMs: 25, env: { ...process.env, CRUCIBLE_AGY_BRAIN_DIR: brainDir },
        },
        { executablePath: 'fake-agy', spawnImpl: hangingSpawn },
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ProcessRunError);
    const prErr = caught as ProcessRunError;
    expect(prErr.isTimeout).toBe(true);
    expect(prErr.conversationId).toBe('conv-to');
    expect(prErr.observedModel).toBe('gemini-pro-orchestrator-neon');
    expect(prErr.usage).toEqual({
      inputTokens: 400, cachedInputTokens: 600, outputTokens: 50, conversationId: 'conv-to', stepRange: [1, 1],
      modelBreakdown: [{ model: 'gemini-pro-orchestrator-neon', inputTokens: 400, cachedInputTokens: 600, outputTokens: 50 }],
    });
  });
});

describe('initWorkspace, overview.md projection, and runForgeTask', () => {
  it('scaffolds CRUCIBLE.md, overview.md, and SKILL.md without touching AGENTS.md/CLAUDE.md, and stays strictly idempotent', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-init-'));
    tempDirs.push(dir);
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Custom Project Rules\nKeep intact.\n', 'utf8');

    const first = initWorkspace(dir);
    expect(first.created).toContain(CRUCIBLE_DOC_FILE_NAME);
    expect(first.created).not.toContain('AGENTS.md');
    expect(first.created).not.toContain('CLAUDE.md');
    expect(first.created).not.toContain(ESSENTIAL_DOC_FILE_NAME);
    expect(first.preserved).not.toContain('AGENTS.md');
    expect(first.preserved).not.toContain('CLAUDE.md');
    expect(first.preserved).not.toContain(ESSENTIAL_DOC_FILE_NAME);
    expect(first.created).toContain(STATE_DB_REL_PATH);
    expect(first.created).toContain(RUNTIME_OVERVIEW_REL_PATH);
    expect(first.created).not.toContain(OVERVIEW_FILE_NAME);
    expect(first.created).toContain('.gitignore');
    expect(first.refreshed).toEqual([]);
    expect(fs.existsSync(path.join(dir, OVERVIEW_FILE_NAME))).toBe(false);
    expect(fs.existsSync(path.join(dir, RUNTIME_OVERVIEW_REL_PATH))).toBe(true);
    expect(fs.existsSync(path.join(dir, ESSENTIAL_DOC_FILE_NAME))).toBe(false);
    expect(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8')).toBe('.crucible-runtime/\n');
    expect(fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8')).toBe('# Custom Project Rules\nKeep intact.\n');
    expect(fs.existsSync(path.join(dir, 'CLAUDE.md'))).toBe(false);
    const crucibleMd = fs.readFileSync(path.join(dir, CRUCIBLE_DOC_FILE_NAME), 'utf8');
    expect(crucibleMd).toBe(INIT_CRUCIBLE_MD);
    const skillMd = fs.readFileSync(path.join(dir, '.agents', 'skills', 'crucible', 'SKILL.md'), 'utf8');
    expect(skillMd).toBe(INIT_SKILL_MD);
    expect(FALLBACK_SKILL_MD).toBe(INIT_SKILL_MD);
    expect(INIT_CRUCIBLE_MD).toContain('.crucible-runtime/overview.md');

    const second = initWorkspace(dir);
    expect(second.created).toEqual([]);
    expect(second.refreshed).toEqual([]);
    expect(second.preserved).toContain(CRUCIBLE_DOC_FILE_NAME);
    expect(second.preserved).toContain('.gitignore');
    expect(second.preserved).toContain(STATE_DB_REL_PATH);
    expect(second.preserved).toContain(RUNTIME_OVERVIEW_REL_PATH);

    const preexistingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-init-append-'));
    tempDirs.push(preexistingDir);
    fs.writeFileSync(path.join(preexistingDir, '.gitignore'), 'node_modules/', 'utf8');
    fs.writeFileSync(path.join(preexistingDir, ESSENTIAL_DOC_FILE_NAME), '# Project Essential\nKeep untouched.\n', 'utf8');
    const appended = initWorkspace(preexistingDir);
    expect(appended.refreshed).toContain('.gitignore');
    expect(appended.created).not.toContain(ESSENTIAL_DOC_FILE_NAME);
    expect(appended.refreshed).not.toContain(ESSENTIAL_DOC_FILE_NAME);
    expect(appended.preserved).not.toContain(ESSENTIAL_DOC_FILE_NAME);
    expect(fs.readFileSync(path.join(preexistingDir, ESSENTIAL_DOC_FILE_NAME), 'utf8')).toBe('# Project Essential\nKeep untouched.\n');
    expect(fs.readFileSync(path.join(preexistingDir, '.gitignore'), 'utf8')).toBe('node_modules/\n.crucible-runtime/\n');
    expect(fs.existsSync(path.join(preexistingDir, 'AGENTS.md'))).toBe(false);
    expect(fs.existsSync(path.join(preexistingDir, 'CLAUDE.md'))).toBe(false);
    const repeatAppended = initWorkspace(preexistingDir);
    expect(repeatAppended.created).toEqual([]);
    expect(repeatAppended.refreshed).toEqual([]);
    expect(repeatAppended.preserved).toContain('.gitignore');
    expect(repeatAppended.preserved).toContain(RUNTIME_OVERVIEW_REL_PATH);

    const gitInit = (args: string[]) => execFileSync('git', args, { cwd: dir, windowsHide: true });
    gitInit(['init', '-b', 'main']);
    gitInit(['config', 'user.name', 'Tester']);
    gitInit(['config', 'user.email', 'tester@crucible.local']);
    gitInit(['add', 'AGENTS.md', 'crucible.config.json', '.gitignore']);
    gitInit(['commit', '-m', 'init']);
    fs.mkdirSync(path.join(dir, '.crucible-runtime', 'worktrees'), { recursive: true });
    for (let i = 1; i <= 6; i += 1) {
      gitInit(['worktree', 'add', '--detach', path.join(dir, '.crucible-runtime', 'worktrees', `wt-${i}`), 'HEAD']);
    }
    const overflowView = renderOverviewMarkdown(dir);
    expect(overflowView).toContain('+2件');
    expect(overflowView.split(/\r?\n/).length).toBeLessThanOrEqual(MAX_OVERVIEW_LINES);
    expect(renderOverviewMarkdown(dir)).toBe(overflowView);

    expect(loadConfig(dir, { CRUCIBLE_TIMEOUT_MS: '450000' }).evaluatorTimeoutMs).toBe(450000);
    expect(() => loadConfig(dir, { CRUCIBLE_TIMEOUT_MS: '0' })).toThrow(/positive integer/);
    fs.writeFileSync(path.join(dir, 'crucible.config.json'), JSON.stringify({ minBlockingSeverity: 6 }));
    expect(() => loadConfig(dir)).toThrow(/between 1 and 5/);

    expect(parseSpecLintConfig(undefined)).toBeUndefined();
    expect(parseSpecLintConfig({})).toEqual({});
    expect(parseSpecLintConfig({ blockRunOnErrors: true })).toEqual({ blockRunOnErrors: true });
    expect(resolveSpecLintConfig(undefined)).toEqual({ blockRunOnErrors: false });
    expect(resolveSpecLintConfig({ blockRunOnErrors: true })).toEqual({ blockRunOnErrors: true });
    expect(() => parseSpecLintConfig('bad')).toThrow('specLint must be an object.');
    expect(() => parseSpecLintConfig({ blockRunOnErrors: 'yes' })).toThrow('specLint.blockRunOnErrors must be a boolean.');
    fs.writeFileSync(path.join(dir, 'crucible.config.json'), JSON.stringify({ specLint: { blockRunOnErrors: true } }));
    expect(loadConfig(dir, {}).specLint).toEqual({ blockRunOnErrors: true });
  });

  it('commits tracked deletions on discardWorktree and leaves base checkout clean', async () => {
    const { repo, config, brainDir } = await createTempGitRepo();
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'docs', 'trials'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'tracked-del.md'), '# Tracked Spec\nTest.');
    fs.writeFileSync(path.join(repo, 'docs', 'trials', 'tracked-del.md'), '# Old note\n');
    await runGit(repo, ['add', 'specs/tracked-del.md', 'docs/trials/tracked-del.md']);
    await runGit(repo, ['commit', '-m', 'track spec and trial note']);

    await runForgeTask({
      repoRoot: repo,
      slug: 'tracked-del',
      config,
      runBlind: true,
      mode: 'audit',
      surgeonFn: async (req) => {
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'fresh.ts'), 'export const FRESH = 1;\n');
        return { summary: 'Wrote fresh', filesTouched: ['src/fresh.ts'], conversationId: 'c-fresh' };
      },
      runners: {
        agy: async () => ({
          parsedJson: {
            recommendation: 'CANCEL',
            conceptualIntegrityScore: 3,
            summary: 'Bad approach',
            discardRationale: 'Retry',
            findings: [{ id: 'D1', severity: 5, category: 'conceptual-integrity', filePath: 'src/fresh.ts', summary: 'Fatal flaw', action: 'Discard' }],
          },
          observedModel: 'gemini-pro-orchestrator',
        }),
        codex: async () => ({ parsedJson: { recommendation: 'APPROVE', conceptualIntegrityScore: 8, summary: 'ok', discardRationale: '', findings: [] }, observedModel: 'gpt-6.1-sol' }),
        claude: async () => ({ parsedJson: { recommendation: 'APPROVE', conceptualIntegrityScore: 8, summary: 'ok', discardRationale: '', findings: [] }, observedModel: 'opus-5-5' }),
      },
    });

    const otherTrial = path.join(repo, 'docs', 'trials', 'other-task.json');
    fs.writeFileSync(otherTrial, '{}');
    await expect(discardWorktree({ repoRoot: repo, slug: 'tracked-del', reason: 'blocked', brainDir })).rejects.toThrow(/unrelated uncommitted changes/);
    fs.unlinkSync(otherTrial);

    // Delete tracked spec and tracked trial note before discardWorktree (Codex F2 edge case)
    fs.unlinkSync(path.join(repo, 'specs', 'tracked-del.md'));
    fs.unlinkSync(path.join(repo, 'docs', 'trials', 'tracked-del.md'));

    await discardWorktree({ repoRoot: repo, slug: 'tracked-del', reason: 'Tracked deletion discard', brainDir });
    expect(await runGit(repo, ['status', '--short'])).toBe('');
    expect(fs.existsSync(path.join(repo, 'specs', 'tracked-del.md'))).toBe(false);
    expect(fs.existsSync(path.join(repo, 'docs', 'trials', 'tracked-del.json'))).toBe(false);
    expect(fs.existsSync(path.join(repo, OVERVIEW_FILE_NAME))).toBe(false);
    expect(fs.existsSync(path.join(repo, RUNTIME_OVERVIEW_REL_PATH))).toBe(true);
  });

  it('rejects invalid inputs/worktrees, enforces surgeon provider, and formats both digest modes <= 25 lines', async () => {
    const { repo, config } = await createTempGitRepo();
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    await expect(runForgeTask({ repoRoot: repo, slug: 'missing-spec', config })).rejects.toThrow(/Specification required/);

    fs.writeFileSync(path.join(repo, 'specs', 'fake-wt.md'), '# Spec');
    await expect(runForgeTask({ repoRoot: repo, slug: 'fake-wt', config, maxFixes: -1 })).rejects.toThrow(/non-negative integer/);
    await expect(runForgeTask({ repoRoot: repo, slug: 'fake-wt', config, maxFixes: 1.5 })).rejects.toThrow(/non-negative integer/);
    await expect(
      runForgeTask({ repoRoot: repo, slug: 'fake-wt', config: { ...config, worker: { ...config.worker, provider: 'unknown-provider' as ProviderKind } } }),
    ).rejects.toThrow(/not supported/);

    const fakeWt = path.join(repo, '.crucible-runtime', 'worktrees', 'fake-wt');
    fs.mkdirSync(fakeWt, { recursive: true });
    await runGit(repo, ['branch', 'crucible/fake-wt']);
    await expect(runForgeTask({ repoRoot: repo, slug: 'fake-wt', config })).rejects.toThrow(/not a registered Git worktree/);
    await runGit(repo, ['branch', '-D', 'crucible/fake-wt']);
    fs.rmSync(fakeWt, { recursive: true, force: true });

    const started = await startWorktree({ repoRoot: repo, slug: 'fake-wt', initSpec: true });
    fs.writeFileSync(path.join(started.worktreePath, 'dirty.txt'), 'uncommitted');
    await expect(runForgeTask({ repoRoot: repo, slug: 'fake-wt', config })).rejects.toThrow(/preexisting uncommitted changes/);
    fs.unlinkSync(path.join(started.worktreePath, 'dirty.txt'));

    await runGit(started.worktreePath, ['checkout', '-b', 'wrong-branch']);
    await expect(runForgeTask({ repoRoot: repo, slug: 'fake-wt', config })).rejects.toThrow(/branch mismatch/);
    await runGit(started.worktreePath, ['checkout', 'crucible/fake-wt']);

    fs.writeFileSync(path.join(repo, 'specs', 'revert-fix.md'), '# Revert\n`f()` returns 1.');
    let revertAttempt = 0;
    await expect(
      runForgeTask({
        repoRoot: repo,
        slug: 'revert-fix',
        config,
        surgeonFn: async (req) => {
          revertAttempt += 1;
          if (revertAttempt === 1) {
            fs.writeFileSync(path.join(req.worktreePath, 'src', 'bad.ts'), 'export const X: number = "broken";\n');
            fs.writeFileSync(path.join(req.worktreePath, 'tests', 'bad.test.ts'), 'import { expect, it } from "vitest";\nit("fails", () => expect(1).toBe(2));\n');
          } else {
            fs.unlinkSync(path.join(req.worktreePath, 'src', 'bad.ts'));
            fs.unlinkSync(path.join(req.worktreePath, 'tests', 'bad.test.ts'));
          }
          return { summary: `attempt ${revertAttempt}`, filesTouched: [], conversationId: 'c-rev' };
        },
      }),
    ).rejects.toThrow(/no net committed changes/);

    const routineDigest = formatForgeDigest(
      null,
      'Routine ok',
      { targetDir: repo, passed: true, productionFiles: 1, productionLines: 10, maxProductionLines: 3000, steps: [] },
      'routine-task',
      'abcdef123',
    );
    expect(routineDigest).toContain('Blind: skipped (routine verify-only)');
    expect(routineDigest.split(/\r?\n/).length).toBeLessThanOrEqual(MAX_FORGE_DIGEST_LINES);

    const sampleTrial: TrialRecord = {
      schemaVersion: 'crucible-task-review-v1',
      slug: 'digest-test',
      specPath: 'specs/digest-test.md',
      baseRef: 'main',
      baseCommitSha: 'abcdef123',
      candidateCommitSha: '123456789',
      mergedCommitSha: null,
      mode: 'audit',
      deterministicPassed: true,
      overallRecommendation: 'FIX',
      canMerge: false,
      postMergeRegression: false,
      pendingEvaluators: [],
      evaluatorResults: [
        {
          evaluatorId: 'codex', label: 'Codex', provider: 'codex', model: 'gpt-6.1-sol', effort: 'ultra',
          required: false, quotaExempt: true, status: 'COMPLETED', durationMs: 10, observedModel: 'gpt-6.1-sol',
          quotaReason: null, errorMessage: null, blackbox: null,
          audit: {
            recommendation: 'FIX', conceptualIntegrityScore: 7, summary: 'multiline\nsummary', discardRationale: null,
            findings: [
              { id: 'F1', severity: 4, category: 'edge-case', filePath: 'src/a.ts\nline2\nline3', summary: 'bad\nmsg', action: 'fix' },
              { id: 'F2', severity: 2, category: 'edge-case', filePath: 'src/b.ts', summary: 'advisory hidden from digest', action: 'ignore' },
            ],
          },
        },
      ],
      createdAt: '2026-11-18T00:00:00Z',
      updatedAt: '2026-11-18T00:00:00Z',
    };
    const digest = formatForgeDigest(
      sampleTrial,
      'a\nb\nc',
      { targetDir: repo, passed: true, productionFiles: 1, productionLines: 10, maxProductionLines: 3000, steps: [] },
      'digest-test',
      '123456789',
    );
    expect(digest.split(/\r?\n/).length).toBeLessThanOrEqual(MAX_FORGE_DIGEST_LINES);
    expect(digest).toContain('[codex/L4] src/a.ts line2 line3');
    expect(digest).not.toContain('advisory hidden from digest');

    // Consensus-downgraded findings show act=0 and omit downgraded text in formatForgeDigest
    const downgradedTrial: TrialRecord = {
      ...sampleTrial,
      overallRecommendation: 'APPROVE',
      canMerge: true,
      consensus: {
        status: 'CONVERGED_UNANIMOUS',
        roundsExecuted: 1,
        maxRounds: 2,
        includeBlackboxFailures: false,
        twoModelTieBreak: 'block',
        participatingEvaluators: ['codex'],
        rounds: [],
        issues: [{ issueId: 'C1', kind: 'audit-finding', originalFindingId: 'F1', sourceEvaluatorId: 'codex', sourceLabel: 'Codex', severity: 4, filePath: 'src/a.ts', summary: 'bad msg' }],
        outcomes: [{ issueId: 'C1', finalDecision: 'DOWNGRADE_ADVISORY', blocking: false, upholdCount: 0, downgradeCount: 2, rejectCount: 0, totalVotes: 2, unanimous: true }],
      },
    };
    const downgradedDigest = formatForgeDigest(
      downgradedTrial,
      'ok',
      { targetDir: repo, passed: true, productionFiles: 1, productionLines: 10, maxProductionLines: 0, steps: [] },
      'digest-downgraded',
      '123456789',
    );
    expect(downgradedDigest).toContain('act=0');
    expect(downgradedDigest).not.toContain('bad msg');
    expect(downgradedDigest).toContain('Next: crucible accept digest-downgraded');

    // Zero-finding unevaluable trial surfaces Unevaluable: line within MAX_FORGE_DIGEST_LINES
    const unevalTrial: TrialRecord = {
      ...sampleTrial,
      quickOnly: true,
      requiredDiffTruncated: true,
      overallRecommendation: 'APPROVE',
      canMerge: false,
      evaluatorResults: [{
        ...sampleTrial.evaluatorResults[0]!,
        audit: { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'ok', discardRationale: null, findings: [] },
      }],
    };
    const unevalDigest = formatForgeDigest(
      unevalTrial,
      'ok',
      { targetDir: repo, passed: true, productionFiles: 1, productionLines: 10, maxProductionLines: 0, steps: [] },
      'digest-uneval',
      '123456789',
    );
    expect(unevalDigest).toContain('Unevaluable:');
    expect(unevalDigest).toContain('triage-only');
    expect(unevalDigest.split(/\r?\n/).length).toBeLessThanOrEqual(MAX_FORGE_DIGEST_LINES);
  });

  it('defaults forge to routine verify-only, restores tampered files, and accepts directly into overview.md', async () => {
    const { repo, config, brainDir } = await createTempGitRepo();
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'calc.md'), '# Calc\n`square(n)` returns `n * n`.');

    let surgeonAttempt = 0;
    let resumedId: string | undefined;
    const forgeRes = await runForgeTask({
      repoRoot: repo,
      slug: 'calc',
      config,
      surgeonFn: async (req) => {
        surgeonAttempt += 1;
        resumedId = req.resumeConversationId;
        if (surgeonAttempt === 1) {
          fs.mkdirSync(path.join(req.worktreePath, 'docs', 'trials'), { recursive: true });
          fs.writeFileSync(path.join(req.worktreePath, 'docs', 'trials', 'hack.json'), '{"cheated":true}');
          fs.writeFileSync(path.join(req.worktreePath, OVERVIEW_FILE_NAME), '# Hijacked overview\n');
          fs.writeFileSync(path.join(req.worktreePath, 'specs', 'calc.md'), '# Weakened spec\n');
          await runGit(req.worktreePath, ['add', 'docs/trials/hack.json', OVERVIEW_FILE_NAME, 'specs/calc.md']);
          await runGit(req.worktreePath, ['commit', '-m', 'surgeon tries tampering governance files']);
        }
        fs.writeFileSync(
          path.join(req.worktreePath, 'src', 'calc.ts'),
          surgeonAttempt === 1
            ? 'export function square(n: number): number { return n + 1; }\n'
            : 'export function square(n: number): number { return n * n; }\n',
        );
        fs.writeFileSync(
          path.join(req.worktreePath, 'tests', 'calc.test.ts'),
          'import { expect, it } from "vitest";\nimport { square } from "../src/calc.js";\nit("squares", () => expect(square(4)).toBe(16));\n',
        );
        return { summary: `Attempt ${surgeonAttempt}`, filesTouched: ['src/calc.ts'], conversationId: 'conv-warm-1' };
      },
    });

    expect(surgeonAttempt).toBe(2);
    expect(resumedId).toBe('conv-warm-1');
    expect(forgeRes.verification.passed).toBe(true);
    expect(forgeRes.trial).toBeNull();
    expect(forgeRes.canMerge).toBe(true);
    expect(fs.existsSync(path.join(forgeRes.worktreePath, 'docs', 'trials', 'hack.json'))).toBe(false);
    expect(fs.existsSync(path.join(forgeRes.worktreePath, OVERVIEW_FILE_NAME))).toBe(false);
    expect(fs.readFileSync(path.join(forgeRes.worktreePath, 'specs', 'calc.md'), 'utf8').replace(/\r\n/g, '\n')).toBe('# Calc\n`square(n)` returns `n * n`.');
    expect(fs.existsSync(path.join(repo, OVERVIEW_FILE_NAME))).toBe(false);
    expect(fs.readFileSync(path.join(repo, RUNTIME_OVERVIEW_REL_PATH), 'utf8')).toContain('承認待ち (READY)');

    await verifyWorktreeTask({ repoRoot: repo, slug: 'calc', config });

    const stray = path.join(repo, 'stray-before-accept.txt');
    fs.writeFileSync(stray, 'dirty');
    await expect(acceptWorktree({ repoRoot: repo, slug: 'calc', brainDir })).rejects.toThrow(/unrelated uncommitted changes/);
    fs.unlinkSync(stray);

    await acceptWorktree({ repoRoot: repo, slug: 'calc', brainDir });
    expect(await runGit(repo, ['status', '--short'])).toBe('');
    expect(fs.existsSync(path.join(repo, 'docs', 'trials', 'calc.json'))).toBe(false);
    expect(fs.existsSync(path.join(repo, OVERVIEW_FILE_NAME))).toBe(false);

    const overview = fs.readFileSync(path.join(repo, RUNTIME_OVERVIEW_REL_PATH), 'utf8');
    expect(withStateDb(repo, (db) => db.getCache('overview_md'))).toBe(overview);
    expect(overview.split(/\r?\n/).length).toBeLessThanOrEqual(MAX_OVERVIEW_LINES);
    expect(overview).toContain('# Crucible Overview');
    expect(overview).toContain('## 1. 進行中・確認待ちタスク (Active Tasks)');
    expect(overview).toContain('## 2. チャットでの相談・判断事項 (Action Items)');
    expect(overview).toContain('## 3. 直近の完了タスク (Recent Accepted - 最新5件)');
    expect(overview).toContain('## 4. 廃棄ログ・再発防止メモ (Discarded Guardrails - 最新5件)');
    expect(overview).toContain('## 5. クォータ回復待ちの再検証 (Deferred Blind Quota)');
    expect(overview).toContain('calc');
    expect(overview).toContain('Blind: スキップ (通常)');
    const overviewData = buildOverviewData(repo);
    expect(overviewData.branch).toBe('main');
    expect(overviewData.recentAccepted[0]?.slug).toBe('calc');
    expect(overviewData.activeTasks).toEqual([]);
    expect(getWorktreePath(repo, 'calc')).not.toBe('');
  });

  it('allows clean acceptWorktree on a fresh repo scaffolded by initWorkspace + initial commit', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-init-accept-'));
    const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-init-brain-'));
    tempDirs.push(repo, brainDir);
    await runGit(repo, ['init', '-b', 'main']);
    await runGit(repo, ['config', 'user.name', 'Crucible Init Test']);
    await runGit(repo, ['config', 'user.email', 'init@crucible.local']);
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'init-demo', version: '0.1.0', type: 'module' }));
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'index.ts'), 'export const READY = true;\n');

    const initRes = initWorkspace(repo);
    expect(initRes.created).toContain('.gitignore');
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'init workspace']);

    const wt = await startWorktree({ repoRoot: repo, slug: 'add-helper', initSpec: true });
    fs.writeFileSync(path.join(wt.worktreePath, 'src', 'helper.ts'), 'export const HELPER = 42;\n');
    await runGit(wt.worktreePath, ['add', '.']);
    await runGit(wt.worktreePath, ['commit', '-m', 'add helper']);

    await verifyWorktreeTask({ repoRoot: repo, slug: 'add-helper', config: structuredClone(DEFAULT_CONFIG) });
    const accepted = await acceptWorktree({ repoRoot: repo, slug: 'add-helper', brainDir });
    expect(accepted.mergedCommitSha).toBeTruthy();
    expect(await runGit(repo, ['status', '--short'])).toBe('');
  });

  it('creates .gitkeep files, auto-sets audit blind mode for C#/Godot, and formats uncapped LOC cleanly', async () => {
    const godotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-godot-init-'));
    tempDirs.push(godotDir);
    await runGit(godotDir, ['init', '-b', 'main']);
    await runGit(godotDir, ['config', 'user.name', 'Crucible Godot']);
    await runGit(godotDir, ['config', 'user.email', 'godot@crucible.local']);
    fs.writeFileSync(path.join(godotDir, 'project.godot'), 'config_version=5\n');
    const godotInit = initWorkspace(godotDir);
    expect(godotInit.created).toContain('specs/.gitkeep');
    expect(godotInit.created).toContain('docs/trials/.gitkeep');
    expect(godotInit.created).toContain('docs/discards/.gitkeep');
    expect(loadConfig(godotDir).defaultReviewMode).toBe('audit');

    const hybridDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-hybrid-init-'));
    tempDirs.push(hybridDir);
    fs.writeFileSync(path.join(hybridDir, 'Game.sln'), '');
    fs.writeFileSync(path.join(hybridDir, 'package.json'), '{}');
    initWorkspace(hybridDir);
    expect(loadConfig(hybridDir).defaultReviewMode).toBe('audit');

    const uncappedCfg: CrucibleConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      maxProductionLines: 0,
      loc: { roots: ['src'], extensions: ['.cs'] },
      verifyCommands: [{ name: 'cs-test', command: 'node -e "process.exit(0)"' }],
    };
    fs.writeFileSync(path.join(godotDir, 'crucible.config.json'), JSON.stringify(uncappedCfg, null, 2));
    fs.mkdirSync(path.join(godotDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(godotDir, 'src', 'Core.cs'), 'class Core {\n  int x = 1;\n}\n');
    fs.writeFileSync(path.join(godotDir, 'specs', 'hero.md'), '# Hero\nAdd Hero.');
    await runGit(godotDir, ['add', '.']);
    await runGit(godotDir, ['commit', '-m', 'init godot']);

    let capturedPrompt = '';
    const forgeRes = await runForgeTask({
      repoRoot: godotDir,
      slug: 'hero',
      config: uncappedCfg,
      surgeonFn: async (req) => {
        capturedPrompt = req.prompt;
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'Hero.cs'), 'class Hero {}\n');
        return { summary: 'Added Hero', filesTouched: ['src/Hero.cs'], conversationId: 'c-hero' };
      },
    });
    expect(capturedPrompt).toContain('automated tests');
    expect(capturedPrompt).not.toContain('Vitest tests');
    for (const guardrail of ['Concise Plan:', 'Minimal-Anchor Edits:', 'Concise Tests:', 'Visual/MCP Batching:']) {
      expect(capturedPrompt).toContain(guardrail);
    }
    expect(SURGEON_CONCISE_TESTS_GUARDRAIL.startsWith('Concise Tests:')).toBe(true);
    expect(capturedPrompt).toContain(SURGEON_CONCISE_TESTS_GUARDRAIL);
    expect(SURGEON_VISUAL_BATCH_GUARDRAIL.startsWith('Visual/MCP Batching:')).toBe(true);
    expect(capturedPrompt).toContain(SURGEON_VISUAL_BATCH_GUARDRAIL);
    expect(capturedPrompt).not.toContain('Keep total production LOC <= 0.');
    expect(forgeRes.digest).toContain('LOC 4 (uncapped)');
    expect(forgeRes.digest).not.toContain('/0');

    await verifyWorktreeTask({ repoRoot: godotDir, slug: 'hero', config: uncappedCfg });
    const overviewAfterVerify = fs.readFileSync(path.join(godotDir, RUNTIME_OVERVIEW_REL_PATH), 'utf8');
    expect(overviewAfterVerify).toContain('3 LOC (無制限)');
    expect(overviewAfterVerify).toContain('通常検証 PASS (4 LOC)');
    expect(overviewAfterVerify).not.toContain('/0');

    const fakeAgy = path.join(godotDir, 'fake-agy.cmd');
    fs.writeFileSync(fakeAgy, '@echo off\n', 'utf8');
    const doc = spawnSync(process.execPath, [path.join(REPO_ROOT, 'dist', 'cli.js'), 'diagnose', '--repo', godotDir], {
      encoding: 'utf8',
      env: { ...process.env, CRUCIBLE_AGY_PATH: fakeAgy },
    });
    expect(doc.status).toBe(0);
    expect(doc.stdout).toContain('Production LOC: 3 across 1 files (cap disabled)');
    expect(renderOverviewMarkdown(godotDir)).toContain('3 LOC (無制限)');
  });

  it('applies worktree junctions & copyIfMissing in start/ephemeral worktrees and safely detaches without deleting targets', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-wt-setup-'));
    tempDirs.push(repo);
    await runGit(repo, ['init', '-b', 'main']);
    await runGit(repo, ['config', 'user.name', 'Crucible WT']);
    await runGit(repo, ['config', 'user.email', 'wt@crucible.local']);

    const cfg: CrucibleConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      worktree: {
        junctions: [
          { link: '.godot/imported', target: '.godot-cache/imported' },
          { link: 'local-alias', target: 'tracked-dir' },
          { link: 'missing-link', target: 'does-not-exist' },
        ],
        copyIfMissing: [
          { from: '.godot/editor/state.cfg', to: '.godot/editor/state.cfg' },
          { from: 'tracked-keep.txt', to: 'tracked-keep.txt' },
        ],
      },
    };
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(cfg, null, 2));
    fs.writeFileSync(path.join(repo, '.gitignore'), '.godot/\n.godot-cache/\nlocal-alias/\n.crucible-runtime/\n');
    fs.mkdirSync(path.join(repo, 'tracked-dir'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tracked-dir', 'data.txt'), 'wt-target-v1');
    fs.writeFileSync(path.join(repo, 'tracked-keep.txt'), 'tracked-version');
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'init']);
    const headSha = await runGit(repo, ['rev-parse', 'HEAD']);

    // Uncommitted repo caches seeded into worktree, while tracked-keep.txt is modified on root without overwriting worktree
    fs.mkdirSync(path.join(repo, '.godot-cache', 'imported'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.godot', 'editor'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.godot-cache', 'imported', 'mesh.bin'), 'KEEP_TARGET_INTACT');
    fs.writeFileSync(path.join(repo, '.godot', 'editor', 'state.cfg'), 'cached=1\n');
    fs.writeFileSync(path.join(repo, 'tracked-keep.txt'), 'root-uncommitted-should-not-overwrite');

    const started = await startWorktree({ repoRoot: repo, slug: 'godot-wt', initSpec: true });
    expect(fs.lstatSync(path.join(started.worktreePath, '.godot', 'imported')).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(started.worktreePath, '.godot', 'imported', 'mesh.bin'), 'utf8')).toBe('KEEP_TARGET_INTACT');
    expect(fs.lstatSync(path.join(started.worktreePath, 'local-alias')).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync(path.join(started.worktreePath, 'local-alias'))).toBe(fs.realpathSync(path.join(started.worktreePath, 'tracked-dir')));
    expect(fs.existsSync(path.join(started.worktreePath, 'missing-link'))).toBe(false);
    expect(fs.readFileSync(path.join(started.worktreePath, '.godot', 'editor', 'state.cfg'), 'utf8')).toBe('cached=1\n');
    expect(fs.readFileSync(path.join(started.worktreePath, 'tracked-keep.txt'), 'utf8')).toBe('tracked-version');

    const eph = await createEphemeralWorktree(repo, headSha, 'godot-eph');
    expect(fs.lstatSync(path.join(eph.worktreePath, '.godot', 'imported')).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(eph.worktreePath, '.godot', 'editor', 'state.cfg'), 'utf8')).toBe('cached=1\n');

    // Add an unconfigured nested junction inside worktree and force catch-fallback removal via a fake non-git dir
    const extraTarget = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-extra-target-'));
    tempDirs.push(extraTarget);
    fs.writeFileSync(path.join(extraTarget, 'precious.txt'), 'DO_NOT_DELETE');
    const nestedDir = path.join(eph.worktreePath, 'sub', 'nested-link');
    fs.mkdirSync(path.dirname(nestedDir), { recursive: true });
    fs.symlinkSync(extraTarget, nestedDir, process.platform === 'win32' ? 'junction' : 'dir');
    // Corrupt .git file inside ephemeral worktree so `git worktree remove` fails and hits catch fallback
    fs.rmSync(path.join(eph.worktreePath, '.git'), { force: true });
    await eph.cleanup();
    expect(fs.existsSync(eph.worktreePath)).toBe(false);
    expect(fs.readFileSync(path.join(extraTarget, 'precious.txt'), 'utf8')).toBe('DO_NOT_DELETE');
    expect(fs.readFileSync(path.join(repo, '.godot-cache', 'imported', 'mesh.bin'), 'utf8')).toBe('KEEP_TARGET_INTACT');

    await removeWorktreeSafely(repo, started.worktreePath);
    expect(fs.existsSync(started.worktreePath)).toBe(false);
    expect(fs.readFileSync(path.join(repo, '.godot-cache', 'imported', 'mesh.bin'), 'utf8')).toBe('KEEP_TARGET_INTACT');
  });

  it('uses configured verifyCommands in Surgeon guardrail and reuses identical-HEAD verification fail-closed', async () => {
    const { repo } = await createTempGitRepo();
    const slug = 'verify-reuse';
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    const specContent = '# Verify Reuse\n\n## Target Scope\n- src/app.ts\n';
    fs.writeFileSync(path.join(repo, 'specs', `${slug}.md`), specContent, 'utf8');
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'add spec']);

    const counterFile = path.join(repo, '.crucible-runtime', 'verify-count.txt');
    const counterScript = path.join(repo, 'count-verify.mjs');
    fs.writeFileSync(
      counterScript,
      [
        "import * as fs from 'node:fs';",
        "import * as path from 'node:path';",
        `const p = ${JSON.stringify(counterFile)};`,
        'fs.mkdirSync(path.dirname(p), { recursive: true });',
        "const n = fs.existsSync(p) ? Number(fs.readFileSync(p, 'utf8')) : 0;",
        'fs.writeFileSync(p, String(n + 1));',
      ].join('\n'),
      'utf8',
    );
    await runGit(repo, ['add', 'count-verify.mjs']);
    await runGit(repo, ['commit', '-m', 'add verify counter script']);
    const cfg: CrucibleConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      maxProductionLines: 0,
      maxTaskNetLines: 0,
      run: { defaultReview: false, verifyTier: 'full', maxReviewFixes: 0, scout: { enabled: false } },
      verifyCommands: [
        {
          name: 'custom-fast-check',
          tier: 'fast',
          command: 'node count-verify.mjs',
        },
      ],
    };
    const seenPrompts: string[] = [];
    const runTask = (extra?: { noEvalCache?: boolean }) =>
      runForgeTask({
        repoRoot: repo,
        slug,
        config: cfg,
        autoMerge: false,
        runBlind: false,
        ...(extra?.noEvalCache ? { noEvalCache: true } : {}),
        surgeonFn: async (req) => {
          seenPrompts.push(req.prompt);
          fs.mkdirSync(path.join(req.worktreePath, 'src'), { recursive: true });
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'app.ts'), 'export const V = 1;\n', 'utf8');
          return { summary: 'wrote app.ts', filesTouched: ['src/app.ts'], conversationId: null };
        },
      });

    const readCount = () => (fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, 'utf8')) : 0);

    // 1. First run executes verify once and embeds configured verifyCommands name in guardrail.
    const r1 = await runTask();
    expect(r1.canMerge).toBe(true);
    expect(seenPrompts[0]).toContain('custom-fast-check');
    expect(readCount()).toBe(1);

    // 2. Identical HEAD + clean worktree + matching receipt reuses cached verification (count stays 1).
    const p1 = readTaskStatus(repo, slug)!;
    writeTaskStatus(repo, { ...p1, phase: 'REVIEW_ACTION_NEEDED', verifyAttempts: 0, resumeCount: 0 });
    const r2 = await runTask();
    expect(r2.canMerge).toBe(true);
    expect(readCount()).toBe(1);

    // 3. Fast-tier skipped step prevents reuse for full-tier run (count increments to 2).
    const prev = readTaskStatus(repo, slug)!;
    writeTaskStatus(repo, {
      ...prev,
      phase: 'REVIEW_ACTION_NEEDED',
      resumeCount: 0,
      verification: {
        ...prev.verification!,
        steps: [
          ...prev.verification!.steps,
          { step: 'test', passed: true, durationMs: 0, detail: 'skipped (tier=full)', skipped: true },
        ],
      },
    });
    const r3 = await runTask();
    expect(r3.canMerge).toBe(true);
    expect(readCount()).toBe(2);

    // 4. Explicit noEvalCache bypasses identical-HEAD reuse (count increments to 3).
    const p3 = readTaskStatus(repo, slug)!;
    writeTaskStatus(repo, { ...p3, phase: 'REVIEW_ACTION_NEEDED', resumeCount: 0 });
    const r4 = await runTask({ noEvalCache: true });
    expect(r4.canMerge).toBe(true);
    expect(readCount()).toBe(3);

    // 5. Changing worktree HEAD/contract invalidates reuse.
    const wtPath = getWorktreePath(repo, slug);
    const baseSha = await runGit(repo, ['rev-parse', 'main']);
    const headSha = await runGit(wtPath, ['rev-parse', 'HEAD']);
    const { contractHash } = buildTaskContract({ slug, baseRef: 'main', specMarkdown: specContent, config: cfg });
    expect(matchesGateReceipt(buildGateReceipt({
      baseSha, candidateSha: headSha, contractHash, verifyConfigHash: computeVerifyConfigHash(cfg),
      surfaceHash: computeVerificationSurfaceHash(wtPath), governanceApplied: true, writeGuardMode: 'scoped-strict',
      writeGuardEnabled: true, e2eStatus: 'not-required', semanticContractStatus: 'not-required',
    }), { baseSha, candidateSha: headSha, contractHash, verifyConfigHash: computeVerifyConfigHash(cfg), surfaceHash: computeVerificationSurfaceHash(wtPath) })).toEqual({ ok: true });
  });
});
