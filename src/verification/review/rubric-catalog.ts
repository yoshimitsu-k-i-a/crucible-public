import * as fs from 'node:fs';
import * as path from 'node:path';
import { assertSafeRelPath, assertSafeSlug, normalizeWinPath, resolveProjectPaths, SAFE_SLUG_PATTERN } from '../../config.js';
import { parseE2eCheckLine, parseSpecE2eChecks } from '../evidence/e2e-check-parser.js';
import type {
  E2eCheckItem,
  E2eRubricConfig,
  RubricCatalogAuditError,
  RubricCatalogAuditResult,
  RubricCatalogAuditWarning,
  RubricCatalogItem,
} from '../../types.js';

export const DEFAULT_RUBRIC_DIR = 'docs/rubrics';
export const DEFAULT_MAX_CHECKS_PER_DOMAIN = 15;
export const DEFAULT_MAX_CHECKS_PER_TASK = 20;
export const DEFAULT_MAX_CRITERION_CHARS = 180;
export const DEFAULT_STALE_AFTER_SPECS = 10;

export interface ResolvedRubricConfig {
  dir: string;
  maxChecksPerDomain: number;
  maxChecksPerTask: number;
  maxCriterionChars: number;
  staleAfterSpecs: number;
}

const RUBRIC_REF_LINE_PATTERN = /^\s*(?:-\s*)?(?:\*{1,2}Rubrics:\*{1,2}|\*{1,2}Rubrics\*{1,2}:|Rubrics:)\s*(.+)$/i;
const IGNORED_REF_TOKENS = new Set(['none', 'なし', '-']);
const MALFORMED_BACKTICK_BULLET = /^\s*-\s+(?:\[[^\]]*\]\s+)?`[^`]*`/;
const MALFORMED_TAG_BULLET = /^\s*-\s+\[(?:blocking|advisory)\]/i;

/** Resolves rubric catalog settings with safe path validation and defaults. */
export function resolveRubricConfig(config?: E2eRubricConfig): ResolvedRubricConfig {
  const dir = assertSafeRelPath(config?.dir ?? DEFAULT_RUBRIC_DIR, 'e2e.rubric.dir');
  const lower = dir.toLowerCase();
  if (lower === '.crucible-runtime' || lower.startsWith('.crucible-runtime/')) {
    throw new Error(`Invalid e2e.rubric.dir: "${dir}" cannot target .crucible-runtime.`);
  }
  const intOrDefault = (val: number | undefined, fallback: number, min: number, label: string): number => {
    if (val === undefined) return fallback;
    if (!Number.isInteger(val) || val < min) throw new Error(`${label} must be an integer >= ${min}.`);
    return val;
  };
  return {
    dir,
    maxChecksPerDomain: intOrDefault(config?.maxChecksPerDomain, DEFAULT_MAX_CHECKS_PER_DOMAIN, 1, 'e2e.rubric.maxChecksPerDomain'),
    maxChecksPerTask: intOrDefault(config?.maxChecksPerTask, DEFAULT_MAX_CHECKS_PER_TASK, 1, 'e2e.rubric.maxChecksPerTask'),
    maxCriterionChars: intOrDefault(config?.maxCriterionChars, DEFAULT_MAX_CRITERION_CHARS, 20, 'e2e.rubric.maxCriterionChars'),
    staleAfterSpecs: intOrDefault(config?.staleAfterSpecs, DEFAULT_STALE_AFTER_SPECS, 1, 'e2e.rubric.staleAfterSpecs'),
  };
}

/** Computes a validated repo-relative rubric file path `<rubricDir>/<domainId>.md`. */
export function getRubricRelPath(rubricDir: string, domainId: string): string {
  const dir = resolveRubricConfig({ dir: rubricDir }).dir;
  return `${dir}/${assertSafeSlug(domainId, 'rubric id')}.md`;
}

/** Generates a clean, zero-error rubric markdown template for `<rubricDir>/<domain-id>.md`. */
export function scaffoldRubricMarkdown(params: { id: string; title?: string }): string {
  const id = assertSafeSlug(params.id, 'rubric id');
  const rawTitle = params.title?.replace(/[\r\n]+/g, ' ').trim();
  const title = rawTitle || id;
  return [
    `# Rubric: ${title}`,
    '',
    `Review criteria for \`${id}\` changes across implementation and tests.`,
    '',
    `- [blocking] \`${id}.invariants\` | Changes preserve existing module contracts, input validation, and error-handling invariants.`,
    `- [blocking] \`${id}.tests\` | New or modified behavior is covered by deterministic tests without brittle mirror assertions.`,
    `- [advisory] \`${id}.simplicity\` | Reuse existing helpers and keep diffs minimal without duplicate parallel subsystems.`,
    '',
  ].join('\n');
}

function listMarkdownFilesSorted(absDir: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => !entry.isSymbolicLink() && entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function isMalformedCheckBullet(line: string): boolean {
  if (!/^\s*-\s+/.test(line)) return false;
  return line.includes('|') || MALFORMED_BACKTICK_BULLET.test(line) || MALFORMED_TAG_BULLET.test(line);
}

function scanDomainFile(params: {
  absPath: string;
  filePath: string;
  domain: string;
}): { items: RubricCatalogItem[]; malformed: Array<{ line: number; raw: string }> } {
  const raw = fs.readFileSync(params.absPath, 'utf8');
  const lines = raw.split(/\r?\n/);
  const items: RubricCatalogItem[] = [];
  const malformed: Array<{ line: number; raw: string }> = [];
  let inFence = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const parsed = parseE2eCheckLine(line);
    if (parsed) {
      items.push({ ...parsed, domain: params.domain, filePath: params.filePath, line: i + 1 });
    } else if (isMalformedCheckBullet(line)) {
      malformed.push({ line: i + 1, raw: line.trim() });
    }
  }
  return { items, malformed };
}

/** Loads all checks from `<repoRoot>/<rubricDir>/*.md`, rejecting duplicate IDs across the catalog. */
export function loadRubricCatalog(params: { repoRoot: string; config?: E2eRubricConfig }): RubricCatalogItem[] {
  const root = normalizeWinPath(params.repoRoot);
  const cfg = resolveRubricConfig(params.config);
  const rubricAbsDir = path.join(root, cfg.dir);
  const files = listMarkdownFilesSorted(rubricAbsDir);
  if (files.length === 0) return [];

  const items: RubricCatalogItem[] = [];
  const seenById = new Map<string, RubricCatalogItem>();

  for (const fileName of files) {
    const domain = fileName.slice(0, -3);
    const filePath = `${cfg.dir}/${fileName}`;
    const scanned = scanDomainFile({ absPath: path.join(rubricAbsDir, fileName), filePath, domain });
    for (const item of scanned.items) {
      const existing = seenById.get(item.id);
      if (existing) {
        throw new Error(
          `Duplicate rubric check ID "${item.id}" in "${existing.filePath}" (line ${existing.line ?? 1}) and "${item.filePath}" (line ${item.line ?? 1}).`,
        );
      }
      seenById.set(item.id, item);
      items.push(item);
    }
  }
  return items;
}

/** Parses `Rubrics:` references from spec header metadata (before first `##`) or inside `E2E` sections. */
export function parseSpecRubricRefs(specContent: string): string[] {
  const refs: string[] = [];
  const seen = new Set<string>();
  let beforeFirstH2 = true;
  let activeE2eHeadingLevel: 2 | 3 | null = null;
  let inFence = false;

  for (const line of specContent.split(/\r?\n/)) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    const headingMatch = /^(#{1,6})\s+(.*)$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      if (level === 2) beforeFirstH2 = false;
      if (activeE2eHeadingLevel !== null && level <= activeE2eHeadingLevel) {
        activeE2eHeadingLevel = null;
      }
      if ((level === 2 || level === 3) && /\bE2E\b/i.test(headingMatch[2]!)) {
        activeE2eHeadingLevel = level;
      }
      continue;
    }

    if (!beforeFirstH2 && activeE2eHeadingLevel === null) continue;
    const match = RUBRIC_REF_LINE_PATTERN.exec(line);
    if (!match) continue;

    for (const rawToken of match[1]!.split(/[,;]/)) {
      const cleaned = rawToken.trim().replace(/^`+|`+$/g, '').trim();
      if (!cleaned || IGNORED_REF_TOKENS.has(cleaned.toLowerCase())) continue;
      if (!seen.has(cleaned)) {
        seen.add(cleaned);
        refs.push(cleaned);
      }
    }
  }

  return refs;
}

function matchCatalogRef(catalog: readonly RubricCatalogItem[], ref: string): { matches: RubricCatalogItem[]; invalidReason?: string } {
  if (ref.endsWith('.*')) {
    const prefix = ref.slice(0, -2);
    if (!prefix || prefix.includes('*')) {
      return { matches: [], invalidReason: `Invalid rubric wildcard reference "${ref}".` };
    }
    const matches = catalog.filter((item) => item.id.startsWith(`${prefix}.`) || item.domain === prefix);
    return { matches };
  }
  if (ref.includes('*')) {
    return { matches: [], invalidReason: `Invalid rubric wildcard reference "${ref}": only "<prefix>.*" wildcards are supported.` };
  }
  return { matches: catalog.filter((item) => item.id === ref) };
}

function toCheckItem(item: E2eCheckItem): E2eCheckItem {
  return {
    id: item.id,
    criterion: item.criterion,
    blocking: item.blocking,
    ...(item.evidenceHint ? { evidenceHint: item.evidenceHint } : {}),
  };
}

/** Resolves `Rubrics:` references from the catalog, merges spec-inline overrides, and enforces `maxChecksPerTask`. */
export function resolveSpecE2eChecks(params: {
  repoRoot: string;
  specContent: string;
  config?: E2eRubricConfig;
}): E2eCheckItem[] {
  const cfg = resolveRubricConfig(params.config);
  const refs = parseSpecRubricRefs(params.specContent);
  const inlineChecks = parseSpecE2eChecks(params.specContent);

  const resolvedCatalog: E2eCheckItem[] = [];
  if (refs.length > 0) {
    const catalog = loadRubricCatalog({ repoRoot: params.repoRoot, ...(params.config ? { config: params.config } : {}) });
    const seenIds = new Set<string>();
    for (const ref of refs) {
      const { matches, invalidReason } = matchCatalogRef(catalog, ref);
      if (invalidReason) throw new Error(invalidReason);
      if (matches.length === 0) {
        throw new Error(`Unresolved rubric reference "${ref}" in specification (no matching check in "${cfg.dir}").`);
      }
      for (const item of matches) {
        if (!seenIds.has(item.id)) {
          seenIds.add(item.id);
          resolvedCatalog.push(toCheckItem(item));
        }
      }
    }
  }

  const merged = [...resolvedCatalog];
  const indexById = new Map<string, number>(merged.map((item, idx) => [item.id, idx]));
  for (const inline of inlineChecks) {
    const normalized = toCheckItem(inline);
    const existingIdx = indexById.get(normalized.id);
    if (existingIdx !== undefined) {
      merged[existingIdx] = normalized;
    } else {
      indexById.set(normalized.id, merged.length);
      merged.push(normalized);
    }
  }

  if (merged.length > cfg.maxChecksPerTask) {
    throw new Error(
      `Resolved E2E check count (${merged.length}) exceeds maxChecksPerTask (${cfg.maxChecksPerTask}).`,
    );
  }
  return merged;
}

const DEFAULT_ONTOLOGY_DIR = 'docs/ontology';
const ONTOLOGY_HEADER_META_RE = /^\s*(?:[-*]\s+)?(?:\*\*([A-Za-z][A-Za-z0-9_-]*):\*\*|\*\*([A-Za-z][A-Za-z0-9_-]*)\*\*:|([A-Za-z][A-Za-z0-9_-]*):)\s*(.*)$/;
const stripMetaWrap = (raw: string): string => raw.trim().replace(/^`+|`+$/g, '').replace(/^['"]|['"]$/g, '').trim();
const splitMetaTokens = (raw: string): string[] => {
  const t = raw.trim();
  const inner = t.startsWith('[') && t.endsWith(']') ? t.slice(1, -1) : t;
  return inner.split(/[,;]/).map(stripMetaWrap).filter((v) => v && !IGNORED_REF_TOKENS.has(v.toLowerCase()));
};

function parseActiveOntologyRubricRefs(content: string): string[] {
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  let bodyStart = 0;
  let rawStatus: string | undefined;
  const refs: string[] = [];
  const seen = new Set<string>();
  const addRef = (token: string): void => {
    if (!seen.has(token)) {
      seen.add(token);
      refs.push(token);
    }
  };

  if (lines.length >= 2 && lines[0]!.replace(/^\uFEFF/, '').trim() === '---') {
    const endIdx = lines.findIndex((l, idx) => idx > 0 && /^---\s*$/.test(l));
    if (endIdx >= 0) {
      bodyStart = endIdx + 1;
      let inRubricList = false;
      for (let i = 1; i < endIdx; i += 1) {
        const line = lines[i]!;
        if (!line.trim() || /^\s*#/.test(line)) continue;
        const listMatch = /^\s*-\s+(.+)$/.exec(line);
        if (listMatch && inRubricList) {
          const val = stripMetaWrap(listMatch[1]!);
          if (val && !IGNORED_REF_TOKENS.has(val.toLowerCase())) addRef(val);
          continue;
        }
        const kv = /^\s*([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line);
        inRubricList = false;
        if (!kv) continue;
        const k = kv[1]!.toLowerCase().replace(/[-_]/g, '');
        const rv = kv[2]!.trim();
        if (k === 'status') {
          const v = stripMetaWrap(rv);
          if (v && !IGNORED_REF_TOKENS.has(v.toLowerCase())) rawStatus = v;
        } else if (k === 'rubrics' || k === 'rubricrefs') {
          if (!rv) inRubricList = true;
          else for (const tok of splitMetaTokens(rv)) addRef(tok);
        }
      }
    }
  }

  let inFence = false;
  for (let i = bodyStart; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (/^#{2,6}\s+/.test(line)) break;
    if (/^#\s+/.test(line)) continue;
    const mm = ONTOLOGY_HEADER_META_RE.exec(line);
    if (!mm) continue;
    const k = (mm[1] ?? mm[2] ?? mm[3] ?? '').trim().toLowerCase().replace(/[-_]/g, '');
    const rv = (mm[4] ?? '').trim();
    if (!rv || IGNORED_REF_TOKENS.has(stripMetaWrap(rv).toLowerCase())) continue;
    if (k === 'status') rawStatus = stripMetaWrap(rv);
    else if (k === 'rubrics' || k === 'rubricrefs') {
      for (const tok of splitMetaTokens(rv)) addRef(tok);
    }
  }

  const status = (rawStatus ?? 'active').toLowerCase();
  return status === 'active' ? refs : [];
}

function listOntologyFilesDirect(absDir: string): string[] {
  try {
    const dirStat = fs.lstatSync(absDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return [];
  } catch {
    return [];
  }
  return listMarkdownFilesSorted(absDir).filter((name) => SAFE_SLUG_PATTERN.test(name.slice(0, -3)));
}

/** Runs zero-LLM deterministic structural, cap, dangling-ref, and staleness checks across the rubric catalog and specs. */
export function auditRubricCatalog(params: {
  repoRoot: string;
  specsDir?: string;
  ontologyDir?: string;
  config?: E2eRubricConfig;
}): RubricCatalogAuditResult {
  const root = normalizeWinPath(params.repoRoot);
  const cfg = resolveRubricConfig(params.config);
  const rubricAbsDir = path.join(root, cfg.dir);
  const domainFiles = listMarkdownFilesSorted(rubricAbsDir);

  const errors: RubricCatalogAuditError[] = [];
  const catalogItems: RubricCatalogItem[] = [];
  const seenById = new Map<string, RubricCatalogItem>();

  for (const fileName of domainFiles) {
    const domain = fileName.slice(0, -3);
    const filePath = `${cfg.dir}/${fileName}`;
    const scanned = scanDomainFile({ absPath: path.join(rubricAbsDir, fileName), filePath, domain });

    for (const bad of scanned.malformed) {
      errors.push({
        kind: 'malformed-bullet',
        filePath,
        line: bad.line,
        message: `Malformed rubric check bullet in ${filePath}:${bad.line}: "${bad.raw}".`,
      });
    }

    if (scanned.items.length > cfg.maxChecksPerDomain) {
      errors.push({
        kind: 'domain-cap',
        filePath,
        message: `Domain "${domain}" (${filePath}) has ${scanned.items.length} checks, exceeding maxChecksPerDomain (${cfg.maxChecksPerDomain}).`,
      });
    }

    for (const item of scanned.items) {
      if (item.criterion.length > cfg.maxCriterionChars) {
        errors.push({
          kind: 'criterion-length',
          filePath,
          ...(item.line !== undefined ? { line: item.line } : {}),
          id: item.id,
          message: `Rubric check "${item.id}" in ${filePath}:${item.line ?? 1} has ${item.criterion.length} chars, exceeding maxCriterionChars (${cfg.maxCriterionChars}).`,
        });
      }
      const existing = seenById.get(item.id);
      if (existing) {
        errors.push({
          kind: 'duplicate-id',
          filePath,
          ...(item.line !== undefined ? { line: item.line } : {}),
          id: item.id,
          message: `Duplicate rubric check ID "${item.id}" in ${filePath}:${item.line ?? 1} (already defined in ${existing.filePath}:${existing.line ?? 1}).`,
        });
      } else {
        seenById.set(item.id, item);
        catalogItems.push(item);
      }
    }
  }

  const specsRelDir = assertSafeRelPath(params.specsDir ?? resolveProjectPaths(root).specsDir, 'specsDir');
  const specsAbsDir = path.join(root, specsRelDir);
  const specFiles = listMarkdownFilesSorted(specsAbsDir)
    .map((fileName) => {
      const absPath = path.join(specsAbsDir, fileName);
      let mtimeMs = 0;
      try {
        mtimeMs = fs.statSync(absPath).mtimeMs;
      } catch {
        mtimeMs = 0;
      }
      return { filePath: `${specsRelDir}/${fileName}`, absPath, mtimeMs };
    })
    .sort((a, b) => (b.mtimeMs !== a.mtimeMs ? b.mtimeMs - a.mtimeMs : a.filePath < b.filePath ? -1 : a.filePath > b.filePath ? 1 : 0));

  const refCounts: Record<string, { total: number; recent: number }> = {};
  for (const item of catalogItems) {
    refCounts[item.id] = { total: 0, recent: 0 };
  }

  for (let idx = 0; idx < specFiles.length; idx += 1) {
    const spec = specFiles[idx]!;
    const isRecent = idx < cfg.staleAfterSpecs;
    const specContent = fs.readFileSync(spec.absPath, 'utf8');
    const refs = parseSpecRubricRefs(specContent);
    const matchedIds = new Set<string>();

    for (const ref of refs) {
      const { matches, invalidReason } = matchCatalogRef(catalogItems, ref);
      if (invalidReason || matches.length === 0) {
        errors.push({
          kind: 'dangling-ref',
          filePath: spec.filePath,
          id: ref,
          message: invalidReason
            ? `${invalidReason} (${spec.filePath})`
            : `Dangling rubric reference "${ref}" in ${spec.filePath} (not found in ${cfg.dir}).`,
        });
      } else {
        for (const m of matches) matchedIds.add(m.id);
      }
    }

    for (const id of matchedIds) {
      const counter = refCounts[id];
      if (counter) {
        counter.total += 1;
        if (isRecent) counter.recent += 1;
      }
    }

    let inlineChecks: E2eCheckItem[] = [];
    try {
      inlineChecks = parseSpecE2eChecks(specContent);
    } catch (err) {
      errors.push({
        kind: 'duplicate-id',
        filePath: spec.filePath,
        message: `${spec.filePath}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }

    const totalTaskIds = new Set<string>(matchedIds);
    for (const inline of inlineChecks) totalTaskIds.add(inline.id);
    if (totalTaskIds.size > cfg.maxChecksPerTask) {
      errors.push({
        kind: 'task-cap',
        filePath: spec.filePath,
        message: `Spec ${spec.filePath} resolves ${totalTaskIds.size} E2E checks, exceeding maxChecksPerTask (${cfg.maxChecksPerTask}).`,
      });
    }
  }

  const ontologyRelDir = assertSafeRelPath(params.ontologyDir ?? DEFAULT_ONTOLOGY_DIR, 'ontologyDir');
  const ontologyAbsDir = path.join(root, ontologyRelDir);
  for (const fileName of listOntologyFilesDirect(ontologyAbsDir)) {
    const ontologyContent = fs.readFileSync(path.join(ontologyAbsDir, fileName), 'utf8');
    const ontologyRefs = parseActiveOntologyRubricRefs(ontologyContent);
    const matchedOntologyIds = new Set<string>();
    for (const ref of ontologyRefs) {
      const { matches, invalidReason } = matchCatalogRef(catalogItems, ref);
      if (invalidReason || matches.length === 0) continue;
      for (const m of matches) matchedOntologyIds.add(m.id);
    }
    for (const id of matchedOntologyIds) {
      const counter = refCounts[id];
      if (counter) {
        counter.total += 1;
        counter.recent += 1;
      }
    }
  }

  const warnings: RubricCatalogAuditWarning[] = [];
  for (const item of catalogItems) {
    const counts = refCounts[item.id] ?? { total: 0, recent: 0 };
    if (counts.total === 0) {
      warnings.push({
        kind: 'unused',
        id: item.id,
        domain: item.domain,
        filePath: item.filePath,
        totalRefs: 0,
        recentRefs: 0,
        message: `Unused rubric "${item.id}" (${item.filePath}): 0 references across ${specFiles.length} spec(s).`,
      });
    } else if (specFiles.length >= cfg.staleAfterSpecs && counts.recent === 0) {
      warnings.push({
        kind: 'stale',
        id: item.id,
        domain: item.domain,
        filePath: item.filePath,
        totalRefs: counts.total,
        recentRefs: 0,
        message: `Stale rubric "${item.id}" (${item.filePath}): ${counts.total} historical reference(s), 0 in latest ${cfg.staleAfterSpecs} spec(s).`,
      });
    }
  }

  return {
    rubricDir: cfg.dir,
    domainCount: domainFiles.length,
    checkCount: catalogItems.length,
    specsScanned: specFiles.length,
    staleWindowSpecs: Math.min(specFiles.length, cfg.staleAfterSpecs),
    errors,
    warnings,
    refCounts,
  };
}

/** Renders a concise human-readable report for `crucible rubric check`. */
export function formatRubricAuditSummary(result: RubricCatalogAuditResult): string {
  const lines: string[] = [
    `Rubric Catalog (${result.rubricDir}): ${result.domainCount} domain(s), ${result.checkCount} check(s), ${result.specsScanned} spec(s) scanned`,
    `Errors: ${result.errors.length} | Pruning warnings: ${result.warnings.length} (stale window=${result.staleWindowSpecs})`,
  ];
  if (result.errors.length > 0) {
    lines.push('Errors:');
    for (const err of result.errors) {
      lines.push(`- [${err.kind}] ${err.message}`);
    }
  }
  if (result.warnings.length > 0) {
    lines.push('Pruning candidates:');
    for (const warn of result.warnings) {
      lines.push(`- [${warn.kind}] ${warn.message}`);
    }
  }
  return `${lines.join('\n')}\n`;
}
