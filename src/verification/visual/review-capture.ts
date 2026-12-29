import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { assertSafeRelPath, isPlainObject, normalizeWinPath } from '../../config.js';
import { ensureEnvironment } from '../../infrastructure/environment/environment-manager.js';
import { buildCaptureShellCommand, INSPECTIONS_REL_DIR } from '../../orchestration/dispatch/orchestrator-inspector.js';
import { runChildProcess } from '../../execution/runners/process-runner.js';
import { validateSafeRasterImageFile, type ResolvedWorkOrderAttachment } from '../../intelligence/context/session-attachments.js';
import type { CrucibleConfig, InspectorCapturePresetConfig } from '../../types.js';
import { assertSafeContainedSpecPath } from '../../execution/worktree/worktree-paths.js';
import { assertWorktreeClean, runGit } from '../../execution/worktree/git-client.js';

function checkedDirectory(root: string, relative: string, create = false): string {
  let dir = root;
  for (const part of assertSafeRelPath(relative, 'review directory').split('/')) {
    dir = path.join(dir, part);
    if (create) fs.mkdirSync(dir, { recursive: true });
    if (!fs.lstatSync(dir).isDirectory()) throw new Error(`Unsafe review directory (symlink or non-directory): ${dir}`);
  }
  return dir;
}

/** Presets can also use CRUCIBLE_INSPECT_*_DIR directly, without shell interpolation. */
export function expandReviewCommand(command: string, targetDir: string, artifactDir: string): string {
  return command.replace(/\{(targetDir|artifactDir)\}/g, (_, name: string) => {
    const dir = (name === 'targetDir' ? targetDir : artifactDir).replace(/\\/g, '/');
    if (!/^[\p{L}\p{M}\p{N} ._/:@+~-]+$/u.test(dir)) {
      throw new Error(`Unsafe shell characters in ${name}. Use the capture environment variables instead.`);
    }
    return dir;
  });
}

type ReviewViews = NonNullable<InspectorCapturePresetConfig['review']>['views'];

/** The renderer reports the model actually drawn for each output, bound to this inspection. */
export function assertCaptureModel(
  root: string, artifactDir: string, expectedModelId: string, views: ReviewViews, hashes: readonly string[],
): void {
  const inspectionId = path.basename(path.dirname(artifactDir));
  const file = path.join(root, artifactDir, 'capture-model.json');
  if (!/^review_[0-9a-f-]{36}$/.test(inspectionId) ||
      artifactDir !== `${INSPECTIONS_REL_DIR}/${inspectionId}/artifacts` ||
      assertSafeContainedSpecPath(root, file) !== 'ok') {
    throw new Error(`Missing capture-model.json for expected model ${expectedModelId}.`);
  }
  if (fs.statSync(file).size > 64 * 1024) throw new Error('Oversized capture-model.json.');
  let manifest: unknown;
  try { manifest = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { throw new Error('Invalid capture-model.json.'); }
  if (!isPlainObject(manifest) || manifest['inspectionId'] !== inspectionId) {
    throw new Error('Missing or stale inspectionId in capture-model.json.');
  }
  const images = manifest['images'];
  if (!Array.isArray(images) || images.length !== views.length) {
    throw new Error('Expected one entry per review output in capture-model.json.');
  }
  for (const [i, view] of views.entries()) {
    const entry: unknown = images.find(image => isPlainObject(image) && image['file'] === view.output);
    if (!isPlainObject(entry) || entry['modelId'] !== expectedModelId || entry['sha256'] !== hashes[i]) {
      throw new Error(`Missing or mismatched model evidence for ${view.output}. Expected model ${expectedModelId} and matching SHA-256.`);
    }
  }
}

function resolveImage(root: string, cwd: string, relative: string, index: number, inspectionId?: string): ResolvedWorkOrderAttachment {
  const role = inspectionId ? 'candidate' : 'target';
  const file = assertSafeRelPath(relative, `review ${role}`);
  if (file.includes(':') || /[. ]\//.test(file) || /^\.crucible-runtime\//i.test(file)) {
    throw new Error(`Unsafe review image: ${file}`);
  }
  const physicalPath = inspectionId ? `${INSPECTIONS_REL_DIR}/${inspectionId}/artifacts/${file}` : file;
  const absPath = path.join(root, physicalPath);
  if (role === 'target' && !path.relative(cwd, absPath).startsWith('..' + path.sep)) {
    throw new Error(`Review target must be independent of the candidate worktree: ${file}`);
  }
  if (assertSafeContainedSpecPath(root, absPath) !== 'ok') throw new Error(`Missing review ${role}: ${file}`);
  const { sha256, mediaType, sizeBytes, ext } = validateSafeRasterImageFile(absPath);
  const id = 'att_' + createHash('sha256').update(`${role}:${index}:${sha256}`).digest('hex').slice(0, 24);
  return { id, sessionId: inspectionId ?? 'review-targets', orderIndex: index + 1, physicalPath, absPath, sha256, mediaType, sizeBytes, ext };
}

/** Both Worker and reviewer use the same targets from the controlling checkout. */
export function resolveReviewTargets(repoRoot: string, worktreePath: string, views: ReviewViews): ResolvedWorkOrderAttachment[] {
  const root = normalizeWinPath(repoRoot);
  if (!fs.lstatSync(root).isDirectory()) throw new Error('Unsafe review repository root.');
  return views.map((view, i) => resolveImage(root, worktreePath, view.target, i));
}

/** Only project-configured views enter the review. These IDs never register images in a chat. */
export async function captureReviewImages(params: {
  repoRoot: string; worktreePath: string; slug: string; candidateCommitSha: string;
  config: CrucibleConfig; preset: InspectorCapturePresetConfig; env: NodeJS.ProcessEnv;
  signal?: AbortSignal; before: readonly ResolvedWorkOrderAttachment[];
}): Promise<{ targets: ResolvedWorkOrderAttachment[]; candidates: ResolvedWorkOrderAttachment[]; artifactDir: string }> {
  const { slug, preset, candidateCommitSha, signal, before } = params;
  const views = preset.review?.views;
  if (!views?.length) throw new Error(`Preset ${preset.id} has no review views.`);
  signal?.throwIfAborted();
  const root = normalizeWinPath(params.repoRoot);
  if (!fs.lstatSync(root).isDirectory()) throw new Error('Unsafe review repository root.');
  const cwd = normalizeWinPath(params.worktreePath);
  const checkCandidate = async () => {
    checkedDirectory(root, path.relative(root, cwd));
    if (await runGit(cwd, ['rev-parse', '--show-prefix']) ||
        await assertWorktreeClean(cwd, slug) !== candidateCommitSha) {
      throw new Error('Review capture requires the expected worktree HEAD.');
    }
  };
  await checkCandidate();

  const inspectionId = 'review_' + randomUUID();
  const artifactDir = `${INSPECTIONS_REL_DIR}/${inspectionId}/artifacts`;
  const targets = resolveReviewTargets(root, cwd, views);
  const env = preset.environmentProfile
    ? await ensureEnvironment(root, cwd, params.config.environment, preset.environmentProfile, slug, params.env, signal)
    : params.env;
  const inspections = checkedDirectory(root, INSPECTIONS_REL_DIR, true);
  const runDir = path.join(inspections, inspectionId);
  const out = path.join(runDir, 'artifacts');
  fs.mkdirSync(runDir);
  fs.mkdirSync(out);
  const shell = buildCaptureShellCommand(expandReviewCommand(preset.command, cwd, out));
  const result = await runChildProcess({
    command: shell.cmd, args: shell.args, cwd, timeoutMs: preset.timeoutMs ?? 300_000,
    ...(shell.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    ...(signal ? { signal } : {}),
    env: {
      ...env,
      ...(process.platform === 'win32' ? { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' } : {}),
      CRUCIBLE_INSPECT_ID: inspectionId, CRUCIBLE_INSPECT_TARGET_DIR: cwd,
      CRUCIBLE_INSPECT_ARTIFACT_DIR: out, CRUCIBLE_CAPTURE_PRESET_ID: preset.id,
    },
  });
  if (result.exitCode !== 0) {
    throw new Error(`Review capture ${preset.id} failed (exit ${result.exitCode}): ${(result.stderr || result.stdout).slice(-500)}`);
  }
  await checkCandidate();
  signal?.throwIfAborted();
  if (targets.some((t, i) => t.sha256 !== resolveImage(root, cwd, t.physicalPath, i).sha256)) {
    throw new Error('Review targets changed during capture.');
  }
  const candidates = views.map((v, i) => resolveImage(root, cwd, v.output, i, inspectionId));
  const expectedModelId = preset.review?.expectedModelId;
  if (expectedModelId) assertCaptureModel(root, artifactDir, expectedModelId, views, candidates.map(c => c.sha256));
  if (candidates.some(c => targets.some(t => t.sha256 === c.sha256))) {
    throw new Error('Review capture copied a target image.');
  }
  if (candidates.every(c => before.some(b => b.sha256 === c.sha256))) {
    throw new Error('Stale review capture: all candidate images match before images. Rebuild the candidate and recapture.');
  }

  const summarize = ({ id, physicalPath, sha256 }: ResolvedWorkOrderAttachment) => ({ id, physicalPath, sha256 });
  const manifest = {
    slug, presetId: preset.id, candidateCommitSha, capturedAt: new Date().toISOString(),
    ...(expectedModelId ? { verifiedModelId: expectedModelId } : {}),
    targets: targets.map(summarize), before: before.map(summarize), candidates: candidates.map(summarize),
  };
  fs.writeFileSync(path.join(runDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
  return { targets, candidates, artifactDir };
}
