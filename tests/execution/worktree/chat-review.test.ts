import { chatReviewInput } from '../../../src/execution/worktree/chat-review.js';
import { renderTrialMarkdown } from '../../../src/observability/telemetry/report-renderer.js';
import { migrateChatSpecs } from '../../../src/execution/worktree/chat-spec-migration.js';
import { renderWorkOrderSpec } from '../../../src/governance/protocol/protocol-ledger.js';
import { mkdirSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, expect, it } from 'vitest';
import { reverifyTrial, runBlindTrial } from '../../../src/verification/blind/blind-engine.js';
import { loadConfig } from '../../../src/config.js';
import { ensureChatWorktree } from '../../../src/execution/worktree/chat-worktree.js';
import { runCli } from '../../../src/cli.js';
import { withStateDb } from '../../../src/infrastructure/database/state-db.js';
import type { RunnerRequest } from '../../../src/types.js';
import { readTrialRecord, runGit } from '../../../src/execution/worktree/worktree.js';
import { cleanupTempDirs, createCachedGitRepoFactory } from '../../helpers/git-repo-fixture.js';

const dirs: string[] = [];
const fixture = createCachedGitRepoFactory({
  prefix: 'crucible-chat-review-', userName: 'Fixture', userEmail: 'fixture@example.com',
  populate(root) {
    writeFileSync(join(root, '.gitignore'), '.crucible-runtime/\n');
    writeFileSync(join(root, 'crucible.config.json'), JSON.stringify({ verifyCommands: [] }));
  },
});
afterEach(() => cleanupTempDirs(dirs));
afterAll(() => fixture.dispose());

it('audits a clean chat HEAD without a chat spec and keeps the session and merge base isolated', async () => {
  const root = await fixture.cloneRepo({ linkNodeModules: false });
  dirs.push(root);
  const sessionId = 's-a';
  const { slug, worktreePath } = await ensureChatWorktree({ repoRoot: root, sessionId });
  const base = await runGit(root, ['rev-parse', 'main']);
  writeFileSync(join(worktreePath, 'view.txt'), 'fin contour');
  await runGit(worktreePath, ['add', 'view.txt']);
  await runGit(worktreePath, ['commit', '-m', 'refine contour']);
  const head = await runGit(worktreePath, ['rev-parse', 'HEAD']);
  const prompts: string[] = [];
  const runner = async (req: RunnerRequest) => {
    prompts.push(req.prompt);
    return { observedModel: req.model, parsedJson: {
      recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'Contour preserved.',
      discardRationale: '', findings: [], productAlerts: [],
    } };
  };
  const review = async (args: string[] = [], caller = sessionId) => {
    let output = '';
    const code = await runCli(['chat-wt', 'review', sessionId, '--json', ...args], {
      cwd: root, env: { ...process.env, CRUCIBLE_CHAT_SESSION_ID: caller },
      writeOut: s => { output += s; },
      runBlindTrial: input => runBlindTrial({ ...input, runners: { agy: runner, codex: runner, claude: runner } }),
    });
    expect(code).toBe(0);
    expect(JSON.parse(output)).toMatchObject({ slug, candidateCommitSha: head, canMerge: true });
  };
  await expect(review([], 's-b')).rejects.toThrow(/different chat session/);
  await review(['--base', base]);
  expect(prompts[0]).toContain('direct edits');
  expect(readTrialRecord(root, slug)?.baseRef).toBe(base);

  withStateDb(root, db => {
    const now = new Date().toISOString();
    for (const id of ['fin', 'elsewhere', 'pending']) db.upsertWorkOrder({
      id, revision: 1, sessionId: id === 'elsewhere' ? 's-b' : sessionId, status: id === 'pending' ? 'ACTIVE' : 'MERGED',
      title: id, purpose: id + ' purpose', acceptanceCriteria: [id + ' criterion'], domainIds: ['motion'],
      publicContracts: [], dependsOn: [], nonGoals: [], rulingRef: null, baselineHash: 'h', physicalScopeGlobs: ['view.txt'],
      complexity: 'simple', attachmentIds: [], createdAt: now, updatedAt: now,
    });
    for (const targets of [['fin'], ['fin', 'elsewhere']]) db.insertProductRuling({
      id: targets.join('-'), authorityTier: 'tier2_orchestrator', triggerKind: 'manual', triggerId: null,
      affectedWorkOrders: targets, decisionSummary: targets.join('-') + ' ruling', criteriaUpdates: ['Shape remains visible.'],
      rationale: 'Private rationale', humanDecisionRef: null, createdAt: now,
    });
  });
  await review();
  const prompt = prompts.at(-1)!;
  for (const phrase of ['fin purpose', 'fin criterion', 'fin ruling', 'Shape remains visible.']) expect(prompt).toContain(phrase);
  expect(prompt).not.toMatch(/elsewhere|pending purpose|Private rationale/);
  expect(readTrialRecord(root, slug)).toMatchObject({ baseRef: 'main', mode: 'audit', candidateCommitSha: head });
  const config = loadConfig(root);
  const count = prompts.length;
  const repeated = await reverifyTrial({
    repoRoot: root, slug, config, evaluatorIds: [config.evaluators[0]!.id],
    runners: { agy: runner, codex: runner, claude: runner },
  });
  expect(repeated.canMerge).toBe(true);
  expect(prompts[count]).toContain('Shape remains visible.');
  expect(await runGit(root, ['rev-parse', 'main'])).toBe(base);
  expect(await runGit(worktreePath, ['rev-parse', 'HEAD'])).toBe(head);
  mkdirSync(join(worktreePath, 'specs'), { recursive: true });
  withStateDb(root, db => {
    for (const id of ['fin', 'elsewhere', 'pending']) {
      writeFileSync(join(worktreePath, 'specs', id + '.md'), renderWorkOrderSpec(db.getWorkOrder(id)!, db.listProductRulings()));
    }
  });
  await runGit(worktreePath, ['add', 'specs']);
  await runGit(worktreePath, ['commit', '-m', 'legacy']);
  expect(await migrateChatSpecs(root, sessionId, {})).toMatchObject({ files: ['specs/fin.md'], commit: null });
  expect(existsSync(join(worktreePath, 'specs/fin.md'))).toBe(true);
  await expect(migrateChatSpecs(root, sessionId, { CRUCIBLE_CHAT_SESSION_ID: sessionId }, true)).rejects.toThrow(/outside/);
  const blocked = await runBlindTrial({
    ...await chatReviewInput(root, sessionId, {}),
    preVerified: { passed: false, targetDir: worktreePath, productionFiles: 0, productionLines: 0, maxProductionLines: 0,
      steps: [{ step: 'spec-write-guard', passed: false, durationMs: 1, detail: 'specs/fin.md [other-task-spec]' }] },
  });
  expect(blocked.roundCount).toBe(repeated.roundCount);
  const report = renderTrialMarkdown(blocked);
  expect(report).toContain('chat-wt migrate-specs s-a');
  expect(report).not.toMatch(/BLIND_LOOP_CIRCUIT_BREAKER|specs\/chat-s-a.md/);
  const result = await migrateChatSpecs(root, sessionId, {}, true);
  expect(await runGit(worktreePath, ['diff', '--name-only', result.head, 'HEAD'])).toBe('specs/fin.md');
  expect((await migrateChatSpecs(root, sessionId, {}, true)).commit).toBeNull();
  writeFileSync(join(worktreePath, 'view.txt'), 'dirty');
  await expect(review()).rejects.toThrow(/uncommitted changes/);
}, 30_000);

it('requires a fresh visual review of the combined chat HEAD before merging it into main', async () => {
  const root = await fixture.cloneRepo({ linkNodeModules: false });
  dirs.push(root);
  const sessionId = 's-color';
  // Single-pixel GIF. The candidate renderer reads its red channel from the checked-out change.
  const gif = '47494638396101000100800000400000ffffff21f90401000001002c00000000010001000002024401003b';
  writeFileSync(join(root, 'target.gif'), Buffer.from(gif, 'hex'));
  writeFileSync(join(root, 'capture.cjs'), `
    const fs = require('node:fs'), path = require('node:path');
    const pixel = Buffer.from('${gif}', 'hex');
    pixel[13] = Number(fs.readFileSync('shade.txt', 'utf8'));
    fs.writeFileSync(path.join(process.env.CRUCIBLE_INSPECT_ARTIFACT_DIR, 'view.gif'), pixel);
  `);
  writeFileSync(join(root, 'crucible.config.json'), JSON.stringify({
    verifyCommands: [], inspector: { capturePresets: [{
      id: 'swatch', command: 'node capture.cjs',
      review: { changedGlobs: ['shade.txt'], views: [{ target: 'target.gif', output: 'view.gif' }] },
    }] },
  }));
  await runGit(root, ['add', '.']);
  await runGit(root, ['commit', '-m', 'enable visual review']);
  const { worktreePath } = await ensureChatWorktree({ repoRoot: root, sessionId });
  writeFileSync(join(worktreePath, 'shade.txt'), '65');
  await runGit(worktreePath, ['add', 'shade.txt']);
  await runGit(worktreePath, ['commit', '-m', 'set shade']);
  const inspected: number[][] = [];
  const runner = async (req: RunnerRequest) => {
    inspected.push((req.visualAttachments ?? []).map(a => readFileSync(a.stagedPath)[13]!));
    return { observedModel: req.model, parsedJson: {
      recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'Close color match.',
      discardRationale: '', findings: [], productAlerts: [],
      visualComparisons: [{ view: 1, verdict: 'PASS', observation: 'The candidate is a slightly brighter red.' }],
    } };
  };
  async function chat(action: 'merge' | 'review') {
    let output = '';
    await runCli(['chat-wt', action, sessionId, '--json'], {
      cwd: root, env: { ...process.env, CRUCIBLE_CHAT_SESSION_ID: sessionId }, writeOut: s => { output += s; },
      runBlindTrial: input => runBlindTrial({ ...input, runners: { agy: runner, codex: runner, claude: runner } }),
    });
    return JSON.parse(output);
  }
  const original = await runGit(worktreePath, ['rev-parse', 'HEAD']);
  for (const attempt of ['missing', 'rebased', 'criteria changed']) {
    if (attempt === 'rebased') await runGit(root, ['commit', '--allow-empty', '-m', 'advance main']);
    if (attempt === 'criteria changed') withStateDb(root, db => {
      const now = new Date().toISOString();
      db.upsertWorkOrder({
        id: 'swatch', revision: 1, sessionId, status: 'MERGED', title: 'Swatch', purpose: 'Adjust red',
        acceptanceCriteria: ['The swatch must be slightly brighter.'], domainIds: ['color'], publicContracts: [],
        dependsOn: [], nonGoals: [], rulingRef: null, baselineHash: 'h', physicalScopeGlobs: ['shade.txt'],
        complexity: 'simple', attachmentIds: [], createdAt: now, updatedAt: now,
      });
    });
    const base = await runGit(root, ['rev-parse', 'main']);
    expect(await chat('merge')).toMatchObject({ ok: false, merged: false, error: expect.stringContaining('chat-wt review s-color') });
    expect(await runGit(root, ['rev-parse', 'main'])).toBe(base);
    const head = await runGit(worktreePath, ['rev-parse', 'HEAD']);
    if (attempt === 'rebased') expect(head).not.toBe(original);
    expect(await chat('review')).toMatchObject({
      candidateCommitSha: head, canMerge: true, visualEvaluationStatus: 'evaluated', evidence: 'candidate',
      presetId: 'swatch', comparisons: [{ output: 'view.gif', verdict: 'PASS' }],
    });
    expect(await runGit(root, ['rev-parse', 'main'])).toBe(base);
  }
  expect(inspected).toEqual([[64, 65], [64, 65], [64, 65]]);
  const reviewed = await runGit(worktreePath, ['rev-parse', 'HEAD']);
  const merged = await chat('merge');
  expect(merged, merged.error).toMatchObject({ ok: true, merged: true, mergedCommitSha: reviewed });
  expect(await runGit(root, ['rev-parse', 'main'])).toBe(reviewed);
  expect(existsSync(worktreePath)).toBe(false);
}, 45_000);
