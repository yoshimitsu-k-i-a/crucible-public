import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseSpecForPlan } from '../../intelligence/indexing/code-index-spec.js';
import { assertSafeSlug, globToRegExp, resolveForgeConfig } from '../../config.js';
import type {
  CrucibleConfig,
  E2eRubricConfig,
  GateReceipt,
  GateReceiptE2eStatus,
  GateReceiptSemanticContractStatus,
  ModelSpecConfig,
  TaskContract,
  VerificationResult,
} from '../../types.js';

export type { GateReceipt, GateReceiptE2eStatus, GateReceiptSemanticContractStatus, TaskContract };

export type VerifyConfigHashInput =
  Pick<CrucibleConfig, 'verifyCommands' | 'maxTaskNetLines' | 'writeGuard'> &
  Partial<Pick<CrucibleConfig, 'maxProductionLines' | 'e2e' | 'semanticContracts' | 'minBlockingSeverity' | 'maxBundleBytes' | 'run'>>;

export interface ExpectedGateStatuses {
  e2eStatus: 'not-required' | 'passed';
  semanticContractStatus: 'not-required' | 'passed';
}

export interface GateReceiptBindingExpected {
  baseSha: string;
  candidateSha: string;
  contractHash: string;
  verifyConfigHash: string;
  surfaceHash: string;
}

const VERIFICATION_SURFACE_RE =
  /^(?:package\.json|crucible\.config\.json|tsconfig(?:\.[^/]+)?\.json|vitest(?:\.[^/]+)?\.config\.[^/]+|jest(?:\.[^/]+)?\.config\.[^/]+)$/i;
const DEFAULT_MAX_EVIDENCE_FILES = 16;
const DEFAULT_MAX_TEXT_BYTES_PER_FILE = 32_768;
const DEFAULT_MAX_MEDIA_FILES = 6;
const DEFAULT_MAX_MEDIA_BYTES = 20 * 1024 * 1024;
const SEMANTIC_CONTRACTS_HEADING_RE = /\bSemantic\s+Contracts?\b/i;
const RUBRIC_REF_LINE_RE = /^\s*(?:-\s*)?(?:\*{1,2}Rubrics:\*{1,2}|\*{1,2}Rubrics\*{1,2}:|Rubrics:)\s*(.+)$/i;
const IGNORED_REF_TOKENS = new Set(['none', 'なし', '-']);
const CHECK_ITEM_RE = /^\s*-\s+(?:\[(blocking|advisory)\]\s+)?`([A-Za-z0-9][A-Za-z0-9._-]{0,79})`\s*\|\s*(.+)$/i;
const E2E_STEPS = new Set(['e2e-command', 'e2e-eval', 'e2e-metrics']);
const SEMANTIC_STEPS = new Set(['semantic-contracts']);

const sha256Hex = (input: string | Buffer): string => createHash('sha256').update(input).digest('hex');

const normalizeRel = (raw: string): string =>
  raw.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');

const canonicalizeJson = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const child = (value as Record<string, unknown>)[key];
      if (child !== undefined) out[key] = canonicalizeJson(child);
    }
    return out;
  }
  return value;
};

/** Returns true iff `relPath` is a root-level Verification Surface file. */
export function isVerificationSurfacePath(relPath: string): boolean {
  const norm = normalizeRel(relPath);
  return Boolean(norm) && !norm.includes('/') && VERIFICATION_SURFACE_RE.test(norm);
}

const normalizeModelSpec = (spec?: ModelSpecConfig) =>
  spec ? { effort: spec.effort, model: spec.model, provider: spec.provider } : null;

const normalizeEffectiveRubric = (rubric?: E2eRubricConfig) => ({
  dir: normalizeRel(rubric?.dir ?? 'docs/rubrics') || 'docs/rubrics',
  maxChecksPerDomain: rubric?.maxChecksPerDomain ?? 15,
  maxChecksPerTask: rubric?.maxChecksPerTask ?? 20,
  maxCriterionChars: rubric?.maxCriterionChars ?? 180,
  staleAfterSpecs: rubric?.staleAfterSpecs ?? 10,
});

/** Computes a deterministic SHA-256 hash of verification-relevant Crucible config settings. */
export function computeVerifyConfigHash(config: VerifyConfigHashInput): string {
  const effectiveRubric = normalizeEffectiveRubric(config.e2e?.criteria);
  const effectiveE2e = !config.e2e || config.e2e.enabled === false
    ? { enabled: false }
    : {
        command: config.e2e.command ?? null,
        enabled: true,
        evaluator: normalizeModelSpec(config.e2e.evaluator),
        evidenceGlobs: (config.e2e.evidenceGlobs ?? []).map(normalizeRel),
        maxEvidenceFiles: config.e2e.maxEvidenceFiles ?? DEFAULT_MAX_EVIDENCE_FILES,
        maxMediaBytes: config.e2e.maxMediaBytes ?? DEFAULT_MAX_MEDIA_BYTES,
        maxMediaFiles: config.e2e.maxMediaFiles ?? DEFAULT_MAX_MEDIA_FILES,
        maxTextBytesPerFile: config.e2e.maxTextBytesPerFile ?? DEFAULT_MAX_TEXT_BYTES_PER_FILE,
        minBlockingSeverity: config.e2e.minBlockingSeverity ?? config.minBlockingSeverity ?? 4,
        protectedPaths: (config.e2e.protectedPaths ?? []).map(normalizeRel),
        requireEvidence: config.e2e.requireEvidence ?? false,
        rubric: effectiveRubric,
        textEvaluator: normalizeModelSpec(config.e2e.textEvaluator),
        whenChanged: (config.e2e.whenChanged ?? []).map(normalizeRel),
      };
  const effectiveSemanticContracts = config.semanticContracts?.enabled === false
    ? { enabled: false }
    : {
        attachMedia: config.semanticContracts?.attachMedia ?? 'auto',
        baselineManifestPaths: (config.semanticContracts?.baselineManifestPaths ?? []).map(normalizeRel),
        enabled: true,
        evaluator: normalizeModelSpec(config.semanticContracts?.evaluator),
        maxBundleBytes: config.semanticContracts?.maxBundleBytes ?? config.maxBundleBytes ?? null,
        maxMediaBytes: config.semanticContracts?.maxMediaBytes ?? DEFAULT_MAX_MEDIA_BYTES,
        maxMediaFiles: config.semanticContracts?.maxMediaFiles ?? DEFAULT_MAX_MEDIA_FILES,
        mediaEvaluator: normalizeModelSpec(config.semanticContracts?.mediaEvaluator),
        rubric: effectiveRubric,
      };
  const payload = {
    e2e: effectiveE2e,
    ...(config.maxProductionLines && config.maxProductionLines > 0 ? { maxProductionLines: config.maxProductionLines } : {}),
    maxTaskNetLines: config.maxTaskNetLines ?? null,
    semanticContracts: effectiveSemanticContracts,
    verifyTier: resolveForgeConfig(config).verifyTier,
    // Older npm fallback receipts could record fast-only builds as complete.
    ...(!config.verifyCommands ? { npmFallbackTierVersion: 2 } : {}),
    verifyCommands: (config.verifyCommands ?? []).map((cmd) => ({
      command: cmd.command,
      lockGroup: cmd.lockGroup ?? null,
      name: cmd.name,
      tier: cmd.tier ?? null,
      ...(cmd.skipWhenOnly ? { skipWhenOnly: cmd.skipWhenOnly } : {}),
      whenChanged: cmd.whenChanged ?? [],
    })),
    writeGuard: {
      workOrderTestsRequireScope: true,
      allowExistingTestFiles: config.writeGuard?.allowExistingTestFiles ?? false,
      allowTestFiles: config.writeGuard?.allowTestFiles ?? true,
      extraAllowedGlobs: [...(config.writeGuard?.extraAllowedGlobs ?? [])],
      extraForbiddenGlobs: [...(config.writeGuard?.extraForbiddenGlobs ?? [])],
      mode: config.writeGuard?.mode ?? 'scoped-strict',
    },
  };
  return sha256Hex(JSON.stringify(canonicalizeJson(payload)));
}

/** Computes a deterministic SHA-256 hash over root-level Verification Surface files in `worktreePath`. */
export function computeVerificationSurfaceHash(worktreePath: string): string {
  const hash = createHash('sha256');
  if (!fs.existsSync(worktreePath)) return hash.digest('hex');
  const entries = fs
    .readdirSync(worktreePath, { withFileTypes: true })
    .filter((entry) => !entry.isSymbolicLink() && entry.isFile() && isVerificationSurfacePath(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => {
      const al = a.toLowerCase();
      const bl = b.toLowerCase();
      return al < bl ? -1 : al > bl ? 1 : a < b ? -1 : a > b ? 1 : 0;
    });
  for (const name of entries) {
    hash.update(name.toLowerCase(), 'utf8');
    hash.update('\0');
    hash.update(fs.readFileSync(path.join(worktreePath, name)));
    hash.update('\0');
  }
  return hash.digest('hex');
}

/** Builds a `TaskContract` and deterministic `contractHash` (excluding `createdAt`). */
export function buildTaskContract(params: {
  slug: string;
  baseRef: string;
  specMarkdown: string;
  config: VerifyConfigHashInput;
  createdAt?: string;
}): { contract: TaskContract; contractHash: string } {
  const normalizedSpec = params.specMarkdown.replace(/\r\n?/g, '\n').trim();
  const parsed = parseSpecForPlan(params.specMarkdown);
  const specHash = sha256Hex(normalizedSpec);
  const verifyConfigHash = computeVerifyConfigHash(params.config);
  const hasExplicitTargetScope = parsed.allowedFiles.length > 0 || parsed.allowedGlobs.length > 0;
  const contract: TaskContract = {
    schemaVersion: 'crucible-contract-v1',
    slug: params.slug,
    baseRef: params.baseRef,
    specHash,
    verifyConfigHash,
    hasExplicitTargetScope,
    createdAt: params.createdAt ?? new Date().toISOString(),
  };
  const contractHash = sha256Hex(
    JSON.stringify(
      canonicalizeJson({
        schemaVersion: contract.schemaVersion,
        slug: contract.slug,
        baseRef: contract.baseRef,
        specHash: contract.specHash,
        verifyConfigHash: contract.verifyConfigHash,
        hasExplicitTargetScope: contract.hasExplicitTargetScope,
      }),
    ),
  );
  return { contract, contractHash };
}

/** Builds a policy-bound `GateReceipt`. */
export function buildGateReceipt(
  params: Omit<GateReceipt, 'schemaVersion' | 'verifiedAt'> & { verifiedAt?: string },
): GateReceipt {
  return {
    schemaVersion: 'crucible-receipt-v1',
    baseSha: params.baseSha,
    candidateSha: params.candidateSha,
    contractHash: params.contractHash,
    verifyConfigHash: params.verifyConfigHash,
    surfaceHash: params.surfaceHash,
    governanceApplied: params.governanceApplied,
    writeGuardMode: params.writeGuardMode,
    writeGuardEnabled: params.writeGuardEnabled,
    e2eStatus: params.e2eStatus,
    semanticContractStatus: params.semanticContractStatus ?? 'not-required',
    verifiedAt: params.verifiedAt ?? new Date().toISOString(),
  };
}

/** Validates a persisted `GateReceipt` against expected base/candidate SHAs, hashes, and policy flags. */
export function matchesGateReceipt(
  receipt: GateReceipt | undefined,
  expected: GateReceiptBindingExpected & {
    e2eStatus?: GateReceiptE2eStatus;
    semanticContractStatus?: GateReceiptSemanticContractStatus;
  },
): { ok: boolean; reason?: string } {
  if (!receipt) return { ok: false, reason: 'missing gate receipt' };
  if (receipt.schemaVersion !== 'crucible-receipt-v1') {
    return { ok: false, reason: `unsupported receipt schemaVersion: ${String(receipt.schemaVersion)}` };
  }
  if (receipt.governanceApplied !== true) return { ok: false, reason: 'governance guard was not applied' };
  if (receipt.writeGuardEnabled !== true) return { ok: false, reason: 'write guard was disabled' };
  if (receipt.e2eStatus === 'failed') return { ok: false, reason: 'Layer-2 E2E verification failed' };
  if (receipt.e2eStatus === 'pending') return { ok: false, reason: 'Layer-2 E2E verification pending' };
  if (receipt.e2eStatus !== 'not-required' && receipt.e2eStatus !== 'passed') {
    return { ok: false, reason: `invalid e2eStatus: ${String(receipt.e2eStatus)}` };
  }
  if (receipt.semanticContractStatus === undefined) {
    return { ok: false, reason: 'legacy gate receipt missing semanticContractStatus' };
  }
  if (receipt.semanticContractStatus === 'failed') {
    return { ok: false, reason: 'Semantic contract verification failed' };
  }
  if (receipt.semanticContractStatus === 'pending') {
    return { ok: false, reason: 'Semantic contract verification pending' };
  }
  if (receipt.semanticContractStatus !== 'not-required' && receipt.semanticContractStatus !== 'passed') {
    return { ok: false, reason: `invalid semanticContractStatus: ${String(receipt.semanticContractStatus)}` };
  }
  if (expected.e2eStatus !== undefined && receipt.e2eStatus !== expected.e2eStatus) {
    return { ok: false, reason: 'e2eStatus mismatch' };
  }
  if (expected.semanticContractStatus !== undefined && receipt.semanticContractStatus !== expected.semanticContractStatus) {
    return { ok: false, reason: 'semanticContractStatus mismatch' };
  }
  if (receipt.baseSha !== expected.baseSha) return { ok: false, reason: 'baseSha mismatch' };
  if (receipt.candidateSha !== expected.candidateSha) return { ok: false, reason: 'candidateSha mismatch' };
  if (receipt.contractHash !== expected.contractHash) return { ok: false, reason: 'contractHash mismatch' };
  if (receipt.verifyConfigHash !== expected.verifyConfigHash) return { ok: false, reason: 'verifyConfigHash mismatch' };
  if (receipt.surfaceHash !== expected.surfaceHash) return { ok: false, reason: 'surfaceHash mismatch' };
  return { ok: true };
}

function specRequiresSemanticContracts(specMarkdown: string): boolean {
  let activeLevel: 2 | 3 | null = null;
  let inFence = false;
  for (const line of specMarkdown.split(/\r?\n/)) {
    if (/^\s*(?:```|~~~)/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const headingMatch = /^(#{1,6})\s+(.*)$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      if (activeLevel !== null && level <= activeLevel) activeLevel = null;
      if ((level === 2 || level === 3) && SEMANTIC_CONTRACTS_HEADING_RE.test(headingMatch[2]!)) activeLevel = level;
      continue;
    }
    if (activeLevel === null) continue;
    const refMatch = RUBRIC_REF_LINE_RE.exec(line);
    if (refMatch) {
      for (const rawToken of refMatch[1]!.split(/[,;]/)) {
        const cleaned = rawToken.trim().replace(/^`+|`+$/g, '').trim();
        if (cleaned && !IGNORED_REF_TOKENS.has(cleaned.toLowerCase())) return true;
      }
      continue;
    }
    const itemMatch = CHECK_ITEM_RE.exec(line);
    if (!itemMatch) continue;
    const rest = itemMatch[3]!.trim();
    const evMatch = /^(.*)\|\s*evidence:\s*(.*)$/i.exec(rest);
    if ((evMatch ? evMatch[1]! : rest).trim()) return true;
  }
  return false;
}

/** Deterministically resolves whether E2E and semantic contract gates are required for the candidate. */
export function resolveExpectedGateStatuses(params: {
  config: Pick<CrucibleConfig, 'e2e' | 'semanticContracts'>;
  specMarkdown: string;
  changedFiles?: readonly string[];
}): ExpectedGateStatuses {
  let e2eRequired = false;
  if (params.config.e2e && params.config.e2e.enabled !== false) {
    const globs = params.config.e2e.whenChanged;
    if (!globs?.length || params.changedFiles === undefined) {
      e2eRequired = true;
    } else {
      const normChanged = params.changedFiles.map((f) => f.replace(/\\/g, '/'));
      e2eRequired = globs.some((g) => {
        const re = globToRegExp(g);
        return normChanged.some((f) => re.test(f));
      });
    }
  }
  const semanticRequired =
    params.config.semanticContracts?.enabled !== false &&
    specRequiresSemanticContracts(params.specMarkdown);
  return {
    e2eStatus: e2eRequired ? 'passed' : 'not-required',
    semanticContractStatus: semanticRequired ? 'passed' : 'not-required',
  };
}

const hasFailedStep = (steps: VerificationResult['steps'] | undefined, names: ReadonlySet<string>): boolean =>
  Boolean(steps?.some((s) => !s.passed && names.has(s.step)));

/** Detects historical E2E / semantic contract failures persisted for the exact `candidateSha`. */
export function detectCandidateHistoricalGateFailures(
  status: { headSha?: string | null; gateReceipt?: GateReceipt; verification?: VerificationResult } | null | undefined,
  candidateSha: string,
): { e2eFailed: boolean; semanticContractFailed: boolean } {
  const receipt = getStatusGateReceipt(status);
  const steps = status?.verification?.steps;
  if (receipt?.candidateSha === candidateSha) {
    return {
      e2eFailed: receipt.e2eStatus === 'failed',
      semanticContractFailed:
        receipt.semanticContractStatus === 'failed' ||
        (receipt.semanticContractStatus === undefined && status?.headSha === candidateSha && hasFailedStep(steps, SEMANTIC_STEPS)),
    };
  }
  if (!receipt && status?.headSha === candidateSha) {
    return {
      e2eFailed: hasFailedStep(steps, E2E_STEPS),
      semanticContractFailed: hasFailedStep(steps, SEMANTIC_STEPS),
    };
  }
  return { e2eFailed: false, semanticContractFailed: false };
}

/** Computes next `GateReceipt` gate statuses preserving failures and carrying over passes only on exact binding match. */
export function resolveNextGateReceiptStatuses(params: {
  prevStatus: { headSha?: string | null; gateReceipt?: GateReceipt; verification?: VerificationResult } | null | undefined;
  expected: GateReceiptBindingExpected;
  expectedGates: ExpectedGateStatuses;
  allowPassedCarryover?: boolean;
}): { e2eStatus: GateReceiptE2eStatus; semanticContractStatus: GateReceiptSemanticContractStatus } {
  const failures = detectCandidateHistoricalGateFailures(params.prevStatus, params.expected.candidateSha);
  const prevReceipt = getStatusGateReceipt(params.prevStatus);
  const canCarryover =
    params.allowPassedCarryover !== false &&
    prevReceipt !== undefined &&
    prevReceipt.schemaVersion === 'crucible-receipt-v1' &&
    prevReceipt.governanceApplied === true &&
    prevReceipt.semanticContractStatus !== undefined &&
    prevReceipt.baseSha === params.expected.baseSha &&
    prevReceipt.candidateSha === params.expected.candidateSha &&
    prevReceipt.contractHash === params.expected.contractHash &&
    prevReceipt.verifyConfigHash === params.expected.verifyConfigHash &&
    prevReceipt.surfaceHash === params.expected.surfaceHash;

  const resolveOne = (
    failed: boolean,
    required: boolean,
    prevVal: GateReceiptE2eStatus | GateReceiptSemanticContractStatus | undefined,
  ): GateReceiptE2eStatus => {
    if (failed) return 'failed';
    if (!required) return 'not-required';
    return canCarryover && prevVal === 'passed' ? 'passed' : 'pending';
  };
  return {
    e2eStatus: resolveOne(failures.e2eFailed, params.expectedGates.e2eStatus === 'passed', prevReceipt?.e2eStatus),
    semanticContractStatus: resolveOne(
      failures.semanticContractFailed,
      params.expectedGates.semanticContractStatus === 'passed',
      prevReceipt?.semanticContractStatus,
    ),
  };
}

/** Extracts the `GateReceipt` from either top-level status or nested `verification`. */
export function getStatusGateReceipt(
  status: { gateReceipt?: GateReceipt; verification?: VerificationResult } | null | undefined,
): GateReceipt | undefined {
  return status?.gateReceipt ?? status?.verification?.gateReceipt;
}

/** Returns a shallow config copy allowing configured E2E evidence globs under `writeGuard.extraAllowedGlobs`. */
export function withE2eEvidenceWriteGuardConfig(config: CrucibleConfig, slug: string): CrucibleConfig {
  const rawGlobs = config.e2e?.enabled !== false ? (config.e2e?.evidenceGlobs ?? []) : [];
  if (rawGlobs.length === 0) return config;
  const safeSlug = assertSafeSlug(slug);
  const expanded = rawGlobs.map((g) => g.replace(/\$\{slug\}/g, safeSlug));
  const merged = [...new Set([...(config.writeGuard?.extraAllowedGlobs ?? []), ...expanded])];
  return {
    ...config,
    writeGuard: {
      ...config.writeGuard,
      extraAllowedGlobs: merged,
    },
  };
}
