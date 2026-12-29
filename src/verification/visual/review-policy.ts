import { createHash } from 'node:crypto';
import { loadProjectEssential } from '../../intelligence/context/crucible-guidance.js';
import { resolveContainedEvidenceFile } from './multimodal-evidence.js';
import { doesPathOrGlobMatchGlob, projectLogicalOntologyForOrchestrator } from '../../governance/ontology/ontology-catalog.js';
import { resolveReviewOntologyCriteria } from '../../governance/ontology/ontology-eval-criteria.js';
import { validateSafeRasterImageFile } from '../../intelligence/context/session-attachments.js';
import type { CrucibleConfig, InspectorCapturePresetConfig, TrialRecord, VisualReviewEvidence } from '../../types.js';

export function matchingReviewPresets(config: CrucibleConfig, files: readonly string[]) {
  return config.inspector?.capturePresets?.filter(p =>
    p.review?.changedGlobs.some(glob => files.some(file => doesPathOrGlobMatchGlob(file, glob)))) ?? [];
}

export function selectPresets(config: CrucibleConfig, files: readonly string[]) {
  const matches = matchingReviewPresets(config, files);
  if (matches.length > 1) {
    const group = matches[0]?.review?.group;
    if (!group || matches.some(p => p.review?.group !== group || p.review?.compareBase)) {
      throw new Error('More than one visual review preset matched. Group compatible target-only presets explicitly.');
    }
    const outputs = matches.flatMap(p => p.review!.views.map(v => v.output.toLowerCase()));
    if (outputs.length > 24 || new Set(outputs).size !== outputs.length) {
      throw new Error('Grouped visual review requires at most 24 distinct outputs.');
    }
  }
  return matches;
}

export function reviewPolicy(repoRoot: string, config: CrucibleConfig, changedFiles: readonly string[], presets: InspectorCapturePresetConfig[]) {
  const criteria = resolveReviewOntologyCriteria({ repoRoot, config, changedFiles });
  const { domains } = projectLogicalOntologyForOrchestrator({ repoRoot, ...(config.rules ? { config: config.rules } : {}) });
  const productCriteria = domains.filter(d => criteria?.domainIds.includes(d.id)).flatMap(d => [
    ...d.publicContracts.map(c => `[${d.id}] ${c.id} — ${c.description}`),
    ...d.productInvariants.map(i => `[${d.id} · ${i.blocking ? 'blocking' : 'advisory'}] ${i.id} — ${i.rule}`),
  ]).join('\n');
  const policy = { preset: presets.length === 1 ? presets[0] : presets, purpose: loadProjectEssential(repoRoot).contentHash, ontology: criteria?.ontologyHash, productCriteria };
  return { productCriteria, configHash: createHash('sha256').update(JSON.stringify(policy)).digest('hex') };
}

export async function assertVisualReviewCurrent(
  root: string, config: CrucibleConfig, changedFiles: readonly string[], sha: string, trial: TrialRecord | null, baseSha: string,
  sessionId?: string,
): Promise<void> {
  const presets = selectPresets(config, changedFiles);
  const [preset] = presets;
  if (!preset?.review) return;
  const scope = sessionId ? (await import('../../execution/worktree/chat-review-scope.js')).chatReviewScope(root, sessionId) : undefined;
  const proof = trial?.visualReview;
  const completed = trial?.evaluatorResults.filter(e => e.status === 'COMPLETED') ?? [];
  if (!proof || !trial?.canMerge || trial.quickOnly || trial.candidateCommitSha !== sha || trial.baseCommitSha !== baseSha ||
      (scope && (trial.chatReview?.sessionId !== sessionId || trial.chatReview?.scopeHash !== scope.scopeHash)) ||
      config.evaluators.some(ev => ev.required && !completed.some(r => r.evaluatorId === ev.id)) ||
      proof.candidateSha !== sha || proof.configHash !== reviewPolicy(root, config, changedFiles, presets).configHash || !trial.visualAttachmentsHash ||
      proof.presetId !== preset.id || (proof.additionalCaptures?.length ?? 0) !== presets.length - 1 ||
      trial.visualEvaluationStatus !== 'evaluated' || !completed.length || proof.pairs.length !== presets.flatMap(p => p.review!.views).length ||
      completed.some(e => e.visualAttachmentsHash !== trial.visualAttachmentsHash || e.visualEvaluationStatus !== 'evaluated' ||
        e.audit?.visualComparisons?.length !== proof.pairs.length ||
        e.audit.visualComparisons.some((c,i) => c.view !== i + 1 || c.verdict !== 'PASS' || !c.observation.trim()))) {
    throw new Error(`Visual review required for this candidate using preset "${preset.id}". Run review again.`);
  }
  let start = 0;
  for (const [index, current] of presets.entries()) {
    const capture = index === 0 ? proof : proof.additionalCaptures?.[index - 1];
    if (capture?.presetId !== current.id) throw new Error('Missing visual capture. Run review again.');
    const pairs = proof.pairs.slice(start, start + current.review!.views.length);
    await checkCapture(root, baseSha, current.review!, capture.artifactDir, pairs, proof.baseCapture);
    start += pairs.length;
  }
}

async function checkCapture(root: string, baseSha: string, review: NonNullable<InspectorCapturePresetConfig['review']>,
  artifactDir: string, pairs: VisualReviewEvidence['pairs'], base: VisualReviewEvidence['baseCapture']) {
  for (const [i, view] of review.views.entries()) {
    const target = resolveContainedEvidenceFile(root, view.target);
    const output = resolveContainedEvidenceFile(root, artifactDir + '/' + view.output);
    const pair = pairs[i]!;
    if (review.compareBase) {
      const prior = base && resolveContainedEvidenceFile(root, base.artifactDir + '/' + view.output);
      if (!base || base.sha !== baseSha || !prior || validateSafeRasterImageFile(prior.absPath).sha256 !== base.hashes[i]) {
        throw new Error('Visual review base evidence missing or changed. Run review again.');
      }
    }
    if (!target || !output || pair.output !== view.output || validateSafeRasterImageFile(target.absPath).sha256 !== pair.targetHash ||
        validateSafeRasterImageFile(output.absPath).sha256 !== pair.candidateHash) {
      throw new Error(`Visual review evidence missing or changed for ${view.output}. Run review again.`);
    }
  }
  const { expectedModelId, views } = review;
  if (expectedModelId) {
    const { assertCaptureModel } = await import('./review-capture.js');
    assertCaptureModel(root, artifactDir, expectedModelId, views, pairs.map(p => p.candidateHash));
    if (review.compareBase && base) {
      assertCaptureModel(root, base.artifactDir, expectedModelId, views, base.hashes);
    }
  }
}
