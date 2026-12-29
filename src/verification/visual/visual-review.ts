import { randomUUID } from 'node:crypto';
import { resolveWorkOrderVisualAttachments, type ResolvedWorkOrderVisuals } from '../../intelligence/context/session-attachments.js';
import type { CrucibleConfig, VisualReviewEvidence } from '../../types.js';
import { reviewPolicy, selectPresets } from './review-policy.js';
export { assertVisualReviewCurrent, matchingReviewPresets } from './review-policy.js';
export { reviewAuditSchema, parseVisualComparisons } from './review-schema.js';

export type ReviewVisuals = ResolvedWorkOrderVisuals & { review?: VisualReviewEvidence; productCriteria?: string };

/** Bind input images, approved targets and candidate outputs separately. A failed capture must replace an older approval. */
export async function prepareReviewVisuals(params: {
  repoRoot: string; worktreePath: string; slug: string; candidateCommitSha: string; baseCommitSha?: string;
  config: CrucibleConfig; env: NodeJS.ProcessEnv; changedFiles: readonly string[];
}): Promise<{ visuals: ReviewVisuals | null; failure?: string }> {
  try {
    const refs = resolveWorkOrderVisualAttachments(params.repoRoot, params.slug);
    const presets = selectPresets(params.config, params.changedFiles);
    const [preset] = presets;
    if (!preset?.review) return { visuals: refs };
    const before = [...(refs?.attachments ?? [])];
    const { configHash, productCriteria } = reviewPolicy(params.repoRoot, params.config, params.changedFiles, presets);
    const { captureReviewImages } = await import('./review-capture.js');
    let baseCapture: VisualReviewEvidence['baseCapture'];
    if (preset.review.compareBase) {
      const sha = params.baseCommitSha;
      if (!sha || !/^[a-f0-9]{40}$/.test(sha)) throw new Error('Missing visual review base commit.');
      const { createEphemeralWorktree } = await import('../../execution/worktree/worktree.js');
      const base = await createEphemeralWorktree(params.repoRoot, sha, 'visual-base-' + randomUUID());
      try {
        const capture = await captureReviewImages({ ...params, preset, before: [],
          worktreePath: base.worktreePath, candidateCommitSha: sha });
        baseCapture = { sha, artifactDir: capture.artifactDir, hashes: capture.candidates.map(c => c.sha256) };
        before.push(...capture.candidates);
      } finally {
        await base.cleanup();
      }
    }
    const captures = [];
    for (const current of presets) {
      const result = await captureReviewImages({ ...params, preset: current, before });
      captures.push({ ...result, presetId: current.id, views: current.review!.views, sequence: current.review!.sequence });
    }
    const targets = captures.flatMap(c => c.targets);
    const candidates = captures.flatMap(c => c.candidates);
    const additionalCaptures = captures.slice(1).map(({ presetId, artifactDir }) => ({ presetId, artifactDir }));
    const review: VisualReviewEvidence = {
      presetId: preset.id, configHash, candidateSha: params.candidateCommitSha, artifactDir: captures[0]!.artifactDir,
      ...(additionalCaptures.length ? { additionalCaptures } : {}),
      ...(baseCapture ? { baseCapture } : {}),
      pairs: captures.flatMap(c => c.views.map((v, i) => ({
        output: v.output, targetHash: c.targets[i]!.sha256, candidateHash: c.candidates[i]!.sha256,
        ...(c.sequence ? { sequence: true } : {}),
      }))),
    };
    return { visuals: {
      workOrderId: params.slug, revision: refs?.revision ?? 0,
      baselineHash: refs?.baselineHash ?? configHash, sessionId: refs?.sessionId ?? '',
      attachments: [...before, ...targets, ...candidates], review, productCriteria,
    } };
  } catch (error) {
    return { visuals: null, failure: 'Visual review unavailable: ' + (error instanceof Error ? error.message : String(error)) };
  }
}

export function reviewImageInstructions(visuals: ReviewVisuals): string {
  const review = visuals.review;
  if (!review) return 'REFERENCE ONLY: these are input images. No candidate render is verified. Assess the diff but do not claim the rendered result passed visual inspection.';
  const n = review.pairs.length, inputs = visuals.attachments.length - n * (review.baseCapture ? 3 : 2);
  const offset = inputs + (review.baseCapture ? n : 0);
  return [
    'Inspect the actual candidate output against each approved target. Judge the stated acceptance criteria and visible regressions for this scope. Describe remaining differences separately from the verdict.',
    ...(inputs ? [`Images #1–#${inputs} are WorkOrder inputs (context only). They are never proof of the candidate.`] : []),
    ...(review.baseCapture ? ['For each view state whether the change from BASE to CANDIDATE moves toward TARGET, is unchanged, or regresses.'] : []),
    ...(review.pairs.some(p => p.sequence) ? [
      'For sequence sheets compare poses, position, framing and text clearance in time order (left to right, then down). Sampled frames cannot prove continuous smoothness or resolve every vibration. Mark unsupported timing claims UNSURE.',
    ] : []),
    ...review.pairs.map((pair, i) => `View ${i + 1} (${pair.output}${pair.sequence ? ', sequence' : ''}): ` +
      (review.baseCapture ? `BASE #${inputs + i + 1} / ` : '') +
      `TARGET #${offset + i + 1} / CANDIDATE #${offset + n + i + 1}`),
    'Return visualComparisons in view order. For every view provide its 1-based view number, verdict (PASS, FAIL, or UNSURE), and observation describing a concrete visible difference or match. Missing, unreadable or incomparable evidence is UNSURE. Never infer a visual pass solely from code or metrics.',
  ].join('\n');
}
