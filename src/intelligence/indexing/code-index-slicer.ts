import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import type { DatabaseSync as SqliteDb } from 'node:sqlite';
import { detectLanguage, extractRefTokens, parseSourceStructure, splitSourceLines, testCallEnd, type SourceLanguage } from './code-index-parser.js';
import { CONTEXT_FOCUS_ENTRY, parseSpecForPlan, type ParsedSpecContext } from './code-index-spec.js';
import { globToRegExp, normalizeWinPath } from '../../config.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

const EXCLUDED_DIRS = new Set([
  'node_modules', 'bin', 'obj', 'dist', 'dist-test', '.git',
  '.godot', '.mono', '.crucible-runtime', '.explain-cache', '__pycache__',
]);
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[a-z]+$|Tests?\.[a-z]+$/i;
const CHUNK_LINES = 25;

export interface CodeIndexSummary {
  repoRoot: string; indexedFiles: number; indexedSymbols: number; indexedChunks: number; skippedFiles: number;
}
export interface CodePlanOptions {
  budgetTokens?: number; budgetSteps?: number; smallFileLineThreshold?: number;
  maxPromotedFullLines?: number; maxPromotedFullTokens?: number; maxSymbolLines?: number;
  windowRadius?: number; mergeGap?: number; enable1HopTests?: boolean; maxIndexOnlyCandidates?: number;
  enable1HopSignatures?: boolean; max1HopDepFiles?: number; max1HopSymbolsPerFile?: number;
}
export interface DepSymbolSignature {
  name: string;
  qualifiedName: string;
  kind: string;
  startLine: number;
  endLine: number;
  text: string;
  tokens: number;
  imported: boolean;
}
export interface PlannedDepSignatureEntry {
  path: string;
  language: SourceLanguage;
  lineCount: number;
  importedBy: string[];
  importedNames: string[];
  signatures: DepSymbolSignature[];
  tokens: number;
}
export type SliceStrategy = 'full-small-file' | 'symbol-exact' | 'identifier-window' | 'concept-slice' | 'fts-fallback' | 'enclosing-header';
export interface CodeSlice {
  startLine: number; endLine: number; strategy: SliceStrategy; label: string;
  enclosingSignatures: string[]; text: string; tokens: number;
}
export interface PlannedFileEntry {
  path: string; language: SourceLanguage; lineCount: number; role: 'target' | '1hop-test';
  slices: CodeSlice[]; tokens: number; fullFileTokens: number;
}
export interface IndexOnlyCandidate {
  path: string; language: SourceLanguage; lineCount: number; score: number;
  topSymbols: string[]; snippetRanges: Array<{ startLine: number; endLine: number }>;
}
export interface PlanBudgetAssessment {
  budgetTokens: number; budgetSteps: number; fullScanLines: number; fullScanTokens: number;
  sliceLines: number; sliceTokens: number; compressionRatio: number; estimatedSteps: number;
  withinBudget: boolean; warnings: string[];
}
export interface CodeQueryPlan {
  slug: string; title: string; specificity: ParsedSpecContext['specificity']; mode: 'sliced' | 'index-only';
  resolvedTargets: string[]; discoveredTests: string[]; unresolvedTargets: string[]; excludedForbidden: string[];
  files: PlannedFileEntry[]; candidates: IndexOnlyCandidate[]; budget: PlanBudgetAssessment;
  depSignatures?: PlannedDepSignatureEntry[];
}

type FileRow = { path: string; language: SourceLanguage; line_count: number; header_end_line: number; content: string };
type SymRow = { path: string; name: string; qualified_name: string; kind: string; signature: string; start_line: number; end_line: number };
type RawRange = { startLine: number; endLine: number; strategy: SliceStrategy; label: string };

const STRATEGY_RANK: Record<SliceStrategy, number> = {
  'full-small-file': 6, 'symbol-exact': 5, 'identifier-window': 4, 'concept-slice': 3, 'fts-fallback': 2, 'enclosing-header': 1,
};

const toPosix = (p: string): string => p.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
export const isTestFilePath = (filePath: string): boolean => TEST_FILE_RE.test(toPosix(filePath));
const estimateTokens = (text: string): number => (text ? Math.ceil(text.length / 3.8) : 0);
const formatSliceText = (lines: string[], s: number, e: number): string =>
  lines.slice(Math.max(0, s - 1), Math.min(lines.length, e)).map((ln, idx) => `${s + idx}|${ln}`).join('\n');
const splitWords = (s: string): string[] =>
  s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9_]+/).filter((w) => w.length >= 3);
const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const compileGlobCI = (g: string): RegExp => new RegExp(globToRegExp(g).source, 'i');

function buildFtsOrQuery(terms: readonly string[], maxTerms = 12): string | null {
  const clean: string[] = [];
  const seen = new Set<string>();
  for (const raw of terms) {
    for (const part of raw.split(/[^A-Za-z0-9_]+/)) {
      const tok = part.trim();
      if (tok.length < 2) continue;
      const lower = tok.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      clean.push(`"${tok}"`);
      if (clean.length >= maxTerms) return clean.join(' OR ');
    }
  }
  return clean.length > 0 ? clean.join(' OR ') : null;
}

export function openInMemoryCodeIndex(): SqliteDb {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE files (path TEXT PRIMARY KEY, language TEXT NOT NULL, line_count INTEGER NOT NULL, header_end_line INTEGER NOT NULL, content TEXT NOT NULL);
    CREATE TABLE symbols (id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, name TEXT NOT NULL, qualified_name TEXT NOT NULL, kind TEXT NOT NULL, signature TEXT NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, parent_name TEXT);
    CREATE INDEX idx_symbols_path ON symbols(path);
    CREATE INDEX idx_symbols_name ON symbols(name);
    CREATE TABLE file_refs (path TEXT NOT NULL, token TEXT NOT NULL, PRIMARY KEY (path, token));
    CREATE INDEX idx_file_refs_token ON file_refs(token);
    CREATE VIRTUAL TABLE chunks_fts USING fts5(path UNINDEXED, start_line UNINDEXED, end_line UNINDEXED, body, tokenize="unicode61 tokenchars '_'");
  `);
  return db;
}

function listCandidateFiles(repoRoot: string): string[] {
  try {
    const buf = execFileSync('git', ['-C', repoRoot, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      encoding: 'buffer', stdio: ['ignore', 'pipe', 'ignore'],
    });
    return buf.toString('utf8').split('\0').map(toPosix).filter(Boolean);
  } catch {
    const out: string[] = [];
    const walk = (dir: string, relDir: string): void => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.isSymbolicLink()) continue;
        if (ent.isDirectory()) {
          if (!EXCLUDED_DIRS.has(ent.name.toLowerCase())) walk(path.join(dir, ent.name), relDir ? `${relDir}/${ent.name}` : ent.name);
        } else if (ent.isFile()) {
          out.push(relDir ? `${relDir}/${ent.name}` : ent.name);
        }
      }
    };
    walk(repoRoot, '');
    return out;
  }
}

export function indexRepoInMemory(db: SqliteDb, repoRoot: string): CodeIndexSummary {
  const root = normalizeWinPath(repoRoot);
  const candidates = listCandidateFiles(root);
  const insMeta = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');
  const insFile = db.prepare('INSERT OR REPLACE INTO files (path, language, line_count, header_end_line, content) VALUES (?, ?, ?, ?, ?)');
  const insSym = db.prepare('INSERT INTO symbols (path, name, qualified_name, kind, signature, start_line, end_line, parent_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const insRef = db.prepare('INSERT OR IGNORE INTO file_refs (path, token) VALUES (?, ?)');
  const insChunk = db.prepare('INSERT INTO chunks_fts (path, start_line, end_line, body) VALUES (?, ?, ?, ?)');

  let indexedFiles = 0, indexedSymbols = 0, indexedChunks = 0, skippedFiles = 0;
  db.exec('BEGIN');
  try {
    insMeta.run('repoRoot', root);
    for (const rel of candidates) {
      if (rel.split('/').some((seg) => EXCLUDED_DIRS.has(seg.toLowerCase()))) { skippedFiles += 1; continue; }
      if (!detectLanguage(rel)) { skippedFiles += 1; continue; }
      const abs = path.join(root, rel);
      let st: fs.Stats;
      try { st = fs.lstatSync(abs); } catch { skippedFiles += 1; continue; }
      if (st.isSymbolicLink() || !st.isFile()) { skippedFiles += 1; continue; }
      const rawBuf = fs.readFileSync(abs);
      if (rawBuf.includes(0)) { skippedFiles += 1; continue; }

      const content = rawBuf.toString('utf8');
      const parsed = parseSourceStructure(rel, content);
      const lines = splitSourceLines(content);
      insFile.run(rel, parsed.language, parsed.lineCount, parsed.headerEndLine, content);
      indexedFiles += 1;

      for (const s of parsed.symbols) {
        insSym.run(rel, s.name, s.qualifiedName, s.kind, s.signature, s.startLine, s.endLine, s.parentName ?? null);
        indexedSymbols += 1;
      }
      for (const tok of extractRefTokens(content, 500)) insRef.run(rel, tok.toLowerCase());
      for (let i = 0; i < lines.length; i += CHUNK_LINES) {
        const end = Math.min(i + CHUNK_LINES, lines.length);
        insChunk.run(rel, i + 1, end, lines.slice(i, end).join('\n'));
        indexedChunks += 1;
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { repoRoot: root, indexedFiles, indexedSymbols, indexedChunks, skippedFiles };
}

function mergeRanges(ranges: RawRange[], mergeGap: number, maxMergedLines: number): RawRange[] {
  if (ranges.length === 0) return [];
  const sorted = [...ranges].sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
  const merged: RawRange[] = [{ ...sorted[0]! }];
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i]!;
    const last = merged[merged.length - 1]!;
    const combinedEnd = Math.max(last.endLine, cur.endLine);
    if (cur.startLine <= last.endLine + mergeGap + 1 && combinedEnd - last.startLine + 1 <= maxMergedLines) {
      last.endLine = combinedEnd;
      if (STRATEGY_RANK[cur.strategy] > STRATEGY_RANK[last.strategy]) last.strategy = cur.strategy;
      if (!last.label.includes(cur.label)) last.label = `${last.label}, ${cur.label}`;
    } else {
      const trimmedStart = Math.max(cur.startLine, last.endLine + 1);
      if (trimmedStart <= cur.endLine) merged.push({ ...cur, startLine: trimmedStart });
    }
  }
  return merged;
}

function sliceFileEntry(
  db: SqliteDb,
  file: FileRow,
  role: 'target' | '1hop-test',
  spec: ParsedSpecContext,
  idf: Map<string, number>,
  opts: Required<CodePlanOptions>,
  focus?: RawRange[],
): PlannedFileEntry {
  const lines = splitSourceLines(file.content);
  const lineCount = lines.length;
  const fullText = formatSliceText(lines, 1, lineCount);
  const fullFileTokens = estimateTokens(fullText);
  const syms = db.prepare('SELECT path, name, qualified_name, kind, signature, start_line, end_line FROM symbols WHERE path = ? ORDER BY start_line').all(file.path) as SymRow[];

  const makeSlice = (s: number, e: number, strategy: SliceStrategy, label: string, withEnc: boolean): CodeSlice => {
    const startLine = Math.max(1, s), endLine = Math.min(lineCount, e);
    const text = formatSliceText(lines, startLine, endLine);
    const enclosingSignatures = withEnc
      ? syms.filter((sym) => sym.start_line <= startLine && sym.end_line >= startLine && sym.start_line < startLine)
        .slice(-3).map((sym) => `L${sym.start_line}: ${sym.signature}`)
      : [];
    return { startLine, endLine, strategy, label, enclosingSignatures, text, tokens: estimateTokens(text) };
  };

  if (lineCount <= opts.smallFileLineThreshold && fullFileTokens <= Math.max(opts.maxPromotedFullTokens, 6_000)) {
    const slices = lineCount > 0 ? [makeSlice(1, lineCount, 'full-small-file', 'full-file', false)] : [];
    return { path: file.path, language: file.language, lineCount, role, slices, tokens: slices.reduce((n, x) => n + x.tokens, 0), fullFileTokens };
  }

  if (focus) {
    const ranges = [...focus];
    if (file.header_end_line > 0) ranges.push({ startLine: 1, endLine: file.header_end_line, strategy: 'enclosing-header', label: 'header' });
    const slices = mergeRanges(ranges, 0, Infinity).map(r => makeSlice(r.startLine, r.endLine, r.strategy, r.label, true));
    return { path: file.path, language: file.language, lineCount, role, slices, tokens: slices.reduce((n, x) => n + x.tokens, 0), fullFileTokens };
  }

  const raw: RawRange[] = [];
  const identLowers = new Set(spec.identifiers.flatMap((id) => [id.toLowerCase(), id.split('.').pop()!.toLowerCase()]));
  for (const sym of syms) {
    if (identLowers.has(sym.name.toLowerCase()) || identLowers.has(sym.qualified_name.toLowerCase())) {
      raw.push({ startLine: sym.start_line, endLine: Math.min(sym.end_line, sym.start_line + opts.maxSymbolLines - 1), strategy: 'symbol-exact', label: sym.qualified_name });
    }
  }

  const identTerms = [...new Set(spec.identifiers.flatMap((id) => id.split('.')))].filter((t) => t.length >= 4);
  if (identTerms.length > 0) {
    const termHits = new Map<number, number>();
    for (const term of identTerms) {
      const re = new RegExp(`\\b${escapeRegExp(term)}\\b`, /[A-Z_]/.test(term) ? '' : 'i');
      const hits: number[] = [];
      for (let i = 0; i < lines.length; i += 1) if (re.test(lines[i]!)) hits.push(i + 1);
      if (hits.length === 0 || hits.length > Math.min(20, Math.max(12, Math.floor(lineCount * 0.04)))) continue;
      for (const ln of hits) termHits.set(ln, Math.max(termHits.get(ln) ?? 0, hits.length));
    }
    const totalHits = termHits.size;
    for (const [ln, freq] of termHits) {
      const radius = freq > 5 || totalHits > 10 ? Math.max(4, Math.floor(opts.windowRadius / 2)) : opts.windowRadius;
      raw.push({ startLine: Math.max(1, ln - radius), endLine: Math.min(lineCount, ln + radius), strategy: 'identifier-window', label: 'ident-hit' });
    }
  }

  if (lineCount > 250 && syms.length > 0) {
    const qWords = new Set([...spec.identifiers, ...spec.keywords].flatMap(splitWords));
    const scored = syms.map((sym) => {
      const score = splitWords(sym.qualified_name).reduce((sum, w) => sum + (qWords.has(w) ? (idf.get(w) ?? 1) : 0), 0);
      return { sym, score };
    }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 4);
    for (const { sym } of scored) {
      raw.push({ startLine: sym.start_line, endLine: Math.min(sym.end_line, sym.start_line + opts.maxSymbolLines - 1), strategy: 'concept-slice', label: sym.qualified_name });
    }
  }

  let merged = mergeRanges(raw, opts.mergeGap, opts.maxSymbolLines);
  const coveredCount = merged.reduce((n, r) => n + (r.endLine - r.startLine + 1), 0);
  if (coveredCount === 0 || (lineCount > 300 && coveredCount / lineCount < 0.14)) {
    const ftsQ = buildFtsOrQuery([...spec.identifiers, ...spec.keywords]);
    if (ftsQ) {
      try {
        const rows = db.prepare('SELECT start_line, end_line FROM chunks_fts WHERE path = ? AND chunks_fts MATCH ? ORDER BY bm25(chunks_fts) LIMIT 4').all(file.path, ftsQ) as Array<{ start_line: number; end_line: number }>;
        for (const r of rows) raw.push({ startLine: r.start_line, endLine: r.end_line, strategy: 'fts-fallback', label: 'fts-chunk' });
        merged = mergeRanges(raw, opts.mergeGap, opts.maxSymbolLines);
      } catch { /* ignore */ }
    }
  }

  const finalCovered = merged.reduce((n, r) => n + (r.endLine - r.startLine + 1), 0);
  if (
    merged.length > 0 &&
    finalCovered >= 0.72 * lineCount &&
    lineCount <= opts.maxPromotedFullLines &&
    fullFileTokens <= opts.maxPromotedFullTokens
  ) {
    const slices = [makeSlice(1, lineCount, 'full-small-file', 'promoted-full', false)];
    return { path: file.path, language: file.language, lineCount, role, slices, tokens: slices[0]!.tokens, fullFileTokens };
  }

  const slices: CodeSlice[] = [];
  if (file.header_end_line > 0) {
    slices.push(makeSlice(1, file.header_end_line, 'enclosing-header', 'header', false));
  }
  if (file.language === 'glsl') {
    for (const u of syms.filter((s) => s.kind === 'uniform' && s.start_line > file.header_end_line)) {
      if (identLowers.has(u.name.toLowerCase())) slices.push(makeSlice(u.start_line, u.end_line, 'enclosing-header', `uniform:${u.name}`, false));
    }
  }
  for (const r of merged) {
    const start = r.startLine <= file.header_end_line && file.header_end_line > 0 ? file.header_end_line + 1 : r.startLine;
    if (start <= r.endLine) slices.push(makeSlice(start, r.endLine, r.strategy, r.label, true));
  }
  if (slices.length === 0 && lineCount > 0) slices.push(makeSlice(1, Math.min(lineCount, 40), 'fts-fallback', 'head-fallback', false));
  return { path: file.path, language: file.language, lineCount, role, slices, tokens: slices.reduce((n, x) => n + x.tokens, 0), fullFileTokens };
}

interface ParsedRelativeImport {
  plainNamed?: boolean;
  specifier: string;
  names: string[];
}

function stripJsComments(content: string): string {
  let out = '';
  let state: 'code' | 'line' | 'block' | 'sq' | 'dq' | 'tmpl' = 'code';
  for (let i = 0; i < content.length; i += 1) {
    const c = content[i]!;
    const next = content[i + 1] ?? '';
    if (c === '\n') {
      if (state === 'line') state = 'code';
      out += '\n';
      continue;
    }
    if (state === 'line') { out += ' '; continue; }
    if (state === 'block') {
      if (c === '*' && next === '/') { out += '  '; i += 1; state = 'code'; }
      else out += c === '\r' ? '\r' : ' ';
      continue;
    }
    if (state === 'sq' || state === 'dq' || state === 'tmpl') {
      const q = state === 'sq' ? '\'' : state === 'dq' ? '"' : '`';
      out += c;
      if (c === '\\' && next) { out += next; i += 1; }
      else if (c === q) state = 'code';
      continue;
    }
    if (c === '/' && next === '/') { out += '  '; i += 1; state = 'line'; }
    else if (c === '/' && next === '*') { out += '  '; i += 1; state = 'block'; }
    else if (c === '\'') { out += c; state = 'sq'; }
    else if (c === '"') { out += c; state = 'dq'; }
    else if (c === '`') { out += c; state = 'tmpl'; }
    else out += c;
  }
  return out;
}

function parseImportClauseNames(clause: string): string[] {
  const names: string[] = [];
  const add = (raw: string): void => {
    const id = raw.trim();
    if (/^[A-Za-z_$][\w$]*$/.test(id) && id !== 'default' && id !== 'type' && !names.includes(id)) {
      names.push(id);
    }
  };
  const namedMatch = /\{([^}]*)\}/.exec(clause);
  if (namedMatch) {
    for (const part of namedMatch[1]!.split(',')) {
      const cleaned = part.trim().replace(/^type\s+/, '');
      if (!cleaned) continue;
      const beforeAs = cleaned.split(/\s+as\s+/)[0] ?? '';
      add(beforeAs);
    }
  }
  const rest = clause
    .replace(/\{[^}]*\}/g, ' ')
    .replace(/\*\s*as\s+[A-Za-z_$][\w$]*/g, ' ')
    .replace(/\*/g, ' ')
    .replace(/,/g, ' ')
    .trim();
  if (rest) add(rest);
  return names;
}

function extractTsRelativeImports(content: string): ParsedRelativeImport[] {
  const clean = stripJsComments(content);
  const results: ParsedRelativeImport[] = [];
  const staticRe = /(?:^|[;\n])\s*(?:import|export)\s+(?:type\s+)?([^;'"]+?)\bfrom\s*(['"])(\.{1,2}(?:\/[^'"]*)?)\2/g;
  for (const m of clean.matchAll(staticRe)) {
    const specifier = m[3]!;
    if (specifier === '.' || specifier === '..' || specifier.startsWith('./') || specifier.startsWith('../')) {
      const clause = m[1]?.trim() ?? '';
      const plainNamed = /^\{\s*(?:(?:type\s+)?[\w$]+\s*,\s*)*(?:type\s+)?[\w$]+\s*,?\s*\}$/.test(clause);
      results.push({ specifier, names: parseImportClauseNames(clause), plainNamed });
    }
  }
  const sideEffectRe = /(?:^|[;\n])\s*import\s+(['"])(\.{1,2}(?:\/[^'"]*)?)\1/g;
  for (const m of clean.matchAll(sideEffectRe)) {
    const specifier = m[2]!;
    if (specifier === '.' || specifier === '..' || specifier.startsWith('./') || specifier.startsWith('../')) {
      results.push({ specifier, names: [] });
    }
  }
  const dynamicRe = /\bimport\s*\(\s*(['"])(\.{1,2}(?:\/[^'"]*)?)\1\s*\)/g;
  for (const m of clean.matchAll(dynamicRe)) {
    const specifier = m[2]!;
    if (specifier === '.' || specifier === '..' || specifier.startsWith('./') || specifier.startsWith('../')) {
      results.push({ specifier, names: [] });
    }
  }
  return results;
}

function resolveRelativeImport(
  fromPath: string,
  specifier: string,
  fileMap: ReadonlyMap<string, FileRow>,
  lowerFileMap: ReadonlyMap<string, FileRow>,
): string | null {
  const dir = path.posix.dirname(fromPath);
  const rawJoined = dir === '.' ? specifier : `${dir}/${specifier}`;
  const norm = path.posix.normalize(rawJoined);
  if (norm === '..' || norm.startsWith('../') || norm.startsWith('/')) return null;
  const base = norm === '.' ? '' : toPosix(norm).replace(/\/+$/, '');
  const lookup = (cand: string): string | null =>
    fileMap.get(cand)?.path ?? lowerFileMap.get(cand.toLowerCase())?.path ?? null;

  const candidates: string[] = [];
  const ext = path.posix.extname(base).toLowerCase();
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    const stem = base.slice(0, -ext.length);
    candidates.push(`${stem}.ts`, `${stem}.tsx`, base);
    for (const alt of ['.js', '.mjs', '.cjs']) {
      if (alt !== ext) candidates.push(`${stem}${alt}`);
    }
  } else if (base) {
    candidates.push(
      base,
      `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`, `${base}.cjs`,
      `${base}/index.ts`, `${base}/index.tsx`, `${base}/index.js`,
    );
  } else {
    candidates.push('index.ts', 'index.tsx', 'index.js');
  }
  for (const cand of candidates) {
    const hit = lookup(cand);
    if (hit) return hit;
  }
  return null;
}

function extractSymbolSkeleton(sym: SymRow, lines: readonly string[]): string {
  const startIdx = Math.max(0, sym.start_line - 1);
  if (sym.kind === 'interface' || sym.kind === 'type' || sym.kind === 'enum') {
    const endLine = Math.min(sym.end_line, sym.start_line + 19);
    const slice = lines.slice(startIdx, endLine);
    if (sym.end_line > endLine) {
      slice.push(`// ... (+${sym.end_line - endLine} lines)`);
    }
    return slice.join('\n').trimEnd();
  }

  const maxIdx = Math.min(lines.length - 1, startIdx + 5);
  const headText = lines.slice(startIdx, maxIdx + 1).join('\n');
  const firstLine = lines[startIdx] ?? '';
  const isClass = sym.kind === 'class';
  const isFnDecl = !isClass && /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?function\b/.test(firstLine.trim());
  const isArrow = !isClass && !isFnDecl;

  let state: 'code' | 'line' | 'block' | 'sq' | 'dq' | 'tmpl' = 'code';
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let angleDepth = 0;
  let seenParams = false;
  let seenAssign = false;
  let lastSigChar = '';
  let cutPos = headText.length;

  for (let i = 0; i < headText.length; i += 1) {
    const c = headText[i]!;
    const next = headText[i + 1] ?? '';
    const prev = i > 0 ? headText[i - 1]! : '';

    if (c === '\n') { if (state === 'line') state = 'code'; continue; }
    if (state === 'line') continue;
    if (state === 'block') { if (c === '*' && next === '/') { i += 1; state = 'code'; } continue; }
    if (state === 'sq' || state === 'dq' || state === 'tmpl') {
      const q = state === 'sq' ? '\'' : state === 'dq' ? '"' : '`';
      if (c === '\\' && next) i += 1;
      else if (c === q) state = 'code';
      continue;
    }
    if (c === '/' && next === '/') { i += 1; state = 'line'; continue; }
    if (c === '/' && next === '*') { i += 1; state = 'block'; continue; }
    if (c === '\'') { state = 'sq'; continue; }
    if (c === '"') { state = 'dq'; continue; }
    if (c === '`') { state = 'tmpl'; continue; }

    const atTop = parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && angleDepth === 0;

    if (c === '=' && next === '>') {
      if (isArrow && seenAssign && atTop) { cutPos = i; break; }
      i += 1;
      lastSigChar = '>';
      continue;
    }
    if (isArrow && !seenAssign && atTop && c === '=' && prev !== '=' && prev !== '!' && prev !== '<' && prev !== '>' && next !== '=') {
      seenAssign = true;
      lastSigChar = '=';
      continue;
    }

    if (c === '(') { parenDepth += 1; lastSigChar = c; continue; }
    if (c === ')') {
      if (parenDepth > 0) parenDepth -= 1;
      if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && angleDepth === 0) seenParams = true;
      lastSigChar = c;
      continue;
    }
    if (c === '[') { bracketDepth += 1; lastSigChar = c; continue; }
    if (c === ']') { if (bracketDepth > 0) bracketDepth -= 1; lastSigChar = c; continue; }
    if (c === '<' && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      angleDepth += 1;
      lastSigChar = c;
      continue;
    }
    if (c === '>' && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && angleDepth > 0) {
      angleDepth -= 1;
      lastSigChar = c;
      continue;
    }
    if (c === '{') {
      if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        const isTypeLiteral = !isClass && (lastSigChar === ':' || lastSigChar === '|' || lastSigChar === '&' || lastSigChar === '<' || lastSigChar === ',' || lastSigChar === '[');
        if (!isTypeLiteral && (!isFnDecl || seenParams || angleDepth === 0) && (!isArrow || seenAssign)) {
          cutPos = i;
          break;
        }
      }
      braceDepth += 1;
      lastSigChar = c;
      continue;
    }
    if (c === '}') { if (braceDepth > 0) braceDepth -= 1; lastSigChar = c; continue; }
    if (c === ';' && atTop) { cutPos = i + 1; break; }
    if (!/\s/.test(c)) lastSigChar = c;
  }

  return headText.slice(0, cutPos).trimEnd();
}

export function buildCodePlan(db: SqliteDb, spec: ParsedSpecContext, options: CodePlanOptions = {}): CodeQueryPlan {
  return planFiles(db, spec, options);
}

function planFiles(db: SqliteDb, spec: ParsedSpecContext, options: CodePlanOptions = {},
  focus?: Map<string, RawRange[]>, requestedTests: string[] = []): CodeQueryPlan {
  const smallFileLineThreshold = options.smallFileLineThreshold ?? 400;
  const opts: Required<CodePlanOptions> = {
    budgetTokens: options.budgetTokens ?? 1_000_000, budgetSteps: options.budgetSteps ?? 20,
    smallFileLineThreshold,
    maxPromotedFullLines: options.maxPromotedFullLines ?? Math.max(smallFileLineThreshold * 2, 800),
    maxPromotedFullTokens: options.maxPromotedFullTokens ?? 40_000,
    maxSymbolLines: options.maxSymbolLines ?? 500,
    windowRadius: options.windowRadius ?? 12, mergeGap: options.mergeGap ?? 6,
    enable1HopTests: options.enable1HopTests ?? true, maxIndexOnlyCandidates: options.maxIndexOnlyCandidates ?? 10,
    enable1HopSignatures: options.enable1HopSignatures ?? true,
    max1HopDepFiles: options.max1HopDepFiles ?? 12,
    max1HopSymbolsPerFile: options.max1HopSymbolsPerFile ?? 48,
  };

  const allFiles = db.prepare('SELECT path, language, line_count, header_end_line, content FROM files ORDER BY path').all() as FileRow[];
  const fileMap = new Map(allFiles.map((f) => [f.path, f]));
  const lowerFileMap = new Map(allFiles.map((f) => [f.path.toLowerCase(), f]));
  const forbiddenExact = new Set(spec.forbiddenPaths.map((p) => toPosix(p).toLowerCase()));
  const forbiddenBasenames = new Set(
    spec.forbiddenPaths.map((p) => toPosix(p).toLowerCase()).filter((p) => !p.includes('/')),
  );
  const forbiddenRegexes = spec.forbiddenGlobs.map(compileGlobCI);
  const isForbidden = (p: string): boolean => {
    const lower = toPosix(p).toLowerCase();
    return forbiddenExact.has(lower) || forbiddenBasenames.has(path.posix.basename(lower)) || forbiddenRegexes.some((re) => re.test(p));
  };

  const resolvedTargets: string[] = [];
  const unresolvedTargets: string[] = [];
  const excludedForbidden: string[] = [];
  const seenResolved = new Set<string>();
  const addUnique = (arr: string[], v: string): void => { if (!arr.includes(v)) arr.push(v); };

  const hasExplicitAllowed = spec.allowedFiles.length > 0 || spec.allowedGlobs.length > 0;
  const rawPaths = hasExplicitAllowed ? spec.allowedFiles : [...spec.targetHints, ...spec.testHints];
  const rawGlobs = hasExplicitAllowed ? spec.allowedGlobs : [];

  for (const g of rawGlobs) {
    const re = compileGlobCI(g);
    const matches = allFiles.filter((f) => re.test(f.path));
    if (matches.length === 0) { addUnique(unresolvedTargets, g); continue; }
    for (const m of matches) {
      if (isForbidden(m.path)) addUnique(excludedForbidden, m.path);
      else if (!seenResolved.has(m.path)) { seenResolved.add(m.path); resolvedTargets.push(m.path); }
    }
  }

  for (const raw of rawPaths) {
    const p = toPosix(raw), lower = p.toLowerCase();
    if (isForbidden(p)) { addUnique(excludedForbidden, p); continue; }
    const exact = allFiles.find((f) => f.path.toLowerCase() === lower);
    let matches = exact ? [exact] : hasExplicitAllowed ? [] : allFiles.filter((f) => f.path.toLowerCase().endsWith(`/${lower}`));
    if (!hasExplicitAllowed && matches.length === 0) {
      const base = path.posix.basename(lower);
      const baseHits = allFiles.filter((f) => path.posix.basename(f.path).toLowerCase() === base);
      if (baseHits.length > 0 && baseHits.length <= 3) matches = baseHits;
    }
    if (matches.length === 0) {
      if (detectLanguage(p) !== null) addUnique(unresolvedTargets, p);
      continue;
    }
    for (const m of matches) {
      if (isForbidden(m.path)) addUnique(excludedForbidden, m.path);
      else if (!seenResolved.has(m.path)) { seenResolved.add(m.path); resolvedTargets.push(m.path); }
    }
  }

  if (!hasExplicitAllowed && resolvedTargets.length === 0 && spec.specificity === 'concrete' && spec.identifiers.length > 0) {
    const idents = [...new Set(spec.identifiers.flatMap((id) => [id, id.split('.').pop()!]))];
    const ph = idents.map(() => '?').join(', ');
    const rows = db.prepare(`SELECT DISTINCT path FROM symbols WHERE name IN (${ph}) OR qualified_name IN (${ph}) LIMIT 12`).all(...idents, ...idents) as Array<{ path: string }>;
    for (const r of rows) {
      if (isForbidden(r.path)) addUnique(excludedForbidden, r.path);
      else if (!seenResolved.has(r.path)) { seenResolved.add(r.path); resolvedTargets.push(r.path); }
    }
  }

  const discoveredTests = [...requestedTests];
  if (!discoveredTests.length && opts.enable1HopTests && resolvedTargets.length > 0 && !resolvedTargets.some((p) => TEST_FILE_RE.test(p))) {
    const tokens = new Set<string>();
    for (const t of resolvedTargets) {
      const stem = path.posix.basename(t, path.posix.extname(t));
      tokens.add(stem.toLowerCase());
      for (const w of splitWords(stem)) tokens.add(w);
    }
    for (const id of spec.identifiers.slice(0, 12)) {
      for (const part of id.split('.')) if (part.length >= 4) tokens.add(part.toLowerCase());
    }
    const tokList = [...tokens].slice(0, 40);
    if (tokList.length > 0) {
      const ph = tokList.map(() => '?').join(', ');
      const rows = db.prepare(`SELECT path, COUNT(DISTINCT token) AS hits FROM file_refs WHERE token IN (${ph}) GROUP BY path HAVING hits >= 2 ORDER BY hits DESC, path ASC`).all(...tokList) as Array<{ path: string; hits: number }>;
      for (const r of rows) {
        if (!TEST_FILE_RE.test(r.path) || seenResolved.has(r.path) || isForbidden(r.path)) continue;
        discoveredTests.push(r.path);
        seenResolved.add(r.path);
        if (discoveredTests.length >= 2) break;
      }
    }
  }

  const idf = new Map<string, number>();
  const allSymNames = db.prepare('SELECT qualified_name FROM symbols').all() as Array<{ qualified_name: string }>;
  const df = new Map<string, number>();
  for (const s of allSymNames) for (const w of new Set(splitWords(s.qualified_name))) df.set(w, (df.get(w) ?? 0) + 1);
  for (const [w, count] of df) idf.set(w, Math.log(1 + allSymNames.length / (1 + count)));

  const files: PlannedFileEntry[] = [];
  for (const p of resolvedTargets) {
    const row = fileMap.get(p);
    if (row) files.push(sliceFileEntry(db, row, 'target', spec, idf, opts, focus?.get(p)));
  }
  for (const p of discoveredTests) {
    const row = fileMap.get(p);
    if (row) files.push(sliceFileEntry(db, row, '1hop-test', spec, idf, opts, focus?.get(p)));
  }

  const candidates: IndexOnlyCandidate[] = [];
  const mode: 'sliced' | 'index-only' = spec.specificity === 'abstract' || files.length === 0 ? 'index-only' : 'sliced';
  const depSignatures: PlannedDepSignatureEntry[] = [];
  if (mode === 'sliced' && opts.enable1HopSignatures) {
    const excludedDeps = new Set<string>([...resolvedTargets, ...discoveredTests]);
    const depAcc = new Map<string, { importedBy: Set<string>; importedNames: Set<string>; namedOnly: boolean }>();
    for (const targetPath of resolvedTargets) {
      if (isTestFilePath(targetPath)) continue;
      const targetFile = fileMap.get(targetPath);
      if (!targetFile || (targetFile.language !== 'typescript' && targetFile.language !== 'javascript')) continue;
      const imports = extractTsRelativeImports(targetFile.content);
      const slices = focus && files.find(f => f.path === targetPath)?.slices;
      // Only prune plain named bindings for bounded focus. Ambiguous imports keep the original plan.
      let used: Set<string> | undefined;
      if (slices && slices.some(s => s.startLine > 1 || s.endLine < targetFile.line_count)) {
        const lines = splitSourceLines(targetFile.content);
        const body = slices.flatMap(s => [
          ...s.enclosingSignatures, ...lines.slice(s.startLine - 1, s.endLine),
        ]).filter(line => !/^\s*import\s+[^;]+;\s*$/.test(line)).join('\n');
        if (body.trim()) used = new Set(body.match(/[\w$]+/g) ?? []);
      }
      for (const imp of imports) {
        const namedOnly = used !== undefined && !!imp.plainNamed && imp.names.length > 0;
        const names = namedOnly ? imp.names.filter(n => used?.has(n) || spec.identifiers.includes(n)) : imp.names;
        if (namedOnly && !names.length) continue;
        const depPath = resolveRelativeImport(targetPath, imp.specifier, fileMap, lowerFileMap);
        if (!depPath || excludedDeps.has(depPath) || isForbidden(depPath) || isTestFilePath(depPath)) continue;
        let acc = depAcc.get(depPath);
        if (!acc) {
          acc = { importedBy: new Set<string>(), importedNames: new Set<string>(), namedOnly };
          depAcc.set(depPath, acc);
        }
        acc.importedBy.add(targetPath);
        acc.namedOnly &&= namedOnly;
        for (const n of names) acc.importedNames.add(n);
      }
    }

    const specIdentSet = new Set(spec.identifiers.flatMap((id) => [id.toLowerCase(), id.split('.').pop()!.toLowerCase()]));
    const topSymStmt = db.prepare('SELECT path, name, qualified_name, kind, signature, start_line, end_line FROM symbols WHERE path = ? AND parent_name IS NULL ORDER BY start_line');
    const rankedDeps: Array<{
      file: FileRow;
      lines: string[];
      importedBy: string[];
      importedNames: string[];
      syms: SymRow[];
      matchHits: number;
    }> = [];

    for (const [depPath, acc] of depAcc) {
      const depFile = fileMap.get(depPath);
      if (!depFile) continue;
      const rawTopSyms = topSymStmt.all(depPath) as SymRow[];
      if (rawTopSyms.length === 0) continue;
      const lines = splitSourceLines(depFile.content);
      const exportedSyms = rawTopSyms.filter((s) => /^\s*export\b/.test(lines[s.start_line - 1] ?? ''));
      let syms = exportedSyms.length > 0 ? exportedSyms : rawTopSyms;
      const importedNameSet = new Set(acc.importedNames);
      if (acc.namedOnly && [...importedNameSet].every(n => exportedSyms.some(s => s.name === n))) {
        syms = exportedSyms.filter(s => importedNameSet.has(s.name) || specIdentSet.has(s.name.toLowerCase()));
      }
      let matchHits = 0;
      for (const s of syms) {
        if (importedNameSet.has(s.name) || specIdentSet.has(s.name.toLowerCase()) || specIdentSet.has(s.qualified_name.toLowerCase())) {
          matchHits += 1;
        }
      }
      rankedDeps.push({
        file: depFile,
        lines,
        importedBy: [...acc.importedBy].sort(),
        importedNames: [...acc.importedNames].sort(),
        syms,
        matchHits,
      });
    }

    rankedDeps.sort((a, b) =>
      b.importedBy.length - a.importedBy.length ||
      b.matchHits - a.matchHits ||
      a.file.path.localeCompare(b.file.path));

    for (const dep of rankedDeps.slice(0, Math.max(0, opts.max1HopDepFiles))) {
      const importedSet = new Set(dep.importedNames);
      const prioritized = [...dep.syms].sort((a, b) => {
        const aImp = importedSet.has(a.name) ? 1 : 0;
        const bImp = importedSet.has(b.name) ? 1 : 0;
        if (aImp !== bImp) return bImp - aImp;
        const aSpec = specIdentSet.has(a.name.toLowerCase()) || specIdentSet.has(a.qualified_name.toLowerCase()) ? 1 : 0;
        const bSpec = specIdentSet.has(b.name.toLowerCase()) || specIdentSet.has(b.qualified_name.toLowerCase()) ? 1 : 0;
        if (aSpec !== bSpec) return bSpec - aSpec;
        return a.start_line - b.start_line;
      }).slice(0, Math.max(0, opts.max1HopSymbolsPerFile));

      const signatures: DepSymbolSignature[] = prioritized
        .sort((a, b) => a.start_line - b.start_line)
        .map((s) => {
          const text = extractSymbolSkeleton(s, dep.lines);
          return {
            name: s.name,
            qualifiedName: s.qualified_name,
            kind: s.kind,
            startLine: s.start_line,
            endLine: s.end_line,
            text,
            tokens: estimateTokens(text),
            imported: importedSet.has(s.name),
          };
        });
      if (signatures.length === 0) continue;
      depSignatures.push({
        path: dep.file.path,
        language: dep.file.language,
        lineCount: dep.file.line_count,
        importedBy: dep.importedBy,
        importedNames: dep.importedNames,
        signatures,
        tokens: signatures.reduce((n, s) => n + s.tokens, 0),
      });
    }
    depSignatures.sort((a, b) => a.path.localeCompare(b.path));
  }

  if (mode === 'index-only' && !hasExplicitAllowed) {
    const candMap = new Map<string, { score: number; ranges: Array<{ startLine: number; endLine: number }> }>();
    const ftsQ = buildFtsOrQuery([...spec.identifiers, ...spec.keywords, ...splitWords(spec.title)]);
    if (ftsQ) {
      try {
        const rows = db.prepare('SELECT path, start_line, end_line, bm25(chunks_fts) AS rank FROM chunks_fts WHERE chunks_fts MATCH ? ORDER BY rank LIMIT 60').all(ftsQ) as Array<{ path: string; start_line: number; end_line: number; rank: number }>;
        for (const r of rows) {
          if (isForbidden(r.path)) continue;
          const entry = candMap.get(r.path) ?? { score: -r.rank, ranges: [] };
          entry.score = Math.max(entry.score, -r.rank);
          if (entry.ranges.length < 3) entry.ranges.push({ startLine: r.start_line, endLine: r.end_line });
          candMap.set(r.path, entry);
        }
      } catch { /* ignore */ }
    }
    if (candMap.size < opts.maxIndexOnlyCandidates) {
      const kwList = [...new Set([...spec.keywords, ...splitWords(spec.slug)])].map((k) => k.toLowerCase());
      for (const f of allFiles) {
        if (candMap.has(f.path) || isForbidden(f.path)) continue;
        const lowerPath = f.path.toLowerCase();
        const hits = kwList.filter((k) => lowerPath.includes(k)).length;
        if (hits > 0) candMap.set(f.path, { score: hits * 0.5, ranges: [{ startLine: 1, endLine: Math.min(25, f.line_count) }] });
      }
    }
    const topSymStmt = db.prepare('SELECT qualified_name FROM symbols WHERE path = ? ORDER BY start_line LIMIT 12');
    for (const [p, data] of [...candMap.entries()].sort((a, b) => b[1].score - a[1].score || a[0].localeCompare(b[0])).slice(0, opts.maxIndexOnlyCandidates)) {
      const f = fileMap.get(p);
      if (!f) continue;
      const topSymbols = (topSymStmt.all(p) as Array<{ qualified_name: string }>).map((s) => s.qualified_name);
      candidates.push({ path: p, language: f.language, lineCount: f.line_count, score: Number(data.score.toFixed(3)), topSymbols, snippetRanges: data.ranges });
    }
  }

  const fullScanLines = mode === 'sliced' ? files.reduce((n, f) => n + f.lineCount, 0) : candidates.reduce((n, c) => n + c.lineCount, 0);
  const fullScanTokens = mode === 'sliced'
    ? files.reduce((n, f) => n + f.fullFileTokens, 0)
    : candidates.reduce((n, c) => n + estimateTokens(fileMap.get(c.path)?.content ?? ''), 0);
  const sliceLines = files.reduce((n, f) => n + f.slices.reduce((m, s) => m + (s.endLine - s.startLine + 1), 0), 0);
  const sliceTokens = files.reduce((n, f) => n + f.tokens, 0);
  const compressionRatio = fullScanTokens > 0 ? Number((sliceTokens / fullScanTokens).toFixed(3)) : 1;
  const estimatedSteps = mode === 'index-only' ? Math.max(1, candidates.length) : Math.max(1, files.length + Math.ceil(sliceTokens / 6000));
  const warnings: string[] = [];
  if (sliceTokens > opts.budgetTokens) warnings.push(`Slice tokens (${sliceTokens}) exceed budget (${opts.budgetTokens}).`);
  if (estimatedSteps > opts.budgetSteps) warnings.push(`Estimated steps (${estimatedSteps}) exceed budget (${opts.budgetSteps}).`);
  if (unresolvedTargets.length > 0) warnings.push(`Unresolved target(s): ${unresolvedTargets.join(', ')}`);
  if (mode === 'index-only') warnings.push(hasExplicitAllowed ? 'No indexed files match Target Scope.' : 'Abstract or zero-target spec: emitted index-only candidates.');

  return {
    slug: spec.slug, title: spec.title, specificity: spec.specificity, mode,
    resolvedTargets, discoveredTests, unresolvedTargets, excludedForbidden, files, candidates,
    depSignatures,
    budget: {
      budgetTokens: opts.budgetTokens, budgetSteps: opts.budgetSteps, fullScanLines, fullScanTokens,
      sliceLines, sliceTokens, compressionRatio, estimatedSteps,
      withinBudget: sliceTokens <= opts.budgetTokens && estimatedSteps <= opts.budgetSteps, warnings,
    },
  };
}

// Focus is a projection of an already resolved plan, never a source of grants.
function focusPlan(db: SqliteDb, spec: ParsedSpecContext, baseline: CodeQueryPlan,
  options: CodePlanOptions | undefined, markdown: string): CodeQueryPlan | undefined {
  if (!spec.allowedFiles.length && !spec.allowedGlobs.length) return;
  const selected = new Map<string, RawRange[]>();
  let active = false, found = false, fence = '';
  for (const line of markdown.split(/\r?\n/)) {
    if (fence) {
      if (line.trim().startsWith(fence) && !line.trim().replaceAll(fence[0]!, '')) fence = '';
      continue;
    }
    const marker = /^\s*(`{3,}|~{3,})/.exec(line);
    if (marker) {
      if (active) return;
      fence = marker[1]!;
      continue;
    }
    if (/^#{1,6}\s/.test(line)) {
      active = line.trimEnd() === '## Context Focus';
      if (active && found) return;
      found ||= active;
      continue;
    }
    if (!active || !line.trim()) continue;
    const match = CONTEXT_FOCUS_ENTRY.exec(line.trimEnd());
    if (!match) return;
    const p = match[1]!, selector = match[2];
    const file = baseline.files.find(f => f.path === p);
    if (!file || !file.lineCount) return;
    let startLine = 1, endLine = file.lineCount;
    if (selector) {
      const range = /^(\d+)-(\d+)$/.exec(selector);
      if (/^test:\d+$/.test(selector)) {
        if (!isTestFilePath(p) || !['typescript', 'javascript'].includes(file.language)) return;
        startLine = Number(selector.slice(5));
        const row = db.prepare('SELECT content FROM files WHERE path = ?').get(p) as Pick<FileRow, 'content'>;
        endLine = testCallEnd(row.content, startLine) ?? 0;
      } else if (range) {
        startLine = Number(range[1]);
        endLine = Number(range[2]);
      } else {
        const rows = db.prepare('SELECT start_line, end_line FROM symbols WHERE path = ? AND qualified_name = ?').all(p, selector) as Pick<SymRow, 'start_line' | 'end_line'>[];
        if (rows.length !== 1) return;
        startLine = rows[0]!.start_line;
        endLine = rows[0]!.end_line;
      }
    }
    if (startLine < 1 || endLine < startLine || endLine > file.lineCount) return;
    const ranges = selected.get(p) ?? [];
    ranges.push({ startLine, endLine, strategy: 'symbol-exact', label: selector ?? 'full-file' });
    selected.set(p, ranges);
  }
  const targets = baseline.resolvedTargets.filter(p => selected.has(p));
  if (!targets.length) return;
  const tests = baseline.discoveredTests.filter(p => selected.has(p));
  const focused = planFiles(db, { ...spec, allowedFiles: targets, allowedGlobs: [] }, options, selected, tests);
  if (focused.unresolvedTargets.length || focused.excludedForbidden.length ||
      [...selected.keys()].some(p => !focused.files.some(f => f.path === p))) return;
  return focused;
}

// Match a single named module to its tests. Keep all explicit files, and use
// the original plan if another module or a test makes the selection ambiguous.
function inferModuleFocus(db: SqliteDb, spec: ParsedSpecContext, plan: CodeQueryPlan,
  options: CodePlanOptions | undefined): CodeQueryPlan | undefined {
  const title = spec.title.replace(/\s*\(`[^`]*`\)\s*$/, '');
  const words = new Set(splitWords(title));
  const tests = plan.files.filter(f => isTestFilePath(f.path));
  const sources = plan.files.filter(f => !isTestFilePath(f.path));
  const matches = sources.filter(f => ['typescript', 'javascript'].includes(f.language) &&
    words.has(path.parse(f.path).name.toLowerCase()));
  if (matches.length !== 1 || tests.length !== 1 || plan.unresolvedTargets.length || plan.excludedForbidden.length ||
      plan.files.some(f => /[`\r\n]/.test(f.path))) return;
  const target = matches[0]!, test = tests[0]!;
  const stem = path.parse(target.path).name;
  const read = db.prepare('SELECT content FROM files WHERE path = ?');
  const content = (f: PlannedFileEntry) => (read.get(f.path) as Pick<FileRow, 'content'>).content;
  const source = content(target), testSource = content(test);
  // A filename or symbol explicitly mentioned in the request outweighs a title match.
  const symbols = spec.identifiers.filter(id => /[a-z][A-Z]|[._]/.test(id));
  for (const file of sources) {
    if (file === target || spec.allowedFiles.includes(file.path)) continue;
    if (words.has(path.parse(file.path).name.toLowerCase()) || spec.targetHints.includes(file.path)) return;
    if (symbols.length) {
      const text = content(file);
      if (symbols.some(id => text.includes(id))) return;
    }
  }
  const rows = ['## Context Focus'];
  const add = (f: PlannedFileEntry, selector = '') => rows.push('- `' + f.path + '`' + (selector ? ' | ' + selector : ''));
  const exact = new Set(spec.allowedFiles.map(p => toPosix(p).toLowerCase()));
  if (exact.has(target.path.toLowerCase())) {
    if (!path.basename(test.path).toLowerCase().startsWith(stem.toLowerCase() + '-') ||
        !testSource.includes(path.basename(target.path, path.extname(target.path))) ||
        target.slices.some(s => s.strategy === 'full-small-file')) return;
    // Include local helper definitions referenced repeatedly in the selected windows.
    const calls = target.slices.map(s => s.text).join('\n').match(/\b\w+(?=\s*\()/g) ?? [];
    const lines = splitSourceLines(source);
    const anchors = lines.flatMap((line, i) => {
      const name = /^(?:export\s+)?const\s+(\w+)\s*=\s*(?:async\s*)?\(/.exec(line)?.[1];
      return name && calls.filter(call => call === name).length >= 2 ? [i] : [];
    });
    if (!anchors.length || anchors.length > 4) return;
    for (const s of target.slices) add(target, s.startLine + '-' + s.endLine);
    for (const i of anchors) {
      if (lines[i]!.trimEnd().endsWith(';')) {
        add(target, (i + 1) + '-' + (i + 1));
        continue;
      }
      const end = lines.findIndex((line, j) => j > i && /^\S/.test(line));
      if (end < 0 || end - i > 60 || !/^};\s*$/.test(lines[end]!)) return;
      add(target, Math.max(1, i - 24) + '-' + (end + 1));
    }
    add(test);
    for (const f of sources) {
      if (f === target) continue;
      if (exact.has(f.path.toLowerCase()) || ['javascript', 'typescript'].includes(f.language) ||
          source.includes(path.basename(f.path)) || testSource.includes(path.basename(f.path))) add(f);
    }
  } else {
    if (exact.size || stem.length < 5 || target.lineCount > 400 ||
        !target.slices.some(s => s.strategy === 'full-small-file')) return;
    const names = [...source.matchAll(/^export\s+(?:async\s+)?function\s+(\w+)\s*\(/gm)]
      .map(m => m[1]!).filter(n => n.toLowerCase().includes(stem.toLowerCase()) && testSource.includes(n + '('));
    if (!names.length) return;
    const lines = splitSourceLines(testSource);
    const cases = lines.flatMap((line, i) => {
      if (!/^\s*(?:it|test)\s*\(/.test(line) || !line.toLowerCase().includes(stem.toLowerCase())) return [];
      const end = testCallEnd(testSource, i + 1);
      return end && names.some(n => lines.slice(i, end).join('\n').includes(n + '(')) ? [i + 1] : [];
    });
    if (!cases.length || cases.length > 3) return;
    add(target);
    for (const s of test.slices) add(test, s.startLine + '-' + s.endLine);
    for (const start of cases) add(test, 'test:' + start);
  }
  return focusPlan(db, spec, plan, options, rows.join('\n'));
}

// Require independent evidence from the title and an existing regression test.
// Never search beyond the ordinary plan or discard explicitly named targets.
function inferTestedFocus(db: SqliteDb, spec: ParsedSpecContext, plan: CodeQueryPlan,
  options: CodePlanOptions | undefined): CodeQueryPlan | undefined {
  if (plan.mode !== 'sliced' || !spec.allowedGlobs.length || spec.allowedFiles.some(p => plan.resolvedTargets.includes(p)) ||
      plan.unresolvedTargets.length || plan.files.length < 3) return;
  const words = new Set(splitWords(spec.title.replace(/\s*\(`[^`]*`\)\s*$/, '')));
  if (words.size < 2) return;
  const symbols = db.prepare('SELECT name, qualified_name FROM symbols WHERE path = ? AND parent_name IS NULL');
  const matches: { path: string; name: string }[] = [];
  for (const file of plan.files) {
    if (file.role !== 'target' || isTestFilePath(file.path)) continue;
    for (const row of symbols.all(file.path) as Pick<SymRow, 'name' | 'qualified_name'>[]) {
      if (row.name !== row.qualified_name || !/^\w+$/.test(row.name)) continue;
      if (new Set(splitWords(row.name).filter(w => words.has(w))).size < 2) continue;
      if (matches.length && matches[0]!.path !== file.path) return;
      matches.push({ path: file.path, name: row.name });
    }
  }
  if (!matches.length || matches.length > 6 || /[`\r\n]/.test(matches[0]!.path)) return;
  const call = new RegExp('\\b(?:' + matches.map(m => m.name).join('|') + ')\\s*\\(');
  const content = db.prepare('SELECT content FROM files WHERE path = ?');
  const rows = ['## Context Focus', ...matches.map(m => '- `' + m.path + '` | ' + m.name)];
  for (const file of plan.files) {
    if (!isTestFilePath(file.path)) continue;
    const source = (content.get(file.path) as Pick<FileRow, 'content'>).content;
    if (!call.test(source)) continue;
    if (/[`\r\n]/.test(file.path)) return;
    rows.push('- `' + file.path + '`');
  }
  if (rows.length === matches.length + 1) return;
  return focusPlan(db, spec, plan, options, rows.join('\n'));
}

export function planSpecContext(params: {
  repoRoot: string; specMarkdown: string; specPath?: string; options?: CodePlanOptions;
  inferFocus?: boolean;
  acceptFocus?: (candidate: { index: CodeIndexSummary; plan: CodeQueryPlan }, baseline?: CodeQueryPlan) => boolean;
}): { index: CodeIndexSummary; plan: CodeQueryPlan } {
  const db = openInMemoryCodeIndex();
  try {
    const index = indexRepoInMemory(db, params.repoRoot);
    const spec = parseSpecForPlan(params.specMarkdown, params.specPath);
    const plan = buildCodePlan(db, spec, params.options);
    if (params.acceptFocus && params.specMarkdown.includes('## Context Focus')) {
      const focused = focusPlan(db, spec, plan, params.options, params.specMarkdown);
      if (focused && params.acceptFocus({ index, plan: focused })) return { index, plan: focused };
    } else if (params.acceptFocus && params.inferFocus) {
      const focused = inferTestedFocus(db, spec, plan, params.options) ??
        (plan.mode === 'sliced' && spec.allowedGlobs.length && plan.files.length >= 3
          ? inferModuleFocus(db, spec, plan, params.options) : undefined);
      if (focused && params.acceptFocus({ index, plan: focused }, plan)) return { index, plan: focused };
    }
    return { index, plan };
  } finally {
    db.close();
  }
}

export function formatPlanSummary(result: { index: CodeIndexSummary; plan: CodeQueryPlan }): string {
  const { index, plan } = result;
  const lines = [
    `Plan ${plan.slug} [${plan.specificity}/${plan.mode}] | indexed=${index.indexedFiles} files (${index.indexedSymbols} symbols, ${index.indexedChunks} chunks)`,
    `Targets: resolved=${plan.resolvedTargets.length} tests=${plan.discoveredTests.length} unresolved=${plan.unresolvedTargets.length} forbidden=${plan.excludedForbidden.length}`,
    `Budget: slices=${plan.budget.sliceLines}/${plan.budget.fullScanLines} lines, tokens=${plan.budget.sliceTokens}/${plan.budget.budgetTokens} (ratio=${plan.budget.compressionRatio}), steps=${plan.budget.estimatedSteps}/${plan.budget.budgetSteps} (${plan.budget.withinBudget ? 'WITHIN_BUDGET' : 'OVER_BUDGET'})`,
  ];
  for (const f of plan.files) lines.push(`- [${f.role}] ${f.path}: ${f.slices.length} slice(s), ${f.tokens} tokens`);
  for (const d of plan.depSignatures ?? []) lines.push(`- [1hop-sig] ${d.path}: ${d.signatures.length} sig(s), ${d.tokens} tokens`);
  for (const c of plan.candidates) lines.push(`- [candidate] ${c.path} (score=${c.score}, lines=${c.lineCount}): ${c.topSymbols.slice(0, 5).join(', ')}`);
  for (const w of plan.budget.warnings) lines.push(`WARN: ${w}`);
  return `${lines.join('\n')}\n`;
}
