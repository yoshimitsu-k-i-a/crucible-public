import { buildOntologyPromptBlock, buildWorkspaceOntologyPromptBlock } from './ontology-catalog.js';
import type { CrucibleConfig, SeverityLevel } from '../../types.js';

export interface ReviewOntologyCriteria {
  markdown: string;
  domainIds: string[];
  ontologyHash: string;
  blockingCount: number;
  advisoryCount: number;
}

const BLOCKING_LINE_RE = /^\s*-\s+\[blocking\]\s+/gm;
const ADVISORY_LINE_RE = /^\s*-\s+\[advisory\]\s+/gm;

/**
 * Resolves active Workspace Ontology criteria for AI quality evaluation reviews.
 * Prefers path-scoped active domains; when zero domains match (e.g., root config/scripts
 * outside domain globs) and active workspace ontology exists, falls back to workspace-wide.
 */
export function resolveReviewOntologyCriteria(params: {
  repoRoot: string;
  changedFiles: readonly string[];
  config?: Pick<CrucibleConfig, 'rules' | 'e2e'>;
}): ReviewOntologyCriteria | null {
  const sharedOpts = {
    repoRoot: params.repoRoot,
    compactForAudit: true,
    ...(params.config?.rules ? { config: params.config.rules } : {}),
    ...(params.config?.e2e?.criteria ? { rubricConfig: params.config.e2e.criteria } : {}),
  };

  const pathScoped = params.changedFiles.length > 0
    ? buildOntologyPromptBlock({ ...sharedOpts, paths: params.changedFiles })
    : null;
  const resolved = pathScoped ?? buildWorkspaceOntologyPromptBlock(sharedOpts);
  if (!resolved) return null;

  const blockingCount = resolved.markdown.match(BLOCKING_LINE_RE)?.length ?? 0;
  const advisoryCount = resolved.markdown.match(ADVISORY_LINE_RE)?.length ?? 0;
  return {
    markdown: resolved.markdown,
    domainIds: resolved.domainIds,
    ontologyHash: resolved.ontologyHash,
    blockingCount,
    advisoryCount,
  };
}

/**
 * Returns the unconditional diff-scoped blocking rule for Audit reviews.
 */
export function formatAuditDiffScopeRules(minBlockingSeverity: SeverityLevel): string {
  return `Assign severity >= ${minBlockingSeverity} ONLY to concrete reachable defects or explicit Specification omissions introduced, modified, or newly exposed/worsened by the candidate diff. Full changed-file bodies are surrounding context only; do not block on untouched pre-existing baseline debt outside the diff and Specification scope.`;
}

/**
 * Returns shared Audit Round 1 verdict instructions grounding PASS/FAIL decisions
 * explicitly in the Specification and bound Workspace Ontology `[blocking]` vs `[advisory]` rules.
 */
export function formatAuditOntologyVerdictRules(minBlockingSeverity: SeverityLevel): string {
  const maxAdvisory = Math.max(0, minBlockingSeverity - 1);
  const advisoryGuidance = maxAdvisory > 0
    ? `Treat \`[advisory]\` entries as non-blocking (Levels 1..${maxAdvisory}; omit unless they expose a concrete blocking violation).`
    : 'Treat `[advisory]` entries as non-blocking unless they expose a concrete blocking violation.';
  return [
    'Ontology-grounded PASS/FAIL verdict rules:',
    `- Bound \`[blocking]\` invariants and \`[blocking]\` quality checks in the Workspace Ontology below are mandatory PASS/FAIL gates scoped to the candidate change: emit a finding with \`severity >= ${minBlockingSeverity}\`, cite \`[<ontology-rule-id>]\` in \`summary\`, and recommend \`FIX\`, \`PRUNE\`, or \`DISCARD\` when the candidate diff introduces, modifies, newly exposes/worsens, or omits a Specification-required fix for a concrete reachable violation.`,
    '- Untouched pre-existing baseline debt visible in surrounding file context (outside the diff and Specification scope, with no causal interaction with the diff) is non-blocking: omit it from `findings` (mention briefly in `summary` as follow-up work at most) and do not recommend `FIX`, `PRUNE`, or `DISCARD` for it.',
    `- ${advisoryGuidance}`,
    '- Never invent ad-hoc non-essential blocking criteria outside the Specification and the bound Workspace Ontology.',
  ].join('\n');
}

/**
 * Wraps the bound Workspace Ontology prompt block as a required first-class pre-diff
 * evaluation criteria section for Audit reviews.
 */
export function formatAuditOntologyCriteriaSection(
  ontologyPromptBlock: string,
  minBlockingSeverity: SeverityLevel,
): string {
  const maxAdvisory = Math.max(0, minBlockingSeverity - 1);
  const advisoryClause = maxAdvisory > 0
    ? `\`[advisory]\` entries stay non-blocking (Levels 1..${maxAdvisory} / omitted unless exposing a concrete blocking violation).`
    : '`[advisory]` entries stay non-blocking unless exposing a concrete blocking violation.';
  return [
    '## Binding Workspace Ontology Evaluation Criteria',
    `Evaluate PASS/FAIL directly against the bound Workspace Ontology below together with the Specification. Every \`[blocking]\` invariant and \`[blocking]\` quality check is a mandatory gate for violations introduced, modified, newly exposed/worsened by the candidate diff, or omitted despite an explicit Specification requirement: any such concrete reachable violation MUST be reported with \`severity >= ${minBlockingSeverity}\`, citing \`[<ontology-rule-id>]\` in \`summary\`, and recommending \`FIX\`, \`PRUNE\`, or \`DISCARD\`. Untouched pre-existing baseline debt visible in surrounding file context (outside the diff and Specification scope, with no causal interaction with the diff) is non-blocking: omit it from \`findings\` (note briefly in \`summary\` at most for a follow-up spec). ${advisoryClause} Do not invent ad-hoc non-essential blocking criteria outside the Specification and bound Workspace Ontology.`,
    ontologyPromptBlock.trim(),
  ].join('\n\n');
}

/**
 * Returns shared Consensus Cross-Examination voting rules grounded in the Specification
 * and bound Workspace Ontology `[blocking]` vs `[advisory]` criteria.
 */
export function formatConsensusOntologyVotingRules(): string {
  return [
    'Do NOT defer blindly to peers or to your own prior assertion—decide strictly against the Specification, bound Workspace Ontology (`[blocking]` vs `[advisory]`), and concrete code evidence:',
    '- UPHOLD_BLOCKING: Verified reachable defect, explicit Specification violation, concrete violation of a bound `[blocking]` Workspace Ontology invariant/quality check, or valid failing black-box test — ONLY when introduced, modified, newly exposed/worsened by the candidate diff, or an explicit omission of a Specification requirement/acceptance criterion.',
    '- DOWNGRADE_ADVISORY: Real observation that must not block this candidate — either tied only to an `[advisory]` entry or non-blocking L1-L3 severity, style, or speculative hardening without a concrete blocking violation, OR a real pre-existing baseline defect in untouched code outside the candidate diff and Specification scope (track in a dedicated follow-up spec rather than blocking this candidate).',
    '- REJECT_FALSE_POSITIVE: Claimed bug does not exist in code/spec, invents an ad-hoc non-essential blocking rule outside the Specification and bound Workspace Ontology, or relies on a flawed black-box test assumption not required by the spec.',
  ].join('\n');
}
