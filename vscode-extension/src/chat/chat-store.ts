import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveOverviewFilePath, resolveWorkspacePaths, RUNTIME_OVERVIEW_REL_PATH } from '../shared/project-paths.js';
import { buildConsultationCrucibleGuidanceBlock } from './crucible-guidance.js';
import {
  CHAT_RESPONSE_STYLE,
  buildConsultationFreshSystemLines,
  buildConsultationResumedRoleReminder,
  PDM_ROLE,
  buildOrchestratorFreshSystemLines,
  buildOrchestratorResumedRoleReminder,
} from './consultation-prompt-policy.js';
import {
  normalizeChatInspectionEvidence,
  type ChatInspectionEvidence,
  type ChatInspectionEvidenceRef,
} from './chat-inspections.js';

export type { ChatInspectionEvidence, ChatInspectionEvidenceRef };

export const ORCHESTRATOR_SINGLE_SESSION_ID = 'orchestrator-main';

export type ActivityState = 'running' | 'done' | 'error' | 'interrupted' | 'unknown';

export interface ActivityItem {
  id: string;
  kind: 'tool' | 'status' | 'cli';
  label: string;
  detail?: string | undefined;
  state: ActivityState;
  durationSec?: number | undefined;
  parentId?: string | undefined;
  logLink?: string | undefined;
}

export interface LogicalAttachmentRef {
  attachmentId: string;
  mediaType: string;
  order: number;
  sizeBytes: number;
}

export interface ChatAttachment {
  path: string;
  label: string;
  isImage: boolean;
  isVideo?: boolean | undefined;
  attachmentId?: string | undefined;
  mediaType?: string | undefined;
  order?: number | undefined;
  sizeBytes?: number | undefined;
}

export interface ChatSessionDraft {
  text: string;
  attachments?: ChatAttachment[] | undefined;
}

export interface ChatTaskGuardInfo {
  slug: string;
  ownerSessionId: string;
  ownerSessionTitle: string;
  pendingCommand: string;
}

export interface ChatSuggestedCommand {
  command: string;
  label: string;
  destructive?: boolean | undefined;
}

export interface ChatOrchestratorReportMeta {
  itemId?: string | undefined;
  cleanupSessionId?: string;
  slug: string;
  stage: string;
  status: 'done' | 'error';
}

export type ChatCommentTargetKind = 'message' | 'block' | 'selection' | 'report' | 'swarm-row';

export interface ChatCommentAnchor {
  id: string;
  msgId?: string | undefined;
  targetKind: ChatCommentTargetKind;
  taskSlug?: string | undefined;
  blockIndex?: number | undefined;
  label: string;
  quote?: string | undefined;
  comment: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  markdown: string;
  createdAt: string;
  attachments?: ChatAttachment[] | undefined;
  providerBadge?: 'antigravity' | 'codex' | 'cli' | 'panel' | undefined;
  activities?: ActivityItem[] | undefined;
  durationSec?: number | undefined;
  error?: string | undefined;
  taskGuard?: ChatTaskGuardInfo | undefined;
  suggestedCommands?: ChatSuggestedCommand[] | undefined;
  revertSlug?: string | undefined;
  inspections?: ChatInspectionEvidence[] | undefined;
  orchestratorReport?: ChatOrchestratorReportMeta | undefined;
  commentAnchors?: ChatCommentAnchor[] | undefined;
}

export type ChatWorktreeUiState = 'active' | 'syncing' | 'merging' | 'merge-failed';

export interface ChatSessionMeta {
  id: string;
  title: string;
  titleLocked?: boolean | undefined;
  slug?: string | undefined;
  activeSlug?: string | undefined;
  ownedSlugs?: string[] | undefined;
  worktreeSlug?: string | undefined;
  worktreeBranch?: string | undefined;
  worktreePath?: string | undefined;
  worktreeState?: ChatWorktreeUiState | undefined;
  model?: string | undefined;
  agyConversationId?: string | undefined;
  consultSessionId?: string | undefined;
  discussSessionId?: string | undefined;
  unread?: boolean | undefined;
  lastRunStatus?: 'done' | 'error' | undefined;
  lastContextTokens: number;
  backendStepCount?: number | undefined;
  lastWorldSummaryHash?: string | undefined;
  resumedTurnCount?: number | undefined;
  turnCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface ChatSession extends ChatSessionMeta {
  messages: ChatMessage[];
  draft?: ChatSessionDraft | undefined;
}

export interface ChatSessionListItem extends ChatSessionMeta {
  displayTitle: string;
  isGenericTitle: boolean;
  preview: string;
  previewKind: 'user' | 'assistant' | 'attachment' | 'empty';
  searchText: string;
  messageCount: number;
  lastActivityAt: string;
}

export interface ChatSessionIndex {
  activeSessionId: string | null;
  sessions: ChatSessionMeta[];
}

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9_-]+$/;
const TASK_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const SAFE_CONSULT_SESSION_ID_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9_-]{0,78}[a-zA-Z0-9])?$/;
const WINDOWS_RESERVED_CONSULT_ID_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const CONSULT_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

/** Returns true when `raw` is a safe single-segment consult session ID. */
export function isValidConsultSessionId(raw: string): boolean {
  if (typeof raw !== 'string' || CONSULT_CONTROL_CHAR_RE.test(raw)) return false;
  if (!SAFE_CONSULT_SESSION_ID_RE.test(raw)) return false;
  return !WINDOWS_RESERVED_CONSULT_ID_RE.test(raw);
}

const normalizeConsultSessionId = (raw: unknown): string | undefined => {
  if (typeof raw !== 'string' || CONSULT_CONTROL_CHAR_RE.test(raw)) return undefined;
  const trimmed = raw.trim();
  return isValidConsultSessionId(trimmed) ? trimmed : undefined;
};

const sessionsDir = (repoRoot: string): string => path.join(repoRoot, '.crucible-runtime', 'chat-sessions');
const indexPath = (repoRoot: string): string => path.join(sessionsDir(repoRoot), 'index.json');
const sessionPath = (repoRoot: string, sessionId: string): string => {
  if (!SAFE_SESSION_ID_RE.test(sessionId)) throw new Error(`Invalid session ID: ${sessionId}`);
  return path.join(sessionsDir(repoRoot), `${sessionId}.json`);
};

const DEFAULT_IO_RETRY_DELAYS_MS = [15, 30, 60, 100] as const;
const TRANSIENT_LOCK_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);

function getErrnoCode(err: unknown): string | undefined {
  return err && typeof err === 'object' && typeof (err as NodeJS.ErrnoException).code === 'string'
    ? (err as NodeJS.ErrnoException).code
    : undefined;
}

function isTransientWriteLockError(err: unknown, platform: NodeJS.Platform): boolean {
  const code = getErrnoCode(err);
  if (!code) return false;
  if (code === 'EBUSY') return true;
  return platform === 'win32' && (code === 'EPERM' || code === 'EACCES');
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  try {
    if (typeof SharedArrayBuffer !== 'undefined' && typeof Atomics?.wait === 'function') {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      return;
    }
  } catch { /* fall back to bounded wait */ }
  const deadline = Date.now() + Math.min(ms, 200);
  while (Date.now() < deadline) { /* bounded fallback */ }
}

export interface WriteFileAtomicFsOps {
  mkdirSync?: typeof fs.mkdirSync | undefined;
  writeFileSync?: typeof fs.writeFileSync | undefined;
  renameSync?: typeof fs.renameSync | undefined;
  copyFileSync?: typeof fs.copyFileSync | undefined;
  existsSync?: typeof fs.existsSync | undefined;
  unlinkSync?: typeof fs.unlinkSync | undefined;
}

export interface WriteFileAtomicOptions {
  retryDelaysMs?: readonly number[] | undefined;
  platform?: NodeJS.Platform | undefined;
  fsOps?: WriteFileAtomicFsOps | undefined;
}

export interface ReadJsonRetryOptions {
  retryDelaysMs?: readonly number[] | undefined;
  fsOps?: { readFileSync?: typeof fs.readFileSync | undefined } | undefined;
}

export interface SaveSessionOptions {
  indexReadOptions?: ReadJsonRetryOptions | undefined;
  writeOptions?: WriteFileAtomicOptions | undefined;
}

export type ReadSessionResult =
  | { status: 'ok'; session: ChatSession }
  | { status: 'missing' }
  | { status: 'error'; error: Error };

export type LoadSessionIndexResult =
  | { status: 'ok'; index: ChatSessionIndex }
  | { status: 'missing' }
  | { status: 'error'; error: Error };

/** Atomically writes `content` to `filePath` via temp file + rename, retrying Windows transient file locks. */
export function writeFileAtomic(filePath: string, content: string, options?: WriteFileAtomicOptions): void {
  const delays = options?.retryDelaysMs ?? DEFAULT_IO_RETRY_DELAYS_MS;
  const platform = options?.platform ?? process.platform;
  const mkdirSync = options?.fsOps?.mkdirSync ?? fs.mkdirSync;
  const writeFileSync = options?.fsOps?.writeFileSync ?? fs.writeFileSync;
  const renameSync = options?.fsOps?.renameSync ?? fs.renameSync;
  const copyFileSync = options?.fsOps?.copyFileSync ?? fs.copyFileSync;
  const existsSync = options?.fsOps?.existsSync ?? fs.existsSync;
  const unlinkSync = options?.fsOps?.unlinkSync ?? fs.unlinkSync;

  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    writeFileSync(tmp, content, 'utf8');
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameSync(tmp, filePath);
        return;
      } catch (err: unknown) {
        if (!isTransientWriteLockError(err, platform)) throw err;
        if (attempt < delays.length) {
          sleepSync(delays[attempt] ?? 0);
          continue;
        }
        if (platform !== 'win32') throw err;
        break;
      }
    }
    for (let copyAttempt = 0; ; copyAttempt += 1) {
      try {
        copyFileSync(tmp, filePath);
        return;
      } catch (copyErr: unknown) {
        if (!isTransientWriteLockError(copyErr, platform) || copyAttempt >= 2) throw copyErr;
        sleepSync(delays[copyAttempt] ?? 0);
      }
    }
  } finally {
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* ignore */ }
  }
}

const normalizeModelOverride = (raw: unknown): string | undefined => {
  const t = typeof raw === 'string' ? raw.trim() : '';
  return t && t.toLowerCase() !== 'auto' ? t : undefined;
};

const normalizeTaskSlug = (raw: unknown): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return TASK_SLUG_RE.test(trimmed) ? trimmed : undefined;
};

function normalizeTaskGuardInfo(raw: unknown): ChatTaskGuardInfo | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const slug = normalizeTaskSlug(rec['slug']);
  const ownerSessionId = typeof rec['ownerSessionId'] === 'string' ? rec['ownerSessionId'].trim() : '';
  const ownerSessionTitle = typeof rec['ownerSessionTitle'] === 'string' ? rec['ownerSessionTitle'].trim() : '';
  const pendingCommand = typeof rec['pendingCommand'] === 'string' ? rec['pendingCommand'].trim() : '';
  if (!slug || !SAFE_SESSION_ID_RE.test(ownerSessionId) || !pendingCommand) return undefined;
  return {
    slug,
    ownerSessionId,
    ownerSessionTitle: ownerSessionTitle || ownerSessionId,
    pendingCommand,
  };
}

export function normalizeSuggestedCommands(raw: unknown): ChatSuggestedCommand[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ChatSuggestedCommand[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const command = typeof rec['command'] === 'string' ? rec['command'].trim() : '';
    const label = typeof rec['label'] === 'string' ? rec['label'].trim() : '';
    if (!command || !label) continue;
    out.push({
      command,
      label,
      ...(rec['destructive'] === true ? { destructive: true } : {}),
    });
    if (out.length >= 8) break;
  }
  return out.length > 0 ? out : undefined;
}

function normalizeInspectionsList(raw: unknown): ChatInspectionEvidence[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ChatInspectionEvidence[] = [];
  for (const item of raw) {
    const norm = normalizeChatInspectionEvidence(item);
    if (norm) out.push(norm);
  }
  return out.length > 0 ? out : undefined;
}

function normalizeOrchestratorReport(raw: unknown): ChatOrchestratorReportMeta | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const slug = typeof rec['slug'] === 'string' ? rec['slug'].trim() : '';
  const stage = typeof rec['stage'] === 'string' ? rec['stage'].trim() : '';
  const status = rec['status'];
  if (!slug || !stage || (status !== 'done' && status !== 'error')) return undefined;
  const itemId = typeof rec['itemId'] === 'string' && rec['itemId'].trim() ? rec['itemId'].trim() : undefined;
  return {
    ...(itemId ? { itemId } : {}),
    ...(typeof rec['cleanupSessionId'] === 'string' && rec['cleanupSessionId'] ? { cleanupSessionId: rec['cleanupSessionId'] } : {}),
    slug,
    stage,
    status,
  };
}

const VALID_COMMENT_TARGET_KINDS = new Set<ChatCommentTargetKind>(['message', 'block', 'selection', 'report', 'swarm-row']);

function normalizeCommentAnchors(raw: unknown): ChatCommentAnchor[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: ChatCommentAnchor[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec['id'] === 'string' ? rec['id'].trim().slice(0, 80) : '';
    const comment = typeof rec['comment'] === 'string' ? rec['comment'].trim().slice(0, 2000) : '';
    if (!id || !comment) continue;
    const rawKind = typeof rec['targetKind'] === 'string' ? rec['targetKind'].trim() : 'message';
    const targetKind: ChatCommentTargetKind = VALID_COMMENT_TARGET_KINDS.has(rawKind as ChatCommentTargetKind)
      ? (rawKind as ChatCommentTargetKind)
      : 'message';
    const label = typeof rec['label'] === 'string' && rec['label'].trim() ? rec['label'].trim().slice(0, 120) : 'Comment';
    const msgId = typeof rec['msgId'] === 'string' && rec['msgId'].trim() ? rec['msgId'].trim().slice(0, 80) : undefined;
    const taskSlug = normalizeTaskSlug(rec['taskSlug']);
    const blockIndex = typeof rec['blockIndex'] === 'number' && Number.isInteger(rec['blockIndex']) && rec['blockIndex'] >= 0 ? rec['blockIndex'] : undefined;
    const quote = typeof rec['quote'] === 'string' && rec['quote'].trim() ? rec['quote'].trim().slice(0, 400) : undefined;
    out.push({
      id,
      ...(msgId ? { msgId } : {}),
      targetKind,
      ...(taskSlug ? { taskSlug } : {}),
      ...(blockIndex !== undefined ? { blockIndex } : {}),
      label,
      ...(quote ? { quote } : {}),
      comment,
    });
    if (out.length >= 20) break;
  }
  return out.length > 0 ? out : undefined;
}

function normalizeSessionMessages(rawMessages: unknown[]): ChatMessage[] {
  return rawMessages.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item as ChatMessage;
    const msg = item as ChatMessage & Record<string, unknown>;
    if (!('taskGuard' in msg) && !('suggestedCommands' in msg) && !('revertSlug' in msg) && !('inspections' in msg) && !('orchestratorReport' in msg) && !('commentAnchors' in msg)) return msg;
    const { taskGuard: rawGuard, suggestedCommands: rawSuggested, revertSlug: rawRevert, inspections: rawInspections, orchestratorReport: rawOrchReport, commentAnchors: rawAnchors, ...rest } = msg;
    const taskGuard = normalizeTaskGuardInfo(rawGuard);
    const suggestedCommands = normalizeSuggestedCommands(rawSuggested);
    const revertSlug = normalizeTaskSlug(rawRevert);
    const inspections = normalizeInspectionsList(rawInspections);
    const orchestratorReport = normalizeOrchestratorReport(rawOrchReport);
    const commentAnchors = normalizeCommentAnchors(rawAnchors);
    return {
      ...(rest as ChatMessage),
      ...(taskGuard ? { taskGuard } : {}),
      ...(suggestedCommands ? { suggestedCommands } : {}),
      ...(revertSlug ? { revertSlug } : {}),
      ...(inspections ? { inspections } : {}),
      ...(orchestratorReport ? { orchestratorReport } : {}),
      ...(commentAnchors ? { commentAnchors } : {}),
    };
  });
}

function normalizeOwnedSlugs(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const slug = normalizeTaskSlug(item);
    if (slug && !seen.has(slug)) {
      seen.add(slug);
      out.push(slug);
    }
  }
  return out;
}

function normalizeSessionOwnershipFields(raw: {
  ownedSlugs?: unknown;
  activeSlug?: unknown;
  slug?: unknown;
}): { ownedSlugs?: string[] | undefined; activeSlug?: string | undefined; slug?: string | undefined } {
  const ownedSlugs = normalizeOwnedSlugs(raw.ownedSlugs);
  const activeSlug = normalizeTaskSlug(raw.activeSlug) ?? normalizeTaskSlug(raw.slug);
  if (activeSlug && !ownedSlugs.includes(activeSlug)) {
    ownedSlugs.push(activeSlug);
  }
  return {
    ...(ownedSlugs.length > 0 ? { ownedSlugs } : {}),
    ...(activeSlug ? { activeSlug, slug: activeSlug } : {}),
  };
}

function withNormalizedOwnership(session: ChatSession): ChatSession {
  const { ownedSlugs: _o, activeSlug: _a, slug: _s, ...rest } = session;
  return {
    ...rest,
    ...normalizeSessionOwnershipFields(session),
  };
}

const normalizeBackendStepCount = (raw: unknown): number =>
  typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;

const MAX_SESSION_DRAFT_TEXT_CHARS = 200_000;

function normalizeSessionDraft(raw: unknown): ChatSessionDraft | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const rec = raw as Record<string, unknown>;
  const rawText = typeof rec['text'] === 'string' ? rec['text'] : '';
  const text = rawText.length > MAX_SESSION_DRAFT_TEXT_CHARS ? rawText.slice(0, MAX_SESSION_DRAFT_TEXT_CHARS) : rawText;
  const attachments: ChatAttachment[] = [];
  const seenPaths = new Set<string>();
  if (Array.isArray(rec['attachments'])) {
    for (const item of rec['attachments']) {
      if (!item || typeof item !== 'object') continue;
      const att = item as Record<string, unknown>;
      if (typeof att['path'] !== 'string' || typeof att['label'] !== 'string' || typeof att['isImage'] !== 'boolean') continue;
      const attPath = att['path'].trim();
      const label = att['label'].trim();
      if (!attPath || !label || seenPaths.has(attPath)) continue;
      seenPaths.add(attPath);
      attachments.push({
        path: attPath,
        label,
        isImage: att['isImage'],
        ...(att['isVideo'] === true ? { isVideo: true } : {}),
      });
    }
  }
  if (text.length === 0 && attachments.length === 0) return undefined;
  return { text, ...(attachments.length > 0 ? { attachments } : {}) };
}

function draftsEqual(a: ChatSessionDraft | undefined, b: ChatSessionDraft | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.text !== b.text) return false;
  const attsA = a.attachments ?? [];
  const attsB = b.attachments ?? [];
  if (attsA.length !== attsB.length) return false;
  for (let i = 0; i < attsA.length; i += 1) {
    const x = attsA[i]!, y = attsB[i]!;
    if (x.path !== y.path || x.label !== y.label || x.isImage !== y.isImage || Boolean(x.isVideo) !== Boolean(y.isVideo)) {
      return false;
    }
  }
  return true;
}

function normalizeWorktreeFields(raw: {
  worktreeSlug?: unknown;
  worktreeBranch?: unknown;
  worktreePath?: unknown;
  worktreeState?: unknown;
}): Pick<ChatSessionMeta, 'worktreeSlug' | 'worktreeBranch' | 'worktreePath' | 'worktreeState'> {
  const worktreeSlug = normalizeTaskSlug(raw.worktreeSlug);
  const worktreeBranch = typeof raw.worktreeBranch === 'string' && raw.worktreeBranch.trim() ? raw.worktreeBranch.trim() : undefined;
  const worktreePath = typeof raw.worktreePath === 'string' && raw.worktreePath.trim() ? raw.worktreePath.trim() : undefined;
  const ws = raw.worktreeState;
  const worktreeState: ChatWorktreeUiState | undefined =
    ws === 'active' || ws === 'syncing' || ws === 'merging' || ws === 'merge-failed' ? ws : undefined;
  return {
    ...(worktreeSlug ? { worktreeSlug } : {}),
    ...(worktreeBranch ? { worktreeBranch } : {}),
    ...(worktreePath ? { worktreePath } : {}),
    ...(worktreeState ? { worktreeState } : {}),
  };
}

function toMeta(s: ChatSession): ChatSessionMeta {
  const model = normalizeModelOverride(s.model);
  const consultSessionId = normalizeConsultSessionId(s.consultSessionId);
  const discussSessionId = normalizeConsultSessionId(s.discussSessionId);
  const ownership = normalizeSessionOwnershipFields(s);
  const worktree = normalizeWorktreeFields(s);
  return {
    id: s.id, title: s.title, lastContextTokens: s.lastContextTokens, backendStepCount: normalizeBackendStepCount(s.backendStepCount), turnCount: s.turnCount,
    createdAt: s.createdAt, updatedAt: s.updatedAt,
    ...(s.titleLocked ? { titleLocked: true } : {}),
    ...ownership,
    ...worktree,
    ...(model ? { model } : {}),
    ...(s.agyConversationId ? { agyConversationId: s.agyConversationId } : {}),
    ...(consultSessionId ? { consultSessionId } : {}),
    ...(discussSessionId ? { discussSessionId } : {}),
    ...(s.unread === true ? { unread: true } : {}),
    ...(s.lastRunStatus === 'done' || s.lastRunStatus === 'error' ? { lastRunStatus: s.lastRunStatus } : {}),
    ...(typeof s.lastWorldSummaryHash === 'string' && s.lastWorldSummaryHash ? { lastWorldSummaryHash: s.lastWorldSummaryHash } : {}),
    ...(typeof s.resumedTurnCount === 'number' && Number.isFinite(s.resumedTurnCount) && s.resumedTurnCount > 0 ? { resumedTurnCount: Math.trunc(s.resumedTurnCount) } : {}),
  };
}

function parseTimeMs(iso: string | undefined): number {
  if (!iso) return -Infinity;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : -Infinity;
}

function compareDescIso(a: string | undefined, b: string | undefined): number {
  const ta = parseTimeMs(a);
  const tb = parseTimeMs(b);
  if (ta === tb) return 0;
  return tb > ta ? 1 : -1;
}

function readJsonFileWithRetry<T>(
  filePath: string,
  parseAndValidate: (raw: unknown) => T,
  options?: ReadJsonRetryOptions,
): { status: 'ok'; value: T } | { status: 'missing' } | { status: 'error'; error: Error } {
  const delays = options?.retryDelaysMs ?? DEFAULT_IO_RETRY_DELAYS_MS;
  const readFileSync = options?.fsOps?.readFileSync ?? fs.readFileSync;
  for (let attempt = 0; ; attempt += 1) {
    try {
      const rawText = readFileSync(filePath, 'utf8');
      const parsed: unknown = JSON.parse(rawText);
      return { status: 'ok', value: parseAndValidate(parsed) };
    } catch (err: unknown) {
      const code = getErrnoCode(err);
      if (code === 'ENOENT') return { status: 'missing' };
      const isTransient = (code !== undefined && TRANSIENT_LOCK_CODES.has(code)) || err instanceof SyntaxError;
      if (isTransient && attempt < delays.length) {
        sleepSync(delays[attempt] ?? 0);
        continue;
      }
      return { status: 'error', error: err instanceof Error ? err : new Error(String(err)) };
    }
  }
}

/** Reads and validates a session file with transient lock/JSON retry, distinguishing missing from I/O errors. */
export function readSessionFileDetailed(
  repoRoot: string,
  sessionId: string,
  options?: ReadJsonRetryOptions,
): ReadSessionResult {
  let file: string;
  try {
    file = sessionPath(repoRoot, sessionId);
  } catch (err: unknown) {
    return { status: 'error', error: err instanceof Error ? err : new Error(String(err)) };
  }
  const res = readJsonFileWithRetry<ChatSession>(file, (parsed) => {
    const raw = parsed as Partial<ChatSession> | null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || typeof raw.id !== 'string' || !Array.isArray(raw.messages)) {
      throw new SyntaxError(`Invalid chat session JSON structure: ${sessionId}`);
    }
    const model = normalizeModelOverride(raw.model);
    const consultSessionId = normalizeConsultSessionId(raw.consultSessionId);
    const discussSessionId = normalizeConsultSessionId(raw.discussSessionId);
    const ownership = normalizeSessionOwnershipFields(raw);
    const worktree = normalizeWorktreeFields(raw);
    const draft = normalizeSessionDraft(raw.draft);
    return {
      id: raw.id, title: typeof raw.title === 'string' ? raw.title : 'Consultation',
      lastContextTokens: typeof raw.lastContextTokens === 'number' ? raw.lastContextTokens : 0,
      backendStepCount: normalizeBackendStepCount(raw.backendStepCount),
      turnCount: typeof raw.turnCount === 'number' ? raw.turnCount : 0,
      createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString(),
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
      ...(raw.titleLocked === true ? { titleLocked: true } : {}),
      ...ownership,
      ...worktree,
      ...(model ? { model } : {}),
      ...(typeof raw.agyConversationId === 'string' && raw.agyConversationId ? { agyConversationId: raw.agyConversationId } : {}),
      ...(consultSessionId ? { consultSessionId } : {}),
      ...(discussSessionId ? { discussSessionId } : {}),
      ...(raw.unread === true ? { unread: true } : {}),
      ...(raw.lastRunStatus === 'done' || raw.lastRunStatus === 'error' ? { lastRunStatus: raw.lastRunStatus } : {}),
      ...(typeof raw.lastWorldSummaryHash === 'string' && raw.lastWorldSummaryHash ? { lastWorldSummaryHash: raw.lastWorldSummaryHash } : {}),
      ...(typeof raw.resumedTurnCount === 'number' && Number.isFinite(raw.resumedTurnCount) && raw.resumedTurnCount > 0 ? { resumedTurnCount: Math.trunc(raw.resumedTurnCount) } : {}),
      messages: normalizeSessionMessages(raw.messages),
      ...(draft ? { draft } : {}),
    };
  }, options);
  return res.status === 'ok' ? { status: 'ok', session: res.value } : res;
}

function readSessionFile(repoRoot: string, sessionId: string): ChatSession | null {
  const res = readSessionFileDetailed(repoRoot, sessionId);
  return res.status === 'ok' ? res.session : null;
}

/** Loads and validates `index.json` with transient lock/JSON retry, distinguishing missing from I/O errors. */
export function loadSessionIndexDetailed(
  repoRoot: string,
  options?: ReadJsonRetryOptions,
): LoadSessionIndexResult {
  const res = readJsonFileWithRetry<ChatSessionIndex>(indexPath(repoRoot), (parsed) => {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray((parsed as Record<string, unknown>)['sessions'])) {
      throw new SyntaxError('Invalid chat session index JSON structure');
    }
    const raw = parsed as Partial<ChatSessionIndex>;
    const sessions = (raw.sessions ?? [])
      .filter((s) => s && typeof s.id === 'string' && SAFE_SESSION_ID_RE.test(s.id))
      .map((s) => {
        const { vibeTaskId: _legacyVibeTaskId, ownedSlugs: _o, activeSlug: _a, slug: _sl, worktreeSlug: _ws, worktreeBranch: _wb, worktreePath: _wp, worktreeState: _wst, ...rest } = s as ChatSessionMeta & { vibeTaskId?: unknown };
        return {
          ...rest,
          ...normalizeSessionOwnershipFields(s),
          ...normalizeWorktreeFields(s),
        };
      });
    const activeSessionId = typeof raw.activeSessionId === 'string' && sessions.some((s) => s.id === raw.activeSessionId)
      ? raw.activeSessionId : (sessions[0]?.id ?? null);
    return { activeSessionId, sessions };
  }, options);
  return res.status === 'ok' ? { status: 'ok', index: res.value } : res;
}

export function loadSessionIndex(repoRoot: string): ChatSessionIndex {
  const res = loadSessionIndexDetailed(repoRoot);
  return res.status === 'ok' ? res.index : { activeSessionId: null, sessions: [] };
}

function saveIndex(repoRoot: string, index: ChatSessionIndex, writeOptions?: WriteFileAtomicOptions): void {
  writeFileAtomic(indexPath(repoRoot), `${JSON.stringify(index, null, 2)}\n`, writeOptions);
}

function rebuildSessionMetasFromDir(repoRoot: string): ChatSessionMeta[] {
  const dir = sessionsDir(repoRoot);
  if (!fs.existsSync(dir)) return [];
  const metas: ChatSessionMeta[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name === 'index.json' || entry.name === 'task-owners.json') continue;
    const sid = entry.name.slice(0, -5);
    if (!SAFE_SESSION_ID_RE.test(sid)) continue;
    const res = readSessionFileDetailed(repoRoot, sid, { retryDelaysMs: [] });
    if (res.status === 'ok') metas.push(toMeta(res.session));
  }
  return metas.sort((a, b) => compareDescIso(a.updatedAt, b.updatedAt) || compareDescIso(a.createdAt, b.createdAt));
}

function loadOrRebuildIndexForSave(repoRoot: string, readOptions?: ReadJsonRetryOptions): ChatSessionIndex {
  const res = loadSessionIndexDetailed(repoRoot, readOptions);
  if (res.status === 'ok') return res.index;
  if (res.status === 'missing') return { activeSessionId: null, sessions: [] };
  const isCorruptJson = res.error instanceof SyntaxError && !getErrnoCode(res.error);
  if (!isCorruptJson) {
    console.error('[Crucible Chat] Refusing to overwrite locked/unreadable index.json:', res.error);
    throw res.error;
  }
  console.error('[Crucible Chat] Rebuilding corrupt chat session index.json:', res.error);
  const sessions = rebuildSessionMetasFromDir(repoRoot);
  return { activeSessionId: sessions[0]?.id ?? null, sessions };
}

export function saveSession(
  repoRoot: string,
  session: ChatSession,
  setActive = true,
  options?: SaveSessionOptions,
): void {
  const normalized = withNormalizedOwnership(session);
  writeFileAtomic(sessionPath(repoRoot, normalized.id), `${JSON.stringify(normalized, null, 2)}\n`, options?.writeOptions);
  const index = loadOrRebuildIndexForSave(repoRoot, options?.indexReadOptions);
  const meta = toMeta(normalized);
  const next = [meta, ...index.sessions.filter((s) => s.id !== normalized.id)];
  saveIndex(repoRoot, { activeSessionId: setActive ? normalized.id : (index.activeSessionId ?? normalized.id), sessions: next }, options?.writeOptions);
}

function persistSessionInPlace(repoRoot: string, session: ChatSession, options?: SaveSessionOptions): void {
  const normalized = withNormalizedOwnership(session);
  writeFileAtomic(sessionPath(repoRoot, normalized.id), `${JSON.stringify(normalized, null, 2)}\n`, options?.writeOptions);
  const index = loadOrRebuildIndexForSave(repoRoot, options?.indexReadOptions);
  const meta = toMeta(normalized);
  const hasExisting = index.sessions.some((s) => s.id === normalized.id);
  const next = hasExisting ? index.sessions.map((s) => (s.id === normalized.id ? meta : s)) : [meta, ...index.sessions];
  saveIndex(repoRoot, { activeSessionId: index.activeSessionId ?? normalized.id, sessions: next }, options?.writeOptions);
}

export function createSession(
  repoRoot: string,
  title?: string,
  slug?: string,
  options?: { setActive?: boolean | undefined; model?: string | undefined },
): ChatSession {
  const now = new Date().toISOString();
  const idx = loadSessionIndex(repoRoot);
  const model = normalizeModelOverride(options?.model);
  const validSlug = normalizeTaskSlug(slug);
  const session: ChatSession = {
    id: `s-${randomUUID().slice(0, 8)}`,
    title: title?.trim() || `Consultation ${idx.sessions.length + 1}`,
    lastContextTokens: 0,
    backendStepCount: 0,
    turnCount: 0,
    createdAt: now,
    updatedAt: now,
    ...(validSlug ? { ownedSlugs: [validSlug], activeSlug: validSlug, slug: validSlug } : {}),
    ...(model ? { model } : {}),
    messages: [],
  };
  saveSession(repoRoot, session, options?.setActive ?? true);
  return session;
}

export function getOrCreateActiveSession(repoRoot: string): ChatSession {
  const idx = loadSessionIndex(repoRoot);
  if (idx.activeSessionId) {
    const active = readSessionFile(repoRoot, idx.activeSessionId);
    if (active) return active;
  }
  for (const meta of idx.sessions) {
    const hit = readSessionFile(repoRoot, meta.id);
    if (hit) { saveIndex(repoRoot, { ...idx, activeSessionId: hit.id }); return hit; }
  }
  return createSession(repoRoot);
}

/** Returns the single persistent Orchestrator (O) conversation (`orchestrator-main`), reusing an existing session if present. */
export function getOrCreateOrchestratorSession(repoRoot: string): ChatSession {
  const existing = readSessionFile(repoRoot, ORCHESTRATOR_SINGLE_SESSION_ID);
  if (existing) return existing;
  const idx = loadSessionIndex(repoRoot);
  if (idx.activeSessionId) {
    const active = readSessionFile(repoRoot, idx.activeSessionId);
    if (active) return active;
  }
  for (const meta of idx.sessions) {
    const hit = readSessionFile(repoRoot, meta.id);
    if (hit) { saveIndex(repoRoot, { ...idx, activeSessionId: hit.id }); return hit; }
  }
  const now = new Date().toISOString();
  const session: ChatSession = {
    id: ORCHESTRATOR_SINGLE_SESSION_ID,
    title: 'PdM',
    titleLocked: true,
    lastContextTokens: 0,
    backendStepCount: 0,
    turnCount: 0,
    createdAt: now,
    updatedAt: now,
    messages: [],
  };
  saveSession(repoRoot, session, true);
  return session;
}

export function switchSession(repoRoot: string, sessionId: string): ChatSession {
  const session = readSessionFile(repoRoot, sessionId);
  if (!session) throw new Error(`Chat session not found: ${sessionId}`);
  const idx = loadSessionIndex(repoRoot);
  saveIndex(repoRoot, { activeSessionId: session.id, sessions: idx.sessions.some((s) => s.id === session.id) ? idx.sessions : [toMeta(session), ...idx.sessions] });
  return session;
}

export function renameSession(repoRoot: string, sessionId: string, title: string): ChatSession {
  const session = readSessionFile(repoRoot, sessionId);
  if (!session) throw new Error(`Chat session not found: ${sessionId}`);
  const trimmed = title.trim();
  if (trimmed) {
    session.title = trimmed;
    session.titleLocked = true;
    session.updatedAt = new Date().toISOString();
    saveSession(repoRoot, session, false);
  }
  return session;
}

const TITLE_TABLE_SEP_RE = /^\|?(?:\s*:?-+:?\s*\|)+(?:\s*:?-+:?\s*)?$/;
const TITLE_TAG_AT_RE = /<!--\s*crucible-title\s*:((?:(?!-->)[^\r\n])*)-->/iy;
const FENCE_BACKTICK_OPEN_RE = /^[ \t]*(`{3,})([^`]*)$/;
const FENCE_TILDE_OPEN_RE = /^[ \t]*(~{3,})/;
const FENCE_BACKTICK_CLOSE_RE = /^[ \t]*(`{3,})[ \t]*$/;
const FENCE_TILDE_CLOSE_RE = /^[ \t]*(~{3,})[ \t]*$/;

interface OpenFence {
  char: '`' | '~';
  len: number;
}

function advanceFenceState(line: string, openFence: OpenFence | null): OpenFence | null {
  if (openFence) {
    const closeMatch = (openFence.char === '`' ? FENCE_BACKTICK_CLOSE_RE : FENCE_TILDE_CLOSE_RE).exec(line);
    return closeMatch && closeMatch[1]!.length >= openFence.len ? null : openFence;
  }
  const tickMatch = FENCE_BACKTICK_OPEN_RE.exec(line);
  if (tickMatch) return { char: '`', len: tickMatch[1]!.length };
  const tildeMatch = FENCE_TILDE_OPEN_RE.exec(line);
  if (tildeMatch) return { char: '~', len: tildeMatch[1]!.length };
  return null;
}

function isInsideOpenFence(textBefore: string): boolean {
  const lines = textBefore.split(/\r?\n/);
  let openFence: OpenFence | null = null;
  for (let i = 0; i < lines.length - 1; i += 1) {
    openFence = advanceFenceState(lines[i]!, openFence);
  }
  if (openFence !== null) return true;
  return advanceFenceState(lines[lines.length - 1] ?? '', null) !== null;
}

function isInsideInlineBackticks(lineBefore: string): boolean {
  let openTicks = 0;
  for (let i = 0; i < lineBefore.length; ) {
    if (lineBefore[i] !== '`') { i += 1; continue; }
    let j = i;
    while (j < lineBefore.length && lineBefore[j] === '`') j += 1;
    const count = j - i;
    if (openTicks === 0) openTicks = count;
    else if (count === openTicks) openTicks = 0;
    i = j;
  }
  return openTicks > 0;
}

function splitLinesWithEol(text: string): Array<{ text: string; eol: string }> {
  const out: Array<{ text: string; eol: string }> = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\r') {
      const hasLf = text[i + 1] === '\n';
      out.push({ text: text.slice(start, i), eol: hasLf ? '\r\n' : '\r' });
      if (hasLf) i += 1;
      start = i + 1;
    } else if (ch === '\n') {
      out.push({ text: text.slice(start, i), eol: '\n' });
      start = i + 1;
    }
  }
  if (start < text.length) out.push({ text: text.slice(start), eol: '' });
  return out;
}

function joinCleanedLineSegments(segs: string[]): { tagOnly: boolean; text: string } {
  const contentIndices: number[] = [];
  for (let idx = 0; idx < segs.length; idx += 1) {
    if (/\S/.test(segs[idx]!)) contentIndices.push(idx);
  }
  if (contentIndices.length === 0) return { tagOnly: true, text: '' };

  const first = contentIndices[0]!;
  const last = contentIndices[contentIndices.length - 1]!;
  let out = first > 0 ? `${segs[0]!}${segs[first]!.replace(/^[ \t]+/, '')}` : segs[first]!;

  for (let k = 1; k < contentIndices.length; k += 1) {
    const prevIdx = contentIndices[k - 1]!;
    const curIdx = contentIndices[k]!;
    const curSeg = segs[curIdx]!;
    const hadGapWs =
      /[ \t]$/.test(out) ||
      /^[ \t]/.test(curSeg) ||
      segs.slice(prevIdx + 1, curIdx).some((s) => s.length > 0);
    out = `${out.replace(/[ \t]+$/, '')}${hadGapWs ? ' ' : ''}${curSeg.replace(/^[ \t]+/, '')}`;
  }

  if (last < segs.length - 1) out = out.replace(/[ \t]+$/, '');
  return { tagOnly: false, text: out };
}

function stripTagsFromLine(line: string): { stripped: boolean; tagOnly: boolean; text: string; title: string | null } {
  let openTicks = 0;
  let lastEnd = 0;
  let title: string | null = null;
  const segs: string[] = [];

  for (let i = 0; i < line.length; ) {
    if (line[i] === '`') {
      let j = i;
      while (j < line.length && line[j] === '`') j += 1;
      const count = j - i;
      if (openTicks === 0) openTicks = count;
      else if (count === openTicks) openTicks = 0;
      i = j;
      continue;
    }
    if (openTicks === 0 && line[i] === '<') {
      TITLE_TAG_AT_RE.lastIndex = i;
      const match = TITLE_TAG_AT_RE.exec(line);
      if (match) {
        segs.push(line.slice(lastEnd, i));
        const val = (match[1] ?? '').trim();
        if (val) title = val;
        i += match[0].length;
        lastEnd = i;
        continue;
      }
    }
    i += 1;
  }

  if (segs.length === 0) return { stripped: false, tagOnly: false, text: line, title: null };
  segs.push(line.slice(lastEnd));
  const cleaned = joinCleanedLineSegments(segs);
  return { stripped: true, tagOnly: cleaned.tagOnly, text: cleaned.text, title };
}

function trimAfterTagStrip(textBefore: string): string {
  return textBefore.replace(/[ \t]+$/, '').replace(/(?:\r?\n[ \t]*)+$/, '');
}

/** Normalizes a candidate session title by stripping Markdown syntax and truncating safely by Unicode code points. */
const PLACEHOLDER_TITLE_RE = /^(?:short title in the user language|10[〜~\-]20文字程度の要約タイトル|要約タイトル|<title>|title)$/i;

/** Strips markdown/quote syntax and normalizes a candidate title string; returns null if empty or placeholder. */
export function normalizeSessionTitle(raw: string, maxChars = 24): string | null {
  let s = raw.replace(/\s+/g, ' ').trim();
  let prev = '';
  while (s !== prev) {
    prev = s;
    s = s
      .replace(/^>\s*/, '')
      .replace(/^#{1,6}\s+/, '')
      .replace(/^(?:[-*+]|\d+\.)\s+/, '')
      .trim();
  }
  s = s
    .replace(/!?\[([^\]\n]*)\]\([^)\n]+\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*((?:(?!\*\*).)+)\*\*/g, '$1')
    .replace(/~~((?:(?!~~).)+)~~/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  while (s.length >= 2) {
    const first = s[0];
    const last = s[s.length - 1];
    if ((first === '"' || first === "'") && last === first && !s.slice(1, -1).includes(first)) {
      s = s.slice(1, -1).trim();
    } else {
      break;
    }
  }
  s = s.replace(/\s+/g, ' ').trim();
  if (!s || maxChars <= 0 || PLACEHOLDER_TITLE_RE.test(s)) return null;
  const pts = Array.from(s);
  if (pts.length <= maxChars) return s;
  if (maxChars === 1) return '…';
  return `${pts.slice(0, maxChars - 1).join('').trimEnd()}…`;
}

type ProcessedLine =
  | { kind: 'kept'; text: string; eol: string }
  | { kind: 'blank'; eol: string }
  | { kind: 'removed' };

/** Extracts `<!-- crucible-title: ... -->` metadata outside fences/backticks across the document and strips all tags from Markdown. */
export function extractTitleAndStripTag(markdown: string): { markdown: string; title: string | null } {
  let openFence: OpenFence | null = null;
  let title: string | null = null;
  let anyStripped = false;
  const processed: ProcessedLine[] = [];

  for (const line of splitLinesWithEol(markdown)) {
    const nextFence = advanceFenceState(line.text, openFence);
    const isFenceLine = openFence !== null || nextFence !== null;
    openFence = nextFence;
    if (isFenceLine) {
      processed.push({ kind: 'kept', text: line.text, eol: line.eol });
      continue;
    }
    const lineRes = stripTagsFromLine(line.text);
    if (lineRes.stripped) {
      anyStripped = true;
      if (lineRes.title) title = lineRes.title;
    }
    if (lineRes.tagOnly) {
      processed.push({ kind: 'removed' });
    } else if (!/\S/.test(lineRes.text)) {
      processed.push({ kind: 'blank', eol: line.eol });
    } else {
      processed.push({ kind: 'kept', text: lineRes.text, eol: line.eol });
    }
  }

  if (!anyStripped) return { markdown, title: null };

  const keptOut: Array<{ text: string; eol: string }> = [];
  for (let idx = 0; idx < processed.length; ) {
    const item = processed[idx]!;
    if (item.kind === 'kept') {
      keptOut.push({ text: item.text, eol: item.eol });
      idx += 1;
      continue;
    }
    const runStart = idx;
    let hasRemoved = false;
    let firstBlankEol: string | null = null;
    while (idx < processed.length && processed[idx]!.kind !== 'kept') {
      const cur = processed[idx]!;
      if (cur.kind === 'removed') hasRemoved = true;
      else if (firstBlankEol === null) firstBlankEol = cur.eol;
      idx += 1;
    }
    if (!hasRemoved) {
      for (let k = runStart; k < idx; k += 1) {
        const b = processed[k]!;
        if (b.kind === 'blank') keptOut.push({ text: '', eol: b.eol });
      }
    } else if (keptOut.length === 0) {
      // Drop leading blank/removed lines around a leading tag-only removal
    } else if (idx >= processed.length) {
      keptOut[keptOut.length - 1]!.eol = '';
    } else if (firstBlankEol !== null) {
      keptOut.push({ text: '', eol: firstBlankEol });
    }
  }

  return { markdown: keptOut.map((l) => `${l.text}${l.eol}`).join(''), title };
}

/** Strips completed and incomplete trailing `<!-- crucible-title:...` tags during live streaming. */
export function stripTitleTagForStreaming(markdown: string): string {
  let work = extractTitleAndStripTag(markdown).markdown;
  const lastOpen = work.lastIndexOf('<!--');
  if (lastOpen < 0) return work;
  const afterOpen = work.slice(lastOpen + 4);
  if (afterOpen.includes('-->')) return work;
  const tailNoTrailWs = afterOpen.replace(/\s+$/, '');
  if (/[\r\n]/.test(tailNoTrailWs)) return work;
  const before = work.slice(0, lastOpen);
  if (isInsideOpenFence(before)) return work;
  const lineBefore = before.slice(Math.max(before.lastIndexOf('\n'), before.lastIndexOf('\r')) + 1);
  if (lineBefore.endsWith('`') || isInsideInlineBackticks(lineBefore)) return work;
  const body = tailNoTrailWs.replace(/^[ \t]+/, '');
  const lower = body.toLowerCase();
  const isTitlePrefix =
    lower === '' ||
    'crucible-title:'.startsWith(lower) ||
    /^crucible-title[ \t]*:/i.test(body);
  if (!isTitlePrefix) return work;
  work = trimAfterTagStrip(before);
  return extractTitleAndStripTag(work).markdown;
}

/** Derives a session title with priority: explicit tag > first H1-H4 heading > first meaningful line. */
export function deriveSessionTitle(markdown: string, explicitTitle?: string | null, maxChars = 24): string | null {
  if (explicitTitle) {
    const fromExplicit = normalizeSessionTitle(explicitTitle, maxChars);
    if (fromExplicit) return fromExplicit;
  }
  const nonFenceLines: string[] = [];
  let inFence = false;
  for (const rawLine of markdown.replace(/\r\n?/g, '\n').split('\n')) {
    if (/^\s*```/.test(rawLine)) { inFence = !inFence; continue; }
    if (!inFence) nonFenceLines.push(rawLine);
  }
  for (const line of nonFenceLines) {
    const m = /^#{1,4}\s+(.+)$/.exec(line);
    if (!m) continue;
    const title = normalizeSessionTitle(m[1]!, maxChars);
    if (title) return title;
  }
  for (const line of nonFenceLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^(?:-{3,}|\*{3,}|_{3,})\s*$/.test(trimmed)) continue;
    if (TITLE_TABLE_SEP_RE.test(trimmed)) continue;
    if (/^<!--.*-->$/.test(trimmed)) continue;
    const title = normalizeSessionTitle(trimmed, maxChars);
    if (title) return title;
  }
  return null;
}

export const getSession = (repoRoot: string, sessionId: string): ChatSession | null => readSessionFile(repoRoot, sessionId);

export type TaskOwnershipState = 'active' | 'closed';
export type TaskOwnerCloseReason = 'accepted' | 'discarded' | 'released';

export interface TaskOwnerRecord {
  slug: string;
  sessionId: string;
  state: TaskOwnershipState;
  createdAt: string;
  updatedAt: string;
  closedReason?: TaskOwnerCloseReason | undefined;
}

export interface TaskOwnerRegistry {
  schemaVersion: 'crucible-task-owners-v1';
  owners: Record<string, TaskOwnerRecord>;
}

const VALID_CLOSE_REASONS = new Set<TaskOwnerCloseReason>(['accepted', 'discarded', 'released']);

/** Returns the path to the durable per-session task ownership registry file. */
export function getTaskOwnersPath(repoRoot: string): string {
  return path.join(sessionsDir(repoRoot), 'task-owners.json');
}

function emptyTaskOwnerRegistry(): TaskOwnerRegistry {
  return { schemaVersion: 'crucible-task-owners-v1', owners: {} };
}

/** Loads and validates `.crucible-runtime/chat-sessions/task-owners.json`, returning an empty registry if missing or corrupt. */
export function loadTaskOwnerRegistry(repoRoot: string): TaskOwnerRegistry {
  const res = readJsonFileWithRetry<TaskOwnerRegistry>(getTaskOwnersPath(repoRoot), (parsed) => {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new SyntaxError('Invalid task owners registry JSON structure');
    }
    const raw = parsed as Record<string, unknown>;
    if (raw['schemaVersion'] !== 'crucible-task-owners-v1') {
      throw new SyntaxError('Unsupported task owners registry schemaVersion');
    }
    const rawOwners = raw['owners'];
    if (!rawOwners || typeof rawOwners !== 'object' || Array.isArray(rawOwners)) {
      throw new SyntaxError('Invalid task owners map');
    }
    const owners: Record<string, TaskOwnerRecord> = {};
    for (const [slug, val] of Object.entries(rawOwners as Record<string, unknown>)) {
      if (!TASK_SLUG_RE.test(slug) || !val || typeof val !== 'object' || Array.isArray(val)) continue;
      const rec = val as Record<string, unknown>;
      const sessionId = typeof rec['sessionId'] === 'string' ? rec['sessionId'].trim() : '';
      const state = rec['state'];
      if (!SAFE_SESSION_ID_RE.test(sessionId) || (state !== 'active' && state !== 'closed')) continue;
      const now = new Date().toISOString();
      const createdAt = typeof rec['createdAt'] === 'string' && rec['createdAt'] ? rec['createdAt'] : now;
      const updatedAt = typeof rec['updatedAt'] === 'string' && rec['updatedAt'] ? rec['updatedAt'] : createdAt;
      const rawReason = rec['closedReason'];
      const closedReason = state === 'closed' && typeof rawReason === 'string' && VALID_CLOSE_REASONS.has(rawReason as TaskOwnerCloseReason)
        ? (rawReason as TaskOwnerCloseReason)
        : undefined;
      owners[slug] = {
        slug,
        sessionId,
        state,
        createdAt,
        updatedAt,
        ...(closedReason ? { closedReason } : {}),
      };
    }
    return { schemaVersion: 'crucible-task-owners-v1', owners };
  });
  return res.status === 'ok' ? res.value : emptyTaskOwnerRegistry();
}

function saveTaskOwnerRegistry(repoRoot: string, registry: TaskOwnerRegistry, writeOptions?: WriteFileAtomicOptions): void {
  writeFileAtomic(getTaskOwnersPath(repoRoot), `${JSON.stringify(registry, null, 2)}\n`, writeOptions);
}

function removeSlugFromSession(session: ChatSession, slug: string): boolean {
  const prevOwned = normalizeOwnedSlugs(session.ownedSlugs);
  const nextOwned = prevOwned.filter((s) => s !== slug);
  const prevActive = normalizeTaskSlug(session.activeSlug) ?? normalizeTaskSlug(session.slug);
  const hadSlug = prevOwned.includes(slug) || prevActive === slug;
  if (!hadSlug) return false;
  if (nextOwned.length > 0) session.ownedSlugs = nextOwned;
  else delete session.ownedSlugs;
  if (prevActive === slug) {
    const fallback = nextOwned.at(-1);
    if (fallback) {
      session.activeSlug = fallback;
      session.slug = fallback;
    } else {
      delete session.activeSlug;
      delete session.slug;
    }
  }
  return true;
}

/** Returns the ownership record for `slug` (active-only by default unless `includeClosed` is true). */
export function getTaskOwner(
  repoRoot: string,
  slug: string,
  options?: { includeClosed?: boolean | undefined },
): TaskOwnerRecord | null {
  const validSlug = normalizeTaskSlug(slug);
  if (!validSlug) return null;
  const rec = loadTaskOwnerRegistry(repoRoot).owners[validSlug];
  if (!rec) return null;
  if (rec.state === 'closed' && options?.includeClosed !== true) return null;
  return rec;
}

/** Returns all active task ownership records keyed by slug. */
export function getActiveTaskOwners(repoRoot: string): Record<string, TaskOwnerRecord> {
  const reg = loadTaskOwnerRegistry(repoRoot);
  const active: Record<string, TaskOwnerRecord> = {};
  for (const [slug, rec] of Object.entries(reg.owners)) {
    if (rec.state === 'active') active[slug] = rec;
  }
  return active;
}

/** Maps `slug -> ownerSessionId` for all active task records owned by sessions other than `currentSessionId`. */
export function getOtherSessionActiveOwners(repoRoot: string, currentSessionId: string): Map<string, string> {
  const out = new Map<string, string>();
  const reg = loadTaskOwnerRegistry(repoRoot);
  for (const [slug, rec] of Object.entries(reg.owners)) {
    if (rec.state === 'active' && rec.sessionId !== currentSessionId) {
      out.set(slug, rec.sessionId);
    }
  }
  return out;
}

/** Reconciles a session's owned slugs against `task-owners.json`, omitting externally closed or reassigned slugs. */
export function getSessionActiveOwnedSlugs(
  repoRoot: string,
  session: Pick<ChatSessionMeta, 'id' | 'ownedSlugs' | 'activeSlug' | 'slug'>,
): string[] {
  const reg = loadTaskOwnerRegistry(repoRoot);
  const out: string[] = [];
  const seen = new Set<string>();
  const candidates = normalizeOwnedSlugs(session.ownedSlugs);
  const activeCandidate = normalizeTaskSlug(session.activeSlug) ?? normalizeTaskSlug(session.slug);
  if (activeCandidate && !candidates.includes(activeCandidate)) candidates.push(activeCandidate);

  for (const slug of candidates) {
    const rec = reg.owners[slug];
    if (rec && (rec.state === 'closed' || rec.sessionId !== session.id)) continue;
    if (!seen.has(slug)) {
      seen.add(slug);
      out.push(slug);
    }
  }
  for (const rec of Object.values(reg.owners)) {
    if (rec.state === 'active' && rec.sessionId === session.id && !seen.has(rec.slug)) {
      seen.add(rec.slug);
      out.push(rec.slug);
    }
  }
  return out;
}

export type ClaimTaskOwnershipResult =
  | { ok: true; record: TaskOwnerRecord; session: ChatSession | null }
  | { ok: false; conflictSessionId: string; conflictSessionTitle?: string | undefined };

/** Claims exclusive active ownership of `slug` for `sessionId`, blocking silent steals unless `forceAdopt` is true. */
export function claimTaskOwnership(
  repoRoot: string,
  sessionId: string,
  slug: string,
  options?: { setActive?: boolean | undefined; forceAdopt?: boolean | undefined },
): ClaimTaskOwnershipResult {
  if (!TASK_SLUG_RE.test(slug)) throw new Error(`Invalid task slug: ${slug}`);
  if (!SAFE_SESSION_ID_RE.test(sessionId)) throw new Error(`Invalid session ID: ${sessionId}`);

  const reg = loadTaskOwnerRegistry(repoRoot);
  const existing = reg.owners[slug];
  const now = new Date().toISOString();

  if (existing && existing.state === 'active' && existing.sessionId !== sessionId) {
    if (options?.forceAdopt !== true) {
      const prevSession = readSessionFile(repoRoot, existing.sessionId);
      const idxMeta = prevSession ? undefined : loadSessionIndex(repoRoot).sessions.find((s) => s.id === existing.sessionId);
      const title = (prevSession?.title ?? idxMeta?.title)?.trim() || undefined;
      return {
        ok: false,
        conflictSessionId: existing.sessionId,
        ...(title ? { conflictSessionTitle: title } : {}),
      };
    }
    const prevSession = readSessionFile(repoRoot, existing.sessionId);
    if (prevSession && removeSlugFromSession(prevSession, slug)) {
      prevSession.updatedAt = now;
      persistSessionInPlace(repoRoot, prevSession);
    }
  }

  const createdAt = existing && existing.state === 'active' && existing.sessionId === sessionId ? existing.createdAt : now;
  const record: TaskOwnerRecord = { slug, sessionId, state: 'active', createdAt, updatedAt: now };
  reg.owners[slug] = record;
  saveTaskOwnerRegistry(repoRoot, reg);

  let updatedSession = readSessionFile(repoRoot, sessionId);
  if (updatedSession) {
    const owned = normalizeOwnedSlugs(updatedSession.ownedSlugs);
    if (!owned.includes(slug)) owned.push(slug);
    updatedSession.ownedSlugs = owned;
    if (options?.setActive !== false) {
      updatedSession.activeSlug = slug;
      updatedSession.slug = slug;
    } else {
      const curActive = normalizeTaskSlug(updatedSession.activeSlug) ?? normalizeTaskSlug(updatedSession.slug);
      if (curActive) {
        updatedSession.activeSlug = curActive;
        updatedSession.slug = curActive;
      }
    }
    updatedSession.updatedAt = now;
    persistSessionInPlace(repoRoot, updatedSession);
    updatedSession = withNormalizedOwnership(updatedSession);
  }
  return { ok: true, record, session: updatedSession };
}

/** Releases active ownership of `slug` as `closed` with `reason` and updates the owner session's active slug. */
export function releaseTaskOwnership(
  repoRoot: string,
  slug: string,
  reason: TaskOwnerCloseReason,
  options?: { expectedSessionId?: string | undefined },
): boolean {
  if (!TASK_SLUG_RE.test(slug)) return false;
  const reg = loadTaskOwnerRegistry(repoRoot);
  const rec = reg.owners[slug];
  if (!rec || rec.state !== 'active') return false;
  if (options?.expectedSessionId !== undefined && rec.sessionId !== options.expectedSessionId) return false;

  const now = new Date().toISOString();
  reg.owners[slug] = { ...rec, state: 'closed', closedReason: reason, updatedAt: now };
  saveTaskOwnerRegistry(repoRoot, reg);

  const ownerSession = readSessionFile(repoRoot, rec.sessionId);
  if (ownerSession && removeSlugFromSession(ownerSession, slug)) {
    ownerSession.updatedAt = now;
    persistSessionInPlace(repoRoot, ownerSession);
  }
  return true;
}

/** Releases all active tasks owned by `sessionId` as `released` and returns the released slugs. */
export function releaseAllTasksForSession(repoRoot: string, sessionId: string): string[] {
  if (!SAFE_SESSION_ID_RE.test(sessionId)) throw new Error(`Invalid session ID: ${sessionId}`);
  const reg = loadTaskOwnerRegistry(repoRoot);
  const now = new Date().toISOString();
  const released: string[] = [];

  for (const [slug, rec] of Object.entries(reg.owners)) {
    if (rec.state === 'active' && rec.sessionId === sessionId) {
      reg.owners[slug] = { ...rec, state: 'closed', closedReason: 'released', updatedAt: now };
      released.push(slug);
    }
  }
  if (released.length > 0) {
    saveTaskOwnerRegistry(repoRoot, reg);
  }

  const ownerSession = readSessionFile(repoRoot, sessionId);
  if (ownerSession) {
    let changed = false;
    if (ownerSession.ownedSlugs !== undefined) { delete ownerSession.ownedSlugs; changed = true; }
    if (ownerSession.activeSlug !== undefined) { delete ownerSession.activeSlug; changed = true; }
    if (ownerSession.slug !== undefined) { delete ownerSession.slug; changed = true; }
    if (changed) {
      ownerSession.updatedAt = now;
      persistSessionInPlace(repoRoot, ownerSession);
    }
  }
  return released;
}

export function deleteSession(repoRoot: string, sessionId: string): ChatSession {
  const file = sessionPath(repoRoot, sessionId);
  try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
  releaseAllTasksForSession(repoRoot, sessionId);
  const idx = loadSessionIndex(repoRoot);
  const remaining = idx.sessions.filter((s) => s.id !== sessionId);
  const nextActive = idx.activeSessionId === sessionId ? (remaining[0]?.id ?? null) : idx.activeSessionId;
  saveIndex(repoRoot, { activeSessionId: nextActive, sessions: remaining });
  return getOrCreateActiveSession(repoRoot);
}

export function appendMessage(
  repoRoot: string,
  sessionId: string,
  msg: Omit<ChatMessage, 'id' | 'createdAt'> & { id?: string | undefined; createdAt?: string | undefined },
  options?: { metaPatch?: UpsertMessageMetaPatch | undefined },
): ChatSession {
  const session = readSessionFile(repoRoot, sessionId);
  if (!session) throw new Error(`Chat session not found: ${sessionId}`);
  const now = new Date().toISOString();
  const taskGuard = normalizeTaskGuardInfo(msg.taskGuard);
  const suggestedCommands = normalizeSuggestedCommands(msg.suggestedCommands);
  const revertSlug = normalizeTaskSlug(msg.revertSlug);
  const inspections = normalizeInspectionsList(msg.inspections);
  const orchestratorReport = normalizeOrchestratorReport(msg.orchestratorReport);
  const commentAnchors = normalizeCommentAnchors(msg.commentAnchors);
  const full: ChatMessage = {
    id: msg.id ?? `m-${randomUUID().slice(0, 8)}`,
    role: msg.role,
    markdown: msg.markdown,
    createdAt: msg.createdAt ?? now,
    ...(msg.attachments?.length ? { attachments: msg.attachments } : {}),
    ...(msg.providerBadge ? { providerBadge: msg.providerBadge } : {}),
    ...(msg.activities ? { activities: msg.activities } : {}),
    ...(msg.durationSec !== undefined ? { durationSec: msg.durationSec } : {}),
    ...(msg.error ? { error: msg.error } : {}),
    ...(taskGuard ? { taskGuard } : {}),
    ...(suggestedCommands ? { suggestedCommands } : {}),
    ...(revertSlug ? { revertSlug } : {}),
    ...(inspections ? { inspections } : {}),
    ...(orchestratorReport ? { orchestratorReport } : {}),
    ...(commentAnchors ? { commentAnchors } : {}),
  };
  session.messages.push(full);
  if (full.role === 'user') session.turnCount += 1;
  if (options?.metaPatch) applySessionMetaPatch(session, options.metaPatch);
  session.updatedAt = now;
  saveSession(repoRoot, session, false);
  return session;
}

export interface UpsertMessageMetaPatch {
  agyConversationId?: string | undefined;
  lastContextTokens?: number | undefined;
  backendStepCount?: number | undefined;
  lastWorldSummaryHash?: string | undefined;
  resumedTurnCount?: number | undefined;
  autoTitle?: string | undefined;
  runOutcome?: { status: 'done' | 'error'; unread: boolean } | undefined;
}

function applySessionMetaPatch(session: ChatSession, patch: UpsertMessageMetaPatch): void {
  if (patch.agyConversationId) session.agyConversationId = patch.agyConversationId;
  if (patch.lastContextTokens !== undefined) session.lastContextTokens = patch.lastContextTokens;
  if (patch.backendStepCount !== undefined) session.backendStepCount = normalizeBackendStepCount(patch.backendStepCount);
  if (patch.lastWorldSummaryHash !== undefined) {
    if (patch.lastWorldSummaryHash) session.lastWorldSummaryHash = patch.lastWorldSummaryHash;
    else delete session.lastWorldSummaryHash;
  }
  if (patch.resumedTurnCount !== undefined) {
    session.resumedTurnCount = normalizeBackendStepCount(patch.resumedTurnCount);
  }
  if (patch.autoTitle && session.titleLocked !== true) {
    const normalized = normalizeSessionTitle(patch.autoTitle);
    if (normalized) session.title = normalized;
  }
  if (patch.runOutcome) {
    session.lastRunStatus = patch.runOutcome.status;
    if (patch.runOutcome.unread) session.unread = true;
    else delete session.unread;
  }
}

export interface UpsertMessageOptions {
  syncIndex?: boolean | undefined;
  metaPatch?: UpsertMessageMetaPatch | undefined;
  readOptions?: ReadJsonRetryOptions | undefined;
  writeOptions?: WriteFileAtomicOptions | undefined;
}

/** Inserts or updates a message by ID atomically with optional metadata patching and index sync control. */
export function upsertMessage(
  repoRoot: string,
  sessionId: string,
  msg: Omit<ChatMessage, 'id' | 'createdAt'> & { id: string; createdAt?: string | undefined },
  options?: UpsertMessageOptions,
): ChatSession | null {
  const res = readSessionFileDetailed(repoRoot, sessionId, options?.readOptions);
  if (res.status === 'missing') return null;
  if (res.status === 'error') {
    throw new Error(`Failed to read chat session ${sessionId}: ${res.error.message}`);
  }
  const session = res.session;
  const now = new Date().toISOString();
  const idx = session.messages.findIndex((m) => m.id === msg.id);
  const existing = idx >= 0 ? session.messages[idx] : undefined;
  const taskGuard = normalizeTaskGuardInfo(msg.taskGuard);
  const suggestedCommands = normalizeSuggestedCommands(msg.suggestedCommands);
  const revertSlug = normalizeTaskSlug(msg.revertSlug);
  const inspections = normalizeInspectionsList(msg.inspections);
  const orchestratorReport = normalizeOrchestratorReport(msg.orchestratorReport);
  const commentAnchors = normalizeCommentAnchors(msg.commentAnchors);
  const nextMsg: ChatMessage = {
    id: msg.id,
    role: msg.role,
    markdown: msg.markdown,
    createdAt: msg.createdAt ?? existing?.createdAt ?? now,
    ...(msg.attachments?.length ? { attachments: msg.attachments } : {}),
    ...(msg.providerBadge ? { providerBadge: msg.providerBadge } : {}),
    ...(msg.activities ? { activities: msg.activities } : {}),
    ...(msg.durationSec !== undefined ? { durationSec: msg.durationSec } : {}),
    ...(msg.error ? { error: msg.error } : {}),
    ...(taskGuard ? { taskGuard } : {}),
    ...(suggestedCommands ? { suggestedCommands } : {}),
    ...(revertSlug ? { revertSlug } : {}),
    ...(inspections ? { inspections } : {}),
    ...(orchestratorReport ? { orchestratorReport } : {}),
    ...(commentAnchors ? { commentAnchors } : {}),
  };
  if (idx >= 0) {
    session.messages[idx] = nextMsg;
  } else {
    session.messages.push(nextMsg);
    if (nextMsg.role === 'user') session.turnCount += 1;
  }
  const patch = options?.metaPatch;
  if (patch) applySessionMetaPatch(session, patch);
  session.updatedAt = now;
  if (options?.syncIndex === false) {
    writeFileAtomic(sessionPath(repoRoot, session.id), `${JSON.stringify(session, null, 2)}\n`, options?.writeOptions);
  } else {
    saveSession(repoRoot, session, false, {
      ...(options?.readOptions ? { indexReadOptions: options.readOptions } : {}),
      ...(options?.writeOptions ? { writeOptions: options.writeOptions } : {}),
    });
  }
  return session;
}

/** Computes a short deterministic SHA-256 hash of a trimmed logical world summary for diff-only injection. */
export function hashWorldSummary(summary: string): string {
  return createHash('sha256').update(summary.trim(), 'utf8').digest('hex').slice(0, 16);
}

export function rotateSessionBackend(repoRoot: string, sessionId: string): ChatSession {
  const session = readSessionFile(repoRoot, sessionId);
  if (!session) throw new Error(`Chat session not found: ${sessionId}`);
  delete session.agyConversationId;
  delete session.lastWorldSummaryHash;
  session.lastContextTokens = 0;
  session.backendStepCount = 0;
  session.resumedTurnCount = 0;
  session.updatedAt = new Date().toISOString();
  saveSession(repoRoot, session, false);
  return session;
}

/** Silently rotates an active agy backend session if token or step limits are reached (no system message appended). */
export function maybeAutoRotateSession(
  repoRoot: string,
  session: ChatSession,
  opts: { autoRotateTokens: number; autoRotateMaxSteps: number },
): ChatSession {
  if (!session.agyConversationId) return session;
  const currentTokens = session.lastContextTokens;
  const currentSteps = session.backendStepCount ?? 0;
  const tokenTriggered = opts.autoRotateTokens > 0 && currentTokens >= opts.autoRotateTokens;
  const stepTriggered = opts.autoRotateMaxSteps > 0 && currentSteps >= opts.autoRotateMaxSteps;
  if (!tokenTriggered && !stepTriggered) return session;
  return rotateSessionBackend(repoRoot, session.id);
}

/** Manually compacts/rotates an active agy backend session or logs a fresh-state notice. */
export function compactSessionBackend(repoRoot: string, session: ChatSession): ChatSession {
  if (!session.agyConversationId) {
    return appendMessage(repoRoot, session.id, { role: 'system', markdown: '— The backend session is already fresh —' });
  }
  const rotated = rotateSessionBackend(repoRoot, session.id);
  return appendMessage(repoRoot, rotated.id, { role: 'system', markdown: '— Compacted context and switched backend sessions —' });
}

/** Updates backend metadata fields on an existing persisted session without adding a message. */
export function patchSessionBackendMeta(
  repoRoot: string,
  sessionId: string,
  patch: {
    agyConversationId?: string;
    lastContextTokens?: number;
    backendStepCount?: number;
    lastWorldSummaryHash?: string;
    resumedTurnCount?: number;
  },
): void {
  const cur = getSession(repoRoot, sessionId);
  if (!cur) return;
  if (patch.agyConversationId) cur.agyConversationId = patch.agyConversationId;
  if (patch.lastContextTokens !== undefined) cur.lastContextTokens = patch.lastContextTokens;
  if (patch.backendStepCount !== undefined) cur.backendStepCount = normalizeBackendStepCount(patch.backendStepCount);
  if (patch.lastWorldSummaryHash !== undefined) {
    if (patch.lastWorldSummaryHash) cur.lastWorldSummaryHash = patch.lastWorldSummaryHash;
    else delete cur.lastWorldSummaryHash;
  }
  if (patch.resumedTurnCount !== undefined) cur.resumedTurnCount = normalizeBackendStepCount(patch.resumedTurnCount);
  saveSession(repoRoot, cur, false);
}

/** Updates worktree binding/state metadata atomically without altering updatedAt or sidebar order. */
export function patchSessionWorktreeMeta(
  repoRoot: string,
  sessionId: string,
  patch: {
    worktreeSlug?: string | null;
    worktreeBranch?: string | null;
    worktreePath?: string | null;
    worktreeState?: ChatWorktreeUiState | null;
  },
): ChatSession | null {
  const session = readSessionFile(repoRoot, sessionId);
  if (!session) return null;
  if ('worktreeSlug' in patch) {
    const slug = patch.worktreeSlug === null ? undefined : normalizeTaskSlug(patch.worktreeSlug);
    if (slug) session.worktreeSlug = slug;
    else delete session.worktreeSlug;
  }
  if ('worktreeBranch' in patch) {
    const branch = typeof patch.worktreeBranch === 'string' && patch.worktreeBranch.trim() ? patch.worktreeBranch.trim() : undefined;
    if (branch) session.worktreeBranch = branch;
    else delete session.worktreeBranch;
  }
  if ('worktreePath' in patch) {
    const wtPath = typeof patch.worktreePath === 'string' && patch.worktreePath.trim() ? patch.worktreePath.trim() : undefined;
    if (wtPath) session.worktreePath = wtPath;
    else delete session.worktreePath;
  }
  if ('worktreeState' in patch) {
    const st = patch.worktreeState;
    if (st === 'active' || st === 'syncing' || st === 'merging' || st === 'merge-failed') session.worktreeState = st;
    else delete session.worktreeState;
  }
  persistSessionInPlace(repoRoot, session);
  return session;
}

/** Records the outcome of a completed run and sets/clears unread state without altering updatedAt. */
export function markSessionRunOutcome(
  repoRoot: string,
  sessionId: string,
  outcome: 'done' | 'error',
  unread: boolean,
): ChatSession | null {
  const session = readSessionFile(repoRoot, sessionId);
  if (!session) return null;
  session.lastRunStatus = outcome;
  if (unread) session.unread = true;
  else delete session.unread;
  persistSessionInPlace(repoRoot, session);
  return session;
}

/** Marks an unread session as read atomically without altering updatedAt or writing when already read. */
export function markSessionRead(repoRoot: string, sessionId: string): ChatSession | null {
  const session = readSessionFile(repoRoot, sessionId);
  if (!session) return null;
  if (session.unread !== true) return session;
  delete session.unread;
  persistSessionInPlace(repoRoot, session);
  return session;
}

/** Updates per-session model override atomically without altering updatedAt or sidebar order. */
export function setSessionModel(repoRoot: string, sessionId: string, model: string | undefined): ChatSession | null {
  const session = readSessionFile(repoRoot, sessionId);
  if (!session) return null;
  const normalized = normalizeModelOverride(model);
  if (normalized) session.model = normalized;
  else delete session.model;
  persistSessionInPlace(repoRoot, session);
  return session;
}

function setSessionLinkedId(
  repoRoot: string,
  sessionId: string,
  field: 'consultSessionId' | 'discussSessionId',
  value: string | undefined,
  label: string,
): ChatSession | null {
  const session = readSessionFile(repoRoot, sessionId);
  if (!session) return null;
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) {
    delete session[field];
  } else {
    if (!isValidConsultSessionId(trimmed)) {
      throw new Error(`Invalid ${label} session ID: ${value}`);
    }
    session[field] = trimmed;
  }
  persistSessionInPlace(repoRoot, session);
  return session;
}

/** Updates per-session consult session ID atomically without altering updatedAt or sidebar order. */
export function setSessionConsultId(repoRoot: string, sessionId: string, consultSessionId: string | undefined): ChatSession | null {
  return setSessionLinkedId(repoRoot, sessionId, 'consultSessionId', consultSessionId, 'consult');
}

/** Updates per-session discuss session ID atomically without altering updatedAt or sidebar order. */
export function setSessionDiscussId(repoRoot: string, sessionId: string, discussSessionId: string | undefined): ChatSession | null {
  return setSessionLinkedId(repoRoot, sessionId, 'discussSessionId', discussSessionId, 'discuss');
}

/** Updates per-session composer draft atomically without altering updatedAt or rewriting index.json. */
export function setSessionDraft(
  repoRoot: string,
  sessionId: string,
  draft: ChatSessionDraft | null | undefined,
): ChatSession | null {
  const session = readSessionFile(repoRoot, sessionId);
  if (!session) return null;
  const normalized = normalizeSessionDraft(draft);
  if (draftsEqual(session.draft, normalized)) return session;
  if (normalized) session.draft = normalized;
  else delete session.draft;
  writeFileAtomic(sessionPath(repoRoot, session.id), `${JSON.stringify(session, null, 2)}\n`);
  return session;
}

export function formatPromptWithAttachments(repoRoot: string, text: string, attachments?: readonly ChatAttachment[]): string {
  if (!attachments || attachments.length === 0) return text;
  const lines = attachments.map((a) => {
    const absPath = path.isAbsolute(a.path) ? a.path : path.resolve(repoRoot, a.path);
    const kindNote = a.isImage ? ' (image)' : a.isVideo ? ' (video)' : '';
    return `- ${a.label}: ${absPath}${kindNote}`;
  });
  return `${text ? `${text}\n\n` : ''}## Attached Files\n${lines.join('\n')}`;
}

/** Formats an orchestrator-facing prompt with ONLY opaque session-scoped logical attachment metadata (zero paths or filenames). */
export function formatOrchestratorPromptWithLogicalAttachments(
  text: string,
  attachments?: readonly LogicalAttachmentRef[],
): string {
  if (!attachments || attachments.length === 0) return text;
  const lines = attachments.map(
    (a) => `- #${a.order} \`${a.attachmentId}\` (${a.mediaType}, ${a.sizeBytes} bytes)`,
  );
  return `${text ? `${text}\n\n` : ''}## Attached Visual References\n${lines.join('\n')}\nUse \`coord_inspect\` with these logical \`attachmentIds\` to obtain code-isolated visual descriptions/differences, or bind them to a Task via \`attachmentIds\`.`;
}

const OVERVIEW_ACTIVE_ROW_RE = /^\|\s*`([^`\r\n]+)`\s*\|/;
const OVERVIEW_ACTION_ITEM_RE = /^\s*-\s+\[[ xX]\]\s+(?:\*\*`([^`\r\n]+)`\*\*|`([^`\r\n]+)`)\s*:/;
const OVERVIEW_OVERFLOW_RE = /^\s*-\s+\.\.\.\s+\(\+\d+件;/;

/** Filters another session's active tasks and action items out of `overview.md` while keeping Sections 3–5 and unassigned tasks intact. */
export function filterOverviewForSession(
  overviewMarkdown: string,
  otherSessionOwners: ReadonlyMap<string, string>,
): { markdown: string; otherSessionSlugs: string[] } {
  if (otherSessionOwners.size === 0 || !overviewMarkdown) {
    return { markdown: overviewMarkdown, otherSessionSlugs: [] };
  }
  const hasTrailingNewline = overviewMarkdown.endsWith('\n');
  const lines = overviewMarkdown.replace(/\r\n?/g, '\n').split('\n');
  if (hasTrailingNewline && lines.at(-1) === '') lines.pop();

  const otherSessionSlugs: string[] = [];
  const seenOther = new Set<string>();
  const recordOther = (slug: string): void => {
    if (!seenOther.has(slug)) {
      seenOther.add(slug);
      otherSessionSlugs.push(slug);
    }
  };

  type OverviewSection = 'none' | 'active-tasks' | 'action-items' | 'other';
  const out: string[] = [];
  let currentSection: OverviewSection = 'none';
  let sectionBody: string[] = [];

  const flushSection = (): void => {
    if (currentSection === 'active-tasks') {
      let keptRows = 0;
      let removedRows = 0;
      const filteredBody: string[] = [];
      for (const line of sectionBody) {
        const match = OVERVIEW_ACTIVE_ROW_RE.exec(line);
        if (match) {
          const slug = match[1]!.trim();
          if (otherSessionOwners.has(slug)) {
            removedRows += 1;
            recordOther(slug);
            continue;
          }
          keptRows += 1;
        }
        filteredBody.push(line);
      }
      if (removedRows > 0 && keptRows === 0) {
        const trailingBlanks: string[] = [];
        while (filteredBody.length > 0 && filteredBody.at(-1)!.trim() === '') {
          trailingBlanks.unshift(filteredBody.pop()!);
        }
        out.push('- No active tasks in this session.', ...trailingBlanks);
      } else if (removedRows > 0) {
        out.push(...filteredBody.filter((l) => !OVERVIEW_OVERFLOW_RE.test(l)));
      } else {
        out.push(...filteredBody);
      }
    } else if (currentSection === 'action-items') {
      let keptBullets = 0;
      let removedBullets = 0;
      const filteredBody: string[] = [];
      for (const line of sectionBody) {
        const match = OVERVIEW_ACTION_ITEM_RE.exec(line);
        if (match) {
          const slug = (match[1] ?? match[2] ?? '').trim();
          if (otherSessionOwners.has(slug)) {
            removedBullets += 1;
            recordOther(slug);
            continue;
          }
          keptBullets += 1;
        }
        filteredBody.push(line);
      }
      if (removedBullets > 0 && keptBullets === 0) {
        const trailingBlanks: string[] = [];
        while (filteredBody.length > 0 && filteredBody.at(-1)!.trim() === '') {
          trailingBlanks.unshift(filteredBody.pop()!);
        }
        out.push('- No pending decisions in this session.', ...trailingBlanks);
      } else {
        out.push(...filteredBody);
      }
    } else {
      out.push(...sectionBody);
    }
    sectionBody = [];
  };

  for (const line of lines) {
    if (/^##\s+/.test(line)) {
      flushSection();
      out.push(line);
      if (/^##\s+1\.\s/.test(line) || line.includes('Active Tasks')) currentSection = 'active-tasks';
      else if (/^##\s+2\.\s/.test(line) || line.includes('Action Items')) currentSection = 'action-items';
      else currentSection = 'other';
      continue;
    }
    sectionBody.push(line);
  }
  flushSection();

  const joined = out.join('\n');
  return { markdown: hasTrailingNewline ? `${joined}\n` : joined, otherSessionSlugs };
}

export function buildConsultationPrompt(
  repoRoot: string,
  session: ChatSession,
  userMessage: string,
  isFreshBackend: boolean,
  preflightSection?: string,
  options?: {
    includeRoleReminder?: boolean | undefined;
    orchestratorMode?: boolean | undefined;
    logicalWorldSummary?: string | undefined;
    logicalWorktreeSummary?: string | undefined;
    skipWorldSummary?: boolean | undefined;
    rollingSummary?: string | undefined;
    ragDialogueSection?: string | undefined;
  },
): string {
  const preflight = preflightSection?.trim() ?? '';
  if (options?.orchestratorMode === true) {
    if (!isFreshBackend) {
      const reminder = options.includeRoleReminder === true
        ? buildOrchestratorResumedRoleReminder({
            sessionId: session.id,
            sessionWorktreeSlug: session.worktreeSlug,
            sessionWorktreeSummary: options.logicalWorktreeSummary,
          })
        : '';
      const world = options.skipWorldSummary !== true && options.logicalWorldSummary?.trim()
        ? `## Logical World State Snapshot\n${options.logicalWorldSummary.trim().slice(0, 4000)}`
        : '';
      const baseMsg = [PDM_ROLE, world, reminder, CHAT_RESPONSE_STYLE, userMessage].filter(Boolean).join('\n\n');
      if (session.titleLocked === true) return baseMsg;
      return `${baseMsg}\n\n[System note: End your response with a final line <!-- crucible-title: short title in the user language --> (plain HTML comment, no backticks) summarizing the current topic.]`;
    }
    const sysLines = buildOrchestratorFreshSystemLines({
      sessionId: session.id,
      titleLocked: session.titleLocked === true,
      sessionWorktreeSlug: session.worktreeSlug,
      sessionWorktreeSummary: options.logicalWorktreeSummary,
    });
    const sections: string[] = [sysLines.join('\n')];
    const essentialFile = path.join(repoRoot, 'ESSENTIAL.md');
    if (fs.existsSync(essentialFile)) {
      try {
        const essentialText = fs.readFileSync(essentialFile, 'utf8').trim();
        if (essentialText) sections.push(`## Project Essential Context (ESSENTIAL.md)\n${essentialText.slice(0, 6000)}`);
      } catch { /* ignore unreadable ESSENTIAL.md */ }
    }
    if (options.logicalWorldSummary?.trim()) {
      sections.push(`## Logical World State Snapshot\n${options.logicalWorldSummary.trim().slice(0, 4000)}`);
    }
    if (options.rollingSummary?.trim()) {
      sections.push(`## Session Rolling Summary\n${options.rollingSummary.trim().slice(0, 2500)}`);
    }
    if (options.ragDialogueSection?.trim()) {
      sections.push(`## Relevant Earlier Dialogue (RAG)\n${options.ragDialogueSection.trim().slice(0, 2000)}`);
    }
    const prior = session.messages.filter((m) => m.role !== 'system');
    const lastMsg = prior.at(-1);
    const isCurrentUserMsg =
      lastMsg?.role === 'user' &&
      (lastMsg.markdown === userMessage || userMessage.startsWith(`${lastMsg.markdown}\n\n## Attached Visual References`));
    const recent = (isCurrentUserMsg ? prior.slice(0, -1) : prior).slice(-6);
    if (recent.length > 0) {
      sections.push(`## Recent PdM Dialogue\n${recent.map((m) => `**${m.role}**: ${m.markdown.trim()}`).join('\n\n').slice(0, 4000)}`);
    }
    sections.push(`## Human Message\n${userMessage}`);
    return sections.join('\n\n');
  }
  const otherSessionOwners = getOtherSessionActiveOwners(repoRoot, session.id);
  const ownedSlugs = getSessionActiveOwnedSlugs(repoRoot, session);
  const rawActive = normalizeTaskSlug(session.activeSlug) ?? normalizeTaskSlug(session.slug);
  const effectiveActiveSlug = rawActive && ownedSlugs.includes(rawActive) ? rawActive : ownedSlugs.at(-1);

  if (!isFreshBackend) {
    const roleReminder = options?.includeRoleReminder === true
      ? buildConsultationResumedRoleReminder({ effectiveActiveSlug, ownedSlugs })
      : '';
    const baseMsg = [preflight, roleReminder, userMessage].filter(Boolean).join('\n\n');
    if (session.titleLocked === true) return baseMsg;
    return `${baseMsg}\n\n[System note: End your response with a final line <!-- crucible-title: short title in the user language --> (plain HTML comment, no backticks) summarizing the current topic.]`;
  }
  const { specsDir } = resolveWorkspacePaths(repoRoot);
  const sysLines = buildConsultationFreshSystemLines({
    specsDir,
    sessionId: session.id,
    titleLocked: session.titleLocked === true,
  });
  const sections: string[] = [sysLines.join('\n')];
  sections.push([
    '## Current Session Scope',
    `- **Session ID:** \`${session.id}\``,
    `- **Active Task:** ${effectiveActiveSlug ? `\`${effectiveActiveSlug}\`` : '(none)'}`,
    `- **Owned Active Tasks:** ${ownedSlugs.length > 0 ? ownedSlugs.map((s) => `\`${s}\``).join(', ') : '(none)'}`,
    '- **Scope Rule:** Operate only on this session\'s owned tasks or unassigned tasks; never modify, verify, run, merge, cancel, or revert tasks owned by another chat session.',
  ].join('\n'));
  try {
    const guidanceBlock = buildConsultationCrucibleGuidanceBlock(repoRoot);
    if (guidanceBlock) sections.push(guidanceBlock);
  } catch { /* fail-safe guidance injection */ }
  let otherSessionSlugs: string[] = [];
  const overviewFile = resolveOverviewFilePath(repoRoot);
  if (fs.existsSync(overviewFile)) {
    const rawOverview = fs.readFileSync(overviewFile, 'utf8').trim();
    const filtered = filterOverviewForSession(rawOverview, otherSessionOwners);
    otherSessionSlugs = filtered.otherSessionSlugs;
    const overviewLabel = path.relative(repoRoot, overviewFile).replace(/\\/g, '/') || RUNTIME_OVERVIEW_REL_PATH;
    if (filtered.markdown) sections.push(`## Current ${overviewLabel}\n${filtered.markdown.slice(0, 4000)}`);
  }
  if (otherSessionSlugs.length > 0) {
    const otherLines = otherSessionSlugs.map((slug) => {
      const ownerId = otherSessionOwners.get(slug) ?? 'unknown';
      return `- \`${slug}\` (Owned by another session. Do not modify or run; owner: \`${ownerId}\`)`;
    });
    sections.push(`## Other Chat Sessions (Read-Only — Do NOT Operate)\n${otherLines.join('\n')}`);
  }
  if (options?.rollingSummary?.trim()) {
    sections.push(`## Session Rolling Summary\n${options.rollingSummary.trim().slice(0, 2500)}`);
  }
  if (options?.ragDialogueSection?.trim()) {
    sections.push(`## Relevant Earlier Dialogue (RAG)\n${options.ragDialogueSection.trim().slice(0, 2000)}`);
  }
  const prior = session.messages.filter((m) => m.role !== 'system');
  const lastMsg = prior.at(-1);
  const isCurrentUserMsg = lastMsg?.role === 'user' && (lastMsg.markdown === userMessage || userMessage.startsWith(`${lastMsg.markdown}\n\n## Attached Files`));
  const trimmedPrior = isCurrentUserMsg ? prior.slice(0, -1) : prior;
  const recent = trimmedPrior.slice(-6);
  if (recent.length > 0) {
    const lines: string[] = [];
    let budget = 4000;
    for (let i = recent.length - 1; i >= 0; i -= 1) {
      const m = recent[i]!;
      const chunk = `**${m.role}**: ${m.markdown.trim()}`;
      if (chunk.length > budget && lines.length > 0) break;
      lines.unshift(chunk.slice(0, budget));
      budget -= Math.min(chunk.length, budget);
    }
    sections.push(`## Recent Consultation Dialogue\n${lines.join('\n\n')}`);
  }
  if (preflight) sections.push(preflight);
  sections.push(`## User Message\n${userMessage}`);
  return sections.join('\n\n');
}

const GENERIC_TITLE_RE = /^(?:相談(?:\s*\d+)?|Consultation(?:\s*\d+)?|新規(?:チャット|相談)?(?:\s*\d+)?|無題(?:\s*\d+)?|Untitled(?:\s*\d+)?)$/i;
const ATTACHED_FILES_BLOCK_RE = /(?:^|\r?\n\r?\n?)## Attached Files\r?\n[\s\S]*$/;
const TRACE_PREFIX_RE = /^\[(?:codex|tool|trace)\]\s*(?:cmd|tool|step|call)\s*:/i;
const TRACE_STATUS_RE = /^(?:Created the following subagent:|Tool is running as a background task|Task Description:|Task logs are available at:|\[Message\]\s+sender=)/i;
const TRACE_JSON_RE = /^\s*\{.*"(?:event|step_update|tool_calls?|tool_info|tool_name|step_type|conversation_id|conversationId|subagent_conversation_id|child_conversation_id|logAbsoluteUri)"\s*:/;
const TRACE_CALL_RE = /^\s*(?:read_file|write_file|edit_file|run_command|grep_search|find_by_name|invoke_subagent|manage_task|manage_subagents)\s*\(/;
const PLACEHOLDER_ASSISTANT_TEXTS = new Set(['*(Empty response)*', '*(Interrupted)*', '*(Command interrupted)*', '*(応答が空です)*', '*(中断されました)*', '*(コマンドを中断しました)*']);

function truncateCodePoints(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  const pts = Array.from(text);
  if (pts.length <= maxChars) return text;
  if (maxChars === 1) return '…';
  return `${pts.slice(0, maxChars - 1).join('').trimEnd()}…`;
}

function isRawToolTraceLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  return TRACE_PREFIX_RE.test(trimmed) || TRACE_STATUS_RE.test(trimmed) || TRACE_JSON_RE.test(trimmed) || TRACE_CALL_RE.test(trimmed);
}

function stripMarkdownSyntax(raw: string): string {
  let s = raw.replace(/\s+/g, ' ').trim();
  let prev = '';
  while (s !== prev) {
    prev = s;
    s = s
      .replace(/^>\s*/, '')
      .replace(/^#{1,6}\s+/, '')
      .replace(/^(?:[-*+]|\d+\.)\s+/, '')
      .trim();
  }
  return s
    .replace(/!?\[([^\]\n]*)\]\([^)\n]+\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*((?:(?!\*\*).)+)\*\*/g, '$1')
    .replace(/~~((?:(?!~~).)+)~~/g, '$1')
    .replace(/(^|[^*])\*(?!\s)([^*\n]*?\S)\*(?!\*)/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatAttachmentSummary(attachments: readonly ChatAttachment[]): string {
  const labels: string[] = [];
  for (const att of attachments) {
    const label = att.label.trim() || path.basename(att.path);
    if (label && !labels.includes(label)) labels.push(label);
  }
  if (labels.length === 0) return 'Attachments';
  if (labels.length === 1) return `Files: ${labels[0]!}`;
  if (labels.length === 2) return `Files: ${labels[0]!}, ${labels[1]!}`;
  return `Files: ${labels[0]!}, ${labels[1]!} +${labels.length - 2}`;
}

function isAttachmentOnlyUserMessage(msg: ChatMessage): boolean {
  if (msg.role !== 'user' || !Array.isArray(msg.attachments) || msg.attachments.length === 0) return false;
  const cleaned = msg.markdown.replace(ATTACHED_FILES_BLOCK_RE, '').trim();
  return !cleaned || cleaned === 'Please review the attachments.' || cleaned === '添付ファイルを確認してください。';
}

/** Returns true if a session title is empty or a generic placeholder such as `相談 2`. */
export function isGenericSessionTitle(title: string): boolean {
  const normalized = title.normalize('NFKC').trim();
  return !normalized || GENERIC_TITLE_RE.test(normalized);
}

/** Extracts clean plain-text preview text from Markdown while skipping raw tool traces and syntax markers. */
export function extractPlainTextPreview(markdown: string, maxChars = 120): string {
  if (!markdown || maxChars <= 0) return '';
  const stripped = extractTitleAndStripTag(markdown).markdown.replace(ATTACHED_FILES_BLOCK_RE, '');
  const lines = stripped.replace(/\0/g, '').replace(/\r\n?/g, '\n').split('\n');
  const proseLines: string[] = [];
  const fenceLines: string[] = [];
  let inFence = false;
  let fenceLang = '';
  let currentFence: string[] = [];

  const flushFence = (): void => {
    if (!/^(?:json|jsonl|log|ndjson)$/i.test(fenceLang) && currentFence.length > 0 && !currentFence.some(isRawToolTraceLine)) {
      for (const l of currentFence) {
        const cleaned = stripMarkdownSyntax(l);
        if (cleaned) fenceLines.push(cleaned);
      }
    }
    currentFence = [];
    fenceLang = '';
  };

  for (const rawLine of lines) {
    const fenceOpen = /^\s*```([a-zA-Z0-9_+-]*)\s*$/.exec(rawLine);
    if (fenceOpen) {
      if (inFence) { flushFence(); inFence = false; }
      else { inFence = true; fenceLang = fenceOpen[1] ?? ''; currentFence = []; }
      continue;
    }
    if (inFence) { currentFence.push(rawLine); continue; }
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (isRawToolTraceLine(trimmed)) continue;
    if (/^(?:-{3,}|\*{3,}|_{3,})\s*$/.test(trimmed)) continue;
    if (TITLE_TABLE_SEP_RE.test(trimmed)) continue;
    if (/^<!--.*-->$/.test(trimmed)) continue;
    const cleaned = stripMarkdownSyntax(trimmed);
    if (cleaned) proseLines.push(cleaned);
  }
  if (inFence) flushFence();

  const chosen = (proseLines.length > 0 ? proseLines : fenceLines).join(' ').replace(/\s+/g, ' ').trim();
  return chosen ? truncateCodePoints(chosen, maxChars) : '';
}

/** Derives read-only UI presentation metadata from stored session metadata and full conversation messages. */
export function deriveSessionListItem(meta: ChatSessionMeta, session: ChatSession | null): ChatSessionListItem {
  const rawTitle = (session?.title ?? meta.title ?? '').trim() || 'Consultation';
  const titleLocked = session?.titleLocked ?? meta.titleLocked;
  const ownership = normalizeSessionOwnershipFields(
    session
      ? { ownedSlugs: session.ownedSlugs, activeSlug: session.activeSlug, slug: session.slug }
      : { ownedSlugs: meta.ownedSlugs, activeSlug: meta.activeSlug, slug: meta.slug },
  );
  const model = normalizeModelOverride(session ? session.model : meta.model);
  const agyConversationId = session?.agyConversationId ?? meta.agyConversationId;
  const consultSessionId = normalizeConsultSessionId(session ? session.consultSessionId : meta.consultSessionId);
  const discussSessionId = normalizeConsultSessionId(session ? session.discussSessionId : meta.discussSessionId);
  const rawUnread = session ? session.unread : meta.unread;
  const unread = rawUnread === true;
  const rawLastRunStatus = session ? session.lastRunStatus : meta.lastRunStatus;
  const lastRunStatus = rawLastRunStatus === 'done' || rawLastRunStatus === 'error' ? rawLastRunStatus : undefined;
  const isGenericTitle = titleLocked !== true && isGenericSessionTitle(rawTitle);
  const messages = session?.messages ?? [];
  const messageCount = session ? messages.filter((m) => m.role !== 'system').length : meta.turnCount;

  const userTexts: string[] = [];
  const allAttachments: ChatAttachment[] = [];
  const seenAttachmentKeys = new Set<string>();
  for (const m of messages) {
    if (m.role !== 'user') continue;
    if (Array.isArray(m.attachments)) {
      for (const att of m.attachments) {
        const key = att.path || att.label;
        if (key && !seenAttachmentKeys.has(key)) {
          seenAttachmentKeys.add(key);
          allAttachments.push(att);
        }
      }
    }
    if (isAttachmentOnlyUserMessage(m)) continue;
    const excerpt = extractPlainTextPreview(m.markdown, 240);
    if (excerpt) userTexts.push(excerpt);
  }

  let assistantPreview = '';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]!;
    if (m.role !== 'assistant') continue;
    if (PLACEHOLDER_ASSISTANT_TEXTS.has(m.markdown.trim())) continue;
    const excerpt = extractPlainTextPreview(m.markdown, 120);
    if (excerpt) { assistantPreview = excerpt; break; }
  }

  let preview = 'No messages yet';
  let previewKind: ChatSessionListItem['previewKind'] = 'empty';
  if (userTexts.length > 0) {
    preview = truncateCodePoints(userTexts[userTexts.length - 1]!, 120);
    previewKind = 'user';
  } else if (allAttachments.length > 0) {
    preview = truncateCodePoints(formatAttachmentSummary(allAttachments), 120);
    previewKind = 'attachment';
  } else if (assistantPreview) {
    preview = assistantPreview;
    previewKind = 'assistant';
  }

  let displayTitle = rawTitle;
  if (isGenericTitle && userTexts.length > 0) {
    displayTitle = `${rawTitle} · ${truncateCodePoints(userTexts[0]!, 32)}`;
  } else if (isGenericTitle && allAttachments.length > 0) {
    displayTitle = `${rawTitle} · ${truncateCodePoints(formatAttachmentSummary(allAttachments), 28)}`;
  }

  const searchChunks: string[] = [];
  const seenSearch = new Set<string>();
  const addSearch = (chunk: string): void => {
    const clean = chunk.trim();
    if (clean && !seenSearch.has(clean)) { seenSearch.add(clean); searchChunks.push(clean); }
  };
  for (const txt of userTexts) addSearch(txt);
  for (const att of allAttachments) addSearch(att.label.trim() || path.basename(att.path));
  if (userTexts.length === 0 && assistantPreview) addSearch(assistantPreview);
  const searchText = truncateCodePoints(searchChunks.join(' '), 1600);

  let bestMs = -Infinity;
  let lastActivityAt = '';
  const candidates = [
    session?.updatedAt,
    meta.updatedAt,
    ...messages.map((m) => m.createdAt),
    session?.createdAt,
    meta.createdAt,
  ];
  for (const ts of candidates) {
    const ms = parseTimeMs(ts);
    if (ts && ms > bestMs) {
      bestMs = ms;
      lastActivityAt = ts;
    }
  }
  if (!lastActivityAt) lastActivityAt = session?.updatedAt || meta.updatedAt || meta.createdAt || '';

  return {
    id: session?.id ?? meta.id,
    title: rawTitle,
    ...(titleLocked ? { titleLocked: true } : {}),
    ...ownership,
    ...(model ? { model } : {}),
    ...(agyConversationId ? { agyConversationId } : {}),
    ...(consultSessionId ? { consultSessionId } : {}),
    ...(discussSessionId ? { discussSessionId } : {}),
    ...(unread ? { unread: true } : {}),
    ...(lastRunStatus ? { lastRunStatus } : {}),
    lastContextTokens: session?.lastContextTokens ?? meta.lastContextTokens,
    backendStepCount: normalizeBackendStepCount(session ? session.backendStepCount : meta.backendStepCount),
    ...((session?.lastWorldSummaryHash ?? meta.lastWorldSummaryHash) ? { lastWorldSummaryHash: session?.lastWorldSummaryHash ?? meta.lastWorldSummaryHash } : {}),
    ...((session?.resumedTurnCount ?? meta.resumedTurnCount) ? { resumedTurnCount: session?.resumedTurnCount ?? meta.resumedTurnCount } : {}),
    turnCount: session?.turnCount ?? meta.turnCount,
    createdAt: session?.createdAt ?? meta.createdAt,
    updatedAt: session?.updatedAt ?? meta.updatedAt,
    displayTitle,
    isGenericTitle,
    preview,
    previewKind,
    searchText,
    messageCount,
    lastActivityAt,
  };
}

/** Summarizes a single in-memory ChatSession into a ChatSessionListItem without modifying disk state. */
export function summarizeSession(session: ChatSession): ChatSessionListItem {
  return deriveSessionListItem(toMeta(session), session);
}

/** Lists all indexed sessions with presentation metadata, stably sorted by most recent activity descending. */
export function listSessionSummaries(repoRoot: string): ChatSessionListItem[] {
  const index = loadSessionIndex(repoRoot);
  return index.sessions
    .map((meta, idx) => ({ item: deriveSessionListItem(meta, readSessionFile(repoRoot, meta.id)), idx }))
    .sort((a, b) =>
      compareDescIso(a.item.lastActivityAt, b.item.lastActivityAt) ||
      compareDescIso(a.item.createdAt, b.item.createdAt) ||
      (a.idx - b.idx),
    )
    .map((entry) => entry.item);
}
