import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, afterEach, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../../../src/config.js';
import { parseEnvironment } from '../../../src/infrastructure/environment/environment-profile.js';
import { selectWorkerReviewViews } from '../../../src/execution/forge/forge.js';
import { captureReviewImages, expandReviewCommand, resolveReviewTargets } from '../../../src/verification/visual/review-capture.js';
import { getWorktreePath, runGit } from '../../../src/execution/worktree/worktree.js';
import { cleanupTempDirs, createCachedGitRepoFactory } from '../../helpers/git-repo-fixture.js';

const tempDirs: string[] = [];
const repos = createCachedGitRepoFactory({
  prefix: 'review capture-', userName: 'Test User', userEmail: 'test@example.com',
  populate(root) {
    for (const [index, name] of ['target', 'front', 'side'].entries()) {
      const gif = Buffer.from('47494638396101000100800000000000ffffff21f90401000001002c00000000010001000002024401003b', 'hex');
      gif[13] = index * 80;
      fs.writeFileSync(path.join(root, name + '.gif'), gif);
    }
    fs.writeFileSync(path.join(root, 'capture.cjs'), `
      const fs = require('node:fs'), path = require('node:path');
      const [target, out, mode] = process.argv.slice(2);
      const env = process.env;
      if (path.relative(target, process.cwd()) || path.relative(target, env.CRUCIBLE_INSPECT_TARGET_DIR) ||
          path.relative(out, env.CRUCIBLE_INSPECT_ARTIFACT_DIR) || env.CRUCIBLE_CAPTURE_PRESET_ID !== 'shots') process.exit(7);
      if (mode === 'mutate') fs.writeFileSync('side.gif', 'changed');
      if (mode === 'commit') require('node:child_process').execFileSync(
        'git', ['commit', '--allow-empty', '-m', 'changed HEAD'], { windowsHide: true });
      if (mode === 'link') fs.symlinkSync(process.cwd(), path.join(out, 'shots'), 'junction');
      else {
        fs.mkdirSync(path.join(out, 'shots'));
        fs.copyFileSync('front.gif', path.join(out, 'shots/front.gif'));
        if (mode !== 'missing') fs.copyFileSync(mode === 'invalid' ? 'capture.cjs' :
          mode === 'copy' ? 'target.gif' : 'side.gif', path.join(out, 'shots/side.gif'));
      }
      if (mode === 'failed') process.exit(3);
      if (mode.startsWith('model')) {
        const images = ['front', 'side'].map(name => ({
          file: 'shots/' + name + '.gif', modelId: 'sample-v611b',
          sha256: require('node:crypto').createHash('sha256').update(fs.readFileSync(name + '.gif')).digest('hex'),
        }));
        if (mode === 'model-mismatch') images[1].modelId = 'old';
        if (mode === 'model-duplicate') images[1] = images[0];
        if (mode === 'model-hash') images[1].sha256 = images[0].sha256;
        const inspectionId = mode === 'model-stale' ? 'review_previous' : env.CRUCIBLE_INSPECT_ID;
        fs.writeFileSync(path.join(out, 'capture-model.json'), JSON.stringify({ inspectionId, images: images.reverse() }));
      }
    `);
  },
});
afterAll(() => repos.dispose());
afterEach(() => cleanupTempDirs(tempDirs));

it('selects worker targets only for a bound visual WorkOrder with a unique matching scope', () => {
  const views = [{ target: 'goal.png', output: 'front.png' }];
  const review = { changedGlobs: ['simulation/fins/**'], views };
  const preset = { id: 'fins', command: 'never-run', review };
  const config = { inspector: { capturePresets: [preset, { id: 'manual', command: 'capture' }] } };
  const order = { attachmentIds: ['att_aabbccdd'], physicalScopeGlobs: ['simulation/**'] };
  expect(selectWorkerReviewViews(config, order)).toEqual(views);
  expect(selectWorkerReviewViews(config, { ...order, attachmentIds: [] })).toEqual([]);
  expect(selectWorkerReviewViews(config, { ...order, physicalScopeGlobs: ['engine/**'] })).toEqual([]);
  config.inspector.capturePresets.push({ ...preset, id: 'second' });
  expect(selectWorkerReviewViews(config, order)).toEqual([]);
});

it('rejects unsafe shell interpolation and still allows environment-only capture commands', () => {
  for (const unsafe of ['&', '%', '"', '$', ';', '|', '\n', '`']) {
    const dir = '/path/to/' + unsafe + 'folder';
    expect(() => expandReviewCommand('capture "{targetDir}"', dir, '/out')).toThrow(/shell/);
    expect(() => expandReviewCommand('capture {artifactDir}', '/in', dir)).toThrow(/shell/);
    expect(expandReviewCommand('capture', dir, dir)).toBe('capture');
  }
});

async function fixture(mode = 'ok') {
  const repoRoot = await repos.cloneRepo({ linkNodeModules: false });
  tempDirs.push(repoRoot);
  const slug = 'visual-task', worktreePath = getWorktreePath(repoRoot, slug);
  await runGit(repoRoot, ['worktree', 'add', '--detach', worktreePath, 'HEAD']);
  const candidateCommitSha = await runGit(worktreePath, ['rev-parse', 'HEAD']);
  const views = ['front', 'side'].map(name => ({ target: 'target.gif', output: 'shots/' + name + '.gif' }));
  const preset = { id: 'shots', command: 'node capture.cjs "{targetDir}" "{artifactDir}" ' + mode, review: { changedGlobs: ['**'], views } };
  return { repoRoot, worktreePath, slug, candidateCommitSha, config: DEFAULT_CONFIG, preset, env: process.env, before: [] };
}

it('binds every rendered view to the requested model and the current capture', async () => {
  const input = await fixture();
  const review = { ...input.preset.review, expectedModelId: 'sample-v611b' };
  const capture = (mode: string) => captureReviewImages({ ...input,
    preset: { ...input.preset, review, command: input.preset.command.replace(/ok$/, mode) } });
  const result = await capture('model');
  expect(result.candidates).toHaveLength(2);
  await expect(capture('ok')).rejects.toThrow(/Missing capture-model/);
  await expect(capture('model-stale')).rejects.toThrow(/stale inspectionId/);
  for (const mode of ['model-duplicate', 'model-mismatch', 'model-hash']) {
    await expect(capture(mode)).rejects.toThrow(/side.gif.*sample-v611b/);
  }
});

it('captures ordered, fresh candidate images and records the reviewed commit and content hashes', async () => {
  const input = await fixture();
  const workerTargets = resolveReviewTargets(input.repoRoot, input.worktreePath, input.preset.review.views);
  expect(fs.existsSync(path.join(input.repoRoot, '.crucible-runtime', 'inspections'))).toBe(false);
  const a = await captureReviewImages(input);
  expect(a.targets).toEqual(workerTargets);
  const b = await captureReviewImages({ ...input, before: [a.candidates[0]!] });
  expect(a.artifactDir).not.toBe(b.artifactDir);
  expect(b.candidates.map(c => c.id)).toEqual(a.candidates.map(c => c.id));
  expect(new Set([...a.targets, ...a.candidates].map(c => c.id)).size).toBe(4);
  expect(a.targets[0]?.absPath).toBe(path.join(input.repoRoot, 'target.gif'));
  expect(a.candidates.map(c => c.physicalPath)).toEqual(input.preset.review.views.map(v => a.artifactDir + '/' + v.output));
  const manifest = path.join(input.repoRoot, b.artifactDir, '..', 'manifest.json');
  expect(JSON.parse(fs.readFileSync(manifest, 'utf8'))).toMatchObject({
    candidateCommitSha: input.candidateCommitSha, candidates: a.candidates.map(({ sha256 }) => ({ sha256 })),
  });
  await expect(captureReviewImages({ ...input, before: [...a.candidates].reverse() })).rejects.toThrow(/stale/i);
});

it.each([
  ['missing', /missing review candidate/i], ['invalid', /raster/i], ['failed', /exit 3/],
  ['copy', /copied a target/i], ['link', /symlink/i], ['mutate', /uncommitted changes/i],
  ['commit', /expected worktree HEAD/i],
] as const)('rejects %s capture evidence', async (mode, reason) => {
  await expect(captureReviewImages(await fixture(mode))).rejects.toThrow(reason);
});

it('requires the expected HEAD, a ready environment and safe repository paths', async () => {
  const input = await fixture();
  await expect(captureReviewImages({ ...input, candidateCommitSha: 'wrong' })).rejects.toThrow(/HEAD/);
  const environment = parseEnvironment({ profiles: { render: { verify: [{ fileExists: 'missing.dll' }] } } });
  await expect(captureReviewImages({
    ...input, preset: { ...input.preset, environmentProfile: 'render' }, config: { ...input.config, environment },
  })).rejects.toThrow('Missing: missing.dll');
  input.preset.review.views[0]!.target = '../outside.gif';
  await expect(captureReviewImages(input)).rejects.toThrow(/unsafe/i);
  input.preset.review.views[0]!.target = 'target.gif';
  fs.symlinkSync(input.worktreePath, path.join(input.repoRoot, '.crucible-runtime', 'inspections'), 'junction');
  await expect(captureReviewImages(input)).rejects.toThrow(/symlink/i);
  expect(fs.readdirSync(input.worktreePath).some(f => f.startsWith('review_'))).toBe(false);
});
