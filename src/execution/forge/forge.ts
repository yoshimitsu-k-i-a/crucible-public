import { ensureEnvironment } from '../../infrastructure/environment/environment-manager.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describeBlindActionNeeded, detectHarnessPayloadTruncation, formatTrialVerdictSummary, isPayloadTooLargeErrorMessage, resolveEffectiveTrialDisposition, type HarnessPayloadFailure } from '../../verification/blind/blind-decision.js';
import { runBlindTrial, specHasSemanticContractsSection } from '../../verification/blind/blind-engine.js';
import { resolveBlindFixExceptionState, resolvePostFixVerifyExceptionState } from './forge-blind-fix-state.js';
export { specHasSemanticContractsSection } from '../../verification/blind/blind-engine.js';
import { parseSpecForPlan } from '../../intelligence/indexing/code-index-spec.js';
import { assertSafeSlug, resolveSpecRelPath, workOrderSpecPath, globToRegExp, normalizeWinPath, resolveAutoAcceptConfig, resolveForgeConfig, resolveProjectPaths, resolveSpecLintConfig, resolveSurgeonAdaptiveTimeoutConfig, SAFE_SLUG_PATTERN, type ResolvedProjectPaths } from '../../config.js';
import { compactWorkerScope } from '../../governance/scope/worker-scope.js';
import { prepareForgeContextPack, formatContextPackSummaryLine, type ContextPackSummary } from '../../intelligence/context/context-pack.js';
import { buildCrucibleGuidancePromptBlock } from '../../intelligence/context/crucible-guidance.js';
import { inspectWorkspaceHarness } from '../../observability/health/dashboard-health.js';
import { expandE2eSlugTemplate, runE2eVerification, shouldRunE2e, type E2eEvaluatorFn, type E2eVerificationRunResult } from '../../verification/evidence/e2e-runner.js';
import { computeWorktreeDiffHash } from '../../verification/review/eval-cache.js';
import { computeSpanUsage, finishExecutionSpanSafe, recordCompletedSpanSafe, startExecutionSpanSafe } from '../../observability/telemetry/execution-telemetry.js';
import { DEFAULT_HANDOFF_MAX_CHARS, extractPreviousHandoffPlan, extractSemanticHandoff, formatForgeHandoffMarkdown, type SemanticHandoffSummary } from './forge-handoff.js';
import { getForgeScoutRelPath, runForgeScout, scoutContextSpec, type RunForgeScoutResult, type ScoutDiagnosticContext, type ScoutFn } from './forge-scout.js';
import { createAdaptiveTimeoutProbe, isTestOrBuildToolCall, type TimeoutProbeOutcome } from './forge-timeout-probe.js';
import { resolveForgeKnowledgeContext, type ForgeKnowledgeContextBlock, type ForgeKnowledgeLookupResult } from '../../intelligence/knowledge/knowledge-store.js';
import { clearTaskWorkerPid, registerTaskWorkerPid } from '../../governance/protocol/lifecycle.js';
import { observeExecutionProgress, materializeWorkOrderSpec, renderWorkOrderSpec, getEvaluationBaseline, getOpenAlertsAndEscalationsForWorkOrder, recordProductQualityAlert, sanitizeTextForOrchestrator } from '../../governance/protocol/protocol-ledger.js';
import { buildOntologyPromptBlock, doesPathOrGlobMatchGlob, filterE2eObservableOntologyChecks, resolveOntologyConfig, resolveOntologyForPaths } from '../../governance/ontology/ontology-catalog.js';
import { inspectWorktreeOracleIntegrity, parseSpecTestRefactoringDirectives } from '../../verification/review/oracle-integrity.js';
import { detectPlateauSignals, type PlateauDetectionResult } from './pivot-engine.js';
import { resolveRubricConfig, resolveSpecE2eChecks } from '../../verification/review/rubric-catalog.js';
import { resolveWorkOrderVisualAttachments, stageWorkOrderAttachmentsInWorktree } from '../../intelligence/context/session-attachments.js';
import { invokeAgySurgeon } from '../runners/agy-runner.js';
import { domainWorker, policy, read as readDomainFile } from '../workers/domain-worker.js';
import { invokeCodexRunner } from '../runners/codex-runner.js';
import { invokeClaudeRunner } from '../runners/claude-runner.js';
import { invokeClaudeSurgeon } from '../runners/claude-runner.js';
import { invokeCodexSurgeon } from '../runners/codex-runner.js';
import { ProcessRunError, type RunnerRegistry } from '../runners/process-runner.js';
import { classifyQuotaExhaustion } from '../runners/quota-classifier.js';
import { DEFAULT_MAX_TARGET_FILES, lintSpecMarkdown, resolveTargetSubsystems } from '../../governance/protocol/spec-lint.js';
import { UNOWNED_NEW_TARGET } from '../../governance/scope/ownership-preflight.js';
import { REQUIRED_WORK_ORDER_ERRORS } from '../../governance/protocol/work-order-requirements.js';
import { getStateDbPath, withStateDb, type StateDbHandle, type WorkOrderRecord } from '../../infrastructure/database/state-db.js';
import { OVERVIEW_FILE_NAME, readTaskStatus, recordTaskEvent, updateTaskOverview, writeOverviewSnapshot, type TaskPhase } from '../../infrastructure/database/state-snapshot.js';
import { buildGateReceipt, buildTaskContract, computeVerificationSurfaceHash, resolveExpectedGateStatuses, withE2eEvidenceWriteGuardConfig } from '../../governance/protocol/task-contract.js';
import type { BlindMode, ContextPackTelemetryEntry, CrucibleConfig, E2eCheckItem, E2eVerificationResult, ForgeAutoAcceptResult, ForgeAutoAcceptStatus, GateReceiptE2eStatus, GateReceiptSemanticContractStatus, MetricTarget, ModelSpecConfig, OracleIntegrityReport, ProviderKind, SemanticContractVerificationResult, SeverityLevel, SpecLintResult, SurgeonProgressEvent, SurgeonRequest, SurgeonResult, TaskComplexity, TokenUsage, TrialRecord, UsageRole, VerificationResult, VerifyStepResult, WriteGuardMode } from '../../types.js';
export type { ForgeAutoAcceptResult, ForgeAutoAcceptStatus } from '../../types.js';
import { computeUsageCostUsd, DEFAULT_USD_TO_JPY, extractSpecFeature, extractSpecModelHints, type ForgeExitReason, recordUsageEntry, sanitizeContextPackTelemetry, updateUsageEntry, type UsageLedgerEntry, type VerifyStepDurationEntry } from '../../observability/cost/usage-cost.js';
export { extractSpecModelHints } from '../../observability/cost/usage-cost.js';
import { resolvePromotedFullVerifySteps, summarizeFailureLine, verifyWorkspace } from '../../verification/evidence/verifier.js';
import { hasFastTierSkippedStep } from '../../verification/evidence/verify-judgment.js';
import { formatWriteGuardPromptConstraint } from '../../governance/write-guard/write-guard.js';
import { assertGitIdentity } from '../worktree/git-client.js';
import { acceptWorktree, buildWorktreeGovernanceGuard, cleanupOrphanedWorktreeDirIfSafe, detectForeignDefaultBaseAncestry, getBranchName, getWorktreePath, listDirtyPaths, listWorktreeChangedFiles, listWorktreeDeletedFiles, readTrialRecord, recordSyncedTaskSpecHash, resolveDefaultBaseRef, runGit, runGitRaw, startWorktree, withVerifyLock } from '../worktree/worktree.js';

export const MAX_FORGE_DIGEST_LINES = 25;
export const DEFAULT_MAX_FORGE_RESUMES = 2;
export const CONTEXT_PACK_REUSE_NOTE = 'Context Pack Reuse: Do NOT re-read already-sliced files in Auto Context Pack in full — trust complete (non-truncated) Auto Context Pack excerpts directly and avoid redundant `read_file` calls unless a slice was omitted, truncated, or additional surrounding lines are strictly required.';
const HANDOFF_BASELINE_GUIDANCE = 'Handoff Baseline: Treat `## Previous Checkpoint Handoff` (`## Latest Plan`, checklist, and findings) as your verified baseline. Skip redundant re-exploration and re-planning, check `git status` and `git diff`, and proceed directly to implementing the remaining edits and targeted tests.';
export const SURGEON_CONCISE_TESTS_GUARDRAIL = 'Concise Tests: follow the two-layer test contract — Layer 1 (Tier 1 deterministic tests) validates observable behavior and invariants (mechanical contracts; prefer parameterized/table-driven cases or shared helpers over copy-paste), while Layer 2 (`## Semantic Contracts`) handles qualitative, visual, or style checks; avoid implementation-mirror assertions (no verbatim CSS/shader/source-line grep or duplicated constant tables); extend existing in-scope domain test files rather than proliferating single-task test files; avoid unnecessary real I/O or subprocess spawns for pure logic.';
export const SURGEON_VISUAL_BATCH_GUARDRAIL = 'Visual/MCP Batching: when performing visual or MCP verification, batch multiple camera/scene captures into a single verification pass instead of sequential single-shot capture/inspect loops, and cap exploratory visual polish rounds to <= 2-3 passes before converging or returning a checkpoint.';

/** Returns true when a `forge-fix` turn left `HEAD` unchanged after a prior passing verification. */
export const WORKER_EFFORT_LADDER = ['low', 'medium', 'high', 'xhigh'] as const;
export const NEON_EFFORT_LADDER = WORKER_EFFORT_LADDER;
export type WorkerEffortLevel = (typeof WORKER_EFFORT_LADDER)[number];
export type NeonEffortLevel = WorkerEffortLevel;

export interface WorkerEscalationResult {
  model: string;
  effort: string;
  escalated: boolean;
  fromEffort: string;
  toEffort: string;
}

const DIRECT_NEON_MODEL_RE = /^gemini-4-neon(?:-(low|medium|high|xhigh))?$/i;

/** Computes the escalated worker model/effort from failure count or review rejection across agy (direct Neon), codex, and claude. */
export function resolveWorkerEscalatedModel(params: {
  provider: ProviderKind;
  baseModel: string;
  baseEffort: string;
  consecutiveFailures: number;
  reviewRejected?: boolean;
  locked?: boolean;
}): WorkerEscalationResult {
  const unchanged = (): WorkerEscalationResult => ({
    model: params.baseModel,
    effort: params.baseEffort,
    escalated: false,
    fromEffort: params.baseEffort,
    toEffort: params.baseEffort,
  });
  if (params.locked) return unchanged();
  const isDirectNeon = params.provider === 'agy';
  let rawLevel: string;
  if (isDirectNeon) {
    const m = DIRECT_NEON_MODEL_RE.exec(params.baseModel.trim());
    if (!m) return unchanged();
    rawLevel = (m[1] ?? params.baseEffort.trim()).toLowerCase();
  } else if (params.provider === 'codex' || params.provider === 'claude') {
    rawLevel = params.baseEffort.trim().toLowerCase();
  } else {
    return unchanged();
  }
  const baseIdx = (WORKER_EFFORT_LADDER as readonly string[]).indexOf(rawLevel);
  if (baseIdx < 0) return unchanged();
  const baseLevel = WORKER_EFFORT_LADDER[baseIdx]!;
  const failures = Math.max(0, Math.trunc(params.consecutiveFailures));
  const targetIdx = params.reviewRejected
    ? Math.min(WORKER_EFFORT_LADDER.length - 1, Math.max(baseIdx, 1) + Math.max(0, failures - 1))
    : failures < 2
      ? baseIdx
      : Math.min(WORKER_EFFORT_LADDER.length - 1, baseIdx + failures - 1);
  const toEffort = WORKER_EFFORT_LADDER[targetIdx]!;
  return {
    model: isDirectNeon ? `gemini-4-neon-${toEffort}` : params.baseModel,
    effort: toEffort,
    escalated: targetIdx > baseIdx,
    fromEffort: baseLevel,
    toEffort,
  };
}

export function shouldSkipVerifyAfterFix(
  preFixHeadSha: string,
  postFixHeadSha: string,
  prevVerificationPassed: boolean,
): boolean {
  return Boolean(prevVerificationPassed && preFixHeadSha && postFixHeadSha && preFixHeadSha === postFixHeadSha);
}

/** Before a diff exists, only a bound visual task with one matching preset has unambiguous targets. */
export function selectWorkerReviewViews(
  config: Pick<CrucibleConfig, 'inspector'>,
  order: Pick<WorkOrderRecord, 'attachmentIds' | 'physicalScopeGlobs'> | null,
) {
  if (!order?.attachmentIds.length) return [];
  const matches = config.inspector?.capturePresets?.filter(p =>
    p.review?.changedGlobs.some(glob => order.physicalScopeGlobs.some(scope => doesPathOrGlobMatchGlob(scope, glob))));
  if (!matches?.length) return [];
  const group = matches[0]?.review?.group;
  if (matches.length > 1 && (!group || matches.some(p => p.review?.group !== group || p.review.compareBase))) return [];
  return matches.flatMap(p => p.review?.views ?? []);
}

/** Builds dynamic Surgeon prompt guardrails when a spec declares `## Semantic Contracts` or authorized test-refactoring directives. */
export function buildSpecTwoLayerTestGuardrails(specContent: string): string[] {
  const guardrails: string[] = [];
  if (specHasSemanticContractsSection(specContent)) {
    guardrails.push(
      'Semantic Contracts (Layer 2): Do NOT duplicate qualitative, visual, or style `## Semantic Contracts` items as brittle source-grep or implementation-mirror unit tests; Crucible routes `## Semantic Contracts` checklists into on-demand `blind` review rather than routine `forge`.',
    );
  }
  const refactoringDirectives = parseSpecTestRefactoringDirectives(specContent);
  if (refactoringDirectives.length > 0) {
    const items = refactoringDirectives.map((d) => `\`${d.target}\` (${d.intent})`).join(', ');
    guardrails.push(
      `Authorized Test Refactoring: only refactor the spec-authorized test target(s) [${items}] for their declared intent (\`consolidate\` / \`retire\` / \`migrate-to-semantic\`); never skip, comment out, or relax remaining assertions (comparison operators or numeric thresholds).`,
    );
  }
  return guardrails;
}
export type ForgeProgressMode = 'verbose' | 'phase' | 'quiet';
export type SurgeonFn = (req: SurgeonRequest) => Promise<SurgeonResult>;
export type SurgeonRole = 'run' | 'run-fix' | 'run-resume' | 'forge-blind-fix';
export interface ForgeTaskResult {
  outcome?: SurgeonResult['outcome'];
  slug: string; worktreePath: string; surgeonSummary: string; verification: VerificationResult; trial: TrialRecord | null; e2e?: E2eVerificationResult | null; semanticContracts?: SemanticContractVerificationResult | null; contextPack?: ContextPackSummary | null; autoMerge?: ForgeAutoAcceptResult | null; oracleIntegrity?: OracleIntegrityReport | null; specLint?: SpecLintResult | null; plateau?: PlateauDetectionResult | null; blindFixAttempts?: number; nonRetryableHarnessFailure?: HarnessPayloadFailure; canMerge: boolean; digest: string;
}

export type AutoAcceptEligibility =
  | { active: false }
  | { active: true; run: true; reuseReview: boolean }
  | { active: true; run: false; reason: string; escalateBlind?: boolean };

const COMPLEXITY_RANK: Record<TaskComplexity, number> = { simple: 0, standard: 1, complex: 2 };

export function evaluateAutoAcceptEligibility(params: {
  config: CrucibleConfig;
  override?: boolean;
  complexity: TaskComplexity;
  verificationPassed: boolean;
  noWriteGuard: boolean;
  quick: boolean;
  trial: TrialRecord | null;
  canMerge: boolean;
  oracleIntegrity?: OracleIntegrityReport | null;
}): AutoAcceptEligibility {
  const cfg = resolveAutoAcceptConfig(params.config.autoMerge);
  const effectiveEnabled = params.override !== undefined ? params.override : cfg.enabled;
  if (!effectiveEnabled) return { active: false };
  if (!params.verificationPassed) return { active: true, run: false, reason: 'verification failed' };
  if (params.noWriteGuard) return { active: true, run: false, reason: 'write guard disabled (--no-write-guard); run manual accept to re-verify' };
  if (params.quick || params.trial?.quickOnly === true) return { active: true, run: false, reason: 'triage blind run requires full blind gate before accept' };
  if (!params.canMerge) {
    return {
      active: true,
      run: false,
      reason: params.trial ? `blind verdict blocked (${formatTrialVerdictSummary(params.trial, params.config.minBlockingSeverity)})` : 'task is not ready to accept',
    };
  }
  if (params.override !== true) {
    if (cfg.requireReview && params.trial === null) {
      return { active: true, run: false, reason: 'autoAccept.requireReview is enabled (routine verify-only run)' };
    }
    if (COMPLEXITY_RANK[params.complexity] > COMPLEXITY_RANK[cfg.maxComplexity]) {
      return {
        active: true,
        run: false,
        reason: `complexity "${params.complexity}" exceeds autoAccept.maxComplexity "${cfg.maxComplexity}"`,
      };
    }
  }
  if (params.trial === null && params.oracleIntegrity?.triggered === true && cfg.evaluatorGuard !== 'off') {
    const reason = `oracle-integrity guard triggered (${params.oracleIntegrity.summary})`;
    return cfg.evaluatorGuard === 'skip'
      ? { active: true, run: false, reason }
      : { active: true, run: false, escalateBlind: true, reason };
  }
  return { active: true, run: true, reuseReview: cfg.reuseReview };
}

export class ForgeLaunchStoppedError extends Error {
  constructor(slug: string, readonly status: WorkOrderRecord['status'] | 'REJECTED') {
    super(status === 'CANCELLED' || status === 'MERGED'
      ? `Stale WorkOrder for "${slug}" before worker launch (${status}).`
      : `WorkOrder "${slug}" is not active (${status}).`);
  }
}

function launchStopReason(db: StateDbHandle, order: WorkOrderRecord): ForgeLaunchStoppedError | undefined {
  if (order.status !== 'ACTIVE') return new ForgeLaunchStoppedError(order.id, order.status);
  // A rejection can restore ACTIVE before the context thread returns.
  const session = db.getOrchestratorItemBySlug(order.id)?.activeSessionId;
  if (session && db.listTaskEvents({
    slug: order.id, eventTypes: ['impl_launch_rejected'], order: 'desc', limit: 1,
  })[0]?.detail === session) return new ForgeLaunchStoppedError(order.id, 'REJECTED');
  return undefined;
}

/** Error thrown when a task hits the cumulative `forge-resume` circuit breaker limit. */
export class ForgeCircuitBreakerError extends Error {
  readonly slug: string;
  readonly resumeCount: number;
  readonly maxResumes: number;
  readonly exitReason = 'breaker' as const;

  constructor(slug: string, resumeCount: number, maxResumes: number) {
    super(`forge-resume circuit breaker tripped for "${slug}": resumeCount=${resumeCount} >= maxResumes=${maxResumes}.`);
    this.name = 'ForgeCircuitBreakerError';
    this.slug = slug;
    this.resumeCount = resumeCount;
    this.maxResumes = maxResumes;
  }
}

/** Error thrown when a Surgeon edited only protected governance/expectation paths that were reverted. */
export class ForgeWriteScopeError extends Error {
  constructor(slug: string) {
    super('Domain write scope blocked implementation for "' + slug + '". Request a scope change before retrying.');
    this.name = 'ForgeWriteScopeError';
  }
}

export class ForgeProtectedPathsOnlyError extends Error {
  readonly slug: string;
  readonly restoredPaths: string[];

  constructor(slug: string, restoredPaths: readonly string[]) {
    const normalized = [...new Set(restoredPaths)].sort();
    const preview = normalized.length > 8
      ? `${normalized.slice(0, 8).join(', ')} (+${normalized.length - 8} more)`
      : normalized.join(', ');
    super(`Protected paths only (${preview}) were edited and reverted for "${slug}". Edit protected governance/expectation paths outside forge.`);
    this.name = 'ForgeProtectedPathsOnlyError';
    this.slug = slug;
    this.restoredPaths = normalized;
  }
}

/** Error thrown when reverted protected path(s) overlap the specification's Target Scope. */
export class ForgeProtectedTargetScopeError extends Error {
  readonly slug: string;
  readonly conflictingPaths: string[];
  readonly restoredPaths: string[];

  constructor(slug: string, conflictingPaths: readonly string[], restoredPaths: readonly string[]) {
    const normalizedConflicts = [...new Set(conflictingPaths)].sort();
    const normalizedRestored = [...new Set(restoredPaths)].sort();
    const preview = normalizedConflicts.length > 8
      ? `${normalizedConflicts.slice(0, 8).join(', ')} (+${normalizedConflicts.length - 8} more)`
      : normalizedConflicts.join(', ');
    super(`Protected Target Scope path(s) (${preview}) were edited and reverted for "${slug}". Edit protected governance/expectation paths outside forge.`);
    this.name = 'ForgeProtectedTargetScopeError';
    this.slug = slug;
    this.conflictingPaths = normalizedConflicts;
    this.restoredPaths = normalizedRestored;
  }
}

/** Error thrown when a worktree carries foreign commits from the default branch (`main`) absent from its `baseRef`. */
export class ForgeBaseOriginMismatchError extends Error {
  readonly slug: string;
  readonly baseRef: string;
  readonly defaultBaseRef: string;
  readonly foreignCommitSha: string;
  readonly foreignFiles: string[];

  constructor(slug: string, baseRef: string, defaultBaseRef: string, foreignCommitSha: string, foreignFiles: readonly string[] = []) {
    const fileNote = foreignFiles.length > 0 ? ` (${foreignFiles.join(', ')})` : '';
    super(`Worktree "${slug}" inherits commit ${foreignCommitSha.slice(0, 8)} from "${defaultBaseRef}" that is not in baseRef "${baseRef}"${fileNote}. Recreate the worktree from "${baseRef}" or sync "${baseRef}" with "${defaultBaseRef}".`);
    this.name = 'ForgeBaseOriginMismatchError';
    this.slug = slug;
    this.baseRef = baseRef;
    this.defaultBaseRef = defaultBaseRef;
    this.foreignCommitSha = foreignCommitSha;
    this.foreignFiles = [...foreignFiles];
  }
}

/** Resolves active protected expectation and governance globs enforced during Forge. */
export function resolveForgeProtectedGlobs(
  repoRoot: string,
  worktreePath: string | undefined,
  config: CrucibleConfig,
  paths: ResolvedProjectPaths = resolveProjectPaths(repoRoot, config),
): string[] {
  const root = normalizeWinPath(repoRoot);
  const wt = worktreePath ? normalizeWinPath(worktreePath) : undefined;
  const hasDir = (relDir: string): boolean =>
    fs.existsSync(path.join(root, relDir)) || (wt !== undefined && fs.existsSync(path.join(wt, relDir)));
  const out: string[] = [];
  const pushUnique = (glob: string): void => {
    const norm = glob.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
    if (norm && !out.includes(norm)) out.push(norm);
  };
  for (const g of config.e2e?.protectedPaths ?? []) pushUnique(g);
  const rubricDir = resolveRubricConfig(config.e2e?.criteria).dir;
  if (Boolean(config.e2e?.criteria) || hasDir(rubricDir)) pushUnique(`${rubricDir}/**`);
  const ontologyDir = resolveOntologyConfig(config.rules).dir;
  if (Boolean(config.rules) || hasDir(ontologyDir)) pushUnique(`${ontologyDir}/**`);
  return out;
}

/** Raised by a required boundary check or by explicitly blocking spec lint. */
export class ForgeSpecLintError extends Error {
  readonly slug: string;
  readonly specPath: string;
  readonly lintResult: SpecLintResult;

  constructor(slug: string, specPath: string, lintResult: SpecLintResult) {
    const preview = lintResult.errors
      .slice(0, 4)
      .map((e) => `${e.code}: ${oneLine(e.message, 80)}`)
      .join('; ');
    const suffix = lintResult.errors.length > 4 ? ` (+${lintResult.errors.length - 4} more)` : '';
    super(`Spec lint failed for "${slug}" (${lintResult.errors.length} error(s)): ${preview}${suffix}`);
    this.name = 'ForgeSpecLintError';
    this.slug = slug;
    this.specPath = specPath;
    this.lintResult = lintResult;
  }
}

export const getForgeLogRelPath = (slug: string): string => `.crucible-runtime/forge-logs/${assertSafeSlug(slug)}.log`;
export const getForgeHandoffRelPath = (slug: string): string => `.crucible-runtime/forge-logs/${assertSafeSlug(slug)}-handoff.md`;
export const getForgeCodexHomeRelPath = (slug: string): string => `.crucible-runtime/forge-codex/${assertSafeSlug(slug)}`;

/** Encodes a Surgeon session ID for durable status storage while keeping legacy `agy` IDs unprefixed. */
export function encodeSurgeonConversationId(provider: ProviderKind, sessionId: string | null | undefined): string | null {
  const trimmed = sessionId?.trim() ?? '';
  if (!trimmed) return null;
  if (provider === 'agy' && !/^(agy|codex|claude):/.test(trimmed)) return trimmed;
  return `${provider}:${trimmed}`;
}

/** Decodes a persisted Surgeon conversation ID into its owning provider and raw session/thread ID. */
export function decodeSurgeonConversationId(stored: string | null | undefined): { provider: ProviderKind; sessionId: string } | null {
  const trimmed = stored?.trim() ?? '';
  if (!trimmed) return null;
  const match = /^(agy|codex|claude):(.*)$/.exec(trimmed);
  if (match) {
    const sessionId = match[2]!.trim();
    return sessionId ? { provider: match[1] as ProviderKind, sessionId } : null;
  }
  return { provider: 'agy', sessionId: trimmed };
}

export function shouldInferWorkOrderFocus(run: {
  adaptiveSkippedScout: boolean;
  generatedOrder: boolean;
  spec: string;
  isResume: boolean;
  revisedOrder: boolean;
  contractChanged: boolean;
  reuseConversation: boolean;
}): boolean {
  if (!run.generatedOrder || !run.adaptiveSkippedScout || run.spec.includes('## Context Focus')) return false;
  // A revised contract with a fresh session needs a new selection from the current scope.
  return !run.isResume || (run.revisedOrder && run.contractChanged && !run.reuseConversation);
}

/** Returns true when a resumed Forge run may safely reuse the previous Surgeon conversation ID. */
export function shouldReuseResumeConversation(params: {
  isResume: boolean;
  prevProvider: ProviderKind | null | undefined;
  targetProvider: ProviderKind;
  lastExitReason: ForgeExitReason | undefined;
  forceFreshSession?: boolean;
}): boolean {
  return Boolean(
    params.isResume
    && !params.forceFreshSession
    && params.prevProvider
    && params.prevProvider === params.targetProvider
    && params.lastExitReason !== 'timeout'
    && params.lastExitReason !== 'crash',
  );
}

function formatFailedVerifyDiagnostic(verification?: VerificationResult | null): string | null {
  const failedSteps = (verification?.steps ?? []).filter((s) => !s.passed && !s.skipped);
  if (failedSteps.length === 0) return null;
  const formatted = failedSteps
    .map((s) => `- [${s.step}] ${s.detail.trim().slice(0, 1400)}`)
    .join('\n');
  return formatted.slice(0, 3_000);
}

class ForgeNoChangesError extends Error {}
export class ForgeWorkerBlockedError extends ForgeNoChangesError {}
class ForgeStaleOrderError extends Error {}
class RefreshLaunchBaseline extends Error {
  constructor(readonly revision: number) { super('Evaluation baseline changed before launch'); }
}

// Only positive evidence can discount a failure. Unknown errors and timeouts retain the existing ladder.
function effortExclusion(err: unknown, exit: ForgeExitReason): string | undefined {
  if (err instanceof ForgeWriteScopeError || err instanceof ForgeProtectedPathsOnlyError || err instanceof ForgeProtectedTargetScopeError) return 'write-scope';
  if (err instanceof ForgeStaleOrderError) return 'stale-order';
  if (err instanceof ForgeNoChangesError) return 'no-changes';
  // Telemetry also matches bare 429 and generic retry hints. Require stronger evidence here.
  if (exit === 'quota' && err instanceof Error &&
      /\b(?:HTTP(?:\/\d+(?:\.\d+)?)?\s+429|too many requests|rate[ _-]*limit(?:ed|s)?|insufficient[ _-]*quota|quota[ _-]*(?:exceeded|exhausted|limit|reached)|(?:exceeded|exhausted) your (?:current )?quota|MODEL_CAPACITY_EXHAUSTED|usage[ _-]*limit|credit balance is too low|billing[ _-]*hard[ _-]*limit)\b/i.test(err.message)) return 'quota';
  if (err instanceof ProcessRunError && exit === 'crash') {
    if (err.isSpawnEnoent) return 'missing-cli';
    if (/\b(?:not logged in|login required|authentication failed|invalid api key)\b/i.test(err.message)) return 'authentication';
    if (/\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET)\b/.test(err.message)) return 'network';
  }
  return undefined;
}

/** Classifies a Forge failure into a structured telemetry exit reason. */
export function classifyForgeExitReason(err: unknown): ForgeExitReason {
  if (err instanceof ForgeCircuitBreakerError) return 'breaker';
  const obj = (typeof err === 'object' && err !== null ? err : {}) as { isTimeout?: unknown; exitReason?: unknown };
  if (obj.exitReason === 'breaker') return 'breaker';
  const msg = err instanceof Error ? err.message : String(err);
  if (obj.isTimeout === true || /timed out after \d+ms|exceeded hard timeout after \d+ms/i.test(msg)) return 'timeout';
  if (classifyQuotaExhaustion(msg).isQuotaExhausted) return 'quota';
  return 'crash';
}

/** Converts a `ContextPackSummary` into a compact, sanitized ledger telemetry payload. */
export function toContextPackTelemetry(summary?: ContextPackSummary | null): ContextPackTelemetryEntry | undefined {
  if (!summary) return undefined;
  return sanitizeContextPackTelemetry({
    mode: summary.mode,
    focusOutcome: summary.focusOutcome,
    ordinaryPromptTokens: summary.ordinaryPromptTokens,
    ...(summary.specificity !== undefined ? { specificity: summary.specificity } : {}),
    includedFiles: summary.includedFiles,
    omittedFiles: summary.omittedFiles,
    includedSlices: summary.includedSlices,
    promptTokens: summary.promptTokens,
    fullScanTokens: summary.fullScanTokens,
    compressionRatio: summary.compressionRatio,
    truncated: summary.truncated,
    ...(summary.depSignaturesEnabled !== undefined ? { depSignaturesEnabled: summary.depSignaturesEnabled } : {}),
    ...(summary.depSignatureFiles !== undefined ? { depSignatureFiles: summary.depSignatureFiles } : {}),
    ...(summary.depSignatureSymbols !== undefined ? { depSignatureSymbols: summary.depSignatureSymbols } : {}),
    ...(summary.depSignatureTokens !== undefined ? { depSignatureTokens: summary.depSignatureTokens } : {}),
    ...(summary.skipReason !== undefined ? { skipReason: summary.skipReason } : {}),
  });
}

function composeForgeInput(instructionLines: string[], supportingLines: string[], markdown: string, summary: ContextPackSummary) {
  const packLines = markdown ? ['', CONTEXT_PACK_REUSE_NOTE, markdown] : [];
  const prompt = [...instructionLines, ...supportingLines, ...packLines].join('\n');
  const telemetry = toContextPackTelemetry(summary);
  if (!telemetry) return { prompt, telemetry };
  // Charge the leading separator to each appended section. Never persist text or hashes.
  const appendedLength = (lines: string[]) => lines.reduce((sum, line) => sum + line.length + 1, 0);
  const supporting = appendedLength(supportingLines), pack = appendedLength(packLines);
  const seen = new Set<string>();
  let repeated = 0;
  for (const line of prompt.split(/\r?\n/)) {
    if (line.trim().length < 40) continue;
    if (seen.has(line)) repeated += line.length;
    else seen.add(line);
  }
  telemetry.promptChars = { instructions: prompt.length - supporting - pack, supporting, pack, repeated };
  return { prompt, telemetry };
}

const oneLine = (text: string, maxLen = 140): string => Array.from(text.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, maxLen).join('');

/** Formats only blocking blind-review findings (consensus-upheld when present) for `forge-blind-fix`. */
export function formatBlindFixFeedback(trial: TrialRecord, minBlockingSeverity: number): string | null {
  const clampedMin: SeverityLevel = (
    Number.isInteger(minBlockingSeverity) && minBlockingSeverity >= 1 && minBlockingSeverity <= 5
      ? minBlockingSeverity
      : 4
  ) as SeverityLevel;
  const disposition = resolveEffectiveTrialDisposition(trial, clampedMin);
  const lines: string[] = [];
  const push = (lbl: string, evId: string, file: string, sum: string, sev?: number, cat?: string, extras: Array<[string, string | undefined, number]> = []) => {
    lines.push(`- [${lbl}] (${oneLine(evId, 32)}${sev !== undefined ? `/L${sev}` : ''}${cat ? `/${cat}` : ''}) ${oneLine(file, 120)}: ${oneLine(sum, 800)}`);
    for (const [k, v, n] of extras) if (v?.trim()) lines.push(`  ${k}: ${oneLine(v, n)}`);
  };
  if (disposition.consensusApplied) {
    for (const item of disposition.blockingFindings) {
      push(`audit-finding/${item.issueId ?? item.finding.id}`, item.evaluatorId, item.finding.filePath, item.finding.summary, item.finding.severity, item.finding.category, [['Action', item.finding.action, 600]]);
    }
    for (const bb of disposition.blockingBlackboxFailures) {
      push(`blackbox-failure/${bb.issueId ?? 'bb'}`, bb.evaluatorId, bb.filePath, bb.summary, bb.severity, undefined, [['Failure', bb.failureSummary, 800], ['Test excerpt', bb.testExcerpt, 800]]);
    }
    return lines.length ? lines.join('\n') : null;
  }
  for (const item of disposition.blockingFindings) {
    push(`audit-finding/${item.finding.id}`, item.evaluatorId, item.finding.filePath, item.finding.summary, item.finding.severity, item.finding.category, [['Action', item.finding.action, 600]]);
  }
  for (const bb of disposition.blockingBlackboxFailures) {
    push('blackbox-failure', bb.evaluatorId, bb.filePath, bb.summary, undefined, undefined, [['Failure', bb.failureSummary, 800], ['Test excerpt', bb.testExcerpt, 800]]);
  }
  return lines.length ? lines.join('\n') : null;
}

function extractSpecSubsystem(specContent: string): string | undefined {
  let inFence = false;
  for (const raw of specContent.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim();
    if (/^(?:```|~~~)/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    if (/^##\s+/.test(line)) break;
    const m = /^[-*]\s+\*\*Subsystem:\*\*\s*(.+)$/i.exec(line);
    if (m) {
      const val = m[1]!.trim().replace(/^`+|`+$/g, '').trim();
      if (val && SAFE_SLUG_PATTERN.test(val)) return val;
    }
  }
  return undefined;
}

/** Formats non-negative elapsed milliseconds as `MM:SS` (clamping negatives to `00:00`). */
export function formatElapsedMmSs(elapsedMs: number): string {
  const safeMs = Number.isFinite(elapsedMs) && elapsedMs > 0 ? elapsedMs : 0;
  const totalSec = Math.floor(safeMs / 1000);
  const mm = String(Math.floor(totalSec / 60)).padStart(2, '0');
  const ss = String(totalSec % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

/** Resolves forge progress verbosity from CLI flags, `CRUCIBLE_PROGRESS`, and stderr TTY state. */
export function resolveForgeProgressMode(params: {
  verbose?: boolean;
  quiet?: boolean;
  env?: NodeJS.ProcessEnv;
  isStderrTTY?: boolean;
}): ForgeProgressMode {
  if (params.verbose && params.quiet) throw new Error('Cannot combine --verbose and --quiet.');
  if (params.quiet) return 'quiet';
  if (params.verbose) return 'verbose';
  const raw = params.env?.['CRUCIBLE_PROGRESS']?.trim();
  if (raw) {
    const lower = raw.toLowerCase();
    if (lower === 'verbose' || lower === '1' || lower === 'true') return 'verbose';
    if (lower === 'phase') return 'phase';
    if (lower === 'quiet' || lower === '0' || lower === 'false' || lower === 'off') return 'quiet';
    throw new Error(`Invalid CRUCIBLE_PROGRESS "${raw}": expected verbose, phase, or quiet.`);
  }
  return params.isStderrTTY ? 'verbose' : 'phase';
}

async function assertValidRegisteredWorktree(worktreePath: string, slug: string, allowDirty = false, specRel = `specs/${slug}.md`): Promise<void> {
  const st = fs.lstatSync(worktreePath);
  if (!st.isDirectory() || st.isSymbolicLink() || !fs.existsSync(path.join(worktreePath, '.git'))) throw new Error(`Existing path is not a registered Git worktree: ${worktreePath}`);
  const topLevel = normalizeWinPath(fs.realpathSync.native(await runGit(worktreePath, ['rev-parse', '--show-toplevel'])));
  const expectedTop = normalizeWinPath(fs.realpathSync.native(worktreePath));
  if (topLevel !== expectedTop) throw new Error(`Worktree top-level mismatch (${topLevel} !== ${expectedTop}).`);
  const branch = await runGit(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch !== getBranchName(slug)) throw new Error(`Worktree branch mismatch (expected ${getBranchName(slug)}, got ${branch}).`);
  if (!allowDirty) {
    const dirty = (await listDirtyPaths(worktreePath)).filter((p) => p !== specRel);
    if (dirty.length > 0) throw new Error(`Worktree "${slug}" has preexisting uncommitted changes before forge: ${dirty.slice(0, 8).join(', ')}`);
  }
}

function matchesProtectedTarget(filePath: string, target: string): boolean {
  const normPath = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const normTarget = target.replace(/\\/g, '/').replace(/\/+$/, '');
  return normPath === normTarget || normPath.startsWith(`${normTarget}/`);
}

async function sanitizeAndCommitSurgeonChanges(
  worktreePath: string,
  preSurgeonSha: string,
  specRel: string,
  message: string,
  paths: ResolvedProjectPaths,
  protectedGlobs?: readonly string[],
  specSyncSha = preSurgeonSha,
): Promise<{ restoredGovernance: string[]; restoredProtected: string[] }> {
  const [dirtyPaths, committedRaw, specCommittedRaw] = await Promise.all([
    listDirtyPaths(worktreePath),
    runGit(worktreePath, ['-c', 'core.quotepath=false', 'diff', '--no-renames', '--name-only', `${preSurgeonSha}..HEAD`]).catch(() => ''),
    specSyncSha !== preSurgeonSha
      ? runGit(worktreePath, ['-c', 'core.quotepath=false', 'diff', '--no-renames', '--name-only', `${specSyncSha}..HEAD`, '--', specRel]).catch(() => '')
      : Promise.resolve(''),
  ]);
  const normSpecRel = specRel.replace(/\\/g, '/');
  const specChangedAfterSync = specSyncSha === preSurgeonSha
    ? true
    : specCommittedRaw.split(/\r?\n/).map((l) => l.trim().replace(/\\/g, '/')).filter(Boolean).includes(normSpecRel);
  const committedPaths = committedRaw
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/\\/g, '/'))
    .filter((p) => Boolean(p) && (p !== normSpecRel || specChangedAfterSync));
  const restoredGovernance = new Set<string>();
  const restoredProtected = new Set<string>();
  let restoredAny = false;
  for (const target of [paths.trialsDir, `${paths.docsDir}/STATE.md`, OVERVIEW_FILE_NAME, specRel, paths.usageLedgerRel, paths.costReportRel]) {
    const dirtyMatches = dirtyPaths.filter((p) => matchesProtectedTarget(p, target));
    if (dirtyMatches.length > 0) {
      restoredAny = true;
      for (const p of dirtyMatches) restoredGovernance.add(p.replace(/\\/g, '/'));
      await runGit(worktreePath, ['restore', '--staged', '--worktree', '--', target]).catch(() => '');
      await runGit(worktreePath, ['clean', '-fd', '--', target]).catch(() => '');
    }
    const committedMatches = committedPaths.filter((p) => matchesProtectedTarget(p, target));
    if (committedMatches.length > 0) {
      restoredAny = true;
      for (const p of committedMatches) restoredGovernance.add(p.replace(/\\/g, '/'));
      const refSha = target === specRel ? specSyncSha : preSurgeonSha;
      const existed = await runGit(worktreePath, ['ls-tree', '-r', '--name-only', refSha, '--', target]).catch(() => '');
      await runGit(worktreePath, ['rm', '-rf', '--ignore-unmatch', '--', target]).catch(() => '');
      if (existed) await runGit(worktreePath, ['checkout', refSha, '--', target]);
    }
  }

  const protectedRegexes = (protectedGlobs ?? []).map((g) => globToRegExp(g));
  if (protectedRegexes.length > 0) {
    const matchesGlob = (relPath: string): boolean => {
      const norm = relPath.replace(/\\/g, '/');
      return protectedRegexes.some((re) => re.test(norm));
    };
    for (const p of dirtyPaths) {
      const norm = p.replace(/\\/g, '/');
      if (!matchesGlob(norm)) continue;
      restoredProtected.add(norm);
      if (restoredGovernance.has(norm)) continue;
      restoredAny = true;
      await runGit(worktreePath, ['restore', '--staged', '--', norm]).catch(() => '');
      await runGit(worktreePath, ['restore', '--worktree', '--', norm]).catch(() => '');
      await runGit(worktreePath, ['clean', '-fd', '--', norm]).catch(() => '');
    }
    for (const p of committedPaths) {
      const norm = p.replace(/\\/g, '/');
      if (!matchesGlob(norm)) continue;
      restoredProtected.add(norm);
      if (restoredGovernance.has(norm)) continue;
      restoredAny = true;
      const refSha = matchesProtectedTarget(norm, specRel) ? specSyncSha : preSurgeonSha;
      const existed = await runGit(worktreePath, ['ls-tree', '-r', '--name-only', refSha, '--', norm]).catch(() => '');
      await runGit(worktreePath, ['rm', '-rf', '--ignore-unmatch', '--', norm]).catch(() => '');
      if (existed) await runGit(worktreePath, ['checkout', refSha, '--', norm]);
    }
  }

  const finalDirty = restoredAny ? await listDirtyPaths(worktreePath) : dirtyPaths;
  const result = {
    restoredGovernance: [...restoredGovernance].sort(),
    restoredProtected: [...restoredProtected].sort(),
  };
  if (finalDirty.length === 0) return result;
  await runGit(worktreePath, ['add', '-A']);
  await runGit(worktreePath, ['commit', '-m', message]);
  return result;
}

function formatSurgeonRouteTag(route: { complexity: TaskComplexity; model: string; provider?: ProviderKind; profile?: string }): string {
  const profilePart = route.profile && route.profile !== route.complexity ? `${oneLine(route.profile, 24)}/` : '';
  const modelPart = route.provider && route.provider !== 'agy'
    ? `${route.provider}:${oneLine(route.model, 48)}`
    : oneLine(route.model, 48);
  return `${profilePart}${route.complexity}/${modelPart}`;
}

export function formatForgeDigest(
  trial: TrialRecord | null, surgeonSummary: string, verification: VerificationResult, slug: string,
  candidateCommitSha: string, minBlockingSeverity: SeverityLevel = 4, costSummary?: string,
  surgeonRoute?: { complexity: TaskComplexity; model: string; provider?: ProviderKind; profile?: string }, trialsDir = 'docs/trials',
  e2e?: E2eVerificationResult | null, contextPack?: ContextPackSummary | null, scopeWarning?: string | null,
  autoAccept?: ForgeAutoAcceptResult | null, specLintNotice?: string | null,
  plateau?: PlateauDetectionResult | null,
  semanticContracts?: SemanticContractVerificationResult | null,
): string {
  const safeSlug = oneLine(slug, 64);
  const canMerge = trial ? trial.canMerge : verification.passed;
  const locSummary = verification.maxProductionLines > 0 ? `${verification.productionLines}/${verification.maxProductionLines}` : `${verification.productionLines} (uncapped)`;
  const e2eSummary = e2e?.ran
    ? `E2E: ${e2e.passed ? 'PASS' : 'FAIL'}${e2e.cacheHit ? ' (cached)' : ''} | evidence=${e2e.evidenceFiles.length}${e2e.truncatedEvidenceCount > 0 ? `(+${e2e.truncatedEvidenceCount}cap)` : ''} | findings=${e2e.blockingFindings.length} blocking`
    : undefined;
  const semanticContractSummary = semanticContracts?.ran
    ? semanticContracts.overallStatus === 'INSUFFICIENT_EVIDENCE'
      ? `SemanticContracts: INSUFFICIENT_EVIDENCE (blocked, no forge-fix)${semanticContracts.cacheHit ? ' (cached)' : ''} | checks=${semanticContracts.checks.length} | blocking=${semanticContracts.blockingFailures.length} | advisory=${semanticContracts.advisoryFailures.length}`
      : `SemanticContracts: ${semanticContracts.passed ? 'PASS' : 'FAIL'}${semanticContracts.cacheHit ? ' (cached)' : ''} | checks=${semanticContracts.checks.length} | blocking=${semanticContracts.blockingFailures.length} | advisory=${semanticContracts.advisoryFailures.length}`
    : undefined;
  const contextPackLine = contextPack && (contextPack.mode === 'sliced' || contextPack.mode === 'index-only')
    ? oneLine(`ContextPack: ${formatContextPackSummaryLine(contextPack)}`, 140)
    : undefined;
  const lines: string[] = [
    `Run: ${safeSlug} (${candidateCommitSha.slice(0, 7)})`,
    `Verify: ${verification.passed ? 'PASS' : 'FAIL'} | LOC ${locSummary}`,
    ...(e2eSummary ? [oneLine(e2eSummary, 140)] : []),
    ...(semanticContractSummary ? [oneLine(semanticContractSummary, 140)] : []),
    surgeonRoute ? `Surgeon [${formatSurgeonRouteTag(surgeonRoute)}]: ${oneLine(surgeonSummary, 140)}` : `Surgeon: ${oneLine(surgeonSummary, 140)}`,
    ...(costSummary ? [`Cost: ${oneLine(costSummary, 140)}`] : []),
    ...(contextPackLine ? [contextPackLine] : []),
    ...(scopeWarning ? [oneLine(`ScopeWarning: ${scopeWarning}`, 140)] : []),
    ...(specLintNotice ? [oneLine(`SpecLint: ${specLintNotice}`, 140)] : []),
  ];
  let nextLine: string;
  if (trial) {
    const disposition = resolveEffectiveTrialDisposition(trial, minBlockingSeverity);
    lines.push(`Verdict: ${formatTrialVerdictSummary(trial, minBlockingSeverity)} | canMerge=${trial.canMerge} | pending=[${trial.pendingEvaluators.join(',')}]`);
    for (const ev of trial.evaluatorResults) {
      const bb = ev.blackbox ? ` bb=${ev.blackbox.outcome.compiled ? `${ev.blackbox.outcome.passedTests}/${ev.blackbox.outcome.passedTests + ev.blackbox.outcome.failedTests}` : 'compile-err'}` : '';
      const act = disposition.perEvaluatorBlockingCount[ev.evaluatorId] ?? 0;
      const ci = ev.audit ? ` ${ev.audit.recommendation}(${ev.audit.conceptualIntegrityScore}/10,act=${act})` : '';
      lines.push(`- ${oneLine(ev.evaluatorId, 32)}: ${ev.status}${ci}${bb}`);
    }
    for (const item of disposition.blockingFindings.slice(0, 4)) {
      const f = item.finding;
      lines.push(`  [${oneLine(item.evaluatorId, 24)}/L${f.severity}] ${oneLine(f.filePath, 80)}: ${oneLine(f.summary, 95)}`);
    }
    if (!trial.canMerge && disposition.blockingCount === 0 && disposition.unevaluableReasons.length > 0) {
      lines.push(oneLine(`Unevaluable: ${disposition.unevaluableReasons.join(', ')}`, 140));
      nextLine = oneLine(`Next: ${describeBlindActionNeeded(safeSlug, disposition, minBlockingSeverity, trialsDir).actionItemText}`, 140);
    } else {
      nextLine = trial.canMerge ? `Next: crucible accept ${safeSlug}` : `Next: inspect ${trialsDir}/${safeSlug}.md (fix or crucible discard ${safeSlug} --reason "...")`;
    }
  } else {
    lines.push(`Blind: skipped (routine verify-only) | canMerge=${verification.passed}`);
    if (!verification.passed) {
      for (const s of verification.steps.filter((st) => !st.passed).slice(0, 4)) lines.push(`  [verify/${s.step}] ${oneLine(s.detail, 120)}`);
    }
    nextLine = canMerge
      ? `Next: crucible accept ${safeSlug} (or crucible blind ${safeSlug} if uncertain)`
      : semanticContracts?.ran && semanticContracts.overallStatus === 'INSUFFICIENT_EVIDENCE'
        ? `Next: acquire missing semantic evidence${semanticContracts.reportRelPath ? ` (see ${semanticContracts.reportRelPath})` : ''} — forge-fix skipped`
        : `Next: crucible blind ${safeSlug} (escalate) or crucible discard ${safeSlug} --reason "..."`;
  }
  if (plateau?.triggered && !canMerge) {
    const signalSummary = plateau.signals.map((s) => `${s.kind}: ${s.summary}`).join('; ')
      || plateau.suggestedReason
      || 'plateau detected';
    lines.push(oneLine(`Plateau: ${signalSummary}`, 140));
    const pivotCmd = plateau.suggestedCommand ?? `crucible pivot ${safeSlug} --reason "plateau detected"`;
    nextLine = oneLine(`Next: ${pivotCmd} (or crucible discard ${safeSlug} --reason "...")`, 320);
  }
  if (!autoAccept) {
    lines.push(nextLine);
  } else {
    if (autoAccept.oracleTriggers?.length) {
      lines.push(oneLine(`OracleGuard: ${autoAccept.oracleTriggers.join(', ')}`, 140));
    }
    const oracleTag = autoAccept.escalatedToBlind ? ' [oracle-guard->blind]' : '';
    if (autoAccept.status === 'merged') {
      const pendingSuffix = autoAccept.pendingEvaluators?.length ? ` (pending=[${autoAccept.pendingEvaluators.join(',')}])` : '';
      lines.push(`AutoAccept: ACCEPTED -> ${(autoAccept.mergedCommitSha ?? '').slice(0, 7)}${pendingSuffix}${oracleTag}`);
      lines.push(autoAccept.pendingEvaluators?.length
        ? `Next: crucible reverify ${safeSlug} (or crucible revert ${safeSlug} --reason "...")`
        : `Next: merged on base (undo: crucible revert ${safeSlug} --reason "...")`);
    } else if (autoAccept.status === 'skipped') {
      lines.push(`AutoAccept: SKIPPED (${oneLine(autoAccept.reason ?? 'not eligible', 100)})${oracleTag}`);
      lines.push(nextLine);
    } else {
      lines.push(`AutoAccept: FAILED (worktree preserved)${oracleTag} | ${oneLine(autoAccept.error ?? 'unknown error', 90)}`);
      lines.push(`Next: resolve blocker and run crucible accept ${safeSlug}`);
      lines.push(`/merge ${safeSlug}`);
    }
  }
  return lines.flatMap((l) => l.split(/\r?\n/)).slice(0, MAX_FORGE_DIGEST_LINES).join('\n');
}


export const DEFAULT_SURGEON_TIMEOUT_MS: Record<TaskComplexity, number> = { simple: 720_000, standard: 1_200_000, complex: 1_800_000 };
export const DEFAULT_AUTO_RESUME_MAX_TIMEOUT_MS = 900_000;

export function isLikelyValidAgyModelId(model: string): boolean {
  const t = model.trim();
  if (!t) return false;
  const lower = t.toLowerCase();
  if (/^(?:gemini|claude|orchestrator)-.+/.test(lower) || /^(?:gemini-api|custom):.+/i.test(t)) return true;
  return t.split('-').filter((s) => s.length > 0).length >= 2;
}

function getSurgeonProfile(config: CrucibleConfig, name: string | undefined): ModelSpecConfig | undefined {
  const profiles = config.models?.workerProfiles;
  if (!profiles || !name) return undefined;
  return Object.prototype.hasOwnProperty.call(profiles, name) ? profiles[name] : undefined;
}

/** Resolves Surgeon timeout with precedence: CRUCIBLE_TIMEOUT_MS env -> named profile timeoutMs -> complexity profile timeoutMs -> surgeon.timeoutMs -> custom evaluatorTimeoutMs -> complexity default. */
export function resolveSurgeonTimeoutMs(params: { config: CrucibleConfig; complexity: TaskComplexity; profile?: string; env?: NodeJS.ProcessEnv }): number {
  const rawEnv = params.env?.['CRUCIBLE_TIMEOUT_MS']?.trim();
  if (rawEnv && /^[1-9]\d*$/.test(rawEnv)) return Number(rawEnv);
  const profileTimeout = params.profile ? getSurgeonProfile(params.config, params.profile)?.timeoutMs : undefined;
  return profileTimeout ?? getSurgeonProfile(params.config, params.complexity)?.timeoutMs ?? params.config.worker.timeoutMs ?? (params.config.evaluatorTimeoutMs !== 900_000 ? params.config.evaluatorTimeoutMs : DEFAULT_SURGEON_TIMEOUT_MS[params.complexity]);
}

/** Bounds auto-resume timeout to half the base Surgeon timeout capped at 15 minutes (`900_000` ms). */
export function resolveAutoResumeTimeoutMs(surgeonTimeoutMs: number): number {
  return Math.max(1, Math.min(Math.floor(surgeonTimeoutMs / 2), DEFAULT_AUTO_RESUME_MAX_TIMEOUT_MS));
}

export function resolveSurgeonTarget(params: {
  config: CrucibleConfig;
  specHints?: { complexity?: TaskComplexity; profile?: string; model?: string; effort?: string };
  cliComplexity?: TaskComplexity;
  cliModel?: string;
  cliEffort?: string;
  cliProfile?: string;
  cliProvider?: ProviderKind;
}): {
  provider: ProviderKind;
  model: string;
  effort: string;
  complexity: TaskComplexity;
  profile?: string;
  source: 'cli-profile' | 'cli-model' | 'spec-profile' | 'spec-model' | 'cli-complexity' | 'spec-complexity' | 'default';
  ignoredSpecModel?: string;
} {
  const { config, specHints } = params, cliP = params.cliProfile?.trim(), specP = specHints?.profile?.trim(), cliProv = params.cliProvider;
  const cliM = params.cliModel?.trim(), specM = specHints?.model?.trim(), cliE = params.cliEffort?.trim(), specE = specHints?.effort?.trim();
  const baseC = params.cliComplexity ?? specHints?.complexity ?? 'standard';
  const eff = (m: string, p?: string, s?: string) => p || s || (m.includes('orchestrator') ? 'default' : config.worker.effort);

  if (cliP) {
    const prof = getSurgeonProfile(config, cliP);
    if (!prof) {
      const configured = Object.keys(config.models?.workerProfiles ?? {}).sort().join(', ') || 'none';
      throw new Error(`Unknown surgeon profile "${cliP}". Configured profiles: ${configured}.`);
    }
    if (cliProv && cliProv !== prof.provider && !cliM) {
      throw new Error(`--provider "${cliProv}" requires --model when overriding profile "${cliP}" (provider "${prof.provider}").`);
    }
    const provider = cliProv ?? prof.provider;
    const model = cliM ?? prof.model;
    const effort = cliE || (cliProv && cliProv !== prof.provider
      ? (provider === 'agy' && model.includes('orchestrator') ? 'default' : 'high')
      : prof.effort);
    const complexity: TaskComplexity = params.cliComplexity ?? (cliP === 'simple' || cliP === 'standard' || cliP === 'complex' ? cliP : specHints?.complexity ?? 'standard');
    return { provider, model, effort, complexity, profile: cliP, source: 'cli-profile' };
  }

  if (cliM) {
    const provider = cliProv ?? config.worker.provider;
    const effort = cliE || (provider === config.worker.provider
      ? (cliM.includes('orchestrator') ? 'default' : config.worker.effort)
      : (provider === 'agy' && cliM.includes('orchestrator') ? 'default' : 'high'));
    return { provider, model: cliM, effort, complexity: baseC, source: 'cli-model' };
  }

  if (specP) {
    const prof = getSurgeonProfile(config, specP);
    if (!prof) {
      const configured = Object.keys(config.models?.workerProfiles ?? {}).sort().join(', ') || 'none';
      throw new Error(`Unknown surgeon profile "${specP}". Configured profiles: ${configured}.`);
    }
    if (cliProv && cliProv !== prof.provider) {
      throw new Error(`--provider "${cliProv}" requires --model when overriding profile "${specP}" (provider "${prof.provider}").`);
    }
    const complexity: TaskComplexity = params.cliComplexity ?? (specP === 'simple' || specP === 'standard' || specP === 'complex' ? specP : specHints?.complexity ?? 'standard');
    return { provider: prof.provider, model: prof.model, effort: cliE || specE || prof.effort, complexity, profile: specP, source: 'spec-profile' };
  }

  let ignoredSpecModel: string | undefined;
  if (specM) {
    if (config.worker.provider === 'agy' && !isLikelyValidAgyModelId(specM)) {
      ignoredSpecModel = specM;
    } else if (cliProv && cliProv !== config.worker.provider) {
      throw new Error(`--provider "${cliProv}" requires --model (or use --profile <name>) when overriding provider "${config.worker.provider}".`);
    } else {
      return { provider: config.worker.provider, model: specM, effort: eff(specM, cliE, specE), complexity: baseC, source: 'spec-model' };
    }
  }

  const tier = params.cliComplexity ?? specHints?.complexity, p = tier ? getSurgeonProfile(config, tier) : undefined;
  const resolvedProvider = p?.provider ?? config.worker.provider;
  if (cliProv && cliProv !== resolvedProvider) {
    throw new Error(`--provider "${cliProv}" requires --model (or use --profile <name>) when overriding provider "${resolvedProvider}".`);
  }
  const resolved = tier
    ? { provider: resolvedProvider, model: p?.model ?? config.worker.model, effort: cliE || (params.cliComplexity ? undefined : specE) || p?.effort || config.worker.effort, complexity: tier, source: (params.cliComplexity ? 'cli-complexity' : 'spec-complexity') as 'cli-complexity' | 'spec-complexity' }
    : { provider: config.worker.provider, model: config.worker.model, effort: cliE || specE || config.worker.effort, complexity: 'standard' as TaskComplexity, source: 'default' as const };
  return ignoredSpecModel ? { ...resolved, ignoredSpecModel } : resolved;
}

/** Runs isolated Worktree authoring and deterministic verification, invoking blind review only when `runBlind` is true. */
export async function runForgeTask(params: {
  domainPlan?: { specPath: string; spec: string; registration: string | null; writable: string[] };
  signal?: AbortSignal;
  repoRoot: string; slug: string; baseRef?: string; feature?: string; config: CrucibleConfig; complexity?: TaskComplexity;
  profile?: string; provider?: ProviderKind; model?: string; effort?: string; resume?: boolean; runBlind?: boolean; quick?: boolean; mode?: BlindMode; zeroContext?: boolean;
  evaluatorIds?: string[]; maxFixes?: number; maxReviewFixes?: number; maxResumes?: number; skipE2e?: boolean; skipSemanticContracts?: boolean; noContextPack?: boolean; noKnowledge?: boolean; noWriteGuard?: boolean; noEvalCache?: boolean; noScout?: boolean; autoMerge?: boolean;
  scoutFn?: ScoutFn; surgeonFn?: SurgeonFn; surgeonRunners?: Partial<Record<ProviderKind, SurgeonFn>>; acceptFn?: typeof acceptWorktree; blindFn?: typeof runBlindTrial; e2eEvaluatorFn?: E2eEvaluatorFn;
  /** @deprecated Routine semantic-contract verification was retired; qualitative checklists now run inside on-demand `blind`. */
  semanticContractEvaluatorFn?: (...args: unknown[]) => unknown;
  specLintFn?: typeof lintSpecMarkdown; runGitFn?: typeof runGit; runners?: RunnerRegistry; env?: NodeJS.ProcessEnv;
  progressMode?: ForgeProgressMode; onProgress?: (line: string) => void; heartbeatIntervalMs?: number; statusThrottleMs?: number;
}): Promise<ForgeTaskResult> {
  try {
    return await prepareAndRunForge(params);
  } catch (err) {
    if (!(err instanceof RefreshLaunchBaseline)) throw err;
    // Rebuild the whole prompt once, after the first preparation released its PID.
    return prepareAndRunForge(params, err.revision);
  }
}

async function prepareAndRunForge(params: Parameters<typeof runForgeTask>[0], refreshRevision?: number): Promise<ForgeTaskResult> {
  params.signal?.throwIfAborted();
  const root = normalizeWinPath(params.repoRoot), slug = assertSafeSlug(params.slug), maxFixes = params.maxFixes ?? 1;
  const maxBlindFixes = params.maxReviewFixes ?? resolveForgeConfig(params.config).maxReviewFixes;
  const maxResumes = params.maxResumes ?? DEFAULT_MAX_FORGE_RESUMES;
  if (!Number.isInteger(maxFixes) || maxFixes < 0) throw new Error('maxFixes must be a non-negative integer.');
  if (!Number.isInteger(maxBlindFixes) || maxBlindFixes < 0) throw new Error('maxBlindFixes must be a non-negative integer.');
  if (!Number.isInteger(maxResumes) || maxResumes < 0) throw new Error('maxResumes must be a non-negative integer.');
  if (params.runBlind && params.evaluatorIds?.length && params.config.evaluators.filter((e) => params.evaluatorIds!.includes(e.id)).length === 0) throw new Error('No matching evaluators selected.');

  const startedMs = Date.now();
  const logRelPath = getForgeLogRelPath(slug), logAbsPath = path.join(root, logRelPath);
  const handoffRelPath = getForgeHandoffRelPath(slug), handoffAbsPath = path.join(root, handoffRelPath);
  let logDirReady = false;
  const appendForgeLog = (line: string): void => {
    try {
      if (!logDirReady) { fs.mkdirSync(path.dirname(logAbsPath), { recursive: true }); logDirReady = true; }
      fs.appendFileSync(logAbsPath, `[${new Date().toISOString()}] ${line}\n`, 'utf8');
    } catch { /* fail-safe log I/O */ }
  };
  const readBoundedHandoff = (maxChars = DEFAULT_HANDOFF_MAX_CHARS): string => {
    try {
      if (!fs.existsSync(handoffAbsPath)) return '';
      const raw = fs.readFileSync(handoffAbsPath, 'utf8').trim();
      if (!raw) return '';
      return raw.length <= maxChars ? raw : `${raw.slice(0, Math.max(0, maxChars - 16))}\n...(truncated)`;
    } catch { return ''; }
  };

  const progressMode: ForgeProgressMode = params.progressMode ?? (params.onProgress ? 'phase' : 'quiet');
  const heartbeatIntervalMs = params.heartbeatIntervalMs ?? 30_000;
  const statusThrottleMs = Math.max(0, params.statusThrottleMs ?? 8_000);
  const emitProgress = (msg: string): void => {
    if (progressMode === 'quiet' || !params.onProgress) return;
    const line = `[forge ${formatElapsedMmSs(Date.now() - startedMs)}] ${oneLine(msg, 120)}`;
    try { params.onProgress(line); } catch { /* ignore listener errors */ }
  };
  const emitPhase = (msg: string): void => { appendForgeLog(`[phase] ${oneLine(msg, 240)}`); emitProgress(msg); };
  const emitVerbose = (msg: string): void => { appendForgeLog(`[tool] ${oneLine(msg, 240)}`); if (progressMode === 'verbose') emitProgress(msg); };

  // Rebuild the disposable projection from the ledger, including after cache loss.
  let pinnedOrder: { inspectionInput: WorkOrderRecord['inspectionInput']; revision: number; baselineHash: string; markdown: string } | undefined;
  if (fs.existsSync(getStateDbPath(root))) {
    withStateDb(root, db => {
      if (db.getOrchestratorItemBySlug(slug)?.specPath !== workOrderSpecPath(root, slug)) return;
      const order = db.getWorkOrder(slug);
      if (!order) throw new Error(`Missing WorkOrder for ${slug}`);
      const stop = launchStopReason(db, order);
      if (stop) throw stop;
      if (refreshRevision !== undefined && order.revision !== refreshRevision) {
        throw new ForgeStaleOrderError(`Stale WorkOrder for "${slug}" during baseline refresh.`);
      }
      const projection = materializeWorkOrderSpec(root, order, db.listProductRulings());
      pinnedOrder = { inspectionInput: order.inspectionInput, revision: order.revision, baselineHash: order.baselineHash,
        markdown: fs.readFileSync(path.join(root, projection), 'utf8') };
    }, { readonly: true });
  }
  if (refreshRevision !== undefined && !pinnedOrder) throw new ForgeStaleOrderError(`Missing WorkOrder during refresh for "${slug}".`);
  const paths = resolveProjectPaths(root, params.config), specRel = resolveSpecRelPath(root, paths, slug), rootSpecPath = path.join(root, specRel);
  if (!fs.existsSync(rootSpecPath)) throw new Error(`Specification required before forge: ${specRel}`);
  const specContent = fs.readFileSync(rootSpecPath, 'utf8');
  const specHints = extractSpecModelHints(root, slug, params.config);
  const target = resolveSurgeonTarget({
    config: params.config,
    specHints,
    ...(params.complexity ? { cliComplexity: params.complexity } : {}),
    ...(params.model ? { cliModel: params.model } : {}),
    ...(params.effort ? { cliEffort: params.effort } : {}),
    ...(params.profile ? { cliProfile: params.profile } : {}),
    ...(params.provider ? { cliProvider: params.provider } : {}),
  });
  const defaultSurgeonRunners: Partial<Record<ProviderKind, SurgeonFn>> = {
    agy: (req) => invokeAgySurgeon(req),
    codex: (req) => invokeCodexSurgeon(req),
    claude: (req) => invokeClaudeSurgeon(req),
  };
  const surgeon = params.surgeonFn ?? params.surgeonRunners?.[target.provider] ?? defaultSurgeonRunners[target.provider];
  if (!surgeon) throw new Error(`Configured surgeon.provider "${target.provider}" is not supported yet; supported providers: agy, codex, claude.`);

  const feature = params.feature ? assertSafeSlug(params.feature, 'feature') : extractSpecFeature(root, slug, params.config);
  const wtPath = getWorktreePath(root, slug);
  let wtExists = fs.existsSync(wtPath);
  let cleanedOrphanedWorktree = false;
  if (wtExists && !fs.existsSync(path.join(wtPath, '.git'))) {
    if (await cleanupOrphanedWorktreeDirIfSafe(root, slug)) {
      cleanedOrphanedWorktree = true;
      wtExists = false;
    }
  }
  const prevStatus = wtExists ? readTaskStatus(root, slug) : null;
  const isResume = cleanedOrphanedWorktree ? false : Boolean(params.resume || prevStatus?.phase === 'VERIFY_FAILED' || prevStatus?.phase === 'WORKER_RUNNING' || prevStatus?.phase === 'REVIEW_ACTION_NEEDED' || prevStatus?.lastConversationId);
  const env = params.env ?? process.env;
  const surgeonTimeoutMs = resolveSurgeonTimeoutMs({ config: params.config, complexity: target.complexity, ...(target.profile ? { profile: target.profile } : {}), env });
  const adaptiveTimeout = resolveSurgeonAdaptiveTimeoutConfig(params.config.worker.adaptiveTimeout);
  const codexHomeDir = target.provider === 'codex' ? path.join(root, getForgeCodexHomeRelPath(slug)) : undefined;
  let resumeCount = prevStatus?.resumeCount ?? 0;

  const routeTag = formatSurgeonRouteTag({ complexity: target.complexity, model: target.model, provider: target.provider, ...(target.profile ? { profile: target.profile } : {}) });
  appendForgeLog(`=== forge start: slug=${slug} resume=${isResume} maxFixes=${maxFixes} maxResumes=${maxResumes} resumeCount=${resumeCount} provider=${target.provider} model=${target.model}${target.profile ? ` profile=${target.profile}` : ''} timeoutMs=${surgeonTimeoutMs} ===`);
  if (cleanedOrphanedWorktree) {
    appendForgeLog(`[worktree] cleaned orphaned unregistered directory: ${wtPath}`);
  }
  if (target.ignoredSpecModel) {
    emitPhase(`warning: ignoring invalid agy spec model hint "${target.ignoredSpecModel}"; using ${target.model} (${target.source})`);
  }
  emitPhase(`start: ${slug} (${routeTag})`);

  let specLint: SpecLintResult | null = null;
  const runtimeOrder = specRel === `.crucible-runtime/work-orders/${slug}.md`;
  let scopeWarning: string | undefined;
  let specLintNotice: string | undefined;
  try {
    specLint = (params.specLintFn ?? lintSpecMarkdown)({
      repoRoot: wtExists && fs.existsSync(path.join(wtPath, '.git')) ? wtPath : root,
      markdown: specContent,
      specPath: specRel,
      config: params.config,
    });
  } catch (error) {
    if (runtimeOrder) throw new Error(`Cannot validate WorkOrder "${slug}" before worker launch.`, { cause: error });
    specLint = null;
  }
  if (specLint !== null) {
    for (const e of specLint.errors) {
      appendForgeLog(`[spec-lint] ERROR ${e.code}: ${oneLine(e.message, 240)}`);
    }
    for (const w of specLint.warnings) {
      appendForgeLog(`[spec-lint] ${w.code}: ${oneLine(w.message, 240)}`);
    }
    if (specLint.warnings.some((w) => w.code === 'CORE_FILE_LIMIT_EXCEEDED')) {
      scopeWarning = `${specLint.coreFileCount} core files (>${DEFAULT_MAX_TARGET_FILES}) — consider splitting to avoid timeout/resume`;
    }
    const highSignalCodes = ['MISSING_TEST_FILE', 'SCOPE_CONFLICT', 'UNPARSED_FORBIDDEN_GUARDRAIL'] as const;
    const codeCounts = new Map<string, number>();
    for (const issue of [...specLint.errors, ...specLint.warnings]) {
      if ((highSignalCodes as readonly string[]).includes(issue.code)) {
        codeCounts.set(issue.code, (codeCounts.get(issue.code) ?? 0) + 1);
      }
    }
    const noticeParts = highSignalCodes
      .filter((code) => (codeCounts.get(code) ?? 0) > 0)
      .map((code) => `${code}(${codeCounts.get(code)})`);
    if (noticeParts.length > 0) {
      specLintNotice = noticeParts.join(', ');
    }
    const boundaryBlocked = specLint.errors.some(issue => issue.code === UNOWNED_NEW_TARGET);
    const incompleteOrder = runtimeOrder && specLint.errors.some(issue => REQUIRED_WORK_ORDER_ERRORS.has(issue.code));
    if (boundaryBlocked || incompleteOrder || (resolveSpecLintConfig(params.config.specLint).blockRunOnErrors && specLint.errors.length > 0)) {
      emitPhase(`spec-lint blocked (${specLint.errors.length} error(s))`);
      throw new ForgeSpecLintError(slug, specRel, specLint);
    }
  }

  if (wtExists) await assertValidRegisteredWorktree(wtPath, slug, isResume, specRel);
  const isolated = target.provider === 'codex' ? invokeCodexRunner : target.provider === 'claude' ? invokeClaudeRunner : undefined;
  const custom = params.surgeonFn ?? params.surgeonRunners?.[target.provider];
  // Exhausted resumes must reach consumeResumeBudgetOrTrip before validating a new assignment.
  const dedicated = isResume && resumeCount >= maxResumes ? null
    : domainWorker(root, specContent, slug, isolated, !custom && params.config.autoDomainWorkers !== false, pinnedOrder?.inspectionInput, target.provider);
  const plan = params.domainPlan;
  if (plan && (!dedicated || plan.specPath !== specRel || plan.spec !== specContent.replaceAll('\r\n','\n')
    || JSON.stringify(plan.writable) !== JSON.stringify(dedicated.writable)
    || plan.registration !== (readDomainFile(root,policy)?.replaceAll('\r\n','\n') ?? null))) {
    throw Error('Domain registration or specification changed after planning: ' + slug);
  }
  await assertGitIdentity(wtExists ? wtPath : root);
  const worktreePath = wtExists
    ? wtPath
    : (await startWorktree({
      repoRoot: root,
      slug,
      ...(params.baseRef?.trim() ? { baseRef: params.baseRef.trim() } : {}),
      config: params.config,
    })).worktreePath;
  // includeIf.onbranch and worktree-local settings can differ from the root.
  if (!wtExists) await assertGitIdentity(worktreePath);
  const baseRef = prevStatus?.baseRef ?? readTaskStatus(root, slug)?.baseRef ?? params.baseRef?.trim() ?? (await resolveDefaultBaseRef(root));

  const originCheck = await detectForeignDefaultBaseAncestry({ repoRoot: root, worktreePath, baseRef });
  if (originCheck.detected && originCheck.foreignCommitSha) {
    const foreignFiles = originCheck.foreignFiles ?? [];
    const originErr = new ForgeBaseOriginMismatchError(slug, baseRef, originCheck.defaultBaseRef, originCheck.foreignCommitSha, foreignFiles);
    appendForgeLog(`[origin-guard] ${originErr.message}`);
    updateTaskOverview(root, slug, {
      phase: 'VERIFY_FAILED',
      headSha: await runGit(worktreePath, ['rev-parse', 'HEAD']).catch(() => prevStatus?.headSha ?? null),
      verifiedSha: null,
      verifyPassed: false,
      lastExitReason: 'crash',
      lastLogPath: logRelPath,
      note: `起点不整合 (${originCheck.defaultBaseRef}:${originCheck.foreignCommitSha.slice(0, 8)} 混入): ${baseRef} から再作成が必要`,
    }, { event: { eventType: 'forge_failed', phase: 'VERIFY_FAILED', detail: `[origin-mismatch] ${originErr.message}` } });
    throw originErr;
  }

  if (params.config.environment?.workerProfile) {
    await ensureEnvironment(root, worktreePath, params.config.environment, params.config.environment.workerProfile, slug);
  }
  const headBeforeSpecSync = wtExists ? await runGit(worktreePath, ['rev-parse', 'HEAD']).catch(() => '') : '';
  const generated = specRel.startsWith('.crucible-runtime/');
  const wtSpec = path.join(worktreePath, generated ? workOrderSpecPath(worktreePath, slug) : specRel);
  const prevWtSpecBeforeSync = wtExists && fs.existsSync(wtSpec) ? fs.readFileSync(wtSpec, 'utf8') : undefined;
  fs.mkdirSync(path.dirname(wtSpec), { recursive: true });
  fs.copyFileSync(rootSpecPath, wtSpec);
  if (!generated && (await listDirtyPaths(worktreePath)).includes(specRel)) {
    await runGit(worktreePath, ['add', specRel]);
    if (await runGit(worktreePath, ['diff', '--cached', '--name-only', '--', specRel])) await runGit(worktreePath, ['commit', '--only', specRel, '-m', `chore(${slug}): sync specification`]);
  }
  recordSyncedTaskSpecHash(root, slug, specContent);

  const headAfterSpec = await runGit(worktreePath, ['rev-parse', 'HEAD']);
  let preSurgeonSha = headAfterSpec;
  const prevInitial = prevStatus?.initialHeadSha?.trim() ?? '';
  if (isResume && prevInitial) {
    const isAncestorOfHead = !prevInitial.startsWith('-')
      && await runGit(worktreePath, ['merge-base', '--is-ancestor', prevInitial, headAfterSpec]).then(() => true, () => false);
    const mergeBase = await runGit(worktreePath, ['merge-base', 'HEAD', baseRef]).catch(() => '');
    const includesMergeBase = isAncestorOfHead && (
      !mergeBase
      || await runGit(worktreePath, ['merge-base', '--is-ancestor', mergeBase, prevInitial]).then(() => true, () => false)
    );
    if (isAncestorOfHead && includesMergeBase) {
      preSurgeonSha = prevInitial;
    } else {
      preSurgeonSha = mergeBase || headAfterSpec;
      const reason = !isAncestorOfHead
        ? `is not an ancestor of HEAD (${headAfterSpec.slice(0, 12)})`
        : `predates merge-base ${mergeBase.slice(0, 12)} (${baseRef})`;
      appendForgeLog(`[resume] stale initialHeadSha ${prevInitial.slice(0, 12)} ${reason}; resynced baseline to ${preSurgeonSha.slice(0, 12)}`);
    }
  }
  let currentHeadSha = headAfterSpec;
  let resumeBlindFeedback: string | null = null;
  let resumeBlindTrialSha: string | null = null;
  if (isResume) {
    let prevTrial: TrialRecord | null = null;
    try {
      prevTrial = readTrialRecord(root, slug, params.config);
    } catch {
      prevTrial = null;
    }
    const candSha = prevTrial?.candidateCommitSha?.trim() ?? '';
    if (prevTrial && !prevTrial.canMerge && !prevTrial.mergedCommitSha && candSha && !candSha.startsWith('-')) {
      const exactMatch = candSha === headBeforeSpecSync || candSha === headAfterSpec;
      const isTaskAncestor = !exactMatch
        && Boolean(preSurgeonSha)
        && candSha !== preSurgeonSha
        && await runGit(worktreePath, ['merge-base', '--is-ancestor', candSha, headAfterSpec]).then(() => true, () => false)
        && await runGit(worktreePath, ['merge-base', '--is-ancestor', preSurgeonSha, candSha]).then(() => true, () => false);
      if (exactMatch || isTaskAncestor) {
        const fb = formatBlindFixFeedback(prevTrial, params.config.minBlockingSeverity);
        if (fb) {
          resumeBlindFeedback = fb;
          resumeBlindTrialSha = candSha;
          appendForgeLog(`[resume] injecting blocking blind review findings (candidate=${candSha.slice(0, 7)}, exact=${exactMatch}, chars=${fb.length})`);
          emitPhase(`resume with blind feedback (${candSha.slice(0, 7)})`);
        }
      }
    }
  }
  const hasNonVerifyExitReason = prevStatus?.lastExitReason !== undefined && prevStatus.lastExitReason !== 'verify_failed';
  let priorVerifyFailed = Boolean(
    prevStatus?.lastExitReason === 'verify_failed'
    || (!hasNonVerifyExitReason && (prevStatus?.phase === 'VERIFY_FAILED' || prevStatus?.verifyPassed === false)),
  );
  let priorVerifyFailedDetail = priorVerifyFailed
    ? `Prior task status recorded verify failure (phase=${prevStatus?.phase ?? 'unknown'}, exitReason=${prevStatus?.lastExitReason ?? 'unknown'})`
    : undefined;
  if (!priorVerifyFailed && fs.existsSync(getStateDbPath(root))) {
    try {
      const [latest] = withStateDb(root, db => db.listTaskEvents({
        slug, order: 'desc', limit: 1,
        eventTypes: ['verify_failed', 'status_delete', 'auto_accept_passed', 'accepted', 'discarded'],
      }), { readonly: true });
      if (latest?.eventType === 'verify_failed') {
        priorVerifyFailed = true;
        priorVerifyFailedDetail = latest.detail || 'Prior verify_failed event in active task lifecycle';
      }
    } catch { /* fail-safe: ignore state-db read errors */ }
  }

  const priorResumeCount = prevStatus?.resumeCount ?? 0;
  const prevVerifyFailureSummary = formatFailedVerifyDiagnostic(prevStatus?.verification);
  const forgeCfg = resolveForgeConfig(params.config);
  const scoutAvailable = !dedicated && !params.noScout
    && (Boolean(params.scoutFn) || (forgeCfg.scout.enabled && !params.surgeonFn && !params.surgeonRunners));
  // A diagnostic reset is useful only if a scout can actually supply a fresh diagnosis.
  const diagnosticScoutNeeded = Boolean(
    scoutAvailable && isResume
    && priorResumeCount >= 1
    && (Boolean(resumeBlindFeedback) || priorVerifyFailed || Boolean(prevVerifyFailureSummary)),
  );

  const initialRole: 'run' | 'run-resume' = isResume ? 'run-resume' : 'run';
  const prevConv = decodeSurgeonConversationId(prevStatus?.lastConversationId);
  const providerChangedOnResume = Boolean(isResume && prevConv && prevConv.provider !== target.provider);
  const revisedOrder = pinnedOrder && prevWtSpecBeforeSync !== specContent;
  const shouldReusePrevConversation = !dedicated && !revisedOrder && shouldReuseResumeConversation({
    isResume,
    prevProvider: prevConv?.provider,
    targetProvider: target.provider,
    lastExitReason: prevStatus?.lastExitReason,
    forceFreshSession: diagnosticScoutNeeded,
  });
  const resetPrevConversationOnResume = Boolean(isResume && prevConv && !shouldReusePrevConversation);
  let verifyAttempts = prevStatus?.verifyAttempts ?? 0, lastConvId: string | null = resetPrevConversationOnResume ? null : (prevStatus?.lastConversationId ?? null);

  const consumeResumeBudgetOrTrip = (reasonLabel: string, headSha: string, persistImmediately = true): void => {
    if (resumeCount >= maxResumes) {
      const breakerMsg = `forge-resume circuit breaker tripped for "${slug}": resumeCount=${resumeCount} >= maxResumes=${maxResumes} (${reasonLabel}). See ${logRelPath}`;
      appendForgeLog(`[breaker] ${breakerMsg}`);
      updateTaskOverview(root, slug, {
        phase: 'VERIFY_FAILED', headSha, verifiedSha: null, verifyPassed: false, verifyAttempts,
        lastConversationId: lastConvId, initialHeadSha: preSurgeonSha, resumeCount, lastExitReason: 'breaker', lastLogPath: logRelPath,
        note: `Breaker発動 (${resumeCount}/${maxResumes}): ${oneLine(reasonLabel, 38)}`,
      }, { event: { eventType: 'forge_breaker', phase: 'VERIFY_FAILED', detail: breakerMsg } });
      throw new ForgeCircuitBreakerError(slug, resumeCount, maxResumes);
    }
    resumeCount += 1;
    appendForgeLog(`[resume] resumeCount=${resumeCount}/${maxResumes} (${reasonLabel})`);
    if (persistImmediately) {
      updateTaskOverview(root, slug, {
        phase: 'WORKER_RUNNING', headSha, verifiedSha: null, verifyPassed: null, verifyAttempts,
        ...(lastConvId !== null || resetPrevConversationOnResume ? { lastConversationId: lastConvId } : {}), initialHeadSha: preSurgeonSha,
        resumeCount, lastLogPath: logRelPath, note: `Surgeon 再開準備 (${resumeCount}/${maxResumes})`,
      }, { refreshOverview: false, event: false });
    }
  };

  if (isResume) consumeResumeBudgetOrTrip('resumed forge task', currentHeadSha, false);
  if (providerChangedOnResume && prevConv) {
    appendForgeLog(`[resume] provider switched (${prevConv.provider} -> ${target.provider}); starting fresh ${target.provider} session and re-injecting Context Pack`);
    emitPhase(`provider switched on resume (${prevConv.provider} -> ${target.provider}) -> fresh session`);
  } else if (revisedOrder && resetPrevConversationOnResume) {
    appendForgeLog('[resume] WorkOrder changed; starting fresh session with current scope');
  } else if (diagnosticScoutNeeded && resetPrevConversationOnResume) {
    appendForgeLog(`[resume] repeated rejection (resumeCount=${priorResumeCount}); resetting Surgeon conversation for zero-bias diagnostic recovery`);
    emitPhase(`repeated rejection -> fresh session with diagnostic scout`);
  } else if (resetPrevConversationOnResume) {
    appendForgeLog(`[resume] previous attempt exited with ${prevStatus?.lastExitReason}; starting fresh ${target.provider} session and re-injecting Context Pack`);
    emitPhase(`previous attempt exited with ${prevStatus?.lastExitReason} -> fresh session`);
  }
  registerTaskWorkerPid(root, slug, process.pid);
  const launchStopped = (error: unknown) => error instanceof ForgeLaunchStoppedError || error instanceof RefreshLaunchBaseline
    || (params.signal?.aborted && error === params.signal.reason);
  try {
  updateTaskOverview(root, slug, {
    phase: 'WORKER_RUNNING', headSha: currentHeadSha, verifiedSha: null, verifyPassed: null, verifyAttempts,
    ...(lastConvId !== null || resetPrevConversationOnResume ? { lastConversationId: lastConvId } : {}), initialHeadSha: preSurgeonSha,
    resumeCount, lastLogPath: logRelPath, note: isResume ? `Surgeon 再開中 (${specRel})` : `Surgeon 実装中 (${specRel})`,
  });

  const handoffForResume = isResume ? readBoundedHandoff(DEFAULT_HANDOFF_MAX_CHARS) : '';
  const locConstraint = params.config.maxProductionLines > 0 ? `Keep total production LOC <= ${params.config.maxProductionLines}. ` : '';
  const { contract: taskContract, contractHash } = buildTaskContract({
    slug,
    baseRef,
    specMarkdown: specContent,
    config: params.config,
  });
  appendForgeLog(`[contract] contractHash=${contractHash.slice(0, 12)} verifyConfigHash=${taskContract.verifyConfigHash.slice(0, 12)} scoped=${taskContract.hasExplicitTargetScope}`);
  let resumeContractChanged = false, resumeContractChangeDetail: string | undefined;
  if (isResume) {
    const prevHash = prevStatus?.verification?.contractHash;
    if (prevHash && prevHash !== contractHash) {
      resumeContractChanged = true;
      resumeContractChangeDetail = `contractHash changed (${prevHash.slice(0, 12)} -> ${contractHash.slice(0, 12)})`;
    } else {
      const normSpecRel = specRel.replace(/\\/g, '/');
      let baselineSpecMarkdown = prevStatus?.initialHeadSha
        ? await runGitRaw(worktreePath, ['show', `${prevStatus.initialHeadSha}:${normSpecRel}`]).catch(() => undefined)
        : undefined;
      if (baselineSpecMarkdown === undefined) baselineSpecMarkdown = prevWtSpecBeforeSync;
      if (baselineSpecMarkdown !== undefined) {
        const prevContract = buildTaskContract({ slug, baseRef, specMarkdown: baselineSpecMarkdown, config: params.config });
        if (prevContract.contractHash !== contractHash) {
          resumeContractChanged = true;
          resumeContractChangeDetail = `Specification contract changed across resume (${prevContract.contractHash.slice(0, 12)} -> ${contractHash.slice(0, 12)})`;
        }
      }
    }
  }
  let contextPackContractChanged = false;
  if (isResume) {
    const prevSpecContractHash = prevWtSpecBeforeSync !== undefined
      ? buildTaskContract({ slug, baseRef, specMarkdown: prevWtSpecBeforeSync, config: params.config }).contractHash
      : undefined;
    const prevVerifiedContractHash = prevStatus?.verification?.contractHash;
    const changedPrevHash = prevSpecContractHash && prevSpecContractHash !== contractHash
      ? prevSpecContractHash
      : prevVerifiedContractHash && prevVerifiedContractHash !== contractHash
        ? prevVerifiedContractHash
        : undefined;
    if (changedPrevHash) {
      contextPackContractChanged = true;
      if (!resumeContractChangeDetail) {
        resumeContractChangeDetail = `Contract changed across resume (${changedPrevHash.slice(0, 12)} -> ${contractHash.slice(0, 12)})`;
      }
    }
  }
  const e2eEvidenceGlobs = params.config.e2e && params.config.e2e.enabled !== false && params.config.e2e.evidenceGlobs?.length
    ? params.config.e2e.evidenceGlobs.map((g) => expandE2eSlugTemplate(g, slug))
    : [];
  const protectedE2ePaths = resolveForgeProtectedGlobs(root, worktreePath, params.config, paths);
  const ontologyCfg = resolveOntologyConfig(params.config.rules);
  let workOrderVisuals: ReturnType<typeof resolveWorkOrderVisualAttachments> = null;
  try {
    workOrderVisuals = resolveWorkOrderVisualAttachments(root, slug);
  } catch (err: unknown) {
    appendForgeLog(`[visual-attachments] failed to resolve WorkOrder attachments: ${oneLine(err instanceof Error ? err.message : String(err), 200)}`);
    throw err;
  }
  const workerViews = workOrderVisuals && params.config.inspector?.capturePresets?.some(p => p.review)
    ? selectWorkerReviewViews(params.config, withStateDb(root, db => db.getWorkOrder(slug), { readonly: true }))
    : [];
  const approvedTargets = workerViews.length
    ? (await import('../../verification/visual/review-capture.js')).resolveReviewTargets(root, worktreePath, workerViews)
    : [];
  const stagedWorkOrderVisuals = workOrderVisuals
    ? await stageWorkOrderAttachmentsInWorktree(worktreePath, slug, workOrderVisuals.revision, [...workOrderVisuals.attachments, ...approvedTargets])
    : [];
  if (workOrderVisuals && stagedWorkOrderVisuals.length > 0) {
    appendForgeLog(`[visual-attachments] staged ${stagedWorkOrderVisuals.length} image(s) for ${slug} v${workOrderVisuals.revision} baseline=${workOrderVisuals.baselineHash.slice(0, 12)}`);
  }
  const visualRefBlock = workOrderVisuals && stagedWorkOrderVisuals.length > 0
    ? [
        `## WorkOrder Visual Reference Attachments (v${workOrderVisuals.revision}, baseline=\`${workOrderVisuals.baselineHash}\`)`,
        target.provider === 'codex'
          ? 'These verified raster images are attached via `-i` in the exact order below (and staged read-only at the worktree paths listed). Inspect every image before implementing:'
          : 'Inspect EVERY staged visual reference image below before implementing (do NOT modify or commit these staged files):',
        ...(workerViews.length ? ['Compare WorkOrder inputs with the approved TARGET images. Review will render the named candidate views independently.'] : []),
        ...stagedWorkOrderVisuals.map((v, i) => {
          const view = workerViews[i - workOrderVisuals.attachments.length];
          const role = view ? `TARGET for candidate view \`${view.output}\`` : 'WorkOrder INPUT';
          return `- #${v.order} ${role} \`${v.attachmentId}\` (${v.mediaType}, ${v.sizeBytes}B, sha256=\`${v.sha256}\`): \`${v.stagedRelPath}\``;
        }),
      ].join('\n')
    : '';
  const effortLocked = Boolean(params.model || params.effort || specHints.effort);
  const resolveTurnModel = (failures: number, reviewRejected = false): WorkerEscalationResult =>
    resolveWorkerEscalatedModel({
      provider: target.provider,
      baseModel: target.model,
      baseEffort: target.effort,
      consecutiveFailures: failures,
      reviewRejected,
      locked: effortLocked,
    });
  let effortExcludedFailures = prevStatus?.effortExcludedFailures ?? 0;
  const effortFailures = () => Math.max(0, verifyAttempts - effortExcludedFailures);
  const recordFailure = (exclude?: string) => {
    verifyAttempts += 1;
    if (exclude) {
      effortExcludedFailures += 1;
      appendForgeLog(`[effort] excluded=${exclude} attempts=${verifyAttempts} failures=${effortFailures()}`);
    }
  };
  const initialModel = resolveTurnModel(effortFailures(), Boolean(resumeBlindFeedback));
  const escalatedScoutNeeded =
    isResume
    && (initialModel.toEffort === 'high' || initialModel.toEffort === 'xhigh')
    && !fs.existsSync(path.join(root, getForgeScoutRelPath(slug)));
  const adaptiveSkippedScout =
    !params.noScout
    && forgeCfg.scout.enabled
    && forgeCfg.scout.adaptive === true
    && !params.scoutFn
    && target.complexity !== 'complex'
    && !escalatedScoutNeeded
    && !diagnosticScoutNeeded;
  if (!isResume && adaptiveSkippedScout) {
    appendForgeLog(`[scout] skipped (adaptive: complexity=${target.complexity})`);
  }
  const shouldRunScout =
    scoutAvailable && !adaptiveSkippedScout && (!isResume || escalatedScoutNeeded || diagnosticScoutNeeded);
  let scoutResult: RunForgeScoutResult | null = null;
  if (shouldRunScout) {
    emitPhase(diagnosticScoutNeeded ? `diagnostic scout investigating (${specRel})` : `scout investigating (${specRel})`);
    const diagnosticContext: ScoutDiagnosticContext | undefined = diagnosticScoutNeeded
      ? {
          reason: resumeBlindFeedback
            ? 'Repeated blind review rejection'
            : 'Repeated verification failure',
          ...(resumeBlindFeedback ? { reviewFeedback: resumeBlindFeedback } : {}),
          ...(prevVerifyFailureSummary ? { verificationFailure: prevVerifyFailureSummary } : {}),
          attemptNumber: priorResumeCount + 1,
        }
      : undefined;
    try {
      scoutResult = await runForgeScout({
        repoRoot: root,
        worktreePath,
        slug,
        feature,
        specRelPath: specRel,
        specContent,
        config: params.config,
        timeoutMs: forgeCfg.scout.timeoutMs,
        ...(params.scoutFn ? { scoutFn: params.scoutFn } : {}),
        ...(diagnosticContext ? { diagnosticContext } : {}),
        env,
      });
      appendForgeLog(`[scout] targetFiles=${scoutResult.brief.targetFiles.length} allCreateOnly=${scoutResult.allCreateOnly} durationMs=${scoutResult.durationMs} brief=${scoutResult.briefRelPath}`);
      emitPhase(`scout done (${scoutResult.brief.targetFiles.length} target file(s), ${Math.round(scoutResult.durationMs / 1000)}s)`);
    } catch (scoutErr: unknown) {
      appendForgeLog(`[scout] failed (falling back to standard worker flow): ${oneLine(scoutErr instanceof Error ? scoutErr.message : String(scoutErr), 200)}`);
      emitPhase('scout failed -> falling back to standard worker flow');
      scoutResult = null;
    }
  }
  const effectiveContextConfig = scoutResult
    ? {
        ...(params.config.context ?? {}),
        maxPromptTokens: Math.min(params.config.context?.maxPromptTokens ?? forgeCfg.scout.maxContextPackTokens, forgeCfg.scout.maxContextPackTokens),
        budgetTokens: Math.min(params.config.context?.budgetTokens ?? Math.ceil(forgeCfg.scout.maxContextPackTokens * 1.15), Math.ceil(forgeCfg.scout.maxContextPackTokens * 1.15)),
      }
    : params.config.context;
  const skipContextForCreateOnlyScout = Boolean(scoutResult?.allCreateOnly);
  const packSpec = scoutResult && specRel === `.crucible-runtime/work-orders/${params.slug}.md`
    ? scoutContextSpec(specContent, scoutResult.brief.targetFiles) : specContent;
  const inferFocus = shouldInferWorkOrderFocus({
    adaptiveSkippedScout, generatedOrder: specRel === `.crucible-runtime/work-orders/${slug}.md`,
    spec: specContent, isResume, revisedOrder: Boolean(revisedOrder),
    contractChanged: contextPackContractChanged, reuseConversation: shouldReusePrevConversation,
  });
  const contextPackRes = await prepareForgeContextPack({
    inferFocus,
    worktreePath,
    specMarkdown: packSpec,
    specPath: wtSpec,
    complexity: target.complexity,
    ...(effectiveContextConfig ? { config: effectiveContextConfig } : {}),
    ...(dedicated || params.noContextPack || skipContextForCreateOnlyScout ? { disabled: true } : {}),
    isResume,
    hasResumeConversationId: shouldReusePrevConversation,
    contractChanged: contextPackContractChanged,
  }, appendForgeLog, params.signal);
  const contextPackSummaryLine = formatContextPackSummaryLine(contextPackRes.summary);
  if (packSpec !== specContent) {
    appendForgeLog(`[context-focus] scout: ${contextPackRes.summary.focusApplied ? 'applied' : 'not applied'}`);
  } else if (inferFocus) {
    const { ordinaryPromptTokens, promptTokens } = contextPackRes.summary;
    appendForgeLog(ordinaryPromptTokens === undefined ? '[context-focus] adaptive: not applied'
      : `[context-focus] adaptive: applied, estimated pack tokens ${ordinaryPromptTokens} -> ${promptTokens}`);
  }
  appendForgeLog(`[context-pack] ${contextPackSummaryLine} (${contextPackRes.summary.durationMs}ms)`);
  if (contextPackRes.markdown) emitPhase(`context-pack: ${contextPackSummaryLine}`);
  const promptSpec = compactWorkerScope(specContent);
  const writeGuardConstraint = !params.noWriteGuard && params.config.writeGuard?.mode !== 'off'
    ? formatWriteGuardPromptConstraint({
        specMarkdown: specContent,
        ...(promptSpec.listedRules ? { displayedScope: promptSpec.listedRules } : {}),
        specPath: wtSpec,
        ...(params.config.writeGuard ? { config: params.config.writeGuard } : {}),
      })
    : null;
  const harness = inspectWorkspaceHarness(root, params.config);
  let parsedSpecCache: ReturnType<typeof parseSpecForPlan> | null = null;
  const getParsedSpec = (): ReturnType<typeof parseSpecForPlan> => (parsedSpecCache ??= parseSpecForPlan(specContent, wtSpec));
  const skippedHarnessLayers: string[] = [];

  let crucibleGuidanceRes: ReturnType<typeof buildCrucibleGuidancePromptBlock> = null;
  try {
    crucibleGuidanceRes = buildCrucibleGuidancePromptBlock(root, { fallback: 'compact' });
  } catch {
    crucibleGuidanceRes = null;
  }

  if (!harness.hasRubrics && !params.config.e2e?.criteria) {
    skippedHarnessLayers.push('rubrics');
  }
  let ontologyPromptRes: ReturnType<typeof buildOntologyPromptBlock> = null;
  if (ontologyCfg.autoInjectRun && harness.hasOntology) {
    try {
      const parsedSpec = getParsedSpec();
      const specTargetPaths = [...parsedSpec.allowedFiles, ...parsedSpec.allowedGlobs];
      if (specTargetPaths.length > 0) {
        ontologyPromptRes = buildOntologyPromptBlock({
          repoRoot: root,
          paths: specTargetPaths,
          ...(params.config.rules ? { config: params.config.rules } : {}),
          ...(params.config.e2e?.criteria ? { rubricConfig: params.config.e2e.criteria } : {}),
        });
      }
    } catch {
      ontologyPromptRes = null;
    }
  } else {
    skippedHarnessLayers.push(!ontologyCfg.autoInjectRun ? 'ontology:off' : 'ontology');
  }
  if (ontologyPromptRes) {
    const ontologyLine = `[ontology] auto-bound ${ontologyPromptRes.domainIds.join(', ')} (inv=${ontologyPromptRes.invariantCount}, chk=${ontologyPromptRes.checkCount}, concepts=${ontologyPromptRes.conceptCount}, metrics=${ontologyPromptRes.metricCount})`;
    appendForgeLog(ontologyLine);
    emitPhase(ontologyLine);
  }
  let knowledgePromptRes: ForgeKnowledgeContextBlock | null = null;
  let knowledgeLookupRes: ForgeKnowledgeLookupResult | null = null;
  let knowledgeScopedSubsystems: string[] = [];
  let knowledgeLookupRan = false;
  if (params.noKnowledge) {
    skippedHarnessLayers.push('knowledge:off');
  } else if (!harness.hasKnowledge) {
    skippedHarnessLayers.push('knowledge');
    if (!harness.hasConfiguredSubsystems && !harness.hasOntology) {
      skippedHarnessLayers.push('subsystems');
    }
  } else {
    knowledgeLookupRan = true;
    try {
      const parsedSpec = getParsedSpec();
      const specTargetPaths = [...parsedSpec.allowedFiles, ...parsedSpec.allowedGlobs];
      const specSubsystem = extractSpecSubsystem(specContent);
      if (
        harness.hasConfiguredSubsystems ||
        harness.hasOntology ||
        Boolean(params.config.cost?.artifacts?.length) ||
        Boolean(specSubsystem)
      ) {
        knowledgeScopedSubsystems = resolveTargetSubsystems({
          config: params.config,
          ...(specSubsystem ? { explicitSubsystem: specSubsystem } : {}),
          targetPaths: specTargetPaths,
        });
      } else {
        skippedHarnessLayers.push('subsystems');
      }
      knowledgeLookupRes = resolveForgeKnowledgeContext({
        repoRoot: root,
        specContent,
        specPath: wtSpec,
        ...(specTargetPaths.length > 0 ? { targetPaths: specTargetPaths } : {}),
        feature,
        ...(specSubsystem ? { subsystem: specSubsystem } : {}),
        ...(knowledgeScopedSubsystems.length > 0 ? { subsystems: knowledgeScopedSubsystems } : {}),
      });
      knowledgePromptRes = knowledgeLookupRes.block;
    } catch {
      knowledgePromptRes = null;
      knowledgeLookupRes = null;
      knowledgeScopedSubsystems = [];
    }
  }
  if (knowledgeLookupRan) {
    appendForgeLog(`[knowledge-telemetry] ${JSON.stringify({
      cards: knowledgePromptRes?.injectedCards ?? [],
      skippedStale: knowledgeLookupRes?.skippedStale ?? 0,
      skippedDeprecated: knowledgeLookupRes?.skippedDeprecated ?? 0,
      skippedAuto: knowledgeLookupRes?.skippedAuto ?? 0,
      targetPathCount: knowledgeLookupRes?.targetPathCount ?? 0,
    })}`);
  }
  if (knowledgePromptRes) {
    const subsystemNote = knowledgePromptRes.scopedSubsystems?.length
      ? `, subsystems=${knowledgePromptRes.scopedSubsystems.join(',')}`
      : '';
    const knowledgeLine = `[knowledge] injected ${knowledgePromptRes.hitCount} card(s): ${knowledgePromptRes.cardIds.join(', ')} (${knowledgePromptRes.charCount} chars, skippedStale=${knowledgePromptRes.skippedStale}, skippedAuto=${knowledgePromptRes.skippedAuto}${subsystemNote})`;
    appendForgeLog(knowledgeLine);
    emitPhase(knowledgeLine);
  } else if (!params.noKnowledge && (knowledgeScopedSubsystems.length > 0 || (knowledgeLookupRes?.skippedAuto ?? 0) > 0)) {
    const skipParts: string[] = [];
    if (knowledgeLookupRes?.skippedAuto) skipParts.push(`skippedAuto=${knowledgeLookupRes.skippedAuto}`);
    if (knowledgeScopedSubsystems.length > 0) skipParts.push(`subsystems=${knowledgeScopedSubsystems.join(',')}`);
    appendForgeLog(`[knowledge] skipped (no relevant cards; ${skipParts.join(', ')})`);
  }
  if (!harness.e2eEnabled) {
    skippedHarnessLayers.push('e2e');
  }
  appendForgeLog(`[harness] active=[${harness.activeLayers.join(', ') || 'none'}] short-circuited=[${skippedHarnessLayers.join(', ') || 'none'}]`);

  const twoLayerTestGuardrails = buildSpecTwoLayerTestGuardrails(specContent);
  const buildSurgeonGuardrails = (budgetMs: number): string[] => {
    const budgetMinutes = Math.round(budgetMs / 60_000);
    return [
      'If domain write restrictions prevent all required edits, make no changes and begin your final summary with WRITE_SCOPE_BLOCKED followed by the missing logical responsibility.',
      `You are the Chief Surgeon working inside isolated Git Worktree: ${worktreePath}.`,
      `Implement \`${specRel}\` and deterministic automated tests completely.`,
      `${locConstraint}Do NOT modify \`${specRel}\`, \`${OVERVIEW_FILE_NAME}\`, or \`${paths.trialsDir}/\`.`,
      ...((() => {
        const defaultNames = new Set(['build', 'typecheck', 'test']);
        const cmds = params.config.verifyCommands ?? [];
        const hasCustomVerify = cmds.some((c) => !defaultNames.has(c.name));
        if (hasCustomVerify) {
          const fastNames = cmds.filter((c) => c.tier !== 'full').map((c) => c.name).slice(0, 8).join(', ') || 'configured steps';
          return [
            `Verification efficiency: while iterating, run ONLY targeted checks/unit tests for the exact files you modified. Do NOT run full workspace builds, full domain/repository test suites, or \`crucible verify\` before returning — \`forge\` automatically runs the configured verification pipeline (${fastNames}) as soon as you return.`,
          ];
        }
        return [
          'Verification efficiency: while iterating, run ONLY the specific Vitest test file(s) you created or modified (e.g. `npx vitest run tests/<file>.test.ts`). Do NOT run `npm run build`, `tsc`, `npm run typecheck`, full `npm test`, or `crucible verify` before returning — `forge` runs parallel build, typecheck, and scoped unit tests automatically as soon as you return.',
        ];
      })()),
      'Concise Plan: when the specification already specifies target files and implementation details, keep your plan compact (files, symbols, diff strategy, verification commands) and do NOT copy full code listings into the plan.',
      'Minimal-Anchor Edits: in `edit_file`, include only the minimal unique surrounding anchor lines in `Target` and `Replacement`; do NOT reproduce unchanged surrounding functions or whole files.',
      SURGEON_CONCISE_TESTS_GUARDRAIL,
      SURGEON_VISUAL_BATCH_GUARDRAIL,
      'Checkpoint: if verification fails twice or exploration stalls (~400-500 steps) without convergence, stop iterating and return your intermediate findings with a continue-vs-discard recommendation.',
      `Time Budget: Surgeon timeout is ${budgetMinutes} min (${budgetMs}ms). Work incrementally, keep edits minimal, and leave clean progress if approaching the budget.`,
      ...twoLayerTestGuardrails,
      ...(e2eEvidenceGlobs.length > 0 ? [`E2E Evidence: when implementing E2E verification or tests, write or capture verification artifacts matching ${e2eEvidenceGlobs.join(', ')}.`] : []),
      ...(protectedE2ePaths.length > 0 ? [`Protected Expectation Paths: Do NOT modify or delete protected expectation paths: ${protectedE2ePaths.join(', ')}.`] : []),
      ...(writeGuardConstraint ? [writeGuardConstraint] : []),
    ];
  };

  const instructionLines = [
    ...(isResume ? [
      ...(resumeBlindFeedback ? [
        `RESUME NOTICE (BLIND REVIEW BLOCKED): Previous blind review blocked acceptance on commit ${resumeBlindTrialSha!.slice(0, 7)}. Fix every blocking finding listed under \`## Blocking Blind Review Findings\` below cleanly without weakening tests or exceeding Target Scope. Inspect \`git status\` and \`git diff\`, keep already-working edits, and apply only the needed fixes and targeted regression tests.`,
        '',
        '## Blocking Blind Review Findings',
        resumeBlindFeedback,
      ] : [
        `RESUME NOTICE: This worktree has existing work from an interrupted/failed attempt. Inspect \`git status\` and \`git diff\` first, keep completed edits, and finish only the remaining requirements without redoing finished files.`,
        ...(prevVerifyFailureSummary ? ['', '## Previous Verification Failure', prevVerifyFailureSummary] : []),
      ]),
      ...(contextPackContractChanged ? [`CONTRACT CHANGED (${resumeContractChangeDetail ?? 'specification or verification contract updated'}): Inspect the refreshed specification and re-injected Auto Context Pack carefully before editing.`] : []),
      ...(handoffForResume ? [HANDOFF_BASELINE_GUIDANCE, '', '## Previous Checkpoint Handoff', handoffForResume] : []),
      '',
    ] : []),
    ...buildSurgeonGuardrails(surgeonTimeoutMs),
    '',
    `## Specification (${specRel})`,
    promptSpec.markdown.trim(),
  ];
  const supportingLines = [
    ...(scoutResult ? ['', scoutResult.markdown] : []),
    ...(visualRefBlock ? ['', visualRefBlock] : []),
    ...(!shouldReusePrevConversation && crucibleGuidanceRes ? ['', crucibleGuidanceRes.markdown] : []),
    ...(ontologyPromptRes ? ['', ontologyPromptRes.markdown] : []),
    ...(knowledgePromptRes ? ['', knowledgePromptRes.markdown] : []),
  ];
  const { prompt: initialPrompt, telemetry: initialContextPackTelemetry } = composeForgeInput(
    instructionLines, supportingLines, contextPackRes.markdown, contextPackRes.summary,
  );

  const sanitizeAndCommit = async (commitMsg: string): Promise<string[]> => {
    const { restoredGovernance, restoredProtected } = await sanitizeAndCommitSurgeonChanges(
      worktreePath, preSurgeonSha, specRel, commitMsg, paths, protectedE2ePaths, headAfterSpec,
    );
    if (restoredProtected.length > 0) {
      appendForgeLog(`[forge] restored protected expectation path(s): ${restoredProtected.join(', ')}`);
    }
    if (restoredGovernance.length > 0) {
      appendForgeLog(`[forge] restored protected governance path(s): ${restoredGovernance.join(', ')}`);
    }
    return [...new Set([...restoredGovernance, ...restoredProtected])].sort();
  };

  const hasCommittedSurgeonChanges = async (): Promise<boolean> => {
    const diffOut = await runGit(worktreePath, ['-c', 'core.quotepath=false', 'diff', '--name-only', `${preSurgeonSha}..HEAD`]).catch(() => '');
    const normSpec = specRel.replace(/\\/g, '/');
    return diffOut
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/\\/g, '/'))
      .some((p) => Boolean(p) && p !== normSpec);
  };

  const assertCommittedSurgeonChanges = async (restoredPaths: string[], zeroEditMsg: string): Promise<void> => {
    const hasCommitted = await hasCommittedSurgeonChanges();
    if (!hasCommitted) {
      if (restoredPaths.length > 0) {
        appendForgeLog(`[forge] all surgeon edits targeted protected path(s) and were reverted: ${restoredPaths.join(', ')}`);
        emitPhase(`protected paths only reverted: ${oneLine(restoredPaths.join(', '), 80)}`);
        throw new ForgeProtectedPathsOnlyError(slug, restoredPaths);
      }
      if (/^\s*WRITE_SCOPE_BLOCKED\b/i.test(res.summary)) throw new ForgeWriteScopeError(slug);
      throw new ForgeNoChangesError(zeroEditMsg);
    }
    if (restoredPaths.length === 0) return;
    const parsedSpec = getParsedSpec();
    const normScope = (raw: string): string => raw.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
    const cmpPath = (raw: string): string => (process.platform === 'win32' ? normScope(raw).toLowerCase() : normScope(raw));
    const allowedFilesSet = new Set(parsedSpec.allowedFiles.map(cmpPath).filter(Boolean));
    const allowedGlobRegexes = parsedSpec.allowedGlobs.map((g) => {
      const re = globToRegExp(normScope(g));
      return process.platform === 'win32' ? new RegExp(re.source, 'i') : re;
    });
    const conflictingPaths = restoredPaths
      .map(normScope)
      .filter((p) => Boolean(p) && (allowedFilesSet.has(cmpPath(p)) || allowedGlobRegexes.some((re) => re.test(p))));
    if (conflictingPaths.length > 0) {
      appendForgeLog(`[forge] protected path(s) in Target Scope were reverted: ${conflictingPaths.join(', ')}`);
      emitPhase(`protected Target Scope path(s) reverted: ${oneLine(conflictingPaths.join(', '), 80)}`);
      throw new ForgeProtectedTargetScopeError(slug, conflictingPaths, restoredPaths);
    }
  };

  let runJpy = 0, runTokens = 0;
  const trackUsage = (model: string, usage?: TokenUsage): void => {
    if (!usage) return;
    runJpy += computeUsageCostUsd(model, usage, params.config) * (params.config.cost?.usdToJpy ?? DEFAULT_USD_TO_JPY);
    runTokens += usage.inputTokens + usage.cachedInputTokens + (usage.cacheCreationTokens ?? 0) + usage.outputTokens;
  };
  const toVerifyStepDurations = (vr?: VerificationResult): { verifyDurationMs: number; verifySteps: VerifyStepDurationEntry[] } | undefined => {
    if (!vr?.steps?.length) return undefined;
    const verifySteps: VerifyStepDurationEntry[] = vr.steps.map((s) => ({
      step: s.step,
      durationMs: Number.isFinite(s.durationMs) && s.durationMs >= 0 ? Math.round(s.durationMs) : 0,
      passed: Boolean(s.passed),
      ...(s.skipped === true ? { skipped: true } : {}),
    }));
    const verifyDurationMs = verifySteps.reduce((sum, s) => sum + s.durationMs, 0);
    return { verifyDurationMs, verifySteps };
  };
  const encodeConv = (rawId: string | null | undefined): string | null => encodeSurgeonConversationId(target.provider, rawId);
  const recordSurgeon = (role: SurgeonRole, surgeonRes: SurgeonResult, durationMs?: number, exitReason?: ForgeExitReason, verificationRes?: VerificationResult, contextPack?: ContextPackTelemetryEntry): UsageLedgerEntry | undefined => {
    if (!surgeonRes.usage) return undefined;
    const model = surgeonRes.usage.modelBreakdown?.[0]?.model ?? target.model;
    const verifyTelemetry = toVerifyStepDurations(verificationRes);
    const usageRole: UsageRole = role === 'forge-blind-fix' ? 'run-fix' : role;
    const entry = recordUsageEntry(root, {
      slug, feature, role: usageRole, provider: target.provider, model, complexity: target.complexity, rework: role !== 'run', usage: surgeonRes.usage, env,
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(verifyTelemetry ?? {}),
      ...(exitReason ? { exitReason } : {}),
      ...(contextPack ? { contextPack } : {}),
    }, params.config);
    trackUsage(model, surgeonRes.usage);
    return entry;
  };

  let handledErr: unknown, checkpointedErr: unknown, currentRole: SurgeonRole = initialRole;
  let lastTurnDurationMs = 0, lastTurnRecentTools: string[] = [];
  let pendingUsageEntryId: string | undefined;
  const finalizePendingUsage = (exitReason: ForgeExitReason, verificationRes?: VerificationResult): void => {
    const entryId = pendingUsageEntryId;
    if (!entryId) return;
    pendingUsageEntryId = undefined;
    const verifyTelemetry = toVerifyStepDurations(verificationRes);
    updateUsageEntry(root, entryId, { exitReason, ...(verifyTelemetry ?? {}) }, params.config);
  };
  const recordErrUsageOnce = (role: SurgeonRole, err: unknown, durationMs: number, contextPack?: ContextPackTelemetryEntry) => {
    const obj = (typeof err === 'object' && err !== null ? err : {}) as { isTimeout?: unknown; conversationId?: unknown; usage?: TokenUsage };
    const msg = err instanceof Error ? err.message : String(err);
    const exitReason = classifyForgeExitReason(err);
    const rawConvId = typeof obj.conversationId === 'string' && obj.conversationId.trim() ? obj.conversationId.trim() : null;
    const convId = encodeConv(rawConvId);
    if (convId) lastConvId = convId;
    if (err !== handledErr) {
      handledErr = err;
      if (obj.usage) recordSurgeon(role, { summary: 'interrupted', filesTouched: [], conversationId: rawConvId, usage: obj.usage }, durationMs, exitReason, undefined, contextPack);
    }
    return { msg, convId, exitReason, isTimeout: exitReason === 'timeout' };
  };

  interface TurnPhaseMarks {
    turnStartMs: number;
    firstEventMs: number | null;
    planEndMs: number | null;
    firstCheckMs: number | null;
  }
  let lastTurnPhaseMarks: TurnPhaseMarks | null = null;
  const invokeSurgeonTurn = async (req: Omit<SurgeonRequest, 'onProgress'>, activeLabel: string): Promise<SurgeonResult> => {
    const phaseMarks: TurnPhaseMarks = { turnStartMs: Date.now(), firstEventMs: null, planEndMs: null, firstCheckMs: null };
    lastTurnPhaseMarks = phaseMarks;
    const seenToolSteps = new Map<number, 'running' | 'done' | 'error'>();
    const recentTools: string[] = [];
    const pushRecentTool = (label: string): void => {
      const idx = recentTools.indexOf(label);
      if (idx !== -1) recentTools.splice(idx, 1);
      recentTools.push(label);
      if (recentTools.length > 15) recentTools.shift();
    };
    const probeToolLog: string[] = [];
    const probeStepIndices = new Map<number, number>();
    const activeRunningTools = new Map<number, { toolName: string; detail?: string }>();
    let lastUnnamedRunningTool: { toolName: string; detail?: string } | null = null;
    const pushProbeTool = (label: string, stepIndex?: number): void => {
      if (stepIndex !== undefined) {
        const existingIdx = probeStepIndices.get(stepIndex);
        if (existingIdx !== undefined) {
          probeToolLog[existingIdx] = label;
          return;
        }
        probeStepIndices.set(stepIndex, probeToolLog.length);
      }
      probeToolLog.push(label);
      if (probeToolLog.length > 20) {
        probeToolLog.shift();
        for (const [k, idx] of probeStepIndices) {
          if (idx === 0) probeStepIndices.delete(k);
          else probeStepIndices.set(k, idx - 1);
        }
      }
    };
    const isTestOrBuildRunning = (): boolean => {
      for (const active of activeRunningTools.values()) {
        if (isTestOrBuildToolCall(active.toolName, active.detail)) return true;
      }
      return Boolean(lastUnnamedRunningTool && isTestOrBuildToolCall(lastUnnamedRunningTool.toolName, lastUnnamedRunningTool.detail));
    };
    let lastUnnamedSig = '', lastActivity = '', lastEventAt = Date.now(), lastToolActivityAt = Date.now(), lastStatusWriteAt = 0, surgeonActive = false;
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    const buildStatusNote = (now: number, extraNote?: string): string =>
      oneLine(`${activeLabel} (${formatElapsedMmSs(now - startedMs)}${extraNote ? `; ${extraNote}` : ''}${lastActivity ? `: ${lastActivity}` : ''})`, 68);
    const maybeRefreshStatus = (now: number, refreshOverview = true, forceOverview = false, extraNote?: string): void => {
      if (!surgeonActive) return;
      if (refreshOverview && !forceOverview && now - lastStatusWriteAt < statusThrottleMs) return;
      if (refreshOverview) lastStatusWriteAt = now;
      try {
        updateTaskOverview(root, slug, {
          phase: 'WORKER_RUNNING', headSha: currentHeadSha, verifyPassed: null, verifyAttempts,
          ...(lastConvId !== null || resetPrevConversationOnResume ? { lastConversationId: lastConvId } : {}), initialHeadSha: preSurgeonSha,
          resumeCount, lastLogPath: logRelPath, note: buildStatusNote(now, extraNote),
        }, { ...(refreshOverview ? {} : { refreshOverview: false }), event: false });
      } catch { /* ignore non-fatal progress refresh */ }
    };
    const handleEvent = (event: SurgeonProgressEvent): void => {
      const now = Date.now();
      if (phaseMarks.firstEventMs === null) phaseMarks.firstEventMs = now;
      lastEventAt = now;
      lastToolActivityAt = now;
      if (event.kind === 'init') {
        const encoded = encodeConv(event.conversationId);
        if (encoded) {
          lastConvId = encoded;
          maybeRefreshStatus(now, false);
        }
        return;
      }
      if (event.kind === 'result') {
        activeRunningTools.clear();
        lastUnnamedRunningTool = null;
        const encoded = encodeConv(event.conversationId);
        if (encoded) lastConvId = encoded;
        return;
      }
      const toolName = event.toolName || 'tool', state = event.state ?? 'running', suffix = event.detail ? `: ${event.detail}` : '';
      const normToolLower = toolName.trim().toLowerCase();
      if (phaseMarks.planEndMs === null && (normToolLower === 'exit_plan_mode' || normToolLower === 'write_file' || normToolLower === 'edit_file')) {
        phaseMarks.planEndMs = now;
      } else if (phaseMarks.planEndMs !== null && phaseMarks.firstCheckMs === null && isTestOrBuildToolCall(toolName, event.detail)) {
        phaseMarks.firstCheckMs = now;
      }
      const label = state === 'error' ? `${toolName} (error)${suffix}` : `${toolName}${suffix}`;
      lastActivity = label;
      if (event.stepIndex !== undefined) {
        if (state === 'running') {
          activeRunningTools.set(event.stepIndex, { toolName, ...(event.detail ? { detail: event.detail } : {}) });
        } else {
          activeRunningTools.delete(event.stepIndex);
        }
        const prev = seenToolSteps.get(event.stepIndex);
        if (state === 'error') {
          pushProbeTool(label, event.stepIndex);
          if (prev !== 'error') { seenToolSteps.set(event.stepIndex, 'error'); pushRecentTool(label); emitVerbose(label); }
        } else if (state === 'done') {
          if (prev === undefined || prev === 'running') pushProbeTool(label, event.stepIndex);
          if (prev === undefined) { pushRecentTool(label); emitVerbose(label); }
          seenToolSteps.set(event.stepIndex, 'done');
        } else if (prev === undefined) {
          seenToolSteps.set(event.stepIndex, 'running');
          pushProbeTool(label, event.stepIndex);
          pushRecentTool(label);
          emitVerbose(label);
        }
      } else {
        if (state === 'running') {
          lastUnnamedRunningTool = { toolName, ...(event.detail ? { detail: event.detail } : {}) };
        } else {
          lastUnnamedRunningTool = null;
        }
        const sig = state === 'error' ? `error|${toolName}|${event.detail ?? ''}` : `${toolName}|${event.detail ?? ''}`;
        if (state === 'error') {
          pushProbeTool(label);
        } else if (sig !== lastUnnamedSig) {
          pushProbeTool(label);
        }
        if (sig !== lastUnnamedSig) { lastUnnamedSig = sig; pushRecentTool(label); emitVerbose(label); }
      }
      maybeRefreshStatus(now, true);
    };
    surgeonActive = true;
    if (heartbeatIntervalMs > 0) {
      const pollMs = Math.max(5, Math.min(heartbeatIntervalMs, Math.ceil(heartbeatIntervalMs / 2)));
      heartbeatTimer = setInterval(() => {
        if (!surgeonActive) return;
        const now = Date.now();
        if (now - lastEventAt < heartbeatIntervalMs) return;
        lastEventAt = now;
        emitVerbose(`working... (${lastActivity ? `last: ${lastActivity}` : 'thinking'})`);
        maybeRefreshStatus(now, true);
      }, pollMs);
      heartbeatTimer.unref();
    }
    const hardTimeoutMs = adaptiveTimeout.enabled && adaptiveTimeout.hardTimeoutMs !== undefined
      ? adaptiveTimeout.hardTimeoutMs
      : undefined;
    const onSoftTimeout = adaptiveTimeout.enabled
      ? createAdaptiveTimeoutProbe({
          worktreePath: req.worktreePath,
          config: params.config,
          provider: target.provider,
          adaptiveConfig: adaptiveTimeout,
          getLastToolActivityAt: () => lastToolActivityAt,
          getRecentTools: () => probeToolLog,
          getIsTestOrBuildRunning: isTestOrBuildRunning,
          getConversationId: () => decodeSurgeonConversationId(lastConvId)?.sessionId ?? null,
          getLastActivity: () => lastActivity || undefined,
          ...(params.runners ? { runners: params.runners } : {}),
          env,
          onDecision: (outcome: TimeoutProbeOutcome) => {
            const snap = outcome.snapshot;
            const actionLabel = outcome.decision.action === 'extend' ? `EXTEND(+${outcome.decision.extendMs}ms)` : 'STOP';
            const detail = `stage=${outcome.stage} verdict=${outcome.deterministicVerdict} decision=${actionLabel} ext=${snap.extensionCount}/${snap.maxExtensions} silenceMs=${snap.silenceMs} dirty=${snap.dirtyFileCount} diffLines=${snap.diffStatLines} steps=${snap.completedStepCount}/${snap.inProgressStepCount} reason=${oneLine(outcome.reason, 160)}`;
            appendForgeLog(`[timeout-probe] ${detail}`);
            emitPhase(`timeout probe: ${actionLabel} (${oneLine(outcome.reason, 80)})`);
            try {
              recordTaskEvent(root, {
                slug,
                eventType: 'forge_timeout_probe',
                phase: 'WORKER_RUNNING',
                detail,
              });
            } catch { /* fail-safe task event */ }
            if (outcome.decision.action === 'extend' && surgeonActive) {
              const extLabel = snap.maxExtensions > 0 ? `延長${snap.extensionCount + 1}/${snap.maxExtensions}` : `延長${snap.extensionCount + 1}`;
              maybeRefreshStatus(Date.now(), true, true, extLabel);
            }
            if (outcome.llmUsage) {
              try {
                const llmModel = outcome.llmModel ?? target.model;
                recordUsageEntry(root, {
                  slug,
                  feature,
                  role: 'quick',
                  provider: outcome.llmProvider ?? target.provider,
                  model: llmModel,
                  complexity: target.complexity,
                  rework: false,
                  usage: outcome.llmUsage,
                  env,
                }, params.config);
                trackUsage(llmModel, outcome.llmUsage);
              } catch { /* fail-safe usage recording */ }
            }
          },
        })
      : undefined;
    try {
      if (dedicated) {
        if (stagedWorkOrderVisuals.length) throw new Error('Domain workers require text-only tasks.');
        appendForgeLog('[domain-worker] ' + dedicated.id + ' ' + currentRole);
        const failures = currentRole === 'run-fix'
          ? verification?.steps.filter(s => !s.passed).map(s => s.step) ?? []
          : [];
        return await dedicated.turn(req, currentRole, failures, assertLaunchCurrent);
      }
      return await surgeon({
        ...req,
        provider: target.provider,
        ...(codexHomeDir ? { codexHomeDir } : {}),
        ...(stagedWorkOrderVisuals.length > 0 ? { visualAttachments: stagedWorkOrderVisuals } : {}),
        ...(hardTimeoutMs !== undefined ? { hardTimeoutMs } : {}),
        ...(onSoftTimeout ? { onSoftTimeout } : {}),
        onProgress: handleEvent,
      });
    }
    finally {
      surgeonActive = false;
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      lastTurnRecentTools = [...recentTools];
    }
  };

  const executeSurgeonTurn = async (role: SurgeonRole, req: Omit<SurgeonRequest, 'onProgress'>, activeLabel: string,
    contextPack?: ContextPackTelemetryEntry, autoResume?: { rebuilt?: ContextPackSummary }): Promise<SurgeonResult> => {
    finalizePendingUsage('verify_failed');
    const stage = role === 'forge-blind-fix' ? 'run_review_fix' : role === 'run' ? 'run' : 'run_fix';
    const spanId = startExecutionSpanSafe(root, {
      workOrderId: slug,
      actor: 'A',
      stage,
      model: req.model,
      ...(role === 'run-fix' ? { handoff: 'forge_fix_requested' as const } : {}),
      detailSummary: activeLabel,
    });
    if (spanId && contextPack?.promptChars) {
      contextPack.inputSpanId = spanId;
      const { promptChars, promptTokens, focusOutcome, ordinaryPromptTokens, depSignatureTokens, mode, truncated } = contextPack;
      try {
        withStateDb(root, db => db.appendTaskEvent({
          slug, eventType: 'forge_input',
          detail: JSON.stringify({ spanId, role, autoResume: !!autoResume, promptChars, promptTokens,
            focusOutcome, ordinaryPromptTokens, depSignatureTokens, mode, truncated }),
        }), { busyTimeoutMs: 50 });
      } catch { /* Input measurements must not prevent a worker launch. */ }
    }
    // A reused pack costs input again, but its preparation ran only once.
    const measuredPack = autoResume ? autoResume.rebuilt : role === initialRole ? contextPackRes.summary : undefined;
    if (measuredPack && spanId) {
      recordCompletedSpanSafe(root, {
        workOrderId: slug,
        parentSpanId: spanId,
        actor: 'M',
        stage: 'context_pack',
        status: measuredPack.mode === 'error' ? 'FAILED' : 'PASSED',
        durationMs: Math.max(0, measuredPack.durationMs),
        detailSummary: measuredPack.mode === 'skipped'
          ? `skipped (${skipContextForCreateOnlyScout ? 'scout-create-only' : (measuredPack.skipReason ?? 'disabled')})`
          : `${measuredPack.includedFiles} files, ${measuredPack.promptTokens} tok`,
      });
    }
    const recordTurnPhaseSubSpans = (turnEndMs: number, status: 'PASSED' | 'FAILED'): void => {
      if (!spanId || !lastTurnPhaseMarks) return;
      const pm = lastTurnPhaseMarks;
      const pushPhase = (subStage: 'agy_boot' | 'investigate_plan' | 'implement_edit' | 'self_check', startMs: number, endMs: number, detail: string): void => {
        const dur = Math.round(endMs - startMs);
        if (dur <= 0) return;
        recordCompletedSpanSafe(root, {
          workOrderId: slug,
          parentSpanId: spanId,
          actor: 'A',
          stage: subStage,
          status,
          durationMs: dur,
          startedAt: new Date(startMs).toISOString(),
          endedAt: new Date(endMs).toISOString(),
          model: req.model,
          detailSummary: detail,
        });
      };
      if (pm.firstEventMs !== null) {
        pushPhase('agy_boot', pm.turnStartMs, pm.firstEventMs, 'CLI startup / first event');
        if (pm.planEndMs !== null) {
          pushPhase('investigate_plan', pm.firstEventMs, pm.planEndMs, 'explore & plan');
          const implEnd = pm.firstCheckMs ?? turnEndMs;
          pushPhase('implement_edit', pm.planEndMs, implEnd, 'edits');
        } else {
          const implEnd = pm.firstCheckMs ?? turnEndMs;
          pushPhase('implement_edit', pm.firstEventMs, implEnd, 'edits (no plan boundary)');
        }
        if (pm.firstCheckMs !== null) {
          pushPhase('self_check', pm.firstCheckMs, turnEndMs, 'worker checks & wrap-up');
        }
      }
    };
    const turnStart = Date.now();
    try {
      const turnRes = await invokeSurgeonTurn(req, activeLabel);
      const turnEnd = Date.now();
      const durationMs = Math.max(0, turnEnd - turnStart);
      lastTurnDurationMs = durationMs;
      recordTurnPhaseSubSpans(turnEnd, 'PASSED');
      const encodedConv = encodeConv(turnRes.conversationId);
      if (encodedConv) lastConvId = encodedConv;
      appendForgeLog(`[surgeon] role=${role} finished durationMs=${durationMs} conv=${encodedConv ?? lastConvId ?? 'none'}`);
      if (turnRes.usage) {
        const persisted = recordSurgeon(role, turnRes, durationMs, undefined, undefined, contextPack);
        pendingUsageEntryId = persisted?.id;
      }
      const usedModel = turnRes.usage?.modelBreakdown?.[0]?.model ?? req.model;
      const metrics = computeSpanUsage(usedModel, turnRes.usage, params.config);
      finishExecutionSpanSafe(root, spanId, {
        status: 'PASSED',
        durationMs,
        inputTokens: metrics.inputTokens,
        cachedTokens: metrics.cachedTokens,
        outputTokens: metrics.outputTokens,
        costJpy: metrics.costJpy,
        model: usedModel,
        detailSummary: activeLabel,
      });
      return turnRes;
    } catch (turnErr: unknown) {
      const turnEnd = Date.now();
      const durationMs = Math.max(0, turnEnd - turnStart);
      lastTurnDurationMs = durationMs;
      recordTurnPhaseSubSpans(turnEnd, 'FAILED');
      const meta = recordErrUsageOnce(role, turnErr, durationMs, contextPack);
      const errObj = (typeof turnErr === 'object' && turnErr !== null ? turnErr : {}) as { usage?: TokenUsage };
      const metrics = computeSpanUsage(target.model, errObj.usage, params.config);
      const isPayloadFailure = isPayloadTooLargeErrorMessage(meta.msg);
      finishExecutionSpanSafe(root, spanId, {
        status: isPayloadFailure ? 'HALTED' : 'FAILED',
        durationMs,
        inputTokens: metrics.inputTokens,
        cachedTokens: metrics.cachedTokens,
        outputTokens: metrics.outputTokens,
        costJpy: metrics.costJpy,
        model: target.model,
        detailSummary: oneLine(meta.msg, 140),
      });
      appendForgeLog(`[surgeon] role=${role} error exitReason=${meta.exitReason} durationMs=${durationMs}: ${oneLine(meta.msg, 240)}`);
      throw turnErr;
    }
  };

  const checkpointWorktreeAfterFailure = async (err: unknown, exitReason: ForgeExitReason, durationMs: number, dirtyNonSpecPaths: string[]): Promise<void> => {
    if (err === checkpointedErr) return;
    checkpointedErr = err;
    if (exitReason !== 'timeout' && exitReason !== 'crash') return;
    try {
      if (dirtyNonSpecPaths.length > 0) {
        await sanitizeAndCommit(`wip(${slug}): checkpoint after surgeon ${exitReason}`);
      }
      const headSha = await runGit(worktreePath, ['rev-parse', 'HEAD']).catch(() => preSurgeonSha);
      const rawStat = dirtyNonSpecPaths.length > 0 || headSha !== preSurgeonSha
        ? await runGit(worktreePath, ['diff', '--stat', `${preSurgeonSha}..HEAD`]).catch(() => '')
        : '';
      const statLines = rawStat ? rawStat.split(/\r?\n/) : [];
      const boundedStat = statLines.length > 30 ? [...statLines.slice(0, 29), `... (${statLines.length - 29} more lines)`].join('\n') : rawStat;
      let existingHandoff = '';
      try {
        if (fs.existsSync(handoffAbsPath)) existingHandoff = fs.readFileSync(handoffAbsPath, 'utf8');
      } catch { /* fail-safe handoff read */ }
      const previousPlan = existingHandoff ? extractPreviousHandoffPlan(existingHandoff) : null;
      const errObj = (typeof err === 'object' && err !== null ? err : {}) as { conversationId?: unknown; stdout?: unknown };
      const errConvId = typeof errObj.conversationId === 'string' && errObj.conversationId.trim() ? errObj.conversationId.trim() : null;
      const rawConvId = errConvId ?? decodeSurgeonConversationId(lastConvId)?.sessionId ?? null;
      const errStdout = typeof errObj.stdout === 'string' ? errObj.stdout : undefined;
      let semantic: SemanticHandoffSummary = { source: 'none' };
      try {
        semantic = extractSemanticHandoff({
          provider: target.provider,
          ...(rawConvId ? { conversationId: rawConvId } : {}),
          ...(errStdout ? { stdout: errStdout } : {}),
          env,
        });
      } catch { /* fail-safe semantic extraction */ }
      const ts = new Date().toISOString();
      const handoffMd = formatForgeHandoffMarkdown({
        slug,
        timestamp: ts,
        exitReason,
        durationMs,
        resumeCount,
        headSha,
        dirtyFilesCount: dirtyNonSpecPaths.length,
        diffStat: boundedStat,
        recentTools: lastTurnRecentTools,
        semantic,
        previousPlan,
        maxChars: DEFAULT_HANDOFF_MAX_CHARS,
      });
      fs.mkdirSync(path.dirname(handoffAbsPath), { recursive: true });
      fs.writeFileSync(handoffAbsPath, handoffMd, 'utf8');
      const planTag = semantic.plan ? 'plan=captured' : previousPlan ? 'plan=carried-over' : 'plan=none';
      appendForgeLog(`[checkpoint] dirty=${dirtyNonSpecPaths.length} head=${headSha.slice(0, 7)} semantic=${semantic.source} ${planTag} handoff=${handoffRelPath}`);
      recordTaskEvent(root, {
        slug, eventType: 'forge_checkpoint', phase: 'WORKER_RUNNING',
        detail: `WIP checkpoint after ${exitReason} (${dirtyNonSpecPaths.length} file(s), head=${headSha.slice(0, 7)}, semantic=${semantic.source}, ${planTag}, handoff=${handoffRelPath}, log=${logRelPath})`,
      });
    } catch (cpErr: unknown) {
      appendForgeLog(`[checkpoint] failed: ${oneLine(cpErr instanceof Error ? cpErr.message : String(cpErr), 160)}`);
    }
  };

  let pmVerifyHold = false;
  let noChange: TrialRecord['noChange'];
  const runFullVerify = async () => {
    const verifyTier = noChange ? 'full' : resolveForgeConfig(params.config).verifyTier;
    const [changedFiles, deletedFiles] = await Promise.all([
      listWorktreeChangedFiles(worktreePath, baseRef),
      listWorktreeDeletedFiles(worktreePath, baseRef),
    ]);
    const promotedFullSteps = verifyTier === 'fast'
      ? resolvePromotedFullVerifySteps({
          config: params.config,
          changedFiles,
          ...(prevStatus?.verification?.steps ? { prevVerificationSteps: prevStatus.verification.steps } : {}),
        })
      : [];
    const missedPromotedStep = promotedFullSteps.length > 0 && Boolean(
      prevStatus?.verification?.steps?.some((s) => s.skipped && promotedFullSteps.includes(s.step)),
    );
    if (
      !noChange && !params.noEvalCache &&
      prevStatus?.verifiedSha &&
      prevStatus.verifyPassed === true &&
      prevStatus.verification?.passed === true &&
      prevStatus.verification.gateReceipt
    ) {
      const [curHeadSha, curBaseSha, curDirty] = await Promise.all([
        runGit(worktreePath, ['rev-parse', 'HEAD']).catch(() => ''),
        runGit(root, ['rev-parse', baseRef]).catch(() => baseRef),
        listDirtyPaths(worktreePath).catch(() => ['__dirty__']),
      ]);
      const rec = prevStatus.verification.gateReceipt;
      const writeGuardMode: WriteGuardMode = params.config.writeGuard?.mode ?? 'scoped-strict';
      const wantWriteGuard = !params.noWriteGuard && writeGuardMode !== 'off';
      if (
        curHeadSha &&
        curDirty.length === 0 &&
        prevStatus.verifiedSha === curHeadSha &&
        rec.candidateSha === curHeadSha &&
        rec.baseSha === curBaseSha &&
        rec.contractHash === contractHash &&
        rec.verifyConfigHash === taskContract.verifyConfigHash &&
        rec.surfaceHash === computeVerificationSurfaceHash(worktreePath) &&
        rec.writeGuardEnabled === wantWriteGuard &&
        !(verifyTier === 'full' && hasFastTierSkippedStep(prevStatus.verification.steps)) &&
        !missedPromotedStep
      ) {
        appendForgeLog(`[verify] cache-hit: reused verified result for ${curHeadSha.slice(0, 7)}`);
        emitPhase(`verify cache-hit (${curHeadSha.slice(0, 7)})`);
        return prevStatus.verification;
      }
    }
    const verifyStart = Date.now();
    const verifySpanId = startExecutionSpanSafe(root, {
      workOrderId: slug,
      actor: 'M',
      stage: 'verify_unit',
      handoff: 'forge_verify_requested',
      detailSummary: `verify (${verifyTier})`,
    });
    emitPhase(`verify (${verifyTier})`);
    if (promotedFullSteps.length > 0) {
      appendForgeLog(`[verify] promoted full step(s) into fast tier: ${promotedFullSteps.join(', ')}`);
    }
    let vr: VerificationResult;
    try {
      const governanceGuard = {
        ...buildWorktreeGovernanceGuard(root, worktreePath, slug, params.config, { expectedSpecContent: specContent }),
        ...(deletedFiles.length > 0 ? { deletedFiles } : {}),
      };
      vr = await verifyWorkspace(worktreePath, withE2eEvidenceWriteGuardConfig(params.config, slug), {
        environmentOwner: { root, slug },
        tier: verifyTier,
        ...(promotedFullSteps.length > 0 ? { promoteFullSteps: promotedFullSteps } : {}),
        changedFiles,
        ...(noChange ? { scopeChangedFiles: noChange.files } : {}),
        baseRef,
        specPath: wtSpec,
        specMarkdown: specContent,
        governanceGuard,
        ...(params.noWriteGuard ? { disableWriteGuard: true } : {}),
        withStepLock: (lockGroup, fn, lockOpts) => withVerifyLock(root, fn, {
          observation: { slug, spanId: verifySpanId },
          lockGroup,
          worktreePath,
          ...(lockOpts?.lockScope ? { lockScope: lockOpts.lockScope } : {}),
          ...(lockOpts?.maxConcurrency ?? params.config.verifyLockLimits?.[lockGroup]
            ? { maxConcurrency: lockOpts?.maxConcurrency ?? params.config.verifyLockLimits?.[lockGroup]! }
            : {}),
          timeoutMs: Math.max(params.config.evaluatorTimeoutMs * 2, 300_000),
          env,
          onWait: () => emitPhase(lockGroup === 'default'
            ? 'verify queued (waiting for repo verify lock)'
            : `verify queued (waiting for repo verify lock: ${lockGroup})`),
        }),
      });
    } catch (err: unknown) {
      finishExecutionSpanSafe(root, verifySpanId, {
        status: 'FAILED',
        durationMs: Math.max(0, Date.now() - verifyStart),
        detailSummary: oneLine(err instanceof Error ? err.message : String(err), 160),
      });
      throw err;
    }
    if (noChange && vr.passed && !vr.steps.some(s => !s.skipped && (params.config.verifyCommands?.length
      ? params.config.verifyCommands.some(c => c.name === s.step) : /test/i.test(s.step)))) {
      vr = { ...vr, passed: false, steps: [...vr.steps, { step: 'no-change-verification', passed: false, durationMs: 0,
        detail: 'No verification command ran for the inspected files.' }] };
    }
    const executedSteps = vr.steps.filter((s) => !s.skipped);
    const failedSteps = executedSteps.filter((s) => !s.passed);
    const stepSummary = failedSteps.length > 0
      ? `failed: ${failedSteps.map((s) => s.step).join(', ')}`
      : executedSteps.length > 0
        ? executedSteps.map((s) => s.step).join(', ')
        : `verify (${verifyTier})`;
    finishExecutionSpanSafe(root, verifySpanId, {
      status: vr.passed ? 'PASSED' : 'FAILED',
      durationMs: Math.max(0, Date.now() - verifyStart),
      detailSummary: stepSummary,
    });
    for (const s of vr.steps) {
      appendForgeLog(`[verify] step=${s.step} passed=${s.passed} durationMs=${s.durationMs} detail=${oneLine(s.detail, 400)}`);
      if (!s.skipped) {
        recordCompletedSpanSafe(root, {
          workOrderId: slug,
          actor: 'M',
          stage: /integration/i.test(s.step) ? 'verify_integration' : 'verify_unit',
          ...(verifySpanId ? { parentSpanId: verifySpanId } : {}),
          status: s.passed ? 'PASSED' : 'FAILED',
          durationMs: s.durationMs,
          detailSummary: s.step,
        });
      }
    }
    if (pinnedOrder && verifySpanId && !failedSteps.some(s => s.step === 'spec-write-guard')) {
      pmVerifyHold = observeExecutionProgress(root, { id: verifySpanId, workOrderId: slug, at: new Date().toISOString(),
        stage: 'verify', outcome: vr.passed ? 'pass' : 'fail', summary: stepSummary,
        achieved: executedSteps.filter(s => s.passed).map(s => s.step) }, pinnedOrder.revision);
    }
    return vr;
  };
  const isPolicyViolation = (vr: VerificationResult): boolean =>
    vr.steps.some((s) => !s.passed && s.step === 'spec-write-guard');

  let res: SurgeonResult, verification: VerificationResult, e2eResult: E2eVerificationRunResult | null = null;
  const verificationExclusion = () => isPolicyViolation(verification) ? 'write-policy'
    : e2eResult?.deterministicStatus === 'unavailable' ? 'e2e-unavailable' : undefined;
  const createE2eExecutor = (changedFiles: readonly string[]) => {
    let ontologyHash = '';
    let ontologyMetricTargets: MetricTarget[] = [];
    let ontologyExtraChecks: E2eCheckItem[] = [];
    if (harness.hasOntology && changedFiles.length > 0) {
      try {
        const ontRes = resolveOntologyForPaths({
          repoRoot: root,
          paths: changedFiles,
          ...(params.config.rules ? { config: params.config.rules } : {}),
          ...(params.config.e2e?.criteria ? { rubricConfig: params.config.e2e.criteria } : {}),
        });
        ontologyHash = ontRes.ontologyHash;
        ontologyMetricTargets = ontRes.metricTargets;
        if (ontologyCfg.autoInjectE2e && ontRes.checks.length > 0) {
          const observableChecks = filterE2eObservableOntologyChecks(ontRes.checks);
          if (observableChecks.length > 0) {
            let specChecks: E2eCheckItem[] = [];
            try {
              specChecks = resolveSpecE2eChecks({
                repoRoot: root,
                specContent,
                ...(params.config.e2e?.criteria ? { config: params.config.e2e.criteria } : {}),
              });
            } catch {
              specChecks = [];
            }
            const specIds = new Set(specChecks.map((c) => c.id));
            const maxChecksPerTask = resolveRubricConfig(params.config.e2e?.criteria).maxChecksPerTask;
            const remainingBudget = Math.max(0, maxChecksPerTask - specChecks.length);
            ontologyExtraChecks = observableChecks.filter((c) => !specIds.has(c.id)).slice(0, remainingBudget);
            if (ontologyExtraChecks.length > 0) {
              appendForgeLog(`[ontology] auto-bound ${ontologyExtraChecks.length} E2E check(s) from [${ontRes.matchedDocuments.map((d) => d.id).join(', ')}]`);
            }
          }
        }
      } catch {
        ontologyHash = '';
        ontologyMetricTargets = [];
        ontologyExtraChecks = [];
      }
    }
    const explicitMultimodalOptIn = /^(?:1|true)$/i.test((env['CRUCIBLE_E2E_MULTIMODAL'] ?? '').trim());
    const runE2eMultimodal = Boolean(params.e2eEvaluatorFn) || explicitMultimodalOptIn;
    return async (e2eAttempt: number): Promise<E2eVerificationRunResult> => {
      emitPhase('e2e (verify)');
      const e2eSpanId = startExecutionSpanSafe(root, {
        workOrderId: slug,
        actor: 'M',
        stage: 'e2e',
        detailSummary: `e2e attempt ${e2eAttempt + 1}`,
      });
      const e2eStart = Date.now();
      let e2eRes: E2eVerificationRunResult;
      try {
        const diffHash = await computeWorktreeDiffHash(worktreePath, baseRef);
        e2eRes = await runE2eVerification({
          repoRoot: root, worktreePath, slug, specContent, config: params.config,
          layer1Steps: verification.steps,
          ...(ontologyExtraChecks.length > 0 ? { extraChecks: ontologyExtraChecks } : {}),
          ...(diffHash ? { diffHash } : {}),
          ...(ontologyHash ? { ontologyHash } : {}),
          ...(ontologyMetricTargets.length > 0 ? { metricTargets: ontologyMetricTargets } : {}),
          ...(params.noEvalCache ? { noCache: true } : {}),
          multimodalReview: runE2eMultimodal,
          ...(params.e2eEvaluatorFn ? { evaluatorFn: params.e2eEvaluatorFn } : {}), env,
        });
      } catch (e2eErr: unknown) {
        finishExecutionSpanSafe(root, e2eSpanId, {
          status: 'FAILED',
          durationMs: Math.max(0, Date.now() - e2eStart),
          detailSummary: oneLine(e2eErr instanceof Error ? e2eErr.message : String(e2eErr), 140),
        });
        throw e2eErr;
      }
      const e2eMetrics = computeSpanUsage(e2eRes.evaluatorModel, e2eRes.usage, params.config);
      finishExecutionSpanSafe(root, e2eSpanId, {
        status: e2eRes.passed ? 'PASSED' : 'FAILED',
        durationMs: Math.max(0, Date.now() - e2eStart),
        inputTokens: e2eMetrics.inputTokens,
        cachedTokens: e2eMetrics.cachedTokens,
        outputTokens: e2eMetrics.outputTokens,
        costJpy: e2eMetrics.costJpy,
        model: e2eRes.evaluatorModel ?? null,
        detailSummary: e2eRes.deterministicStatus ?? (e2eRes.passed ? 'pass' : 'fail'),
      });
      const e2eTelemetry = e2eRes.multimodalReviewRan === false
        ? `mode=deterministic status=${e2eRes.deterministicStatus ?? (e2eRes.passed ? 'pass' : 'fail')} evidence=${e2eRes.evidenceFiles.length}`
        : `tier=${e2eRes.routingTier ?? 'unknown'} media=${e2eRes.attachedMediaCount ?? 0}(${e2eRes.attachedMediaBytes ?? 0}B)`;
      for (const s of e2eRes.steps) appendForgeLog(`[e2e] step=${s.step} passed=${s.passed} durationMs=${s.durationMs} ${e2eTelemetry} detail=${oneLine(s.detail, 400)}`);
      if (e2eRes.usage && e2eRes.evaluatorProvider && e2eRes.evaluatorModel) {
        recordUsageEntry(root, {
          slug, feature, role: 'e2e-eval', provider: e2eRes.evaluatorProvider, model: e2eRes.evaluatorModel,
          complexity: target.complexity, rework: e2eAttempt > 0, usage: e2eRes.usage, env,
        }, params.config);
        trackUsage(e2eRes.evaluatorModel, e2eRes.usage);
      }
      return e2eRes;
    };
  };
  const assertLaunchCurrent = (initial = false) => {
    params.signal?.throwIfAborted();
    if (!pinnedOrder) return;
    const pinned = pinnedOrder;
    const current = withStateDb(root, db => {
      const order = db.getWorkOrder(slug);
      const stop = order && launchStopReason(db, order);
      if (stop) throw stop;
      if (initial && !isResume && !shouldRunScout && refreshRevision === undefined
          && order?.revision === pinned.revision && order.baselineHash !== pinned.baselineHash
          && pinned.markdown === specContent && fs.readFileSync(rootSpecPath, 'utf8') === specContent
          && fs.readFileSync(wtSpec, 'utf8') === specContent
          && renderWorkOrderSpec({ ...order, baselineHash: pinned.baselineHash }, db.listProductRulings()) === specContent) {
        appendForgeLog('[launch] refreshing changed evaluation baseline before first worker turn');
        throw new RefreshLaunchBaseline(order.revision);
      }
      return order;
    }, { readonly: true });
    if (current?.revision !== pinnedOrder.revision || current.baselineHash !== pinnedOrder.baselineHash
        || pinnedOrder.markdown !== specContent || fs.readFileSync(rootSpecPath, 'utf8') !== specContent
        || fs.readFileSync(wtSpec, 'utf8') !== specContent) {
      throw new ForgeStaleOrderError(`Stale WorkOrder for "${slug}" before worker launch. Retry with the current revision.`);
    }
  };
  try {
    try {
      if (initialModel.escalated) {
        appendForgeLog(`[effort-escalate] ${initialModel.fromEffort} -> ${initialModel.toEffort} (failures=${effortFailures()}, reviewRejected=${Boolean(resumeBlindFeedback)}, role=${initialRole})`);
        emitPhase(`effort escalated: ${initialModel.fromEffort} -> ${initialModel.toEffort} (${initialRole})`);
      }
      assertLaunchCurrent(true);
      emitPhase(isResume ? `surgeon resuming (${specRel})` : `surgeon implementing (${specRel})`);
      if (params.onProgress) assertLaunchCurrent(true);
      res = await executeSurgeonTurn(initialRole, { worktreePath, model: initialModel.model, effort: initialModel.effort, prompt: initialPrompt, ...(scoutResult && target.provider === 'agy' ? { mode: 'accept-edits' as const } : {}), ...(shouldReusePrevConversation ? { resumeConversationId: prevConv!.sessionId } : {}), timeoutMs: surgeonTimeoutMs, env }, isResume ? 'Surgeon 再開中' : 'Surgeon 実装中', initialContextPackTelemetry);
    } catch (initErr: unknown) {
      if (launchStopped(initErr)) throw initErr;
      const meta = recordErrUsageOnce(initialRole, initErr, lastTurnDurationMs, initialContextPackTelemetry);
      const dirtyNonSpecPaths = (await listDirtyPaths(worktreePath).catch(() => [])).filter((p) => p !== specRel);
      await checkpointWorktreeAfterFailure(initErr, meta.exitReason, lastTurnDurationMs, dirtyNonSpecPaths);
      const turnChanged = (await runGit(worktreePath, ['diff', '--name-only', `${headAfterSpec}..HEAD`]).catch(() => '')).trim();
      if (!meta.isTimeout || maxFixes <= 0 || !turnChanged) {
        if (meta.isTimeout && maxFixes > 0 && !turnChanged) {
          appendForgeLog('[forge] skipping auto-resume: timeout occurred with no worktree edits');
          emitPhase('surgeon timeout with 0 edits -> stopping without auto-resume');
        }
        throw initErr;
      }
      currentHeadSha = await runGit(worktreePath, ['rev-parse', 'HEAD']).catch(() => preSurgeonSha);
      consumeResumeBudgetOrTrip('auto-resume after timeout', currentHeadSha);
      emitPhase('surgeon timeout -> resuming (forge-resume)');
      currentRole = 'run-resume';
      const autoResumeTimeoutMs = resolveAutoResumeTimeoutMs(surgeonTimeoutMs);
      const autoHandoff = readBoundedHandoff(DEFAULT_HANDOFF_MAX_CHARS);
      let autoContextPackMarkdown = contextPackRes.markdown;
      let autoResumeContextPackSummary: ContextPackSummary = contextPackRes.summary;
      if (!autoContextPackMarkdown && contextPackRes.summary.skipReason === 'resume-existing-conversation' && !params.noContextPack) {
        const rebuiltPack = await prepareForgeContextPack({
          worktreePath,
          specMarkdown: packSpec,
          specPath: wtSpec,
          complexity: target.complexity,
          ...(params.config.context ? { config: params.config.context } : {}),
          isResume: true,
          hasResumeConversationId: false,
        }, appendForgeLog, params.signal);
        const rebuiltLine = formatContextPackSummaryLine(rebuiltPack.summary);
        appendForgeLog(`[context-pack] rebuild for timeout auto-resume: ${rebuiltLine} (${rebuiltPack.summary.durationMs}ms)`);
        autoContextPackMarkdown = rebuiltPack.markdown;
        autoResumeContextPackSummary = rebuiltPack.summary;
      }
      const autoInput = composeForgeInput([
        'The previous Surgeon attempt timed out and left a WIP checkpoint commit in this worktree. Inspect `git status` and `git diff`, keep completed edits, finish only the remaining specification requirements and targeted tests without running the full test suite, and return the summary JSON.',
        ...(resumeBlindFeedback ? ['', '## Blocking Blind Review Findings', resumeBlindFeedback] : []),
        ...(autoHandoff ? [HANDOFF_BASELINE_GUIDANCE, '', '## Previous Checkpoint Handoff', autoHandoff] : []),
        '',
        ...buildSurgeonGuardrails(autoResumeTimeoutMs),
        '',
        `## Specification (${specRel})`,
        promptSpec.markdown.trim(),
      ], [
        ...(visualRefBlock ? ['', visualRefBlock] : []),
        ...(crucibleGuidanceRes ? ['', crucibleGuidanceRes.markdown] : []),
        ...(ontologyPromptRes ? ['', ontologyPromptRes.markdown] : []),
        ...(knowledgePromptRes ? ['', knowledgePromptRes.markdown] : []),
      ], autoContextPackMarkdown, autoResumeContextPackSummary);
      const autoResume = autoResumeContextPackSummary === contextPackRes.summary ? {} : { rebuilt: autoResumeContextPackSummary };
      const resumeModel = resolveTurnModel(effortFailures() + 1, Boolean(resumeBlindFeedback));
      if (resumeModel.escalated) {
        appendForgeLog(`[effort-escalate] ${resumeModel.fromEffort} -> ${resumeModel.toEffort} (failures=${effortFailures() + 1}, role=run-resume)`);
        emitPhase(`effort escalated: ${resumeModel.fromEffort} -> ${resumeModel.toEffort} (run-resume)`);
      }
      assertLaunchCurrent();
      res = await executeSurgeonTurn('run-resume', { worktreePath, model: resumeModel.model, effort: resumeModel.effort, prompt: autoInput.prompt, timeoutMs: autoResumeTimeoutMs, env }, 'タイムアウト自動再開中', autoInput.telemetry, autoResume);
    }
    const initialRestored = await sanitizeAndCommit(`feat(${slug}): implement specification`);
    if (res.outcome === 'BLOCKED') throw new ForgeWorkerBlockedError('Worker blocked: ' + res.rationale);
    if (res.outcome === 'NO_CHANGE_NEEDED') {
      assertLaunchCurrent();
      const files = res.inspectedFiles;
      if (!dedicated || !files?.length || !res.rationale?.trim() || res.filesTouched.length || initialRestored.length ||
          params.noWriteGuard || params.config.writeGuard?.mode === 'off' ||
          (await listDirtyPaths(worktreePath)).length ||
          (await runGit(worktreePath, ['-c', 'core.quotepath=false', 'diff', '--no-renames', '--name-only', baseRef + '...HEAD']))
            .split(/\r?\n/).some(p => p && p !== specRel) ||
          (await runGit(worktreePath, ['rev-parse', 'HEAD'])) !== headAfterSpec) {
        throw new ForgeNoChangesError('Invalid NO_CHANGE_NEEDED evidence or nonempty candidate');
      }
      noChange = { rationale: res.rationale, files };
      appendForgeLog('[no-change] ' + JSON.stringify(noChange));
      recordTaskEvent(root, { slug, eventType: 'no_change_requested', detail: JSON.stringify(noChange) });
    } else await assertCommittedSurgeonChanges(initialRestored, `Surgeon produced no committed changes beyond specification sync for "${slug}".`);

    verification = await runFullVerify();
    finalizePendingUsage(verification.passed ? 'completed' : 'verify_failed', verification);
    if (!verification.passed && isPolicyViolation(verification)) {
      appendForgeLog('[forge] policy violation detected (spec-write-guard); halting without forge-fix');
      emitPhase('policy violation (spec-write-guard) -> halting without forge-fix');
    } else {
      let lastFixRestored: string[] = [];
      for (let attempt = 1; !noChange && !verification.passed && !pmVerifyHold && attempt <= maxFixes; attempt += 1) {
        recordFailure();
        currentRole = 'run-fix';
        const failedDetail = verification.steps.filter((s) => !s.passed).map((s) => `[${s.step}] ${s.detail}`).join('\n');
        currentHeadSha = await runGit(worktreePath, ['rev-parse', 'HEAD']);
        updateTaskOverview(root, slug, {
          phase: 'WORKER_RUNNING', headSha: currentHeadSha, verifyPassed: false, verifyAttempts,
          lastConversationId: lastConvId, initialHeadSha: preSurgeonSha, resumeCount, lastLogPath: logRelPath,
          verification, note: `検証失敗・自動修正中 (${attempt}/${maxFixes})`,
        }, {
          event: {
            eventType: 'verify_failed',
            phase: 'VERIFY_FAILED',
            detail: `${failedDetail || 'Verification failed'} (attempt=${attempt}/${maxFixes}, log=${logRelPath})`,
          },
        });
        emitPhase(`verify failed -> forge-fix (${attempt}/${maxFixes})`);
        const fixModel = resolveTurnModel(effortFailures(), false);
        if (fixModel.escalated) {
          appendForgeLog(`[effort-escalate] ${fixModel.fromEffort} -> ${fixModel.toEffort} (failures=${effortFailures()}, role=run-fix)`);
          emitPhase(`effort escalated: ${fixModel.fromEffort} -> ${fixModel.toEffort} (run-fix)`);
        }
        res = await executeSurgeonTurn('run-fix', { worktreePath, model: fixModel.model, effort: fixModel.effort, prompt: `Verification failed on attempt ${attempt}. Fix only these failures cleanly:\n${failedDetail}`, ...(res.conversationId ? { resumeConversationId: res.conversationId } : {}), timeoutMs: surgeonTimeoutMs, env }, `自動修正中 (${attempt}/${maxFixes})`);
        lastFixRestored = await sanitizeAndCommit(`fix(${slug}): resolve verification failure`);
        verification = await runFullVerify();
        finalizePendingUsage(verification.passed ? 'completed' : 'verify_failed', verification);
        if (!verification.passed && isPolicyViolation(verification)) {
          appendForgeLog('[forge] policy violation detected (spec-write-guard); halting without forge-fix');
          emitPhase('policy violation (spec-write-guard) -> halting without forge-fix');
          break;
        }
      }
      if (!noChange) await assertCommittedSurgeonChanges(lastFixRestored, `Surgeon left no net committed changes after verification fixes for "${slug}".`);
    }

    if (verification.passed) {
      const changedFiles = noChange?.files ?? await listWorktreeChangedFiles(worktreePath, baseRef);
      if (shouldRunE2e(params.config, changedFiles, params.skipE2e)) {
        const executeE2eCheck = createE2eExecutor(changedFiles);

        e2eResult = await executeE2eCheck(0);
        const e2eMaxFixes = noChange ? 0 : params.config.e2e?.maxFixes ?? 1;
        let lastE2eFixRestored: string[] = [];
        for (let e2eAttempt = 1; !e2eResult.passed && e2eResult.deterministicStatus !== 'unavailable' && e2eAttempt <= e2eMaxFixes; e2eAttempt += 1) {
          recordFailure();
          currentRole = 'run-fix';
          const failureLines = [
            ...e2eResult.steps.filter((s) => !s.passed).map((s) => `[${s.step}] ${s.detail}`),
            ...e2eResult.blockingFindings.map((f) => `[L${f.severity}/${f.category}] ${f.evidencePath}: ${f.summary} -> ${f.action}`),
            ...(e2eResult.evalOutput?.missingScenarios.length ? [`Missing E2E scenarios: ${e2eResult.evalOutput.missingScenarios.join('; ')}`] : []),
            ...(e2eResult.reportRelPath ? [`E2E Report: ${e2eResult.reportRelPath}`] : []),
          ].join('\n');
          currentHeadSha = await runGit(worktreePath, ['rev-parse', 'HEAD']);
          updateTaskOverview(root, slug, {
            phase: 'WORKER_RUNNING', headSha: currentHeadSha, verifyPassed: false, verifyAttempts,
            lastConversationId: lastConvId, initialHeadSha: preSurgeonSha, resumeCount, lastLogPath: logRelPath,
            verification: { ...verification, passed: false, steps: [...verification.steps, ...e2eResult.steps] },
            note: `E2E失敗・自動修正中 (${e2eAttempt}/${e2eMaxFixes})`,
          }, {
            event: {
              eventType: 'verify_failed',
              phase: 'VERIFY_FAILED',
              detail: `${failureLines || 'E2E verification failed'} (e2eAttempt=${e2eAttempt}/${e2eMaxFixes}, log=${logRelPath})`,
            },
          });
          emitPhase(`e2e failed -> forge-e2e-fix (${e2eAttempt}/${e2eMaxFixes})`);
          const e2eFixModel = resolveTurnModel(effortFailures(), false);
          if (e2eFixModel.escalated) {
            appendForgeLog(`[effort-escalate] ${e2eFixModel.fromEffort} -> ${e2eFixModel.toEffort} (failures=${effortFailures()}, role=run-fix/e2e)`);
            emitPhase(`effort escalated: ${e2eFixModel.fromEffort} -> ${e2eFixModel.toEffort} (e2e-fix)`);
          }
          const preFixHeadSha = currentHeadSha;
          res = await executeSurgeonTurn(
            'run-fix',
            {
              worktreePath, model: e2eFixModel.model, effort: e2eFixModel.effort,
              prompt: `Layer 2 E2E verification failed on attempt ${e2eAttempt}. Fix only these E2E failures and ensure required E2E evidence is produced cleanly:\n${failureLines}`,
              ...(res.conversationId ? { resumeConversationId: res.conversationId } : {}),
              timeoutMs: surgeonTimeoutMs, env,
            },
            `E2E自動修正中 (${e2eAttempt}/${e2eMaxFixes})`,
          );
          lastE2eFixRestored = await sanitizeAndCommit(`fix(${slug}): resolve e2e verification failure`);
          const postFixHeadSha = await runGit(worktreePath, ['rev-parse', 'HEAD']);
          if (shouldSkipVerifyAfterFix(preFixHeadSha, postFixHeadSha, verification.passed)) {
            appendForgeLog(`[verify] skipped redundant runFullVerify() after forge-fix (HEAD unchanged: ${postFixHeadSha.slice(0, 7)})`);
            finalizePendingUsage('completed', verification);
          } else {
            verification = await runFullVerify();
            finalizePendingUsage(verification.passed ? 'completed' : 'verify_failed', verification);
            if (!verification.passed) {
              e2eResult = null;
              break;
            }
          }
          e2eResult = await executeE2eCheck(e2eAttempt);
        }
        if (e2eResult) {
          verification = {
            ...verification,
            passed: verification.passed && e2eResult.passed,
            steps: [...verification.steps, ...e2eResult.steps],
          };
        }
        if (!noChange) await assertCommittedSurgeonChanges(lastE2eFixRestored, `Surgeon left no net committed changes after E2E fixes for "${slug}".`);
      }

      if (verification.passed && specHasSemanticContractsSection(specContent)) {
        appendForgeLog('[semantic-contracts] routine forge gate retired; qualitative checklist routed to on-demand blind review');
      }
    }
  } catch (err: unknown) {
    if (err instanceof ForgeCircuitBreakerError || launchStopped(err)) throw err;
    if (err instanceof ForgeWorkerBlockedError) {
      appendForgeLog('[blocked] ' + oneLine(err.message, 4096));
      updateTaskOverview(root, slug, {
        phase: 'STARTED', headSha: headAfterSpec, verifiedSha: null, verifyPassed: null, verifyAttempts,
        initialHeadSha: preSurgeonSha, resumeCount, lastLogPath: logRelPath, note: err.message,
      }, { event: { eventType: 'worker_blocked', phase: 'STARTED', detail: err.message } });
      throw err;
    }
    const errExit = classifyForgeExitReason(err);
    finalizePendingUsage(errExit);
    recordFailure(effortExclusion(err, errExit));
    const { msg, exitReason } = recordErrUsageOnce(currentRole, err, lastTurnDurationMs);
    if (err !== checkpointedErr) {
      const dirtyNonSpecPaths = (await listDirtyPaths(worktreePath).catch(() => [])).filter((p) => p !== specRel);
      await checkpointWorktreeAfterFailure(err, exitReason, lastTurnDurationMs, dirtyNonSpecPaths);
    }
    appendForgeLog(`[forge] failed exitReason=${exitReason}: ${msg}`);
    emitPhase(`forge failed: ${oneLine(msg, 80)}`);
    updateTaskOverview(root, slug, {
      phase: 'VERIFY_FAILED', headSha: await runGit(worktreePath, ['rev-parse', 'HEAD']).catch(() => preSurgeonSha),
      verifiedSha: null, verifyPassed: false, verifyAttempts, effortExcludedFailures, lastConversationId: lastConvId,
      initialHeadSha: preSurgeonSha, resumeCount, lastExitReason: exitReason, lastLogPath: logRelPath,
      note: `Forge失敗: ${oneLine(msg, 60)}`,
    }, { event: { eventType: 'forge_failed', phase: 'VERIFY_FAILED', detail: `[${exitReason}] ${msg} (log=${logRelPath})` } });
    throw err;
  }

  if (!verification.passed) {
    recordFailure(verificationExclusion());
  }
  else { try { fs.rmSync(handoffAbsPath, { force: true }); } catch { /* ignore cleanup errors */ } }
  let candidateSha = await runGit(worktreePath, ['rev-parse', 'HEAD']);
  const failedStep = verification.steps.find((s) => !s.passed);
  const attachGateReceipt = async (vr: VerificationResult, headSha: string): Promise<VerificationResult> => {
    const baseSha = await runGit(root, ['rev-parse', baseRef]).catch(() => baseRef);
    const writeGuardMode: WriteGuardMode = params.config.writeGuard?.mode ?? 'scoped-strict';
    const finalChangedFiles = await listWorktreeChangedFiles(worktreePath, baseRef).catch(() => undefined);
    const expectedGates = resolveExpectedGateStatuses({ config: params.config, specMarkdown: specContent, ...(finalChangedFiles ? { changedFiles: finalChangedFiles } : {}) });
    const gateReceipt = buildGateReceipt({
      baseSha, candidateSha: headSha, contractHash, verifyConfigHash: taskContract.verifyConfigHash,
      surfaceHash: computeVerificationSurfaceHash(worktreePath), governanceApplied: true, writeGuardMode,
      writeGuardEnabled: !params.noWriteGuard && writeGuardMode !== 'off',
      e2eStatus: (e2eResult?.ran ? (e2eResult.passed ? 'passed' : 'failed') : 'not-required') as GateReceiptE2eStatus,
      semanticContractStatus: (vr.passed ? expectedGates.semanticContractStatus : 'not-required') as GateReceiptSemanticContractStatus,
    });
    return { ...vr, contractHash, gateReceipt };
  };
  const setOverview = (phase: TaskPhase, headSha: string | null, verifiedSha: string | null, verifyPassed: boolean, note: string, extra?: { lastExitReason?: ForgeExitReason; opts?: Parameters<typeof updateTaskOverview>[3] }) =>
    updateTaskOverview(root, slug, {
      phase, headSha, verifiedSha, verifyPassed, verifyAttempts, effortExcludedFailures, lastConversationId: lastConvId,
      initialHeadSha: preSurgeonSha, resumeCount, lastLogPath: logRelPath, verification, note,
      ...(extra?.lastExitReason ? { lastExitReason: extra.lastExitReason } : {}),
    }, extra?.opts);
  verification = await attachGateReceipt(verification, candidateSha);
  const readyToAccept = verification.passed && !params.noWriteGuard && !noChange;
  const fullFailedDetail = verification.steps.filter((s) => !s.passed).map((s) => `[${s.step}] ${s.detail}`).join('\n');
  const locNote = verification.maxProductionLines > 0 ? `${verification.productionLines}/${verification.maxProductionLines} LOC` : `${verification.productionLines} LOC`;
  emitPhase(verification.passed ? `verify PASS (${locNote})` : `verify FAIL [${failedStep?.step ?? 'verify'}]`);
  const initPhase: TaskPhase = !verification.passed ? 'VERIFY_FAILED' : noChange ? 'REVIEW_RUNNING' : readyToAccept ? 'VERIFIED_READY' : 'STARTED';
  setOverview(initPhase, candidateSha, readyToAccept ? candidateSha : null, verification.passed,
    !verification.passed ? `検証失敗 [${failedStep?.step ?? 'verify'}]: ${summarizeFailureLine(failedStep?.detail ?? '', 60)}` : params.noWriteGuard ? 'Write Guard 無効で通過 (accept時に再検証要)' : `通常検証 PASS (${locNote})`,
    { lastExitReason: verification.passed ? 'completed' : 'verify_failed', opts: { event: { eventType: verification.passed ? 'verify_passed' : 'verify_failed', phase: initPhase, detail: verification.passed ? `Verification passed (${locNote}, log=${logRelPath})` : `${fullFailedDetail || 'Verification failed'} (log=${logRelPath})` } } });

  const refreshOracleIntegrity = async (): Promise<OracleIntegrityReport | null> => {
    try {
      const report = await inspectWorktreeOracleIntegrity({
        worktreePath, baseRef, specMarkdown: specContent, specPath: wtSpec, resumeContractChanged, priorVerifyFailed,
        ...(resumeContractChangeDetail ? { resumeContractChangeDetail } : {}),
        ...(priorVerifyFailedDetail ? { priorVerifyFailedDetail } : {}),
      });
      const waived = report.waivedSignals ?? [];
      const waivedSuffix = waived.length > 0 ? ` waived=${waived.length} waivedSummary=${oneLine(waived.map((s) => `${s.kind}${s.filePath ? `@${s.filePath}${s.line !== undefined ? `:${s.line}` : ''}` : ''}`).join(', '), 160)}` : ` waived=${waived.length}`;
      appendForgeLog(`[oracle-guard] triggered=${report.triggered} summary=${oneLine(report.summary, 200)} tests=${report.inspectedTestFiles} configs=${report.inspectedConfigFiles}${waivedSuffix}`);
      return report;
    } catch (guardErr: unknown) {
      appendForgeLog(`[oracle-guard] inspection failed: ${oneLine(guardErr instanceof Error ? guardErr.message : String(guardErr), 160)}`);
      return null;
    }
  };
  let oracleIntegrity: OracleIntegrityReport | null = verification.passed ? await refreshOracleIntegrity() : null;

  const blindRunner = params.blindFn ?? runBlindTrial;
  const runBlindGate = (triage: boolean) => blindRunner({
    repoRoot: root, slug, feature, baseRefOverride: baseRef, config: params.config, complexity: target.complexity, preVerified: verification, ...(triage ? { quick: true } : {}),
    ...(params.mode ? { mode: params.mode } : {}), ...(params.zeroContext ? { zeroContext: true } : {}), ...(params.evaluatorIds ? { evaluatorIds: params.evaluatorIds } : {}),
    ...(noChange ? { noChange, mode: 'audit' as const, noCache: true, zeroContext: false } : {}),
    ...(params.noEvalCache ? { noCache: true } : {}), ...(params.runners ? { runners: params.runners } : {}), env,
  });
  const recordSafeEvent = (eventType: string, detail: string) => {
    try { recordTaskEvent(root, { slug, eventType, detail }); } catch { /* fail-safe event recording */ }
  };

  if (noChange && verification.passed) emitPhase('NO_CHANGE_NEEDED: independent audit');
  else if (params.runBlind) emitPhase(`blind (${params.mode ?? params.config.defaultReviewMode})`);
  if (noChange && verification.passed) assertLaunchCurrent();
  let trial = noChange ? (verification.passed ? await runBlindGate(false) : null)
    : params.runBlind ? await runBlindGate(Boolean(params.quick)) : null;
  if (trial && !trial.cacheHit) for (const ev of trial.evaluatorResults) trackUsage(ev.observedModel ?? ev.model, ev.usage);
  let canMerge = trial ? trial.canMerge : readyToAccept;
  let blindFixAttempts = 0;
  let nonRetryableHarnessFailure: HarnessPayloadFailure | null = null;

  const blindFixGit = params.runGitFn ?? runGit;
  if (!noChange && params.runBlind && trial && !trial.canMerge && !params.quick) {
    for (let attempt = 1; !trial.canMerge && attempt <= maxBlindFixes; attempt += 1) {
      const harnessFailure = detectHarnessPayloadTruncation(trial, params.config.minBlockingSeverity);
      if (harnessFailure) {
        nonRetryableHarnessFailure = harnessFailure;
        appendForgeLog(`[blind-fix] non-retryable harness payload/truncation failure (${harnessFailure.code}): ${harnessFailure.reason}; halting immediately without forge-blind-fix`);
        emitPhase(`blind halted (${harnessFailure.code}; non-retryable)`);
        setOverview('REVIEW_ACTION_NEEDED', candidateSha, null, verification.passed, `Blind停止 (${harnessFailure.code}): 入力上限超過/切断のため自動リトライ停止`, { lastExitReason: 'completed', opts: { event: { eventType: 'blind_harness_payload_halted', phase: 'REVIEW_ACTION_NEEDED', detail: `${harnessFailure.code}: ${harnessFailure.reason}` } } });
        break;
      }
      if (pinnedOrder && getOpenAlertsAndEscalationsForWorkOrder(root, slug).alerts.length) {
        appendForgeLog('[blind-fix] awaiting product triage before the next fix');
        break;
      }
      const feedback = formatBlindFixFeedback(trial, params.config.minBlockingSeverity);
      if (!feedback) { appendForgeLog('[blind-fix] no actionable blocking findings; stopping without forge-blind-fix'); break; }
      const preFixSha = await runGit(worktreePath, ['rev-parse', 'HEAD']), label = `(${attempt}/${maxBlindFixes})`;
      currentHeadSha = preFixSha; currentRole = 'forge-blind-fix';
      setOverview('WORKER_RUNNING', preFixSha, null, verification.passed, `Blind監査指摘の自動修正中 ${label}`, { opts: { event: { eventType: 'blind_fix_started', phase: 'WORKER_RUNNING', detail: `Blind review blocked -> forge-blind-fix (${attempt}/${maxBlindFixes}, log=${logRelPath})` } } });
      emitPhase(`blind blocked -> forge-blind-fix ${label}`);
      const blindFixModel = resolveTurnModel(attempt, true);
      if (blindFixModel.escalated) {
        appendForgeLog(`[effort-escalate] ${blindFixModel.fromEffort} -> ${blindFixModel.toEffort} (blindAttempt=${attempt}, role=forge-blind-fix)`);
        emitPhase(`effort escalated: ${blindFixModel.fromEffort} -> ${blindFixModel.toEffort} (blind-fix)`);
      }
      try {
        res = await executeSurgeonTurn('forge-blind-fix', { worktreePath, model: blindFixModel.model, effort: blindFixModel.effort, timeoutMs: surgeonTimeoutMs, env, prompt: `Blind review blocked acceptance on attempt ${attempt}/${maxBlindFixes}. Fix only these blocking findings cleanly without weakening tests or exceeding scope (${specRel} in ${worktreePath}):\n${feedback}`, ...(res.conversationId ? { resumeConversationId: res.conversationId } : {}) }, `Blind自動修正中 ${label}`);
        await sanitizeAndCommit(`fix(${slug}): address blind review findings`);
      } catch (fixErr: unknown) {
        const { msg, exitReason } = recordErrUsageOnce('forge-blind-fix', fixErr, lastTurnDurationMs);
        finalizePendingUsage(exitReason); appendForgeLog(`[blind-fix] surgeon failed exitReason=${exitReason}: ${msg}`); emitPhase(`blind fix failed: ${oneLine(msg, 80)}`);
        let probedHeadSha: string | null = null;
        try {
          probedHeadSha = await blindFixGit(worktreePath, ['rev-parse', 'HEAD']);
        } catch {
          probedHeadSha = null;
        }
        const fixState = resolveBlindFixExceptionState({
          preFixSha,
          probedHeadSha,
          prevVerification: verification,
          exitReason,
          errorMessage: msg,
          attempt,
          maxReviewFixes: maxBlindFixes,
          logRelPath,
        });
        canMerge = false;
        verification = fixState.verification;
        if (fixState.shouldClearArtifacts) { oracleIntegrity = null; e2eResult = null; }
        if (fixState.persistedHeadSha) { candidateSha = fixState.persistedHeadSha; currentHeadSha = fixState.persistedHeadSha; }
        setOverview('REVIEW_ACTION_NEEDED', fixState.persistedHeadSha, null, fixState.verifyPassed, fixState.note, { lastExitReason: exitReason, opts: { event: { eventType: 'blind_fix_failed', phase: 'REVIEW_ACTION_NEEDED', detail: fixState.eventDetail } } });
        if (fixErr instanceof ForgeCircuitBreakerError) throw fixErr;
        break;
      }
      let postFixSha: string | null = null;
      try {
        postFixSha = await blindFixGit(worktreePath, ['rev-parse', 'HEAD']);
        if (postFixSha === preFixSha) {
          finalizePendingUsage('completed'); appendForgeLog(`[blind-fix] no-op fix turn (HEAD unchanged: ${postFixSha.slice(0, 7)}); stopping without re-running blind`); emitPhase('blind fix no-op (HEAD unchanged) -> stopping');
          setOverview('REVIEW_ACTION_NEEDED', postFixSha, verification.passed && !params.noWriteGuard ? postFixSha : null, verification.passed, `Blind修正で変更なし (HEAD維持: ${postFixSha.slice(0, 7)})`, { lastExitReason: 'completed', opts: { event: { eventType: 'blind_fix_noop', phase: 'REVIEW_ACTION_NEEDED', detail: `No-op blind fix turn (HEAD unchanged: ${postFixSha.slice(0, 7)}, attempt=${attempt}/${maxBlindFixes})` } } });
          break;
        }
        oracleIntegrity = null; e2eResult = null; candidateSha = postFixSha; currentHeadSha = postFixSha;
        verification = await runFullVerify(); finalizePendingUsage(verification.passed ? 'completed' : 'verify_failed', verification);
        if (verification.passed) {
          const postChanged = await listWorktreeChangedFiles(worktreePath, baseRef);
          if (shouldRunE2e(params.config, postChanged, params.skipE2e)) {
            e2eResult = await createE2eExecutor(postChanged)(attempt);
            verification = { ...verification, passed: verification.passed && e2eResult.passed, steps: [...verification.steps, ...e2eResult.steps] };
          }
        }
        verification = await attachGateReceipt(verification, candidateSha);
      } catch (postErr: unknown) {
        const postMsg = postErr instanceof Error ? postErr.message : String(postErr);
        const postExit = classifyForgeExitReason(postErr);
        finalizePendingUsage(postExit);
        recordFailure(effortExclusion(postErr, postExit));
        oracleIntegrity = null;
        e2eResult = null;
        canMerge = false;
        const postState = resolvePostFixVerifyExceptionState({
          preFixSha,
          postFixSha,
          prevVerification: verification,
          exitReason: postExit,
          errorMessage: postMsg,
          attempt,
          maxReviewFixes: maxBlindFixes,
          logRelPath,
        });
        verification = postState.verification;
        if (postState.persistedHeadSha) { candidateSha = postState.persistedHeadSha; currentHeadSha = postState.persistedHeadSha; }
        appendForgeLog(`[blind-fix] post-fix verify threw exitReason=${postExit}: ${postMsg}`);
        emitPhase(`blind fix re-verify error: ${oneLine(postMsg, 72)}`);
        setOverview('VERIFY_FAILED', postState.persistedHeadSha, null, false, postState.note, { lastExitReason: postExit, opts: { event: { eventType: 'verify_failed', phase: 'VERIFY_FAILED', detail: postState.eventDetail } } });
        throw postErr;
      }
      if (!verification.passed) {
        recordFailure(verificationExclusion()); canMerge = false; oracleIntegrity = null;
        const postFailed = verification.steps.find((s) => !s.passed), postDetail = verification.steps.filter((s) => !s.passed).map((s) => `[${s.step}] ${s.detail}`).join('\n'), policy = isPolicyViolation(verification);
        appendForgeLog(policy ? '[forge] policy violation detected (spec-write-guard) after blind fix; halting without re-running blind' : `[blind-fix] re-verify failed [${postFailed?.step ?? 'verify'}]; halting without re-running blind`);
        emitPhase(policy ? 'policy violation (spec-write-guard) after blind fix -> halting' : `blind fix re-verify FAIL [${postFailed?.step ?? 'verify'}]`);
        setOverview('VERIFY_FAILED', candidateSha, null, false, `Blind修正後の検証失敗 [${postFailed?.step ?? 'verify'}]: ${summarizeFailureLine(postFailed?.detail ?? '', 52)}`, { lastExitReason: 'verify_failed', opts: { event: { eventType: 'verify_failed', phase: 'VERIFY_FAILED', detail: `${postDetail || 'Verification failed after blind fix'} (blindFixAttempt=${attempt}/${maxBlindFixes}, log=${logRelPath})` } } });
        break;
      }
      oracleIntegrity = await refreshOracleIntegrity();
      setOverview(params.noWriteGuard ? 'STARTED' : 'VERIFIED_READY', candidateSha, params.noWriteGuard ? null : candidateSha, true, params.noWriteGuard ? `Blind修正後 Write Guard 無効で通過 ${label}` : `Blind修正後の通常検証 PASS ${label}`, { lastExitReason: 'completed', opts: { refreshOverview: false, event: false } });
      emitPhase(`blind (${params.mode ?? params.config.defaultReviewMode}) [post-fix ${attempt}/${maxBlindFixes}]`);
      trial = await runBlindGate(false);
      if (!trial.cacheHit) for (const ev of trial.evaluatorResults) trackUsage(ev.observedModel ?? ev.model, ev.usage);
      canMerge = trial.canMerge; blindFixAttempts += 1;
    }
  }
  if (!nonRetryableHarnessFailure && trial && !trial.canMerge) {
    nonRetryableHarnessFailure = detectHarnessPayloadTruncation(trial, params.config.minBlockingSeverity);
  }
  if (verification.passed && params.runBlind && trial && !trial.canMerge && !nonRetryableHarnessFailure && !params.quick) {
    try {
      const managedBaseline = getEvaluationBaseline(root, slug, params.config);
      if (managedBaseline) {
        const openState = getOpenAlertsAndEscalationsForWorkOrder(root, slug);
        if (openState.alerts.length === 0) {
          const disp = resolveEffectiveTrialDisposition(trial, params.config.minBlockingSeverity);
          const findingsSummary = disp.blockingFindings.slice(0, 12).map((bf) => ({
            id: sanitizeTextForOrchestrator(bf.finding.id) || 'finding',
            severity: bf.finding.severity,
            category: bf.finding.category,
            summary: sanitizeTextForOrchestrator(bf.finding.summary).slice(0, 240),
          }));
          const unevaluableSuffix = disp.unevaluableReasons.length > 0 ? ` [${disp.unevaluableReasons.join(', ')}]` : '';
          const evalErrors = trial.evaluatorResults
            .filter((er) => er.status === 'ERROR' || er.status === 'UNAVAILABLE')
            .map((er) => sanitizeTextForOrchestrator(er.errorMessage || er.visualEvaluationReason || er.quotaReason || `${er.evaluatorId}: ${er.status}`).slice(0, 200))
            .filter(Boolean);
          if (!evalErrors.length && trial.visualEvaluationReason) {
            const reason = sanitizeTextForOrchestrator(trial.visualEvaluationReason).slice(0, 200);
            if (reason) evalErrors.push(reason);
          }
          const evalErrorSuffix = evalErrors.length > 0 ? ` Evaluator error(s): ${evalErrors.join('; ').slice(0, 240)}` : '';
          recordProductQualityAlert(root, {
            workOrderId: slug,
            affectedWorkOrders: [slug],
            affectedDomains: managedBaseline.workOrder.domainIds,
            category: 'non-convergence',
            productImpactSummary: `Review did not approve "${slug}" (v${managedBaseline.workOrder.revision}) after ${blindFixAttempts}/${maxBlindFixes} automatic fix attempt(s) (${disp.blockingCount} blocking item(s)${unevaluableSuffix}).${evalErrorSuffix}`,
            contractGap: 'Automatic review-fix retries are exhausted; requires orchestrator triage (waive non-essential findings, revise/spawn alternative worker, or escalate to human).',
            options: [
              'Waive excessive/out-of-ontology findings via coord_record_decision (waivedFindings, approveWaivedCandidate)',
              'Revise WorkOrder or spawn an alternative worker via coord_record_decision',
              'Escalate trade-off to Human via coord_request_human_decision',
            ],
            ...(findingsSummary.length > 0 ? { findingsSummary } : {}),
          });
        }
      }
    } catch { /* fail-safe escalation recording */ }
  }
  const evalAutoAccept = () => evaluateAutoAcceptEligibility({
    config: params.config, ...(params.autoMerge !== undefined ? { override: params.autoMerge } : {}),
    complexity: target.complexity, verificationPassed: verification.passed, noWriteGuard: Boolean(params.noWriteGuard),
    quick: Boolean(params.quick), trial, canMerge, oracleIntegrity,
  });
  let eligibility = evalAutoAccept();
  const oracleTriggers = oracleIntegrity?.triggered ? [...new Set(oracleIntegrity.signals.map((s) => s.kind))] : undefined;
  let escalatedToBlind = false, autoAcceptResult: ForgeAutoAcceptResult | null = null;

  if (eligibility.active && !eligibility.run && eligibility.escalateBlind) {
    escalatedToBlind = true;
    appendForgeLog(`[oracle-guard] auto-escalating to blind: ${oracleIntegrity?.summary ?? eligibility.reason}`);
    emitPhase(`oracle-guard -> blind (${params.mode ?? params.config.defaultReviewMode})`);
    recordSafeEvent('oracle_guard_escalated', `Oracle-integrity guard escalated to blind (${oracleIntegrity?.summary ?? eligibility.reason})`);
    try {
      trial = await runBlindGate(false);
      if (!trial.cacheHit) for (const ev of trial.evaluatorResults) trackUsage(ev.observedModel ?? ev.model, ev.usage);
      canMerge = trial.canMerge;
      eligibility = evalAutoAccept();
    } catch (blindErr: unknown) {
      const errMsg = blindErr instanceof Error ? blindErr.message : String(blindErr);
      appendForgeLog(`[oracle-guard] escalated blind failed: ${errMsg}`);
      emitPhase('oracle-guard escalated blind failed (worktree preserved)');
      recordSafeEvent('oracle_guard_blind_failed', `Oracle-integrity blind escalation failed: ${errMsg}`);
      autoAcceptResult = { status: 'failed', escalatedToBlind: true, ...(oracleTriggers?.length ? { oracleTriggers } : {}), error: `Oracle-integrity blind escalation failed: ${errMsg}` };
    }
  }

  const oracleMeta = { ...(escalatedToBlind ? { escalatedToBlind: true } : {}), ...(oracleTriggers?.length ? { oracleTriggers } : {}) };
  if (dedicated && canMerge && verification.passed && !params.noWriteGuard && !autoAcceptResult) {
    dedicated.verified(worktreePath);
  }
  if (autoAcceptResult === null) {
    if (eligibility.active && !eligibility.run) {
      autoAcceptResult = { status: 'skipped', reason: eligibility.reason, ...oracleMeta };
      appendForgeLog(`[auto-accept] skipped: ${eligibility.reason}`);
      emitPhase(`auto-accept skipped: ${oneLine(eligibility.reason, 80)}`);
      if (!escalatedToBlind && oracleTriggers?.length && eligibility.reason.startsWith('oracle-integrity guard triggered')) {
        recordSafeEvent('oracle_guard_skipped', `Oracle-integrity guard skipped auto-accept (${oracleIntegrity?.summary ?? eligibility.reason})`);
      }
    } else if (eligibility.active && eligibility.run) {
      appendForgeLog(`[auto-accept] starting acceptWorktree for "${slug}" (expectedSha=${candidateSha.slice(0, 7)})`);
      emitPhase(`auto-accept (${candidateSha.slice(0, 7)})`);
      try {
        const acceptRes = await (params.acceptFn ?? acceptWorktree)({ repoRoot: root, slug, expectedSha: candidateSha, ...(eligibility.reuseReview ? { reuseReview: true } : {}), env });
        autoAcceptResult = {
          status: 'merged', mergedCommitSha: acceptRes.mergedCommitSha, pendingEvaluators: acceptRes.pendingEvaluators,
          ...(acceptRes.rootBuildRan !== undefined ? { rootBuildRan: acceptRes.rootBuildRan } : {}), ...oracleMeta,
        };
        appendForgeLog(`[auto-accept] merged ${slug} -> ${acceptRes.mergedCommitSha}`);
        emitPhase(`auto-accept PASS -> ${acceptRes.mergedCommitSha.slice(0, 7)}`);
        recordSafeEvent('auto_accept_passed', `Auto-accepted -> ${acceptRes.mergedCommitSha}`);
      } catch (acceptErr: unknown) {
        const errMsg = acceptErr instanceof Error ? acceptErr.message : String(acceptErr);
        autoAcceptResult = { status: 'failed', error: errMsg, ...oracleMeta };
        appendForgeLog(`[auto-accept] failed (worktree preserved): ${errMsg}`);
        emitPhase('auto-accept failed (worktree preserved) -> run manual accept');
        try {
          const curStatus = readTaskStatus(root, slug);
          if (curStatus && (curStatus.phase === 'VERIFIED_READY' || curStatus.phase === 'REVIEW_PASSED')) {
            updateTaskOverview(root, slug, {
              phase: curStatus.phase, headSha: curStatus.headSha, verifiedSha: curStatus.verifiedSha, verifyPassed: curStatus.verifyPassed, verifyAttempts: curStatus.verifyAttempts,
              ...(curStatus.baseRef ? { baseRef: curStatus.baseRef } : {}),
              ...(curStatus.lastConversationId !== undefined ? { lastConversationId: curStatus.lastConversationId } : {}),
              ...(curStatus.initialHeadSha !== undefined ? { initialHeadSha: curStatus.initialHeadSha } : {}),
              ...(curStatus.resumeCount !== undefined ? { resumeCount: curStatus.resumeCount } : {}),
              ...(curStatus.lastExitReason !== undefined ? { lastExitReason: curStatus.lastExitReason } : {}),
              ...(curStatus.lastLogPath !== undefined ? { lastLogPath: curStatus.lastLogPath } : {}),
              ...(curStatus.verification ? { verification: curStatus.verification } : {}),
              ...(curStatus.startedAt ? { startedAt: curStatus.startedAt } : {}),
              note: `自動統合失敗・手動accept要: ${oneLine(errMsg, 48)}`,
            }, { event: { eventType: 'auto_accept_failed', phase: curStatus.phase, detail: `Auto-accept failed (worktree preserved): ${errMsg}` } });
          } else {
            recordTaskEvent(root, { slug, eventType: 'auto_accept_failed', ...(curStatus ? { phase: curStatus.phase } : {}), detail: `Auto-accept failed (worktree preserved): ${errMsg}` });
          }
        } catch { /* fail-safe overview/event recording */ }
      }
    }
  }
  const plateau = detectPlateauSignals({
    slug,
    verifyPassed: verification.passed,
    verifyAttempts,
    resumeCount,
    lastExitReason: verification.passed ? 'completed' : 'verify_failed',
    verification,
    trial,
    ...(params.config.maxTaskNetLines !== undefined ? { maxTaskNetLines: params.config.maxTaskNetLines } : {}),
  });
  if (plateau.triggered) {
    const plateauKinds = plateau.signals.map((s) => s.kind).join(',');
    appendForgeLog(`[plateau] detected (${plateauKinds}): ${plateau.suggestedReason ?? ''} -> ${plateau.suggestedCommand ?? ''}`);
    recordSafeEvent(
      'pivot_plateau_detected',
      `Plateau detected [${plateauKinds}]: ${plateau.suggestedReason ?? 'plateau'} | ${plateau.suggestedCommand ?? ''}`,
    );
  }
  const costSummary = runTokens > 0 || runJpy > 0 ? `API換算 ¥${Math.round(runJpy).toLocaleString('en-US')} (${Math.round(runTokens).toLocaleString('en-US')} tok)` : undefined;
  return { slug, worktreePath, outcome: noChange ? 'NO_CHANGE_NEEDED' : 'CHANGED', surgeonSummary: res.summary, verification, trial, e2e: e2eResult, semanticContracts: null, contextPack: contextPackRes.summary, autoMerge: autoAcceptResult, oracleIntegrity, specLint, plateau, ...(params.runBlind ? { blindFixAttempts } : {}), ...(nonRetryableHarnessFailure ? { nonRetryableHarnessFailure } : {}), canMerge, digest: formatForgeDigest(trial, res.summary, verification, slug, candidateSha, params.config.minBlockingSeverity, costSummary, { complexity: target.complexity, model: target.model, provider: target.provider, ...(target.profile ? { profile: target.profile } : {}) }, paths.trialsDir, e2eResult, contextPackRes.summary, scopeWarning, autoAcceptResult, specLintNotice, plateau, null) };
  } catch (err) {
    if (launchStopped(err)) {
      // Cancellation deletes task_status. Never recreate it or count a verification
      // attempt for an interrupted launch, including a timeout-resume rebuild.
      const stop = withStateDb(root, db => db.runInTransaction(() => {
        const task = db.getTaskStatus(slug);
        const order = db.getWorkOrder(slug);
        // A pending human decision takes precedence over simultaneous signal cancellation.
        const held = err instanceof ForgeLaunchStoppedError ? err : order && launchStopReason(db, order);
        if (task?.phase !== 'WORKER_RUNNING' || order?.status === 'CANCELLED' || order?.status === 'MERGED') return held;
        db.upsertTaskStatus({
          ...task, phase: held || err instanceof RefreshLaunchBaseline ? 'STARTED' : 'VERIFY_FAILED', updatedAt: new Date().toISOString(),
          note: held ? `WorkOrder: ${held.status}` : err instanceof RefreshLaunchBaseline ? err.message : 'Context preparation cancelled',
        });
        return held;
      }));
      writeOverviewSnapshot(root);
      if (stop) throw stop;
    }
    throw err;
  } finally {
    try { clearTaskWorkerPid(root, slug, process.pid); } catch { /* fail-safe */ }
  }
}
