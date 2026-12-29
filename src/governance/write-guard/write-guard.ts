import * as crypto from 'node:crypto';
import * as path from 'node:path';
import { parseSpecForPlan } from '../../intelligence/indexing/code-index-spec.js';
import { DEFAULT_PROJECT_PATHS, globToRegExp, isGovernanceRelPath, SAFE_SLUG_PATTERN, type ResolvedProjectPaths } from '../../config.js';
import { isVerificationSurfacePath } from '../protocol/task-contract.js';
import type { ArchitecturalTransitionWaiver, TaskKind, VerifyStepResult, WriteGuardConfig, WriteGuardMode, WriteGuardViolationKind } from '../../types.js';

export type { WriteGuardViolationKind };

export const DEFAULT_CONSOLIDATE_MAX_EXTRA_CALLER_FILES = 12;

export const VALID_TASK_KINDS = ['explore', 'build', 'refine', 'consolidate'] as const satisfies readonly TaskKind[];
const VALID_HEADER_TASK_KINDS = new Set<TaskKind>(VALID_TASK_KINDS);
const HEADER_META_LINE_RE = /^\s*(?:[-*]\s+)?(?:\*\*([A-Za-z][A-Za-z0-9_-]*):\*\*|\*\*([A-Za-z][A-Za-z0-9_-]*)\*\*:|([A-Za-z][A-Za-z0-9_-]*):)\s*(.*)$/;
const HEADER_FENCE_RE = /^\s*(?:```|~~~)/;

/** Extracts `Kind:` and optional `Transition:`/`Transition-Waiver:` headers. */
export function parseSpecHeaderKindAndTransition(specMarkdown: string): { taskKind?: TaskKind; transitionId?: string; invalidTransitionRaw?: string } {
  let inFence = false;
  let taskKind: TaskKind | undefined;
  let transitionId: string | undefined;
  let invalidTransitionRaw: string | undefined;
  for (const rawLine of specMarkdown.split(/\r?\n/)) {
    if (HEADER_FENCE_RE.test(rawLine)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (/^##\s+/.test(rawLine)) break;
    const m = HEADER_META_LINE_RE.exec(rawLine);
    if (!m) continue;
    const key = (m[1] ?? m[2] ?? m[3] ?? '').trim().toLowerCase();
    const rawVal = (m[4] ?? '').trim();
    const tickMatch = /^(`+)([^`\r\n]+)\1/.exec(rawVal);
    const val = (tickMatch ? tickMatch[2]! : rawVal).trim().replace(/^`+|`+$/g, '');
    if (!val || val.toLowerCase() === 'none' || val === '-') continue;
    if (key === 'kind' && taskKind === undefined) {
      const lower = val.toLowerCase() as TaskKind;
      if (VALID_HEADER_TASK_KINDS.has(lower)) taskKind = lower;
    } else if ((key === 'transition' || key === 'transition-waiver') && transitionId === undefined && invalidTransitionRaw === undefined) {
      if (SAFE_SLUG_PATTERN.test(val)) transitionId = val;
      else invalidTransitionRaw = val;
    }
  }
  return {
    ...(taskKind !== undefined ? { taskKind } : {}),
    ...(transitionId !== undefined ? { transitionId } : {}),
    ...(invalidTransitionRaw !== undefined ? { invalidTransitionRaw } : {}),
  };
}

/** Evaluates whether an Architectural Transition waiver is currently active and eligible for a task. */
export function evaluateTransitionWaiverEligibility(
  waiver: ArchitecturalTransitionWaiver | null | undefined,
  opts?: { slug?: string; now?: string; netProductionLines?: number },
): { active: boolean; reason?: string } {
  if (!waiver) return { active: false, reason: 'none' };
  if (waiver.status !== 'active') return { active: false, reason: 'transition-waiver-inactive' };
  if (waiver.expiresAt !== undefined) {
    const expMs = Date.parse(waiver.expiresAt);
    const nowMs = opts?.now ? Date.parse(opts.now) : Date.now();
    if (!Number.isFinite(expMs) || !Number.isFinite(nowMs) || expMs <= nowMs) {
      return { active: false, reason: 'transition-waiver-expired' };
    }
  }
  const slug = opts?.slug?.trim();
  if (waiver.allowedSlugs && waiver.allowedSlugs.length > 0) {
    const allowed = slug !== undefined && (waiver.allowedSlugs.includes(slug) || slug === waiver.retireSlug);
    if (!allowed) return { active: false, reason: 'transition-waiver-slug-mismatch' };
  }
  if (waiver.maxSteps !== undefined) {
    const alreadyApplied = slug !== undefined && waiver.appliedSlugs.includes(slug);
    const isRetire = slug !== undefined && slug === waiver.retireSlug;
    if (!alreadyApplied && !isRetire && waiver.appliedSlugs.length >= waiver.maxSteps) {
      return { active: false, reason: 'transition-waiver-step-limit' };
    }
  }
  if (
    waiver.maxTemporaryNetLines !== undefined &&
    opts?.netProductionLines !== undefined &&
    opts.netProductionLines > waiver.maxTemporaryNetLines
  ) {
    return { active: false, reason: 'transition-waiver-loc-exceeded' };
  }
  return { active: true };
}

export interface WriteGuardGovernanceContext {
  taskSpecRelPath: string;
  rootSpecContent?: string;
  worktreeSpecContent?: string;
  expectedSpecContent?: string;
  expectedSpecHash?: string;
  deletedFiles?: readonly string[];
  existingFiles?: readonly string[];
}

/** Computes a SHA-256 hash of a normalized task specification (line-ending/trailing-newline agnostic). */
export function computeNormalizedSpecHash(content: string): string {
  return crypto.createHash('sha256').update(normalizeSpecText(content)).digest('hex');
}

export interface WriteGuardViolation {
  filePath: string;
  kind: WriteGuardViolationKind;
  matchedRule: string;
}

export interface WriteGuardEvaluation {
  enabled: boolean;
  mode: WriteGuardMode;
  passed: boolean;
  checkedFiles: number;
  exemptFiles: string[];
  blockingViolations: WriteGuardViolation[];
  advisoryViolations: WriteGuardViolation[];
  forbiddenRulesCount: number;
  allowedRulesCount: number;
  taskKind?: TaskKind;
  consolidateRelaxationApplied?: boolean;
  transitionWaiverId?: string;
  summary: string;
}

const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[a-z]+$|Tests?\.[a-z]+$/i;

const normalizeRepoRelPath = (raw: string): string =>
  raw.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');

const normalizeSpecText = (raw: string): string => raw.replace(/\r\n/g, '\n').trim();

const compileCaseInsensitiveGlobs = (globs: readonly string[]): Array<{ glob: string; re: RegExp }> =>
  globs.map((glob) => ({ glob, re: new RegExp(globToRegExp(glob).source, 'i') }));

const dedupeStrings = (items: readonly string[]): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (item && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
};

const EXISTING_TEST_LOCK_PATTERNS: readonly RegExp[] = [
  /\bkeep(?:\s+(?:all|other|the))?\s+existing\s+test(?:s|\s+files?)?\s+intact\b/i,
  /\b(?:do\s+not|don['’]t|must\s+not|never)\s+(?:modify|edit|change|touch|alter|weaken)(?:\s+(?:or|\/)\s+(?:modify|edit|change|touch|alter|weaken|delete|remove))?\s+(?:(?:any|all|other|the)\s+)?existing\s+test(?:s|\s+files?)?\b/i,
  /既存の?テスト(?:ファイル)?(?:(?:を|は|に|の)?(?:変更|編集|修正)(?:は|を)?(?:禁止|不可|しない|せず)|(?:を|は|に)?触らない|(?:を|は)?そのまま(?:維持|残す))/,
];

/** Returns true if `specMarkdown` declares a natural-language directive locking existing test files outside code blocks/spans. */
export function hasExistingTestLockDirective(specMarkdown: string): boolean {
  let activeFence: { char: '`' | '~'; len: number } | null = null;
  for (const rawLine of specMarkdown.split(/\r?\n/)) {
    if (activeFence) {
      const closeMatch = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(rawLine);
      if (closeMatch && closeMatch[1]![0] === activeFence.char && closeMatch[1]!.length >= activeFence.len) {
        activeFence = null;
      }
      continue;
    }
    const openMatch = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(rawLine);
    if (openMatch) {
      const marker = openMatch[1]!;
      const rest = openMatch[2] ?? '';
      if (marker[0] !== '`' || !rest.includes('`')) {
        activeFence = { char: marker[0] as '`' | '~', len: marker.length };
        continue;
      }
    }
    const cleaned = rawLine
      .replace(/``(?:[^`\r\n]|`(?!`))+``|`[^`\r\n]+`/g, ' \u0000 ')
      .replace(/\*\*|__/g, '');
    if (EXISTING_TEST_LOCK_PATTERNS.some((re) => re.test(cleaned))) return true;
  }
  return false;
}

// A generated WorkOrder reserves its test paths alongside production paths.
// The convenience allowance for manual specs would bypass those reservations.
function allowsUnscopedTests(params: { specMarkdown: string; specPath?: string; config?: WriteGuardConfig }): boolean {
  // Both Forge and verification pass the projection path. Keep the header
  // check for callers that only have the rendered Markdown.
  if (params.specPath && /(?:^|\/)\.crucible-runtime\/work-orders\/[^/]+\.md$/i.test(params.specPath.replace(/\\/g, '/'))) return false;
  return (params.config?.allowTestFiles ?? true) && !/^- \*\*WorkOrder Revision:\*\* `v\d+`\s*$/m.test(params.specMarkdown);
}

/** Evaluates changed repository files against spec-declared forbidden/allowed rules without LLM calls or disk writes. */
export function explicitFiles(markdown: string): string[] | undefined {
  const header = /^- \*\*WorkOrder Revision:\*\* `v\d+`\r?\n- \*\*Explicit files only:\*\* (.+)$/m.exec(markdown);
  return header ? JSON.parse(header[1]!) : undefined;
}

export function evaluateSpecWriteGuard(params: {
  specMarkdown: string;
  specPath?: string;
  changedFiles: readonly string[];
  deletedFiles?: readonly string[];
  existingFiles?: readonly string[];
  config?: WriteGuardConfig;
  paths?: ResolvedProjectPaths;
  governanceGuard?: WriteGuardGovernanceContext;
  taskKind?: TaskKind;
  netProductionLines?: number;
  transitionWaiver?: ArchitecturalTransitionWaiver | null;
  consolidateMaxExtraCallerFiles?: number;
  now?: string;
}): WriteGuardEvaluation {
  const mode: WriteGuardMode = params.config?.mode ?? 'scoped-strict';
  const allowTestFiles = allowsUnscopedTests(params);
  const allowExistingTestFiles = allowTestFiles && (params.config?.allowExistingTestFiles ?? false);

  if (mode === 'off') {
    return {
      enabled: false,
      mode: 'off',
      passed: true,
      checkedFiles: 0,
      exemptFiles: [],
      blockingViolations: [],
      advisoryViolations: [],
      forbiddenRulesCount: 0,
      allowedRulesCount: 0,
      summary: 'Write guard disabled (mode=off).',
    };
  }

  const spec = parseSpecForPlan(params.specMarkdown, params.specPath);
  const headerMeta = parseSpecHeaderKindAndTransition(params.specMarkdown);
  const effectiveTaskKind = params.taskKind ?? headerMeta.taskKind;
  const effectiveSlug = spec.slug || (params.specPath ? path.posix.basename(params.specPath.replace(/\\/g, '/'), path.posix.extname(params.specPath)) : '');
  const waiverCheck = evaluateTransitionWaiverEligibility(params.transitionWaiver, {
    ...(effectiveSlug ? { slug: effectiveSlug } : {}),
    ...(params.now ? { now: params.now } : {}),
    ...(params.netProductionLines !== undefined ? { netProductionLines: params.netProductionLines } : {}),
  });
  const isConsolidate = effectiveTaskKind === 'consolidate';
  const netLines = params.netProductionLines;
  const consolidateSubtractive = isConsolidate && netLines !== undefined && netLines <= 0;
  const consolidatePositiveWithoutWaiver = isConsolidate && netLines !== undefined && netLines > 0 && !waiverCheck.active;
  const consolidateRelaxed = isConsolidate && (consolidateSubtractive || waiverCheck.active);
  const effectiveAllowExistingTestFiles = allowExistingTestFiles || (consolidateRelaxed && allowTestFiles);
  const maxExtraCallers = Math.max(0, Math.trunc(params.consolidateMaxExtraCallerFiles ?? DEFAULT_CONSOLIDATE_MAX_EXTRA_CALLER_FILES));
  const waiverOnlyScope = consolidateRelaxed && !consolidateSubtractive && (params.transitionWaiver?.scopeGlobs.length ?? 0) > 0;
  const waiverScopeMatchers = waiverOnlyScope
    ? compileCaseInsensitiveGlobs(params.transitionWaiver!.scopeGlobs)
    : [];
  const paths = params.paths ?? DEFAULT_PROJECT_PATHS;
  const extraForbiddenGlobs = params.config?.extraForbiddenGlobs ?? [];
  const targets = explicitFiles(params.specMarkdown);
  const extraAllowedGlobs = targets ? [] : params.config?.extraAllowedGlobs ?? [];

  const gov = params.governanceGuard;
  const taskSpecLower = gov ? normalizeRepoRelPath(gov.taskSpecRelPath).toLowerCase() : '';
  const taskSpecExempt = !gov || gov.rootSpecContent === undefined || (
    gov.worktreeSpecContent !== undefined && (
      normalizeSpecText(gov.worktreeSpecContent) === normalizeSpecText(gov.rootSpecContent) ||
      (gov.expectedSpecContent !== undefined && normalizeSpecText(gov.worktreeSpecContent) === normalizeSpecText(gov.expectedSpecContent)) ||
      (gov.expectedSpecHash !== undefined && computeNormalizedSpecHash(gov.worktreeSpecContent) === gov.expectedSpecHash)
    )
  );
  const specsDirLower = normalizeRepoRelPath(paths.specsDir).toLowerCase();
  const trialsDirLower = normalizeRepoRelPath(paths.trialsDir).toLowerCase();
  const discardsDirLower = normalizeRepoRelPath(paths.discardsDir).toLowerCase();
  const ledgerLower = normalizeRepoRelPath(paths.usageLedgerRel).toLowerCase();
  const costReportLower = normalizeRepoRelPath(paths.costReportRel).toLowerCase();
  const isUnder = (lower: string, dirLower: string): boolean => lower === dirLower || lower.startsWith(`${dirLower}/`);

  const normalizedFiles = [...new Set(params.changedFiles.map(normalizeRepoRelPath).filter(Boolean))].sort();
  const normalizedDeleted = [...new Set([
    ...(params.deletedFiles ?? []),
    ...(params.governanceGuard?.deletedFiles ?? []),
  ].map(normalizeRepoRelPath).filter(Boolean))].sort();
  const deletedFileSet = new Set(normalizedDeleted.map((f) => f.toLowerCase()));
  const normalizedExisting = [...new Set([
    ...(params.existingFiles ?? []),
    ...(params.governanceGuard?.existingFiles ?? []),
  ].map(normalizeRepoRelPath).filter(Boolean))];
  const existingFileSet = new Set(normalizedExisting.map((f) => f.toLowerCase()));
  const existingTestLocked = hasExistingTestLockDirective(params.specMarkdown);
  const exemptFiles: string[] = [];
  const candidateFiles: string[] = [];
  for (const filePath of normalizedFiles) {
    if (!gov) {
      if (isGovernanceRelPath(filePath, paths)) exemptFiles.push(filePath);
      else candidateFiles.push(filePath);
    } else {
      const lower = filePath.toLowerCase();
      if (isUnder(lower, '.crucible-runtime') || (lower === taskSpecLower && taskSpecExempt)) exemptFiles.push(filePath);
      else candidateFiles.push(filePath);
    }
  }
  const exemptLowerSet = new Set(exemptFiles.map((f) => f.toLowerCase()));
  const candidateLowerSet = new Set(candidateFiles.map((f) => f.toLowerCase()));

  const forbiddenPathMap = new Map<string, string>();
  const forbiddenBasenameMap = new Map<string, string>();
  for (const fp of spec.forbiddenPaths) {
    const normFp = normalizeRepoRelPath(fp);
    const key = normFp.toLowerCase();
    if (!forbiddenPathMap.has(key)) forbiddenPathMap.set(key, fp);
    if (!normFp.includes('/') && !forbiddenBasenameMap.has(key)) forbiddenBasenameMap.set(key, fp);
  }
  const forbiddenGlobMatchers = compileCaseInsensitiveGlobs(spec.forbiddenGlobs);
  const extraForbiddenMatchers = compileCaseInsensitiveGlobs(extraForbiddenGlobs);

  const hasSpecAllowlist = spec.allowedFiles.length > 0 || spec.allowedGlobs.length > 0;
  const allowedPathSet = new Set(spec.allowedFiles.map((f) => normalizeRepoRelPath(f).toLowerCase()));
  const specAllowedGlobMatchers = compileCaseInsensitiveGlobs(spec.allowedGlobs);
  const allowedGlobMatchers = compileCaseInsensitiveGlobs([...spec.allowedGlobs, ...extraAllowedGlobs]);
  const isExplicitlyInSpecScope = (filePath: string, lower: string): boolean =>
    allowedPathSet.has(lower) || specAllowedGlobMatchers.some((m) => m.re.test(filePath));

  const blockingViolations: WriteGuardViolation[] = [];
  const advisoryViolations: WriteGuardViolation[] = [];

  if (consolidatePositiveWithoutWaiver) {
    const violation: WriteGuardViolation = {
      filePath: params.specPath ? normalizeRepoRelPath(params.specPath) : '<consolidate>',
      kind: 'consolidate-invariant',
      matchedRule: waiverCheck.reason === 'transition-waiver-loc-exceeded'
        ? 'transition-waiver-loc-exceeded'
        : 'consolidate-net-loc-positive',
    };
    if (mode === 'strict' || mode === 'scoped-strict') blockingViolations.push(violation);
    else advisoryViolations.push(violation);
  }

  const extraCallerCandidates: string[] = [];

  if (targets) {
    for (const filePath of new Set([...candidateFiles, ...normalizedDeleted])) {
      if (!targets.includes(filePath)) {
        blockingViolations.push({ filePath, kind: 'outside-allowed', matchedRule: 'Explicit files only' });
      }
    }
  }
  for (const filePath of candidateFiles) {
    const lower = filePath.toLowerCase();
    if (gov) {
      if (lower === taskSpecLower) {
        blockingViolations.push({ filePath, kind: 'governance-protected', matchedRule: 'task-spec-tampered' });
        continue;
      }
      if (lower === 'overview.md' || isUnder(lower, trialsDirLower) || isUnder(lower, discardsDirLower) || lower === ledgerLower || lower === costReportLower) {
        blockingViolations.push({ filePath, kind: 'governance-protected', matchedRule: 'governance-artifact' });
        continue;
      }
      if (isUnder(lower, specsDirLower)) {
        const explicitlyAllowed = allowedPathSet.has(lower) || specAllowedGlobMatchers.some((m) => m.re.test(filePath));
        if (!explicitlyAllowed) {
          blockingViolations.push({ filePath, kind: 'governance-protected', matchedRule: 'other-task-spec' });
          continue;
        }
      }
    }
    const matchedForbiddenPath = forbiddenPathMap.get(lower) ?? forbiddenBasenameMap.get(path.posix.basename(lower));
    if (matchedForbiddenPath) {
      blockingViolations.push({ filePath, kind: 'forbidden-path', matchedRule: matchedForbiddenPath });
      continue;
    }
    const matchedForbiddenGlob = forbiddenGlobMatchers.find((m) => m.re.test(filePath));
    if (matchedForbiddenGlob) {
      blockingViolations.push({ filePath, kind: 'forbidden-glob', matchedRule: matchedForbiddenGlob.glob });
      continue;
    }
    const matchedExtraForbidden = extraForbiddenMatchers.find((m) => m.re.test(filePath));
    if (matchedExtraForbidden) {
      blockingViolations.push({ filePath, kind: 'extra-forbidden', matchedRule: matchedExtraForbidden.glob });
      continue;
    }
    if (isVerificationSurfacePath(filePath) && !isExplicitlyInSpecScope(filePath, lower)) {
      blockingViolations.push({ filePath, kind: 'verification-surface', matchedRule: 'verification-surface' });
      continue;
    }
    if (deletedFileSet.has(lower) && TEST_FILE_RE.test(filePath) && !isExplicitlyInSpecScope(filePath, lower)) {
      blockingViolations.push({ filePath, kind: 'verification-surface', matchedRule: 'test-file-deleted' });
      continue;
    }
    if (existingTestLocked && existingFileSet.has(lower) && TEST_FILE_RE.test(filePath) && !isExplicitlyInSpecScope(filePath, lower)) {
      blockingViolations.push({ filePath, kind: 'verification-surface', matchedRule: 'existing-test-protected' });
      continue;
    }

    if (targets || !hasSpecAllowlist) continue;
    const isExplicitAllowed = allowedPathSet.has(lower) || allowedGlobMatchers.some((m) => m.re.test(filePath));
    const isTestFile = TEST_FILE_RE.test(filePath);
    const isExistingTest = existingFileSet.has(lower) && isTestFile;
    const isTestAllowed = allowTestFiles && isTestFile && (!isExistingTest || effectiveAllowExistingTestFiles);
    if (!(isExplicitAllowed || isTestAllowed)) {
      if (consolidateRelaxed && !isTestFile) {
        if (waiverOnlyScope && !waiverScopeMatchers.some((m) => m.re.test(filePath))) {
          const violation: WriteGuardViolation = {
            filePath,
            kind: 'outside-allowed',
            matchedRule: 'Target Scope (outside transition waiver scope)',
          };
          if (mode === 'strict' || mode === 'scoped-strict') blockingViolations.push(violation);
          else advisoryViolations.push(violation);
        } else {
          extraCallerCandidates.push(filePath);
        }
        continue;
      }
      const violation: WriteGuardViolation = {
        filePath,
        kind: 'outside-allowed',
        matchedRule: isExistingTest ? 'Target Scope (existing test file)' : 'Target Scope',
      };
      if (mode === 'strict' || mode === 'scoped-strict') blockingViolations.push(violation);
      else advisoryViolations.push(violation);
    }
  }

  if (consolidateRelaxed && extraCallerCandidates.length > maxExtraCallers) {
    const matchedRule = `consolidate-caller-limit (${extraCallerCandidates.length} > ${maxExtraCallers})`;
    for (const filePath of extraCallerCandidates.slice(maxExtraCallers)) {
      const violation: WriteGuardViolation = { filePath, kind: 'outside-allowed', matchedRule };
      if (mode === 'strict' || mode === 'scoped-strict') blockingViolations.push(violation);
      else advisoryViolations.push(violation);
    }
  }

  for (const delPath of normalizedDeleted) {
    const lower = delPath.toLowerCase();
    if (candidateLowerSet.has(lower) || exemptLowerSet.has(lower)) continue;
    if (TEST_FILE_RE.test(delPath) && !isExplicitlyInSpecScope(delPath, lower)) {
      blockingViolations.push({ filePath: delPath, kind: 'verification-surface', matchedRule: 'test-file-deleted' });
    }
  }

  const forbiddenRulesCount = spec.forbiddenPaths.length + spec.forbiddenGlobs.length + extraForbiddenGlobs.length;
  const allowedRulesCount = spec.allowedFiles.length + spec.allowedGlobs.length + extraAllowedGlobs.length;
  const passed = blockingViolations.length === 0;
  const advisorySuffix = advisoryViolations.length > 0 ? `, ${advisoryViolations.length} advisory` : '';
  const summary = passed
    ? `Write guard passed (mode=${mode}, checked=${candidateFiles.length}, exempt=${exemptFiles.length}${advisorySuffix}).`
    : `Write guard blocked ${blockingViolations.length} file(s) (mode=${mode}, checked=${candidateFiles.length}).`;

  return {
    enabled: true,
    mode,
    passed,
    checkedFiles: candidateFiles.length,
    exemptFiles,
    blockingViolations,
    advisoryViolations,
    forbiddenRulesCount,
    allowedRulesCount,
    ...(effectiveTaskKind !== undefined ? { taskKind: effectiveTaskKind } : {}),
    ...(consolidateRelaxed ? { consolidateRelaxationApplied: true } : {}),
    ...(waiverCheck.active && params.transitionWaiver ? { transitionWaiverId: params.transitionWaiver.id } : {}),
    summary,
  };
}

/** Formats a write-guard evaluation as a deterministic `spec-write-guard` verification step result. */
export function formatWriteGuardStepResult(evaluation: WriteGuardEvaluation, durationMs: number): VerifyStepResult {
  if (!evaluation.passed) {
    const lines = evaluation.blockingViolations.map((v) => `- ${v.filePath} [${v.kind}: ${v.matchedRule}]`);
    const detail = [
      evaluation.summary,
      ...lines,
      'Revert forbidden or out-of-scope edits (e.g. git checkout -- <file> or git rm / clean untracked files) and re-run verification.',
    ].join('\n');
    return { step: 'spec-write-guard', passed: false, durationMs, detail };
  }

  const detail = evaluation.advisoryViolations.length > 0
    ? `${evaluation.summary}\nAdvisory (outside Target Scope): ${evaluation.advisoryViolations.map((v) => `${v.filePath} [${v.kind}: ${v.matchedRule}]`).join(', ')}`
    : evaluation.summary;
  return { step: 'spec-write-guard', passed: true, durationMs, detail };
}

/** Formats concise write-guard constraints for Forge Surgeon prompts, or `null` when no active rules apply. */
export function formatWriteGuardPromptConstraint(params: {
  displayedScope?: readonly string[];
  specMarkdown: string;
  specPath?: string;
  config?: WriteGuardConfig;
}): string | null {
  const mode: WriteGuardMode = params.config?.mode ?? 'scoped-strict';
  if (mode === 'off') return null;

  const spec = parseSpecForPlan(params.specMarkdown, params.specPath);
  const forbiddenRules = dedupeStrings([
    ...spec.forbiddenPaths,
    ...spec.forbiddenGlobs,
    ...(params.config?.extraForbiddenGlobs ?? []),
  ]);
  const hasSpecAllowlist = spec.allowedFiles.length > 0 || spec.allowedGlobs.length > 0;
  const allowedRules = explicitFiles(params.specMarkdown) ?? ((mode === 'strict' || mode === 'scoped-strict') && hasSpecAllowlist
    ? dedupeStrings([...spec.allowedFiles, ...spec.allowedGlobs, ...(params.config?.extraAllowedGlobs ?? [])])
    : []);

  const existingTestLocked = hasExistingTestLockDirective(params.specMarkdown);
  const headerMeta = parseSpecHeaderKindAndTransition(params.specMarkdown);
  const isConsolidate = headerMeta.taskKind === 'consolidate';
  const allowTestFiles = allowsUnscopedTests(params);
  const allowExistingTestFiles = allowTestFiles && (params.config?.allowExistingTestFiles ?? false);

  if (forbiddenRules.length === 0 && allowedRules.length === 0 && !existingTestLocked && !isConsolidate) return null;

  const parts: string[] = [];
  if (forbiddenRules.length > 0) {
    parts.push(`Write Guard (mode=${mode}): Do NOT modify or create forbidden paths/globs: ${forbiddenRules.join(', ')}.`);
  }
  if (allowedRules.length > 0) {
    const testNote = !allowTestFiles
      ? ''
      : allowExistingTestFiles
        ? ' (plus matching test files)'
        : ' (plus NEW test files only; do NOT modify existing test files outside Target Scope)';
    const displayed = new Set(params.displayedScope);
    const rules = displayed.size === allowedRules.length && allowedRules.every(rule => displayed.has(rule))
      ? 'the listed Target Scope entries in the specification'
      : allowedRules.join(', ');
    parts.push(`Write Guard Strict Target Scope: Only modify files matching ${rules}${testNote}.`);
  }
  if (existingTestLocked) {
    parts.push('Write Guard Existing Test Lock: Do NOT modify or delete existing test files outside Target Scope.');
  }
  if (isConsolidate) {
    parts.push(`Write Guard Consolidate Mode: Bounded caller updates (<= ${DEFAULT_CONSOLIDATE_MAX_EXTRA_CALLER_FILES}) and existing test consolidation require signed net production LOC <= 0 or an active Architectural Transition waiver.`);
  }
  return parts.join('\n');
}
