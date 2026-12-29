import * as fs from 'node:fs';
import * as path from 'node:path';
import { findUnparsedForbiddenLines, parseSpecForPlan } from '../../intelligence/indexing/code-index-spec.js';
import {
  assertSafeRelPath,
  assertSafeSlug,
  resolveSpecRelPath,
  globToRegExp,
  isGovernanceRelPath,
  loadConfig,
  normalizeWinPath,
  resolveProjectPaths,
  SAFE_SLUG_PATTERN,
} from '../../config.js';
import { doesPathOrGlobMatchGlob, resolveOntologyConfig, resolveOntologyForPaths } from '../ontology/ontology-catalog.js';
import { parseSpecTestRefactoringDirectives, specHasExplicitCoverageWaiver } from '../../verification/review/oracle-integrity.js';
import {
  evaluatePreSpecStructuralDiagnostics,
  type AcceptedCommitDriftSample,
  type PreSpecStructuralDiagnosticsResult,
} from '../../execution/forge/pivot-engine.js';
import { resolveRubricConfig } from '../../verification/review/rubric-catalog.js';
import { resolveSubsystemDefinitions } from '../../verification/evidence/subsystem-evidence.js';
import { ownershipPreflight } from '../scope/ownership-preflight.js';
import { hasOrderContent } from './work-order-requirements.js';
import {
  hasExistingTestLockDirective,
  parseSpecHeaderKindAndTransition,
  VALID_TASK_KINDS,
} from '../write-guard/write-guard.js';
import type {
  CrucibleConfig,
  SpecLintIssue,
  SpecLintResult,
  TaskComplexity,
  TaskKind,
} from '../../types.js';

export const DEFAULT_MAX_TARGET_FILES = 5;
const SKIP_SCAN_DIRS = new Set(['.git', 'node_modules', 'dist', '.crucible-runtime']);
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[a-z0-9]+$|Tests?\.[a-z0-9]+$/i;
const FENCE_RE = /^\s*(?:```|~~~)/;
const HEADER_META_RE = /^\s*(?:[-*]\s+)?(?:\*\*([A-Za-z][A-Za-z0-9 _-]*?):\*\*|\*\*([A-Za-z][A-Za-z0-9 _-]*?)\*\*:|([A-Za-z][A-Za-z0-9 _-]*?):)\s*(.*)$/;
const IGNORED_META_VALUES = new Set(['none', 'なし', '-']);
const VALID_COMPLEXITIES = new Set<TaskComplexity>(['simple', 'standard', 'complex']);
const VALID_TASK_KIND_SET = new Set<string>(VALID_TASK_KINDS);
const PLACEHOLDER_RE = /\b(?:TODO|TBD)\b|<fill-in\b|<describe\b/i;
const NEW_FILE_MARKER_RE = /\((?:new(?:\s+(?:module|file|test(?:\s+file)?))?|新規(?:作成|ファイル|テスト)?)\)/i;
const CLI_CMD_SPAN_RE = /^(?:crucible|npm|npx|node|git|vitest|tsc|dotnet|python|pytest)(?:\s|$)/i;
const FILE_EXT_SPAN_RE = /\.(?:ts|tsx|js|mjs|cjs|jsx|cs|py|md|json|ya?ml|toml|css|html|sql|sh|ps1|txt|svg|png|lock|log|sln|csproj|props|tscn|tres|gdshader|gdshaderinc)$/i;
const KEBAB_SLUG_RE = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+$/;
const IDENT_TOKEN_RE = /(?<![A-Za-z0-9_-])[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]+)*(?![A-Za-z0-9_-])/g;
const SYMBOL_STOPWORDS = new Set([
  'specification', 'feature', 'complexity', 'model', 'goal', 'target', 'scope', 'acceptance',
  'criteria', 'observable', 'invariants', 'standard', 'simple', 'complex', 'overview', 'details',
  'notes', 'example', 'examples', 'output', 'input', 'return', 'returns', 'string', 'number',
  'boolean', 'object', 'array', 'undefined', 'null', 'true', 'false', 'void', 'default',
  'optional', 'required', 'export', 'import', 'const', 'class', 'interface', 'type', 'enum',
  'function', 'async', 'await', 'error', 'should', 'must', 'with', 'from', 'that', 'this',
  'when', 'where', 'which', 'into', 'only', 'also', 'each', 'both', 'none', 'build', 'refine',
  'explore', 'warning', 'pass', 'fail', 'blocking', 'advisory', 'active', 'draft', 'deprecated',
  'enabled', 'disabled', 'skipped', 'pending', 'slug', 'kind', 'subsystem', 'rubrics', 'effort',
  'depends', 'unknown', 'never', 'any', 'readonly',
]);

function hasBacktickedTargetSymbol(bodyLines: readonly string[]): boolean {
  for (const line of bodyLines) {
    for (const m of line.matchAll(/`([^`\r\n]+)`/g)) {
      const span = m[1]!.trim();
      if (
        !span
        || CLI_CMD_SPAN_RE.test(span)
        || span.startsWith('-')
        || span.startsWith('.')
        || /[\\/*?]/.test(span)
        || FILE_EXT_SPAN_RE.test(span)
        || KEBAB_SLUG_RE.test(span)
      ) {
        continue;
      }
      for (const tokMatch of span.matchAll(IDENT_TOKEN_RE)) {
        const tok = tokMatch[0];
        if (tok.length < 3 || FILE_EXT_SPAN_RE.test(tok)) continue;
        if (tok.split('.').some((seg) => seg.length >= 3 && !/^\d+$/.test(seg) && !SYMBOL_STOPWORDS.has(seg.toLowerCase()))) {
          return true;
        }
      }
    }
  }
  return false;
}

const asciiCompare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const isTestFile = (relPath: string): boolean => TEST_FILE_RE.test(relPath);
const stripQuotesAndTicks = (raw: string): string => raw.trim().replace(/^`+|`+$/g, '').trim();

const compileGlob = (glob: string): RegExp => {
  const re = globToRegExp(glob);
  return process.platform === 'win32' ? new RegExp(re.source, 'i') : re;
};

function safeLoadConfig(repoRoot: string): CrucibleConfig {
  try {
    return loadConfig(repoRoot);
  } catch {
    return loadConfig(path.join(repoRoot, '__nonexistent__'));
  }
}

function normalizeUserRelPath(raw: string, label: string): string {
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  const rel = assertSafeRelPath(cleaned, label);
  const lower = rel.toLowerCase();
  if (lower === '.crucible-runtime' || lower.startsWith('.crucible-runtime/')) {
    throw new Error(`Invalid ${label}: "${raw}" cannot target .crucible-runtime/.`);
  }
  return rel;
}

function normalizeUniquePaths(items: readonly string[] | undefined, label: string): string[] {
  if (!items || items.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const norm = normalizeUserRelPath(trimmed, label);
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out.sort(asciiCompare);
}

function scanRepoFiles(repoRoot: string): string[] {
  const out: string[] = [];
  const walk = (absDir: string, relDir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (SKIP_SCAN_DIRS.has(ent.name.toLowerCase())) continue;
        walk(path.join(absDir, ent.name), relDir ? `${relDir}/${ent.name}` : ent.name);
      } else if (ent.isFile()) {
        out.push(relDir ? `${relDir}/${ent.name}` : ent.name);
      }
    }
  };
  walk(repoRoot, '');
  return out.sort(asciiCompare);
}

/** Resolves target subsystem IDs from an explicit spec subsystem or configured `subsystems[].globs`. */
export function resolveTargetSubsystems(params: {
  config?: CrucibleConfig;
  explicitSubsystem?: string;
  targetPaths: readonly string[];
}): string[] {
  const explicit = params.explicitSubsystem?.trim();
  if (explicit && SAFE_SLUG_PATTERN.test(explicit)) return [explicit];

  const subsystems = params.config?.subsystems ?? [];
  if (subsystems.length === 0 || params.targetPaths.length === 0) return [];

  const normPaths = params.targetPaths
    .map((p) => p.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, ''))
    .filter(Boolean);
  if (normPaths.length === 0) return [];

  const matched = new Set<string>();
  for (const sub of subsystems) {
    const globs = sub.globs ?? [];
    if (globs.length === 0) continue;
    if (normPaths.some((p) => globs.some((g) => doesPathOrGlobMatchGlob(p, g)))) {
      matched.add(sub.id);
    }
  }
  return [...matched].sort(asciiCompare);
}

/** Surfaces pre-spec structural, hotspot, and drift diagnostics for candidate targets before lock-in. */
export function diagnosePreSpecTargets(params: {
  repoRoot: string;
  files?: readonly string[];
  subsystem?: string;
  taskKind?: TaskKind;
  config?: CrucibleConfig;
  commits?: readonly AcceptedCommitDriftSample[];
}): PreSpecStructuralDiagnosticsResult {
  const root = normalizeWinPath(params.repoRoot);
  const config = params.config ?? safeLoadConfig(root);
  const candidates = new Set<string>(normalizeUniquePaths(params.files, 'files'));
  if (params.subsystem !== undefined) {
    const subId = assertSafeSlug(params.subsystem, 'subsystem');
    const sub = resolveSubsystemDefinitions(root, config).find((s) => s.id === subId);
    if (sub) {
      const codeRes = sub.globs.map(compileGlob);
      const evRes = sub.evidenceGlobs.map(compileGlob);
      for (const rf of scanRepoFiles(root)) {
        if (!isTestFile(rf) && !evRes.some((re) => re.test(rf)) && codeRes.some((re) => re.test(rf))) candidates.add(rf);
      }
    }
  }
  return evaluatePreSpecStructuralDiagnostics({
    repoRoot: root,
    candidatePaths: [...candidates],
    config,
    ...(params.taskKind !== undefined ? { taskKind: params.taskKind } : {}),
    ...(params.commits !== undefined ? { commits: params.commits } : {}),
  });
}

function normalizeSectionHeading(raw: string): string {
  return raw
    .trim()
    .replace(/^\d+(?:\.\d+)*[.)]?\s*/, '')
    .replace(/[:：]+\s*$/, '')
    .replace(/\s*[（(][^()（）]*[)）]\s*$/, '')
    .replace(/[:：]+\s*$/, '')
    .trim()
    .toLowerCase();
}

function isForbiddenMatch(candidate: string, fPaths: readonly string[], fGlobs: readonly string[]): boolean {
  const lower = candidate.toLowerCase();
  return (
    fPaths.some((fp) => {
      const fLower = fp.toLowerCase();
      return fLower === lower || (!fLower.includes('/') && lower.endsWith(`/${fLower}`));
    })
    || fGlobs.some((g) => new RegExp(globToRegExp(g).source, 'i').test(candidate))
  );
}

/** Statically lints spec markdown with 0 LLM calls and returns structured errors/warnings. */
export function lintSpecMarkdown(params: {
  repoRoot: string;
  markdown: string;
  specPath?: string;
  config?: CrucibleConfig;
}): SpecLintResult {
  const root = normalizeWinPath(params.repoRoot);
  const config = params.config ?? safeLoadConfig(root);
  const normalizedMd = params.markdown.replace(/\r\n?/g, '\n');
  const lines = normalizedMd.split('\n');

  const parsed = parseSpecForPlan(normalizedMd, params.specPath);
  const headerMeta = parseSpecHeaderKindAndTransition(normalizedMd);
  const slug = parsed.slug
    || (params.specPath ? path.basename(params.specPath, path.extname(params.specPath)) : 'unknown');

  const errors: SpecLintIssue[] = [];
  const warnings: SpecLintIssue[] = [];

  let inFence = false;
  let beforeFirstH2 = true;
  let sawGoalSection = false;
  let sawScopeSection = false;
  let sawCriteriaSection = false;
  const goal: string[] = [], criteria: string[] = [];
  let currentContent: string[] | undefined;
  let sawComplexity = false;
  let sawTaskKind = false;
  let sawModel = false;

  let parsedComplexity: TaskComplexity | undefined;
  let parsedTaskKind: TaskKind | undefined = headerMeta.taskKind;

  const nonFencedLines: Array<{ lineNum: number; text: string }> = [];
  const bodyNonFencedLines: string[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const lineNum = i + 1;
    if (FENCE_RE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    nonFencedLines.push({ lineNum, text: line });

    const h2m = /^##\s+(.+)$/.exec(line.trim());
    if (h2m) {
      beforeFirstH2 = false;
      bodyNonFencedLines.push(line);
      const label = normalizeSectionHeading(h2m[1]!);
      currentContent = label === 'goal' || label === 'purpose' ? goal : label === 'acceptance criteria' ? criteria : undefined;
      if (label === 'goal' || label === 'purpose') sawGoalSection = true;
      else if (label === 'target scope' || label === 'scope') sawScopeSection = true;
      else if (label === 'acceptance criteria') sawCriteriaSection = true;
      continue;
    }
    currentContent?.push(line);
    if (!beforeFirstH2) bodyNonFencedLines.push(line);

    if (beforeFirstH2) {
      const mm = HEADER_META_RE.exec(line);
      if (mm) {
        const rawKey = (mm[1] ?? mm[2] ?? mm[3] ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '');
        const val = stripQuotesAndTicks(mm[4] ?? '');
        const isIgnored = !val || IGNORED_META_VALUES.has(val.toLowerCase());
        if (rawKey === 'complexity' && !sawComplexity) {
          sawComplexity = true;
          const lc = val.toLowerCase() as TaskComplexity;
          if (!isIgnored && VALID_COMPLEXITIES.has(lc)) {
            parsedComplexity = lc;
          } else {
            errors.push({
              severity: 'error',
              code: 'INVALID_COMPLEXITY',
              message: `Invalid Complexity "${val}" (expected simple, standard, or complex).`,
              line: lineNum,
            });
          }
        } else if ((rawKey === 'kind' || rawKey === 'taskkind') && !sawTaskKind) {
          sawTaskKind = true;
          const lk = val.toLowerCase();
          if (!isIgnored) {
            if (VALID_TASK_KIND_SET.has(lk)) {
              parsedTaskKind = lk as TaskKind;
            } else {
              errors.push({
                severity: 'error',
                code: 'INVALID_TASK_KIND',
                message: `Invalid Task Kind "${val}" (expected ${VALID_TASK_KINDS.join(', ')}).`,
                line: lineNum,
              });
            }
          }
        } else if (rawKey === 'model' && !sawModel && !isIgnored) {
          sawModel = true;
          warnings.push({
            severity: 'warning',
            code: 'PINNED_MODEL',
            message: `Pinned - **Model:** "${val}" detected; CRUCIBLE.md prefers - **Complexity:** instead.`,
            line: lineNum,
          });
        }
      }
    }

    if (PLACEHOLDER_RE.test(line)) {
      warnings.push({
        severity: 'warning',
        code: 'UNRESOLVED_PLACEHOLDER',
        message: `Unresolved placeholder detected on line ${lineNum}: "${line.trim()}".`,
        line: lineNum,
      });
    }
  }

  if (!sawGoalSection) {
    errors.push({ severity: 'error', code: 'MISSING_SECTION', message: 'Missing required "## Goal" section.' });
  } else if (!hasOrderContent(goal.join('\n'))) {
    errors.push({ severity: 'error', code: 'EMPTY_GOAL', message: 'Describe the intended outcome under "## Goal" or "## Purpose".' });
  }
  if (!sawScopeSection) {
    errors.push({ severity: 'error', code: 'MISSING_SECTION', message: 'Missing required "## Target Scope" section.' });
  }
  if (!sawCriteriaSection) {
    errors.push({ severity: 'error', code: 'MISSING_SECTION', message: 'Missing required "## Acceptance Criteria" section.' });
  } else if (!hasOrderContent(criteria.join('\n'))) {
    errors.push({ severity: 'error', code: 'EMPTY_ACCEPTANCE_CRITERIA', message: 'Add an observable outcome under "## Acceptance Criteria".' });
  }
  if (!sawComplexity) {
    warnings.push({
      severity: 'warning',
      code: 'MISSING_COMPLEXITY',
      message: 'Missing "- **Complexity:** simple|standard|complex" header metadata.',
    });
  }

  if (parsed.allowedFiles.length === 0 && parsed.allowedGlobs.length === 0) {
    errors.push({
      severity: 'error',
      code: 'EMPTY_TARGET_SCOPE',
      message: 'Target Scope contains no allowed files or globs.',
    });
  }

  errors.push(...ownershipPreflight(root, parsed.allowedFiles, config));
  for (const af of parsed.allowedFiles) {
    if (isForbiddenMatch(af, parsed.forbiddenPaths, parsed.forbiddenGlobs)) {
      errors.push({
        severity: 'error',
        code: 'SCOPE_CONFLICT',
        message: `Target file "${af}" conflicts with Out of Scope / forbidden paths.`,
      });
    }
  }

  const findMentions = (relPath: string): Array<{ lineNum: number; text: string }> =>
    nonFencedLines.filter((entry) => entry.text.replace(/\\/g, '/').includes(relPath));

  const paths = resolveProjectPaths(root, config);
  const rubricDir = resolveRubricConfig(config.e2e?.criteria).dir;
  const ontologyDir = resolveOntologyConfig(config.rules).dir;
  const hasDir = (relDir: string): boolean => fs.existsSync(path.join(root, relDir));
  const protectedRuleGlobs = [
    'overview.md',
    '.crucible-runtime/**',
    paths.usageLedgerRel,
    paths.costReportRel,
    `${paths.specsDir}/**`,
    `${paths.trialsDir}/**`,
    `${paths.discardsDir}/**`,
    ...(config.e2e?.protectedPaths ?? []),
    ...((Boolean(config.e2e?.criteria) || hasDir(rubricDir)) ? [`${rubricDir}/**`] : []),
    ...((Boolean(config.rules) || hasDir(ontologyDir)) ? [`${ontologyDir}/**`] : []),
  ];
  const scopeCandidates = [...new Set([...parsed.allowedFiles, ...parsed.allowedGlobs])];
  for (const candidate of scopeCandidates) {
    const isWildcard = candidate.includes('*') || candidate.includes('?');
    const matchesProtected = (!isWildcard && isGovernanceRelPath(candidate, paths))
      || protectedRuleGlobs.some((rule) => doesPathOrGlobMatchGlob(candidate, rule));
    if (!matchesProtected) continue;
    const mentions = findMentions(candidate);
    warnings.push({
      severity: 'warning',
      code: 'PROTECTED_TARGET_SCOPE',
      message: `Target Scope "${candidate}" overlaps a protected expectation/governance path that Forge will revert; edit it outside Forge (Consultation Room) instead.`,
      ...(mentions[0] ? { line: mentions[0].lineNum } : {}),
    });
  }

  const coreFiles = parsed.allowedFiles.filter((f) => !isTestFile(f));
  const testFiles = parsed.allowedFiles.filter(isTestFile);
  if (coreFiles.length > DEFAULT_MAX_TARGET_FILES) {
    warnings.push({
      severity: 'warning',
      code: 'CORE_FILE_LIMIT_EXCEEDED',
      message: `Target Scope has ${coreFiles.length} core files (exceeds Iron Law limit of ${DEFAULT_MAX_TARGET_FILES}).`,
    });
  }
  if (coreFiles.length > 0 && !hasBacktickedTargetSymbol(bodyNonFencedLines)) {
    warnings.push({
      severity: 'warning',
      code: 'MISSING_TARGET_SYMBOLS',
      message: 'Spec body contains no backticked code symbols/identifiers to anchor Context Pack slices.',
    });
  }
  if (coreFiles.length > 0 && testFiles.length === 0) {
    warnings.push({
      severity: 'warning',
      code: 'MISSING_RELATED_TESTS',
      message: 'Target Scope lists core files without any test file reference.',
    });
  }

  for (const af of coreFiles) {
    const abs = path.join(root, ...af.split('/'));
    if (fs.existsSync(abs)) continue;
    const mentions = findMentions(af);
    if (mentions.some((m) => NEW_FILE_MARKER_RE.test(m.text))) continue;
    warnings.push({
      severity: 'warning',
      code: 'MISSING_TARGET_FILE',
      message: `Target file "${af}" does not exist on disk and is not marked "(new)".`,
      ...(mentions[0] ? { line: mentions[0].lineNum } : {}),
    });
  }

  const allowedFileSet = new Set(parsed.allowedFiles);
  for (const tp of new Set([...testFiles, ...parsed.testHints])) {
    if (tp.includes('*') || tp.includes('?') || tp.startsWith('.')) continue;
    if (!tp.includes('/') && !allowedFileSet.has(tp)) continue;
    const abs = path.join(root, ...tp.split('/'));
    if (fs.existsSync(abs)) continue;
    const mentions = findMentions(tp);
    if (mentions.some((m) => NEW_FILE_MARKER_RE.test(m.text))) continue;
    errors.push({
      severity: 'error',
      code: 'MISSING_TEST_FILE',
      message: `Referenced test file "${tp}" does not exist on disk and is not marked "(new)".`,
      ...(mentions[0] ? { line: mentions[0].lineNum } : {}),
    });
  }

  const existingTestLocked = hasExistingTestLockDirective(normalizedMd);
  const refactoringDirectives = parseSpecTestRefactoringDirectives(normalizedMd);
  const hasExplicitCoverageWaiver = specHasExplicitCoverageWaiver(normalizedMd);
  if (!hasExplicitCoverageWaiver) {
    for (const directive of refactoringDirectives) {
      if (directive.intent !== 'migrate-to-semantic') continue;
      errors.push({
        severity: 'error',
        code: 'MIGRATE_WITHOUT_SEMANTIC_CONTRACTS',
        message: `Test refactoring directive "(migrate-to-semantic)" for "${directive.target}" requires explicit executable replacement coverage (a named deterministic test or CDP assertion) or an explicit independent "blind"-review obligation; bare "## Semantic Contracts" headings or unrelated prose are insufficient.`,
        ...(directive.line !== undefined ? { line: directive.line } : {}),
      });
    }
  }
  if (refactoringDirectives.length > 0 && existingTestLocked) {
    const summary = refactoringDirectives.map((d) => `"${d.target}" (${d.intent})`).join(', ');
    const firstLine = refactoringDirectives.find((d) => d.line !== undefined)?.line;
    warnings.push({
      severity: 'warning',
      code: 'TEST_REFACTOR_LOCK_CONFLICT',
      message: `Test refactoring directive(s) [${summary}] conflict with an existing-test lock directive in this spec.`,
      ...(firstLine !== undefined ? { line: firstLine } : {}),
    });
  }
  for (const entry of findUnparsedForbiddenLines(normalizedMd)) {
    if (hasExistingTestLockDirective(entry.text)) continue;
    warnings.push({
      severity: 'warning',
      code: 'UNPARSED_FORBIDDEN_GUARDRAIL',
      message: `Prohibition guardrail on line ${entry.line} contains no concrete file path/glob for Write Guard enforcement.`,
      line: entry.line,
    });
  }

  const preSpecDiag = evaluatePreSpecStructuralDiagnostics({
    repoRoot: root,
    candidatePaths: scopeCandidates,
    config,
    ...(parsedTaskKind !== undefined ? { taskKind: parsedTaskKind } : {}),
  });
  for (const diag of preSpecDiag.diagnostics) {
    const mentions = diag.filePath ? findMentions(diag.filePath) : [];
    warnings.push({
      severity: 'warning',
      code: diag.code,
      message: diag.message,
      ...(mentions[0] ? { line: mentions[0].lineNum } : {}),
    });
  }

  if (preSpecDiag.hotspotTargets.length > 0 && parsedTaskKind !== 'consolidate') {
    const hotspotSet = new Set(preSpecDiag.hotspotTargets.map((p) => p.toLowerCase()));
    const hasNewExtractionFile = coreFiles.some((af) => {
      let safeAf: string;
      try { safeAf = assertSafeRelPath(af, 'target file'); } catch { return false; }
      if (!fs.existsSync(path.join(root, ...safeAf.split('/')))) return true;
      if (hotspotSet.has(af.toLowerCase())) return false;
      return findMentions(af).some((m) => NEW_FILE_MARKER_RE.test(m.text));
    });
    if (!hasNewExtractionFile) {
      const mentions = findMentions(preSpecDiag.hotspotTargets[0]!);
      warnings.push({
        severity: 'warning',
        code: 'HUB_TARGET_WITHOUT_EXTRACTION_FILE',
        message: `Target Scope touches hub/oversized file(s) (${preSpecDiag.hotspotTargets.join(', ')}) without a dedicated extraction file; declare a <module>-<feature>.ts (new) file in ## Target Scope and keep hub edits minimal.`,
        ...(mentions[0] ? { line: mentions[0].lineNum } : {}),
      });
    }
  }

  const ontology = resolveOntologyForPaths({
    repoRoot: root,
    paths: scopeCandidates,
    ...(config.rules ? { config: config.rules } : {}),
    ...(config.e2e?.criteria ? { rubricConfig: config.e2e.criteria } : {}),
  });
  const boundDomains = ontology.matchedDocuments.map((d) => d.id);
  const blockingInvs = ontology.invariants.filter((i) => i.blocking);
  if (blockingInvs.length > 0 && !blockingInvs.some((inv) => normalizedMd.includes(inv.id))) {
    warnings.push({
      severity: 'warning',
      code: 'UNREFERENCED_BLOCKING_INVARIANTS',
      message: `Bound ontology domain(s) [${boundDomains.join(', ')}] define ${blockingInvs.length} blocking invariant(s) not referenced in the spec.`,
    });
  }

  return {
    ...(params.specPath !== undefined ? { specPath: params.specPath } : {}),
    slug,
    passed: errors.length === 0,
    errors,
    warnings,
    coreFileCount: coreFiles.length,
    testFileCount: testFiles.length,
    boundDomains,
    blockingInvariantCount: blockingInvs.length,
    existingTestLocked,
    ...(parsedComplexity !== undefined ? { parsedComplexity } : {}),
    ...(parsedTaskKind !== undefined ? { parsedTaskKind } : {}),
  };
}

/** Reads and lints a spec file given either a safe slug or a repo-relative `.md` path. */
export function auditSpecFile(params: {
  repoRoot: string;
  slugOrPath: string;
  config?: CrucibleConfig;
}): SpecLintResult {
  const root = normalizeWinPath(params.repoRoot);
  const config = params.config ?? safeLoadConfig(root);
  const paths = resolveProjectPaths(root, config);
  const trimmed = params.slugOrPath.trim();
  if (!trimmed) throw new Error('Spec slug or path is required.');

  let relPath: string;
  if (SAFE_SLUG_PATTERN.test(trimmed)) {
    relPath = resolveSpecRelPath(root, paths, trimmed);
  } else {
    relPath = normalizeUserRelPath(trimmed, 'spec path');
    if (!relPath.toLowerCase().endsWith('.md')) {
      throw new Error(`Invalid spec path "${params.slugOrPath}": expected a .md file.`);
    }
  }

  const absPath = path.join(root, ...relPath.split('/'));
  if (!fs.existsSync(absPath)) {
    throw new Error(`Spec file not found: ${relPath}`);
  }
  const markdown = fs.readFileSync(absPath, 'utf8');
  return lintSpecMarkdown({ repoRoot: root, markdown, specPath: relPath, config });
}

/** Formats spec lint diagnostics for concise CLI display. */
export function formatSpecLintCli(res: SpecLintResult): string {
  const label = res.specPath ?? res.slug;
  const lines = [
    `Spec Lint [${label}]: ${res.passed ? 'PASS' : 'FAIL'} (${res.errors.length} error(s), ${res.warnings.length} warning(s))`,
    `Scope: core=${res.coreFileCount}, tests=${res.testFileCount} | Bound domains: ${res.boundDomains.join(', ') || 'none'} | Blocking invariants: ${res.blockingInvariantCount}${res.existingTestLocked ? ' | Existing test lock: active' : ''}`,
  ];
  if (res.errors.length > 0) {
    lines.push('Errors:');
    for (const e of res.errors) {
      lines.push(`- [${e.code}]${e.line ? ` L${e.line}:` : ''} ${e.message}`);
    }
  }
  if (res.warnings.length > 0) {
    lines.push('Warnings:');
    for (const w of res.warnings) {
      lines.push(`- [${w.code}]${w.line ? ` L${w.line}:` : ''} ${w.message}`);
    }
  }
  return `${lines.join('\n')}\n`;
}
