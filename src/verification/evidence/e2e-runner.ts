import * as fs from 'node:fs';
import * as path from 'node:path';
import { assertSafeRelPath, assertSafeSlug, globToRegExp, isPlainObject, normalizeFindingSeverity, normalizeWinPath } from '../../config.js';
import {
  computeEvalCacheKey, computeFilesContentHash, computeTextSha256, computeWorktreeDiffHash,
  evaluateDeterministicMetricTargets, readEvalCache, resolveEvalCacheConfig, writeEvalCache,
} from '../review/eval-cache.js';
import {
  DEFAULT_MAX_MEDIA_BYTES,
  DEFAULT_MAX_MEDIA_FILES,
  DEFAULT_MAX_TOTAL_INLINE_TEXT_BYTES,
  resolveContainedEvidenceFile,
  selectPrioritizedEvidence,
  stageAndDispatchMultimodalEval,
  summarizeEvidenceMedia,
} from '../visual/multimodal-evidence.js';
import { resolveRubricConfig, resolveSpecE2eChecks } from '../review/rubric-catalog.js';
import type { invokeAgyReadOnlyJson } from '../../execution/runners/agy-runner.js';
import type { invokeClaudeRunner } from '../../execution/runners/claude-runner.js';
import type { invokeCodexReadOnlyJson } from '../../execution/runners/codex-runner.js';
import { createProcessActivityTimeoutProbe, MIN_ACTIVITY_PROBE_TIMEOUT_MS } from '../../execution/runners/process-activity.js';
import { runChildProcess } from '../../execution/runners/process-runner.js';
import { writeFileAtomic } from '../../infrastructure/database/state-snapshot.js';
import { formatStepFailureDetail } from './verifier.js';
import type {
  CrucibleConfig, E2eCheckItem, E2eCheckResult, E2eEvalOutput, E2eEvidenceFile, E2eEvidenceKind,
  E2eFinding, E2eFindingCategory, E2eStoredResultRecord, E2eVerificationResult,
  EvalRoutingTier, MetricTarget, ModelSpecConfig, ProviderKind, RunnerSuccess, SeverityLevel, VerifyStepResult,
} from '../../types.js';
import { listDirtyPaths, runGit } from '../../execution/worktree/git-client.js';
export { parseE2eCheckLine, parseSpecE2eChecks } from './e2e-check-parser.js';

const DEFAULT_MAX_EVIDENCE_FILES = 16;
const DEFAULT_MAX_TEXT_BYTES_PER_FILE = 32_768;
const OUTPUT_TAIL_CHARS = 1200;

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov']);
const TEXT_EXTS = new Set(['.json', '.log', '.txt', '.md', '.csv', '.xml', '.html', '.yaml', '.yml']);
const E2E_CATEGORIES = new Set<E2eFindingCategory>([
  'functional-defect', 'visual-defect', 'spec-mismatch', 'coverage-gap', 'performance', 'crash-or-error',
]);

export const E2E_EVAL_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    verdict: { type: 'string', enum: ['PASS', 'FAIL'] },
    summary: { type: 'string' },
    checkedScenarios: { type: 'array', items: { type: 'string' } },
    missingScenarios: { type: 'array', items: { type: 'string' } },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string' },
          severity: { type: 'number' },
          category: { type: 'string', enum: [...E2E_CATEGORIES] },
          evidencePath: { type: 'string' },
          summary: { type: 'string' },
          action: { type: 'string' },
        },
        required: ['id', 'severity', 'category', 'evidencePath', 'summary', 'action'],
      },
    },
  },
  required: ['verdict', 'summary', 'checkedScenarios', 'missingScenarios', 'findings'],
};

/** Builds the JSON schema for E2E evaluation, optionally adding required `checks`. */
export function buildE2eEvalJsonSchema(hasChecks: boolean): Record<string, unknown> {
  if (!hasChecks) return E2E_EVAL_JSON_SCHEMA;
  const baseProps = E2E_EVAL_JSON_SCHEMA['properties'] as Record<string, unknown>;
  const baseRequired = E2E_EVAL_JSON_SCHEMA['required'] as string[];
  return {
    ...E2E_EVAL_JSON_SCHEMA,
    properties: {
      ...baseProps,
      checks: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string' },
            pass: { type: 'boolean' },
            evidencePath: { type: 'string' },
            reason: { type: 'string' },
          },
          required: ['id', 'pass', 'evidencePath', 'reason'],
        },
      },
    },
    required: [...baseRequired, 'checks'],
  };
}

export interface E2eEvaluatorRequest {
  stagingDir: string;
  provider: ProviderKind;
  model: string;
  effort: string;
  prompt: string;
  jsonSchema: Record<string, unknown>;
  timeoutMs: number;
  evidenceFiles: E2eEvidenceFile[];
  env: NodeJS.ProcessEnv;
}

export type E2eEvaluatorFn = (req: E2eEvaluatorRequest) => Promise<RunnerSuccess>;

export const getE2eReportRelPath = (slug: string): string => `.crucible-runtime/e2e/${assertSafeSlug(slug)}-report.md`;
export const getE2eResultJsonRelPath = (slug: string): string => `.crucible-runtime/e2e/${assertSafeSlug(slug)}-result.json`;
export const getE2eEvidenceDirRelPath = (slug: string): string => `.crucible-runtime/e2e/${assertSafeSlug(slug)}/evidence`;
export const getE2eArchiveManifestRelPath = (slug: string): string => `.crucible-runtime/e2e/${assertSafeSlug(slug)}/archive-manifest.json`;

export type DeterministicE2eStatus = 'pass' | 'fail' | 'unavailable';

export interface E2eArchiveProvenanceManifest {
  schemaVersion: 'crucible-e2e-archive-v1';
  slug: string;
  timestamp: string;
  candidateSha: string | null;
  diffHash: string;
  evidenceDirRelPath: string;
  evidenceHash: string;
  totalFiles: number;
  mediaFileCount: number;
  mediaBytes: number;
  files: E2eEvidenceFile[];
}

export interface DeterministicObservationEvaluation {
  status: DeterministicE2eStatus;
  manifestsInspected: number;
  assertionCount: number;
  passedAssertions: number;
  failedAssertions: number;
  unavailableCount: number;
  blockingFindings: E2eFinding[];
  unavailableReasons: string[];
  summary: string;
}

export interface E2eVerificationRunResult extends E2eVerificationResult {
  deterministicStatus?: DeterministicE2eStatus;
  multimodalReviewRan?: boolean;
  archiveManifestRelPath?: string;
}

/** Reads a persisted lossless E2E archive provenance manifest, returning `null` if missing or invalid. */
export function readE2eArchiveManifest(repoRoot: string, slug: string): E2eArchiveProvenanceManifest | null {
  try {
    const absPath = path.join(normalizeWinPath(repoRoot), getE2eArchiveManifestRelPath(slug));
    if (!fs.existsSync(absPath)) return null;
    const raw: unknown = JSON.parse(fs.readFileSync(absPath, 'utf8'));
    if (!isPlainObject(raw) || raw['schemaVersion'] !== 'crucible-e2e-archive-v1') return null;
    if (typeof raw['slug'] !== 'string' || typeof raw['timestamp'] !== 'string') return null;
    if (raw['candidateSha'] !== null && typeof raw['candidateSha'] !== 'string') return null;
    if (typeof raw['diffHash'] !== 'string' || typeof raw['evidenceDirRelPath'] !== 'string' || typeof raw['evidenceHash'] !== 'string') return null;
    if (typeof raw['totalFiles'] !== 'number' || typeof raw['mediaFileCount'] !== 'number' || typeof raw['mediaBytes'] !== 'number') return null;
    if (!Array.isArray(raw['files'])) return null;
    assertSafeRelPath(raw['evidenceDirRelPath'], 'evidenceDirRelPath');
    for (const f of raw['files']) {
      if (!isPlainObject(f) || typeof f['relPath'] !== 'string') return null;
      assertSafeRelPath(f['relPath'], 'archived evidence file');
      if (f['archivedPath'] !== undefined) assertSafeRelPath(f['archivedPath'], 'archivedPath');
    }
    return raw as unknown as E2eArchiveProvenanceManifest;
  } catch {
    return null;
  }
}

/** Decides whether downstream multimodal LLM review should run (routine E2E is deterministic by default). */
export function shouldRunMultimodalE2eReview(params: {
  multimodalReview?: boolean;
  escalatedBlind?: boolean;
  evaluatorFn?: E2eEvaluatorFn;
  env?: NodeJS.ProcessEnv;
}): boolean {
  if (params.multimodalReview === false) return false;
  if (params.multimodalReview === true || params.escalatedBlind === true) return true;
  const envVal = (params.env?.['CRUCIBLE_E2E_MULTIMODAL'] ?? '').trim().toLowerCase();
  if (envVal === '1' || envVal === 'true') return true;
  if (envVal === '0' || envVal === 'false') return false;
  return Boolean(params.evaluatorFn);
}

const INCOMPLETE_CAPTURE_STATUSES = new Set(['unavailable', 'partial', 'skipped', 'error', 'incomplete']);
const isUnavailableStatus = (raw: unknown): raw is string =>
  typeof raw === 'string' && INCOMPLETE_CAPTURE_STATUSES.has(raw.trim().toLowerCase());
const isCaptureUnavailableOutput = (text: string): boolean => /captureStatus\s*=\s*unavailable/i.test(text);

/** Deterministically evaluates archived JSON evidence for capture unavailability, assertions, and runtime errors. */
export function evaluateDeterministicE2eObservations(params: {
  repoRoot: string;
  archiveRoot: string;
  evidenceFiles: readonly E2eEvidenceFile[];
  minBlockingSeverity?: SeverityLevel;
}): DeterministicObservationEvaluation {
  const minBlockingSeverity = params.minBlockingSeverity ?? 4;
  const seenContentHashes = new Set<string>();
  const blockingFindings: E2eFinding[] = [];
  const unavailableReasons: string[] = [];
  let manifestsInspected = 0;
  let assertionCount = 0;
  let passedAssertions = 0;
  let failedAssertions = 0;
  let unavailableCount = 0;

  const pushUnavailable = (evidencePath: string, reason: string): void => {
    unavailableCount += 1;
    if (!unavailableReasons.includes(reason)) unavailableReasons.push(reason);
    blockingFindings.push({
      id: `E2E-CAPTURE-UNAVAILABLE-${unavailableCount}`,
      severity: minBlockingSeverity,
      category: 'coverage-gap',
      evidencePath,
      summary: `Live browser/CDP capture unavailable (${reason}) at ${evidencePath}`,
      action: 'Install/enable Chromium or Edge and rerun E2E capture to produce live evidence.',
    });
  };

  for (const file of params.evidenceFiles) {
    if (!file.relPath.toLowerCase().endsWith('.json')) continue;
    const resolved = file.archivedPath
      ? resolveContainedEvidenceFile(params.repoRoot, file.archivedPath)
      : resolveContainedEvidenceFile(params.archiveRoot, file.relPath);
    if (!resolved) continue;
    let rawText: string;
    let parsed: unknown;
    try {
      rawText = fs.readFileSync(resolved.absPath, 'utf8');
      parsed = JSON.parse(rawText);
    } catch { continue; }
    if (!isPlainObject(parsed)) continue;

    const contentHash = computeTextSha256(rawText);
    if (seenContentHashes.has(contentHash)) continue;
    seenContentHashes.add(contentHash);

    if (parsed['schemaVersion'] === 'crucible-io-evidence-manifest-v1') {
      manifestsInspected += 1;
      const topReason = typeof parsed['captureReason'] === 'string' && parsed['captureReason'].trim()
        ? parsed['captureReason'].trim()
        : undefined;
      if (isUnavailableStatus(parsed['captureStatus'])) {
        pushUnavailable(file.relPath, topReason ?? String(parsed['captureStatus']));
      }
      if (!Array.isArray(parsed['cases'])) continue;
      for (const rawCase of parsed['cases']) {
        if (!isPlainObject(rawCase)) continue;
        const caseId = typeof rawCase['caseId'] === 'string' ? rawCase['caseId'].trim() : 'case';
        const caseReason = typeof rawCase['captureReason'] === 'string' && rawCase['captureReason'].trim()
          ? rawCase['captureReason'].trim()
          : topReason;
        if (isUnavailableStatus(rawCase['captureStatus']) && !isUnavailableStatus(parsed['captureStatus'])) {
          pushUnavailable(`${file.relPath}#${caseId}`, caseReason ?? String(rawCase['captureStatus']));
        }
        const obs = isPlainObject(rawCase['observations']) ? rawCase['observations'] : null;
        if (!obs) continue;

        let caseSawFailure = false;
        if (Array.isArray(obs['assertions'])) {
          for (const rawA of obs['assertions']) {
            if (!isPlainObject(rawA) || typeof rawA['passed'] !== 'boolean') continue;
            assertionCount += 1;
            if (rawA['passed']) {
              passedAssertions += 1;
            } else {
              failedAssertions += 1;
              caseSawFailure = true;
              const name = typeof rawA['name'] === 'string' ? rawA['name'].trim() : 'assertion';
              const detail = typeof rawA['detail'] === 'string' && rawA['detail'].trim() ? `: ${rawA['detail'].trim()}` : '';
              blockingFindings.push({
                id: `E2E-ASSERT-${failedAssertions}`,
                severity: minBlockingSeverity,
                category: 'functional-defect',
                evidencePath: `${file.relPath}#${caseId}`,
                summary: `Assertion "${name}" failed in ${caseId}${detail}`,
                action: `Fix failing deterministic browser assertion "${name}" in ${caseId}.`,
              });
            }
          }
        }
        for (const errKey of ['consoleErrors', 'pageErrors', 'cspErrors'] as const) {
          const errs = Array.isArray(obs[errKey]) ? obs[errKey].map((e) => String(e)).filter(Boolean) : [];
          if (errs.length === 0) continue;
          failedAssertions += 1;
          caseSawFailure = true;
          blockingFindings.push({
            id: `E2E-RUNTIME-${failedAssertions}`,
            severity: minBlockingSeverity,
            category: 'crash-or-error',
            evidencePath: `${file.relPath}#${caseId}`,
            summary: `${errKey} (${errs.length}) in ${caseId}: ${errs[0]}`,
            action: `Resolve ${errKey} reported for ${caseId}.`,
          });
        }
        if (obs['passed'] === false && !caseSawFailure) {
          failedAssertions += 1;
          blockingFindings.push({
            id: `E2E-OBS-${failedAssertions}`,
            severity: minBlockingSeverity,
            category: 'functional-defect',
            evidencePath: `${file.relPath}#${caseId}`,
            summary: `Observation reported passed=false for ${caseId}`,
            action: `Inspect archived observations for ${caseId} and fix the failure.`,
          });
        }
      }
      continue;
    }

    if (isUnavailableStatus(parsed['captureStatus'])) {
      const reason = typeof parsed['captureReason'] === 'string' && parsed['captureReason'].trim()
        ? parsed['captureReason'].trim()
        : typeof parsed['cdpSkipReason'] === 'string' && parsed['cdpSkipReason'].trim()
          ? parsed['cdpSkipReason'].trim()
          : String(parsed['captureStatus']);
      pushUnavailable(file.relPath, reason);
    }
  }

  const status: DeterministicE2eStatus = failedAssertions > 0 ? 'fail' : unavailableCount > 0 ? 'unavailable' : 'pass';
  const summary = status === 'pass'
    ? `${manifestsInspected} manifest(s), ${passedAssertions}/${assertionCount} assertion(s) passed`
    : status === 'unavailable'
      ? `capture unavailable (${unavailableReasons.join(', ') || 'unavailable'})`
      : `${failedAssertions} deterministic observation failure(s) (${passedAssertions}/${assertionCount} assertion(s) passed)`;
  return {
    status,
    manifestsInspected,
    assertionCount,
    passedAssertions,
    failedAssertions,
    unavailableCount,
    blockingFindings,
    unavailableReasons,
    summary,
  };
}

/** Reads a persisted E2E structured result record from `.crucible-runtime/e2e/<slug>-result.json`, returning `null` if missing or invalid. */
export function readE2eResultRecord(repoRoot: string, slug: string): E2eStoredResultRecord | null {
  try {
    const root = normalizeWinPath(repoRoot);
    const absPath = path.join(root, getE2eResultJsonRelPath(slug));
    if (!fs.existsSync(absPath)) return null;
    const raw: unknown = JSON.parse(fs.readFileSync(absPath, 'utf8'));
    if (!isPlainObject(raw)) return null;
    if (raw['schemaVersion'] !== 'crucible-e2e-result-v1') return null;
    if (typeof raw['slug'] !== 'string' || typeof raw['timestamp'] !== 'string') return null;
    if (typeof raw['passed'] !== 'boolean' || typeof raw['truncatedEvidenceCount'] !== 'number') return null;
    if (!Array.isArray(raw['evidenceFiles']) || !Array.isArray(raw['blockingFindings'])) return null;
    if (raw['evalOutput'] !== null && !isPlainObject(raw['evalOutput'])) return null;
    return raw as unknown as E2eStoredResultRecord;
  } catch {
    return null;
  }
}

/** Expands `${slug}` placeholders in a template after validating the slug. */
export function expandE2eSlugTemplate(template: string, slug: string): string {
  const safe = assertSafeSlug(slug);
  return template.replace(/\$\{slug\}/g, safe);
}

/** Returns true if a specification defines an E2E heading (`## ... E2E ...` or `### ... E2E ...`). */
export function specHasE2eSection(specContent: string): boolean {
  return /^#{2,3}\s+.*\bE2E\b/im.test(specContent);
}

/** Returns true when Layer 2 E2E verification should execute for the current forge run. */
export function shouldRunE2e(config: CrucibleConfig, changedFiles?: readonly string[], skipE2e?: boolean): boolean {
  if (skipE2e || !config.e2e || config.e2e.enabled === false) return false;
  const globs = config.e2e.whenChanged;
  if (globs?.length && changedFiles !== undefined) {
    const normChanged = changedFiles.map((f) => f.replace(/\\/g, '/'));
    return globs.some((g) => {
      const re = globToRegExp(g);
      return normChanged.some((f) => re.test(f));
    });
  }
  return true;
}

export function classifyE2eEvidenceKind(relPath: string): E2eEvidenceKind {
  const ext = path.posix.extname(relPath.toLowerCase());
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (TEXT_EXTS.has(ext)) return 'text';
  return 'binary';
}

const tailText = (text: string): string => {
  const t = text.trim();
  if (t.length <= OUTPUT_TAIL_CHARS) return t;
  const idx = t.length - OUTPUT_TAIL_CHARS, c = t.charCodeAt(idx);
  return t.slice(c >= 0xdc00 && c <= 0xdfff ? idx + 1 : idx);
};

/** Walks `worktreePath` to collect non-symlink files matching `globs`, sorted lexicographically and capped at `maxFiles`. */
export function collectE2eEvidence(params: {
  worktreePath: string;
  globs: readonly string[];
  maxFiles?: number;
  slug?: string;
}): { files: E2eEvidenceFile[]; truncatedCount: number } {
  const root = normalizeWinPath(params.worktreePath);
  const maxFiles = params.maxFiles ?? DEFAULT_MAX_EVIDENCE_FILES;
  const expanded = params.globs.map((g) => (params.slug ? expandE2eSlugTemplate(g, params.slug) : g).replace(/\\/g, '/'));
  if (expanded.length === 0) return { files: [], truncatedCount: 0 };

  const regexes = expanded.map((g) => globToRegExp(g));
  const includeRuntime = expanded.some((g) => g.startsWith('.crucible-runtime/'));
  const matched: E2eEvidenceFile[] = [];

  const walk = (absDir: string, relDirPosix: string): void => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const lower = entry.name.toLowerCase();
      if (entry.isDirectory()) {
        if (lower === '.git' || lower === 'node_modules') continue;
        if (lower === '.crucible-runtime' && !relDirPosix && !includeRuntime) continue;
        const nextRel = relDirPosix ? `${relDirPosix}/${entry.name}` : entry.name;
        walk(path.join(absDir, entry.name), nextRel);
        continue;
      }
      if (!entry.isFile()) continue;
      const relPosix = relDirPosix ? `${relDirPosix}/${entry.name}` : entry.name;
      if (!regexes.some((re) => re.test(relPosix))) continue;
      const fullPath = path.join(absDir, entry.name);
      try {
        const st = fs.lstatSync(fullPath);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        matched.push({ relPath: relPosix, kind: classifyE2eEvidenceKind(relPosix), bytes: st.size });
      } catch { /* skip unreadable */ }
    }
  };

  walk(root, '');
  matched.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  if (matched.length <= maxFiles) return { files: matched, truncatedCount: 0 };
  return { files: matched.slice(0, maxFiles), truncatedCount: matched.length - maxFiles };
}

const parseStrArr = (raw: unknown, field: string): string[] => {
  if (!Array.isArray(raw)) throw new Error(`E2E eval output requires ${field} string array.`);
  return raw.map((item, idx) => {
    if (typeof item !== 'string') throw new Error(`E2E eval output ${field}[${idx}] must be a string.`);
    return item.trim();
  }).filter(Boolean);
};

/** Validates LLM E2E evaluation JSON and enforces Top-2 severity gating plus deterministic coverage-gap and binary checklist blocking. */
export function parseE2eEvalOutput(
  raw: unknown,
  minBlockingSeverity: SeverityLevel = 4,
  expectedChecks?: readonly E2eCheckItem[],
  options?: { requireQualityScore?: boolean },
): { output: E2eEvalOutput; blockingFindings: E2eFinding[]; passed: boolean } {
  if (!isPlainObject(raw)) throw new Error('E2E eval output must be a JSON object.');
  const verdictRaw = raw['verdict'];
  if (verdictRaw !== 'PASS' && verdictRaw !== 'FAIL') throw new Error(`Invalid E2E verdict: ${String(verdictRaw)}`);
  const summary = typeof raw['summary'] === 'string' ? raw['summary'].trim() : '';
  if (!summary) throw new Error('E2E eval output requires a non-empty summary.');

  const checkedScenarios = parseStrArr(raw['checkedScenarios'], 'checkedScenarios');
  const missingScenarios = parseStrArr(raw['missingScenarios'], 'missingScenarios');
  if (!Array.isArray(raw['findings'])) throw new Error('E2E eval output requires findings array.');

  const findings: E2eFinding[] = raw['findings'].map((item, idx) => {
    if (!isPlainObject(item)) throw new Error(`E2E findings[${idx}] must be an object.`);
    const sev = normalizeFindingSeverity(item['severity']);
    const cat = item['category'];
    if (typeof cat !== 'string' || !E2E_CATEGORIES.has(cat as E2eFindingCategory)) {
      throw new Error(`E2E findings[${idx}].category invalid: ${String(cat)}`);
    }
    const str = (k: string, fallback = '') => (typeof item[k] === 'string' && item[k].trim() ? item[k].trim() : fallback);
    return {
      id: str('id', `E2E-${idx + 1}`),
      severity: sev,
      category: cat as E2eFindingCategory,
      evidencePath: str('evidencePath', 'unknown'),
      summary: str('summary', 'Unspecified E2E defect'),
      action: str('action', 'Inspect and fix the E2E defect.'),
    };
  });

  const synthesizedAdvisoryFindings = new Set<E2eFinding>();
  let checks: E2eCheckResult[] | undefined;

  if (expectedChecks && expectedChecks.length > 0) {
    if (!Array.isArray(raw['checks'])) throw new Error('E2E eval output requires checks array.');
    const rawCheckMap = new Map<string, { pass: boolean; evidencePath: string; reason: string }>();
    for (let idx = 0; idx < raw['checks'].length; idx += 1) {
      const item = raw['checks'][idx];
      if (!isPlainObject(item)) throw new Error(`E2E checks[${idx}] must be an object.`);
      const id = typeof item['id'] === 'string' ? item['id'].trim() : '';
      if (!id) throw new Error(`E2E checks[${idx}].id must be a non-empty string.`);
      if (typeof item['pass'] !== 'boolean') throw new Error(`E2E checks[${idx}].pass must be a boolean.`);
      if (typeof item['evidencePath'] !== 'string') throw new Error(`E2E checks[${idx}].evidencePath must be a string.`);
      if (typeof item['reason'] !== 'string') throw new Error(`E2E checks[${idx}].reason must be a string.`);
      if (rawCheckMap.has(id)) throw new Error(`Duplicate check ID in E2E eval output: "${id}".`);
      rawCheckMap.set(id, {
        pass: item['pass'],
        evidencePath: item['evidencePath'].trim(),
        reason: item['reason'].trim(),
      });
    }

    checks = expectedChecks.map((expected) => {
      const reported = rawCheckMap.get(expected.id);
      const omitted = !reported;
      const result: E2eCheckResult = omitted
        ? {
            id: expected.id,
            blocking: expected.blocking,
            pass: false,
            evidencePath: 'missing',
            reason: 'Evaluator omitted required check.',
          }
        : {
            id: expected.id,
            blocking: expected.blocking,
            pass: reported.pass,
            evidencePath: reported.evidencePath || 'unknown',
            reason: reported.reason || (reported.pass ? 'Verified.' : 'Check failed.'),
          };

      if (!result.pass) {
        if (result.blocking) {
          if (!findings.some((f) => f.id === result.id && f.severity >= minBlockingSeverity)) {
            findings.push({
              id: result.id,
              severity: minBlockingSeverity,
              category: omitted ? 'coverage-gap' : 'spec-mismatch',
              evidencePath: result.evidencePath || 'unknown',
              summary: `[${result.id}] ${result.reason}`,
              action: `Satisfy binary check ${result.id}: ${expected.criterion}`,
            });
          }
        } else if (!findings.some((f) => f.id === result.id)) {
          const advisoryFinding: E2eFinding = {
            id: result.id,
            severity: Math.min(3, Math.max(1, minBlockingSeverity - 1)) as SeverityLevel,
            category: omitted ? 'coverage-gap' : 'spec-mismatch',
            evidencePath: result.evidencePath || 'unknown',
            summary: `[${result.id}] ${result.reason}`,
            action: `Satisfy binary check ${result.id}: ${expected.criterion}`,
          };
          synthesizedAdvisoryFindings.add(advisoryFinding);
          findings.push(advisoryFinding);
        }
      }
      return result;
    });
  }

  if (missingScenarios.length > 0 && !findings.some((f) => !synthesizedAdvisoryFindings.has(f) && f.severity >= minBlockingSeverity)) {
    findings.push({
      id: 'E2E-COV-1',
      severity: minBlockingSeverity,
      category: 'coverage-gap',
      evidencePath: 'specs',
      summary: `Missing Spec E2E scenarios: ${missingScenarios.join('; ')}`,
      action: 'Execute E2E verification and collect evidence covering all missing Spec E2E scenarios.',
    });
  }
  findings.sort((a, b) => b.severity - a.severity);

  const blockingFindings = findings.filter((f) => !synthesizedAdvisoryFindings.has(f) && f.severity >= minBlockingSeverity);
  const passed = blockingFindings.length === 0;
  return {
    output: {
      verdict: passed ? 'PASS' : 'FAIL',
      summary,
      checkedScenarios,
      missingScenarios,
      findings,
      ...(checks ? { checks } : {}),
    },
    blockingFindings,
    passed,
  };
}

const MAX_LAYER1_DETAIL_CHARS = 240;

const oneLineTruncated = (text: string, maxChars: number): string => {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) return collapsed;
  if (maxChars <= 1) return collapsed.slice(0, Math.max(0, maxChars));
  let out = '';
  for (const ch of collapsed) {
    if (out.length + ch.length + 1 > maxChars) break;
    out += ch;
  }
  return `${out}…`;
};

export function buildE2eEvalPrompt(params: {
  slug: string;
  specContent: string;
  commandStep?: VerifyStepResult;
  layer1Steps?: readonly VerifyStepResult[];
  evidenceFiles: E2eEvidenceFile[];
  truncatedCount: number;
  stagingDir: string;
  maxTextBytesPerFile: number;
  checks?: readonly E2eCheckItem[];
  provider?: ProviderKind;
}): string {
  const manifestLines = params.evidenceFiles.map(
    (f) => `- \`${f.stagedRelPath ?? `evidence/${f.relPath}`}\` (${f.kind}, ${f.bytes} bytes)`,
  );
  if (params.truncatedCount > 0) {
    manifestLines.push(`- ... (${params.truncatedCount} additional evidence file(s) omitted by maxEvidenceFiles cap)`);
  }

  const excerpts: string[] = [];
  let remainingBytes = DEFAULT_MAX_TOTAL_INLINE_TEXT_BYTES;
  for (const f of params.evidenceFiles) {
    if (f.kind !== 'text' || remainingBytes <= 0) continue;
    const stagedRel = f.stagedRelPath ?? `evidence/${f.relPath}`;
    const absPath = path.join(params.stagingDir, stagedRel);
    try {
      const buf = fs.readFileSync(absPath);
      const limit = Math.min(params.maxTextBytesPerFile, remainingBytes);
      const sliced = buf.length > limit ? buf.subarray(0, limit) : buf;
      remainingBytes -= sliced.length;
      const truncatedNote = buf.length > sliced.length ? `\n... (truncated at ${sliced.length}/${buf.length} bytes)` : '';
      excerpts.push(`### ${stagedRel}\n\`\`\`\n${sliced.toString('utf8')}${truncatedNote}\n\`\`\``);
    } catch { /* skip unreadable */ }
  }

  const checklistSection = params.checks && params.checks.length > 0
    ? [
        '',
        '## Binary Evaluation Checklist',
        'Return one entry in `checks` for EVERY listed ID below (no omissions, no duplicates).',
        'Set `pass: true` ONLY when staged evidence affirmatively proves the criterion holds; set `pass: false` when it fails OR required evidence is missing/unverifiable.',
        ...params.checks.map(
          (c) => `- [${c.blocking ? 'blocking' : 'advisory'}] \`${c.id}\`: ${c.criterion}${c.evidenceHint ? ` (evidence: \`${c.evidenceHint}\`)` : ''}`,
        ),
      ]
    : [];

  const accessNote = params.provider === 'codex'
    ? 'You have access ONLY to the specification below, attached staged images, and the inline text evidence excerpts below.'
    : params.provider === 'claude'
      ? 'You have access ONLY to the specification below and the inline text evidence excerpts below.'
      : 'You have access ONLY to the specification below and the staged evidence files under `evidence/` in your working directory.';
  const inspectStep = params.provider === 'codex'
    ? '2. Inspect ALL attached staged images and inline text evidence excerpts below carefully.'
    : params.provider === 'claude'
      ? '2. Inspect ALL inline text evidence excerpts below carefully.'
      : '2. Inspect ALL staged evidence files under `evidence/`, including every image (`.png`/`.jpg`/`.webp`/`.gif`) and video (`.mp4`/`.webm`/`.mov`) file directly in addition to the inline text excerpts below.';

  const hasExplicitE2eSpec = specHasE2eSection(params.specContent);
  const layer1SummarySection = params.layer1Steps && params.layer1Steps.length > 0
    ? [
        '',
        '## Layer 1 Deterministic Verification Summary',
        'Build, typecheck, and unit tests were already verified by Layer 1 deterministic verification:',
        ...params.layer1Steps.map(
          (s) => `- Step \`${s.step}\`: ${s.passed ? 'PASS' : 'FAIL'} (${s.durationMs}ms) — ${oneLineTruncated(s.detail, MAX_LAYER1_DETAIL_CHARS)}`,
        ),
      ]
    : [];
  const instructionLines = hasExplicitE2eSpec
    ? [
        'Instructions:',
        '1. Read the Specification acceptance criteria and explicit E2E scenarios carefully.',
        inspectStep,
        '3. Verify functional correctness, visual layout/rendering quality, runtime errors, and explicit Spec E2E scenario coverage strictly from observable staged E2E evidence (not source code or Layer 1 unit-test internals).',
        '4. Record every covered Spec E2E scenario in `checkedScenarios` and any explicit Spec E2E scenario lacking observable staged E2E evidence in `missingScenarios`.',
        '5. Score findings `1`..`5` (4-5 = blocking defect or missing Spec E2E scenario (`coverage-gap`, severity 4); 1-3 = advisory). Set `verdict` to `"FAIL"` if any finding has severity >= 4 or `missingScenarios` is non-empty.',
      ]
    : [
        'Instructions:',
        '1. Read the Specification carefully. Note: this Specification has NO dedicated `## E2E` section.',
        inspectStep,
        '3. Verify that observable staged E2E evidence demonstrates healthy runtime/UI behavior with no runtime errors, crashes, or regressions.',
        '4. Do NOT report Layer 1 unit-test requirements, Layer 2.5 `## Semantic Contracts`, source-code static checks, or files outside `evidenceGlobs` as `missingScenarios` or blocking `coverage-gap` findings. Leave `missingScenarios` empty unless an explicit runtime E2E check in the checklist lacks evidence.',
        '5. Score findings `1`..`5` (4-5 = blocking runtime/UI defect or regression in observable staged E2E evidence; 1-3 = advisory). Set `verdict` to `"FAIL"` if any finding has severity >= 4 or `missingScenarios` is non-empty.',
      ];

  return [
    `You are an independent, zero-context Multimodal E2E Verification Evaluator for Crucible task "${params.slug}".`,
    accessNote,
    'Do NOT attempt to edit files or access any repository source code outside this staging directory.',
    '',
    ...instructionLines,
    ...layer1SummarySection,
    '',
    '## Deterministic Command Outcome',
    params.commandStep
      ? `- Step \`${params.commandStep.step}\`: ${params.commandStep.passed ? 'PASS' : 'FAIL'} (${params.commandStep.durationMs}ms) — ${params.commandStep.detail}`
      : '- Not configured (evidence-only E2E evaluation).',
    '',
    '## Evidence Manifest',
    ...manifestLines,
    ...(excerpts.length > 0 ? ['', '## Inline Text Evidence Excerpts', ...excerpts] : []),
    ...checklistSection,
    '',
    '## Specification',
    params.specContent.trim(),
  ].join('\n');
}

function renderE2eReportMarkdown(params: {
  slug: string;
  passed: boolean;
  deterministicStatus?: DeterministicE2eStatus;
  candidateSha?: string | null;
  archiveManifestRelPath?: string;
  commandStep?: VerifyStepResult;
  evalStep?: VerifyStepResult;
  evidenceFiles: E2eEvidenceFile[];
  truncatedCount: number;
  evalOutput: E2eEvalOutput | null;
  blockingFindings: E2eFinding[];
  evaluatorLabel?: string;
  routingTier?: EvalRoutingTier;
  attachedMediaCount?: number;
  attachedMediaBytes?: number;
}): string {
  const statusLabel = params.deterministicStatus === 'unavailable' ? 'UNAVAILABLE' : (params.passed ? 'PASS' : 'FAIL');
  const lines: string[] = [
    `# E2E Verification Report: ${params.slug}`,
    '',
    `- **Status:** ${statusLabel}`,
    ...(params.deterministicStatus ? [`- **Deterministic Status:** ${params.deterministicStatus}`] : []),
    ...(params.candidateSha ? [`- **Candidate SHA:** \`${params.candidateSha}\``] : []),
    ...(params.archiveManifestRelPath ? [`- **Archive Manifest:** \`${params.archiveManifestRelPath}\``] : []),
    ...(params.evaluatorLabel ? [`- **Evaluator:** ${params.evaluatorLabel}`] : []),
    ...(params.routingTier ? [`- **Routing Tier:** ${params.routingTier}`] : []),
    ...(params.attachedMediaCount !== undefined ? [`- **Attached Media:** ${params.attachedMediaCount} file(s) (${params.attachedMediaBytes ?? 0} bytes)`] : []),
    `- **Command:** ${params.commandStep ? `${params.commandStep.passed ? 'PASS' : 'FAIL'} (${params.commandStep.durationMs}ms) — ${params.commandStep.detail}` : 'not configured'}`,
    `- **Evaluation:** ${params.evalStep ? `${params.evalStep.passed ? 'PASS' : 'FAIL'} (${params.evalStep.durationMs}ms) — ${params.evalStep.detail}` : 'not run'}`,
    '',
    '## Evidence Manifest',
    ...(params.evidenceFiles.length > 0
      ? params.evidenceFiles.map((f) => `- \`${f.relPath}\` (${f.kind}, ${f.bytes} bytes)`)
      : ['- (none)']),
    ...(params.truncatedCount > 0 ? [`- ... (${params.truncatedCount} additional file(s) truncated)`] : []),
  ];

  if (params.evalOutput) {
    const mdCell = (s: string): string => s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
    const checklistLines = params.evalOutput.checks && params.evalOutput.checks.length > 0
      ? [
          '',
          '## Binary Checklist',
          '| ID | Level | Result | Evidence | Reason |',
          '| --- | --- | --- | --- | --- |',
          ...params.evalOutput.checks.map(
            (c) => `| \`${mdCell(c.id)}\` | ${c.blocking ? 'blocking' : 'advisory'} | ${c.pass ? 'PASS' : 'FAIL'} | \`${mdCell(c.evidencePath)}\` | ${mdCell(c.reason)} |`,
          ),
        ]
      : [];
    lines.push(
      ...checklistLines,
      '',
      '## Scenarios',
      `- **Checked:** ${params.evalOutput.checkedScenarios.length > 0 ? params.evalOutput.checkedScenarios.join(', ') : '(none)'}`,
      `- **Missing:** ${params.evalOutput.missingScenarios.length > 0 ? params.evalOutput.missingScenarios.join(', ') : '(none)'}`,
      '',
      '## Findings',
      ...(params.evalOutput.findings.length > 0
        ? params.evalOutput.findings.map((f) => `- **[L${f.severity}/${f.category}]** \`${f.evidencePath}\` (${f.id}): ${f.summary} -> *${f.action}*`)
        : ['- (none)']),
    );
  } else if (params.blockingFindings.length > 0) {
    lines.push('', '## Blocking Findings', ...params.blockingFindings.map((f) => `- **[L${f.severity}/${f.category}]** ${f.summary}`));
  }
  lines.push('');
  return lines.join('\n');
}

const cloneModelSpecWithTier = (spec: ModelSpecConfig, routingTier: EvalRoutingTier): ModelSpecConfig & { routingTier: EvalRoutingTier } => ({
  provider: spec.provider,
  model: spec.model,
  effort: spec.effort,
  ...(spec.timeoutMs !== undefined ? { timeoutMs: spec.timeoutMs } : {}),
  routingTier,
});

/** Resolves the E2E evaluator model spec using modality-aware tiered routing. */
export function resolveE2eEvaluator(
  config: CrucibleConfig,
  options?: { hasMedia?: boolean },
): ModelSpecConfig & { routingTier: EvalRoutingTier } {
  if (config.e2e?.evaluator) {
    return cloneModelSpecWithTier(config.e2e.evaluator, 'explicit');
  }
  const requiredEvaluator = config.evaluators.find((e) => e.required) ?? config.evaluators[0];
  if (!options?.hasMedia) {
    if (config.e2e?.textEvaluator) {
      return cloneModelSpecWithTier(config.e2e.textEvaluator, 'text-lightweight');
    }
    if (config.models?.quick) {
      return cloneModelSpecWithTier(config.models.quick, 'text-lightweight');
    }
    if (config.models?.chat) {
      return cloneModelSpecWithTier(config.models.chat, 'multimodal-standard');
    }
  } else if (config.models?.chat) {
    return cloneModelSpecWithTier(config.models.chat, 'multimodal-standard');
  }
  if (!requiredEvaluator) throw new Error('No evaluator configured for E2E verification.');
  return cloneModelSpecWithTier(
    { provider: requiredEvaluator.provider, model: requiredEvaluator.model, effort: requiredEvaluator.effort },
    'fallback',
  );
}

export interface E2eProviderRunners {
  agy?: typeof invokeAgyReadOnlyJson;
  codex?: typeof invokeCodexReadOnlyJson;
  claude?: typeof invokeClaudeRunner;
}

interface E2eCachedPayload {
  evalOutput: E2eEvalOutput;
  blockingFindings: E2eFinding[];
  passed: boolean;
  evaluatorModel: string;
  evaluatorProvider: ProviderKind;
  routingTier?: EvalRoutingTier;
  attachedMediaCount?: number;
  attachedMediaBytes?: number;
}

/** Runs Layer 2 E2E verification (lossless provenance archival + deterministic checks; optional opt-in multimodal LLM review). */
export async function runE2eVerification(params: {
  repoRoot: string;
  worktreePath: string;
  slug: string;
  specContent: string;
  config: CrucibleConfig;
  extraChecks?: readonly E2eCheckItem[];
  layer1Steps?: readonly VerifyStepResult[];
  diffHash?: string;
  ontologyHash?: string;
  metricTargets?: readonly MetricTarget[];
  noCache?: boolean;
  multimodalReview?: boolean;
  escalatedBlind?: boolean;
  evaluatorFn?: E2eEvaluatorFn;
  providerRunners?: E2eProviderRunners;
  env?: NodeJS.ProcessEnv;
}): Promise<E2eVerificationRunResult> {
  const repoRoot = normalizeWinPath(params.repoRoot);
  const worktreePath = normalizeWinPath(params.worktreePath);
  const slug = assertSafeSlug(params.slug);
  const e2e = params.config.e2e;
  if (!e2e || e2e.enabled === false) {
    return {
      ran: false, passed: true, skippedReason: 'e2e disabled', steps: [],
      evidenceFiles: [], truncatedEvidenceCount: 0, evalOutput: null, blockingFindings: [],
    };
  }

  const resolvedChecks = resolveSpecE2eChecks({
    repoRoot,
    specContent: params.specContent,
    ...(e2e.criteria ? { config: e2e.criteria } : {}),
  });
  const specAndExtraChecks: E2eCheckItem[] = [...resolvedChecks, ...(params.extraChecks ?? [])];
  const seenCheckIds = new Set<string>();
  for (const chk of specAndExtraChecks) {
    if (seenCheckIds.has(chk.id)) {
      throw new Error(`Duplicate E2E check ID across spec and extraChecks: "${chk.id}".`);
    }
    seenCheckIds.add(chk.id);
  }
  const allChecks: E2eCheckItem[] = [...specAndExtraChecks];

  const env = params.env ?? process.env;
  const reportRelPath = getE2eReportRelPath(slug);
  const resultJsonRelPath = getE2eResultJsonRelPath(slug);
  const evidenceDirRelPath = getE2eEvidenceDirRelPath(slug);
  const archiveManifestRelPath = getE2eArchiveManifestRelPath(slug);
  const archiveRoot = path.join(repoRoot, evidenceDirRelPath);
  const expandedGlobs = (e2e.evidenceGlobs ?? []).map((g) => expandE2eSlugTemplate(g, slug));
  const compiledGlobs = expandedGlobs.map((g) => globToRegExp(g));
  const maxEvidenceFiles = e2e.maxEvidenceFiles ?? DEFAULT_MAX_EVIDENCE_FILES;
  const maxTextBytesPerFile = e2e.maxTextBytesPerFile ?? DEFAULT_MAX_TEXT_BYTES_PER_FILE;
  const maxMediaFiles = e2e.maxMediaFiles ?? DEFAULT_MAX_MEDIA_FILES;
  const maxMediaBytes = e2e.maxMediaBytes ?? DEFAULT_MAX_MEDIA_BYTES;
  const minBlockingSeverity = e2e.minBlockingSeverity ?? params.config.minBlockingSeverity;
  const commandTimeoutMs = e2e.timeoutMs ?? params.config.evaluatorTimeoutMs;
  const dirtyBefore = new Set(await listDirtyPaths(worktreePath));

  const cleanupNewUntrackedEvidence = async (): Promise<void> => {
    if (compiledGlobs.length === 0) return;
    const res = await runChildProcess({
      command: 'git', args: ['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard', '-z'],
      cwd: worktreePath, timeoutMs: 60_000,
    }).catch(() => null);
    if (!res || res.exitCode !== 0 || !res.stdout) return;
    for (const rawRel of res.stdout.split('\0')) {
      const rel = rawRel.trim().replace(/\\/g, '/');
      if (!rel || dirtyBefore.has(rel) || rel.startsWith('.crucible-runtime/')) continue;
      if (!compiledGlobs.some((re) => re.test(rel))) continue;
      const abs = path.join(worktreePath, rel);
      try { fs.rmSync(abs, { force: true }); } catch { /* ignore */ }
      let dir = path.dirname(abs);
      while (dir !== worktreePath && dir.startsWith(worktreePath)) {
        try {
          if (fs.readdirSync(dir).length > 0) break;
          fs.rmdirSync(dir);
          dir = path.dirname(dir);
        } catch { break; }
      }
    }
  };

  const archiveEvidenceLosslessly = async (rawDiffHash?: string): Promise<{
    archivedFiles: E2eEvidenceFile[];
    candidateSha: string | null;
    diffHash: string;
    evidenceHash: string;
  }> => {
    const { files: allCollected } = collectE2eEvidence({ worktreePath, globs: expandedGlobs, maxFiles: Number.POSITIVE_INFINITY });
    fs.rmSync(archiveRoot, { recursive: true, force: true });
    fs.mkdirSync(archiveRoot, { recursive: true });
    const archivedFiles: E2eEvidenceFile[] = allCollected.map((f) => {
      const safeRel = assertSafeRelPath(f.relPath, 'evidence relPath');
      const srcAbs = path.join(worktreePath, ...safeRel.split('/'));
      const archiveAbs = path.join(archiveRoot, ...safeRel.split('/'));
      fs.mkdirSync(path.dirname(archiveAbs), { recursive: true });
      fs.copyFileSync(srcAbs, archiveAbs);
      return { ...f, relPath: safeRel, archivedPath: `${evidenceDirRelPath}/${safeRel}` };
    });
    const candidateSha = await runGit(worktreePath, ['rev-parse', 'HEAD']).catch(() => null);
    const diffHash = rawDiffHash ?? await computeWorktreeDiffHash(worktreePath);
    const evidenceHash = archivedFiles.length > 0
      ? computeFilesContentHash(repoRoot, archivedFiles.map((f) => f.archivedPath!))
      : '';
    const mediaTotals = summarizeEvidenceMedia(archivedFiles);
    const manifest: E2eArchiveProvenanceManifest = {
      schemaVersion: 'crucible-e2e-archive-v1',
      slug,
      timestamp: new Date().toISOString(),
      candidateSha: candidateSha?.trim() || null,
      diffHash,
      evidenceDirRelPath,
      evidenceHash,
      totalFiles: archivedFiles.length,
      mediaFileCount: mediaTotals.mediaFileCount,
      mediaBytes: mediaTotals.mediaBytes,
      files: archivedFiles,
    };
    writeFileAtomic(path.join(repoRoot, archiveManifestRelPath), `${JSON.stringify(manifest, null, 2)}\n`);
    return { archivedFiles, candidateSha: manifest.candidateSha, diffHash, evidenceHash };
  };

  const persistReport = (data: {
    passed: boolean; deterministicStatus?: DeterministicE2eStatus;
    candidateSha?: string | null; archiveManifestRelPath?: string;
    commandStep?: VerifyStepResult; evalStep?: VerifyStepResult;
    evidenceFiles: E2eEvidenceFile[]; truncatedCount: number; evalOutput: E2eEvalOutput | null;
    blockingFindings: E2eFinding[]; evaluatorLabel?: string;
    evaluatorProvider?: ProviderKind; evaluatorModel?: string; includeEvidenceDir?: boolean;
    routingTier?: EvalRoutingTier; attachedMediaCount?: number; attachedMediaBytes?: number;
    cacheHit?: boolean; cacheKey?: string;
  }): void => {
    writeFileAtomic(path.join(repoRoot, reportRelPath), renderE2eReportMarkdown({ slug, ...data }));
    const record: E2eStoredResultRecord = {
      schemaVersion: 'crucible-e2e-result-v1',
      slug,
      timestamp: new Date().toISOString(),
      passed: data.passed,
      ...(data.evaluatorProvider ? { evaluatorProvider: data.evaluatorProvider } : {}),
      ...(data.evaluatorModel ? { evaluatorModel: data.evaluatorModel } : {}),
      ...(data.routingTier ? { routingTier: data.routingTier } : {}),
      ...(data.attachedMediaCount !== undefined ? { attachedMediaCount: data.attachedMediaCount } : {}),
      ...(data.attachedMediaBytes !== undefined ? { attachedMediaBytes: data.attachedMediaBytes } : {}),
      evidenceFiles: data.evidenceFiles,
      truncatedEvidenceCount: data.truncatedCount,
      evalOutput: data.evalOutput,
      blockingFindings: data.blockingFindings,
      reportRelPath,
      ...(data.includeEvidenceDir !== false ? { evidenceDirRelPath } : {}),
      ...(data.cacheHit !== undefined ? { cacheHit: data.cacheHit } : {}),
      ...(data.cacheKey !== undefined ? { cacheKey: data.cacheKey } : {}),
    };
    writeFileAtomic(path.join(repoRoot, resultJsonRelPath), JSON.stringify(record, null, 2));
  };

  let commandStep: VerifyStepResult | undefined;
  const steps: VerifyStepResult[] = [];

  if (e2e.command) {
    const expandedCmd = expandE2eSlugTemplate(e2e.command, slug);
    const isWin = process.platform === 'win32';
    const cmdEnv: NodeJS.ProcessEnv = {
      ...env,
      ...(isWin ? { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' } : {}),
      CRUCIBLE_E2E_SLUG: slug,
      CRUCIBLE_WORKTREE: worktreePath,
    };
    const started = Date.now();
    const useActivityProbe = commandTimeoutMs >= MIN_ACTIVITY_PROBE_TIMEOUT_MS;
    const cmdRes = await (async () => {
      try {
        return await runChildProcess({
          command: isWin ? (env['ComSpec'] || 'cmd.exe') : '/bin/sh',
          args: isWin ? ['/d', '/s', '/c', `"chcp 65001 >nul 2>nul & ${expandedCmd}"`] : ['-c', expandedCmd],
          cwd: worktreePath, env: cmdEnv, timeoutMs: commandTimeoutMs,
          ...(useActivityProbe ? {
            hardTimeoutMs: Math.max(commandTimeoutMs * 3, 1_800_000),
            onSoftTimeout: createProcessActivityTimeoutProbe({
              label: 'e2e-command',
              softTimeoutMs: commandTimeoutMs,
              extensionMs: Math.min(commandTimeoutMs, 120_000),
            }),
          } : {}),
          ...(isWin ? { windowsVerbatimArguments: true } : {}),
        });
      } catch (err) {
        await cleanupNewUntrackedEvidence();
        throw err;
      }
    })();
    const passed = cmdRes.exitCode === 0;
    commandStep = {
      step: 'e2e-command',
      passed,
      durationMs: Date.now() - started,
      detail: passed
        ? 'e2e-command passed'
        : formatStepFailureDetail(cmdRes.stderr, cmdRes.stdout, 1200) || `e2e-command failed (${String(cmdRes.exitCode)})`,
    };
    steps.push(commandStep);
    if (!passed) {
      const cmdOutput = `${cmdRes.stderr}\n${cmdRes.stdout}`;
      const preArchive = expandedGlobs.length > 0 && isCaptureUnavailableOutput(cmdOutput)
        ? await archiveEvidenceLosslessly(params.diffHash)
        : null;
      const obsOnFail = preArchive
        ? evaluateDeterministicE2eObservations({ repoRoot, archiveRoot, evidenceFiles: preArchive.archivedFiles, minBlockingSeverity })
        : null;
      const isUnavailable = Boolean(isCaptureUnavailableOutput(cmdOutput) || obsOnFail?.status === 'unavailable');
      if (isUnavailable) {
        const archived = preArchive ?? await archiveEvidenceLosslessly(params.diffHash);
        const obs = obsOnFail ?? evaluateDeterministicE2eObservations({ repoRoot, archiveRoot, evidenceFiles: archived.archivedFiles, minBlockingSeverity });
        const blockingFindings: E2eFinding[] = obs.blockingFindings.length > 0
          ? obs.blockingFindings
          : [{
              id: 'E2E-CAPTURE-UNAVAILABLE-1',
              severity: minBlockingSeverity,
              category: 'coverage-gap',
              evidencePath: 'e2e-command',
              summary: 'Live browser/CDP capture unavailable',
              action: 'Install/enable Chromium or Edge and rerun E2E capture to produce live evidence.',
            }];
        const evalStep: VerifyStepResult = {
          step: 'e2e-deterministic',
          passed: false,
          durationMs: 0,
          detail: `e2e-deterministic UNAVAILABLE (${obs.unavailableReasons.join(', ') || 'capture-unavailable'}) — multimodal LLM skipped`,
        };
        steps.push(evalStep);
        await cleanupNewUntrackedEvidence();
        persistReport({
          passed: false, deterministicStatus: 'unavailable', candidateSha: archived.candidateSha, archiveManifestRelPath,
          commandStep, evalStep, evidenceFiles: archived.archivedFiles, truncatedCount: 0, evalOutput: null,
          blockingFindings, attachedMediaCount: 0, attachedMediaBytes: 0,
        });
        return {
          ran: true, passed: false, deterministicStatus: 'unavailable', multimodalReviewRan: false,
          commandStep, evalStep, steps, evidenceFiles: archived.archivedFiles, truncatedEvidenceCount: 0,
          evalOutput: null, blockingFindings, attachedMediaCount: 0, attachedMediaBytes: 0,
          reportRelPath, evidenceDirRelPath, archiveManifestRelPath, resultJsonRelPath,
        };
      }
      if (preArchive) fs.rmSync(archiveRoot, { recursive: true, force: true });
      await cleanupNewUntrackedEvidence();
      persistReport({ passed: false, deterministicStatus: 'fail', commandStep, evidenceFiles: [], truncatedCount: 0, evalOutput: null, blockingFindings: [], includeEvidenceDir: false });
      return {
        ran: true, passed: false, deterministicStatus: 'fail', multimodalReviewRan: false,
        commandStep, steps, evidenceFiles: [],
        truncatedEvidenceCount: 0, evalOutput: null, blockingFindings: [], reportRelPath, resultJsonRelPath,
      };
    }
  }

  const archived = await archiveEvidenceLosslessly(params.diffHash);
  const evidenceFiles = archived.archivedFiles;
  await cleanupNewUntrackedEvidence();

  if (evidenceFiles.length === 0) {
    const required = e2e.requireEvidence === true || specHasE2eSection(params.specContent) || specAndExtraChecks.length > 0;
    if (required) {
      const detail = `Missing required E2E evidence matching ${expandedGlobs.length > 0 ? expandedGlobs.join(', ') : '(no evidenceGlobs configured)'}`;
      const evalStep: VerifyStepResult = { step: 'e2e-eval', passed: false, durationMs: 0, detail };
      steps.push(evalStep);
      persistReport({
        passed: false, deterministicStatus: 'fail', candidateSha: archived.candidateSha, archiveManifestRelPath,
        ...(commandStep ? { commandStep } : {}), evalStep, evidenceFiles, truncatedCount: 0, evalOutput: null,
        blockingFindings: [], attachedMediaCount: 0, attachedMediaBytes: 0,
      });
      return {
        ran: true, passed: false, deterministicStatus: 'fail', multimodalReviewRan: false,
        ...(commandStep ? { commandStep } : {}), evalStep, steps,
        evidenceFiles, truncatedEvidenceCount: 0, evalOutput: null, blockingFindings: [],
        attachedMediaCount: 0, attachedMediaBytes: 0,
        reportRelPath, evidenceDirRelPath, archiveManifestRelPath, resultJsonRelPath,
      };
    }
    const evalStep: VerifyStepResult = { step: 'e2e-eval', passed: true, durationMs: 0, detail: 'e2e-eval skipped (no evidence files)' };
    steps.push(evalStep);
    persistReport({
      passed: true, deterministicStatus: 'pass', candidateSha: archived.candidateSha, archiveManifestRelPath,
      ...(commandStep ? { commandStep } : {}), evalStep, evidenceFiles, truncatedCount: 0, evalOutput: null,
      blockingFindings: [], attachedMediaCount: 0, attachedMediaBytes: 0,
    });
    return {
      ran: true, passed: true, deterministicStatus: 'pass', multimodalReviewRan: false,
      ...(commandStep ? { commandStep } : {}), evalStep, steps,
      evidenceFiles, truncatedEvidenceCount: 0, evalOutput: null, blockingFindings: [],
      attachedMediaCount: 0, attachedMediaBytes: 0,
      reportRelPath, evidenceDirRelPath, archiveManifestRelPath, resultJsonRelPath,
    };
  }

  const mergedTargetsMap = new Map<string, MetricTarget>();
  for (const t of params.metricTargets ?? []) mergedTargetsMap.set(t.key, t);
  const mergedTargets = [...mergedTargetsMap.values()];
  const evalCacheCfg = resolveEvalCacheConfig(params.config.evalCache);
  const runMultimodal = shouldRunMultimodalE2eReview({
    ...(params.multimodalReview !== undefined ? { multimodalReview: params.multimodalReview } : {}),
    ...(params.escalatedBlind !== undefined ? { escalatedBlind: params.escalatedBlind } : {}),
    ...(params.evaluatorFn ? { evaluatorFn: params.evaluatorFn } : {}),
    env,
  });

  const detStart = Date.now();
  const obsEval = evaluateDeterministicE2eObservations({
    repoRoot, archiveRoot, evidenceFiles, minBlockingSeverity,
  });

  if (!runMultimodal) {
    const measurements = mergedTargets.length > 0
      ? evaluateDeterministicMetricTargets({ repoRoot, targets: mergedTargets, evidenceDirAbs: archiveRoot, evidenceFiles })
      : [];
    const failedMetrics = measurements.filter((m) => m.passed === false);
    const metricFindings: E2eFinding[] = failedMetrics.map((m, idx) => ({
      id: `METRIC-${idx + 1}`,
      severity: minBlockingSeverity,
      category: 'performance',
      evidencePath: m.source ?? 'metrics',
      summary: `Metric "${m.key}" measured ${m.value}${m.unit ? ` ${m.unit}` : ''} (expected ${m.operator} ${m.target}${m.unit ? ` ${m.unit}` : ''})`,
      action: `Improve "${m.key}" to satisfy ${m.operator} ${m.target}${m.unit ? ` ${m.unit}` : ''}.`,
    }));
    const blockingFindings = [...metricFindings, ...obsEval.blockingFindings];
    const deterministicStatus: DeterministicE2eStatus =
      failedMetrics.length > 0 || obsEval.status === 'fail' ? 'fail'
        : obsEval.status === 'unavailable' ? 'unavailable'
          : 'pass';
    const passed = deterministicStatus === 'pass';
    const stepName = failedMetrics.length > 0 && obsEval.blockingFindings.length === 0 ? 'e2e-metrics' : 'e2e-deterministic';
    const detail = passed
      ? `e2e-deterministic PASS (${obsEval.summary}; ${measurements.length} metric target(s); multimodal LLM skipped)`
      : deterministicStatus === 'unavailable'
        ? `e2e-deterministic UNAVAILABLE (${obsEval.summary}; multimodal LLM skipped)`
        : `${stepName} FAIL (${blockingFindings.length} finding(s)): ${blockingFindings[0]!.summary}`;
    const evalStep: VerifyStepResult = { step: stepName, passed, durationMs: Date.now() - detStart, detail };
    steps.push(evalStep);
    persistReport({
      passed, deterministicStatus, candidateSha: archived.candidateSha, archiveManifestRelPath,
      ...(commandStep ? { commandStep } : {}), evalStep, evidenceFiles, truncatedCount: 0,
      evalOutput: null, blockingFindings, attachedMediaCount: 0, attachedMediaBytes: 0,
    });
    return {
      ran: true, passed, deterministicStatus, multimodalReviewRan: false,
      ...(commandStep ? { commandStep } : {}), evalStep, steps,
      evidenceFiles, truncatedEvidenceCount: 0, evalOutput: null, blockingFindings,
      attachedMediaCount: 0, attachedMediaBytes: 0,
      reportRelPath, evidenceDirRelPath, archiveManifestRelPath, resultJsonRelPath,
    };
  }

  if (obsEval.status !== 'pass') {
    const evalStep: VerifyStepResult = {
      step: 'e2e-deterministic',
      passed: false,
      durationMs: Date.now() - detStart,
      detail: `e2e-deterministic ${obsEval.status.toUpperCase()} (${obsEval.summary}; multimodal LLM skipped)`,
    };
    steps.push(evalStep);
    persistReport({
      passed: false, deterministicStatus: obsEval.status, candidateSha: archived.candidateSha, archiveManifestRelPath,
      ...(commandStep ? { commandStep } : {}), evalStep, evidenceFiles, truncatedCount: 0,
      evalOutput: null, blockingFindings: obsEval.blockingFindings, attachedMediaCount: 0, attachedMediaBytes: 0,
    });
    return {
      ran: true, passed: false, deterministicStatus: obsEval.status, multimodalReviewRan: false,
      ...(commandStep ? { commandStep } : {}), evalStep, steps,
      evidenceFiles, truncatedEvidenceCount: 0, evalOutput: null, blockingFindings: obsEval.blockingFindings,
      attachedMediaCount: 0, attachedMediaBytes: 0,
      reportRelPath, evidenceDirRelPath, archiveManifestRelPath, resultJsonRelPath,
    };
  }

  if (mergedTargets.length > 0 && evalCacheCfg.shortCircuitOnMetricFail) {
    const mStart = Date.now();
    const measurements = evaluateDeterministicMetricTargets({
      repoRoot, targets: mergedTargets, evidenceDirAbs: archiveRoot, evidenceFiles,
    });
    const failedMetrics = measurements.filter((m) => m.passed === false);
    if (failedMetrics.length > 0) {
      const blockingFindings: E2eFinding[] = failedMetrics.map((m, idx) => ({
        id: `METRIC-${idx + 1}`,
        severity: minBlockingSeverity,
        category: 'performance',
        evidencePath: m.source ?? 'metrics',
        summary: `Metric "${m.key}" measured ${m.value}${m.unit ? ` ${m.unit}` : ''} (expected ${m.operator} ${m.target}${m.unit ? ` ${m.unit}` : ''})`,
        action: `Improve "${m.key}" to satisfy ${m.operator} ${m.target}${m.unit ? ` ${m.unit}` : ''}.`,
      }));
      const evalStep: VerifyStepResult = {
        step: 'e2e-metrics',
        passed: false,
        durationMs: Date.now() - mStart,
        detail: `e2e-metrics FAIL (${failedMetrics.length} metric violation(s)): ${blockingFindings[0]!.summary}`,
      };
      steps.push(evalStep);
      persistReport({
        passed: false, deterministicStatus: 'fail', candidateSha: archived.candidateSha, archiveManifestRelPath,
        ...(commandStep ? { commandStep } : {}), evalStep,
        evidenceFiles, truncatedCount: 0, evalOutput: null, blockingFindings,
        attachedMediaCount: 0, attachedMediaBytes: 0,
      });
      return {
        ran: true, passed: false, deterministicStatus: 'fail', multimodalReviewRan: false,
        ...(commandStep ? { commandStep } : {}), evalStep, steps,
        evidenceFiles, truncatedEvidenceCount: 0, evalOutput: null, blockingFindings,
        attachedMediaCount: 0, attachedMediaBytes: 0,
        reportRelPath, evidenceDirRelPath, archiveManifestRelPath, resultJsonRelPath,
      };
    }
  }

  // Apply AI presentation caps strictly when preparing downstream multimodal LLM prompts (never before archival).
  const evidenceHints = allChecks.map((c) => c.evidenceHint).filter((h): h is string => Boolean(h));
  const {
    selected: promptEvidenceFiles,
    truncatedCount,
    mediaFileCount: attachedMediaCount,
    mediaBytes: attachedMediaBytes,
  } = selectPrioritizedEvidence({
    files: evidenceFiles,
    evidenceHints,
    maxFiles: maxEvidenceFiles,
    maxMediaFiles,
    maxMediaBytes,
  });

  const evaluator = resolveE2eEvaluator(params.config, { hasMedia: attachedMediaCount > 0 });
  const evidenceHash = computeFilesContentHash(repoRoot, promptEvidenceFiles.map((f) => f.archivedPath!));
  const diffHash = archived.diffHash;
  const ontologyHash = params.ontologyHash ?? '';
  const specHash = computeTextSha256(params.specContent);
  const configFingerprint = computeTextSha256(JSON.stringify({
    provider: evaluator.provider, model: evaluator.model, effort: evaluator.effort, routingTier: evaluator.routingTier,
    minBlockingSeverity, maxEvidenceFiles, maxTextBytesPerFile, maxMediaFiles, maxMediaBytes, allChecks,
    layer1Summary: (params.layer1Steps ?? []).map((s) => ({ step: s.step, passed: s.passed })),
  }));
  const cacheKey = computeEvalCacheKey({
    kind: 'e2e', diffHash, ontologyHash, evidenceHash, specHash, configFingerprint,
  });

  if (!params.noCache) {
    const cached = readEvalCache<E2eCachedPayload>(repoRoot, 'e2e', cacheKey, params.config.evalCache);
    if (cached) {
      const payload = cached.payload;
      const routingTier = payload.routingTier ?? evaluator.routingTier;
      const mediaCount = payload.attachedMediaCount ?? attachedMediaCount;
      const mediaBytes = payload.attachedMediaBytes ?? attachedMediaBytes;
      const evalStep: VerifyStepResult = {
        step: 'e2e-eval',
        passed: payload.passed,
        durationMs: 0,
        detail: payload.passed
          ? `e2e-eval PASS [cache hit] (${payload.evalOutput.checkedScenarios.length} scenario(s), ${payload.evalOutput.findings.length} advisory finding(s))`
          : `e2e-eval FAIL [cache hit] (${payload.blockingFindings.length} blocking finding(s)): ${payload.blockingFindings[0]?.summary ?? payload.evalOutput.summary}`,
      };
      steps.push(evalStep);
      persistReport({
        passed: payload.passed, deterministicStatus: payload.passed ? 'pass' : 'fail',
        candidateSha: archived.candidateSha, archiveManifestRelPath,
        ...(commandStep ? { commandStep } : {}), evalStep,
        evidenceFiles, truncatedCount, evalOutput: payload.evalOutput,
        blockingFindings: payload.blockingFindings,
        evaluatorLabel: `${payload.evaluatorProvider}/${payload.evaluatorModel}`,
        evaluatorProvider: payload.evaluatorProvider, evaluatorModel: payload.evaluatorModel,
        routingTier, attachedMediaCount: mediaCount, attachedMediaBytes: mediaBytes,
        cacheHit: true, cacheKey,
      });
      return {
        ran: true, passed: payload.passed, deterministicStatus: payload.passed ? 'pass' : 'fail',
        multimodalReviewRan: true,
        ...(commandStep ? { commandStep } : {}), evalStep, steps,
        evidenceFiles, truncatedEvidenceCount: truncatedCount,
        evalOutput: payload.evalOutput, blockingFindings: payload.blockingFindings,
        evaluatorModel: payload.evaluatorModel, evaluatorProvider: payload.evaluatorProvider,
        routingTier, attachedMediaCount: mediaCount, attachedMediaBytes: mediaBytes,
        reportRelPath, evidenceDirRelPath, archiveManifestRelPath, resultJsonRelPath,
        cacheHit: true, cacheKey,
      };
    }
  }

  const evalTimeoutMs = evaluator.timeoutMs ?? params.config.evaluatorTimeoutMs;
  const evalStart = Date.now();
  const hasChecks = allChecks.length > 0;
  const jsonSchema = buildE2eEvalJsonSchema(hasChecks);
  const evalRun = await stageAndDispatchMultimodalEval({
    sourceRoot: repoRoot,
    files: promptEvidenceFiles,
    provider: evaluator.provider,
    model: evaluator.model,
    effort: evaluator.effort,
    jsonSchema,
    timeoutMs: evalTimeoutMs,
    env,
    requireStaging: true,
    tempDirPrefix: 'crucible-e2e-stage-',
    contextLabel: 'e2e.evaluator',
    truncatedCount,
    maxTextBytesPerFile,
    maxTotalInlineTextBytes: DEFAULT_MAX_TOTAL_INLINE_TEXT_BYTES,
    buildPrompt: ({ stagingDir, stagedFiles }) =>
      buildE2eEvalPrompt({
        slug,
        specContent: params.specContent,
        ...(commandStep ? { commandStep } : {}),
        ...(params.layer1Steps && params.layer1Steps.length > 0 ? { layer1Steps: params.layer1Steps } : {}),
        evidenceFiles: stagedFiles,
        truncatedCount,
        stagingDir: stagingDir!,
        maxTextBytesPerFile,
        ...(hasChecks ? { checks: allChecks } : {}),
        provider: evaluator.provider,
      }),
    ...(params.evaluatorFn
      ? {
          evaluatorFn: (req) =>
            params.evaluatorFn!({
              stagingDir: req.stagingDir!,
              provider: req.provider,
              model: req.model,
              effort: req.effort,
              prompt: req.prompt,
              jsonSchema: req.jsonSchema,
              timeoutMs: req.timeoutMs,
              evidenceFiles: req.stagedFiles,
              env: req.env,
            }),
        }
      : {}),
    ...(params.providerRunners
      ? {
          providerRunners: {
            ...(params.providerRunners.agy ? { agyReadOnly: params.providerRunners.agy } : {}),
            ...(params.providerRunners.codex ? { codexReadOnly: params.providerRunners.codex } : {}),
            ...(params.providerRunners.claude ? { claude: params.providerRunners.claude } : {}),
          },
        }
      : {}),
  });

  const parsed = parseE2eEvalOutput(
    evalRun.runnerRes.parsedJson,
    minBlockingSeverity,
    hasChecks ? allChecks : undefined,
  );
  const evalModel = evalRun.runnerRes.observedModel ?? evaluator.model;
  const evalStep: VerifyStepResult = {
    step: 'e2e-eval',
    passed: parsed.passed,
    durationMs: Date.now() - evalStart,
    detail: parsed.passed
      ? `e2e-eval PASS (${parsed.output.checkedScenarios.length} scenario(s), ${parsed.output.findings.length} advisory finding(s))`
      : `e2e-eval FAIL (${parsed.blockingFindings.length} blocking finding(s)): ${parsed.blockingFindings[0]?.summary ?? parsed.output.summary}`,
  };
  steps.push(evalStep);

  writeEvalCache<E2eCachedPayload>(repoRoot, {
    kind: 'e2e',
    cacheKey,
    diffHash,
    ontologyHash,
    evidenceHash,
    specHash,
    configFingerprint,
    slug,
    payload: {
      evalOutput: parsed.output,
      blockingFindings: parsed.blockingFindings,
      passed: parsed.passed,
      evaluatorModel: evalModel,
      evaluatorProvider: evaluator.provider,
      routingTier: evaluator.routingTier,
      attachedMediaCount,
      attachedMediaBytes,
    },
  }, params.config.evalCache);

  const stagedByRel = new Map(evalRun.stagedFiles.map((f) => [f.relPath, f]));
  const finalEvidenceFiles: E2eEvidenceFile[] = evidenceFiles.map((f) => stagedByRel.get(f.relPath) ?? f);
  const deterministicStatus: DeterministicE2eStatus = parsed.passed ? 'pass' : 'fail';

  persistReport({
    passed: parsed.passed, deterministicStatus, candidateSha: archived.candidateSha, archiveManifestRelPath,
    ...(commandStep ? { commandStep } : {}), evalStep,
    evidenceFiles: finalEvidenceFiles, truncatedCount, evalOutput: parsed.output,
    blockingFindings: parsed.blockingFindings, evaluatorLabel: `${evaluator.provider}/${evalModel}`,
    evaluatorProvider: evaluator.provider, evaluatorModel: evalModel,
    routingTier: evaluator.routingTier, attachedMediaCount, attachedMediaBytes,
    cacheHit: false, cacheKey,
  });

  return {
    ran: true, passed: parsed.passed, deterministicStatus, multimodalReviewRan: true,
    ...(commandStep ? { commandStep } : {}), evalStep, steps,
    evidenceFiles: finalEvidenceFiles, truncatedEvidenceCount: truncatedCount,
    evalOutput: parsed.output, blockingFindings: parsed.blockingFindings,
    evaluatorModel: evalModel, evaluatorProvider: evaluator.provider,
    routingTier: evaluator.routingTier, attachedMediaCount, attachedMediaBytes,
    ...(evalRun.runnerRes.usage ? { usage: evalRun.runnerRes.usage } : {}),
    reportRelPath, evidenceDirRelPath, archiveManifestRelPath, resultJsonRelPath,
    cacheHit: false, cacheKey,
  };
}
