import { execFileSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  assertSafeEvidenceGlob,
  assertSafeRelPath,
  assertSafeSlug,
  globToRegExp,
  isGovernanceRelPath,
  isTier3ProtectedPath,
  normalizeWinPath,
  resolveProjectPaths,
  SAFE_SLUG_PATTERN,
  type ResolvedProjectPaths,
} from '../../config.js';
import { parseE2eCheckLine } from '../../verification/evidence/e2e-check-parser.js';
import { loadRubricCatalog } from '../../verification/review/rubric-catalog.js';
import { getStateDbPath, type OntologyPlaybookDbRecord, withStateDb } from '../../infrastructure/database/state-db.js';
import { writeFileAtomic } from '../../infrastructure/database/atomic-file.js';
import type {
  CrucibleConfig, E2eCheckItem, E2eRubricConfig, MetricOperator, MetricTarget,
  OntologyAuditIssue, OntologyAuditResult, OntologyConcept, OntologyConfig,
  OntologyDocument, OntologyInvariant, OntologyPlaybookEntry, OntologyPlaybookKind,
  OntologyPublicContract, OntologyResolutionResult, OntologyStatus, OntologySubscope, RubricCatalogItem, SubsystemConfig,
} from '../../types.js';

export const DEFAULT_ONTOLOGY_DIR = 'docs/ontology';
export const DEFAULT_MAX_CONCEPTS_PER_DOMAIN = 0;
export const DEFAULT_MAX_INVARIANTS_PER_DOMAIN = 0;
export const DEFAULT_MAX_CHECKS_PER_DOMAIN = 0;
export const DEFAULT_MAX_PLAYBOOK_ENTRIES = 0;
export const DEFAULT_ONTOLOGY_PROMPT_MAX_CHARS = 0;
export const MAX_PLAYBOOK_SUMMARY_CHARS = 180;
export const VALID_ONTOLOGY_STATUSES = ['active', 'draft', 'deprecated'] as const satisfies readonly OntologyStatus[];

/** Collapses whitespace/newlines and truncates a playbook summary safely by Unicode code points. */
export function sanitizePlaybookSummary(raw: string, maxChars = MAX_PLAYBOOK_SUMMARY_CHARS): string {
  if (typeof raw !== 'string') throw new Error('Playbook summary must be a string.');
  if (!Number.isInteger(maxChars) || maxChars < 1) {
    throw new Error(`Invalid maxChars (${String(maxChars)}): expected a positive integer.`);
  }
  const collapsed = raw.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
  if (!collapsed) throw new Error('Playbook summary must not be empty.');
  const chars = Array.from(collapsed);
  if (chars.length <= maxChars) return collapsed;
  if (maxChars <= 1) return chars.slice(0, maxChars).join('');
  return `${chars.slice(0, maxChars - 1).join('')}…`;
}

export interface ResolvedOntologyConfig {
  dir: string; maxConceptsPerDomain: number; maxInvariantsPerDomain: number;
  maxChecksPerDomain: number; maxPlaybookEntries: number; maxPromptChars: number;
  autoInjectRun: boolean; autoInjectE2e: boolean;
}

type OntologySection = 'responsibility' | 'subscopes' | 'public_contracts' | 'product_invariants' | 'concepts' | 'invariants' | 'checks' | 'metrics' | 'playbook' | 'other';
const VALID_STATUS_SET = new Set<string>(VALID_ONTOLOGY_STATUSES);
const IGNORED_META = new Set(['none', 'なし', '-']);
const FENCE_RE = /^\s*(?:```|~~~)/;
const HEADING_RE = /^(#{1,6})\s+(.+)$/;
const HEADER_META_RE = /^\s*(?:[-*]\s+)?(?:\*\*([A-Za-z][A-Za-z0-9_-]*):\*\*|\*\*([A-Za-z][A-Za-z0-9_-]*)\*\*:|([A-Za-z][A-Za-z0-9_-]*):)\s*(.*)$/;
const CONCEPT_RE = /^\s*[-*]\s+`([^`\r\n]+)`\s*\|\s*(.+)$/;
const CONTRACT_RE = /^\s*[-*]\s+`([^`\r\n]+)`\s*\|\s*(.+)$/;
const INVARIANT_RE = /^\s*[-*]\s+(?:\[(blocking|advisory)\]\s+)?`([A-Za-z0-9][A-Za-z0-9._-]{0,79})`\s*\|\s*(.+)$/i;
const METRIC_KEY_RE = /^`([A-Za-z0-9][A-Za-z0-9._/-]*)`$/;
const METRIC_OP_RE = /^(>=|<=|>|<)\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?)$/;
const METRIC_OPT_RE = /^(unit|source):\s*(.+)$/i;
const PLAYBOOK_RE = /^\s*[-*]\s+\[(WORKED|DEAD_END)\]\s+`([^`\r\n]+)`\s*\|\s*(.+)$/;
const LOGICAL_LAYER_PATH_LEAK_RE = /(?:^|[\s`(])(?:src|vscode-extension|tests|scripts|\.crucible-runtime)\/|\.(?:ts|tsx|js|mjs|cjs|json)\b|[A-Za-z]:\\/;

const stripWrap = (raw: string): string => raw.trim().replace(/^`+|`+$/g, '').replace(/^['"]|['"]$/g, '').trim();
const isStructuredBullet = (line: string, body: string): boolean => line.includes('|') || body.includes('`') || /^\[[^\]]*\]/.test(body);

function intOrDefault(val: number | undefined, fallback: number, min: number, label: string): number {
  if (val === undefined) return fallback;
  if (!Number.isInteger(val) || val < min) throw new Error(`${label} must be an integer >= ${min}.`);
  return val;
}

function promptMaxCharsOrDefault(val: number | undefined, fallback: number): number {
  if (val === undefined) return fallback;
  if (!Number.isInteger(val) || (val !== 0 && val < 200)) {
    throw new Error('ontology.maxPromptChars must be 0 (unlimited) or an integer >= 200.');
  }
  return val;
}

function assertSafeOntologyDir(rawDir: string): string {
  const dir = assertSafeRelPath(rawDir, 'ontology.dir');
  const lower = dir.toLowerCase();
  if (lower === '.crucible-runtime' || lower.startsWith('.crucible-runtime/')) {
    throw new Error(`Invalid ontology.dir: "${rawDir}" cannot target .crucible-runtime.`);
  }
  return dir;
}

/** Resolves workspace ontology settings with safe path validation and unbounded defaults (`0` = unlimited). */
export function resolveOntologyConfig(config?: OntologyConfig): ResolvedOntologyConfig {
  return {
    dir: assertSafeOntologyDir(config?.dir ?? DEFAULT_ONTOLOGY_DIR),
    maxConceptsPerDomain: intOrDefault(config?.maxConceptsPerDomain, DEFAULT_MAX_CONCEPTS_PER_DOMAIN, 0, 'ontology.maxConceptsPerDomain'),
    maxInvariantsPerDomain: intOrDefault(config?.maxInvariantsPerDomain, DEFAULT_MAX_INVARIANTS_PER_DOMAIN, 0, 'ontology.maxInvariantsPerDomain'),
    maxChecksPerDomain: intOrDefault(config?.maxChecksPerDomain, DEFAULT_MAX_CHECKS_PER_DOMAIN, 0, 'ontology.maxChecksPerDomain'),
    maxPlaybookEntries: intOrDefault(config?.maxPlaybookEntries, DEFAULT_MAX_PLAYBOOK_ENTRIES, 0, 'ontology.maxPlaybookEntries'),
    maxPromptChars: promptMaxCharsOrDefault(config?.maxPromptChars, DEFAULT_ONTOLOGY_PROMPT_MAX_CHARS),
    autoInjectRun: config?.autoInjectRun ?? true,
    autoInjectE2e: config?.autoInjectE2e ?? true,
  };
}

/** Computes a validated repo-relative ontology file path `<ontologyDir>/<domainId>.md`. */
export function getOntologyRelPath(ontologyDir: string, domainId: string): string {
  return `${assertSafeOntologyDir(ontologyDir)}/${assertSafeSlug(domainId, 'ontology id')}.md`;
}

function classifySection(rawHeading: string): OntologySection {
  const norm = rawHeading.trim().replace(/[:：]+\s*$/, '').replace(/\s*[（(][^()（）]*[)）]\s*$/, '').replace(/[:：]+\s*$/, '').trim().toLowerCase();
  if (norm === 'responsibility' || norm === 'responsibilities' || norm === '責務') return 'responsibility';
  if (norm === 'subscopes' || norm === 'subscope' || norm === 'サブスコープ') return 'subscopes';
  if (norm === 'public contracts' || norm === 'contracts' || norm === '公開契約') return 'public_contracts';
  if (norm === 'product invariants' || norm === '製品不変条件') return 'product_invariants';
  if (norm === 'concepts' || norm === 'domain concepts' || norm === '概念') return 'concepts';
  if (norm === 'invariants' || norm === '不変条件') return 'invariants';
  if (norm === 'quality checks' || norm === 'checks' || norm === '品質基準') return 'checks';
  if (norm === 'metrics' || norm === 'メトリクス') return 'metrics';
  if (norm === 'playbook') return 'playbook';
  return 'other';
}

function splitMetaTokens(raw: string): string[] {
  const t = raw.trim();
  const inner = t.startsWith('[') && t.endsWith(']') ? t.slice(1, -1) : t;
  return inner.split(/[,;]/).map(stripWrap).filter((v) => v && !IGNORED_META.has(v.toLowerCase()));
}

interface ParsedFm {
  bodyStart: number; title?: string; rawStatus?: string; statusLine?: number;
  appliesTo: Array<{ value: string; line: number }>; rubricRefs: string[];
}

function parseFrontmatter(lines: readonly string[]): ParsedFm {
  const res: ParsedFm = { bodyStart: 0, appliesTo: [], rubricRefs: [] };
  if (lines.length < 2 || lines[0]!.replace(/^\uFEFF/, '').trim() !== '---') return res;
  const endIdx = lines.findIndex((l, idx) => idx > 0 && /^---\s*$/.test(l));
  if (endIdx < 0) return res;
  res.bodyStart = endIdx + 1;
  let activeKey: 'appliesTo' | 'rubricRefs' | null = null;
  const pushVals = (key: 'appliesTo' | 'rubricRefs', vals: string[], lineNum: number) => {
    for (const v of vals) {
      if (key === 'appliesTo') res.appliesTo.push({ value: v, line: lineNum });
      else res[key].push(v);
    }
  };
  for (let i = 1; i < endIdx; i += 1) {
    const line = lines[i]!;
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const lm = /^\s*-\s+(.+)$/.exec(line);
    if (lm && activeKey) {
      const val = stripWrap(lm[1]!);
      if (val && !IGNORED_META.has(val.toLowerCase())) pushVals(activeKey, [val], i + 1);
      continue;
    }
    const kv = /^\s*([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line);
    activeKey = null;
    if (!kv) continue;
    const k = kv[1]!.toLowerCase().replace(/[-_]/g, ''), rv = kv[2]!.trim();
    if (k === 'title') { const v = stripWrap(rv); if (v) res.title = v; }
    else if (k === 'status') { const v = stripWrap(rv); if (v && !IGNORED_META.has(v.toLowerCase())) { res.rawStatus = v; res.statusLine = i + 1; } }
    else if (k === 'appliesto' || k === 'paths' || k === 'scope') { if (!rv) activeKey = 'appliesTo'; else pushVals('appliesTo', splitMetaTokens(rv), i + 1); }
    else if (k === 'rubricrefs' || k === 'rubrics') { if (!rv) activeKey = 'rubricRefs'; else pushVals('rubricRefs', splitMetaTokens(rv), i + 1); }
  }
  return res;
}

function parseMetricBullet(body: string): MetricTarget | null {
  const parts = body.split('|').map((s) => s.trim());
  const km = parts.length >= 2 ? METRIC_KEY_RE.exec(parts[0]!) : null, om = parts.length >= 2 ? METRIC_OP_RE.exec(parts[1]!) : null;
  const target = om ? Number(om[2]) : NaN;
  if (!km || !om || !Number.isFinite(target)) return null;
  let unit: string | undefined, source: string | undefined;
  for (const part of parts.slice(2)) {
    const opt = METRIC_OPT_RE.exec(part);
    const val = opt ? stripWrap(opt[2]!) : '';
    if (!opt || !val) return null;
    if (opt[1]!.toLowerCase() === 'unit') { if (unit !== undefined) return null; unit = val; }
    else { if (source !== undefined) return null; source = val; }
  }
  return { key: km[1]!, operator: om[1] as MetricOperator, target, ...(unit !== undefined ? { unit } : {}), ...(source !== undefined ? { source } : {}) };
}

function orderSubscopes(scopes: readonly OntologySubscope[]) {
  if (new Set(scopes.map(s => s.id)).size !== scopes.length) throw new Error('Duplicate subscope IDs');
  const children = new Map<string, OntologySubscope[]>();
  const reachable = scopes.filter(s => !s.parentId);
  for (const s of scopes) {
    if (!s.parentId) continue;
    const siblings = children.get(s.parentId) ?? [];
    siblings.push(s);
    children.set(s.parentId, siblings);
  }
  for (const s of reachable) {
    for (const child of children.get(s.id) ?? []) reachable.push(child);
  }
  return { children, reachable };
}

/** Parses a workspace ontology markdown document into an `OntologyDocument` with deterministic diagnostics. */
export function parseOntologyMarkdown(
  id: string, filePath: string, content: string,
): { document: OntologyDocument; errors: OntologyAuditIssue[]; warnings: OntologyAuditIssue[] } {
  const normalized = content.replace(/\r\n?/g, '\n');
  const contentHash = crypto.createHash('sha256').update(normalized).digest('hex');
  const lines = normalized.split('\n'), fm = parseFrontmatter(lines);
  const errors: OntologyAuditIssue[] = [], warnings: OntologyAuditIssue[] = [];
  const responsibilityLines: string[] = [];
  const subscopes: OntologySubscope[] = [];
  let duplicateSubscope = false;
  const publicContracts: OntologyPublicContract[] = [];
  const productInvariants: OntologyInvariant[] = [];
  const concepts: OntologyConcept[] = [], invariants: OntologyInvariant[] = [], checks: E2eCheckItem[] = [], metricTargets: MetricTarget[] = [], playbook: OntologyPlaybookEntry[] = [];
  const seenSubscopes = new Set<string>(), seenContracts = new Set<string>(), seenConcepts = new Set<string>(), seenInvs = new Set<string>(), seenChks = new Set<string>(), seenMetrics = new Set<string>();
  const rawAppliesTo = [...fm.appliesTo], rubricRefs: string[] = [], seenRubrics = new Set<string>();
  const addUnique = (arr: string[], seen: Set<string>, v: string) => { if (!seen.has(v)) { seen.add(v); arr.push(v); } };
  const addErr = (code: string, message: string, line?: number, itemId?: string) =>
    errors.push({ severity: 'error', code, filePath, message, ...(line !== undefined ? { line } : {}), ...(itemId !== undefined ? { id: itemId } : {}) });

  for (const r of fm.rubricRefs) addUnique(rubricRefs, seenRubrics, r);

  let headingTitle = '', rawStatus = fm.rawStatus, statusLine = fm.statusLine, inFence = false, beforeFirstH2 = true, section: OntologySection = 'other';

  for (let i = fm.bodyStart; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (FENCE_RE.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const hm = HEADING_RE.exec(line);
    if (hm) {
      const lvl = hm[1]!.length, txt = hm[2]!.trim();
      if (lvl === 1 && !headingTitle) headingTitle = txt.replace(/^Ontology:\s*/i, '').trim() || id;
      else if (lvl === 2) { beforeFirstH2 = false; section = classifySection(txt); }
      else if (lvl === 1 && !beforeFirstH2) section = 'other';
      continue;
    }
    if (beforeFirstH2) {
      const mm = HEADER_META_RE.exec(line);
      if (!mm) continue;
      const k = (mm[1] ?? mm[2] ?? mm[3] ?? '').trim().toLowerCase().replace(/[-_]/g, ''), rv = (mm[4] ?? '').trim();
      if (!rv || IGNORED_META.has(stripWrap(rv).toLowerCase())) continue;
      if (k === 'status') { rawStatus = stripWrap(rv); statusLine = i + 1; }
      else if (k === 'appliesto' || k === 'paths' || k === 'scope') for (const t of splitMetaTokens(rv)) rawAppliesTo.push({ value: t, line: i + 1 });
      else if (k === 'rubrics' || k === 'rubricrefs') for (const t of splitMetaTokens(rv)) addUnique(rubricRefs, seenRubrics, t);
      continue;
    }
    if (section === 'responsibility') {
      const trimmed = line.trim();
      if (trimmed) responsibilityLines.push(trimmed);
      continue;
    }
    const bm = /^\s*[-*]\s+(.*)$/.exec(line);
    if (!bm) continue;
    const body = bm[1]!.trim();

    if (section === 'subscopes') {
      const parts = body.split('|').map((s) => s.trim());
      const sid = parts.length >= 3 ? stripWrap(parts[0]!) : '';
      const desc = parts.length >= 3 ? parts[1]! : '';
      const rawGlobs = splitMetaTokens(parts[2] ?? '');
      const parentId = /^parent:\s*(.+)$/i.exec(parts[3] ?? '')?.[1]?.trim();
      const validParent = parts.length === 3 || (parts.length === 4 && parentId && SAFE_SLUG_PATTERN.test(parentId));
      const group = parts[2] === '-';
      if (SAFE_SLUG_PATTERN.test(sid) && desc && validParent && (group || rawGlobs.length > 0)) {
        if (seenSubscopes.has(sid)) {
          duplicateSubscope = true;
          addErr('DUPLICATE_ID', `Duplicate subscope ID "${sid}" in ${filePath}:${i + 1}.`, i + 1, sid);
        } else {
          const validGlobs: string[] = [];
          for (const g of rawGlobs) {
            try { validGlobs.push(assertSafeEvidenceGlob(g, 'subscope')); }
            catch (err: unknown) { addErr('UNSAFE_SUBSCOPE_GLOB', `${err instanceof Error ? err.message : String(err)} (${filePath}:${i + 1})`, i + 1, sid); }
          }
          seenSubscopes.add(sid);
          subscopes.push({ id: sid, description: desc, globs: validGlobs, line: i + 1, ...(parentId ? { parentId } : {}) });
        }
      } else if (isStructuredBullet(line, body)) {
        if (SAFE_SLUG_PATTERN.test(sid) && !seenSubscopes.has(sid)) {
          seenSubscopes.add(sid);
          subscopes.push({ id: sid, description: desc, globs: [], line: i + 1 });
        }
        addErr('MALFORMED_SUBSCOPE', `Malformed subscope bullet in ${filePath}:${i + 1}: "${line.trim()}" (expected \`<id>\` | <description> | <globs or -> [| parent: <id>]).`, i + 1);
      }
    } else if (section === 'public_contracts') {
      const m = CONTRACT_RE.exec(line), cid = m?.[1]?.trim(), desc = m?.[2]?.trim();
      if (cid && desc) {
        if (seenContracts.has(cid.toLowerCase())) addErr('DUPLICATE_ID', `Duplicate public contract "${cid}" in ${filePath}:${i + 1}.`, i + 1, cid);
        else { seenContracts.add(cid.toLowerCase()); publicContracts.push({ id: cid, description: desc, line: i + 1 }); }
      } else if (isStructuredBullet(line, body)) addErr('MALFORMED_CONTRACT', `Malformed public contract bullet in ${filePath}:${i + 1}: "${line.trim()}".`, i + 1);
    } else if (section === 'product_invariants') {
      const m = INVARIANT_RE.exec(line), invId = m?.[2]?.trim(), rule = m?.[3]?.trim();
      if (invId && rule) {
        if (seenInvs.has(invId)) addErr('DUPLICATE_ID', `Duplicate invariant ID "${invId}" in ${filePath}:${i + 1}.`, i + 1, invId);
        else { seenInvs.add(invId); productInvariants.push({ id: invId, rule, blocking: m?.[1]?.toLowerCase() !== 'advisory', domain: id, filePath, line: i + 1 }); }
      } else if (isStructuredBullet(line, body)) addErr('MALFORMED_INVARIANT', `Malformed product invariant bullet in ${filePath}:${i + 1}: "${line.trim()}".`, i + 1);
    } else if (section === 'concepts') {
      const m = CONCEPT_RE.exec(line), term = m?.[1]?.trim(), def = m?.[2]?.trim();
      if (term && def) {
        if (seenConcepts.has(term.toLowerCase())) addErr('DUPLICATE_ID', `Duplicate concept "${term}" in ${filePath}:${i + 1}.`, i + 1, term);
        else { seenConcepts.add(term.toLowerCase()); concepts.push({ term, definition: def, line: i + 1 }); }
      } else if (isStructuredBullet(line, body)) addErr('MALFORMED_CONCEPT', `Malformed concept bullet in ${filePath}:${i + 1}: "${line.trim()}".`, i + 1);
    } else if (section === 'invariants') {
      const m = INVARIANT_RE.exec(line), invId = m?.[2]?.trim(), rule = m?.[3]?.trim();
      if (invId && rule) {
        if (seenInvs.has(invId)) addErr('DUPLICATE_ID', `Duplicate invariant ID "${invId}" in ${filePath}:${i + 1}.`, i + 1, invId);
        else { seenInvs.add(invId); invariants.push({ id: invId, rule, blocking: m?.[1]?.toLowerCase() !== 'advisory', domain: id, filePath, line: i + 1 }); }
      } else if (isStructuredBullet(line, body)) addErr('MALFORMED_INVARIANT', `Malformed invariant bullet in ${filePath}:${i + 1}: "${line.trim()}".`, i + 1);
    } else if (section === 'checks') {
      const chk = parseE2eCheckLine(line);
      if (chk) {
        if (seenChks.has(chk.id)) addErr('DUPLICATE_ID', `Duplicate check ID "${chk.id}" in ${filePath}:${i + 1}.`, i + 1, chk.id);
        else { seenChks.add(chk.id); checks.push(chk); }
      } else if (isStructuredBullet(line, body)) addErr('MALFORMED_CHECK', `Malformed check bullet in ${filePath}:${i + 1}: "${line.trim()}".`, i + 1);
    } else if (section === 'metrics') {
      const parsed = parseMetricBullet(body);
      if (parsed) {
        if (seenMetrics.has(parsed.key)) addErr('DUPLICATE_ID', `Duplicate metric key "${parsed.key}" in ${filePath}:${i + 1}.`, i + 1, parsed.key);
        else { seenMetrics.add(parsed.key); metricTargets.push(parsed); }
      } else if (isStructuredBullet(line, body)) addErr('MALFORMED_METRIC', `Malformed metric bullet in ${filePath}:${i + 1}: "${line.trim()}".`, i + 1);
    } else if (section === 'playbook') {
      const m = PLAYBOOK_RE.exec(line), kind = m?.[1] as OntologyPlaybookKind | undefined, ref = m?.[2]?.trim(), summary = m?.[3]?.trim();
      if (kind && ref && summary) playbook.push({ kind, ref, summary });
      else if (isStructuredBullet(line, body)) addErr('MALFORMED_PLAYBOOK', `Malformed playbook bullet in ${filePath}:${i + 1}: "${line.trim()}".`, i + 1);
    }
  }

  let status: OntologyStatus = 'active';
  if (rawStatus !== undefined) {
    const ls = rawStatus.toLowerCase();
    if (VALID_STATUS_SET.has(ls)) status = ls as OntologyStatus;
    else addErr('INVALID_STATUS', `Invalid ontology status "${rawStatus}" in ${filePath} (expected ${VALID_ONTOLOGY_STATUSES.join(', ')}).`, statusLine);
  }
  const appliesTo: string[] = [], seenGlobs = new Set<string>();
  for (const item of rawAppliesTo) {
    try { addUnique(appliesTo, seenGlobs, assertSafeEvidenceGlob(item.value, 'appliesTo')); }
    catch (err: unknown) { addErr('UNSAFE_APPLIES_TO_GLOB', `${err instanceof Error ? err.message : String(err)} (${filePath}:${item.line})`, item.line); }
  }

  // References are local to this document. Traverse from roots so forward references
  // work, and cycles cannot recurse forever or acquire grants from a subsystem.
  if (duplicateSubscope || subscopes.some(s => s.parentId || !s.globs.length)) {
    const { children, reachable } = orderSubscopes(subscopes);
    const valid = new Set(reachable);
    for (const s of subscopes) {
      if (!valid.has(s)) {
        addErr('INVALID_SUBSCOPE_PARENT', `Unknown or cyclic parent for subscope "${s.id}" in ${filePath}.`, s.line, s.id);
      } else if (!s.globs.length && !children.has(s.id)) {
        addErr('EMPTY_SUBSCOPE_GROUP', `Subscope group "${s.id}" has no children in ${filePath}.`, s.line, s.id);
      }
    }
    // loadOntologyCatalog also serves unaudited documents. Keep IDs reserved
    // but suppress all grants from an invalid hierarchy, including partial unions.
    if (duplicateSubscope || errors.some(e => e.code.includes('SUBSCOPE'))) {
      for (const s of subscopes) s.globs = [];
    }
  }

  const responsibility = responsibilityLines.join('\n').trim();
  return {
    document: {
      id, title: headingTitle || fm.title || id, status, filePath, appliesTo, rubricRefs,
      ...(responsibility ? { responsibility } : {}),
      ...(subscopes.length > 0 ? { subscopes } : {}),
      ...(publicContracts.length > 0 ? { publicContracts } : {}),
      ...(productInvariants.length > 0 ? { productInvariants } : {}),
      concepts, invariants, checks, metricTargets, playbook, contentHash,
    },
    errors, warnings,
  };
}

function listMarkdownFilesDirect(absDir: string): string[] {
  try {
    const dirStat = fs.lstatSync(absDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return [];
    return fs.readdirSync(absDir).filter((name) => {
      if (!name.endsWith('.md')) return false;
      try { const st = fs.lstatSync(path.join(absDir, name)); return !st.isSymbolicLink() && st.isFile(); } catch { return false; }
    }).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  } catch { return []; }
}

/** Loads valid flat ontology documents directly under `<repoRoot>/<ontologyDir>/*.md`, sorted lexicographically. */
export function loadOntologyCatalog(params: { repoRoot: string; config?: OntologyConfig }): OntologyDocument[] {
  const root = normalizeWinPath(params.repoRoot), cfg = resolveOntologyConfig(params.config), absDir = path.join(root, cfg.dir);
  const docs: OntologyDocument[] = [], seenInvs = new Map<string, OntologyInvariant>(), seenChks = new Map<string, string>();
  for (const fileName of listMarkdownFilesDirect(absDir)) {
    const id = fileName.slice(0, -3);
    if (!SAFE_SLUG_PATTERN.test(id)) continue;
    const relPath = `${cfg.dir}/${fileName}`;
    const { document } = parseOntologyMarkdown(id, relPath, fs.readFileSync(path.join(absDir, fileName), 'utf8'));
    for (const inv of [...(document.productInvariants ?? []), ...document.invariants]) {
      const prev = seenInvs.get(inv.id);
      if (prev) throw new Error(`Duplicate ontology invariant ID "${inv.id}" in "${prev.filePath}" (line ${prev.line ?? 1}) and "${inv.filePath}" (line ${inv.line ?? 1}).`);
      seenInvs.set(inv.id, inv);
    }
    for (const chk of document.checks) {
      const prev = seenChks.get(chk.id);
      if (prev) throw new Error(`Duplicate ontology check ID "${chk.id}" in "${prev}" and "${relPath}".`);
      seenChks.set(chk.id, relPath);
    }
    docs.push(document);
  }
  return docs;
}

export function matchRubricRef(catalog: readonly RubricCatalogItem[], ref: string): RubricCatalogItem[] {
  if (ref.endsWith('.*')) {
    const prefix = ref.slice(0, -2);
    return !prefix || prefix.includes('*') ? [] : catalog.filter((item) => item.id.startsWith(`${prefix}.`) || item.domain === prefix);
  }
  return ref.includes('*') ? [] : catalog.filter((item) => item.id === ref);
}

function discoverRepoFilesSafe(repoRoot: string): string[] | undefined {
  if (!fs.existsSync(path.join(repoRoot, '.git'))) return undefined;
  try {
    const buf = execFileSync('git', ['-C', repoRoot, 'ls-files', '-z'], { encoding: 'buffer', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const files = buf.toString('utf8').split('\0').map((s) => s.trim().replace(/\\/g, '/')).filter(Boolean);
    return files.length > 0 ? files : undefined;
  } catch { return undefined; }
}

/** Runs deterministic Zero-Bloat, integrity, reference, and staleness checks across `<repoRoot>/<ontologyDir>/*.md`. */
export function auditOntologyCatalog(params: {
  repoRoot: string; config?: OntologyConfig; rubricConfig?: E2eRubricConfig;
  paths?: Pick<CrucibleConfig, 'paths' | 'loc'>; repoFiles?: readonly string[];
}): OntologyAuditResult {
  const root = normalizeWinPath(params.repoRoot), cfg = resolveOntologyConfig(params.config), absDir = path.join(root, cfg.dir);
  const errors: OntologyAuditIssue[] = [], warnings: OntologyAuditIssue[] = [], documents: OntologyDocument[] = [];
  const seenInvs = new Map<string, OntologyInvariant>(), seenChks = new Map<string, string>();

  for (const fileName of listMarkdownFilesDirect(absDir)) {
    const stem = fileName.slice(0, -3), relPath = `${cfg.dir}/${fileName}`;
    if (!SAFE_SLUG_PATTERN.test(stem)) {
      errors.push({ severity: 'error', code: 'INVALID_FILENAME', filePath: relPath, message: `Invalid ontology filename "${fileName}" (expected lowercase kebab-case <domain-id>.md).` });
      continue;
    }
    const parsed = parseOntologyMarkdown(stem, relPath, fs.readFileSync(path.join(absDir, fileName), 'utf8'));
    const doc = parsed.document;
    documents.push(doc);
    errors.push(...parsed.errors);
    warnings.push(...parsed.warnings);

    for (const inv of [...(doc.productInvariants ?? []), ...doc.invariants]) {
      const prev = seenInvs.get(inv.id);
      if (prev) errors.push({ severity: 'error', code: 'DUPLICATE_ID', filePath: relPath, id: inv.id, ...(inv.line !== undefined ? { line: inv.line } : {}), message: `Duplicate invariant ID "${inv.id}" across domains ("${prev.filePath}" and "${relPath}").` });
      else seenInvs.set(inv.id, inv);
    }
    if (doc.responsibility && LOGICAL_LAYER_PATH_LEAK_RE.test(doc.responsibility)) {
      warnings.push({ severity: 'warning', code: 'LOGICAL_LAYER_PATH_LEAK', filePath: relPath, message: `Logical Responsibility section in "${doc.id}" (${relPath}) references a physical path or source extension.` });
    }
    for (const pc of doc.publicContracts ?? []) {
      if (LOGICAL_LAYER_PATH_LEAK_RE.test(pc.description)) {
        warnings.push({ severity: 'warning', code: 'LOGICAL_LAYER_PATH_LEAK', filePath: relPath, id: pc.id, ...(pc.line !== undefined ? { line: pc.line } : {}), message: `Public contract "${pc.id}" in "${doc.id}" (${relPath}) references a physical path or source extension.` });
      }
    }
    for (const pi of doc.productInvariants ?? []) {
      if (LOGICAL_LAYER_PATH_LEAK_RE.test(pi.rule)) {
        warnings.push({ severity: 'warning', code: 'LOGICAL_LAYER_PATH_LEAK', filePath: relPath, id: pi.id, ...(pi.line !== undefined ? { line: pi.line } : {}), message: `Product invariant "${pi.id}" in "${doc.id}" (${relPath}) references a physical path or source extension.` });
      }
    }
    for (const chk of doc.checks) {
      const prev = seenChks.get(chk.id);
      if (prev) errors.push({ severity: 'error', code: 'DUPLICATE_ID', filePath: relPath, id: chk.id, message: `Duplicate check ID "${chk.id}" across domains ("${prev}" and "${relPath}").` });
      else seenChks.set(chk.id, relPath);
    }

    const caps: Array<[number, number, string, string]> = [
      [doc.concepts.length, cfg.maxConceptsPerDomain, 'CONCEPT_CAP_EXCEEDED', 'concepts'],
      [doc.invariants.length, cfg.maxInvariantsPerDomain, 'INVARIANT_CAP_EXCEEDED', 'invariants'],
      [doc.checks.length, cfg.maxChecksPerDomain, 'CHECK_CAP_EXCEEDED', 'checks'],
      [doc.playbook.length, cfg.maxPlaybookEntries, 'PLAYBOOK_CAP_EXCEEDED', 'playbook entries'],
    ];
    for (const [count, max, code, label] of caps) {
      if (max > 0 && count > max) {
        warnings.push({ severity: 'warning', code, filePath: relPath, message: `Domain "${doc.id}" (${relPath}) has ${count} ${label}, exceeding cap (${max}).` });
      }
    }
    if (doc.status === 'active' && doc.appliesTo.length === 0) {
      warnings.push({ severity: 'warning', code: 'EMPTY_APPLIES_TO', filePath: relPath, message: `Active ontology domain "${doc.id}" (${relPath}) has no AppliesTo globs and will never auto-bind.` });
    }
  }

  if (documents.some((d) => d.rubricRefs.length > 0)) {
    let rc: RubricCatalogItem[] = [];
    try { rc = loadRubricCatalog({ repoRoot: root, ...(params.rubricConfig ? { config: params.rubricConfig } : {}) }); } catch { rc = []; }
    for (const doc of documents) for (const ref of doc.rubricRefs) {
      if (matchRubricRef(rc, ref).length === 0) warnings.push({ severity: 'warning', code: 'DANGLING_RUBRIC_REF', filePath: doc.filePath, id: ref, message: `Dangling rubric reference "${ref}" in ontology "${doc.id}" (${doc.filePath}).` });
    }
  }

  const repoFileList = params.repoFiles !== undefined ? [...params.repoFiles] : discoverRepoFilesSafe(root);
  if (repoFileList !== undefined) {
    const normRepo = repoFileList.map(normalizeMatchPath).filter(Boolean);
    for (const doc of documents) {
      if (doc.status !== 'active' || doc.appliesTo.length === 0) continue;
      const staleGlobs = doc.appliesTo.filter((g) => !normRepo.some((f) => doesPathOrGlobMatchGlob(f, g)));
      if (staleGlobs.length > 0) {
        warnings.push({
          severity: 'warning',
          code: 'STALE_APPLIES_TO',
          filePath: doc.filePath,
          message: `Active ontology domain "${doc.id}" (${doc.filePath}) AppliesTo glob(s) [${staleGlobs.join(', ')}] matched 0 repository files.`,
        });
      }
    }
  }

  return {
    ontologyDir: cfg.dir,
    totalDomains: documents.length,
    activeDomains: documents.filter((d) => d.status === 'active').length,
    totalConcepts: documents.reduce((n, d) => n + d.concepts.length, 0),
    totalInvariants: documents.reduce((n, d) => n + d.invariants.length, 0),
    totalChecks: documents.reduce((n, d) => n + d.checks.length, 0),
    totalMetrics: documents.reduce((n, d) => n + d.metricTargets.length, 0),
    totalPlaybookEntries: documents.reduce((n, d) => n + d.playbook.length, 0),
    errors, warnings, documents,
  };
}

function normalizeMatchPath(raw: string): string {
  const norm = raw.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '').replace(/\/+$/, '');
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

const compileGlobPlatform = (glob: string): RegExp => {
  const re = globToRegExp(glob);
  return process.platform === 'win32' ? new RegExp(re.source, 'i') : re;
};

function staticDirPrefix(glob: string): string {
  const out: string[] = [];
  for (const s of glob.split('/')) { if (s.includes('*') || s.includes('?')) break; out.push(s); }
  return out.join('/');
}

function fixedLiteralExtension(glob: string): string | null {
  const m = /\.([A-Za-z0-9]+)$/.exec(glob.split('/').pop() ?? '');
  return m && !m[1]!.includes('*') && !m[1]!.includes('?') ? m[1]!.toLowerCase() : null;
}

/** Matches a concrete repo-relative path or spec glob against an ontology `appliesTo` glob. */
export function doesPathOrGlobMatchGlob(candidate: string, appliesToGlob: string): boolean {
  const cand = normalizeMatchPath(candidate), glob = normalizeMatchPath(appliesToGlob);
  if (!cand || !glob) return false;
  if (!cand.includes('*') && !cand.includes('?')) return compileGlobPlatform(glob).test(cand);
  if (compileGlobPlatform(glob).test(cand) || compileGlobPlatform(cand).test(glob)) return true;
  const pA = staticDirPrefix(cand), pB = staticDirPrefix(glob);
  if (pA && pB) return pA === pB || pA.startsWith(`${pB}/`) || pB.startsWith(`${pA}/`);
  if ((!pA && cand.includes('**')) || (!pB && glob.includes('**'))) {
    const extA = fixedLiteralExtension(cand), extB = fixedLiteralExtension(glob);
    return !extA || !extB || extA === extB;
  }
  return false;
}

/** Computes a SHA-256 hash over matched ontology documents and final resolved checks (including expanded rubric items). */
export function computeResolvedOntologyHash(
  matchedDocuments: readonly OntologyDocument[],
  checks: readonly E2eCheckItem[],
): string {
  if (matchedDocuments.length === 0) return '';
  const payload = JSON.stringify({
    documents: matchedDocuments.map((d) => `${d.id}:${d.contentHash}`),
    checks: checks.map((c) => ({
      id: c.id,
      blocking: c.blocking,
      criterion: c.criterion,
      ...(c.evidenceHint !== undefined ? { evidenceHint: c.evidenceHint } : {}),
    })),
  });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

interface AggregatedOntology {
  matchedDocuments: OntologyDocument[];
  concepts: OntologyConcept[];
  invariants: OntologyInvariant[];
  checks: E2eCheckItem[];
  metricTargets: MetricTarget[];
  playbook: OntologyPlaybookEntry[];
  ontologyHash: string;
}

function loadDbPlaybookByDomain(repoRoot: string): Map<string, OntologyPlaybookEntry[]> {
  const byDomain = new Map<string, OntologyPlaybookEntry[]>();
  if (!fs.existsSync(getStateDbPath(repoRoot))) return byDomain;
  try {
    const rows = withStateDb(repoRoot, (db) => db.listOntologyPlaybookEntries(), { readonly: true });
    for (const row of rows) {
      let bucket = byDomain.get(row.domainId);
      if (!bucket) { bucket = []; byDomain.set(row.domainId, bucket); }
      bucket.push({ kind: row.kind, ref: row.ref, summary: row.summary });
    }
  } catch {
    return new Map();
  }
  return byDomain;
}

/** Reads DB-persisted ontology playbook entries without creating `.crucible-runtime/crucible.db`. */
export function loadOntologyPlaybookEntries(repoRoot: string, domainId?: string): OntologyPlaybookDbRecord[] {
  const root = normalizeWinPath(repoRoot);
  if (!fs.existsSync(getStateDbPath(root))) return [];
  try {
    return withStateDb(
      root,
      (db) => db.listOntologyPlaybookEntries(domainId !== undefined ? { domainId } : undefined),
      { readonly: true },
    );
  } catch {
    return [];
  }
}

function aggregateOntologyDocuments(
  root: string,
  matchedDocuments: OntologyDocument[],
  rubricConfig?: E2eRubricConfig,
): AggregatedOntology {
  const concepts: OntologyConcept[] = [], invariants: OntologyInvariant[] = [], checks: E2eCheckItem[] = [], metricTargets: MetricTarget[] = [], playbook: OntologyPlaybookEntry[] = [];
  const seenConcepts = new Set<string>(), seenInvs = new Set<string>(), chkIdx = new Map<string, number>(), seenMetrics = new Set<string>(), seenPb = new Set<string>();
  const dbPlaybook = loadDbPlaybookByDomain(root);

  let rcCache: RubricCatalogItem[] | null = null;
  const getRc = (): RubricCatalogItem[] => {
    if (rcCache !== null) return rcCache;
    try { rcCache = loadRubricCatalog({ repoRoot: root, ...(rubricConfig ? { config: rubricConfig } : {}) }); } catch { rcCache = []; }
    return rcCache;
  };

  for (const doc of matchedDocuments) {
    for (const c of doc.concepts) if (!seenConcepts.has(c.term.toLowerCase())) { seenConcepts.add(c.term.toLowerCase()); concepts.push(c); }
    for (const inv of [...(doc.productInvariants ?? []), ...doc.invariants]) if (!seenInvs.has(inv.id)) { seenInvs.add(inv.id); invariants.push(inv); }
    if (doc.rubricRefs.length > 0) {
      for (const ref of doc.rubricRefs) for (const item of matchRubricRef(getRc(), ref)) {
        if (!chkIdx.has(item.id)) { chkIdx.set(item.id, checks.length); checks.push({ id: item.id, criterion: item.criterion, blocking: item.blocking, ...(item.evidenceHint ? { evidenceHint: item.evidenceHint } : {}) }); }
      }
    }
    for (const chk of doc.checks) {
      const normChk: E2eCheckItem = { id: chk.id, criterion: chk.criterion, blocking: chk.blocking, ...(chk.evidenceHint ? { evidenceHint: chk.evidenceHint } : {}) };
      const idx = chkIdx.get(chk.id);
      if (idx !== undefined) checks[idx] = normChk; else { chkIdx.set(chk.id, checks.length); checks.push(normChk); }
    }
    for (const m of doc.metricTargets) if (!seenMetrics.has(m.key)) { seenMetrics.add(m.key); metricTargets.push(m); }
    for (const p of doc.playbook) { const pk = `${p.kind}\0${p.ref}`; if (!seenPb.has(pk)) { seenPb.add(pk); playbook.push(p); } }
    for (const p of dbPlaybook.get(doc.id) ?? []) { const pk = `${p.kind}\0${p.ref}`; if (!seenPb.has(pk)) { seenPb.add(pk); playbook.push(p); } }
  }

  return {
    matchedDocuments,
    concepts,
    invariants,
    checks,
    metricTargets,
    playbook,
    ontologyHash: computeResolvedOntologyHash(matchedDocuments, checks),
  };
}

/** Deterministically resolves active (or draft) ontology domains and artifacts matching repo-relative paths or globs. */
export function resolveOntologyForPaths(params: {
  repoRoot: string; paths: readonly string[]; config?: OntologyConfig; rubricConfig?: E2eRubricConfig; includeDrafts?: boolean;
}): OntologyResolutionResult {
  const root = normalizeWinPath(params.repoRoot);
  const catalog = loadOntologyCatalog({ repoRoot: root, ...(params.config ? { config: params.config } : {}) });
  const inputPaths = [...new Set(params.paths.map((p) => p.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '')).filter(Boolean))];
  const matchedDocuments: OntologyDocument[] = [], matchedPathsByDomain: Record<string, string[]> = {};

  for (const doc of catalog) {
    if (!(doc.status === 'active' || (params.includeDrafts === true && doc.status === 'draft')) || doc.appliesTo.length === 0) continue;
    const matchedInputs = inputPaths.filter((p) => doc.appliesTo.some((g) => doesPathOrGlobMatchGlob(p, g)));
    if (matchedInputs.length === 0) continue;
    matchedDocuments.push(doc);
    matchedPathsByDomain[doc.id] = matchedInputs;
  }

  const aggregated = aggregateOntologyDocuments(root, matchedDocuments, params.rubricConfig);
  return { ...aggregated, matchedPathsByDomain };
}

/** Filters ontology quality checks to those observable via staged E2E evidence (non-empty trimmed `evidenceHint`). */
export function filterE2eObservableOntologyChecks(checks: readonly E2eCheckItem[]): E2eCheckItem[] {
  return checks.filter((c) => typeof c.evidenceHint === 'string' && c.evidenceHint.trim().length > 0);
}

function truncateUtf16Safe(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  if (maxChars === 1) { const first = Array.from(text)[0] ?? ''; return first.length <= 1 ? first : ''; }
  let out = '';
  for (const ch of text) { if (out.length + ch.length + 1 > maxChars) break; out += ch; }
  return `${out}…`;
}

function resolveEffectivePromptMaxChars(cfg: ResolvedOntologyConfig, overrideMaxChars?: number): number {
  if (overrideMaxChars !== undefined && Number.isFinite(overrideMaxChars)) {
    const truncated = Math.trunc(overrideMaxChars);
    return truncated > 0 ? truncated : 0;
  }
  return cfg.maxPromptChars;
}

export interface OntologyPromptBlockResult {
  markdown: string;
  domainIds: string[];
  ontologyHash: string;
  invariantCount: number;
  checkCount: number;
  conceptCount: number;
  metricCount: number;
}

function formatOntologyPromptBlock(aggregated: AggregatedOntology, maxChars: number, compactForAudit = false): OntologyPromptBlockResult {
  const domainIds = aggregated.matchedDocuments.map((d) => d.id);
  const fmtChk = (c: E2eCheckItem) => `- [${c.blocking ? 'blocking' : 'advisory'}] \`${c.id}\` | ${c.criterion}${c.evidenceHint ? ` | evidence: ${c.evidenceHint}` : ''}`;
  const sections: Array<{ heading: string; lines: string[] }> = compactForAudit
    ? [
        { heading: '### Blocking Invariants', lines: aggregated.invariants.filter((i) => i.blocking).map((i) => `- [blocking] \`${i.id}\` | ${i.rule}`) },
        { heading: '### Blocking Quality Checks', lines: aggregated.checks.filter((c) => c.blocking).map(fmtChk) },
        {
          heading: '### Advisory Rules',
          lines: [
            ...aggregated.invariants.filter((i) => !i.blocking).map((i) => `- [advisory] \`${i.id}\` | ${i.rule}`),
            ...aggregated.checks.filter((c) => !c.blocking).map(fmtChk),
          ],
        },
      ]
    : [
        { heading: '### Blocking Invariants', lines: aggregated.invariants.filter((i) => i.blocking).map((i) => `- [blocking] \`${i.id}\` | ${i.rule}`) },
        { heading: '### Blocking Quality Checks', lines: aggregated.checks.filter((c) => c.blocking).map(fmtChk) },
        { heading: '### Domain Concepts', lines: aggregated.concepts.map((c) => `- \`${c.term}\` | ${c.definition}`) },
        {
          heading: '### Advisory & Metrics',
          lines: [
            ...aggregated.invariants.filter((i) => !i.blocking).map((i) => `- [advisory] \`${i.id}\` | ${i.rule}`),
            ...aggregated.checks.filter((c) => !c.blocking).map(fmtChk),
            ...aggregated.metricTargets.map((m) => `- \`${m.key}\` | ${m.operator} ${m.target}${m.unit ? ` | unit: ${m.unit}` : ''}${m.source ? ` | source: ${m.source}` : ''}`),
          ],
        },
        {
          heading: '### Playbook',
          lines: [...aggregated.playbook.filter((p) => p.kind === 'DEAD_END'), ...aggregated.playbook.filter((p) => p.kind === 'WORKED')].map((p) => `- [${p.kind}] \`${p.ref}\` | ${p.summary}`),
        },
      ];

  const header = `## Workspace Ontology (Auto-Bound: ${domainIds.join(', ')})`, outLines: string[] = [header];
  let markdown: string;
  if (maxChars <= 0) {
    for (const sec of sections) {
      if (sec.lines.length === 0) continue;
      outLines.push('', sec.heading, ...sec.lines);
    }
    markdown = outLines.join('\n');
  } else {
    let currentLen = header.length;
    for (const sec of sections) {
      if (sec.lines.length === 0) continue;
      const secHeader = `\n\n${sec.heading}`;
      if (currentLen + secHeader.length >= maxChars) break;
      const accepted: string[] = [];
      let secLen = secHeader.length;
      for (const line of sec.lines) {
        if (currentLen + secLen + 1 + line.length > maxChars) break;
        accepted.push(line);
        secLen += 1 + line.length;
      }
      if (accepted.length > 0) { outLines.push('', sec.heading, ...accepted); currentLen += secLen; }
    }
    markdown = outLines.join('\n');
    if (markdown.length > maxChars) markdown = truncateUtf16Safe(markdown, maxChars);
  }

  return {
    markdown, domainIds, ontologyHash: aggregated.ontologyHash,
    invariantCount: aggregated.invariants.length, checkCount: aggregated.checks.length,
    conceptCount: aggregated.concepts.length, metricCount: aggregated.metricTargets.length,
  };
}

/** Builds a Markdown context block from auto-bound ontology domains for Forge Surgeon prompts (`0` = unlimited). */
export function buildOntologyPromptBlock(params: {
  repoRoot: string; paths: readonly string[]; config?: OntologyConfig; rubricConfig?: E2eRubricConfig; maxChars?: number; compactForAudit?: boolean;
}): OntologyPromptBlockResult | null {
  const cfg = resolveOntologyConfig(params.config);
  const maxChars = resolveEffectivePromptMaxChars(cfg, params.maxChars);
  const resolved = resolveOntologyForPaths({ repoRoot: params.repoRoot, paths: params.paths, ...(params.config ? { config: params.config } : {}), ...(params.rubricConfig ? { rubricConfig: params.rubricConfig } : {}) });
  if (resolved.matchedDocuments.length === 0) return null;
  return formatOntologyPromptBlock(resolved, maxChars, params.compactForAudit === true);
}

/** Builds a repo-wide Markdown context block from all active ontology domains (`0` = unlimited). */
export function buildWorkspaceOntologyPromptBlock(params: {
  repoRoot: string; config?: OntologyConfig; rubricConfig?: E2eRubricConfig; maxChars?: number; compactForAudit?: boolean;
}): OntologyPromptBlockResult | null {
  const cfg = resolveOntologyConfig(params.config);
  const root = normalizeWinPath(params.repoRoot);
  const maxChars = resolveEffectivePromptMaxChars(cfg, params.maxChars);
  const activeDocs = loadOntologyCatalog({ repoRoot: root, ...(params.config ? { config: params.config } : {}) }).filter((d) => d.status === 'active');
  if (activeDocs.length === 0) return null;
  const aggregated = aggregateOntologyDocuments(root, activeDocs, params.rubricConfig);
  return formatOntologyPromptBlock(aggregated, maxChars, params.compactForAudit === true);
}

/** Generates a clean, zero-error markdown template for `<ontologyDir>/<domain-id>.md`. */
export function scaffoldOntologyMarkdown(params: { id: string; title?: string; appliesTo?: readonly string[] }): string {
  const id = assertSafeSlug(params.id, 'ontology id'), title = params.title?.trim() || id, prefix = id.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  const globs = params.appliesTo?.length ? params.appliesTo.map((g) => assertSafeEvidenceGlob(g, 'appliesTo')) : [`src/${id}/**`];
  return [
    `# Ontology: ${title}`, '', '- **Status:** active', `- **AppliesTo:** ${globs.join(', ')}`, '- **Rubrics:** none', '',
    '## Concepts', '', `- \`${title}Entity\` | Core domain entity owned by ${id}.`, '',
    '## Invariants', '', `- [blocking] \`${prefix}_INV_1\` | State transitions in ${id} must remain deterministic and validated.`, '',
    '## Quality Checks', '', `- [blocking] \`${prefix}_CHK_1\` | Primary ${id} workflow completes cleanly without errors.`, '',
    '## Metrics', '', '## Playbook', '',
  ].join('\n');
}

/** Formats ontology domain documents for concise CLI output. */
export function formatOntologyListCli(docs: readonly OntologyDocument[]): string {
  if (docs.length === 0) return 'Workspace Ontology: 0 domain(s)\n';
  return `${[
    `Workspace Ontology: ${docs.length} domain(s)`,
    ...docs.map((d) => `- [${d.status}] \`${d.id}\` (${d.title}) | appliesTo=${d.appliesTo.join(', ') || '(none)'} | concepts=${d.concepts.length} invariants=${d.invariants.length} checks=${d.checks.length} metrics=${d.metricTargets.length} playbook=${d.playbook.length}`),
  ].join('\n')}\n`;
}

/** Formats a concise human-readable summary of an ontology catalog audit result. */
export function formatOntologyAuditSummary(result: OntologyAuditResult): string {
  const lines = [
    `Ontology Catalog (${result.ontologyDir}): ${result.totalDomains} domain(s) (${result.activeDomains} active), ${result.totalConcepts} concept(s), ${result.totalInvariants} invariant(s), ${result.totalChecks} check(s), ${result.totalMetrics} metric(s), ${result.totalPlaybookEntries} playbook entry(ies)`,
    `Errors: ${result.errors.length} | Warnings: ${result.warnings.length}`,
    ...(result.errors.length > 0 ? ['Errors:', ...result.errors.map((e) => `- [${e.code}] ${e.filePath}: ${e.message}`)] : []),
    ...(result.warnings.length > 0 ? ['Warnings:', ...result.warnings.map((w) => `- [${w.code}] ${w.filePath}: ${w.message}`)] : []),
  ];
  return `${lines.join('\n')}\n`;
}

const MAX_ONTOLOGY_REF_CHARS = 80;
const SAFE_INVARIANT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const cmpOntologyPath = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);

function sanitizeOntologySingleLine(raw: string, maxChars?: number): string {
  const collapsed = raw.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\|+/g, ' - ').replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  return maxChars !== undefined && maxChars > 0 ? truncateUtf16Safe(collapsed, maxChars) : collapsed;
}

function sanitizeOntologyRef(raw: string): string {
  const collapsed = raw.replace(/[\x00-\x1f\x7f`|]+/g, ' ').replace(/\s+/g, ' ').trim();
  return collapsed ? truncateUtf16Safe(collapsed, MAX_ONTOLOGY_REF_CHARS) : '';
}

/** Sanitizes a playbook entry consistently for both Markdown and SQLite persistence. */
export function sanitizeOntologyPlaybookEntry(entry: OntologyPlaybookEntry): OntologyPlaybookEntry | null {
  if (entry.kind !== 'WORKED' && entry.kind !== 'DEAD_END') return null;
  const ref = sanitizeOntologyRef(entry.ref);
  const summary = sanitizeOntologySingleLine(entry.summary);
  if (!ref || !summary) return null;
  return { kind: entry.kind, ref, summary };
}

const normalizeRuleKey = (raw: string): string => sanitizeOntologySingleLine(raw).toLowerCase();

function filterEligibleOntologyFiles(changedFiles: readonly string[], ontologyDir: string, paths: ResolvedProjectPaths): string[] {
  const ignoredPfx = [ontologyDir, 'docs/ontology', 'docs/trials', 'docs/discards', 'docs/knowledge', `${paths.docsDir}/knowledge`, 'specs', '.crucible-runtime'].map((d) => `${d}/`);
  const seen = new Set<string>(), out: string[] = [];
  for (const raw of changedFiles) {
    let safe: string;
    try { safe = assertSafeRelPath(raw, 'changedFile'); } catch { continue; }
    if (isGovernanceRelPath(safe, paths) || safe === ontologyDir || ignoredPfx.some((p) => safe.startsWith(p))) continue;
    if (!seen.has(safe)) { seen.add(safe); out.push(safe); }
  }
  return out;
}

const isTestLikePath = (rel: string, paths: ResolvedProjectPaths): boolean => {
  const lower = rel.toLowerCase();
  return lower.startsWith(`${paths.testsDir.toLowerCase()}/`) || lower.startsWith('tests/') || lower.startsWith('test/') || /\.(?:test|spec)\.[^./]+$/.test(lower);
};

const toSafeDirSlug = (seg: string): string => {
  const cand = seg.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  return SAFE_SLUG_PATTERN.test(cand) ? cand : 'core';
};

function dirPrefixForFile(relPath: string, paths: ResolvedProjectPaths): { id: string; glob: string } {
  const segs = relPath.split('/');
  if (segs.length === 1) return { id: 'core', glob: relPath };
  if (segs[0] === paths.srcDir || segs[0] === 'src') {
    return segs.length === 2 ? { id: 'core', glob: `${segs[0]}/**` } : { id: toSafeDirSlug(segs[1]!), glob: `${segs[0]}/${segs[1]}/**` };
  }
  return { id: toSafeDirSlug(segs[0]!), glob: `${segs[0]}/**` };
}

function deriveCommonDirGlobs(files: readonly string[], paths: ResolvedProjectPaths): string[] {
  const nonTest = files.filter((f) => !isTestLikePath(f, paths));
  const seen = new Set<string>(), globs: string[] = [];
  for (const f of nonTest.length > 0 ? nonTest : files) {
    const g = dirPrefixForFile(f, paths).glob;
    if (!seen.has(g)) { seen.add(g); globs.push(g); }
  }
  const srcRoot = `${paths.srcDir}/**`;
  return globs
    .filter((g) => !(seen.has(srcRoot) && g.startsWith(`${paths.srcDir}/`) && g !== srcRoot) && !(seen.has('src/**') && g.startsWith('src/') && g !== 'src/**'))
    .map((g) => assertSafeEvidenceGlob(g, 'appliesTo'));
}

function renderCleanActiveOntologyMarkdown(params: { id: string; title: string; appliesTo: readonly string[] }): string {
  const id = assertSafeSlug(params.id, 'ontology id');
  const title = sanitizeOntologySingleLine(params.title || id, 120) || id;
  const globs = params.appliesTo.map((g) => assertSafeEvidenceGlob(g, 'appliesTo'));
  return [
    `# Ontology: ${title}`, '', '- **Status:** active', `- **AppliesTo:** ${globs.join(', ')}`, '- **Rubrics:** none', '',
    '## Concepts', '', '## Invariants', '', '## Quality Checks', '', '## Metrics', '', '## Playbook', '',
  ].join('\n');
}

function ensureSafeDir(root: string, relDir: string): string {
  let cur = root;
  for (const seg of relDir.split('/')) {
    cur = path.join(cur, seg);
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`Invalid or symlinked directory: ${relDir}`);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') fs.mkdirSync(cur); else throw err;
    }
  }
  const rootReal = cmpOntologyPath(fs.realpathSync(root)), dirReal = cmpOntologyPath(fs.realpathSync(cur));
  if (dirReal !== rootReal && !dirReal.startsWith(`${rootReal}${path.sep}`)) throw new Error(`Directory escapes repository root: ${relDir}`);
  return cur;
}

function resolveSafeOntologyFile(
  repoRoot: string, domainId: string, config?: OntologyConfig, mustExist = true,
): { root: string; cfg: ResolvedOntologyConfig; relPath: string; absPath: string; exists: boolean } {
  const root = normalizeWinPath(repoRoot), cfg = resolveOntologyConfig(config);
  const relPath = getOntologyRelPath(cfg.dir, domainId), segs = relPath.split('/');
  let cur = root;
  for (let i = 0; i < segs.length; i += 1) {
    cur = path.join(cur, segs[i]!);
    let st: fs.Stats;
    try { st = fs.lstatSync(cur); } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT' && !mustExist) return { root, cfg, relPath, absPath: path.join(root, ...segs), exists: false };
      throw new Error(`Ontology file not found: ${relPath}`);
    }
    if (st.isSymbolicLink() || ((i === segs.length - 1) ? !st.isFile() : !st.isDirectory())) throw new Error(`Invalid or symlinked ontology path: ${relPath}`);
  }
  const rootReal = cmpOntologyPath(fs.realpathSync(root)), absReal = cmpOntologyPath(fs.realpathSync(cur));
  if (!absReal.startsWith(`${rootReal}${path.sep}`)) throw new Error(`Ontology path escapes repository root: ${relPath}`);
  return { root, cfg, relPath, absPath: cur, exists: true };
}

interface SectionBulletSpan { lineIndex: number; invariant?: OntologyInvariant; playbook?: OntologyPlaybookEntry; }
interface OntologySectionSpan { headingLine: number; endLine: number; bullets: SectionBulletSpan[]; }

function scanOntologySection(lines: readonly string[], domainId: string, filePath: string, target: 'invariants' | 'playbook'): OntologySectionSpan | null {
  const fm = parseFrontmatter(lines);
  let inFence = false, beforeFirstH2 = true, inTarget = false, headingLine = -1, endLine = lines.length;
  const bullets: SectionBulletSpan[] = [];
  for (let i = fm.bodyStart; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (FENCE_RE.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const hm = HEADING_RE.exec(line);
    if (hm) {
      const lvl = hm[1]!.length, txt = hm[2]!.trim();
      if (lvl === 2) { beforeFirstH2 = false; if (inTarget) { endLine = i; break; } if (classifySection(txt) === target) { inTarget = true; headingLine = i; } }
      else if (lvl === 1 && !beforeFirstH2 && inTarget) { endLine = i; break; }
      continue;
    }
    if (!inTarget) continue;
    if (target === 'invariants') {
      const m = INVARIANT_RE.exec(line), invId = m?.[2]?.trim(), rule = m?.[3]?.trim();
      if (invId && rule) bullets.push({ lineIndex: i, invariant: { id: invId, rule, blocking: m?.[1]?.toLowerCase() !== 'advisory', domain: domainId, filePath, line: i + 1 } });
    } else {
      const m = PLAYBOOK_RE.exec(line), kind = m?.[1] as OntologyPlaybookKind | undefined, ref = m?.[2]?.trim(), summary = m?.[3]?.trim();
      if (kind && ref && summary) bullets.push({ lineIndex: i, playbook: { kind, ref, summary } });
    }
  }
  return inTarget ? { headingLine, endLine, bullets } : null;
}

function applySectionEdits(
  lines: readonly string[], span: OntologySectionSpan | null, sectionTitle: string,
  edits: { removals?: ReadonlySet<number>; replacements?: ReadonlyMap<number, string>; appends?: readonly string[] },
): string[] {
  const appends = edits.appends ?? [];
  if (!span) {
    if (appends.length === 0) return [...lines];
    const trimmed = [...lines];
    while (trimmed.length > 0 && trimmed[trimmed.length - 1] === '') trimmed.pop();
    return [...(trimmed.length > 0 ? [...trimmed, ''] : []), `## ${sectionTitle}`, '', ...appends, ''];
  }
  const sectionLines: string[] = [];
  for (let i = span.headingLine + 1; i < span.endLine; i += 1) {
    if (!edits.removals?.has(i)) sectionLines.push(edits.replacements?.get(i) ?? lines[i]!);
  }
  if (appends.length > 0) {
    let hadTrailingBlank = false;
    while (sectionLines.length > 0 && sectionLines[sectionLines.length - 1] === '') { sectionLines.pop(); hadTrailingBlank = true; }
    if (sectionLines.length === 0) sectionLines.push('');
    sectionLines.push(...appends);
    if (span.endLine < lines.length || hadTrailingBlank) sectionLines.push('');
  }
  return [...lines.slice(0, span.headingLine + 1), ...sectionLines, ...lines.slice(span.endLine)];
}

/** Resolves the primary matching ontology domain for `changedFiles`, or cleanly scaffolds a new `active` domain. */
export function resolveOrCreateOntologyDomain(params: {
  repoRoot: string; changedFiles: readonly string[]; config?: CrucibleConfig; specFeature?: string; specSubsystem?: string;
}): { doc: OntologyDocument; created: boolean } | null {
  const root = normalizeWinPath(params.repoRoot), ontCfg = resolveOntologyConfig(params.config?.rules), projectPaths = resolveProjectPaths(root, params.config);
  const eligible = filterEligibleOntologyFiles(params.changedFiles, ontCfg.dir, projectPaths);
  if (eligible.length === 0) return null;

  const resolved = resolveOntologyForPaths({
    repoRoot: root, paths: eligible,
    ...(params.config?.rules ? { config: params.config.rules } : {}),
    ...(params.config?.e2e?.criteria ? { rubricConfig: params.config.e2e.criteria } : {}),
    includeDrafts: true,
  });
  if (resolved.matchedDocuments.length > 0) {
    const sorted = [...resolved.matchedDocuments].sort((a, b) =>
      (a.status === 'active' ? 0 : 1) - (b.status === 'active' ? 0 : 1) ||
      (resolved.matchedPathsByDomain[b.id]?.length ?? 0) - (resolved.matchedPathsByDomain[a.id]?.length ?? 0) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return { doc: sorted[0]!, created: false };
  }

  let derived: { id: string; title: string; appliesTo: string[] } | null = null, bestScore = 0;
  for (const rule of params.config?.cost?.artifacts ?? []) {
    if (rule.id === 'docs-config' || rule.id === 'unclassified' || !SAFE_SLUG_PATTERN.test(rule.id)) continue;
    const globs = rule.globs.flatMap((g) => { try { return [assertSafeEvidenceGlob(g, 'appliesTo')]; } catch { return []; } });
    if (globs.length === 0) continue;
    const score = eligible.filter((f) => globs.some((g) => doesPathOrGlobMatchGlob(f, g))).length;
    if (score > bestScore) { bestScore = score; derived = { id: rule.id, title: rule.label?.trim() || rule.id, appliesTo: globs }; }
  }
  if (!derived) {
    const cand = [params.specSubsystem, params.specFeature].map((v) => v?.trim() ?? '').find((v) => v && SAFE_SLUG_PATTERN.test(v));
    if (cand) derived = { id: cand, title: cand, appliesTo: deriveCommonDirGlobs(eligible, projectPaths) };
  }
  if (!derived) {
    const nonTest = eligible.filter((f) => !isTestLikePath(f, projectPaths));
    const counts = new Map<string, { count: number; globs: Set<string> }>();
    for (const f of nonTest.length > 0 ? nonTest : eligible) {
      const { id, glob } = dirPrefixForFile(f, projectPaths);
      const prev = counts.get(id) ?? { count: 0, globs: new Set<string>() };
      prev.count += 1; prev.globs.add(glob); counts.set(id, prev);
    }
    const [topId, topInfo] = [...counts.entries()].sort((a, b) => b[1].count - a[1].count || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))[0]!;
    derived = { id: topId, title: topId, appliesTo: [...topInfo.globs].map((g) => assertSafeEvidenceGlob(g, 'appliesTo')) };
  }

  const safeTarget = resolveSafeOntologyFile(root, derived.id, params.config?.rules, false);
  if (safeTarget.exists) {
    const existing = parseOntologyMarkdown(derived.id, safeTarget.relPath, fs.readFileSync(safeTarget.absPath, 'utf8')).document;
    return existing.status === 'deprecated' ? null : { doc: existing, created: false };
  }
  ensureSafeDir(root, ontCfg.dir);
  const markdown = renderCleanActiveOntologyMarkdown(derived);
  writeFileAtomic(safeTarget.absPath, markdown);
  return { doc: parseOntologyMarkdown(derived.id, safeTarget.relPath, markdown).document, created: true };
}

/** Safely upserts deduplicated invariants and FIFO-capped playbook entries into `<ontologyDir>/<domainId>.md`. */
export function upsertOntologyEntries(params: {
  repoRoot: string; domainId: string; invariants?: readonly OntologyInvariant[]; playbook?: readonly OntologyPlaybookEntry[]; config?: OntologyConfig;
}): { filePath: string; addedInvariants: number; addedPlaybook: number; evictedPlaybook: number; changed: boolean } {
  const { root, cfg, relPath, absPath } = resolveSafeOntologyFile(params.repoRoot, params.domainId, params.config, true);
  const raw = fs.readFileSync(absPath, 'utf8');
  const eol = /\r\n/.test(raw) ? '\r\n' : '\n';
  let lines = raw.split(/\r?\n/);

  const usedInvIds = new Set<string>();
  const existingRules = new Set<string>();
  for (const doc of loadOntologyCatalog({ repoRoot: root, ...(params.config ? { config: params.config } : {}) })) {
    for (const inv of doc.invariants) {
      usedInvIds.add(inv.id);
      if (doc.id === params.domainId) existingRules.add(normalizeRuleKey(inv.rule));
    }
  }

  let addedInvariants = 0;
  const invSpan = scanOntologySection(lines, params.domainId, relPath, 'invariants');
  let invCount = invSpan?.bullets.length ?? 0;
  const invAppends: string[] = [];
  for (const inv of params.invariants ?? []) {
    if (cfg.maxInvariantsPerDomain > 0 && invCount >= cfg.maxInvariantsPerDomain) break;
    const invId = inv.id.trim();
    const rule = sanitizeOntologySingleLine(inv.rule);
    if (!SAFE_INVARIANT_ID_RE.test(invId) || !rule) continue;
    const normRule = normalizeRuleKey(rule);
    if (usedInvIds.has(invId) || existingRules.has(normRule)) continue;
    usedInvIds.add(invId);
    existingRules.add(normRule);
    invCount += 1;
    addedInvariants += 1;
    invAppends.push(`- [${inv.blocking ? 'blocking' : 'advisory'}] \`${invId}\` | ${rule}`);
  }
  if (invAppends.length > 0) {
    lines = applySectionEdits(lines, invSpan, 'Invariants', { appends: invAppends });
  }

  let addedPlaybook = 0, evictedPlaybook = 0;
  const pbIncoming = params.playbook ?? [];
  if (pbIncoming.length > 0) {
    const pbSpan = scanOntologySection(lines, params.domainId, relPath, 'playbook');
    const slots: Array<{ lineIndex: number; entry: OntologyPlaybookEntry; appendIdx?: number }> = (pbSpan?.bullets ?? [])
      .filter((b) => b.playbook !== undefined)
      .map((b) => ({ lineIndex: b.lineIndex, entry: { ...b.playbook! } }));
    const removals = new Set<number>();
    const replacements = new Map<number, string>();
    const pbAppends: string[] = [];
    const fmtPb = (e: OntologyPlaybookEntry): string => `- [${e.kind}] \`${e.ref}\` | ${e.summary}`;

    for (const rawEntry of pbIncoming) {
      if (rawEntry.kind !== 'WORKED' && rawEntry.kind !== 'DEAD_END') continue;
      const ref = sanitizeOntologyRef(rawEntry.ref);
      const summary = sanitizeOntologySingleLine(rawEntry.summary);
      if (!ref || !summary) continue;
      const existingIdx = slots.findIndex((s) => s.entry.kind === rawEntry.kind && s.entry.ref === ref);
      if (existingIdx >= 0) {
        const slot = slots[existingIdx]!;
        if (slot.entry.summary !== summary) {
          slot.entry.summary = summary;
          const formatted = fmtPb(slot.entry);
          if (slot.lineIndex >= 0) replacements.set(slot.lineIndex, formatted);
          else if (slot.appendIdx !== undefined) pbAppends[slot.appendIdx] = formatted;
        }
        continue;
      }
      const cleanEntry: OntologyPlaybookEntry = { kind: rawEntry.kind, ref, summary };
      const appendIdx = pbAppends.length;
      pbAppends.push(fmtPb(cleanEntry));
      slots.push({ lineIndex: -1, entry: cleanEntry, appendIdx });
      addedPlaybook += 1;
      if (cfg.maxPlaybookEntries > 0) {
        while (slots.length > cfg.maxPlaybookEntries) {
          const evicted = slots.shift()!;
          if (evicted.lineIndex >= 0) removals.add(evicted.lineIndex);
          else if (evicted.appendIdx !== undefined) pbAppends[evicted.appendIdx] = '';
          evictedPlaybook += 1;
        }
      }
    }
    const finalAppends = pbAppends.filter(Boolean);
    if (removals.size > 0 || replacements.size > 0 || finalAppends.length > 0) {
      lines = applySectionEdits(lines, pbSpan, 'Playbook', { removals, replacements, appends: finalAppends });
    }
  }

  const nextContent = lines.join(eol);
  if (nextContent === raw) {
    return { filePath: relPath, addedInvariants: 0, addedPlaybook: 0, evictedPlaybook: 0, changed: false };
  }
  writeFileAtomic(absPath, nextContent);
  return { filePath: relPath, addedInvariants, addedPlaybook, evictedPlaybook, changed: true };
}

/** Symlink-safe atomic removal of matching playbook entries from `<ontologyDir>/<domainId>.md`. */
export function removeOntologyPlaybookEntry(params: {
  repoRoot: string;
  domainId: string;
  ref: string;
  kind?: OntologyPlaybookKind;
  config?: OntologyConfig;
}): { filePath: string; removed: number; changed: boolean } {
  const { relPath, absPath } = resolveSafeOntologyFile(params.repoRoot, params.domainId, params.config, true);
  const cleanRef = sanitizeOntologyRef(params.ref);
  if (!cleanRef) throw new Error('Playbook ref must be non-empty.');
  if (params.kind !== undefined && params.kind !== 'WORKED' && params.kind !== 'DEAD_END') {
    throw new Error(`Invalid playbook kind "${String(params.kind)}": expected WORKED or DEAD_END.`);
  }

  const raw = fs.readFileSync(absPath, 'utf8');
  const eol = /\r\n/.test(raw) ? '\r\n' : '\n';
  const lines = raw.split(/\r?\n/);
  const span = scanOntologySection(lines, params.domainId, relPath, 'playbook');
  const removals = new Set<number>();
  for (const b of span?.bullets ?? []) {
    if (b.playbook && b.playbook.ref === cleanRef && (params.kind === undefined || b.playbook.kind === params.kind)) {
      removals.add(b.lineIndex);
    }
  }
  if (!span || removals.size === 0) {
    return { filePath: relPath, removed: 0, changed: false };
  }

  const nextContent = applySectionEdits(lines, span, 'Playbook', { removals }).join(eol);
  if (nextContent === raw) {
    return { filePath: relPath, removed: 0, changed: false };
  }
  writeFileAtomic(absPath, nextContent);
  return { filePath: relPath, removed: removals.size, changed: true };
}

export interface LogicalOntologySubscopeView {
  parentId?: string;
  id: string;
  description: string;
}

export interface LogicalOntologyDomainView {
  id: string;
  title: string;
  responsibility: string;
  subscopes?: LogicalOntologySubscopeView[];
  publicContracts: Array<{ id: string; description: string }>;
  productInvariants: Array<{ id: string; rule: string; blocking: boolean }>;
}

// Overlap is useful for finding related documents, but cannot prove a write grant
// is contained in a domain. Fail closed for unrelated wildcard patterns.
export function containsSubscopeGlob(appliesTo: string, candidate: string): boolean {
  const domain = normalizeMatchPath(appliesTo), scope = normalizeMatchPath(candidate);
  if (domain === scope || domain === '**') return true;
  if (!/[*?]/.test(scope)) return compileGlobPlatform(domain).test(scope);
  if (domain.endsWith('/**') && scope.startsWith(domain.slice(0, -2))) return true;
  const child = scope.split('/'), parent = domain.split('/');
  if (child.some(p => p.includes('**') && p !== '**')) return false;
  const containsPart = (part: string, value: string) => {
    if (part === value) return true;
    if (value === '**') return false;
    if (!/[*?]/.test(value)) return compileGlobPlatform(part).test(value);
    const match = /^([^*?]*)\*([^*?]*)$/.exec(part);
    return !!match && value.startsWith(match[1]!) && value.endsWith(match[2]!);
  };
  // A directory wildcard may consume any number of interior segments, but
  // both fixed ends (e.g. src/ and *.ts) must still cover the child's ends.
  const recursive = parent.indexOf('**');
  if (recursive < 0) return parent.length === child.length && parent.every((p, i) => containsPart(p, child[i]!));
  const suffix = parent.slice(recursive + 1);
  if (child.length < recursive + Math.max(1, suffix.length)) return false;
  return parent.slice(0, recursive).every((p, i) => containsPart(p, child[i]!)) &&
    suffix.every((p, i) => containsPart(p, child[child.length - suffix.length + i]!));
}

export function collectDomainSubscopes(
  doc: OntologyDocument,
  subsystems?: readonly SubsystemConfig[],
  testsDir?: string,
): Array<LogicalOntologySubscopeView & { globs: string[] }> {
  const byId = new Map<string, LogicalOntologySubscopeView & { globs: string[] }>();
  const bounded = (globs: readonly string[]) => globs.filter(g => doc.appliesTo.some(d => containsSubscopeGlob(d, g)));
  const scopes = doc.subscopes ?? [];
  const grants = new Map(scopes.map(s => [s.id, new Set(bounded(s.globs))]));
  // Only propagate domain-bounded grants upward. Never widen an explicit
  // file list into a folder wildcard or inherit a parent's grants downward.
  for (const s of orderSubscopes(scopes).reachable.reverse()) {
    if (!s.parentId) continue;
    const parent = grants.get(s.parentId)!;
    for (const g of grants.get(s.id)!) parent.add(g);
  }
  for (const s of scopes) {
    byId.set(s.id, { id: s.id, description: s.description, globs: [...grants.get(s.id)!], ...(s.parentId ? { parentId: s.parentId } : {}) });
  }
  if (subsystems?.length && doc.appliesTo.length > 0) {
    for (const sub of subsystems) {
      if (!sub.id || !SAFE_SLUG_PATTERN.test(sub.id) || byId.has(sub.id)) continue;
      if (!sub.globs?.length) continue;
      const boundedGlobs = bounded(sub.globs);
      if (boundedGlobs.length > 0) {
        byId.set(sub.id, {
          id: sub.id,
          description: sub.label?.trim() || sub.id,
          globs: boundedGlobs,
        });
      }
    }
  }
  // Offer the configured test tree separately. Never append it to production grants.
  const dir = testsDir?.replaceAll('\\', '/').replace(/\/+$/, '');
  if (dir && dir.split('/').every(p => /^[\p{L}\p{N}_.-]+$/u.test(p) && p !== '.' && p !== '..')
      && byId.size && !byId.has('project-tests')) {
    const glob = dir + '/**';
    const covered = [...byId.values()].some(s => s.globs.some(g =>
      containsSubscopeGlob(g, glob)));
    if (!covered && bounded([glob]).length) {
      byId.set('project-tests', { id: 'project-tests', description: 'Project unit tests. Select alongside implementation scopes when adding or changing tests.', globs: [glob] });
    }
  }
  return [...byId.values()].filter(s => s.globs.length > 0);
}

/** Projects strictly the logical (implementation-blind) ontology layer for the Orchestrator (O). */
export function projectLogicalOntologyForOrchestrator(params: {
  repoRoot: string;
  config?: OntologyConfig;
  testsDir?: string;
  subsystems?: readonly SubsystemConfig[];
}): { domains: LogicalOntologyDomainView[]; logicalHash: string } {
  const root = normalizeWinPath(params.repoRoot);
  const activeDocs = loadOntologyCatalog({
    repoRoot: root,
    ...(params.config ? { config: params.config } : {}),
  }).filter((d) => d.status === 'active');

  const domains: LogicalOntologyDomainView[] = activeDocs.map((d) => {
    const subscopes = collectDomainSubscopes(d, params.subsystems, params.testsDir)
      .map(({ globs: _globs, ...logical }) => logical);
    return {
      id: d.id,
      title: d.title,
      responsibility: d.responsibility ?? '',
      ...(subscopes.length > 0 ? { subscopes } : {}),
      publicContracts: (d.publicContracts ?? []).map((c) => ({ id: c.id, description: c.description })),
      productInvariants: (d.productInvariants ?? []).map((i) => ({ id: i.id, rule: i.rule, blocking: i.blocking })),
    };
  });
  const logicalHash = crypto.createHash('sha256').update(JSON.stringify(domains), 'utf8').digest('hex');
  return { domains, logicalHash };
}

/** Maps logical ontology domain IDs (and optional logical subscope IDs) to physical WriteGuard-compatible glob patterns (O -> M -> A). */
export function resolvePhysicalScopeForDomains(params: {
  testsDir?: string;
  needsUnitTestChanges?: boolean;
  repoRoot: string;
  domainIds: readonly string[];
  subscopeIds?: readonly string[];
  fullDomainReason?: string;
  /** Keep an active revision's exact grants only while still available. */
  preserveGlobs?: readonly string[];
  config?: OntologyConfig;
  subsystems?: readonly SubsystemConfig[];
}): {
  domainIds: string[];
  allowedGlobs: string[];
  unknownDomains: string[];
  emptyScopeDomains: string[];
  unknownSubscopes?: string[];
  ontologyHash: string;
} {
  const root = normalizeWinPath(params.repoRoot);
  const activeById = new Map(
    loadOntologyCatalog({ repoRoot: root, ...(params.config ? { config: params.config } : {}) })
      .filter((d) => d.status === 'active')
      .map((d) => [d.id, d]),
  );
  const uniqueIds = [...new Set(params.domainIds.map((id) => id.trim()).filter(Boolean))];
  const uniqueSubscopeIds = [...new Set((params.subscopeIds ?? []).map((id) => id.trim()).filter(Boolean))];
  const matchedDocs: OntologyDocument[] = [];
  const unknownDomains: string[] = [];
  const emptyScopeDomains: string[] = [];
  const globSet = new Set<string>();
  const availableSubscopes = new Map<string, Set<string>>();

  for (const id of uniqueIds) {
    const doc = activeById.get(id);
    if (!doc) {
      unknownDomains.push(id);
      continue;
    }
    if (doc.appliesTo.length === 0) {
      emptyScopeDomains.push(id);
      continue;
    }
    matchedDocs.push(doc);
    if (uniqueSubscopeIds.length > 0 || params.preserveGlobs) {
      for (const s of collectDomainSubscopes(doc, params.subsystems, params.testsDir)) {
        const grants = availableSubscopes.get(s.id) ?? new Set<string>();
        for (const g of s.globs) grants.add(g);
        availableSubscopes.set(s.id, grants);
      }
    }
    if (uniqueSubscopeIds.length === 0) {
      for (const g of doc.appliesTo) globSet.add(g);
    }
  }

  let unknownSubscopes: string[] | undefined;
  if (uniqueSubscopeIds.length > 0) {
    const missing: string[] = [];
    for (const sid of uniqueSubscopeIds) {
      const resolved = SAFE_SLUG_PATTERN.test(sid) ? availableSubscopes.get(sid) : undefined;
      if (!resolved) {
        missing.push(sid);
        continue;
      }
      for (const g of resolved) globSet.add(g);
    }
    if (missing.length > 0) unknownSubscopes = missing;
  } else if (params.preserveGlobs && !unknownDomains.length && !emptyScopeDomains.length) {
    for (const grants of availableSubscopes.values()) for (const g of grants) globSet.add(g);
    if (!params.preserveGlobs.length || params.preserveGlobs.some(g => !globSet.has(g))) {
      throw new Error('Previous WorkOrder scope is no longer available. Select current logical subscopes before revising.');
    }
    globSet.clear();
    for (const g of params.preserveGlobs) globSet.add(g);
  }

  if (params.fullDomainReason !== undefined && !params.preserveGlobs && !unknownSubscopes &&
      !unknownDomains.length && !emptyScopeDomains.length && !params.fullDomainReason.trim()) {
    const covers = (grants: string[], domain: string[]) =>
      domain.every(g => grants.some(scope => containsSubscopeGlob(scope, g)));
    const selected = [...globSet];
    for (const doc of matchedDocs) {
      if (!covers(selected, doc.appliesTo)) continue;
      const candidates = collectDomainSubscopes(doc, params.subsystems, params.testsDir).filter(s => !covers(s.globs, doc.appliesTo));
      if (candidates.length) {
        throw new Error('Select narrower subscopeIds for ' + doc.id + ' including relevant tests, or provide fullDomainReason explaining why the entire domain is necessary.' +
          ' Read coord_get_state(' + JSON.stringify({ section: 'domains', domainId: doc.id }) + '). Candidate IDs: ' +
          candidates.slice(0, 24).map(s => s.id).join(', ') + (candidates.length > 24 ? ', ...' : ''));
      }
    }
  }

  if (params.needsUnitTestChanges && !unknownSubscopes && !unknownDomains.length && !emptyScopeDomains.length) {
    const tests = availableSubscopes.get('project-tests');
    const testGlob = params.testsDir?.replaceAll('\\', '/').replace(/\/+$/, '') + '/**';
    if (tests?.has(testGlob) && ![...globSet].some(g => containsSubscopeGlob(testGlob, g) || containsSubscopeGlob(g, testGlob))) {
      throw new Error('Unit test changes require test access. Reissue the same task with its implementation subscopeIds plus "project-tests". Keep dependencies unchanged.');
    }
  }
  return {
    domainIds: uniqueIds,
    allowedGlobs: [...globSet],
    unknownDomains,
    emptyScopeDomains,
    ...(unknownSubscopes ? { unknownSubscopes } : {}),
    ontologyHash: computeResolvedOntologyHash(matchedDocs, []),
  };
}

/** Reverse-maps physical repo-relative paths into logical domain IDs without leaking paths to O (A -> M -> O). */
export function mapPhysicalPathsToDomains(params: {
  repoRoot: string;
  paths: readonly string[];
  config?: OntologyConfig;
  projectPaths?: ResolvedProjectPaths;
}): { domainIds: string[]; unmappedCount: number; touchesGovernance: boolean } {
  const root = normalizeWinPath(params.repoRoot);
  const projectPaths = params.projectPaths ?? resolveProjectPaths(root);
  const activeDocs = loadOntologyCatalog({
    repoRoot: root,
    ...(params.config ? { config: params.config } : {}),
  }).filter((d) => d.status === 'active');

  const domainIdSet = new Set<string>();
  let unmappedCount = 0;
  let touchesGovernance = false;

  for (const raw of params.paths) {
    const norm = raw.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
    if (!norm) continue;
    if (isTier3ProtectedPath(norm, projectPaths)) touchesGovernance = true;
    let matchedAny = false;
    for (const doc of activeDocs) {
      if (doc.appliesTo.some((g) => doesPathOrGlobMatchGlob(norm, g))) {
        domainIdSet.add(doc.id);
        matchedAny = true;
      }
    }
    if (!matchedAny) unmappedCount += 1;
  }

  return {
    domainIds: [...domainIdSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    unmappedCount,
    touchesGovernance,
  };
}
