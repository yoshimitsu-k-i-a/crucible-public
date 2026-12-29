import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { assertSafeRelPath, assertSafeSlug, normalizeWinPath } from '../../config.js';
import { withStateDb, type SessionAttachmentRecord, type StateDbHandle } from '../../infrastructure/database/state-db.js';
import { writeFileAtomic } from '../../infrastructure/database/state-snapshot.js';
import type { StagedVisualAttachment } from '../../types.js';
import { runChildProcess } from '../../execution/runners/process-runner.js';

export const MAX_SESSION_ATTACHMENT_BYTES = 8 * 1024 * 1024;
export const SESSION_ATTACHMENTS_REL_DIR = '.crucible-runtime/session-attachments';
export const WORK_ORDER_ATTACHMENTS_REL_DIR = '.crucible-runtime/work-order-attachments';

export const SAFE_SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
export const SAFE_ATTACHMENT_ID_RE = /^att_[a-f0-9]{8,32}$/;

export const SAFE_RASTER_MIME_TO_EXT: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
  'image/avif': '.avif',
};

export const SAFE_RASTER_EXT_TO_MIME: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
};

export const DISALLOWED_VECTOR_EXTS = new Set(['.svg', '.svgz', '.eps', '.ai', '.wmf', '.emf']);
const DISALLOWED_VECTOR_MIME_RE = /^(?:image\/svg\+xml|image\/svg|image\/x-eps|application\/postscript|image\/x-wmf|image\/x-emf)$/i;
const MARKUP_PREFIX_RE = /^(?:<\?xml\b|<!doctype\b|<svg\b|<html\b|<script\b)/i;

const cmpPath = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);

export interface LogicalAttachmentRef {
  attachmentId: string;
  mediaType: string;
  order: number;
  sizeBytes: number;
}

export interface DetectedRasterFormat {
  mediaType: string;
  ext: string;
}

export interface ValidatedRasterImage {
  buffer: Buffer;
  mediaType: string;
  ext: string;
  sizeBytes: number;
  sha256: string;
}

export interface ResolvedWorkOrderAttachment {
  id: string;
  sessionId: string;
  orderIndex: number;
  mediaType: string;
  sizeBytes: number;
  sha256: string;
  physicalPath: string;
  absPath: string;
  ext: string;
}

export interface ResolvedWorkOrderVisuals {
  workOrderId: string;
  revision: number;
  baselineHash: string;
  sessionId: string;
  attachments: ResolvedWorkOrderAttachment[];
}

export function assertSafeSessionId(raw: string | null | undefined): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed || !SAFE_SESSION_ID_RE.test(trimmed)) {
    throw new Error('Invalid or missing sessionId.');
  }
  return trimmed;
}

export function assertSafeAttachmentId(raw: string | null | undefined): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed || !SAFE_ATTACHMENT_ID_RE.test(trimmed)) {
    throw new Error('Invalid logical attachment ID format.');
  }
  return trimmed;
}

export function toLogicalAttachmentRef(record: SessionAttachmentRecord): LogicalAttachmentRef {
  return {
    attachmentId: record.id,
    mediaType: record.mediaType,
    order: record.orderIndex,
    sizeBytes: record.sizeBytes,
  };
}

/** Validates raster magic bytes and rejects empty or markup/SVG/HTML-spoofed payloads. */
export function detectSafeRasterImageFormat(buf: Buffer): DetectedRasterFormat | null {
  if (!Buffer.isBuffer(buf) || buf.byteLength === 0) return null;

  const headText = buf
    .subarray(0, Math.min(512, buf.byteLength))
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .trimStart();
  if (MARKUP_PREFIX_RE.test(headText) || /<svg[\s>]/i.test(headText)) {
    return null;
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.byteLength >= 8 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return { mediaType: 'image/png', ext: '.png' };
  }
  // JPEG: FF D8 FF
  if (buf.byteLength >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mediaType: 'image/jpeg', ext: '.jpg' };
  }
  // GIF: GIF87a or GIF89a
  if (buf.byteLength >= 6) {
    const gifSig = buf.subarray(0, 6).toString('ascii');
    if (gifSig === 'GIF87a' || gifSig === 'GIF89a') {
      return { mediaType: 'image/gif', ext: '.gif' };
    }
  }
  // WebP: RIFF????WEBP
  if (
    buf.byteLength >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mediaType: 'image/webp', ext: '.webp' };
  }
  // BMP: BM (>= 14-byte header)
  if (buf.byteLength >= 14 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return { mediaType: 'image/bmp', ext: '.bmp' };
  }
  // AVIF: ISO BMFF ftyp brand avif/avis
  if (buf.byteLength >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('ascii');
    if (brand === 'avif' || brand === 'avis') {
      return { mediaType: 'image/avif', ext: '.avif' };
    }
  }
  return null;
}

/** Validates an on-disk image file is a regular non-symlink safe raster image within size limits. */
export function validateSafeRasterImageFile(filePath: string, declaredMime?: string): ValidatedRasterImage {
  const raw = typeof filePath === 'string' ? filePath.trim() : '';
  if (!raw) throw new Error('Attachment file path is required.');

  const ext = path.extname(raw).toLowerCase();
  if (DISALLOWED_VECTOR_EXTS.has(ext)) {
    throw new Error('Vector image formats are not permitted for session attachments.');
  }

  const normalizedMime = declaredMime?.split(';')[0]?.trim().toLowerCase() ?? '';
  if (normalizedMime) {
    if (DISALLOWED_VECTOR_MIME_RE.test(normalizedMime) || normalizedMime.includes('svg')) {
      throw new Error('Raw vector image MIME types are not permitted for session attachments.');
    }
    if (!Object.prototype.hasOwnProperty.call(SAFE_RASTER_MIME_TO_EXT, normalizedMime)) {
      throw new Error(`Unsupported attachment media type: "${normalizedMime}".`);
    }
  }

  let st: fs.Stats;
  try {
    st = fs.lstatSync(raw);
  } catch {
    throw new Error('Attachment source file does not exist.');
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('Attachment source must be a regular non-symlink file.');
  }
  if (st.size <= 0 || st.size > MAX_SESSION_ATTACHMENT_BYTES) {
    throw new Error(`Attachment file size must be between 1 and ${MAX_SESSION_ATTACHMENT_BYTES} bytes.`);
  }

  const buffer = fs.readFileSync(raw);
  const detected = detectSafeRasterImageFormat(buffer);
  if (!detected) {
    throw new Error('Attachment content is not a valid safe raster image (SVG/XML/HTML and invalid headers are rejected).');
  }
  if (normalizedMime && normalizedMime !== detected.mediaType) {
    throw new Error(`Attachment declared media type "${normalizedMime}" does not match detected raster format "${detected.mediaType}".`);
  }
  const extMime = ext ? SAFE_RASTER_EXT_TO_MIME[ext] : undefined;
  if (ext && (!extMime || extMime !== detected.mediaType)) {
    throw new Error(`Attachment file extension "${ext}" does not match detected raster format "${detected.mediaType}".`);
  }

  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  return {
    buffer,
    mediaType: detected.mediaType,
    ext: detected.ext,
    sizeBytes: buffer.byteLength,
    sha256,
  };
}

function writeBufferAtomic(destPath: string, data: Buffer): void {
  const dir = path.dirname(destPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(destPath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmpPath, data);
    fs.renameSync(tmpPath, destPath);
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

function resolveContainedAttachmentAbs(repoRoot: string, physicalPath: string): string | null {
  let safeRel: string;
  try {
    safeRel = assertSafeRelPath(physicalPath, 'session attachment path');
  } catch {
    return null;
  }
  const normPrefix = `${SESSION_ATTACHMENTS_REL_DIR}/`;
  if (!safeRel.startsWith(normPrefix)) return null;

  const root = normalizeWinPath(repoRoot);
  const storageRoot = path.resolve(root, ...SESSION_ATTACHMENTS_REL_DIR.split('/'));
  const absPath = path.resolve(root, ...safeRel.split('/'));
  try {
    const st = fs.lstatSync(absPath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const realStorage = cmpPath(fs.realpathSync(storageRoot));
    const realFile = cmpPath(fs.realpathSync(absPath));
    if (realFile !== realStorage && !realFile.startsWith(`${realStorage}${path.sep}`)) return null;
    return absPath;
  } catch {
    return null;
  }
}

/** Registers a validated safe raster image under an opaque session-scoped logical attachment ID. */
export function registerSessionAttachment(
  repoRoot: string,
  params: { sessionId: string; filePath: string; mediaType?: string; now?: string },
): { record: SessionAttachmentRecord; logicalRef: LogicalAttachmentRef } {
  const root = normalizeWinPath(repoRoot);
  const sessionId = assertSafeSessionId(params.sessionId);
  const validated = validateSafeRasterImageFile(params.filePath, params.mediaType);
  const createdAt = params.now ?? new Date().toISOString();

  const attachmentId = `att_${crypto.randomBytes(6).toString('hex')}`;
  const relPath = assertSafeRelPath(`${SESSION_ATTACHMENTS_REL_DIR}/${sessionId}/${attachmentId}${validated.ext}`, 'session attachment path');
  const destAbs = path.resolve(root, ...relPath.split('/'));

  writeBufferAtomic(destAbs, validated.buffer);

  try {
    const record = withStateDb(root, (db) => db.runInTransaction(() => {
      const orderIndex = db.getNextSessionAttachmentOrder(sessionId);
      const rec: SessionAttachmentRecord = {
        id: attachmentId,
        sessionId,
        orderIndex,
        mediaType: validated.mediaType,
        sizeBytes: validated.sizeBytes,
        sha256: validated.sha256,
        physicalPath: relPath,
        createdAt,
      };
      db.insertSessionAttachment(rec);
      return rec;
    }));
    return { record, logicalRef: toLogicalAttachmentRef(record) };
  } catch (err) {
    try { fs.rmSync(destAbs, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

/** Lists non-path logical attachment metadata owned strictly by `sessionId`. */
export function listSessionAttachmentsForOrchestrator(
  repoRoot: string,
  sessionId: string,
): LogicalAttachmentRef[] {
  const root = normalizeWinPath(repoRoot);
  const safeSessionId = assertSafeSessionId(sessionId);
  return withStateDb(root, (db) => db.listSessionAttachments(safeSessionId).map(toLogicalAttachmentRef));
}

/**
 * Resolves logical attachment IDs strictly owned by `sessionId`, re-verifying containment,
 * integrity hash, and safe raster magic bytes. Fails closed without revealing paths or ownership details.
 */
export function resolveOwnedSessionAttachments(
  repoRoot: string,
  params: { sessionId: string; attachmentIds: readonly string[]; db?: StateDbHandle },
): ResolvedWorkOrderAttachment[] {
  const root = normalizeWinPath(repoRoot);
  const sessionId = assertSafeSessionId(params.sessionId);
  if (!Array.isArray(params.attachmentIds) || params.attachmentIds.length === 0) {
    throw new Error('At least one logical attachment ID is required.');
  }

  const orderedIds: string[] = [];
  const seen = new Set<string>();
  for (const rawId of params.attachmentIds) {
    const id = assertSafeAttachmentId(rawId);
    if (!seen.has(id)) {
      seen.add(id);
      orderedIds.push(id);
    }
  }

  const records = params.db
    ? orderedIds.map((id) => ({ id, record: params.db!.getSessionAttachment(id) }))
    : withStateDb(root, (db) => orderedIds.map((id) => ({ id, record: db.getSessionAttachment(id) })));

  const resolved: ResolvedWorkOrderAttachment[] = [];
  for (const { id, record } of records) {
    if (!record || record.sessionId !== sessionId) {
      throw new Error(`Attachment "${id}" is not available in the current session.`);
    }
    const absPath = resolveContainedAttachmentAbs(root, record.physicalPath);
    if (!absPath) {
      throw new Error(`Attachment "${id}" backing asset is missing or unavailable.`);
    }
    const buf = fs.readFileSync(absPath);
    if (buf.byteLength !== record.sizeBytes) {
      throw new Error(`Attachment "${id}" integrity check failed.`);
    }
    const actualHash = crypto.createHash('sha256').update(buf).digest('hex');
    if (actualHash !== record.sha256) {
      throw new Error(`Attachment "${id}" integrity check failed.`);
    }
    const detected = detectSafeRasterImageFormat(buf);
    if (!detected || detected.mediaType !== record.mediaType) {
      throw new Error(`Attachment "${id}" failed safe raster validation.`);
    }
    resolved.push({
      id: record.id,
      sessionId: record.sessionId,
      orderIndex: record.orderIndex,
      mediaType: record.mediaType,
      sizeBytes: record.sizeBytes,
      sha256: record.sha256,
      physicalPath: record.physicalPath,
      absPath,
      ext: detected.ext,
    });
  }

  return resolved;
}

/** Resolves bound visual reference attachments for a WorkOrder, returning null when unbound. */
export function resolveWorkOrderVisualAttachments(
  repoRoot: string,
  workOrderId: string,
): ResolvedWorkOrderVisuals | null {
  const root = normalizeWinPath(repoRoot);
  let safeId: string;
  try {
    safeId = assertSafeSlug(workOrderId, 'workOrderId');
  } catch {
    return null;
  }
  const wo = withStateDb(root, (db) => db.getWorkOrder(safeId));
  if (!wo || wo.attachmentIds.length === 0) return null;
  if (!wo.sessionId) {
    throw new Error(`WorkOrder "${safeId}" binds visual attachments without an owning session.`);
  }
  const attachments = resolveOwnedSessionAttachments(root, {
    sessionId: wo.sessionId,
    attachmentIds: wo.attachmentIds,
  });
  return {
    workOrderId: wo.id,
    revision: wo.revision,
    baselineHash: wo.baselineHash,
    sessionId: wo.sessionId,
    attachments,
  };
}

/** Computes a deterministic hash over ordered visual reference attachments. */
export function computeVisualAttachmentsHash(attachments: readonly Pick<ResolvedWorkOrderAttachment, 'id' | 'orderIndex' | 'mediaType' | 'sha256'>[]): string {
  if (attachments.length === 0) return '';
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify(
        attachments.map((a) => ({
          id: a.id,
          orderIndex: a.orderIndex,
          mediaType: a.mediaType,
          sha256: a.sha256,
        })),
      ),
      'utf8',
    )
    .digest('hex');
}

function assertSafeStagingSubpath(baseDir: string, relSubDir: string): string {
  const normBase = normalizeWinPath(baseDir);
  let baseStat: fs.Stats;
  try {
    baseStat = fs.lstatSync(normBase);
  } catch {
    throw new Error(`Staging root does not exist: "${baseDir}".`);
  }
  if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
    throw new Error(`Staging root must be a non-symlink directory: "${baseDir}".`);
  }
  const realBase = cmpPath(fs.realpathSync(normBase));
  const safeSubDir = relSubDir.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!safeSubDir) return normBase;
  assertSafeRelPath(safeSubDir, 'staging subdirectory');

  let cur = normBase;
  for (const seg of safeSubDir.split('/')) {
    cur = path.join(cur, seg);
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(cur);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        break;
      }
      throw err;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Unsafe staging path segment (symlink or non-directory): "${cur}".`);
    }
    const realCur = cmpPath(fs.realpathSync(cur));
    if (realCur !== realBase && !realCur.startsWith(`${realBase}${path.sep}`)) {
      throw new Error(`Staging path escapes base directory: "${cur}".`);
    }
  }
  return path.resolve(normBase, ...safeSubDir.split('/'));
}

function assertNoSymlinksInDir(dirPath: string): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
  }
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    const st = fs.lstatSync(full);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to modify symlink inside staging directory: "${full}".`);
    }
    if (st.isDirectory()) {
      assertNoSymlinksInDir(full);
    }
  }
}

/** Copies verified raster attachments into `targetDir/<relSubDir>` as ordered `<01>-<attId><ext>` files. */
export function stageVisualAttachmentsInDir(
  targetDir: string,
  relSubDir: string,
  attachments: readonly ResolvedWorkOrderAttachment[],
): StagedVisualAttachment[] {
  const normBase = normalizeWinPath(targetDir);
  const safeSubDir = relSubDir.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const stageRoot = assertSafeStagingSubpath(normBase, safeSubDir);
  fs.mkdirSync(stageRoot, { recursive: true });
  assertSafeStagingSubpath(normBase, safeSubDir);

  const realBase = cmpPath(fs.realpathSync(normBase));
  const staged: StagedVisualAttachment[] = [];
  for (let i = 0; i < attachments.length; i += 1) {
    const att = attachments[i]!;
    const fileName = `${String(i + 1).padStart(2, '0')}-${att.id}${att.ext}`;
    const stagedRelPath = safeSubDir ? `${safeSubDir}/${fileName}` : fileName;
    const stagedPath = path.resolve(normBase, ...stagedRelPath.split('/'));
    let existingSt: fs.Stats | null = null;
    try {
      existingSt = fs.lstatSync(stagedPath);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
    if (existingSt && (existingSt.isSymbolicLink() || !existingSt.isFile())) {
      throw new Error(`Refusing to overwrite symlink or non-file staging target: "${stagedPath}".`);
    }
    const realParent = cmpPath(fs.realpathSync(path.dirname(stagedPath)));
    if (realParent !== realBase && !realParent.startsWith(`${realBase}${path.sep}`)) {
      throw new Error(`Staging target parent escapes base directory: "${stagedPath}".`);
    }
    fs.copyFileSync(att.absPath, stagedPath);
    staged.push({
      attachmentId: att.id,
      order: i + 1,
      mediaType: att.mediaType,
      sizeBytes: att.sizeBytes,
      sha256: att.sha256,
      stagedPath,
      stagedRelPath,
    });
  }
  return staged;
}

async function ensureGitInfoExcludeEntries(worktreePath: string, entries: readonly string[]): Promise<void> {
  const res = await runChildProcess({
    command: 'git',
    args: ['rev-parse', '--git-path', 'info/exclude'],
    cwd: worktreePath,
    timeoutMs: 15_000,
  });
  if (res.exitCode !== 0) {
    throw new Error(`git rev-parse --git-path info/exclude failed (exit ${String(res.exitCode)}): ${(res.stderr || res.stdout).trim()}`);
  }
  const rawExclude = res.stdout.trim();
  const excludePath = path.isAbsolute(rawExclude)
    ? normalizeWinPath(rawExclude)
    : path.resolve(normalizeWinPath(worktreePath), rawExclude);
  fs.mkdirSync(path.dirname(excludePath), { recursive: true });
  const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
  const lines = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
  const missing = entries.filter((e) => !lines.has(e));
  if (missing.length > 0) {
    const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
    writeFileAtomic(excludePath, `${existing}${prefix}${missing.join('\n')}\n`);
  }
}

/** Stages WorkOrder visual attachments inside a worktree under a git-excluded runtime path. */
export async function stageWorkOrderAttachmentsInWorktree(
  worktreePath: string,
  slug: string,
  revision: number,
  attachments: readonly ResolvedWorkOrderAttachment[],
): Promise<StagedVisualAttachment[]> {
  const safeSlug = assertSafeSlug(slug);
  const revDir = `v${Math.max(1, Math.trunc(revision))}`;
  const relSubDir = `${WORK_ORDER_ATTACHMENTS_REL_DIR}/${safeSlug}/${revDir}`;
  const excludePatterns = [`${WORK_ORDER_ATTACHMENTS_REL_DIR}/`, `${SESSION_ATTACHMENTS_REL_DIR}/`];

  const absSubDir = assertSafeStagingSubpath(worktreePath, relSubDir);
  await ensureGitInfoExcludeEntries(worktreePath, excludePatterns);
  assertSafeStagingSubpath(worktreePath, relSubDir);
  if (fs.existsSync(absSubDir)) {
    assertNoSymlinksInDir(absSubDir);
    fs.rmSync(absSubDir, { recursive: true, force: true });
  }
  return stageVisualAttachmentsInDir(worktreePath, relSubDir, attachments);
}
