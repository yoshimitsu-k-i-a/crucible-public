import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, afterEach, expect, it } from 'vitest';
import { runBlindTrial } from '../../../src/verification/blind/blind-engine.js';
import { loadConfig } from '../../../src/config.js';
import { issueOrReviseWorkOrder } from '../../../src/governance/protocol/protocol-ledger.js';
import { registerSessionAttachment } from '../../../src/intelligence/context/session-attachments.js';
import type { RunnerRequest, VisualComparison } from '../../../src/types.js';
import { checkVisualMerge, runGit, startWorktree } from '../../../src/execution/worktree/worktree.js';
import { renderTrialMarkdown } from '../../../src/observability/telemetry/report-renderer.js';
import { cleanupTempDirs, createCachedGitRepoFactory } from '../../helpers/git-repo-fixture.js';

// Valid 1x1 PNGs with slightly different red swatches, so swapped or duplicated images are observable.
const target = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4IGIEAAMuATdTB4GhAAAAAElFTkSuQmCC';
const candidate = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4KmIEAAM9ATxLdVnIAAAAAElFTkSuQmCC';
const slug = 'front-swatch';
const tempRepos: string[] = [];
const fixture = createCachedGitRepoFactory({
  prefix: 'crucible-product-', userName: 'Fixture', userEmail: 'fixture@example.com',
  populate(repo) {
    fs.writeFileSync(path.join(repo, '.gitignore'), '.crucible-runtime/\n');
    fs.mkdirSync(path.join(repo, 'docs', 'ontology'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'docs', 'ontology', 'core.md'),
      '# Ontology: Core\n- **Status:** active\n- **AppliesTo:** src/**\n## Responsibility\nSwatch rendering.\n');
    fs.mkdirSync(path.join(repo, 'targets'));
    fs.writeFileSync(path.join(repo, 'targets', 'front.png'), Buffer.from(target, 'base64'));
    // Only the candidate has this module. A successful command can still fail to emit its image.
    fs.writeFileSync(path.join(repo, 'render.mjs'), `
      import { existsSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { createHash } from 'node:crypto';
      import swatch from './src/swatch.mjs';
      if (!existsSync('.crucible-runtime/omit')) {
        writeFileSync(join(process.env.CRUCIBLE_INSPECT_ARTIFACT_DIR, 'front.png'), Buffer.from(swatch, 'base64'));
        writeFileSync(join(process.env.CRUCIBLE_INSPECT_ARTIFACT_DIR, 'motion.png'), Buffer.from('${baseline}', 'base64'));
        writeFileSync(join(process.env.CRUCIBLE_INSPECT_ARTIFACT_DIR, 'capture-model.json'), JSON.stringify({
          inspectionId: process.env.CRUCIBLE_INSPECT_ID,
          images: [{ file: 'front.png', modelId: 'swatch-v2', sha256: createHash('sha256').update(Buffer.from(swatch, 'base64')).digest('hex') }],
        }));
      }
    `);
  },
});
afterAll(() => fixture.dispose());
afterEach(() => cleanupTempDirs(tempRepos));

const baseline = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

async function setup(referenceOnly = false, compareBase = false) {
  const repoRoot = await fixture.cloneRepo({ linkNodeModules: false });
  tempRepos.push(repoRoot);
  fs.writeFileSync(path.join(repoRoot, 'crucible.config.json'), JSON.stringify({
    verifyCommands: [], evalCache: { enabled: true },
    inspector: { capturePresets: [{
      id: 'front', command: 'node render.mjs',
      review: { compareBase, ...(compareBase ? { expectedModelId: 'swatch-v2' } : {}),
        changedGlobs: [referenceOnly ? 'assets/**' : 'src/**'], views: [{ target: 'targets/front.png', output: 'front.png' }] },
    }] },
  }));
  const config = loadConfig(repoRoot);
  const sessionId = 'sess-swatch';
  const reference = referenceOnly && registerSessionAttachment(repoRoot, {
    sessionId, filePath: path.join(repoRoot, 'targets', 'front.png'),
  });
  issueOrReviseWorkOrder(repoRoot, {
    id: slug, title: 'Front swatch', purpose: 'Render a red swatch.', domainIds: ['core'],
    acceptanceCriteria: ['The front view is red.'],
    ...(reference ? { sessionId, attachmentIds: [reference.logicalRef.attachmentId] } : {}),
  });
  if (compareBase) {
    fs.mkdirSync(path.join(repoRoot, 'src'));
    fs.writeFileSync(path.join(repoRoot, 'src', 'swatch.mjs'), `export default '${baseline}';\n`);
  }
  await runGit(repoRoot, ['add', '.']);
  await runGit(repoRoot, ['commit', '-m', 'add review contract']);
  const { worktreePath } = await startWorktree({ repoRoot, slug, config });
  fs.mkdirSync(path.join(worktreePath, 'src'), { recursive: true });
  fs.writeFileSync(path.join(worktreePath, 'src', 'swatch.mjs'), `export default '${candidate}';\n`);
  await runGit(worktreePath, ['add', '.']);
  await runGit(worktreePath, ['commit', '-m', 'render front swatch']);
  const audits: { prompt: string; images: string[] }[] = [];
  const review = (visualComparisons?: readonly VisualComparison[]) => {
    const runner = async (req: RunnerRequest) => {
      const images = (req.visualAttachments ?? []).map(a => fs.readFileSync(a.stagedPath).toString('base64'));
      audits.push({ prompt: req.prompt, images });
      return { observedModel: req.model, parsedJson: {
        recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'Implementation looks sound.',
        discardRationale: '', findings: [], productAlerts: [], ...(visualComparisons ? { visualComparisons } : {}),
      } };
    };
    return runBlindTrial({
      repoRoot, slug, config, mode: 'audit', runners: { agy: runner, codex: runner, claude: runner },
    });
  };
  return { review, audits, worktreePath, repoRoot, config };
}

it('reviews ordered target and candidate images without WorkOrder attachments and never reuses a missing render', async () => {
  const { review, audits, worktreePath, repoRoot, config } = await setup();
  const pass: VisualComparison[] = [{ view: 1, verdict: 'PASS', observation: 'Both swatches are red, with the candidate slightly brighter.' }];
  const approved = await review(pass);
  expect(audits).toEqual([{ prompt: expect.stringMatching(/\bTARGET\b[\s\S]*\bCANDIDATE\b/), images: [target, candidate] }]);
  expect(approved.canMerge).toBe(true);
  expect(approved.visualReview?.candidateSha).toBe(await runGit(worktreePath, ['rev-parse', 'HEAD']));
  expect(renderTrialMarkdown(approved)).toContain(pass[0]!.observation);
  const check = () => checkVisualMerge(repoRoot, worktreePath, slug, approved.baseCommitSha, config);
  await expect(check()).resolves.toBeUndefined();

  // Same HEAD, same config and cache enabled. The second capture produces nothing.
  fs.mkdirSync(path.join(worktreePath, '.crucible-runtime'), { recursive: true });
  fs.writeFileSync(path.join(worktreePath, '.crucible-runtime', 'omit'), '');
  const missing = await review(pass);
  expect(missing).toMatchObject({ canMerge: false, visualEvaluationStatus: 'unavailable' });
  await expect(check()).rejects.toThrow(/visual review/i);
});

it('requires both grouped views and rechecks the sequence artifact before merge', async () => {
  const { repoRoot, worktreePath, config, review, audits } = await setup();
  const presets = config.inspector!.capturePresets!;
  const front = presets[0]!;
  front.review!.group = 'studio';
  presets.push({ ...front, id: 'motion', review: { ...front.review!, sequence: true,
    views: [{ target: 'targets/front.png', output: 'motion.png' }] } });
  const still = { view: 1, verdict: 'PASS' as const, observation: 'The front swatch stays red.' };
  expect((await review([still])).canMerge).toBe(false);
  const approved = await review([still, { view: 2, verdict: 'PASS', observation: 'The sampled positions align.' }]);
  expect(approved.canMerge).toBe(true);
  expect(audits[0]?.prompt).toContain('sequence sheets');
  const check = () => checkVisualMerge(repoRoot, worktreePath, slug, approved.baseCommitSha, config);
  await expect(check()).resolves.toBeUndefined();
  fs.unlinkSync(path.join(repoRoot, approved.visualReview!.additionalCaptures![0]!.artifactDir, 'motion.png'));
  await expect(check()).rejects.toThrow();
});

it('checks the candidate revision, target and retained output again before integration', async () => {
  const { repoRoot, worktreePath, config, review } = await setup();
  const trial = await review([{ view: 1, verdict: 'PASS', observation: 'The front swatch stays red.' }]);
  const check = () => checkVisualMerge(repoRoot, worktreePath, slug, trial.baseCommitSha, config);
  const extra = { ...config.evaluators[0]!, id: 'second', required: true };
  await expect(checkVisualMerge(repoRoot, worktreePath, slug, trial.baseCommitSha,
    { ...config, evaluators: [...config.evaluators, extra] })).rejects.toThrow(/visual review/i);
  const targetFile = path.join(repoRoot, 'targets', 'front.png');
  const purpose = path.join(repoRoot, 'ESSENTIAL.md');
  fs.writeFileSync(purpose, 'The front swatch must now be blue.');
  await expect(check()).rejects.toThrow(/visual review/i);
  fs.unlinkSync(purpose);
  fs.writeFileSync(targetFile, Buffer.from(candidate, 'base64'));
  await expect(check()).rejects.toThrow(/changed/);
  fs.writeFileSync(targetFile, Buffer.from(target, 'base64'));
  const output = path.join(repoRoot, trial.visualReview!.artifactDir, 'front.png');
  fs.unlinkSync(output);
  await expect(check()).rejects.toThrow(/missing/);
  fs.writeFileSync(output, Buffer.from(candidate, 'base64'));
  await expect(check()).resolves.toBeUndefined();
  await runGit(worktreePath, ['commit', '--allow-empty', '-m', 'change HEAD']);
  await expect(check()).rejects.toThrow(/visual review/i);
});

it.each<[string, VisualComparison[] | undefined]>([
  ['failed', [{ view: 1, verdict: 'FAIL', observation: 'The candidate is brighter than the target.' }]],
  ['uncertain', [{ view: 1, verdict: 'UNSURE', observation: 'The red channel is difficult to distinguish.' }]],
  ['blank', [{ view: 1, verdict: 'PASS', observation: '  ' }]],
  ['missing', undefined],
])('blocks an APPROVE with a %s visual comparison', async (_, comparisons) => {
  const { review, audits } = await setup();
  const result = await review(comparisons);
  expect(audits[0]?.images).toEqual([target, candidate]);
  expect(result.canMerge).toBe(false);
  if (comparisons?.[0]?.verdict === 'FAIL') {
    expect(result.evaluatorResults[0]?.audit?.findings).toContainEqual(expect.objectContaining({
      severity: 5, summary: comparisons[0].observation,
    }));
  }
});

it('keeps reference-only review when the diff does not match the capture preset', async () => {
  const { review, audits } = await setup(true);
  const result = await review();
  expect(audits[0]?.images).toEqual([target]);
  expect(result).toMatchObject({ canMerge: true, visualEvaluationStatus: 'evaluated' });
  expect(result.visualReview).toBeUndefined();
  expect(renderTrialMarkdown(result)).toContain('Reference images only');
});

it('compares the actual merge base and rejects changed base images at integration', async () => {
  const { review, audits, worktreePath, repoRoot, config } = await setup(false, true);
  const trial = await review([{ view: 1, verdict: 'PASS', observation: 'The swatch moved toward the reference red.' }]);
  expect(audits).toEqual([{ prompt: expect.stringContaining('BASE #1 / TARGET #2 / CANDIDATE #3'),
    images: [baseline, target, candidate] }]);
  const prior = trial.visualReview!.baseCapture!;
  expect(prior.sha).toBe(trial.baseCommitSha);
  expect(await runGit(repoRoot, ['worktree', 'list'])).not.toContain('visual-base-');
  const check = () => checkVisualMerge(repoRoot, worktreePath, slug, trial.baseCommitSha, config);
  await expect(check()).resolves.toBeUndefined();
  const baseManifest = path.join(repoRoot, prior.artifactDir, 'capture-model.json');
  const original = fs.readFileSync(baseManifest);
  fs.copyFileSync(path.join(repoRoot, trial.visualReview!.artifactDir, 'capture-model.json'), baseManifest);
  await expect(check()).rejects.toThrow(/stale inspectionId/);
  fs.writeFileSync(baseManifest, original);
  fs.writeFileSync(path.join(repoRoot, prior.artifactDir, 'front.png'), Buffer.from(candidate, 'base64'));
  await expect(check()).rejects.toThrow(/base evidence/);
});

it('rejects ambiguous or unsafe review configuration before any capture', async () => {
  const repo = await fixture.cloneRepo({ linkNodeModules: false });
  tempRepos.push(repo);
  const view = { target: 'targets/front.png', output: 'front.png' };
  for (const review of [
    { expectedModelId: '', changedGlobs: ['src/**'], views: [view] },
    { expectedModelId: 'name;command', changedGlobs: ['src/**'], views: [view] },
    { compareBase: 'true', changedGlobs: ['src/**'], views: [view] },
    { changedGlobs: [], views: [view] },
    { changedGlobs: ['../src/**'], views: [view] },
    { changedGlobs: ['src/**'], views: [{ ...view, target: '../front.png' }] },
    { changedGlobs: ['src/**'], views: [{ ...view, output: 'script.svg' }] },
    { changedGlobs: ['src/**'], views: [view, { ...view, output: 'FRONT.png' }] },
  ]) {
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify({
      inspector: { capturePresets: [{ id: 'unsafe', command: 'node render.mjs', review }] },
    }));
    expect(() => loadConfig(repo)).toThrow(/review/);
  }
});

it('does not pick an arbitrary preset when two apply', async () => {
  const { config, review, audits } = await setup();
  const presets = config.inspector!.capturePresets!;
  presets.push({ ...presets[0]!, id: 'also-matches' });
  const trial = await review();
  expect(trial.canMerge).toBe(false);
  expect(trial.visualEvaluationReason).toMatch(/more than one/i);
  expect(audits).toHaveLength(0);
});
