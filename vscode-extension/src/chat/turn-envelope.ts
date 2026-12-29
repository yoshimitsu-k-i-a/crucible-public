import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveWorkspacePaths } from '../shared/project-paths.js';

export interface TurnEnvelopeOptions {
  allowGlobs?: readonly string[] | undefined;
  protectedPaths?: readonly string[] | undefined;
  ignorePaths?: readonly string[] | undefined;
  maxPreDirtyBackupBytes?: number | undefined;
  quarantineDir?: string | undefined;
  gitTimeoutMs?: number | undefined;
  execGit?: ((repoRoot: string, args: string[], timeoutMs: number) => string | null) | undefined;
}

export interface TurnEnvelopeSnapshot {
  capturedAt: number;
  headSha: string | null;
  dirtyEntries: Record<string, { status: string; sha256: string | null; backupContent?: Buffer }>;
  sensitiveHashes: Record<string, string>;
}

export interface TurnEnvelopeViolation {
  path: string;
  kind: 'disallowed-new' | 'disallowed-modified' | 'disallowed-deleted' | 'sensitive-modified' | 'protected-spec-modified' | 'protected-spec-deleted';
  action: 'reverted' | 'quarantined-and-removed' | 'warned-only';
  quarantinePath?: string;
  detail: string;
}

export interface TurnEnvelopeReport {
  violations: TurnEnvelopeViolation[];
  allowedWrites: string[];
  headMoved: boolean;
  skippedSensitiveCheck: boolean;
  warningMarkdown: string;
}

type GitExec = (repoRoot: string, args: string[], timeoutMs: number) => string | null;
const DEFAULT_MAX_BACKUP_BYTES = 512 * 1024;
const DEFAULT_MAX_QUARANTINE_BYTES = 2 * 1024 * 1024;
const DEFAULT_QUARANTINE_DIR = '.crucible-runtime/turn-envelope-quarantine';
const DEFAULT_GIT_TIMEOUT_MS = 1500;
const HASH_CHUNK_BYTES = 64 * 1024;

function defaultExecGit(repoRoot: string, args: string[], timeoutMs: number): string | null {
  try {
    return execFileSync('git', args, {
      cwd: repoRoot, timeout: timeoutMs, encoding: 'utf8', windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024,
    });
  } catch { return null; }
}

const cmpPath = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
const isRuntimeRelPath = (relPath: string): boolean => {
  const lower = relPath.toLowerCase();
  return lower === '.crucible-runtime' || lower.startsWith('.crucible-runtime/');
};

function normalizeRelPath(raw: string): string[] | null {
  if (typeof raw !== 'string' || raw.includes('\0')) return null;
  const t = raw.trim();
  if (!t || t.startsWith('/') || t.startsWith('\\') || /^[a-zA-Z]:/.test(t) || path.posix.isAbsolute(t) || path.win32.isAbsolute(t)) {
    return null;
  }
  let slash = t.replace(/\\/g, '/');
  while (slash.startsWith('./')) slash = slash.slice(2);
  if (!slash) return null;
  const segs = slash.split('/');
  if (segs.some((s) => !s || s === '.' || s === '..')) return null;
  const head = segs[0]!.toLowerCase();
  return head === '.git' || head === '.crucible-runtime' ? null : segs;
}

/** Returns true only for single-level `*.md` paths under `specs/`, `<specsDirRel>/`, or `docs/knowledge/`. */
export function isAllowedConsultationWritePath(relPath: string, specsDirRel?: string): boolean {
  const segs = normalizeRelPath(relPath);
  if (!segs) return false;
  const last = segs[segs.length - 1]!;
  if (!last.endsWith('.md') || last.length <= 3) return false;
  if (segs.length === 2 && segs[0] === 'specs') return true;
  if (segs.length === 3 && segs[0] === 'docs' && segs[1] === 'knowledge') return true;
  if (specsDirRel) {
    const specsSegs = normalizeRelPath(specsDirRel.trim().replace(/[/\\]+$/, ''));
    if (specsSegs && segs.length === specsSegs.length + 1) return specsSegs.every((s, idx) => segs[idx] === s);
  }
  return false;
}

function globToRegExp(glob: string): RegExp | null {
  const segs = normalizeRelPath(glob.replace(/\*\*/g, '__GS__').replace(/\*/g, '__S__').replace(/\?/g, '__Q__'));
  if (!segs) return null;
  const norm = segs.join('/').replace(/__GS__/g, '**').replace(/__S__/g, '*').replace(/__Q__/g, '?');
  let re = '^';
  for (let i = 0; i < norm.length; i += 1) {
    const ch = norm[i]!;
    if (ch === '*' && norm[i + 1] === '*') {
      re += norm[i + 2] === '/' ? ((i += 2), '(?:.*/)?') : ((i += 1), '.*');
    } else if (ch === '*') re += '[^/]*';
    else if (ch === '?') re += '[^/]';
    else re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`${re}$`);
}

function resolveRealpathWithTail(absPath: string): string | null {
  let cur = path.resolve(absPath);
  const tail: string[] = [];
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

/** Normalizes a repo-relative or in-repo absolute path into a forward-slash repo-relative path. */
export function normalizeEnvelopeRepoPath(repoRoot: string, rawPath: string): string | null {
  if (typeof rawPath !== 'string' || rawPath.includes('\0')) return null;
  const trimmed = rawPath.trim();
  if (!trimmed || /^[a-zA-Z]:(?![\\/])/.test(trimmed)) return null;
  if (process.platform !== 'win32' && /^[a-zA-Z]:/.test(trimmed)) return null;

  const slashInput = process.platform === 'win32' ? trimmed : trimmed.replace(/\\/g, '/');
  const rootAbs = path.resolve(repoRoot);
  const candidateAbs = path.isAbsolute(slashInput)
    ? path.resolve(slashInput)
    : path.resolve(rootAbs, slashInput);

  const directRel = path.relative(rootAbs, candidateAbs);
  const directSegs = directRel && !path.isAbsolute(directRel) ? normalizeRelPath(directRel) : null;

  try {
    const rootReal = fs.realpathSync(rootAbs);
    const targetReal = resolveRealpathWithTail(candidateAbs);
    if (!targetReal) return null;
    const realRel = path.relative(rootReal, targetReal);
    const realSegs = realRel && !path.isAbsolute(realRel) ? normalizeRelPath(realRel) : null;
    if (!realSegs) return null;
    return (directSegs ?? realSegs).join('/');
  } catch {
    return directSegs ? directSegs.join('/') : null;
  }
}

function normalizeProtectedPath(raw: string): string | null {
  const segs = normalizeRelPath(raw);
  return segs ? cmpPath(segs.join('/')) : null;
}

function isPathAllowed(relPath: string, specsDirRel: string, allowGlobs?: readonly string[]): boolean {
  if (!allowGlobs) return isAllowedConsultationWritePath(relPath, specsDirRel);
  const segs = normalizeRelPath(relPath);
  if (!segs) return false;
  const norm = segs.join('/');
  return allowGlobs.some((g) => globToRegExp(g)?.test(norm) ?? false);
}

function resolveInsideRepo(repoRoot: string, relPath: string, allowDotGit = false): string | null {
  const norm = relPath.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  if (!norm || norm.includes('\0') || path.isAbsolute(norm) || /^[a-zA-Z]:/.test(norm)) return null;
  const segs = norm.split('/');
  if (segs.some((s) => !s || s === '.' || s === '..')) return null;
  if (!allowDotGit && segs[0]?.toLowerCase() === '.git') return null;
  const rootAbs = path.resolve(repoRoot);
  const abs = path.resolve(rootAbs, ...segs);
  const rel = path.relative(rootAbs, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  try {
    const rootReal = cmpPath(fs.realpathSync(rootAbs));
    if (fs.existsSync(abs)) {
      const targetReal = cmpPath(fs.realpathSync(abs));
      if (targetReal !== rootReal && !targetReal.startsWith(`${rootReal}${path.sep}`)) return null;
    }
    return abs;
  } catch { return null; }
}

function hashRegularFile(absPath: string, maxBackupBytes?: number): { sha256: string | null; backupContent?: Buffer } {
  let fd: number | undefined;
  try {
    const st = fs.lstatSync(absPath);
    if (!st.isFile() || st.isSymbolicLink()) return { sha256: null };
    if (maxBackupBytes !== undefined && st.size <= maxBackupBytes) {
      const buf = fs.readFileSync(absPath);
      return { sha256: createHash('sha256').update(buf).digest('hex'), backupContent: buf };
    }
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    fd = fs.openSync(absPath, 'r');
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, chunk, 0, HASH_CHUNK_BYTES, null)) > 0) {
      hash.update(bytesRead === HASH_CHUNK_BYTES ? chunk : chunk.subarray(0, bytesRead));
    }
    return { sha256: hash.digest('hex') };
  } catch { return { sha256: null }; }
  finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } } }
}

function normalizePorcelainPath(raw: string): string | null {
  let norm = raw.replace(/\\/g, '/');
  while (norm.startsWith('./')) norm = norm.slice(2);
  if (!norm || norm.includes('\0')) return null;
  const segs = norm.split('/');
  return segs.some((s) => !s || s === '.' || s === '..') ? null : norm;
}

function parsePorcelainZ(raw: string): Map<string, string> {
  const out = new Map<string, string>();
  const tokens = raw.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const rec = tokens[i];
    if (!rec || rec.length < 4) continue;
    const status = rec.slice(0, 2);
    const dest = normalizePorcelainPath(rec.slice(3));
    if (dest && !isRuntimeRelPath(dest)) out.set(dest, status);
    if (status.includes('R') || status.includes('C')) {
      const origRaw = tokens[++i];
      if (status.includes('R') && origRaw) {
        const orig = normalizePorcelainPath(origRaw);
        if (orig && !isRuntimeRelPath(orig) && !out.has(orig)) out.set(orig, 'D ');
      }
    }
  }
  return out;
}

function collectDirtyEntries(
  repoRoot: string, execGit: GitExec, gitTimeoutMs: number, maxBackupBytes?: number,
): TurnEnvelopeSnapshot['dirtyEntries'] {
  const out: TurnEnvelopeSnapshot['dirtyEntries'] = {};
  const raw = execGit(repoRoot, ['status', '--porcelain', '-z', '-uall'], gitTimeoutMs);
  if (!raw) return out;
  for (const [relPath, status] of parsePorcelainZ(raw).entries()) {
    const abs = resolveInsideRepo(repoRoot, relPath);
    const hashed = abs ? hashRegularFile(abs, maxBackupBytes) : { sha256: null };
    out[relPath] = {
      status, sha256: hashed.sha256,
      ...(hashed.backupContent !== undefined ? { backupContent: hashed.backupContent } : {}),
    };
  }
  return out;
}

function collectSensitiveHashes(repoRoot: string): Record<string, string> {
  const hashes: Record<string, string> = {};
  const addFile = (relPath: string, allowDotGit: boolean): void => {
    const abs = resolveInsideRepo(repoRoot, relPath, allowDotGit);
    const sha = abs ? hashRegularFile(abs).sha256 : null;
    if (sha) hashes[relPath] = sha;
  };
  const scanDir = (dirRel: string, allowDotGit: boolean, predicate: (name: string) => boolean): void => {
    const absDir = resolveInsideRepo(repoRoot, dirRel, allowDotGit);
    if (!absDir) return;
    try {
      for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
        if (entry.isFile() && predicate(entry.name)) addFile(`${dirRel}/${entry.name}`, allowDotGit);
      }
    } catch { /* ignore */ }
  };
  addFile('.git/config', true);
  addFile('.crucible-runtime/crucible.db', false);
  scanDir('.git/hooks', true, (n) => !n.endsWith('.sample'));
  scanDir('.crucible-runtime/status', false, (n) => n.endsWith('.json'));
  return hashes;
}

function quarantineFile(
  repoRoot: string, relPath: string, absSource: string, quarantineBase: string, runStamp: string,
): string | undefined {
  try {
    const st = fs.lstatSync(absSource);
    if (!st.isFile() || st.isSymbolicLink() || st.size > DEFAULT_MAX_QUARANTINE_BYTES) return undefined;
    const targetAbs = path.resolve(quarantineBase, runStamp, ...relPath.split('/'));
    const qRelCheck = path.relative(quarantineBase, targetAbs);
    if (!qRelCheck || qRelCheck.startsWith('..') || path.isAbsolute(qRelCheck)) return undefined;
    fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
    fs.copyFileSync(absSource, targetAbs);
    const relFromRoot = path.relative(path.resolve(repoRoot), targetAbs);
    return relFromRoot && !relFromRoot.startsWith('..') && !path.isAbsolute(relFromRoot)
      ? relFromRoot.replace(/\\/g, '/') : targetAbs.replace(/\\/g, '/');
  } catch { return undefined; }
}

function restoreTrackedFile(repoRoot: string, relPath: string, execGit: GitExec, gitTimeoutMs: number): boolean {
  if (execGit(repoRoot, ['restore', '--staged', '--worktree', '--', relPath], gitTimeoutMs) !== null) return true;
  execGit(repoRoot, ['reset', '-q', 'HEAD', '--', relPath], gitTimeoutMs);
  return execGit(repoRoot, ['checkout', '--', relPath], gitTimeoutMs) !== null;
}

function removeFileSafe(absPath: string): boolean {
  try {
    if (!fs.existsSync(absPath)) return true;
    const st = fs.lstatSync(absPath);
    if (!st.isFile() && !st.isSymbolicLink()) return false;
    fs.rmSync(absPath, { force: true });
    return !fs.existsSync(absPath);
  } catch { return false; }
}

const makeViolation = (
  p: string, kind: TurnEnvelopeViolation['kind'], action: TurnEnvelopeViolation['action'], detail: string, quarantinePath?: string,
): TurnEnvelopeViolation => ({ path: p, kind, action, detail, ...(quarantinePath ? { quarantinePath } : {}) });

function removeDisallowedFile(
  abs: string | null, relPath: string, kind: TurnEnvelopeViolation['kind'], label: string, qPath?: string,
): TurnEnvelopeViolation {
  const removed = abs ? removeFileSafe(abs) : false;
  return makeViolation(
    relPath, kind, removed ? 'quarantined-and-removed' : 'warned-only',
    removed ? `Quarantined and removed ${label}.` : `Failed to remove ${label}.`, qPath,
  );
}

function formatWarningMarkdown(violations: readonly TurnEnvelopeViolation[]): string {
  if (violations.length === 0) return '';
  const hasProtected = violations.some((v) => v.kind === 'protected-spec-modified' || v.kind === 'protected-spec-deleted');
  const protectedNote = hasProtected
    ? ' Other chat sessions\' active `specs/*.md` files are protected from modification or deletion.'
    : '';
  const header = `⚠️ **Turn Envelope Violation (${violations.length})**: Consultation Room edits are restricted to \`specs/*.md\` and \`docs/knowledge/*.md\`.${protectedNote}`;
  return [header, ...violations.map((v) => {
    const qSuffix = v.quarantinePath ? ` (quarantined: \`${v.quarantinePath}\`)` : '';
    return `- \`${v.path}\` [${v.kind}] → \`${v.action}\`${qSuffix}: ${v.detail}`;
  })].join('\n');
}

/** Refreshes `snapshot.dirtyEntries` for specific paths from current git/disk state. */
export function rebaseTurnEnvelopeSnapshotPaths(
  repoRoot: string,
  snapshot: TurnEnvelopeSnapshot,
  relPaths: readonly string[],
  options?: Pick<TurnEnvelopeOptions, 'maxPreDirtyBackupBytes' | 'gitTimeoutMs' | 'execGit'>,
): boolean {
  const uniqueByCmp = new Map<string, string>();
  for (const raw of relPaths) {
    const norm = normalizeEnvelopeRepoPath(repoRoot, raw);
    if (!norm) continue;
    const key = cmpPath(norm);
    if (!uniqueByCmp.has(key)) uniqueByCmp.set(key, norm);
  }
  if (uniqueByCmp.size === 0) return true;

  const execGit = options?.execGit ?? defaultExecGit;
  const gitTimeoutMs = options?.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const maxBackupBytes = options?.maxPreDirtyBackupBytes ?? DEFAULT_MAX_BACKUP_BYTES;
  const raw = execGit(repoRoot, ['status', '--porcelain', '-z', '-uall', '--', ...uniqueByCmp.values()], gitTimeoutMs);
  if (raw === null) return false;

  const parsedByCmp = new Map<string, { relPath: string; status: string }>();
  for (const [relPath, status] of parsePorcelainZ(raw).entries()) {
    parsedByCmp.set(cmpPath(relPath), { relPath, status });
  }

  for (const existingKey of Object.keys(snapshot.dirtyEntries)) {
    if (uniqueByCmp.has(cmpPath(existingKey))) {
      delete snapshot.dirtyEntries[existingKey];
    }
  }

  for (const key of uniqueByCmp.keys()) {
    const hit = parsedByCmp.get(key);
    if (!hit) continue;
    const abs = resolveInsideRepo(repoRoot, hit.relPath);
    const hashed = abs ? hashRegularFile(abs, maxBackupBytes) : { sha256: null };
    snapshot.dirtyEntries[hit.relPath] = {
      status: hit.status,
      sha256: hashed.sha256,
      ...(hashed.backupContent !== undefined ? { backupContent: hashed.backupContent } : {}),
    };
  }
  return true;
}

/** Captures a parallel-safe pre-turn snapshot of dirty working-tree files and sensitive paths. */
export function captureTurnEnvelope(repoRoot: string, options?: TurnEnvelopeOptions): TurnEnvelopeSnapshot {
  const execGit = options?.execGit ?? defaultExecGit;
  const gitTimeoutMs = options?.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const headSha = execGit(repoRoot, ['rev-parse', 'HEAD'], gitTimeoutMs)?.trim() || null;
  return {
    capturedAt: Date.now(),
    headSha,
    dirtyEntries: collectDirtyEntries(repoRoot, execGit, gitTimeoutMs, options?.maxPreDirtyBackupBytes ?? DEFAULT_MAX_BACKUP_BYTES),
    sensitiveHashes: collectSensitiveHashes(repoRoot),
  };
}

/** Diffs post-turn workspace state against `before`, quarantining/reverting disallowed edits. */
export function enforceTurnEnvelope(
  repoRoot: string, before: TurnEnvelopeSnapshot, options?: TurnEnvelopeOptions & { concurrentWaveActive?: boolean },
): TurnEnvelopeReport {
  const execGit = options?.execGit ?? defaultExecGit;
  const gitTimeoutMs = options?.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const afterHeadSha = execGit(repoRoot, ['rev-parse', 'HEAD'], gitTimeoutMs)?.trim() || null;
  const headMoved = Boolean(before.headSha && afterHeadSha && before.headSha !== afterHeadSha);
  const skippedSensitiveCheck = headMoved || Boolean(options?.concurrentWaveActive);
  const afterDirty = collectDirtyEntries(repoRoot, execGit, gitTimeoutMs);
  const afterSensitive = collectSensitiveHashes(repoRoot);
  const specsDir = resolveWorkspacePaths(repoRoot).specsDir;
  const rawQDir = options?.quarantineDir ?? DEFAULT_QUARANTINE_DIR;
  const quarantineBase = path.isAbsolute(rawQDir) ? rawQDir : path.resolve(repoRoot, rawQDir);
  const runStamp = `${Date.now()}-${randomBytes(4).toString('hex')}`;
  const violations: TurnEnvelopeViolation[] = [];
  const allowedWrites: string[] = [];
  const protectedSet = new Set<string>();
  for (const p of options?.protectedPaths ?? []) {
    const norm = normalizeProtectedPath(p);
    if (norm) protectedSet.add(norm);
  }
  const isPathProtected = (relPath: string): boolean => {
    if (protectedSet.size === 0) return false;
    const norm = normalizeProtectedPath(relPath);
    return norm !== null && protectedSet.has(norm);
  };
  const ignoredSet = new Set<string>();
  for (const p of options?.ignorePaths ?? []) {
    const norm = normalizeProtectedPath(p);
    if (norm) ignoredSet.add(norm);
  }
  const isPathIgnored = (relPath: string): boolean => {
    if (ignoredSet.size === 0) return false;
    const norm = normalizeProtectedPath(relPath);
    return norm !== null && ignoredSet.has(norm);
  };

  for (const relPath of Object.keys(afterDirty).sort()) {
    if (isPathIgnored(relPath)) continue;
    const afterEntry = afterDirty[relPath]!;
    const beforeEntry = before.dirtyEntries[relPath];
    if (beforeEntry && beforeEntry.sha256 === afterEntry.sha256) continue;
    const isProtected = isPathProtected(relPath);
    if (!isProtected && isPathAllowed(relPath, specsDir, options?.allowGlobs)) { allowedWrites.push(relPath); continue; }

    const abs = resolveInsideRepo(repoRoot, relPath);
    const qPath = abs && afterEntry.sha256 !== null ? quarantineFile(repoRoot, relPath, abs, quarantineBase, runStamp) : undefined;
    const isDeleted = afterEntry.sha256 === null || afterEntry.status.includes('D');
    const changeKind: TurnEnvelopeViolation['kind'] = isProtected
      ? (isDeleted ? 'protected-spec-deleted' : 'protected-spec-modified')
      : (isDeleted ? 'disallowed-deleted' : 'disallowed-modified');

    if (beforeEntry) {
      let restoredPreDirty = false;
      if (beforeEntry.backupContent !== undefined && abs) {
        try {
          if (afterEntry.status[0] !== ' ' && afterEntry.status[0] !== '?') {
            execGit(repoRoot, ['reset', '-q', 'HEAD', '--', relPath], gitTimeoutMs);
          }
          fs.mkdirSync(path.dirname(abs), { recursive: true });
          fs.writeFileSync(abs, beforeEntry.backupContent);
          restoredPreDirty = true;
        } catch { /* fall through to warned-only */ }
      }
      violations.push(makeViolation(
        relPath, changeKind, restoredPreDirty ? 'reverted' : 'warned-only',
        restoredPreDirty
          ? (isProtected ? 'Restored pre-turn protected spec file content.' : 'Restored pre-turn dirty file content.')
          : (isProtected ? 'Pre-existing protected spec modified during turn without restorable backup.' : 'Pre-existing dirty file modified during turn without restorable backup.'),
        qPath,
      ));
      continue;
    }

    if (afterEntry.status === '??' || afterEntry.status[0] === 'A') {
      if (afterEntry.status[0] === 'A') execGit(repoRoot, ['reset', '-q', 'HEAD', '--', relPath], gitTimeoutMs);
      violations.push(removeDisallowedFile(
        abs, relPath, isProtected ? changeKind : 'disallowed-new',
        isProtected ? 'protected spec file' : 'disallowed new file', qPath,
      ));
      continue;
    }

    const restored = restoreTrackedFile(repoRoot, relPath, execGit, gitTimeoutMs);
    if (!restored && (afterEntry.status[0] === 'R' || afterEntry.status[0] === 'C')) {
      execGit(repoRoot, ['reset', '-q', 'HEAD', '--', relPath], gitTimeoutMs);
      violations.push(removeDisallowedFile(
        abs, relPath, isProtected ? changeKind : 'disallowed-new',
        isProtected ? 'protected spec file' : 'disallowed renamed/copied file', qPath,
      ));
      continue;
    }
    violations.push(makeViolation(
      relPath, changeKind, restored ? 'reverted' : 'warned-only',
      restored
        ? (isProtected ? 'Reverted protected spec file change via git.' : 'Reverted disallowed tracked file change via git.')
        : (isProtected ? 'Failed to revert protected spec file change.' : 'Failed to revert disallowed tracked file change.'),
      qPath,
    ));
  }

  for (const relPath of Object.keys(before.dirtyEntries).sort()) {
    if (isPathIgnored(relPath) || relPath in afterDirty || !isPathProtected(relPath)) continue;
    const beforeEntry = before.dirtyEntries[relPath]!;
    if (beforeEntry.sha256 === null) continue;
    const abs = resolveInsideRepo(repoRoot, relPath);
    if (!abs || fs.existsSync(abs)) continue;
    let restored = false;
    if (beforeEntry.backupContent !== undefined) {
      try {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, beforeEntry.backupContent);
        restored = true;
      } catch { /* fall through to warned-only */ }
    }
    violations.push(makeViolation(
      relPath,
      'protected-spec-deleted',
      restored ? 'reverted' : 'warned-only',
      restored
        ? 'Restored deleted pre-turn protected spec file content.'
        : 'Protected spec file deleted during turn without restorable backup.',
    ));
  }

  for (const sPath of Array.from(new Set([...Object.keys(before.sensitiveHashes), ...Object.keys(afterSensitive)])).sort()) {
    const beforeHash = before.sensitiveHashes[sPath];
    const afterHash = afterSensitive[sPath];
    if (beforeHash === afterHash) continue;
    if (!(sPath === '.git/config' || sPath.startsWith('.git/hooks/')) && skippedSensitiveCheck) continue;
    if (sPath.startsWith('.git/hooks/') && beforeHash === undefined && afterHash !== undefined) {
      const absHook = resolveInsideRepo(repoRoot, sPath, true);
      const qPath = absHook ? quarantineFile(repoRoot, sPath, absHook, quarantineBase, runStamp) : undefined;
      violations.push(removeDisallowedFile(absHook, sPath, 'sensitive-modified', 'unexpected git hook', qPath));
      continue;
    }
    violations.push(makeViolation(
      sPath, 'sensitive-modified', 'warned-only',
      afterHash === undefined ? 'Sensitive file removed during turn.' : 'Sensitive file modified during turn.',
    ));
  }

  return { violations, allowedWrites, headMoved, skippedSensitiveCheck, warningMarkdown: formatWarningMarkdown(violations) };
}
