import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FileLinkKind, ResolvedFileLinkInfo } from './markdown.js';

export interface FileLocation {
  startLine: number;
  startCol?: number | undefined;
  endLine?: number | undefined;
  endCol?: number | undefined;
}

export interface ParsedFileLinkTarget {
  raw: string;
  pathPart: string;
  isFileUrl: boolean;
  location?: FileLocation | undefined;
}

export interface ResolvedFileLink {
  absPath: string;
  kind: FileLinkKind;
  location?: FileLocation | undefined;
  source: 'file-url' | 'absolute' | 'workspace' | 'worktree';
}

export interface ResolveFileLinkOptions {
  preferredSlug?: string | undefined;
  worktreeDirs?: readonly string[] | undefined;
  rejectRelativeEscape?: boolean | undefined;
  throwOnInvalidUrl?: boolean | undefined;
}

export interface CachedCodeLinkResolverOptions {
  getPreferredSlug?: (() => string | undefined) | undefined;
  ttlMs?: number | undefined;
  maxEntries?: number | undefined;
  now?: (() => number) | undefined;
}

export class InvalidFileLinkUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidFileLinkUrlError';
  }
}

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg', '.ico', '.avif']);
const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov', '.m4v', '.mkv', '.avi', '.wmv', '.ogv', '.flv']);
const BINARY_EXTS = new Set([
  '.pdf', '.zip', '.gz', '.tgz', '.tar', '.bz2', '.xz', '.7z', '.rar', '.vsix', '.jar', '.war',
  '.exe', '.dll', '.so', '.dylib', '.pdb', '.obj', '.o', '.a', '.lib', '.wasm', '.bin', '.dat',
  '.class', '.pyc', '.sqlite', '.db', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.mp3', '.wav', '.ogg', '.flac', '.aac', '.m4a', '.opus', '.wma',
  '.ttf', '.otf', '.woff', '.woff2', '.eot',
]);
const CODE_TEXT_EXTS = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json', '.jsonc', '.jsonl', '.ndjson',
  '.md', '.mdx', '.txt', '.log', '.yml', '.yaml', '.toml', '.ini', '.cfg', '.conf', '.env',
  '.xml', '.html', '.htm', '.css', '.scss', '.less', '.sql', '.sh', '.bash', '.zsh',
  '.ps1', '.psm1', '.bat', '.cmd', '.py', '.pyi', '.rb', '.go', '.rs', '.java', '.kt', '.kts',
  '.cs', '.csproj', '.sln', '.fs', '.vb', '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hh',
  '.m', '.mm', '.swift', '.php', '.lua', '.r', '.scala', '.ex', '.exs', '.erl', '.hs', '.ml', '.clj',
  '.dart', '.gd', '.tscn', '.tres', '.shader', '.glsl', '.hlsl', '.wgsl', '.vue', '.svelte', '.astro',
  '.graphql', '.gql', '.proto', '.tf', '.hcl', '.csv', '.tsv', '.diff', '.patch', '.lock',
  '.gitignore', '.gitattributes', '.editorconfig', '.npmrc', '.nvmrc', '.dockerignore',
]);
const CODE_TEXT_BASENAMES = new Set([
  'makefile', 'dockerfile', 'jenkinsfile', 'gemfile', 'rakefile', 'procfile', 'justfile', 'vagrantfile',
  'license', 'readme', 'changelog', 'contributing', 'authors', 'notice',
]);

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const FRAGMENT_LINE_RE = /^L(\d+)(?:C(\d+))?(?:-L?(\d+)(?:C(\d+))?)?$/i;
const COLON_LINE_PATTERNS: ReadonlyArray<{ re: RegExp; hasStartCol: boolean; hasEndLine: boolean; hasEndCol: boolean }> = [
  { re: /:(\d+):(\d+)-(\d+):(\d+)$/, hasStartCol: true, hasEndLine: true, hasEndCol: true },
  { re: /:(\d+)-(\d+)$/, hasStartCol: false, hasEndLine: true, hasEndCol: false },
  { re: /:(\d+):(\d+)$/, hasStartCol: true, hasEndLine: false, hasEndCol: false },
  { re: /:(\d+)$/, hasStartCol: false, hasEndLine: false, hasEndCol: false },
];
const DISALLOWED_CODE_CHARS_RE = /[\r\n\x00-\x1f\x7f]/;
const NON_FILE_SCHEME_RE = /^(?:https?|ftp|ws|wss|mailto|tel|javascript|vbscript|data|blob|about|command|vscode|vscode-insiders):/i;
const SHELL_OP_OR_CODE_RE = /[|;&$<>"'`]|(?:\s=\s|==|=>|\(\)|[{}])/;
const CLI_COMMAND_PREFIX_RE = /^(?:npm|npx|pnpm|yarn|node|git|crucible|agy|codex|claude|vitest|tsc|rg|grep|find|ls|dir|cd|cat|echo|rm|cp|mv|mkdir|curl|powershell|pwsh|cmd|bash|sh)\s+/i;

function buildLocation(startLine: number, startCol?: number, endLine?: number, endCol?: number): FileLocation | undefined {
  if (!Number.isInteger(startLine) || startLine < 1) return undefined;
  const loc: FileLocation = { startLine };
  if (startCol !== undefined && Number.isInteger(startCol) && startCol >= 1) loc.startCol = startCol;
  if (endLine !== undefined && Number.isInteger(endLine) && endLine >= 1) loc.endLine = endLine;
  if (endCol !== undefined && Number.isInteger(endCol) && endCol >= 1) loc.endCol = endCol;
  return loc;
}

function extractCleanBasenameAndExt(filePath: string): { baseLower: string; ext: string } {
  const pathPart = parseFileLinkTarget(filePath)?.pathPart ?? filePath;
  const normalized = pathPart.replace(/\\/g, '/');
  const slashIdx = normalized.lastIndexOf('/');
  const base = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
  const baseLower = base.toLowerCase();
  const dotIdx = baseLower.lastIndexOf('.');
  const ext = dotIdx >= 0 ? baseLower.slice(dotIdx) : '';
  return { baseLower, ext };
}

/** Classifies a file path or link target into `'image' | 'video' | 'code' | 'file'`. */
export function classifyFileKind(filePath: string): FileLinkKind {
  const { baseLower, ext } = extractCleanBasenameAndExt(filePath);
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (CODE_TEXT_EXTS.has(ext) || CODE_TEXT_BASENAMES.has(baseLower)) return 'code';
  return 'file';
}

/** Returns `true` for images, videos, and known binary file extensions that must not open in a text editor. */
export function isNonTextFilePath(filePath: string): boolean {
  const { ext } = extractCleanBasenameAndExt(filePath);
  return IMAGE_EXTS.has(ext) || VIDEO_EXTS.has(ext) || BINARY_EXTS.has(ext);
}

/** Parses a file link target, extracting optional `<...>` wrapping, 1-based `#L...` / `:line` anchors, and `file://` flag. */
export function parseFileLinkTarget(rawTarget: string): ParsedFileLinkTarget | null {
  let work = rawTarget.trim();
  if (!work) return null;
  if (work.startsWith('<') && work.endsWith('>') && work.length >= 2) {
    work = work.slice(1, -1).trim();
  }
  if (!work) return null;

  const isFileUrl = /^file:\/\//i.test(work);
  let location: FileLocation | undefined;

  const hashIdx = work.indexOf('#');
  if (hashIdx >= 0) {
    const frag = work.slice(hashIdx + 1).trim();
    const fragMatch = FRAGMENT_LINE_RE.exec(frag);
    if (fragMatch) {
      location = buildLocation(
        Number.parseInt(fragMatch[1]!, 10),
        fragMatch[2] ? Number.parseInt(fragMatch[2], 10) : undefined,
        fragMatch[3] ? Number.parseInt(fragMatch[3], 10) : undefined,
        fragMatch[4] ? Number.parseInt(fragMatch[4], 10) : undefined,
      );
    }
    work = work.slice(0, hashIdx);
  }

  const queryIdx = work.indexOf('?');
  if (queryIdx >= 0) {
    work = work.slice(0, queryIdx);
  }

  if (!location) {
    for (const pattern of COLON_LINE_PATTERNS) {
      const m = pattern.re.exec(work);
      if (!m) continue;
      const prefix = work.slice(0, m.index);
      if (!prefix || /^[a-z]$/i.test(prefix) || /^file:\/\/\/?$/i.test(prefix)) continue;
      const nums = m.slice(1).map((v) => Number.parseInt(v, 10));
      const startLine = nums[0]!;
      if (startLine < 1) continue;
      let idx = 1;
      const startCol = pattern.hasStartCol ? nums[idx++] : undefined;
      const endLine = pattern.hasEndLine ? nums[idx++] : undefined;
      const endCol = pattern.hasEndCol ? nums[idx++] : undefined;
      location = buildLocation(startLine, startCol, endLine, endCol);
      work = prefix;
      break;
    }
  }

  work = work.trim();
  if (!work) return null;
  return {
    raw: rawTarget,
    pathPart: work,
    isFileUrl,
    ...(location ? { location } : {}),
  };
}

/** Normalizes 2-slash Windows `file://C:/...`, `file://localhost/...`, backslashes, and unencoded spaces before `fileURLToPath`. */
export function normalizeFileUrlToPath(rawUrl: string): string {
  let work = rawUrl.trim();
  if (work.startsWith('<') && work.endsWith('>') && work.length >= 2) {
    work = work.slice(1, -1).trim();
  }
  if (!/^file:\/\//i.test(work) || CONTROL_CHAR_RE.test(work)) {
    throw new InvalidFileLinkUrlError(`Invalid file URL: ${rawUrl}`);
  }
  let normalized = work.replace(/\\/g, '/');
  if (/^file:\/\/[a-z]:\//i.test(normalized)) {
    normalized = `file:///${normalized.slice('file://'.length)}`;
  }
  normalized = normalized.replace(/ /g, '%20');
  try {
    return fileURLToPath(normalized);
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new InvalidFileLinkUrlError(`Invalid file URL "${rawUrl}": ${detail}`);
  }
}

/** Lists active `.crucible-runtime/worktrees/<slug>` directories ordered by preferred slug, status `updatedAt` desc, then alphabetically. */
export function listCandidateWorktreeDirs(repoRoot: string, preferredSlug?: string): string[] {
  const wtRoot = path.join(repoRoot, '.crucible-runtime', 'worktrees');
  if (!fs.existsSync(wtRoot)) return [];

  const slugToDir = new Map<string, string>();
  try {
    for (const entry of fs.readdirSync(wtRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      slugToDir.set(entry.name, path.join(wtRoot, entry.name));
    }
  } catch {
    return [];
  }
  if (slugToDir.size === 0) return [];

  const statusMeta = new Map<string, { ms: number; iso: string }>();
  const statusDir = path.join(repoRoot, '.crucible-runtime', 'status');
  if (fs.existsSync(statusDir)) {
    try {
      for (const file of fs.readdirSync(statusDir)) {
        if (!file.endsWith('.json')) continue;
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(statusDir, file), 'utf8')) as {
            slug?: unknown;
            updatedAt?: unknown;
          };
          const slug = typeof parsed.slug === 'string' && parsed.slug ? parsed.slug : file.slice(0, -5);
          if (!slugToDir.has(slug) || typeof parsed.updatedAt !== 'string') continue;
          const ms = Date.parse(parsed.updatedAt);
          if (Number.isFinite(ms)) {
            statusMeta.set(slug, { ms, iso: parsed.updatedAt });
          }
        } catch {
          /* ignore malformed status JSON */
        }
      }
    } catch {
      /* ignore unreadable status directory */
    }
  }

  const ordered: string[] = [];
  const used = new Set<string>();
  if (preferredSlug && slugToDir.has(preferredSlug)) {
    ordered.push(slugToDir.get(preferredSlug)!);
    used.add(preferredSlug);
  }

  const remaining = [...slugToDir.keys()].filter((slug) => !used.has(slug));
  const withStatus = remaining
    .filter((slug) => statusMeta.has(slug))
    .sort((a, b) => {
      const sa = statusMeta.get(a)!;
      const sb = statusMeta.get(b)!;
      return sb.ms - sa.ms || sb.iso.localeCompare(sa.iso) || a.localeCompare(b);
    });
  const withoutStatus = remaining.filter((slug) => !statusMeta.has(slug)).sort((a, b) => a.localeCompare(b));

  for (const slug of [...withStatus, ...withoutStatus]) {
    ordered.push(slugToDir.get(slug)!);
  }
  return ordered;
}

function isExistingFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isInsideDir(baseDir: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(baseDir), path.resolve(candidate));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function findExistingWithDecode(baseDir: string | null, rawPath: string, enforceInsideBase: boolean): string | null {
  const candidates = [rawPath];
  if (rawPath.includes('%')) {
    try {
      const decoded = decodeURIComponent(rawPath);
      if (decoded !== rawPath) candidates.push(decoded);
    } catch {
      /* ignore malformed URI escape */
    }
  }
  for (const cand of candidates) {
    const normalized = cand.replace(/[\\/]+/g, path.sep);
    const resolved = baseDir ? path.resolve(baseDir, normalized) : path.resolve(normalized);
    if (enforceInsideBase && baseDir) {
      const posixNorm = path.posix.normalize(cand.replace(/\\/g, '/'));
      if (posixNorm === '..' || posixNorm.startsWith('../') || !isInsideDir(baseDir, resolved)) continue;
    }
    if (isExistingFile(resolved)) return resolved;
  }
  return null;
}

/** Resolves a link target across `file://` URLs, absolute paths, workspace root, and active worktrees. */
export function resolveFileLinkPath(
  repoRoot: string,
  target: string | ParsedFileLinkTarget,
  options?: ResolveFileLinkOptions,
): ResolvedFileLink | null {
  const parsed = typeof target === 'string' ? parseFileLinkTarget(target) : target;
  if (!parsed) return null;

  if (parsed.isFileUrl) {
    let absPath: string;
    try {
      absPath = normalizeFileUrlToPath(parsed.pathPart);
    } catch (err) {
      if (options?.throwOnInvalidUrl) throw err;
      return null;
    }
    if (!isExistingFile(absPath)) return null;
    return {
      absPath,
      kind: classifyFileKind(absPath),
      ...(parsed.location ? { location: parsed.location } : {}),
      source: 'file-url',
    };
  }

  const isAbs = path.isAbsolute(parsed.pathPart) || /^[a-z]:[\\/]/i.test(parsed.pathPart);
  if (isAbs) {
    const absHit = findExistingWithDecode(null, parsed.pathPart, false);
    if (!absHit) return null;
    return {
      absPath: absHit,
      kind: classifyFileKind(absHit),
      ...(parsed.location ? { location: parsed.location } : {}),
      source: 'absolute',
    };
  }

  const wsHit = findExistingWithDecode(repoRoot, parsed.pathPart, Boolean(options?.rejectRelativeEscape));
  if (wsHit) {
    return {
      absPath: wsHit,
      kind: classifyFileKind(wsHit),
      ...(parsed.location ? { location: parsed.location } : {}),
      source: 'workspace',
    };
  }

  const wtDirs = options?.worktreeDirs ?? listCandidateWorktreeDirs(repoRoot, options?.preferredSlug);
  for (const wtDir of wtDirs) {
    const wtHit = findExistingWithDecode(wtDir, parsed.pathPart, true);
    if (wtHit) {
      return {
        absPath: wtHit,
        kind: classifyFileKind(wtHit),
        ...(parsed.location ? { location: parsed.location } : {}),
        source: 'worktree',
      };
    }
  }

  return null;
}

function isPlausibleCodeFileRef(trimmed: string): boolean {
  if (!trimmed || trimmed.length > 320) return false;
  if (trimmed.startsWith('-')) return false;
  if (DISALLOWED_CODE_CHARS_RE.test(trimmed)) return false;
  if (NON_FILE_SCHEME_RE.test(trimmed)) return false;
  if (SHELL_OP_OR_CODE_RE.test(trimmed)) return false;
  if (CLI_COMMAND_PREFIX_RE.test(trimmed)) return false;
  return true;
}

/** Creates a TTL-bounded cached resolver for inline backtick file references (`resolveCodeLink`). */
export function createCachedCodeLinkResolver(
  repoRoot: string,
  options?: CachedCodeLinkResolverOptions,
): (rawCode: string) => ResolvedFileLinkInfo | null {
  const ttlMs = options?.ttlMs ?? 2000;
  const maxEntries = Math.max(1, options?.maxEntries ?? 512);
  const nowFn = options?.now ?? Date.now;

  const worktreeCache = new Map<string, { expiresAt: number; dirs: string[] }>();
  const lookupCache = new Map<string, { expiresAt: number; value: ResolvedFileLinkInfo | null }>();

  const getWorktreeDirs = (preferredSlug: string | undefined, now: number): string[] => {
    const wtKey = preferredSlug ?? '';
    const cached = worktreeCache.get(wtKey);
    if (cached && cached.expiresAt > now) return cached.dirs;
    const dirs = listCandidateWorktreeDirs(repoRoot, preferredSlug);
    worktreeCache.set(wtKey, { expiresAt: now + ttlMs, dirs });
    return dirs;
  };

  const setLookupCache = (key: string, value: ResolvedFileLinkInfo | null, now: number): void => {
    if (lookupCache.size >= maxEntries && !lookupCache.has(key)) {
      for (const [k, entry] of lookupCache) {
        if (entry.expiresAt <= now) lookupCache.delete(k);
      }
      while (lookupCache.size >= maxEntries) {
        const oldest = lookupCache.keys().next().value;
        if (oldest === undefined) break;
        lookupCache.delete(oldest);
      }
    }
    lookupCache.set(key, { expiresAt: now + ttlMs, value });
  };

  return (rawCode: string): ResolvedFileLinkInfo | null => {
    const trimmed = rawCode.trim();
    if (!isPlausibleCodeFileRef(trimmed)) return null;

    const now = nowFn();
    const preferredSlug = options?.getPreferredSlug?.();
    const cacheKey = `${preferredSlug ?? ''}\0${trimmed}`;
    const hit = lookupCache.get(cacheKey);
    if (hit && hit.expiresAt > now) return hit.value;

    const worktreeDirs = getWorktreeDirs(preferredSlug, now);
    const resolved = resolveFileLinkPath(repoRoot, trimmed, {
      preferredSlug,
      worktreeDirs,
      rejectRelativeEscape: true,
    });
    const value: ResolvedFileLinkInfo | null = resolved ? { target: trimmed, kind: resolved.kind } : null;
    setLookupCache(cacheKey, value, now);
    return value;
  };
}
