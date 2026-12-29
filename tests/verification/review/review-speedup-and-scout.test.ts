import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { resolveReviewProfileOverrides, runBlindTrial } from '../../../src/verification/blind/blind-engine.js';
import { queryExecutionTelemetry } from '../../../src/observability/telemetry/execution-telemetry.js';
import { getForgeScoutRelPath } from '../../../src/execution/forge/forge-scout.js';
import { resolveWorkerEscalatedModel, runForgeTask } from '../../../src/execution/forge/forge.js';
import { updateTaskOverview } from '../../../src/infrastructure/database/state-snapshot.js';
import type { CrucibleConfig, RunnerRequest, RunnerSuccess, SurgeonRequest } from '../../../src/types.js';
import { runGit, startWorktree } from '../../../src/execution/worktree/worktree.js';
import { cleanupTempDirs, createForgeTempRepoFactory } from '../../helpers/git-repo-fixture.js';

const tempDirs: string[] = [];
const forgeRepoFactory = createForgeTempRepoFactory();
const createTempGitRepo = () => forgeRepoFactory.createTempGitRepo(tempDirs);

afterEach(() => cleanupTempDirs(tempDirs));
afterAll(() => forgeRepoFactory.dispose());

const approveAudit = {
  recommendation: 'APPROVE',
  conceptualIntegrityScore: 9,
  summary: 'clean',
  discardRationale: '',
  findings: [],
};

const passingBlackbox = {
  targetedRisks: ['zero'],
  testFileContent: `import { describe, it, expect } from 'vitest';\nimport { add } from '../src/math.js';\ndescribe('add', () => { it('adds', () => expect(add(1, 2)).toBe(3)); });\n`,
};

describe('reviewProfiles, blackbox reuse, Q sub-spans, and Scout/Worker separation', () => {
  it('applies reviewProfiles by complexity while letting explicit --mode override', () => {
    const config: CrucibleConfig = {
      schemaVersion: 'crucible-config-v1',
      maxProductionLines: 0,
      defaultReviewMode: 'both',
      maxBundleBytes: 180_000,
      evaluatorTimeoutMs: 60_000,
      minBlockingSeverity: 4,
      worker: { provider: 'agy', model: 'gemini-pro-orchestrator-neon-xhigh', effort: 'xhigh' },
      evaluators: [
        { id: 'antigravity', label: 'Agy', provider: 'agy', model: 'gemini-pro-orchestrator-neon-xhigh', effort: 'xhigh', required: true, quotaExempt: false },
        { id: 'codex', label: 'Codex', provider: 'codex', model: 'gpt-6.3-astra', effort: 'ultra', required: false, quotaExempt: true },
      ],
      reviewProfiles: {
        simple: { mode: 'audit', model: 'gemini-pro-orchestrator-neon-medium', effort: 'medium' },
      },
    };
    const simpleRes = resolveReviewProfileOverrides({ config, complexity: 'simple', evaluators: config.evaluators });
    expect(simpleRes.mode).toBe('audit');
    expect(simpleRes.evaluators[0]?.model).toBe('gemini-pro-orchestrator-neon-medium');
    expect(simpleRes.evaluators[1]?.model).toBe('gpt-6.3-astra');

    const explicitMode = resolveReviewProfileOverrides({ config, complexity: 'simple', explicitMode: 'both', evaluators: config.evaluators });
    expect(explicitMode.mode).toBe('both');
  });

  it('reuses blackbox test suite across rounds when public API promptHash is unchanged and records Q sub-spans', async () => {
    const { repo, config } = await createTempGitRepo();
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'bb-reuse.md'), '# Math\nExport add(a, b).');
    await runGit(repo, ['add', 'specs/bb-reuse.md']);
    await runGit(repo, ['commit', '-m', 'spec']);

    let blackboxCalls = 0;
    let auditCalls = 0;
    const runners = {
      agy: async (req: RunnerRequest): Promise<RunnerSuccess> => {
        if (req.prompt.includes('black-box adversarial test author')) {
          blackboxCalls += 1;
          return { parsedJson: passingBlackbox, observedModel: 'gemini-4-neon-xhigh', toolCallCount: 0, usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 200 } };
        }
        auditCalls += 1;
        return { parsedJson: approveAudit, observedModel: 'gemini-4-neon-xhigh', toolCallCount: 1, usage: { inputTokens: 300, cachedInputTokens: 0, outputTokens: 50 } };
      },
      codex: async () => { throw new Error('unused'); },
      claude: async () => { throw new Error('unused'); },
    };
    const fastCfg: CrucibleConfig = {
      ...config,
      defaultReviewMode: 'both',
      evaluators: [{ id: 'antigravity', label: 'Agy', provider: 'agy', model: 'gemini-pro-orchestrator-neon-xhigh', effort: 'xhigh', required: true, quotaExempt: false }],
    };

    const wt = await runForgeTask({
      repoRoot: repo,
      slug: 'bb-reuse',
      config: fastCfg,
      noScout: true,
      surgeonFn: async (req) => {
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'math.ts'), 'export function add(a: number, b: number): number { return a + b; }\n');
        return { summary: 'added math', filesTouched: ['src/math.ts'], conversationId: 'c1' };
      },
    });
    expect(wt.verification.passed).toBe(true);

    // Round 1 generates blackbox + runs audit
    const t1 = await runBlindTrial({ repoRoot: repo, slug: 'bb-reuse', config: fastCfg, mode: 'both', noCache: false, runners });
    expect(blackboxCalls).toBe(1);
    expect(auditCalls).toBe(1);
    expect(t1.evaluatorResults[0]?.blackbox?.promptHash).toMatch(/^[0-9a-f]{64}$/);

    // Round 2 touches only internal implementation body (public API signatures unchanged) -> reuses blackbox test!
    fs.writeFileSync(path.join(wt.worktreePath, 'src', 'math.ts'), 'export function add(a: number, b: number): number { /* internal tweak */ return a + b; }\n');
    await runGit(wt.worktreePath, ['add', 'src/math.ts']);
    await runGit(wt.worktreePath, ['commit', '-m', 'internal tweak']);
    const t2 = await runBlindTrial({ repoRoot: repo, slug: 'bb-reuse', config: fastCfg, mode: 'both', noCache: false, runners });
    expect(blackboxCalls).toBe(1);
    expect(auditCalls).toBe(2);
    expect(t2.evaluatorResults[0]?.blackbox?.outcome.compiled).toBe(true);

    const tele = queryExecutionTelemetry(repo, { slug: 'bb-reuse' });
    const subStages = tele.subStageSummary.map((s) => s.stage);
    expect(subStages).toContain('review_blackbox_gen');
    expect(subStages).toContain('review_blackbox_exec');
    expect(subStages).toContain('review_audit');
  });

  it('runs Scout before Worker, skips context pack for create-only briefs, passes accept-edits mode, and records phase sub-spans', async () => {
    const { repo, config } = await createTempGitRepo();
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'scout-demo.md'), '# Scout Demo\nCreate src/hello.ts.');

    let seenReq: SurgeonRequest | null = null;
    await runForgeTask({
      repoRoot: repo,
      slug: 'scout-demo',
      config,
      scoutFn: async () => ({
        parsedJson: {
          summary: 'Create a minimal hello helper module.',
          targetFiles: [{ path: 'src/hello.ts', action: 'create', reason: 'new module' }],
          conventions: ['Use ESM .js extensions'],
          implementationPlan: ['Write hello() in src/hello.ts'],
          testPlan: ['Add a unit test'],
          risks: ['None'],
        },
        observedModel: 'gemini-4-neon-medium',
        usage: { inputTokens: 80, cachedInputTokens: 0, outputTokens: 40 },
      }),
      surgeonFn: async (req) => {
        seenReq = req;
        req.onProgress?.({ kind: 'init', conversationId: 's-1' });
        req.onProgress?.({ kind: 'tool', stepIndex: 1, toolName: 'read_file', state: 'done', detail: 'package.json' });
        req.onProgress?.({ kind: 'tool', stepIndex: 2, toolName: 'exit_plan_mode', state: 'done' });
        req.onProgress?.({ kind: 'tool', stepIndex: 3, toolName: 'write_file', state: 'done', detail: 'src/hello.ts' });
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'hello.ts'), 'export const hello = () => "hi";\n');
        return { summary: 'done', filesTouched: ['src/hello.ts'], conversationId: 's-1' };
      },
    });
    expect(seenReq).not.toBeNull();
    expect(seenReq!.prompt).toContain('## Investigation Brief (Scout)');
    expect(seenReq!.prompt).not.toContain('## Auto Context Pack');
    expect(seenReq!.mode).toBe('accept-edits');
    expect(fs.existsSync(path.join(repo, getForgeScoutRelPath('scout-demo')))).toBe(true);

    const tele = queryExecutionTelemetry(repo, { slug: 'scout-demo' });
    expect(tele.processSummaries.map((p) => `${p.workOrderId}:${p.category}`)).toContain('scout-demo:調査');
    expect(tele.processSummaries.map((p) => `${p.workOrderId}:${p.category}`)).toContain('scout-demo:実装');
    expect(tele.subStageSummary.map((s) => s.stage)).toContain('context_pack');
  });

  it('falls back gracefully when Scout throws', async () => {
    const { repo, config } = await createTempGitRepo();
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'scout-fallback.md'), '# Fallback\nCreate src/fb.ts.');

    let workerRan = false;
    let workerMode: string | undefined;
    const res = await runForgeTask({
      repoRoot: repo,
      slug: 'scout-fallback',
      config,
      scoutFn: async () => { throw new Error('scout boom'); },
      surgeonFn: async (req) => {
        workerRan = true;
        workerMode = req.mode;
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'fb.ts'), 'export const fb = 1;\n');
        return { summary: 'fallback ok', filesTouched: ['src/fb.ts'], conversationId: 'fb-1' };
      },
    });
    expect(workerRan).toBe(true);
    expect(workerMode).toBeUndefined();
    expect(res.verification.passed).toBe(true);
  });

  it('skips Scout adaptively on simple/standard tasks when run.scout.adaptive is true', async () => {
    const { repo, config } = await createTempGitRepo();
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'adapt-simple.md'), '# Simple\nCreate src/s.ts.');
    fs.writeFileSync(path.join(repo, 'specs', 'adapt-complex.md'), '# Complex\nCreate src/c.ts.');
    const adaptCfg: CrucibleConfig = {
      ...config,
      run: { ...(config.run ?? {}), scout: { enabled: true, adaptive: true } },
    };
    await runForgeTask({
      repoRoot: repo,
      slug: 'adapt-simple',
      complexity: 'simple',
      config: adaptCfg,
      surgeonFn: async (req) => {
        fs.writeFileSync(path.join(req.worktreePath, 'src', 's.ts'), 'export const s = 1;\n');
        return { summary: 'ok', filesTouched: ['src/s.ts'], conversationId: 's1' };
      },
    });
    const simpleLog = fs.readFileSync(path.join(repo, '.crucible-runtime', 'forge-logs', 'adapt-simple.log'), 'utf8');
    expect(simpleLog).toContain('[scout] skipped (adaptive: complexity=simple)');

    await runForgeTask({
      repoRoot: repo,
      slug: 'adapt-complex',
      complexity: 'complex',
      config: adaptCfg,
      surgeonFn: async (req) => {
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'c.ts'), 'export const c = 1;\n');
        return { summary: 'ok', filesTouched: ['src/c.ts'], conversationId: 'c1' };
      },
    });
    const complexLog = fs.readFileSync(path.join(repo, '.crucible-runtime', 'forge-logs', 'adapt-complex.log'), 'utf8');
    expect(complexLog).not.toContain('[scout] skipped (adaptive:');
  });

  it.each([
    ['low', 0, false, false, 'agy', 'gemini-4-neon-low', 'low', false],
    ['low', 1, false, false, 'agy', 'gemini-4-neon-low', 'low', false],
    ['low', 2, false, false, 'agy', 'gemini-4-neon-medium', 'medium', true],
    ['low', 3, false, false, 'agy', 'gemini-4-neon-high', 'high', true],
    ['low', 4, false, false, 'agy', 'gemini-4-neon-xhigh', 'xhigh', true],
    ['low', 6, false, false, 'agy', 'gemini-4-neon-xhigh', 'xhigh', true],
    ['low', 1, true, false, 'agy', 'gemini-4-neon-medium', 'medium', true],
    ['low', 2, true, false, 'agy', 'gemini-4-neon-high', 'high', true],
    ['low', 3, true, false, 'agy', 'gemini-4-neon-xhigh', 'xhigh', true],
    ['low', 3, false, true, 'agy', 'gemini-4-neon-low', 'low', false],
    ['medium', 2, false, false, 'agy', 'gemini-pro-orchestrator-neon-medium', 'medium', false],
    ['low', 0, false, false, 'codex', 'gpt-6.3-astra', 'low', false],
    ['low', 1, false, false, 'codex', 'gpt-6.3-astra', 'low', false],
    ['low', 2, false, false, 'codex', 'gpt-6.3-astra', 'medium', true],
    ['low', 3, false, false, 'codex', 'gpt-6.3-astra', 'high', true],
    ['low', 4, false, false, 'codex', 'gpt-6.3-astra', 'xhigh', true],
    ['low', 1, true, false, 'codex', 'gpt-6.3-astra', 'medium', true],
    ['low', 3, true, false, 'codex', 'gpt-6.3-astra', 'xhigh', true],
    ['low', 3, false, true, 'codex', 'gpt-6.3-astra', 'low', false],
    ['low', 0, false, false, 'claude', 'claude-opus-5-6', 'low', false],
    ['low', 1, false, false, 'claude', 'claude-opus-5-6', 'low', false],
    ['low', 2, false, false, 'claude', 'claude-opus-5-6', 'medium', true],
    ['low', 3, false, false, 'claude', 'claude-opus-5-6', 'high', true],
    ['low', 4, false, false, 'claude', 'claude-opus-5-6', 'xhigh', true],
    ['low', 2, true, false, 'claude', 'claude-opus-5-6', 'high', true],
    ['high', 1, false, false, 'claude', 'claude-fable-5-2', 'high', false],
    ['high', 2, false, false, 'claude', 'claude-fable-5-2', 'xhigh', true],
  ] as const)(
    'resolveWorkerEscalatedModel(%s, fail=%d, revRej=%s, locked=%s, %s) -> %s',
    (baseEffort, consecutiveFailures, reviewRejected, locked, provider, expectedModel, expectedEffort, expectedEscalated) => {
      const baseModel = provider === 'agy'
        ? (expectedModel.startsWith('gemini-pro-orchestrator') ? expectedModel : `gemini-4-neon-${baseEffort}`)
        : expectedModel;
      const res = resolveWorkerEscalatedModel({
        provider,
        baseModel,
        baseEffort,
        consecutiveFailures,
        reviewRejected,
        locked,
      });
      expect(res.model).toBe(expectedModel);
      expect(res.effort).toBe(expectedEffort);
      expect(res.escalated).toBe(expectedEscalated);
    },
  );

  it('escalates Worker effort across verify retries in runForgeTask (low -> low -> medium -> high)', async () => {
    const { repo, config } = await createTempGitRepo();
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'ladder-demo.md'), '# Ladder Demo\nCreate src/ladder.ts.');
    const ladderCfg: CrucibleConfig = {
      ...config,
      worker: { provider: 'agy', model: 'gemini-4-neon-low', effort: 'low' },
      verifyCommands: [
        { name: 'always-check', command: 'node -e "process.exit(require(\'node:fs\').existsSync(\'pass.flag\') ? 0 : 1)"' },
      ],
      run: { ...(config.run ?? {}), defaultReview: false, scout: { enabled: false } },
    };
    const seen: Array<{ model: string; effort: string }> = [];
    const res = await runForgeTask({
      repoRoot: repo,
      slug: 'ladder-demo',
      config: ladderCfg,
      maxFixes: 3,
      noScout: true,
      surgeonFn: async (req) => {
        seen.push({ model: req.model, effort: req.effort });
        if (seen.length === 1) {
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'ladder.ts'), 'export const v = 1;\n');
        } else if (seen.length === 4) {
          fs.writeFileSync(path.join(req.worktreePath, 'pass.flag'), 'ok\n');
        }
        return { summary: `attempt ${seen.length}`, filesTouched: ['src/ladder.ts'], conversationId: 'ladder-c1' };
      },
    });
    expect(res.verification.passed).toBe(true);
    expect(seen).toEqual([
      { model: 'gemini-4-neon-low', effort: 'low' },
      { model: 'gemini-4-neon-low', effort: 'low' },
      { model: 'gemini-4-neon-medium', effort: 'medium' },
      { model: 'gemini-4-neon-high', effort: 'high' },
    ]);
  });

  it.each([
    ['astra', 'codex', 'gpt-6.3-astra'],
    ['opus', 'claude', 'claude-opus-5-6'],
  ] as const)(
    'escalates %s (%s/%s) effort across verify retries without locking profile escalation and honors Worker Profile spec header',
    async (profileName, expectedProvider, expectedModel) => {
      const { repo, config } = await createTempGitRepo();
      fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
      fs.writeFileSync(
        path.join(repo, 'specs', `prof-${profileName}.md`),
        `# Profile ${profileName}\n- **Worker Profile:** \`${profileName}\`\nCreate src/p.ts.\n`,
      );
      const profCfg: CrucibleConfig = {
        ...config,
        models: {
          ...config.models,
          workerProfiles: {
            ...config.models?.workerProfiles,
            astra: { provider: 'codex', model: 'gpt-6.3-astra', effort: 'low', timeoutMs: 600_000 },
            opus: { provider: 'claude', model: 'claude-opus-5-6', effort: 'low', timeoutMs: 600_000 },
          },
        },
        verifyCommands: [
          { name: 'always-check', command: 'node -e "process.exit(require(\'node:fs\').existsSync(\'pass.flag\') ? 0 : 1)"' },
        ],
        run: { ...(config.run ?? {}), defaultReview: false, scout: { enabled: false } },
      };
      const seen: Array<{ model: string; effort: string }> = [];
      const res = await runForgeTask({
        repoRoot: repo,
        slug: `prof-${profileName}`,
        config: profCfg,
        maxFixes: 3,
        noScout: true,
        surgeonRunners: {
          [expectedProvider]: async (req: SurgeonRequest) => {
            seen.push({ model: req.model, effort: req.effort });
            if (seen.length === 1) {
              fs.writeFileSync(path.join(req.worktreePath, 'src', 'p.ts'), 'export const p = 1;\n');
            } else if (seen.length === 4) {
              fs.writeFileSync(path.join(req.worktreePath, 'pass.flag'), 'ok\n');
            }
            return { summary: `attempt ${seen.length}`, filesTouched: ['src/p.ts'], conversationId: `c-${profileName}` };
          },
        },
      });
      expect(res.verification.passed).toBe(true);
      expect(seen).toEqual([
        { model: expectedModel, effort: 'low' },
        { model: expectedModel, effort: 'low' },
        { model: expectedModel, effort: 'medium' },
        { model: expectedModel, effort: 'high' },
      ]);
    },
  );

  it.each([
    ['round 1 review_diff stays low', 'gemini-4-neon-low', 'low', { roundCount: 1 }, false, 'gemini-4-neon-low', 'low'],
    ['round 2 review_diff escalates low -> medium', 'gemini-4-neon-low', 'low', { roundCount: 2 }, false, 'gemini-4-neon-medium', 'medium'],
    ['review_product starts low', 'gemini-4-neon-low', 'low', { roundCount: 1, isProductReview: true }, false, 'gemini-4-neon-low', 'low'],
    ['zeroContext starts low', 'gemini-4-neon-low', 'low', { roundCount: 1, zeroContext: true }, false, 'gemini-4-neon-low', 'low'],
    ['explicitEvaluatorIds skips escalation', 'gemini-4-neon-low', 'low', { roundCount: 2, zeroContext: true }, true, 'gemini-4-neon-low', 'low'],
    ['already high never downgrades on round 2', 'gemini-4-neon-high', 'high', { roundCount: 2 }, false, 'gemini-4-neon-high', 'high'],
    ['non-Neon model untouched', 'gemini-pro-orchestrator-neon-medium', 'medium', { roundCount: 2, zeroContext: true }, false, 'gemini-pro-orchestrator-neon-medium', 'medium'],
  ] as const)(
    'resolveReviewProfileOverrides risk escalation: %s',
    (_label, model, effort, extra, hasExplicit, expectedModel, expectedEffort) => {
      const cfg: CrucibleConfig = {
        schemaVersion: 'crucible-config-v1',
        maxProductionLines: 0,
        maxBundleBytes: 180_000,
        defaultReviewMode: 'audit',
        evaluatorTimeoutMs: 60_000,
        minBlockingSeverity: 4,
        worker: { provider: 'agy', model: 'gemini-4-neon-low', effort: 'low' },
        evaluators: [{ id: 'antigravity', label: 'Agy', provider: 'agy', model, effort, required: true, quotaExempt: false }],
      };
      const out = resolveReviewProfileOverrides({
        config: cfg,
        evaluators: cfg.evaluators,
        ...extra,
        ...(hasExplicit ? { explicitEvaluatorIds: ['antigravity'] } : {}),
      });
      expect(out.evaluators[0]?.model).toBe(expectedModel);
      expect(out.evaluators[0]?.effort).toBe(expectedEffort);
    },
  );

  it('triggers diagnostic Scout and resets Surgeon conversation on 2nd resume after failure even when brief exists and adaptive scout is enabled', async () => {
    const { repo, config } = await createTempGitRepo();
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'diag-resume.md'), '# Diag Resume\nUpdate src/index.ts.');
    const adaptiveCfg: CrucibleConfig = {
      ...config,
      run: {
        defaultReview: false,
        verifyTier: 'fast',
        maxReviewFixes: 0,
        scout: { enabled: true, adaptive: true, timeoutMs: 30_000, maxContextPackTokens: 8_000 },
      },
    };
    // Seed initial scout brief and prior resumeCount=1 + prior conversation + verify failure.
    fs.mkdirSync(path.dirname(path.join(repo, getForgeScoutRelPath('diag-resume'))), { recursive: true });
    fs.writeFileSync(path.join(repo, getForgeScoutRelPath('diag-resume')), '## Old Brief\n', 'utf8');
    await startWorktree({ repoRoot: repo, slug: 'diag-resume', initSpec: true });
    updateTaskOverview(repo, 'diag-resume', {
      phase: 'VERIFY_FAILED',
      headSha: null,
      verifiedSha: null,
      verifyPassed: false,
      verifyAttempts: 1,
      lastConversationId: 'agy:stale-conv-1',
      resumeCount: 1,
      lastExitReason: 'verify_failed',
      note: 'failed verify',
      verification: {
        targetDir: repo,
        passed: false,
        productionFiles: 1,
        productionLines: 1,
        maxProductionLines: 0,
        steps: [{ step: 'game-rocks-heavy', passed: false, durationMs: 500, detail: 'exclusive scope upgrade error' }],
      },
    });

    let scoutPrompt = '';
    let seenReq: SurgeonRequest | null = null;
    const res = await runForgeTask({
      repoRoot: repo,
      slug: 'diag-resume',
      config: adaptiveCfg,
      resume: true,
      maxResumes: 3,
      scoutFn: async (req) => {
        scoutPrompt = req.prompt;
        return {
          parsedJson: {
            summary: 'Fix scope nesting in rocks test.',
            targetFiles: [{ path: 'src/index.ts', action: 'edit', reason: 'resolve root cause' }],
            conventions: ['Keep tests deterministic'],
            implementationPlan: ['Pre-warm outside gate'],
            testPlan: ['Re-run targeted check'],
            risks: ['None'],
          },
          observedModel: 'gemini-4-neon-medium',
        };
      },
      surgeonFn: async (req) => {
        seenReq = req;
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'index.ts'), 'export const fixed = true;\n');
        return { summary: 'fixed', filesTouched: ['src/index.ts'], conversationId: 'fresh-conv-2' };
      },
    });
    expect(res.verification.passed).toBe(true);
    expect(scoutPrompt).toContain('ZERO-BIAS ROOT-CAUSE DIAGNOSIS');
    expect(scoutPrompt).toContain('game-rocks-heavy');
    expect(seenReq).not.toBeNull();
    expect(seenReq!.resumeConversationId).toBeUndefined();
    expect(seenReq!.prompt).toContain('## Diagnostic Investigation Brief (Scout — Zero-Bias Root-Cause Analysis)');
    expect(seenReq!.prompt).toContain('## Previous Verification Failure');
  });
});
