export type ProviderKind = 'agy' | 'codex' | 'claude';
export type BlindMode = 'blackbox' | 'audit' | 'both';
export type VerdictRecommendation = 'APPROVE' | 'FIX' | 'SIMPLIFY' | 'CANCEL';
export type SeverityLevel = 1 | 2 | 3 | 4 | 5;
export type IssueCategory = 'correctness' | 'spec-mismatch' | 'conceptual-integrity' | 'over-engineering' | 'security' | 'edge-case';
export type EvaluatorStatus = 'COMPLETED' | 'DEFERRED_QUOTA' | 'ERROR' | 'UNAVAILABLE';
export type BillingMode = 'subscription' | 'api' | 'auto';
export type ActualBilling = 'subscription' | 'api';
export type UsageRole = 'run' | 'run-fix' | 'run-resume' | 'review' | 'recheck' | 'e2e-eval' | 'chat' | 'plan' | 'worker' | 'second-opinion' | 'quick';
export type TaskComplexity = 'simple' | 'standard' | 'complex';
export interface ModelSpecConfig { provider: ProviderKind; model: string; effort: string; timeoutMs?: number; }
export interface ModelsConfig { quick?: ModelSpecConfig; chat?: ModelSpecConfig; ask?: ModelSpecConfig; moderator?: ModelSpecConfig; inspector?: ModelSpecConfig; scout?: ModelSpecConfig; workerProfiles?: Record<string, ModelSpecConfig>; }
export interface InspectorCapturePresetConfig {
  /** Opt in to comparing freshly rendered artifacts with these repository-owned targets. */
  review?: {
    compareBase?: boolean; expectedModelId?: string;
    group?: string; sequence?: boolean;
    changedGlobs: string[]; views: { target: string; output: string }[];
  };
  environmentProfile?: string;
  id: string;
  label?: string;
  description?: string;
  command: string;
  domains?: string[];
  timeoutMs?: number;
}
export interface InspectorConfig {
  allowMcpTools?: string[];
  capturePresets?: InspectorCapturePresetConfig[];
  registerCapturedAttachments?: boolean;
  maxRegisteredAttachments?: number;
}
export interface ReviewProfileConfig { mode?: BlindMode; model?: string; effort?: string; }
export interface ForgeScoutConfig { enabled?: boolean; adaptive?: boolean; timeoutMs?: number; maxContextPackTokens?: number; }

export interface ModelUsageBucket {
  model: string; inputTokens: number; cachedInputTokens: number; cacheCreationTokens?: number; outputTokens: number; reportedCostUsd?: number;
}
export interface TokenUsage {
  inputTokens: number; cachedInputTokens: number; cacheCreationTokens?: number; outputTokens: number;
  reportedCostUsd?: number; modelBreakdown?: ModelUsageBucket[]; conversationId?: string; stepRange?: [number, number];
}
export interface ModelRateConfig { inputPer1M: number; cachedInputPer1M: number; cacheWritePer1M?: number; outputPer1M: number; }
export interface ArtifactRuleConfig { id: string; label?: string; globs: string[]; }
export interface CostConfig {
  usdToJpy?: number; dailySubscriptionBudgetJpy?: number;
  providerBilling?: Partial<Record<ProviderKind, BillingMode>>; modelRates?: Record<string, ModelRateConfig>;
  artifacts?: ArtifactRuleConfig[];
}

export interface EvaluatorFallbackConfig { provider: ProviderKind; model: string; effort: string; }
export interface EvaluatorConfig {
  id: string; label: string; provider: ProviderKind; model: string; effort: string; required: boolean; quotaExempt: boolean;
  optIn?: boolean;
  quotaFallback?: EvaluatorFallbackConfig | null;
}
export interface VerifyCommandConfig { name: string; command: string; whenChanged?: string[]; skipWhenOnly?: string[]; tier?: 'fast' | 'full'; lockGroup?: string; lockScope?: 'repo' | 'worktree'; lockConcurrency?: number; parallelGroup?: string; warnMs?: number; errorMs?: number; }
export interface PathsConfig { specs?: string; docs?: string; src?: string; tests?: string; }
export interface LocConfig { roots?: string[]; extensions?: string[]; excludeDirs?: string[]; excludeSuffixes?: string[]; }
export interface WorktreeConfig { junctions?: Array<{ link: string; target: string }>; copyIfMissing?: Array<{ from: string; to: string }>; }
export interface DashboardConfig {
  port?: number;
}
export interface ContextPackConfig {
  enabled?: boolean;
  budgetTokens?: number;
  maxPromptTokens?: number;
  complexBudgetTokens?: number;
  complexMaxPromptTokens?: number;
  smallFileLineThreshold?: number;
  enable1HopTests?: boolean;
  enable1HopSignatures?: boolean;
  max1HopSignatureTokens?: number;
  injectOnResume?: boolean;
}
export type ContextPackCohortKind =
  | '1hop-injected'
  | '1hop-enabled-0dep'
  | '1hop-disabled'
  | 'index-only'
  | 'skipped';
export type ContextPackSpecificity =
  | 'concrete'
  | 'abstract'
  | 'explicit-files'
  | 'symbol-exact'
  | 'concept-only'
  | 'broad';
export const contextFocusOutcomes = ['disabled', 'no-candidate', 'incomplete', 'no-saving', 'explicit', 'adaptive'] as const;
export interface ContextPackTelemetryEntry {
  focusOutcome?: typeof contextFocusOutcomes[number];
  ordinaryPromptTokens?: number;
  inputSpanId?: string;
  /** UTF-16 lengths of a Forge input. Repeats overlap the sections. */
  promptChars?: { instructions: number; supporting: number; pack: number; repeated: number };
  mode: 'sliced' | 'index-only' | 'skipped' | 'error';
  specificity?: ContextPackSpecificity;
  includedFiles: number;
  omittedFiles: number;
  includedSlices: number;
  promptTokens: number;
  fullScanTokens: number;
  compressionRatio: number;
  truncated: boolean;
  depSignaturesEnabled?: boolean;
  depSignatureFiles?: number;
  depSignatureSymbols?: number;
  depSignatureTokens?: number;
  skipReason?: string;
}
export type WriteGuardMode = 'off' | 'forbidden-only' | 'scoped-strict' | 'strict';
export type WriteGuardViolationKind =
  | 'forbidden-path'
  | 'forbidden-glob'
  | 'extra-forbidden'
  | 'outside-allowed'
  | 'governance-protected'
  | 'verification-surface'
  | 'consolidate-invariant';
export type ArchitecturalTransitionStatus = 'active' | 'reconciled' | 'expired' | 'cancelled';
export interface ArchitecturalTransitionWaiver {
  id: string; title?: string; reason: string; scopeGlobs: string[];
  allowedHubs?: string[]; allowedSlugs?: string[]; retireSlug?: string;
  maxTemporaryNetLines?: number; maxSteps?: number; allowTemporaryCycles?: boolean;
  appliedSlugs: string[]; status: ArchitecturalTransitionStatus;
  createdAt: string; expiresAt?: string; reconciledAt?: string; reconciledBySlug?: string;
}
export type StructuralRatchetMode = 'off' | 'advisory' | 'blocking';
export interface StructuralRatchetConfig {
  mode?: StructuralRatchetMode; hubFiles?: string[]; hubFanInThreshold?: number;
  hubLineThreshold?: number; maxHubNetLines?: number; rejectNewCycles?: boolean;
}
export interface StructuralRatchetHubFinding {
  filePath: string; fanIn: number; lines: number; netAddedLines: number;
  maxHubNetLines: number; reason: 'declared' | 'high-fan-in' | 'oversized'; waived?: boolean;
}
export interface StructuralRatchetReport {
  enabled: boolean; mode: StructuralRatchetMode; passed: boolean;
  taskKind?: TaskKind; waiverId?: string;
  newCycles: string[][]; hubFindings: StructuralRatchetHubFinding[];
  waivedHubFindings: StructuralRatchetHubFinding[]; durationMs: number; summary: string;
}
export interface WriteGuardConfig {
  mode?: WriteGuardMode;
  allowTestFiles?: boolean;
  allowExistingTestFiles?: boolean;
  extraForbiddenGlobs?: string[];
  extraAllowedGlobs?: string[];
}
export type E2eEvidenceKind = 'image' | 'video' | 'text' | 'binary';
export type E2eFindingCategory = 'functional-defect' | 'visual-defect' | 'spec-mismatch' | 'coverage-gap' | 'performance' | 'crash-or-error';
export interface E2eEvidenceFile {
  relPath: string; kind: E2eEvidenceKind; bytes: number; stagedRelPath?: string; archivedPath?: string;
}
export interface E2eFinding {
  id: string; severity: SeverityLevel; category: E2eFindingCategory; evidencePath: string; summary: string; action: string;
}
export interface E2eCheckItem {
  id: string; criterion: string; blocking: boolean; evidenceHint?: string;
}
export interface RubricCatalogItem extends E2eCheckItem {
  domain: string; filePath: string; line?: number;
}
export type RubricCatalogAuditErrorKind =
  | 'malformed-bullet'
  | 'duplicate-id'
  | 'domain-cap'
  | 'criterion-length'
  | 'dangling-ref'
  | 'task-cap';
export interface RubricCatalogAuditError {
  kind: RubricCatalogAuditErrorKind;
  filePath: string;
  message: string;
  id?: string;
  line?: number;
}
export type RubricCatalogAuditWarningKind = 'unused' | 'stale';
export interface RubricCatalogAuditWarning {
  kind: RubricCatalogAuditWarningKind;
  id: string;
  domain: string;
  filePath: string;
  totalRefs: number;
  recentRefs: number;
  message: string;
}
export interface RubricCatalogAuditResult {
  rubricDir: string;
  domainCount: number;
  checkCount: number;
  specsScanned: number;
  staleWindowSpecs: number;
  errors: RubricCatalogAuditError[];
  warnings: RubricCatalogAuditWarning[];
  refCounts: Record<string, { total: number; recent: number }>;
}
export interface E2eRubricConfig {
  dir?: string;
  maxChecksPerDomain?: number;
  maxChecksPerTask?: number;
  maxCriterionChars?: number;
  staleAfterSpecs?: number;
}
export interface E2eCheckResult {
  id: string; blocking: boolean; pass: boolean; evidencePath: string; reason: string;
}
export interface E2eEvalOutput {
  verdict: 'PASS' | 'FAIL'; summary: string; checkedScenarios: string[]; missingScenarios: string[]; findings: E2eFinding[];
  checks?: E2eCheckResult[];
}
export type EvalRoutingTier = 'explicit' | 'text-lightweight' | 'multimodal-standard' | 'fallback';

export interface E2eConfig {
  enabled?: boolean; command?: string; whenChanged?: string[]; evidenceGlobs?: string[]; protectedPaths?: string[]; requireEvidence?: boolean;
  maxEvidenceFiles?: number; maxTextBytesPerFile?: number; maxMediaFiles?: number; maxMediaBytes?: number; timeoutMs?: number; evaluator?: ModelSpecConfig;
  textEvaluator?: ModelSpecConfig;
  minBlockingSeverity?: SeverityLevel; maxFixes?: number; criteria?: E2eRubricConfig;
}
export interface E2eVerificationResult {
  ran: boolean; passed: boolean; skippedReason?: string; commandStep?: VerifyStepResult; evalStep?: VerifyStepResult;
  steps: VerifyStepResult[]; evidenceFiles: E2eEvidenceFile[]; truncatedEvidenceCount: number;
  evalOutput: E2eEvalOutput | null; blockingFindings: E2eFinding[];
  evaluatorModel?: string; evaluatorProvider?: ProviderKind; usage?: TokenUsage;
  routingTier?: EvalRoutingTier; attachedMediaCount?: number; attachedMediaBytes?: number;
  reportRelPath?: string; evidenceDirRelPath?: string;
  resultJsonRelPath?: string;
  cacheHit?: boolean; cacheKey?: string;
}

export type SemanticContractAttachMediaMode = 'auto' | 'always' | 'never';

export interface SemanticContractIoPairCase {
  caseId: string;
  intent: string;
  input: string | Record<string, unknown>;
  expectedBehavior: string;
  outputPath: string;
}

export interface SemanticContractBaselineManifest {
  schemaVersion: 'crucible-io-evidence-manifest-v1';
  generatedAt: string;
  sourceFiles: string[];
  sourceContentHash: string;
  cases: SemanticContractIoPairCase[];
}

export type SemanticEvidenceOmissionReason =
  | 'budget-exhausted'
  | 'missing-file'
  | 'unreadable'
  | 'binary'
  | 'parse-error'
  | (string & {});

export interface SemanticEvidenceOmission {
  path: string;
  reason: SemanticEvidenceOmissionReason;
  detail?: string;
}

export interface SemanticEvidenceScenario {
  title: string;
  filePath: string;
  startLine: number;
  endLine: number;
  body: string;
  contentHash: string;
}

export interface SemanticEvidenceSourceSlice {
  filePath: string;
  startLine: number;
  endLine: number;
  symbol?: string;
  excerpt: string;
  contentHash: string;
}

export interface SemanticEvidenceCriterionBundle {
  criterionId: string;
  criterionText: string;
  scenarios: SemanticEvidenceScenario[];
  sourceSlices: SemanticEvidenceSourceSlice[];
  omissions: SemanticEvidenceOmission[];
}

export interface SemanticEvidenceManifest {
  schemaVersion: 'crucible-semantic-evidence-manifest-v1';
  generatedAt: string;
  budgetBytes: number;
  usedBytes: number;
  manifestHash: string;
  criteria: SemanticEvidenceCriterionBundle[];
  globalOmissions: SemanticEvidenceOmission[];
}

export interface SemanticContractConfig {
  enabled?: boolean;
  evaluator?: ModelSpecConfig;
  mediaEvaluator?: ModelSpecConfig;
  timeoutMs?: number;
  maxFixes?: number;
  maxBundleBytes?: number;
  attachMedia?: SemanticContractAttachMediaMode;
  maxMediaFiles?: number;
  maxMediaBytes?: number;
  baselineManifestPaths?: string[];
}
export interface SemanticContractCheckItem {
  id: string;
  criterion: string;
  blocking: boolean;
  evidenceHint?: string;
}
export type SemanticContractOutcomeStatus = 'VERIFIED' | 'VIOLATED' | 'INSUFFICIENT_EVIDENCE';
export interface SemanticContractCheckResult {
  id: string;
  blocking: boolean;
  status: SemanticContractOutcomeStatus;
  pass: boolean;
  evidencePath: string;
  reason: string;
  missingEvidence?: string[];
}
export type SemanticContractCriterionResult = SemanticContractCheckResult;
export interface SemanticContractEvalOutput {
  verdict: 'PASS' | 'FAIL';
  overallStatus: SemanticContractOutcomeStatus;
  summary: string;
  checks: SemanticContractCheckResult[];
}
export interface SemanticContractStoredResultRecord {
  schemaVersion: 'crucible-semantic-contract-result-v1';
  slug: string;
  timestamp: string;
  passed: boolean;
  overallStatus: SemanticContractOutcomeStatus;
  evidenceManifestHash?: string;
  promptSchemaVersion?: string;
  evaluatorProvider?: ProviderKind;
  evaluatorModel?: string;
  routingTier?: EvalRoutingTier;
  attachedMediaCount?: number;
  attachedMediaBytes?: number;
  checks: SemanticContractCheckResult[];
  blockingFailures: SemanticContractCheckResult[];
  advisoryFailures: SemanticContractCheckResult[];
  evalOutput: SemanticContractEvalOutput | null;
  reportRelPath?: string;
  cacheHit?: boolean;
  cacheKey?: string;
}
export interface SemanticContractVerificationResult {
  ran: boolean;
  passed: boolean;
  overallStatus: SemanticContractOutcomeStatus;
  evidenceManifestHash?: string;
  promptSchemaVersion?: string;
  skippedReason?: string;
  checks: SemanticContractCheckResult[];
  blockingFailures: SemanticContractCheckResult[];
  advisoryFailures: SemanticContractCheckResult[];
  evalOutput: SemanticContractEvalOutput | null;
  evaluatorModel?: string;
  evaluatorProvider?: ProviderKind;
  routingTier?: EvalRoutingTier;
  attachedMediaCount?: number;
  attachedMediaBytes?: number;
  usage?: TokenUsage;
  reportRelPath?: string;
  resultJsonRelPath?: string;
  cacheHit?: boolean;
  cacheKey?: string;
}

export type ConsensusTwoModelTieBreak = 'block' | 'required-evaluator';
export interface BlindConsensusConfig {
  enabled?: boolean;
  maxRounds?: number;
  includeBlackboxFailures?: boolean;
  twoModelTieBreak?: ConsensusTwoModelTieBreak;
}
export type ConsensusIssueKind = 'audit-finding' | 'blackbox-failure';
export type ConsensusVoteDecision = 'UPHOLD_BLOCKING' | 'DOWNGRADE_ADVISORY' | 'REJECT_FALSE_POSITIVE';
export type ConsensusStatus =
  | 'SKIPPED_UNANIMOUS_APPROVE'
  | 'SKIPPED_INSUFFICIENT_EVALUATORS'
  | 'SKIPPED_DISABLED'
  | 'CONVERGED_UNANIMOUS'
  | 'RESOLVED_MAJORITY'
  | 'DEADLOCK_TIE_BREAK'
  | 'FALLBACK_ERROR';

export interface ConsensusIssueItem {
  issueId: string;
  kind: ConsensusIssueKind;
  sourceEvaluatorId: string;
  sourceLabel: string;
  severity: SeverityLevel;
  filePath: string;
  summary: string;
  action?: string;
  category?: IssueCategory;
  originalFindingId?: string;
  sourceRecommendation?: VerdictRecommendation;
  failureSummary?: string;
  testExcerpt?: string;
}

export interface ConsensusIssueVote {
  issueId: string;
  decision: ConsensusVoteDecision;
  rationale: string;
}

export interface ConsensusEvaluatorRoundBallot {
  evaluatorId: string;
  label: string;
  provider: ProviderKind;
  model: string;
  required: boolean;
  status: EvaluatorStatus;
  durationMs: number;
  observedModel: string | null;
  fallbackFrom?: ProviderKind;
  fallbackReason?: string;
  quotaReason: string | null;
  errorMessage: string | null;
  summary: string | null;
  votes: ConsensusIssueVote[];
  carriedForwardFromRound?: number;
  usage?: TokenUsage;
}

export interface ConsensusRoundRecord {
  round: number;
  ballots: ConsensusEvaluatorRoundBallot[];
  unanimous: boolean;
}

export interface ConsensusIssueOutcome {
  issueId: string;
  finalDecision: ConsensusVoteDecision;
  blocking: boolean;
  upholdCount: number;
  downgradeCount: number;
  rejectCount: number;
  totalVotes: number;
  unanimous: boolean;
  tieBrokenBy?: ConsensusTwoModelTieBreak;
}

export interface BlindConsensusRecord {
  status: ConsensusStatus;
  roundsExecuted: number;
  maxRounds: number;
  includeBlackboxFailures: boolean;
  twoModelTieBreak: ConsensusTwoModelTieBreak;
  participatingEvaluators: string[];
  issues: ConsensusIssueItem[];
  rounds: ConsensusRoundRecord[];
  outcomes: ConsensusIssueOutcome[];
  fallbackReason?: string;
}

export interface OntologyConfig {
  dir?: string;
  maxConceptsPerDomain?: number;
  maxInvariantsPerDomain?: number;
  maxChecksPerDomain?: number;
  maxPlaybookEntries?: number;
  maxPromptChars?: number;
  autoInjectRun?: boolean;
  autoInjectE2e?: boolean;
}
export type OntologyStatus = 'active' | 'draft' | 'deprecated';
export interface OntologySubscope { id: string; parentId?: string; description: string; globs: string[]; line?: number; }
export interface OntologyPublicContract { id: string; description: string; line?: number; }
export interface OntologyConcept { term: string; definition: string; line?: number; }
export interface OntologyInvariant { id: string; rule: string; blocking: boolean; domain: string; filePath: string; line?: number; }
export interface OntologyDocument {
  id: string;
  title: string;
  status: OntologyStatus;
  filePath: string;
  appliesTo: string[];
  rubricRefs: string[];
  responsibility?: string;
  subscopes?: OntologySubscope[];
  publicContracts?: OntologyPublicContract[];
  productInvariants?: OntologyInvariant[];
  concepts: OntologyConcept[];
  invariants: OntologyInvariant[];
  checks: E2eCheckItem[];
  metricTargets: MetricTarget[];
  playbook: OntologyPlaybookEntry[];
  contentHash: string;
}
export interface OntologyAuditIssue {
  severity: 'error' | 'warning';
  code: string;
  filePath: string;
  message: string;
  id?: string;
  line?: number;
}
export interface OntologyAuditResult {
  ontologyDir: string;
  totalDomains: number;
  activeDomains: number;
  totalConcepts: number;
  totalInvariants: number;
  totalChecks: number;
  totalMetrics: number;
  totalPlaybookEntries: number;
  errors: OntologyAuditIssue[];
  warnings: OntologyAuditIssue[];
  documents: OntologyDocument[];
}
export interface OntologyResolutionResult {
  matchedDocuments: OntologyDocument[];
  matchedPathsByDomain: Record<string, string[]>;
  concepts: OntologyConcept[];
  invariants: OntologyInvariant[];
  checks: E2eCheckItem[];
  metricTargets: MetricTarget[];
  playbook: OntologyPlaybookEntry[];
  ontologyHash: string;
}

export interface EvalCacheConfig {
  enabled?: boolean;
  ttlHours?: number;
  maxEntries?: number;
  shortCircuitOnMetricFail?: boolean;
}
export type EvalCacheKind = 'e2e' | 'review' | 'semantic-contract';
export interface EvalCacheKeyInputs {
  kind: EvalCacheKind;
  diffHash: string;
  ontologyHash: string;
  evidenceHash: string;
  specHash: string;
  configFingerprint: string;
}
export interface EvalCacheEntry<T = unknown> {
  schemaVersion: 'crucible-eval-cache-v1';
  kind: EvalCacheKind;
  cacheKey: string;
  diffHash: string;
  ontologyHash: string;
  evidenceHash: string;
  specHash: string;
  configFingerprint: string;
  slug?: string;
  createdAt: string;
  lastHitAt?: string;
  hitCount: number;
  payload: T;
}
export interface EvalCacheStats {
  enabled: boolean;
  ttlHours: number;
  maxEntries: number;
  shortCircuitOnMetricFail: boolean;
  totalEntries: number;
  e2eEntries: number;
  blindEntries: number;
  semanticContractEntries?: number;
  totalHits: number;
  oldestEntryAt: string | null;
  newestEntryAt: string | null;
}

export type AutoAcceptOracleGuardAction = 'review' | 'skip' | 'off';

export interface AutoAcceptConfig {
  enabled?: boolean;
  maxComplexity?: TaskComplexity;
  requireReview?: boolean;
  reuseReview?: boolean;
  evaluatorGuard?: AutoAcceptOracleGuardAction;
}

export type OracleIntegrityTriggerKind =
  | 'existing-test-modified-out-of-scope'
  | 'test-skipped-or-disabled'
  | 'test-assertion-removed'
  | 'test-operator-relaxed'
  | 'test-threshold-relaxed'
  | 'default-setting-flipped'
  | 'resume-contract-changed'
  | 'prior-verify-failed';

export type OracleTestRefactoringIntent = 'consolidate' | 'retire' | 'migrate-to-semantic';

export interface OracleAuthorizedTestAction { target: string; isGlob: boolean; intent: OracleTestRefactoringIntent; line?: number; }

export interface OracleIntegritySignal { kind: OracleIntegrityTriggerKind; filePath?: string; line?: number; summary: string; detail?: string; }

export interface OracleIntegrityReport { triggered: boolean; signals: OracleIntegritySignal[]; summary: string; inspectedTestFiles: number; inspectedConfigFiles: number; waivedSignals?: OracleIntegritySignal[]; authorizedTestActions?: OracleAuthorizedTestAction[]; }

export type ForgeAutoAcceptStatus = 'merged' | 'skipped' | 'failed';
export interface ForgeAutoAcceptResult {
  status: ForgeAutoAcceptStatus;
  mergedCommitSha?: string;
  pendingEvaluators?: string[];
  rootBuildRan?: boolean;
  reason?: string;
  error?: string;
  escalatedToBlind?: boolean;
  oracleTriggers?: OracleIntegrityTriggerKind[];
}

export interface SpecLintConfig {
  blockRunOnErrors?: boolean;
}

export interface SurgeonAdaptiveTimeoutConfig {
  enabled?: boolean;
  extensionMs?: number;
  maxExtensions?: number;
  hardTimeoutMs?: number;
  silenceThresholdMs?: number;
  grayZoneLlm?: boolean;
  llmTimeoutMs?: number;
}

export interface SoftTimeoutContext {
  elapsedMs: number;
  softTimeoutMs: number;
  hardTimeoutMs?: number;
  extensionCount: number;
  stdoutLength: number;
  stderrLength: number;
  pid?: number;
  lastOutputAgeMs?: number;
}

export type SoftTimeoutDecision =
  | { action: 'extend'; extendMs: number; reason?: string }
  | { action: 'stop'; reason?: string };

export type TestHygieneMode = 'off' | 'advisory' | 'blocking';
export type TestHygieneMirrorKind = 'source-text-grep' | 'verbatim-style-or-shader-mirror' | 'excessive-mocking';
export interface TestHygieneConfig {
  mode?: TestHygieneMode;
  testRoots?: string[];
  extensions?: string[];
  excludeDirs?: string[];
  maxTestToProdRatio?: number;
  maxLinesPerTestFile?: number;
  maxTaskNetTestLines?: number;
  maxNewTestFilesPerTask?: number;
  detectMirrorPatterns?: boolean;
  maxMocksPerTestFile?: number;
}
export interface TestHygieneFileEntry { file: string; lines: number; }
export interface TestHygieneMirrorFinding {
  file: string; line: number; kind: TestHygieneMirrorKind; excerpt: string;
}
export interface TestHygieneSnapshot {
  mode: TestHygieneMode;
  testFiles: number;
  testLines: number;
  productionFiles: number;
  productionLines: number;
  testToProdRatio: number;
  oversizedTestFiles: TestHygieneFileEntry[];
  largestTestFiles: TestHygieneFileEntry[];
  mirrorFindings: TestHygieneMirrorFinding[];
  totalMirrorFindings: number;
  warnings: string[];
}
export interface TestHygieneTaskDiffReport {
  mode: TestHygieneMode;
  netAddedTestLines: number;
  touchedTestFiles: string[];
  newTestFiles: string[];
  hasExistingTestSuite: boolean;
  mirrorFindings: TestHygieneMirrorFinding[];
  totalMirrorFindings: number;
  warnings: string[];
}

export type ForgeVerifyTier = 'fast' | 'full';
export type DebtScanMode = 'auto' | 'prompt' | 'off';
export type DebtScanRotation = 'hotspots' | 'subsystems' | 'hybrid';
export interface DebtScanConfig {
  mode?: DebtScanMode;
  mergeInterval?: number;
  rotation?: DebtScanRotation;
  cooldownDays?: number;
  maxCandidates?: number;
  evaluator?: string;
}

export interface ForgeConfig {
  defaultReview?: boolean;
  verifyTier?: ForgeVerifyTier;
  maxReviewFixes?: number;
  reviewEvaluators?: string[];
  scout?: ForgeScoutConfig;
}

export type IntegrationMode = 'streaming' | 'atomic';

export interface CrucibleConfig {
  environment?: import('./infrastructure/environment/environment-profile.js').EnvironmentConfig;
  schemaVersion: 'crucible-config-v1'; maxProductionLines: number; maxTaskNetLines?: number; defaultReviewMode: BlindMode; maxBundleBytes: number;
  evaluatorTimeoutMs: number; minBlockingSeverity: SeverityLevel; allowDisjointRebaseReviewReuse?: boolean; allowDisjointRebaseFastVerify?: boolean;
  integrationMode?: IntegrationMode; deferredIntegrationReview?: boolean;
  run?: ForgeConfig;
  healthScan?: DebtScanConfig;
  worker: { provider: ProviderKind; model: string; effort: string; timeoutMs?: number; adaptiveTimeout?: SurgeonAdaptiveTimeoutConfig };
  autoDomainWorkers?: boolean;
  evaluators: EvaluatorConfig[];
  reviewProfiles?: Partial<Record<TaskComplexity, ReviewProfileConfig>>;
  paths?: PathsConfig; loc?: LocConfig; verifyCommands?: VerifyCommandConfig[]; verifyLockLimits?: Record<string, number>; worktree?: WorktreeConfig;
  auditExcludeGlobs?: string[]; auditIncludeTests?: boolean; cost?: CostConfig; models?: ModelsConfig; dashboard?: DashboardConfig; e2e?: E2eConfig;
  reviewConsensus?: BlindConsensusConfig; context?: ContextPackConfig; writeGuard?: WriteGuardConfig;
  rules?: OntologyConfig; subsystems?: SubsystemConfig[]; evalCache?: EvalCacheConfig; autoMerge?: AutoAcceptConfig;
  specLint?: SpecLintConfig; semanticContracts?: SemanticContractConfig; testQuality?: TestHygieneConfig;
  structureChecks?: StructuralRatchetConfig;
  inspector?: InspectorConfig;
}

export interface AuditFinding {
  id: string; severity: SeverityLevel; category: IssueCategory; filePath: string; summary: string; action: string;
}
export interface VisualComparison {
  view: number;
  verdict: 'PASS' | 'FAIL' | 'UNSURE';
  observation: string;
}
export interface VisualReviewEvidence {
  candidateSha: string;
  presetId: string;
  configHash: string;
  artifactDir: string;
  baseCapture?: { sha: string; artifactDir: string; hashes: string[] };
  additionalCaptures?: { presetId: string; artifactDir: string }[];
  pairs: { output: string; targetHash: string; candidateHash: string; sequence?: boolean }[];
}
export interface AuditModelOutput {
  visualComparisons?: VisualComparison[];
  recommendation: VerdictRecommendation; conceptualIntegrityScore: number; summary: string; discardRationale: string | null; findings: AuditFinding[];
  productAlerts?: ProductQualityAlertFinding[];
}
export type ProductQualityAlertCategory =
  | 'requirement-contradiction'
  | 'cross-domain-regression'
  | 'product-invariant-gap'
  | 'contract-gap'
  | 'non-convergence'
  | 'integrity-anomaly';
export interface ProductQualityAlertFinding {
  id: string;
  category: ProductQualityAlertCategory;
  affectedWorkOrders: string[];
  affectedDomains: string[];
  productImpactSummary: string;
  contractGap: string;
  options: string[];
}
export interface BlackboxModelOutput { targetedRisks: string[]; testFileContent: string; }
export interface BlackboxExecutionOutcome {
  compiled: boolean; executed: boolean; passedTests: number; failedTests: number; failureSummary: string | null; generatedTestRelPath: string;
}

export interface StagedVisualAttachment {
  attachmentId: string;
  order: number;
  mediaType: string;
  sizeBytes: number;
  sha256: string;
  stagedPath: string;
  stagedRelPath: string;
}

export interface EvaluatorTrialResult {
  evaluatorId: string; label: string; provider: ProviderKind; model: string; effort: string;
  required: boolean; quotaExempt: boolean; status: EvaluatorStatus; durationMs: number; observedModel: string | null;
  fallbackFrom?: ProviderKind; fallbackReason?: string;
  quotaReason: string | null; errorMessage: string | null; audit: AuditModelOutput | null;
  blackbox: { generated: BlackboxModelOutput; outcome: BlackboxExecutionOutcome; promptHash?: string } | null;
  visualEvaluationStatus?: 'evaluated' | 'unavailable';
  visualEvaluationReason?: string;
  visualAttachmentsHash?: string;
  usage?: TokenUsage;
}

export interface TaskContract {
  schemaVersion: 'crucible-contract-v1';
  slug: string;
  baseRef: string;
  specHash: string;
  verifyConfigHash: string;
  hasExplicitTargetScope: boolean;
  createdAt: string;
}
export type GateReceiptE2eStatus = 'not-required' | 'pending' | 'passed' | 'failed';
export type GateReceiptSemanticContractStatus = 'not-required' | 'pending' | 'passed' | 'failed';
export interface GateReceipt {
  schemaVersion: 'crucible-receipt-v1';
  baseSha: string;
  candidateSha: string;
  contractHash: string;
  verifyConfigHash: string;
  surfaceHash: string;
  governanceApplied: boolean;
  writeGuardMode: WriteGuardMode;
  writeGuardEnabled: boolean;
  e2eStatus: GateReceiptE2eStatus;
  semanticContractStatus?: GateReceiptSemanticContractStatus;
  verifiedAt: string;
}
export interface VerifyStepResult { step: 'loc-cap' | (string & {}); passed: boolean; durationMs: number; detail: string; skipped?: boolean; }
export interface VerifyStepDurationEntry { step: string; durationMs: number; passed: boolean; skipped?: boolean; }
export interface VerificationResult {
  /** Configuration at verification start, for direct handoff before receipt issuance. */
  verifyConfigHash?: string;
  targetDir: string; passed: boolean; productionFiles: number; productionLines: number; maxProductionLines: number; steps: VerifyStepResult[];
  contractHash?: string;
  gateReceipt?: GateReceipt;
  testHygiene?: TestHygieneTaskDiffReport;
  structuralRatchet?: StructuralRatchetReport;
}
export interface TaskStatusRecord {
  slug: string;
  phase: 'STARTED' | 'WORKER_RUNNING' | 'VERIFIED_READY' | 'VERIFY_FAILED' | 'REVIEW_RUNNING' | 'REVIEW_PASSED' | 'REVIEW_ACTION_NEEDED';
  baseRef?: string;
  headSha: string | null;
  verifiedSha: string | null;
  verifyPassed: boolean | null;
  verifyAttempts: number;
  effortExcludedFailures?: number;
  lastConversationId?: string | null;
  initialHeadSha?: string | null;
  resumeCount?: number;
  lastExitReason?: 'completed' | 'timeout' | 'verify_failed' | 'quota' | 'breaker' | 'crash';
  lastLogPath?: string;
  verification?: VerificationResult;
  contractHash?: string;
  gateReceipt?: GateReceipt;
  note: string;
  startedAt?: string;
  updatedAt: string;
}
export interface TrialRecord {
  noChange?: { rationale: string; files: string[] };
  schemaVersion: 'crucible-task-review-v1'; slug: string; specPath: string; workOrderSnapshot?: string; baseRef: string; baseCommitSha: string; candidateCommitSha: string;
  mergedCommitSha: string | null; mode: BlindMode; roundCount?: number; quickOnly?: boolean; zeroContext?: boolean; bundleTruncated?: boolean; omittedFiles?: string[];
  requiredDiffTruncated?: boolean; blackboxDegraded?: boolean; blackboxDegradedReason?: string;
  visualAttachmentIds?: string[]; visualAttachmentsHash?: string; visualEvaluationStatus?: 'evaluated' | 'unavailable'; visualEvaluationReason?: string;
  visualReview?: VisualReviewEvidence;
  chatReview?: { sessionId: string; scopeHash: string };
  chatGateFailure?: string;
  deterministicPassed: boolean; overallRecommendation: VerdictRecommendation;
  canMerge: boolean; postMergeRegression: boolean; pendingEvaluators: string[]; evaluatorResults: EvaluatorTrialResult[];
  consensus?: BlindConsensusRecord;
  cacheHit?: boolean; cacheKey?: string;
  createdAt: string; updatedAt: string;
}
export interface RunnerRequest {
  model: string; effort: string; prompt: string; jsonSchema: Record<string, unknown>; timeoutMs: number; env?: NodeJS.ProcessEnv;
  resumeConversationId?: string;
  visualAttachments?: readonly StagedVisualAttachment[];
  stagingDir?: string;
}
export interface RunnerSuccess { parsedJson: unknown; observedModel: string | null; usage?: TokenUsage; conversationId?: string | null; toolCallCount?: number; }
export interface BinaryResolution { provider: ProviderKind; executablePath: string | null; source: 'env' | 'path' | 'known-location' | 'missing'; }
export interface SurgeonProgressEvent {
  kind: 'init' | 'tool' | 'result';
  stepIndex?: number;
  toolName?: string;
  state?: 'running' | 'done' | 'error';
  detail?: string;
  conversationId?: string;
  model?: string;
  isError?: boolean;
}
export interface SurgeonRequest {
  worktreePath: string;
  model: string;
  effort: string;
  prompt: string;
  provider?: ProviderKind;
  mode?: 'accept-edits' | 'auto' | 'plan';
  resumeConversationId?: string;
  timeoutMs: number;
  hardTimeoutMs?: number;
  onSoftTimeout?: (ctx: SoftTimeoutContext) => SoftTimeoutDecision | Promise<SoftTimeoutDecision>;
  env?: NodeJS.ProcessEnv;
  onProgress?: (event: SurgeonProgressEvent) => void;
  codexHomeDir?: string;
  visualAttachments?: readonly StagedVisualAttachment[];
}
export interface SurgeonResult {
  outcome?: 'CHANGED' | 'NO_CHANGE_NEEDED' | 'BLOCKED';
  rationale?: string;
  inspectedFiles?: string[];
  summary: string;
  filesTouched: string[];
  conversationId: string | null;
  observedModel?: string;
  usage?: TokenUsage;
}

export type ConsultStance = 'AGREE_FIX' | 'AGREE_DEFER' | 'AGREE_MERGE' | 'AGREE_CANCEL' | 'DISSENT';
export type ConsultSpeaker = 'user' | 'codex' | 'antigravity';

export interface ConsultTurnRecord {
  turn: number;
  speaker: ConsultSpeaker;
  content: string;
  timestamp: string;
  stance?: ConsultStance;
  model?: string;
  steps?: string[];
  usage?: TokenUsage;
}

export interface ConsultSessionRecord {
  schemaVersion: 'crucible-consult-v1';
  sessionId: string;
  slug?: string;
  cwd: string;
  codexHomeDir: string;
  codexThreadId?: string;
  antigravityConversationId?: string;
  model?: string;
  effort?: string;
  createdAt: string;
  updatedAt: string;
  turns: ConsultTurnRecord[];
}

export type DebateVerdict = 'CONSENSUS' | 'DEADLOCK';

export interface DebateRoundRecord {
  round: number;
  codexContent: string;
  codexStance: ConsultStance | null;
  antigravityContent: string;
  antigravityStance: ConsultStance | null;
  agreedStance: Exclude<ConsultStance, 'DISSENT'> | null;
  codexUsage?: TokenUsage;
  antigravityUsage?: TokenUsage;
  timestamp: string;
}

export interface DebateResult {
  sessionId: string;
  slug?: string;
  topic: string;
  verdict: DebateVerdict;
  consensusStance: Exclude<ConsultStance, 'DISSENT'> | null;
  maxRounds: number;
  rounds: DebateRoundRecord[];
  summary: string;
  createdAt: string;
  completedAt: string;
}

export type TaskKind = 'explore' | 'build' | 'refine' | 'consolidate';
export type MetricOperator = '>=' | '<=' | '>' | '<';

export interface MetricTarget {
  key: string;
  operator: MetricOperator;
  target: number;
  unit?: string;
  source?: string;
}

export type OntologyPlaybookKind = 'WORKED' | 'DEAD_END';

export interface OntologyPlaybookEntry {
  kind: OntologyPlaybookKind;
  ref: string;
  summary: string;
}

export interface E2eStoredResultRecord {
  schemaVersion: 'crucible-e2e-result-v1';
  slug: string;
  timestamp: string;
  passed: boolean;
  evaluatorProvider?: ProviderKind;
  evaluatorModel?: string;
  routingTier?: EvalRoutingTier;
  attachedMediaCount?: number;
  attachedMediaBytes?: number;
  evidenceFiles: E2eEvidenceFile[];
  truncatedEvidenceCount: number;
  evalOutput: E2eEvalOutput | null;
  blockingFindings: E2eFinding[];
  reportRelPath?: string;
  evidenceDirRelPath?: string;
  cacheHit?: boolean;
  cacheKey?: string;
}

export interface MetricMeasurement {
  key: string;
  operator: MetricOperator;
  target: number;
  unit?: string;
  source?: string;
  value: number | null;
  passed: boolean | null;
  error?: string;
}

export type SubsystemSource = 'config' | 'ontology' | 'cost-artifact';
export type SubsystemFreshness = 'fresh' | 'stale' | 'missing';
export type SubsystemVerdict = 'pass' | 'fail' | 'unknown';
export type SubsystemHealth = 'healthy' | 'failing' | 'stale' | 'missing';

export interface SubsystemConfig {
  id: string; label?: string; globs: string[]; evidenceGlobs?: string[];
  verifyCommand?: string; ontologyDomains?: string[];
}
export interface SubsystemCodeChangeInfo {
  sha: string; shortSha: string; timestamp: string; subject: string; filePath: string;
}
export interface SubsystemEvidenceMediaItem {
  relPath: string; kind: E2eEvidenceKind; bytes: number; source: 'e2e-result' | 'workspace';
  timestamp: string; available: boolean; mediaPath?: string; slug?: string;
}
export interface SubsystemEvidenceRecord {
  id: string; source: 'e2e-result' | 'verify' | 'workspace'; timestamp: string; commitSha: string | null;
  verdict: SubsystemVerdict; summary?: string; slug?: string;
  checksPassed: number; checksTotal: number; blockingFailures: number; metricsPassed: number; metricsTotal: number;
  media: SubsystemEvidenceMediaItem[];
}
export interface VerifyEvidenceReceipt {
  schemaVersion: 'crucible-verify-evidence-v1';
  slug: string;
  timestamp: string;
  commitSha: string | null;
  passed: boolean;
  accepted?: boolean;
  mergeVerification?: { mode: 'reused' | 'fast' | 'full'; reason: string };
  changedFiles: string[];
  steps: Array<{ step: string; passed: boolean; durationMs: number; skipped?: boolean }>;
}
export interface SubsystemOntologyDomainSummary {
  id: string; title: string; status: OntologyStatus; filePath: string;
  conceptCount: number; invariantCount: number; blockingInvariantCount: number;
  checkCount: number; metricCount: number; playbookCount: number;
}
export interface SubsystemBoardEntry {
  id: string; label: string; source: SubsystemSource; globs: string[]; evidenceGlobs: string[]; verifyCommand?: string;
  fileCount: number; dirtyCodeFiles: string[]; freshness: SubsystemFreshness; freshnessReason: string;
  latestVerdict: SubsystemVerdict; health: SubsystemHealth; commitsSinceEvidence: number;
  latestCodeChange: SubsystemCodeChangeInfo | null; latestEvidence: SubsystemEvidenceRecord | null;
  recentEvidence: SubsystemEvidenceRecord[]; latestVisualMedia: SubsystemEvidenceMediaItem[];
  ontologyDomains: SubsystemOntologyDomainSummary[];
  invariantCount: number; checkCount: number; metricCount: number;
}
export interface SubsystemsBoardTotals {
  totalSubsystems: number; freshCount: number; staleCount: number; missingCount: number;
  passingCount: number; failingCount: number; unknownVerdictCount: number; totalVisualEvidence: number;
  ontologyDomainsTotal: number; ontologyDomainsActive: number; ontologyErrors: number; ontologyWarnings: number;
}
export interface SubsystemsBoardSnapshot {
  generatedAt: string; headSha: string | null; headShortSha: string;
  totals: SubsystemsBoardTotals; subsystems: SubsystemBoardEntry[];
  ontologyAudit: { ontologyDir: string; totalDomains: number; activeDomains: number; errorCount: number; warningCount: number; issues: OntologyAuditIssue[]; };
}

export type SpecLintSeverity = 'error' | 'warning';
export interface SpecLintIssue {
  severity: SpecLintSeverity;
  code: string;
  message: string;
  line?: number;
}
export interface SpecLintResult {
  specPath?: string;
  slug: string;
  passed: boolean;
  errors: SpecLintIssue[];
  warnings: SpecLintIssue[];
  coreFileCount: number;
  testFileCount: number;
  boundDomains: string[];
  blockingInvariantCount: number;
  parsedComplexity?: TaskComplexity;
  parsedTaskKind?: TaskKind;
  existingTestLocked?: boolean;
}

export type KnowledgeCardKind = 'decision' | 'architecture' | 'pitfall' | 'convention' | 'runbook';
export type KnowledgeCardStatus = 'active' | 'deprecated';
export type KnowledgeFreshness = 'fresh' | 'stale' | 'unanchored' | 'deprecated';
export interface KnowledgeStaleAnchor { path: string; expectedBlob: string | null; actualBlob: string | null; reason: 'modified' | 'missing' | 'untracked'; }
export type KnowledgeCardAudience = 'orchestrator' | 'implementation';
export interface KnowledgeCard {
  id: string; title: string; kind: KnowledgeCardKind; status: KnowledgeCardStatus; audience?: KnowledgeCardAudience; feature?: string; subsystem?: string;
  tags: string[]; anchors: string[]; anchorBlobs: Record<string, string>; updatedAt: string; body: string; relPath: string; bodyChars: number;
}
export interface KnowledgeCardEvaluation { card: KnowledgeCard; freshness: KnowledgeFreshness; staleAnchors: KnowledgeStaleAnchor[]; }
export interface KnowledgeSearchQuery {
  query?: string; paths?: readonly string[]; kinds?: readonly KnowledgeCardKind[]; feature?: string; subsystem?: string;
  subsystems?: readonly string[]; allowUnscopedSubsystem?: boolean; allowExactAnchorMatch?: boolean; minScore?: number;
  tags?: readonly string[]; includeStale?: boolean; includeDeprecated?: boolean; limit?: number; maxChars?: number;
}
export interface KnowledgeSearchHit {
  card: KnowledgeCard; freshness: KnowledgeFreshness; staleAnchors: KnowledgeStaleAnchor[];
  score: number; matchedPaths: string[]; matchedTerms: string[]; matchedTags: string[];
}
export interface KnowledgeSearchResult {
  hits: KnowledgeSearchHit[]; totalIndexed: number; skippedStale: number; skippedDeprecated: number; cacheHit: boolean;
}
export interface KnowledgeAuditIssue { severity: 'error' | 'warning'; code: string; cardId: string; message: string; }
export interface KnowledgeAuditResult {
  totalCards: number; freshCount: number; staleCount: number; unanchoredCount: number; deprecatedCount: number;
  passed: boolean; errors: KnowledgeAuditIssue[]; warnings: KnowledgeAuditIssue[]; cards: KnowledgeCardEvaluation[];
}
