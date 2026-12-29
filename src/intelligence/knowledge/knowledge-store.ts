import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { assertSafeRelPath, assertSafeSlug, isPlainObject, normalizeWinPath, SAFE_SLUG_PATTERN } from '../../config.js';
import { sanitizeTextForOrchestrator } from '../../governance/protocol/payload-filter.js';
import { withStateDb, type KnowledgeFtsRow, type StateDbHandle } from '../../infrastructure/database/state-db.js';
import { writeFileAtomic } from '../../infrastructure/database/state-snapshot.js';
import type {
  AuditFinding, KnowledgeAuditIssue, KnowledgeAuditResult, KnowledgeCard, KnowledgeCardAudience, KnowledgeCardEvaluation, KnowledgeCardKind,
  KnowledgeCardStatus, KnowledgeFreshness, KnowledgeSearchHit, KnowledgeSearchQuery, KnowledgeSearchResult, KnowledgeStaleAnchor, TrialRecord,
} from '../../types.js';

export const DEFAULT_KNOWLEDGE_DIR = 'docs/knowledge';
export const DEFAULT_MAX_KNOWLEDGE_BODY_CHARS = 1200;
export const DEFAULT_KNOWLEDGE_PROMPT_MAX_CHARS = 3600;
export const DEFAULT_FORGE_KNOWLEDGE_MIN_SCORE = 30;
export const KNOWLEDGE_INDEX_CACHE_KEY = 'knowledge_index:v1';
export const VALID_KNOWLEDGE_KINDS: readonly KnowledgeCardKind[] = ['decision', 'architecture', 'pitfall', 'convention', 'runbook'];
export const VALID_KNOWLEDGE_STATUSES: readonly KnowledgeCardStatus[] = ['active', 'deprecated'];

const VALID_KIND_SET = new Set<string>(VALID_KNOWLEDGE_KINDS);
const VALID_STATUS_SET = new Set<string>(VALID_KNOWLEDGE_STATUSES);
const SHA1_HEX_PATTERN = /^[0-9a-f]{40}$/i;
const CJK_RUN_PATTERN = /[\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uAC00-\uD7AF]+/g;
export const KNOWLEDGE_INDEX_SCHEMA_VERSION = 'crucible-knowledge-index-v2';
const KNOWLEDGE_QUERY_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'onto', 'over', 'under', 'only', 'also',
  'when', 'then', 'than', 'have', 'has', 'had', 'are', 'was', 'were', 'been', 'will', 'must', 'should',
  'could', 'would', 'not', 'but', 'all', 'any', 'can', 'may', 'its', 'our', 'your', 'use', 'using',
  'used', 'via', 'per', 'of', 'to', 'in', 'on', 'at', 'by', 'as', 'is', 'be', 'or', 'if', 'it', 'an',
  'no', 'so', 'do', 'up', 'vs',
]);

interface IndexedKnowledgeEntry {
  card: KnowledgeCard;
  titleTokens: string[];
  bodyTokens: string[];
  tagTokens: string[];
  anchorTokens: string[];
}
interface SerializedKnowledgeIndex {
  schemaVersion: typeof KNOWLEDGE_INDEX_SCHEMA_VERSION;
  knowledgeDir: string;
  fingerprint: string;
  updatedAt: string;
  entries: IndexedKnowledgeEntry[];
}
interface ScannedCardFile { id: string; relPath: string; blobSha: string; markdown: string; }

const cmpPath = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
const hasOwn = (obj: object, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key);
const resolveKnowledgeDirRel = (knowledgeDir?: string): string => assertSafeRelPath(knowledgeDir ?? DEFAULT_KNOWLEDGE_DIR, 'knowledge dir');
const getCardRelPath = (knowledgeDirRel: string, id: string): string => `${knowledgeDirRel}/${id}.md`;

function assertContainedRealpath(rootAbs: string, targetAbs: string, label: string): void {
  const rootReal = cmpPath(fs.realpathSync(rootAbs)), targetReal = cmpPath(fs.realpathSync(targetAbs));
  const prefix = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
  if (targetReal !== rootReal && !targetReal.startsWith(prefix)) throw new Error(`${label} escapes repository root.`);
}

function uniqNormList(items?: readonly string[]): string[] {
  if (!items) return [];
  const seen = new Set<string>(), out: string[] = [];
  for (const raw of items) {
    const t = raw.trim();
    if (t && !seen.has(t)) { seen.add(t); out.push(t); }
  }
  return out;
}

/** Computes canonical Git blob SHA-1 digest (`sha1("blob " + byteLength + "\0" + bytes)`). */
export function computeGitBlobSha(bytes: Buffer | string): string {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, 'utf8');
  return crypto.createHash('sha1').update(`blob ${buf.byteLength}\0`, 'utf8').update(buf).digest('hex');
}

/** Computes Git blob SHA-1 for a repo-relative regular file, rejecting traversal and escaping symlinks. */
export function computeFileGitBlobSha(repoRoot: string, relPath: string): string | null {
  const safeRel = assertSafeRelPath(relPath, 'anchor path');
  const root = normalizeWinPath(repoRoot), absPath = path.resolve(root, ...safeRel.split('/'));
  try { fs.lstatSync(absPath); } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }
  assertContainedRealpath(root, absPath, `Anchor path "${safeRel}"`);
  try {
    const st = fs.statSync(absPath);
    return st.isFile() ? computeGitBlobSha(fs.readFileSync(absPath)) : null;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }
}

/** Deterministically extracts lowercase ASCII (camelCase/snake_case/kebab) tokens and CJK 2-grams. */
export function tokenizeKnowledgeText(text: string): string[] {
  const tokens = new Set<string>();
  for (const word of text.match(/[A-Za-z0-9]+/g) ?? []) {
    const lowerWord = word.toLowerCase();
    if (lowerWord.length >= 2) tokens.add(lowerWord);
    const parts = word.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').toLowerCase().split(/\s+/);
    for (const part of parts) { if (part.length >= 2) tokens.add(part); }
  }
  for (const run of text.match(CJK_RUN_PATTERN) ?? []) {
    const chars = Array.from(run);
    if (chars.length === 1) tokens.add(chars[0]!);
    else for (let i = 0; i < chars.length - 1; i += 1) tokens.add(`${chars[i]!}${chars[i + 1]!}`);
  }
  return [...tokens].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Renders a knowledge card into canonical Git-tracked Markdown. */
export function renderKnowledgeCardMarkdown(card: Omit<KnowledgeCard, 'relPath' | 'bodyChars'>): string {
  const title = card.title.replace(/[\r\n]+/g, ' ').trim();
  const body = card.body.replace(/\r\n?/g, '\n').trim();
  const tags = uniqNormList(card.tags), anchors = uniqNormList(card.anchors);
  const lines: string[] = [`# ${title}`, '', `- **Kind:** ${card.kind}`, `- **Status:** ${card.status}`];
  if (card.audience) lines.push(`- **Audience:** ${card.audience}`);
  if (card.feature) lines.push(`- **Feature:** ${card.feature}`);
  if (card.subsystem) lines.push(`- **Subsystem:** ${card.subsystem}`);
  if (tags.length > 0) lines.push(`- **Tags:** ${tags.join(', ')}`);
  if (anchors.length > 0) lines.push(`- **Anchors:** ${anchors.map((a) => `\`${a}\``).join(', ')}`);

  const blobEntries: string[] = [], seenKeys = new Set<string>();
  for (const a of [...anchors, ...Object.keys(card.anchorBlobs).sort()]) {
    if (!seenKeys.has(a) && hasOwn(card.anchorBlobs, a) && card.anchorBlobs[a]) {
      blobEntries.push(`${a}=${card.anchorBlobs[a]}`);
      seenKeys.add(a);
    }
  }
  if (blobEntries.length > 0) lines.push(`- **Anchor Blobs:** ${blobEntries.join(', ')}`);
  lines.push(`- **Updated:** ${card.updatedAt}`, '', body);
  return `${lines.join('\n')}\n`;
}

/** Parses canonical knowledge card Markdown without throwing on validation defects. */
export function parseKnowledgeCardMarkdown(params: { id: string; relPath: string; markdown: string }): { card: KnowledgeCard; errors: string[] } {
  const { id, relPath } = params;
  const lines = params.markdown.replace(/\r\n?/g, '\n').split('\n'), errors: string[] = [];
  let i = 0;
  while (i < lines.length && !lines[i]!.trim()) i += 1;

  let title = '';
  const firstLine = lines[i]?.trim() ?? '';
  if (firstLine.startsWith('# ')) { title = firstLine.slice(2).trim(); i += 1; }
  else errors.push('Missing top-level "# <Title>" heading.');
  if (!title) errors.push('Card title must be non-empty.');

  while (i < lines.length && !lines[i]!.trim()) i += 1;
  const meta = new Map<string, string>();
  const metaPattern = /^- \*\*([^*:]+):\*\*\s*(.*)$/;
  let seenMeta = false;
  for (; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line.trim()) { if (seenMeta) { i += 1; break; } continue; }
    const match = metaPattern.exec(line);
    if (!match) break;
    seenMeta = true;
    meta.set(match[1]!.trim().toLowerCase(), match[2]!.trim());
  }

  const body = lines.slice(i).join('\n').trim();
  if (!body) errors.push('Card body must be non-empty.');

  const rawKind = meta.get('kind') ?? '';
  if (!VALID_KIND_SET.has(rawKind)) errors.push(`Invalid or missing Kind "${rawKind}". Expected one of: ${VALID_KNOWLEDGE_KINDS.join(', ')}.`);
  const kind = (VALID_KIND_SET.has(rawKind) ? rawKind : 'decision') as KnowledgeCardKind;

  const rawStatus = meta.get('status') ?? '';
  if (!VALID_STATUS_SET.has(rawStatus)) errors.push(`Invalid or missing Status "${rawStatus}". Expected one of: ${VALID_KNOWLEDGE_STATUSES.join(', ')}.`);
  const status = (VALID_STATUS_SET.has(rawStatus) ? rawStatus : 'active') as KnowledgeCardStatus;

  const rawAudience = meta.get('audience')?.trim().toLowerCase();
  let audience: KnowledgeCardAudience | undefined;
  if (rawAudience !== undefined && rawAudience !== '') {
    if (rawAudience === 'orchestrator' || rawAudience === 'implementation') audience = rawAudience;
    else errors.push(`Invalid Audience "${rawAudience}". Expected one of: orchestrator, implementation.`);
  }

  const rawFeature = meta.get('feature')?.trim();
  if (rawFeature !== undefined && rawFeature !== '' && !SAFE_SLUG_PATTERN.test(rawFeature)) errors.push(`Invalid Feature slug "${rawFeature}".`);
  const feature = rawFeature && SAFE_SLUG_PATTERN.test(rawFeature) ? rawFeature : undefined;

  const rawSubsystem = meta.get('subsystem')?.trim();
  if (rawSubsystem !== undefined && rawSubsystem !== '' && !SAFE_SLUG_PATTERN.test(rawSubsystem)) errors.push(`Invalid Subsystem slug "${rawSubsystem}".`);
  const subsystem = rawSubsystem && SAFE_SLUG_PATTERN.test(rawSubsystem) ? rawSubsystem : undefined;

  const tags = meta.get('tags') ? uniqNormList(meta.get('tags')!.split(',')) : [];
  const anchors = meta.get('anchors')
    ? uniqNormList(meta.get('anchors')!.split(',').map((s) => s.trim().replace(/^`+|`+$/g, '')))
    : [];

  const anchorBlobs: Record<string, string> = {};
  for (const part of (meta.get('anchor blobs') ?? '').split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.lastIndexOf('=');
    if (eq <= 0) { errors.push(`Malformed Anchor Blobs entry "${trimmed}".`); continue; }
    const anchorPath = trimmed.slice(0, eq).trim().replace(/^`+|`+$/g, ''), sha = trimmed.slice(eq + 1).trim().toLowerCase();
    if (!SHA1_HEX_PATTERN.test(sha)) { errors.push(`Invalid blob SHA-1 "${sha}" for anchor "${anchorPath}".`); continue; }
    anchorBlobs[anchorPath] = sha;
  }

  const updatedAt = meta.get('updated') ?? '';
  if (!updatedAt || !Number.isFinite(Date.parse(updatedAt))) errors.push(`Invalid or missing Updated timestamp "${updatedAt}".`);

  const card: KnowledgeCard = {
    id, title, kind, status, ...(audience ? { audience } : {}), ...(feature ? { feature } : {}), ...(subsystem ? { subsystem } : {}),
    tags, anchors, anchorBlobs, updatedAt, body, relPath, bodyChars: body.length,
  };
  return { card, errors };
}

/** Evaluates live workspace freshness for a knowledge card using pure Node Git blob SHA-1. */
export function evaluateKnowledgeCardFreshness(repoRoot: string, card: KnowledgeCard): KnowledgeCardEvaluation {
  if (card.status === 'deprecated') return { card, freshness: 'deprecated', staleAnchors: [] };
  if (card.anchors.length === 0) return { card, freshness: 'unanchored', staleAnchors: [] };
  const staleAnchors: KnowledgeStaleAnchor[] = [];
  for (const anchor of card.anchors) {
    const expectedBlob = hasOwn(card.anchorBlobs, anchor) ? (card.anchorBlobs[anchor] ?? null) : null;
    let actualBlob: string | null = null;
    try { actualBlob = computeFileGitBlobSha(repoRoot, anchor); } catch { actualBlob = null; }
    if (actualBlob === null) staleAnchors.push({ path: anchor, expectedBlob, actualBlob: null, reason: 'missing' });
    else if (expectedBlob === null) staleAnchors.push({ path: anchor, expectedBlob: null, actualBlob, reason: 'untracked' });
    else if (actualBlob !== expectedBlob) staleAnchors.push({ path: anchor, expectedBlob, actualBlob, reason: 'modified' });
  }
  return { card, freshness: staleAnchors.length === 0 ? 'fresh' : 'stale', staleAnchors };
}

function computeFingerprint(knowledgeDirRel: string, files: readonly Pick<ScannedCardFile, 'relPath' | 'blobSha'>[]): string {
  const hash = crypto.createHash('sha256').update(`${knowledgeDirRel}\0`, 'utf8');
  for (const f of files) hash.update(`${f.relPath}=${f.blobSha}\0`, 'utf8');
  return hash.digest('hex');
}

function scanKnowledgeFiles(repoRoot: string, knowledgeDirRel: string): { files: ScannedCardFile[]; fingerprint: string } {
  const root = normalizeWinPath(repoRoot), dirAbs = path.resolve(root, ...knowledgeDirRel.split('/'));
  let dirEntries: string[];
  try {
    if (!fs.existsSync(dirAbs)) return { files: [], fingerprint: computeFingerprint(knowledgeDirRel, []) };
    assertContainedRealpath(root, dirAbs, `Knowledge dir "${knowledgeDirRel}"`);
    if (!fs.statSync(dirAbs).isDirectory()) return { files: [], fingerprint: computeFingerprint(knowledgeDirRel, []) };
    dirEntries = fs.readdirSync(dirAbs).filter((f) => f.toLowerCase().endsWith('.md')).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  } catch {
    return { files: [], fingerprint: computeFingerprint(knowledgeDirRel, []) };
  }
  const files: ScannedCardFile[] = [];
  for (const fileName of dirEntries) {
    const absPath = path.join(dirAbs, fileName), relPath = `${knowledgeDirRel}/${fileName}`;
    try {
      assertContainedRealpath(root, absPath, `Knowledge card "${relPath}"`);
      if (!fs.statSync(absPath).isFile()) continue;
      const raw = fs.readFileSync(absPath);
      files.push({ id: fileName.slice(0, -3), relPath, blobSha: computeGitBlobSha(raw), markdown: raw.toString('utf8') });
    } catch { /* skip unreadable or escaping file */ }
  }
  return { files, fingerprint: computeFingerprint(knowledgeDirRel, files) };
}

function extractAnchorStemTokens(anchors: readonly string[]): string[] {
  const parts: string[] = [];
  for (const raw of anchors) {
    const norm = raw.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
    if (!norm) continue;
    const base = path.posix.basename(norm);
    const ext = path.posix.extname(base);
    const stem = ext ? base.slice(0, -ext.length) : base;
    if (!stem) continue;
    if (stem.toLowerCase() === 'index' || stem.toLowerCase() === 'mod') {
      const dir = path.posix.dirname(norm);
      if (dir !== '.' && dir.includes('/')) {
        parts.push(path.posix.basename(dir));
        continue;
      }
    }
    parts.push(stem);
  }
  return tokenizeKnowledgeText(parts.join(' '));
}

function writeIndexCache(db: StateDbHandle, knowledgeDir: string, fingerprint: string, files: readonly ScannedCardFile[]): IndexedKnowledgeEntry[] {
  const entries: IndexedKnowledgeEntry[] = [];
  for (const f of files) {
    if (!SAFE_SLUG_PATTERN.test(f.id)) continue;
    const { card } = parseKnowledgeCardMarkdown({ id: f.id, relPath: f.relPath, markdown: f.markdown });
    entries.push({
      card,
      titleTokens: tokenizeKnowledgeText(card.title),
      bodyTokens: tokenizeKnowledgeText(card.body),
      tagTokens: tokenizeKnowledgeText(card.tags.join(' ')),
      anchorTokens: extractAnchorStemTokens(card.anchors),
    });
  }
  const updatedAt = new Date().toISOString();
  const payload: SerializedKnowledgeIndex = { schemaVersion: KNOWLEDGE_INDEX_SCHEMA_VERSION, knowledgeDir, fingerprint, updatedAt, entries };
  db.setCache(KNOWLEDGE_INDEX_CACHE_KEY, JSON.stringify(payload), updatedAt);
  return entries;
}

function parseCachedIndex(raw: string | null, knowledgeDirRel: string, fingerprint: string): IndexedKnowledgeEntry[] | null {
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as unknown;
    if (!isPlainObject(p) || p['schemaVersion'] !== KNOWLEDGE_INDEX_SCHEMA_VERSION) return null;
    if (p['knowledgeDir'] !== knowledgeDirRel || p['fingerprint'] !== fingerprint || !Array.isArray(p['entries'])) return null;
    return p['entries'] as IndexedKnowledgeEntry[];
  } catch { return null; }
}

/** Loads the SQLite-cached knowledge index if its fingerprint matches, or rebuilds it deterministically. */
export function loadOrBuildKnowledgeIndex(params: { repoRoot: string; knowledgeDir?: string }): { entries: IndexedKnowledgeEntry[]; fingerprint: string; cacheHit: boolean } {
  const root = normalizeWinPath(params.repoRoot), knowledgeDirRel = resolveKnowledgeDirRel(params.knowledgeDir);
  const { files, fingerprint } = scanKnowledgeFiles(root, knowledgeDirRel);
  return withStateDb(root, (db) => {
    const cached = parseCachedIndex(db.getCache(KNOWLEDGE_INDEX_CACHE_KEY), knowledgeDirRel, fingerprint);
    if (cached) return { entries: cached, fingerprint, cacheHit: true };
    return { entries: writeIndexCache(db, knowledgeDirRel, fingerprint, files), fingerprint, cacheHit: false };
  });
}

/** Force-rebuilds the SQLite knowledge index from `docs/knowledge/*.md`. */
export function rebuildKnowledgeIndex(params: { repoRoot: string; knowledgeDir?: string }): { totalIndexed: number; fingerprint: string; rebuilt: boolean } {
  const root = normalizeWinPath(params.repoRoot), knowledgeDirRel = resolveKnowledgeDirRel(params.knowledgeDir);
  const { files, fingerprint } = scanKnowledgeFiles(root, knowledgeDirRel);
  const entries = withStateDb(root, (db) => writeIndexCache(db, knowledgeDirRel, fingerprint, files));
  return { totalIndexed: entries.length, fingerprint, rebuilt: true };
}

/** Creates or updates a structured knowledge card with body cap and anchor SHA recording. */
export function saveKnowledgeCard(params: {
  repoRoot: string; id: string; title: string; kind: KnowledgeCardKind; status?: KnowledgeCardStatus; audience?: KnowledgeCardAudience;
  feature?: string; subsystem?: string; tags?: readonly string[]; anchors?: readonly string[];
  body: string; updatedAt?: string; force?: boolean; knowledgeDir?: string; maxBodyChars?: number;
}): KnowledgeCardEvaluation {
  const root = normalizeWinPath(params.repoRoot), id = assertSafeSlug(params.id, 'knowledge card id');
  const knowledgeDirRel = resolveKnowledgeDirRel(params.knowledgeDir), maxBodyChars = params.maxBodyChars ?? DEFAULT_MAX_KNOWLEDGE_BODY_CHARS;
  if (!VALID_KIND_SET.has(params.kind)) throw new Error(`Invalid knowledge card kind "${String(params.kind)}". Expected: ${VALID_KNOWLEDGE_KINDS.join(', ')}.`);
  const status: KnowledgeCardStatus = params.status ?? 'active';
  if (!VALID_STATUS_SET.has(status)) throw new Error(`Invalid knowledge card status "${String(status)}". Expected: ${VALID_KNOWLEDGE_STATUSES.join(', ')}.`);

  const title = params.title.replace(/[\r\n]+/g, ' ').trim();
  if (!title) throw new Error('Knowledge card title must be non-empty.');
  const body = params.body.replace(/\r\n?/g, '\n').trim();
  if (!body) throw new Error('Knowledge card body must be non-empty.');
  if (body.length > maxBodyChars) throw new Error(`Knowledge card body exceeds max length (${body.length} > ${maxBodyChars} chars).`);

  const feature = params.feature?.trim() ? assertSafeSlug(params.feature, 'feature') : undefined;
  const subsystem = params.subsystem?.trim() ? assertSafeSlug(params.subsystem, 'subsystem') : undefined;
  const tags = uniqNormList(params.tags);
  const anchors: string[] = [], seenAnchors = new Set<string>(), anchorBlobs: Record<string, string> = {};
  for (const rawAnchor of params.anchors ?? []) {
    const safeAnchor = assertSafeRelPath(rawAnchor, 'anchor path');
    if (seenAnchors.has(safeAnchor)) continue;
    seenAnchors.add(safeAnchor);
    const sha = computeFileGitBlobSha(root, safeAnchor);
    if (sha === null) throw new Error(`Anchor file does not exist or is not a regular file: "${safeAnchor}".`);
    anchors.push(safeAnchor);
    anchorBlobs[safeAnchor] = sha;
  }

  const updatedAt = params.updatedAt ?? new Date().toISOString();
  if (!Number.isFinite(Date.parse(updatedAt))) throw new Error(`Invalid updatedAt timestamp "${updatedAt}".`);
  const relPath = getCardRelPath(knowledgeDirRel, id), absPath = path.resolve(root, ...relPath.split('/'));
  if (fs.existsSync(absPath) && params.force !== true) throw new Error(`Knowledge card "${id}" already exists at ${relPath}. Pass --force to overwrite.`);

  const cardBase: Omit<KnowledgeCard, 'relPath' | 'bodyChars'> = {
    id, title, kind: params.kind, status, ...(params.audience ? { audience: params.audience } : {}), ...(feature ? { feature } : {}), ...(subsystem ? { subsystem } : {}),
    tags, anchors, anchorBlobs, updatedAt, body,
  };
  writeFileAtomic(absPath, renderKnowledgeCardMarkdown(cardBase));
  rebuildKnowledgeIndex({ repoRoot: root, knowledgeDir: knowledgeDirRel });
  return evaluateKnowledgeCardFreshness(root, { ...cardBase, relPath, bodyChars: body.length });
}

function matchesCardFilters(
  card: KnowledgeCard,
  f: {
    kinds?: readonly KnowledgeCardKind[];
    feature?: string;
    subsystem?: string;
    subsystems?: readonly string[];
    allowUnscopedSubsystem?: boolean;
    allowExactAnchorMatch?: boolean;
    tags?: readonly string[];
  },
  exactAnchorHit = false,
): string[] | null {
  if (f.kinds?.length && !f.kinds.includes(card.kind)) return null;
  if (f.feature && card.feature !== f.feature) return null;
  if (f.subsystem) {
    if (card.subsystem !== f.subsystem) return null;
  } else if (f.subsystems?.length) {
    const allowed = new Set(f.subsystems);
    const inSubsystem = card.subsystem !== undefined && allowed.has(card.subsystem);
    const unscopedAllowed = f.allowUnscopedSubsystem === true && !card.subsystem;
    const exactAllowed = f.allowExactAnchorMatch === true && exactAnchorHit;
    if (!inSubsystem && !unscopedAllowed && !exactAllowed) return null;
  }
  if (!f.tags?.length) return [];
  const wanted = new Set(f.tags.map((t) => t.toLowerCase()));
  const matched = card.tags.filter((t) => wanted.has(t.toLowerCase()));
  return matched.length > 0 ? matched : null;
}

/** Lists knowledge cards with live freshness evaluation and optional metadata filters. */
export function listKnowledgeCards(params: {
  repoRoot: string; knowledgeDir?: string; kinds?: readonly KnowledgeCardKind[];
  feature?: string; subsystem?: string; tags?: readonly string[]; staleOnly?: boolean; includeDeprecated?: boolean;
}): KnowledgeCardEvaluation[] {
  const root = normalizeWinPath(params.repoRoot);
  const { entries } = loadOrBuildKnowledgeIndex({ repoRoot: root, ...(params.knowledgeDir !== undefined ? { knowledgeDir: params.knowledgeDir } : {}) });
  const out: KnowledgeCardEvaluation[] = [];
  for (const { card } of entries) {
    if (!matchesCardFilters(card, params)) continue;
    if (!params.includeDeprecated && card.status === 'deprecated') continue;
    const evalRes = evaluateKnowledgeCardFreshness(root, card);
    if (params.staleOnly && evalRes.freshness !== 'stale') continue;
    out.push(evalRes);
  }
  return out.sort((a, b) => (a.card.id < b.card.id ? -1 : a.card.id > b.card.id ? 1 : 0));
}

function normalizeQueryPath(raw: string): string | null {
  try { return assertSafeRelPath(raw, 'query path'); } catch {
    return raw.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+|\/+$/g, '') || null;
  }
}

export function scoreAnchorPathMatch(anchor: string, queryPath: string): number {
  if (anchor === queryPath) return 100;
  const aDir = anchor.includes('/') ? anchor.slice(0, anchor.lastIndexOf('/')) : '';
  const qDir = queryPath.includes('/') ? queryPath.slice(0, queryPath.lastIndexOf('/')) : '';
  if (!aDir || !qDir) return 0;
  const aDeep = aDir.includes('/'), qDeep = qDir.includes('/');
  if (
    (aDeep && qDeep && aDir === qDir)
    || (qDeep && anchor.startsWith(`${qDir}/`))
    || (aDeep && queryPath.startsWith(`${aDir}/`))
  ) {
    return 40;
  }
  return 0;
}

/** Returns true for auto-generated knowledge cards frozen out of routine Forge prompt injection. */
export function isAutoKnowledgeCard(card: Pick<KnowledgeCard, 'id' | 'tags'>): boolean {
  return card.id.startsWith('auto-') || card.tags.some((t) => t.trim().toLowerCase() === 'auto');
}

/** Deterministic 0-LLM search across indexed knowledge cards with live freshness gating. */
export function searchKnowledgeCards(
  params: { repoRoot: string; knowledgeDir?: string; excludeAuto?: boolean } & KnowledgeSearchQuery,
): KnowledgeSearchResult & { skippedAuto?: number } {
  const root = normalizeWinPath(params.repoRoot);
  const { entries, cacheHit } = loadOrBuildKnowledgeIndex({ repoRoot: root, ...(params.knowledgeDir !== undefined ? { knowledgeDir: params.knowledgeDir } : {}) });
  const rawQueryTokens = params.query ? tokenizeKnowledgeText(params.query) : [];
  const filteredQueryTokens = rawQueryTokens.filter((t) => !KNOWLEDGE_QUERY_STOPWORDS.has(t));
  const queryTokens = filteredQueryTokens.length > 0 ? filteredQueryTokens : rawQueryTokens;
  const normPaths = uniqNormList((params.paths ?? []).map(normalizeQueryPath).filter((p): p is string => Boolean(p)));
  const normPathSet = new Set(normPaths);
  const minScore = params.minScore !== undefined && Number.isFinite(params.minScore) && params.minScore > 0 ? params.minScore : 0;
  const limit = params.limit !== undefined && params.limit > 0 ? Math.trunc(params.limit) : 5;

  let skippedStale = 0, skippedDeprecated = 0, skippedAuto = 0;
  const hits: KnowledgeSearchHit[] = [];

  for (const entry of entries) {
    const { card } = entry;
    const exactAnchorHit = normPathSet.size > 0 && card.anchors.some((a) => normPathSet.has(a));
    const filterMatchedTags = matchesCardFilters(card, params, exactAnchorHit);
    if (!filterMatchedTags) continue;

    if (card.status === 'deprecated' && params.includeDeprecated !== true) { skippedDeprecated += 1; continue; }
    if (params.excludeAuto === true && isAutoKnowledgeCard(card)) { skippedAuto += 1; continue; }

    const evalRes = evaluateKnowledgeCardFreshness(root, card);
    if (evalRes.freshness === 'deprecated' && params.includeDeprecated !== true) { skippedDeprecated += 1; continue; }
    if (evalRes.freshness === 'stale' && params.includeStale !== true) { skippedStale += 1; continue; }

    let score = 0;
    let dirMatchCredited = false;
    const matchedPathsSet = new Set<string>();
    for (const qPath of normPaths) {
      let bestPts = 0, bestAnchor: string | null = null;
      for (const anchor of card.anchors) {
        const pts = scoreAnchorPathMatch(anchor, qPath);
        if (pts > bestPts) { bestPts = pts; bestAnchor = anchor; }
      }
      if (bestPts > 0 && bestAnchor) {
        if (bestPts === 100) {
          score += 100;
        } else if (!dirMatchCredited) {
          score += bestPts;
          dirMatchCredited = true;
        }
        matchedPathsSet.add(bestAnchor);
      }
    }

    const titleSet = new Set(entry.titleTokens), bodySet = new Set(entry.bodyTokens);
    const tagTokSet = new Set(entry.tagTokens), anchorTokSet = new Set(entry.anchorTokens);
    const metaSet = new Set([...(card.feature ? tokenizeKnowledgeText(card.feature) : []), ...(card.subsystem ? tokenizeKnowledgeText(card.subsystem) : [])]);
    const matchedTerms: string[] = [], matchedQueryTags = new Set<string>(filterMatchedTags), hitFields = new Set<string>();

    for (const tok of queryTokens) {
      let matched = false;
      if (titleSet.has(tok)) { score += 14; matched = true; hitFields.add('title'); }
      if (tagTokSet.has(tok)) {
        score += 22; matched = true; hitFields.add('tags');
        for (const t of card.tags) { if (tokenizeKnowledgeText(t).includes(tok)) matchedQueryTags.add(t); }
      }
      if (metaSet.has(tok)) { score += 18; matched = true; hitFields.add('meta'); }
      if (anchorTokSet.has(tok)) { score += 10; matched = true; hitFields.add('anchors'); }
      if (bodySet.has(tok)) { score += 6; matched = true; hitFields.add('body'); }
      if (matched) matchedTerms.push(tok);
    }
    if (hitFields.size >= 2) score += 2 * (hitFields.size - 1);
    if (filterMatchedTags.length > 0) score += 25 * filterMatchedTags.length;
    if (params.feature && card.feature === params.feature) score += 20;
    if (params.subsystem && card.subsystem === params.subsystem) score += 20;

    if ((queryTokens.length > 0 || normPaths.length > 0) && matchedTerms.length === 0 && matchedPathsSet.size === 0) continue;
    if (score === 0) score = 1;
    if (evalRes.freshness === 'stale') score *= 0.5;
    else if (evalRes.freshness === 'deprecated') score *= 0.25;

    const roundedScore = Math.round(score * 100) / 100;
    if (minScore > 0 && roundedScore < minScore) continue;

    hits.push({
      card, freshness: evalRes.freshness, staleAnchors: evalRes.staleAnchors, score: roundedScore,
      matchedPaths: [...matchedPathsSet].sort(), matchedTerms, matchedTags: [...matchedQueryTags].sort(),
    });
  }

  hits.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.card.id < b.card.id ? -1 : a.card.id > b.card.id ? 1 : 0));
  return {
    hits: hits.slice(0, limit), totalIndexed: entries.length, skippedStale, skippedDeprecated,
    ...(params.excludeAuto === true ? { skippedAuto } : {}),
    cacheHit,
  };
}

/** Audits all markdown files in `docs/knowledge/` for schema, body ceiling, anchor safety, and staleness. */
export function auditKnowledgeStore(params: {
  repoRoot: string; knowledgeDir?: string; maxBodyChars?: number; strict?: boolean;
}): KnowledgeAuditResult {
  const root = normalizeWinPath(params.repoRoot), knowledgeDirRel = resolveKnowledgeDirRel(params.knowledgeDir);
  const maxBodyChars = params.maxBodyChars ?? DEFAULT_MAX_KNOWLEDGE_BODY_CHARS;
  const { files } = scanKnowledgeFiles(root, knowledgeDirRel);

  const errors: KnowledgeAuditIssue[] = [], warnings: KnowledgeAuditIssue[] = [], cards: KnowledgeCardEvaluation[] = [];
  let freshCount = 0, staleCount = 0, unanchoredCount = 0, deprecatedCount = 0;

  for (const f of files) {
    if (!SAFE_SLUG_PATTERN.test(f.id)) {
      errors.push({ severity: 'error', code: 'INVALID_CARD_ID', cardId: f.id, message: `Filename "${f.relPath}" is not a valid lowercase kebab-case slug.` });
    }
    const { card, errors: parseErrors } = parseKnowledgeCardMarkdown({ id: f.id, relPath: f.relPath, markdown: f.markdown });
    for (const msg of parseErrors) {
      errors.push({ severity: 'error', code: msg.toLowerCase().includes('missing') ? 'MISSING_METADATA' : 'PARSE_ERROR', cardId: f.id, message: msg });
    }
    if (card.bodyChars > maxBodyChars) {
      errors.push({ severity: 'error', code: 'BODY_TOO_LONG', cardId: f.id, message: `Body length ${card.bodyChars} exceeds ceiling of ${maxBodyChars} chars.` });
    }
    for (const anchor of card.anchors) {
      try {
        const safeRel = assertSafeRelPath(anchor, 'anchor path'), absAnchor = path.resolve(root, ...safeRel.split('/'));
        if (fs.existsSync(absAnchor)) assertContainedRealpath(root, absAnchor, `Anchor path "${safeRel}"`);
      } catch (err: unknown) {
        errors.push({ severity: 'error', code: 'INVALID_ANCHOR_PATH', cardId: f.id, message: err instanceof Error ? err.message : String(err) });
      }
    }

    const evalRes = evaluateKnowledgeCardFreshness(root, card);
    cards.push(evalRes);
    if (evalRes.freshness === 'fresh') freshCount += 1;
    else if (evalRes.freshness === 'stale') {
      staleCount += 1;
      warnings.push({ severity: 'warning', code: 'STALE_ANCHORS', cardId: f.id, message: `Stale anchor(s): ${evalRes.staleAnchors.map((s) => `${s.path} (${s.reason})`).join(', ')}` });
    } else if (evalRes.freshness === 'unanchored') unanchoredCount += 1;
    else if (evalRes.freshness === 'deprecated') deprecatedCount += 1;
  }

  return {
    totalCards: cards.length, freshCount, staleCount, unanchoredCount, deprecatedCount,
    passed: errors.length === 0 && (params.strict !== true || staleCount === 0), errors, warnings, cards,
  };
}

/** Recomputes anchor Git blob SHAs for an existing knowledge card and updates the index. */
export function refreshKnowledgeCardAnchors(params: {
  repoRoot: string; id: string; pruneMissing?: boolean; updatedAt?: string; knowledgeDir?: string;
}): KnowledgeCardEvaluation {
  const root = normalizeWinPath(params.repoRoot), id = assertSafeSlug(params.id, 'knowledge card id');
  const knowledgeDirRel = resolveKnowledgeDirRel(params.knowledgeDir), relPath = getCardRelPath(knowledgeDirRel, id);
  const absPath = path.resolve(root, ...relPath.split('/'));
  if (!fs.existsSync(absPath)) throw new Error(`Knowledge card "${id}" not found at ${relPath}.`);

  const { card, errors } = parseKnowledgeCardMarkdown({ id, relPath, markdown: fs.readFileSync(absPath, 'utf8') });
  if (errors.length > 0) throw new Error(`Cannot refresh invalid knowledge card "${id}": ${errors.join('; ')}`);

  const nextAnchors: string[] = [], nextBlobs: Record<string, string> = {};
  for (const rawAnchor of card.anchors) {
    const safeAnchor = assertSafeRelPath(rawAnchor, 'anchor path'), sha = computeFileGitBlobSha(root, safeAnchor);
    if (sha === null) {
      if (params.pruneMissing) continue;
      throw new Error(`Cannot refresh "${id}": anchor file missing "${safeAnchor}". Pass --prune-missing to drop missing anchors.`);
    }
    nextAnchors.push(safeAnchor);
    nextBlobs[safeAnchor] = sha;
  }
  const updatedAt = params.updatedAt ?? new Date().toISOString();
  if (!Number.isFinite(Date.parse(updatedAt))) throw new Error(`Invalid updatedAt timestamp "${updatedAt}".`);

  const updatedCard: KnowledgeCard = { ...card, anchors: nextAnchors, anchorBlobs: nextBlobs, updatedAt };
  writeFileAtomic(absPath, renderKnowledgeCardMarkdown(updatedCard));
  rebuildKnowledgeIndex({ repoRoot: root, knowledgeDir: knowledgeDirRel });
  return evaluateKnowledgeCardFreshness(root, updatedCard);
}

/** Marks an existing knowledge card as `deprecated` without requiring anchor files to exist on disk. */
export function deprecateKnowledgeCard(params: {
  repoRoot: string;
  id: string;
  updatedAt?: string;
  knowledgeDir?: string;
}): { deprecated: boolean; relPath?: string; card?: KnowledgeCard } {
  const root = normalizeWinPath(params.repoRoot);
  const id = assertSafeSlug(params.id, 'knowledge card id');
  const knowledgeDirRel = resolveKnowledgeDirRel(params.knowledgeDir);
  const relPath = getCardRelPath(knowledgeDirRel, id);
  const segs = relPath.split('/');

  let cur = root;
  for (let i = 0; i < segs.length; i += 1) {
    cur = path.join(cur, segs[i]!);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return { deprecated: false };
      throw err;
    }
    if (st.isSymbolicLink() || (i === segs.length - 1 ? !st.isFile() : !st.isDirectory())) {
      throw new Error(`Invalid or symlinked knowledge card path: ${relPath}`);
    }
  }
  const absPath = cur;
  assertContainedRealpath(root, absPath, `Knowledge card "${relPath}"`);

  const { card, errors } = parseKnowledgeCardMarkdown({ id, relPath, markdown: fs.readFileSync(absPath, 'utf8') });
  if (errors.length > 0 || card.status === 'deprecated') {
    return { deprecated: false, relPath, card };
  }

  const updatedAt = params.updatedAt ?? new Date().toISOString();
  if (!Number.isFinite(Date.parse(updatedAt))) {
    throw new Error(`Invalid updatedAt timestamp "${updatedAt}".`);
  }

  const updatedCard: KnowledgeCard = {
    ...card,
    status: 'deprecated',
    tags: uniqNormList([...card.tags, 'reverted']),
    updatedAt,
  };
  writeFileAtomic(absPath, renderKnowledgeCardMarkdown(updatedCard));
  rebuildKnowledgeIndex({ repoRoot: root, knowledgeDir: knowledgeDirRel });
  return { deprecated: true, relPath, card: updatedCard };
}

/** Formats matched knowledge hits into a bounded Markdown context block for prompt injection. */
export function formatKnowledgeContextBlock(hits: readonly KnowledgeSearchHit[], opts?: { maxChars?: number }): string {
  const maxChars = opts?.maxChars ?? DEFAULT_KNOWLEDGE_PROMPT_MAX_CHARS;
  if (hits.length === 0 || maxChars <= 0) return '';
  const header = '## Relevant Knowledge Cards\n';
  if (header.length >= maxChars) return header.slice(0, maxChars);

  const chunks: string[] = [header];
  let totalLen = header.length;
  for (const { card, freshness } of hits) {
    const badge = freshness === 'stale' ? ' [STALE]' : freshness === 'deprecated' ? ' [DEPRECATED]' : '';
    const meta = [`kind=${card.kind}`, ...(card.feature ? [`feature=${card.feature}`] : []), ...(card.subsystem ? [`subsystem=${card.subsystem}`] : []), ...(card.anchors.length ? [`anchors=${card.anchors.join(',')}`] : [])];
    const section = `\n### ${card.id}: ${card.title}${badge}\n- ${meta.join(' | ')}\n${card.body}\n`;
    if (totalLen + section.length <= maxChars) { chunks.push(section); totalLen += section.length; continue; }
    const remaining = maxChars - totalLen;
    if (remaining > 32) chunks.push(`${section.slice(0, remaining - 3)}...`);
    break;
  }
  return chunks.join('');
}

export function formatKnowledgeListCli(cards: readonly KnowledgeCardEvaluation[]): string {
  if (cards.length === 0) return 'No knowledge cards found.\n';
  const lines = [`Knowledge Cards (${cards.length}):`];
  for (const ev of cards) {
    const c = ev.card;
    const staleNote = ev.staleAnchors.length > 0 ? ` stale=[${ev.staleAnchors.map((s) => `${s.path}:${s.reason}`).join(',')}]` : '';
    lines.push(`- [${ev.freshness}] ${c.id} (${c.kind}/${c.status}) "${c.title}" anchors=${c.anchors.length}${c.tags.length ? ` tags=[${c.tags.join(',')}]` : ''}${staleNote}`);
  }
  return `${lines.join('\n')}\n`;
}

export function formatKnowledgeSearchCli(result: KnowledgeSearchResult): string {
  const summary = `Knowledge Search: ${result.hits.length} hit(s) | indexed=${result.totalIndexed} skippedStale=${result.skippedStale} skippedDeprecated=${result.skippedDeprecated} cacheHit=${result.cacheHit}`;
  if (result.hits.length === 0) return `${summary}\n(no matching cards)\n`;
  const lines = [summary];
  for (const h of result.hits) {
    const reasons = [...(h.matchedPaths.length ? [`paths=${h.matchedPaths.join(',')}`] : []), ...(h.matchedTerms.length ? [`terms=${h.matchedTerms.join(',')}`] : []), ...(h.matchedTags.length ? [`tags=${h.matchedTags.join(',')}`] : [])];
    lines.push(`- [${h.freshness}] ${h.card.id} (score=${h.score}, ${h.card.kind}): ${h.card.title}${reasons.length ? ` | ${reasons.join(' ')}` : ''}`);
  }
  return `${lines.join('\n')}\n`;
}

export function formatKnowledgeAuditCli(result: KnowledgeAuditResult): string {
  const lines = [`Knowledge Audit: ${result.passed ? 'PASS' : 'FAIL'} | total=${result.totalCards} fresh=${result.freshCount} stale=${result.staleCount} unanchored=${result.unanchoredCount} deprecated=${result.deprecatedCount}`];
  for (const e of result.errors) lines.push(`- [ERROR] ${e.code} (${e.cardId}): ${e.message}`);
  for (const w of result.warnings) lines.push(`- [WARN] ${w.code} (${w.cardId}): ${w.message}`);
  return `${lines.join('\n')}\n`;
}

export interface ForgeInjectedKnowledgeCard {
  id: string;
  freshness: KnowledgeFreshness;
  anchorOverlapCount: number;
  anchorCount: number;
  isAuto: boolean;
}

export interface ForgeKnowledgeContextBlock {
  markdown: string;
  cardIds: string[];
  injectedCards: ForgeInjectedKnowledgeCard[];
  hitCount: number;
  skippedStale: number;
  skippedDeprecated: number;
  skippedAuto: number;
  charCount: number;
  scopedSubsystems?: string[];
}

export interface ForgeKnowledgeLookupResult {
  block: ForgeKnowledgeContextBlock | null;
  skippedStale: number;
  skippedDeprecated: number;
  skippedAuto: number;
  targetPathCount: number;
}

const IGNORED_SPEC_META = new Set(['none', 'なし', '-']);

function extractSpecHeaderSubsystem(specContent: string): string | undefined {
  let inFence = false;
  for (const rawLine of specContent.replace(/\r\n?/g, '\n').split('\n')) {
    const trimmed = rawLine.trim();
    if (/^(?:```|~~~)/.test(trimmed)) { inFence = !inFence; continue; }
    if (inFence) continue;
    if (/^##\s+/.test(trimmed)) break;
    const mm = /^[-*]\s+\*\*Subsystem:\*\*\s*(.+)$/i.exec(trimmed);
    if (mm) {
      const val = mm[1]!.trim().replace(/^`+|`+$/g, '').trim();
      if (val && !IGNORED_SPEC_META.has(val.toLowerCase()) && SAFE_SLUG_PATTERN.test(val)) return val;
    }
  }
  return undefined;
}

function extractCompactSpecQuery(params: {
  specContent: string;
  specPath?: string;
  feature?: string;
}): string {
  const lines = params.specContent.replace(/\r\n?/g, '\n').split('\n');
  let inFence = false;
  let beforeFirstH2 = true;
  let title = '';
  const metaParts: string[] = [];
  const goalLines: string[] = [];
  const fallbackLines: string[] = [];
  let section: 'none' | 'goal' | 'fallback' = 'none';

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (/^(?:```|~~~)/.test(trimmed)) { inFence = !inFence; continue; }
    if (inFence) continue;

    if (trimmed.startsWith('# ') && !title) {
      title = trimmed.slice(2).trim().replace(/^(?:Specification|Spec):\s*/i, '').replace(/^`+|`+$/g, '').trim();
      continue;
    }
    const h2 = /^##\s+(.+)$/.exec(trimmed);
    if (h2) {
      beforeFirstH2 = false;
      const label = h2[1]!.trim().replace(/[:：]+\s*$/, '').toLowerCase();
      section = label === 'goal' ? 'goal' : (label === 'objective' || label === 'summary') ? 'fallback' : 'none';
      continue;
    }
    if (beforeFirstH2) {
      const mm = /^[-*]\s+\*\*([^*:]+):\*\*\s*(.+)$/.exec(trimmed);
      if (mm) {
        const key = mm[1]!.trim().toLowerCase();
        const val = mm[2]!.trim().replace(/^`+|`+$/g, '').trim();
        if (val && !IGNORED_SPEC_META.has(val.toLowerCase()) && (key === 'slug' || key === 'feature')) {
          metaParts.push(val);
        }
      }
      continue;
    }
    if (trimmed && !trimmed.startsWith('#')) {
      if (section === 'goal') goalLines.push(trimmed);
      else if (section === 'fallback') fallbackLines.push(trimmed);
    }
  }

  const chosenGoal = (goalLines.length > 0 ? goalLines : fallbackLines).join(' ').replace(/\s+/g, ' ').trim().slice(0, 600);
  const specStem = params.specPath ? path.basename(params.specPath, path.extname(params.specPath)) : '';
  return [title, ...metaParts, params.feature?.trim(), specStem, chosenGoal]
    .filter((s): s is string => Boolean(s))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 800);
}

export interface ForgeKnowledgeContextParams {
  repoRoot: string;
  specContent: string;
  specPath?: string;
  targetPaths?: readonly string[];
  feature?: string;
  subsystem?: string;
  subsystems?: readonly string[];
  minScore?: number;
  limit?: number;
  maxChars?: number;
  knowledgeDir?: string;
  includeAuto?: boolean;
}

/** Searches fresh/unanchored knowledge cards for an active Forge spec and returns both prompt block and telemetry counters. */
export function resolveForgeKnowledgeContext(params: ForgeKnowledgeContextParams): ForgeKnowledgeLookupResult {
  const query = extractCompactSpecQuery({
    specContent: params.specContent,
    ...(params.specPath !== undefined ? { specPath: params.specPath } : {}),
    ...(params.feature !== undefined ? { feature: params.feature } : {}),
  });
  const concretePaths = uniqNormList(
    (params.targetPaths ?? []).map((p) => p.trim()).filter((p) => Boolean(p) && !p.includes('*') && !p.includes('?')),
  );
  if (tokenizeKnowledgeText(query).length === 0 && concretePaths.length === 0) {
    return { block: null, skippedStale: 0, skippedDeprecated: 0, skippedAuto: 0, targetPathCount: 0 };
  }

  let scopedSubsystems = uniqNormList([
    ...(params.subsystems ?? []),
    ...(params.subsystem ? [params.subsystem] : []),
  ]);
  if (scopedSubsystems.length === 0) {
    const headerSub = extractSpecHeaderSubsystem(params.specContent);
    if (headerSub) scopedSubsystems = [headerSub];
  }

  const res = searchKnowledgeCards({
    repoRoot: params.repoRoot,
    ...(params.knowledgeDir !== undefined ? { knowledgeDir: params.knowledgeDir } : {}),
    ...(query ? { query } : {}),
    ...(concretePaths.length > 0 ? { paths: concretePaths } : {}),
    ...(scopedSubsystems.length > 0
      ? { subsystems: scopedSubsystems, allowUnscopedSubsystem: true, allowExactAnchorMatch: true }
      : {}),
    minScore: params.minScore ?? DEFAULT_FORGE_KNOWLEDGE_MIN_SCORE,
    includeStale: false,
    includeDeprecated: false,
    excludeAuto: params.includeAuto !== true,
    limit: params.limit ?? 5,
  });
  const skippedAuto = res.skippedAuto ?? 0;
  const emptyResult: ForgeKnowledgeLookupResult = {
    block: null,
    skippedStale: res.skippedStale,
    skippedDeprecated: res.skippedDeprecated,
    skippedAuto,
    targetPathCount: concretePaths.length,
  };
  if (res.hits.length === 0) return emptyResult;

  const maxChars = params.maxChars ?? DEFAULT_KNOWLEDGE_PROMPT_MAX_CHARS;
  const markdown = formatKnowledgeContextBlock(res.hits, { maxChars }).trimEnd();
  if (!markdown) return emptyResult;

  const renderedIds: string[] = [];
  for (const m of markdown.matchAll(/^### ([a-z0-9][a-z0-9-]*):/gm)) {
    const id = m[1]!;
    if (!renderedIds.includes(id)) renderedIds.push(id);
  }
  const cardIds = renderedIds.length > 0 ? renderedIds : res.hits.map((h) => h.card.id);
  const hitById = new Map(res.hits.map((h) => [h.card.id, h]));
  const injectedCards: ForgeInjectedKnowledgeCard[] = [];
  for (const id of cardIds) {
    const hit = hitById.get(id);
    if (!hit) continue;
    injectedCards.push({
      id: hit.card.id,
      freshness: hit.freshness,
      anchorOverlapCount: hit.matchedPaths.length,
      anchorCount: hit.card.anchors.length,
      isAuto: isAutoKnowledgeCard(hit.card),
    });
  }
  return {
    block: {
      markdown,
      cardIds,
      injectedCards,
      hitCount: cardIds.length,
      skippedStale: res.skippedStale,
      skippedDeprecated: res.skippedDeprecated,
      skippedAuto,
      charCount: markdown.length,
      ...(scopedSubsystems.length > 0 ? { scopedSubsystems } : {}),
    },
    skippedStale: res.skippedStale,
    skippedDeprecated: res.skippedDeprecated,
    skippedAuto,
    targetPathCount: concretePaths.length,
  };
}

/** Searches fresh/unanchored knowledge cards for an active Forge spec and formats a bounded prompt block. */
export function buildForgeKnowledgeContextBlock(params: ForgeKnowledgeContextParams): ForgeKnowledgeContextBlock | null {
  return resolveForgeKnowledgeContext(params).block;
}

function collectExistingAnchorFiles(
  repoRoot: string,
  changedFiles: readonly string[],
  maxAnchors = 8,
  excludeRelPath?: string,
): string[] {
  const anchorsSet = new Set<string>();
  const excludeCmp = excludeRelPath ? cmpPath(excludeRelPath) : null;
  for (const raw of changedFiles) {
    const cleaned = raw.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
    if (!cleaned) continue;
    try {
      const safeRel = assertSafeRelPath(cleaned, 'anchor path');
      if (excludeCmp && cmpPath(safeRel) === excludeCmp) continue;
      if (computeFileGitBlobSha(repoRoot, safeRel) !== null) anchorsSet.add(safeRel);
    } catch { /* skip unsafe or escaping changed-file paths */ }
  }
  return [...anchorsSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).slice(0, maxAnchors);
}

function truncateWithEllipsis(text: string, maxChars: number): string {
  const clean = text.replace(/\r\n?/g, ' ').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  return maxChars <= 3 ? clean.slice(0, maxChars) : `${clean.slice(0, maxChars - 3).trimEnd()}...`;
}

function extractSpecAcceptSummary(repoRoot: string, specRelPath?: string): {
  title?: string;
  goal?: string;
  feature?: string;
  subsystem?: string;
} {
  if (!specRelPath?.trim()) return {};
  try {
    const safeRel = assertSafeRelPath(specRelPath, 'spec path');
    const absPath = path.resolve(repoRoot, ...safeRel.split('/'));
    if (!fs.existsSync(absPath)) return {};
    assertContainedRealpath(repoRoot, absPath, `Spec path "${safeRel}"`);
    if (!fs.statSync(absPath).isFile()) return {};

    const lines = fs.readFileSync(absPath, 'utf8').replace(/\r\n?/g, '\n').split('\n');
    let inFence = false, beforeFirstH2 = true, title = '', feature: string | undefined, subsystem: string | undefined;
    let activeSection: 'none' | 'problem' | 'goals' = 'none';
    let problemDone = false, goalsDone = false;
    const problemLines: string[] = [], goalLines: string[] = [];

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (/^(?:```|~~~)/.test(trimmed)) { inFence = !inFence; continue; }
      if (inFence) continue;
      if (trimmed.startsWith('# ') && !title) {
        title = trimmed.slice(2).trim().replace(/^(?:Specification|Spec):\s*/i, '').replace(/^`+|`+$/g, '').trim();
        continue;
      }
      const h2 = /^##\s+(.+)$/.exec(trimmed);
      if (h2) {
        if (activeSection === 'problem' && problemLines.length > 0) problemDone = true;
        if (activeSection === 'goals' && goalLines.length > 0) goalsDone = true;
        beforeFirstH2 = false;
        const label = h2[1]!.trim().replace(/[:：]+\s*$/, '').toLowerCase();
        activeSection = (label === 'problem & motivation' || label === 'problem' || label === 'motivation')
          ? 'problem'
          : (label === 'goals' || label === 'goals & requirements' || label === 'goal' || label === 'objective' || label === 'summary')
            ? 'goals'
            : 'none';
        continue;
      }
      if (beforeFirstH2) {
        const mm = /^[-*]\s+\*\*(Feature|Subsystem):\*\*\s*(.+)$/i.exec(trimmed);
        if (mm) {
          const val = mm[2]!.trim().replace(/^`+|`+$/g, '').trim();
          if (val && SAFE_SLUG_PATTERN.test(val)) {
            if (mm[1]!.toLowerCase() === 'feature' && !feature) feature = val;
            else if (mm[1]!.toLowerCase() === 'subsystem' && !subsystem) subsystem = val;
          }
        }
        continue;
      }
      if (activeSection === 'none') continue;
      const done = activeSection === 'problem' ? problemDone : goalsDone;
      const buf = activeSection === 'problem' ? problemLines : goalLines;
      if (done) continue;
      if (!trimmed) {
        if (buf.length > 0) { if (activeSection === 'problem') problemDone = true; else goalsDone = true; }
        continue;
      }
      if (trimmed.startsWith('#')) {
        if (buf.length > 0) { if (activeSection === 'problem') problemDone = true; else goalsDone = true; }
        continue;
      }
      buf.push(trimmed);
    }
    const rawGoal = (problemLines.length > 0 ? problemLines : goalLines).join(' ').replace(/\s+/g, ' ').trim();
    return {
      ...(title ? { title } : {}),
      ...(rawGoal ? { goal: rawGoal } : {}),
      ...(feature ? { feature } : {}),
      ...(subsystem ? { subsystem } : {}),
    };
  } catch {
    return {};
  }
}

/** Saves a structured `pitfall` knowledge card from a discarded worktree, anchored only to existing repo files. */
export function saveDiscardPitfallCard(params: {
  repoRoot: string;
  slug: string;
  reason: string;
  changedFiles?: readonly string[];
  feature?: string;
  subsystem?: string;
  discardReportPath?: string;
  knowledgeDir?: string;
}): KnowledgeCardEvaluation {
  const root = normalizeWinPath(params.repoRoot);
  const slug = assertSafeSlug(params.slug, 'discard slug');
  const knowledgeDirRel = resolveKnowledgeDirRel(params.knowledgeDir);

  const baseId = `pitfall-${slug}`;
  let id = baseId;
  let suffix = 2;
  while (fs.existsSync(path.resolve(root, ...getCardRelPath(knowledgeDirRel, id).split('/')))) {
    id = `${baseId}-${suffix}`;
    suffix += 1;
  }

  const anchors = collectExistingAnchorFiles(root, params.changedFiles ?? [], 8);

  const cleanReason = params.reason.replace(/\r\n?/g, ' ').replace(/\s+/g, ' ').trim() || 'Discarded without detailed reason.';
  const suffixLines: string[] = [];
  if (params.discardReportPath?.trim()) suffixLines.push(`- **Discard Report:** \`${params.discardReportPath.trim()}\``);
  if (anchors.length > 0) suffixLines.push(`- **Affected Files:** ${anchors.map((a) => `\`${a}\``).join(', ')}`);
  const suffixBlock = suffixLines.length > 0 ? `\n${suffixLines.join('\n')}` : '';
  const reasonPrefix = '- **Discard Reason:** ';
  const maxReasonLen = DEFAULT_MAX_KNOWLEDGE_BODY_CHARS - reasonPrefix.length - suffixBlock.length;
  let body: string;
  if (maxReasonLen > 16) {
    const boundedReason = cleanReason.length <= maxReasonLen ? cleanReason : `${cleanReason.slice(0, maxReasonLen - 3)}...`;
    body = `${reasonPrefix}${boundedReason}${suffixBlock}`;
  } else {
    body = `${reasonPrefix}${cleanReason}${suffixBlock}`;
  }
  if (body.length > DEFAULT_MAX_KNOWLEDGE_BODY_CHARS) {
    body = `${body.slice(0, DEFAULT_MAX_KNOWLEDGE_BODY_CHARS - 3)}...`;
  }

  const feature = params.feature?.trim() && SAFE_SLUG_PATTERN.test(params.feature.trim()) ? params.feature.trim() : undefined;
  const subsystem = params.subsystem?.trim() && SAFE_SLUG_PATTERN.test(params.subsystem.trim()) ? params.subsystem.trim() : undefined;

  return saveKnowledgeCard({
    repoRoot: root,
    id,
    title: `Discard Pitfall: ${slug}`,
    kind: 'pitfall',
    status: 'active',
    ...(feature ? { feature } : {}),
    ...(subsystem ? { subsystem } : {}),
    tags: ['discard', 'pitfall', slug],
    anchors,
    body,
    ...(params.knowledgeDir !== undefined ? { knowledgeDir: params.knowledgeDir } : {}),
  });
}

/** Captures an active knowledge card (`auto-<slug>`) on high-signal accept events; returns `null` for trivial accepts. */
export function saveAcceptKnowledgeCard(params: {
  repoRoot: string;
  slug: string;
  specRelPath?: string;
  changedFiles: readonly string[];
  deliveredLines: number;
  verifyAttempts?: number;
  trial?: TrialRecord | null;
  feature?: string;
  subsystem?: string;
  knowledgeDir?: string;
}): KnowledgeCardEvaluation | null {
  const root = normalizeWinPath(params.repoRoot);
  const slug = assertSafeSlug(params.slug, 'accept slug');
  const knowledgeDirRel = resolveKnowledgeDirRel(params.knowledgeDir);
  const specSummary = extractSpecAcceptSummary(root, params.specRelPath);

  const rawFeature = params.feature?.trim() || specSummary.feature;
  const feature = rawFeature && SAFE_SLUG_PATTERN.test(rawFeature) ? rawFeature : undefined;
  const rawSubsystem = params.subsystem?.trim() || specSummary.subsystem;
  const subsystem = rawSubsystem && SAFE_SLUG_PATTERN.test(rawSubsystem) ? rawSubsystem : undefined;

  const deliveredLines = Number.isFinite(params.deliveredLines) ? params.deliveredLines : 0;
  const verifyAttempts = params.verifyAttempts ?? 0;
  const hasRework = verifyAttempts >= 2;
  const trial = params.trial ?? null;
  const hasBlindMultiRound = Boolean(trial && (trial.roundCount ?? 1) >= 2);

  const seenFindingKeys = new Set<string>();
  const highFindings: AuditFinding[] = [];
  const nonAcceptRecs: string[] = [];
  if (trial) {
    for (const ev of trial.evaluatorResults) {
      if (!ev.audit) continue;
      if (ev.audit.recommendation !== 'APPROVE') nonAcceptRecs.push(`${ev.evaluatorId}:${ev.audit.recommendation}`);
      for (const f of ev.audit.findings) {
        if (f.severity < 4) continue;
        const key = `${f.severity}|${f.filePath}|${f.summary}`;
        if (seenFindingKeys.has(key)) continue;
        seenFindingKeys.add(key);
        highFindings.push(f);
      }
    }
    highFindings.sort((a, b) => (
      b.severity !== a.severity ? b.severity - a.severity
        : a.filePath !== b.filePath ? (a.filePath < b.filePath ? -1 : 1)
          : (a.summary < b.summary ? -1 : a.summary > b.summary ? 1 : 0)
    ));
  }
  const hasBlindHighFindings = highFindings.length > 0;
  const hasBlindNonAccept = Boolean(trial && (trial.overallRecommendation !== 'APPROVE' || nonAcceptRecs.length > 0));
  const hasBlindSignal = hasBlindMultiRound || hasBlindHighFindings || hasBlindNonAccept;
  const hasSubstantiveFeature = Boolean(feature || subsystem) && deliveredLines >= 120;

  if (!hasRework && !hasBlindSignal && !hasSubstantiveFeature) return null;

  const id = `auto-${slug}`;
  const kind: KnowledgeCardKind = (hasRework || hasBlindHighFindings || hasBlindNonAccept) ? 'pitfall' : 'decision';
  const title = specSummary.title
    ? truncateWithEllipsis(specSummary.title, 120)
    : `${kind === 'pitfall' ? 'Accept Pitfall' : 'Accept Decision'}: ${slug}`;
  const anchors = collectExistingAnchorFiles(root, params.changedFiles, 8, getCardRelPath(knowledgeDirRel, id));
  const tags = uniqNormList(['auto', kind, slug, ...(hasBlindSignal ? ['blind'] : []), ...(hasRework ? ['rework'] : [])]);

  const signals: string[] = [`delivered=${deliveredLines} LOC`];
  if (verifyAttempts > 0) signals.push(`verifyAttempts=${verifyAttempts}`);
  if (trial?.roundCount !== undefined && trial.roundCount >= 2) signals.push(`blindRounds=${trial.roundCount}`);
  if (hasBlindNonAccept && trial) {
    signals.push(`blindRec=${nonAcceptRecs.length > 0 ? nonAcceptRecs.join(',') : trial.overallRecommendation}`);
  }
  if (hasBlindHighFindings) signals.push(`blindL4L5=${highFindings.length}`);

  const bodyLines: string[] = [];
  if (specSummary.title) bodyLines.push(`- **Spec:** ${truncateWithEllipsis(specSummary.title, 120)}`);
  if (specSummary.goal) bodyLines.push(`- **Goal:** ${truncateWithEllipsis(specSummary.goal, 300)}`);
  bodyLines.push(`- **Signals:** ${signals.join(', ')}`);
  if (highFindings.length > 0) {
    bodyLines.push('- **Resolved Blind Findings:**');
    for (const f of highFindings.slice(0, 3)) {
      bodyLines.push(`  - [L${f.severity}] \`${truncateWithEllipsis(f.filePath, 80)}\`: ${truncateWithEllipsis(f.summary, 110)}`);
    }
  }
  if (anchors.length > 0) bodyLines.push(`- **Affected Files:** ${anchors.map((a) => `\`${a}\``).join(', ')}`);

  let body = bodyLines.join('\n').trim();
  if (body.length > DEFAULT_MAX_KNOWLEDGE_BODY_CHARS) {
    body = `${body.slice(0, DEFAULT_MAX_KNOWLEDGE_BODY_CHARS - 3).trimEnd()}...`;
  }

  return saveKnowledgeCard({
    repoRoot: root,
    id,
    title,
    kind,
    status: 'active',
    ...(feature ? { feature } : {}),
    ...(subsystem ? { subsystem } : {}),
    tags,
    anchors,
    body,
    force: true,
    ...(params.knowledgeDir !== undefined ? { knowledgeDir: params.knowledgeDir } : {}),
  });
}

/** Refreshes `Anchor Blobs` on existing `active` cards whose anchors intersect `changedFiles`. */
export function refreshOverlappingKnowledgeAnchors(params: {
  repoRoot: string;
  changedFiles: readonly string[];
  excludeCardIds?: readonly string[];
  knowledgeDir?: string;
}): { refreshedIds: string[]; refreshedPaths: string[] } {
  const root = normalizeWinPath(params.repoRoot);
  const knowledgeDirRel = resolveKnowledgeDirRel(params.knowledgeDir);
  const changedSet = new Set<string>();
  for (const raw of params.changedFiles) {
    try { changedSet.add(cmpPath(assertSafeRelPath(raw, 'changed file'))); } catch { /* skip unsafe path */ }
  }
  if (changedSet.size === 0) return { refreshedIds: [], refreshedPaths: [] };

  const excludeSet = new Set(params.excludeCardIds ?? []);
  const { files } = scanKnowledgeFiles(root, knowledgeDirRel);
  const refreshedIds: string[] = [];
  const refreshedPaths: string[] = [];

  for (const f of files) {
    if (!SAFE_SLUG_PATTERN.test(f.id) || excludeSet.has(f.id)) continue;
    const { card, errors } = parseKnowledgeCardMarkdown({ id: f.id, relPath: f.relPath, markdown: f.markdown });
    if (errors.length > 0 || card.status !== 'active' || card.anchors.length === 0) continue;

    const overlaps = card.anchors.some((a) => {
      try { return changedSet.has(cmpPath(assertSafeRelPath(a, 'anchor path'))); } catch { return false; }
    });
    if (!overlaps) continue;

    let needsRefresh = false;
    for (const rawAnchor of card.anchors) {
      try {
        const safeAnchor = assertSafeRelPath(rawAnchor, 'anchor path');
        const actualSha = computeFileGitBlobSha(root, safeAnchor);
        if (actualSha === null) continue;
        const expectedSha = hasOwn(card.anchorBlobs, safeAnchor)
          ? card.anchorBlobs[safeAnchor]
          : hasOwn(card.anchorBlobs, rawAnchor)
            ? card.anchorBlobs[rawAnchor]
            : undefined;
        if (actualSha !== expectedSha) { needsRefresh = true; break; }
      } catch { /* skip invalid anchor */ }
    }
    if (!needsRefresh) continue;

    try {
      const refreshed = refreshKnowledgeCardAnchors({
        repoRoot: root,
        id: card.id,
        pruneMissing: true,
        ...(params.knowledgeDir !== undefined ? { knowledgeDir: params.knowledgeDir } : {}),
      });
      refreshedIds.push(refreshed.card.id);
      refreshedPaths.push(refreshed.card.relPath);
    } catch { /* fail-safe: single-card refresh failure must not block remaining cards */ }
  }

  return { refreshedIds, refreshedPaths };
}

/** Resolves the visibility audience for a knowledge card (explicit override or safe default). */
export function resolveKnowledgeCardAudience(card: KnowledgeCard): KnowledgeCardAudience {
  if (card.audience === 'orchestrator' || card.audience === 'implementation') return card.audience;
  if (card.anchors.length > 0 || card.kind === 'runbook' || card.id.startsWith('pitfall-')) {
    return 'implementation';
  }
  return 'orchestrator';
}

/** Rebuilds the SQLite FTS5 knowledge index with CJK 2-gram + ASCII tokens, partitioned by audience. */
export function syncKnowledgeFtsIndex(
  repoRoot: string,
  opts?: { knowledgeDir?: string },
): { ftsAvailable: boolean; indexedCount: number; orchestratorCount: number; implementationCount: number } {
  const root = normalizeWinPath(repoRoot);
  const knowledgeDirRel = resolveKnowledgeDirRel(opts?.knowledgeDir);
  const { files } = scanKnowledgeFiles(root, knowledgeDirRel);

  return withStateDb(root, (db) => {
    const ftsAvailable = db.hasKnowledgeFts();
    const rows: KnowledgeFtsRow[] = [];
    let orchestratorCount = 0;
    let implementationCount = 0;

    for (const f of files) {
      if (!SAFE_SLUG_PATTERN.test(f.id)) continue;
      const { card } = parseKnowledgeCardMarkdown({ id: f.id, relPath: f.relPath, markdown: f.markdown });
      if (card.status !== 'active') continue;
      const audience = resolveKnowledgeCardAudience(card);
      if (audience === 'orchestrator') orchestratorCount += 1;
      else implementationCount += 1;
      rows.push({
        docId: card.id,
        audience,
        sourceKind: 'knowledge_card',
        title: tokenizeKnowledgeText(card.title).join(' '),
        body: tokenizeKnowledgeText(audience === 'orchestrator' ? sanitizeTextForOrchestrator(card.body) : card.body).join(' '),
        tags: tokenizeKnowledgeText(card.tags.join(' ')).join(' '),
      });
    }

    for (const r of db.listProductRulings()) {
      orchestratorCount += 1;
      rows.push({
        docId: `ruling:${r.id}`,
        audience: 'orchestrator',
        sourceKind: 'product_ruling',
        title: tokenizeKnowledgeText(r.decisionSummary).join(' '),
        body: tokenizeKnowledgeText([r.rationale, ...r.criteriaUpdates].join(' ')).join(' '),
        tags: tokenizeKnowledgeText([r.authorityTier, r.triggerKind, ...r.affectedWorkOrders].join(' ')).join(' '),
      });
    }

    for (const w of db.listWorkOrders({ includeTerminal: true })) {
      orchestratorCount += 1;
      rows.push({
        docId: `wo:${w.id}`,
        audience: 'orchestrator',
        sourceKind: 'work_order',
        title: tokenizeKnowledgeText(w.title).join(' '),
        body: tokenizeKnowledgeText([w.purpose, ...w.acceptanceCriteria, ...w.nonGoals].join(' ')).join(' '),
        tags: tokenizeKnowledgeText([w.status, ...w.domainIds, ...w.publicContracts].join(' ')).join(' '),
      });
    }

    if (ftsAvailable) db.replaceKnowledgeFtsRows(rows);
    return { ftsAvailable, indexedCount: rows.length, orchestratorCount, implementationCount };
  });
}

export interface OrchestratorKnowledgeHit {
  docId: string;
  sourceKind: 'knowledge_card' | 'product_ruling' | 'work_order';
  title: string;
  summary: string;
  tags: string[];
  score: number;
}

/** Implementation-blind FTS5 search exclusively over `audience = 'orchestrator'` cards, rulings, and work orders. */
export function searchKnowledgeForOrchestrator(
  repoRoot: string,
  query: { text: string; limit?: number; knowledgeDir?: string },
): { ftsUsed: boolean; hits: OrchestratorKnowledgeHit[] } {
  const root = normalizeWinPath(repoRoot);
  const knowledgeDirRel = resolveKnowledgeDirRel(query.knowledgeDir);
  const limit = Math.max(1, Math.min(30, Math.trunc(query.limit ?? 8)));
  const qTokens = tokenizeKnowledgeText(query.text).filter((t) => !KNOWLEDGE_QUERY_STOPWORDS.has(t));
  if (qTokens.length === 0) return { ftsUsed: false, hits: [] };

  syncKnowledgeFtsIndex(root, { knowledgeDir: knowledgeDirRel });
  const { files } = scanKnowledgeFiles(root, knowledgeDirRel);

  return withStateDb(root, (db) => {
    const docMap = new Map<string, Omit<OrchestratorKnowledgeHit, 'score'>>();
    for (const f of files) {
      if (!SAFE_SLUG_PATTERN.test(f.id)) continue;
      const { card } = parseKnowledgeCardMarkdown({ id: f.id, relPath: f.relPath, markdown: f.markdown });
      if (card.status !== 'active' || resolveKnowledgeCardAudience(card) !== 'orchestrator') continue;
      docMap.set(card.id, {
        docId: card.id,
        sourceKind: 'knowledge_card',
        title: sanitizeTextForOrchestrator(card.title),
        summary: sanitizeTextForOrchestrator(card.body).slice(0, 600),
        tags: card.tags.filter((t) => !t.includes('/') && !t.includes('\\')),
      });
    }
    for (const r of db.listProductRulings()) {
      docMap.set(`ruling:${r.id}`, {
        docId: `ruling:${r.id}`,
        sourceKind: 'product_ruling',
        title: sanitizeTextForOrchestrator(r.decisionSummary),
        summary: sanitizeTextForOrchestrator([r.rationale, ...r.criteriaUpdates].join(' | ')).slice(0, 600),
        tags: [r.authorityTier, r.triggerKind, ...r.affectedWorkOrders],
      });
    }
    for (const w of db.listWorkOrders({ includeTerminal: true })) {
      docMap.set(`wo:${w.id}`, {
        docId: `wo:${w.id}`,
        sourceKind: 'work_order',
        title: sanitizeTextForOrchestrator(w.title),
        summary: sanitizeTextForOrchestrator([w.purpose, ...w.acceptanceCriteria].join(' | ')).slice(0, 600),
        tags: [w.status, ...w.domainIds, ...w.publicContracts],
      });
    }

    if (db.hasKnowledgeFts()) {
      const ftsHits = db.searchKnowledgeFts(qTokens, { audience: 'orchestrator', limit });
      const hits: OrchestratorKnowledgeHit[] = [];
      for (const fh of ftsHits) {
        const entry = docMap.get(fh.docId);
        if (!entry) continue;
        hits.push({ ...entry, score: Number((-fh.rank).toFixed(4)) });
      }
      return { ftsUsed: true, hits };
    }

    // Fallback in-memory token overlap scoring when FTS5 is unavailable.
    const qSet = new Set(qTokens);
    const scored: OrchestratorKnowledgeHit[] = [];
    for (const entry of docMap.values()) {
      const tokens = tokenizeKnowledgeText(`${entry.title} ${entry.summary} ${entry.tags.join(' ')}`);
      let score = 0;
      for (const t of tokens) if (qSet.has(t)) score += 1;
      if (score > 0) scored.push({ ...entry, score });
    }
    scored.sort((a, b) => b.score - a.score || a.docId.localeCompare(b.docId));
    return { ftsUsed: false, hits: scored.slice(0, limit) };
  });
}
