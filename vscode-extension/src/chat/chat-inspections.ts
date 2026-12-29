import * as fs from 'node:fs';
import * as path from 'node:path';

export const INSPECTIONS_REL_DIR = '.crucible-runtime/inspections';

export interface ChatInspectionEvidenceRef {
  path: string;
  note: string;
}

export interface ChatInspectionEvidence {
  qualityChangeId?: string;
  inspectionId: string;
  targetScope: 'session_worktree' | 'repo_main';
  worktreeId: string | null;
  question: string;
  observedAt: string;
  confidence: 'high' | 'medium' | 'low';
  humanReportMarkdown: string;
  evidenceRefs: ChatInspectionEvidenceRef[];
  reportRelPath: string;
  observedModel?: string | undefined;
}

const SAFE_INSPECTION_ID_RE = /^[A-Za-z0-9_-]+$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function inspectionsDir(repoRoot: string): string {
  return path.join(repoRoot, '.crucible-runtime', 'inspections');
}

function isSafeReportRelPath(relPath: string): boolean {
  const norm = relPath.trim().replace(/\\/g, '/');
  if (!norm || CONTROL_CHAR_RE.test(norm) || path.isAbsolute(norm) || /^[a-zA-Z]:/.test(norm)) return false;
  if (!norm.startsWith(`${INSPECTIONS_REL_DIR}/`)) return false;
  const rest = norm.slice(INSPECTIONS_REL_DIR.length + 1);
  return Boolean(rest) && !rest.includes('/') && !rest.includes('..');
}

/** Validates and normalizes an untrusted inspection evidence object for safe persistence and rendering. */
export function normalizeChatInspectionEvidence(raw: unknown): ChatInspectionEvidence | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const inspectionId = typeof rec['inspectionId'] === 'string' ? rec['inspectionId'].trim() : '';
  if (!inspectionId || !SAFE_INSPECTION_ID_RE.test(inspectionId)) return null;
  const targetScope = rec['targetScope'] === 'session_worktree' ? 'session_worktree' : rec['targetScope'] === 'repo_main' ? 'repo_main' : null;
  if (!targetScope) return null;
  const worktreeId = typeof rec['worktreeId'] === 'string' && rec['worktreeId'].trim() ? rec['worktreeId'].trim() : null;
  const question = typeof rec['question'] === 'string' ? rec['question'].trim() : '';
  const observedAt = typeof rec['observedAt'] === 'string' ? rec['observedAt'].trim() : '';
  const confRaw = rec['confidence'];
  const confidence: 'high' | 'medium' | 'low' =
    confRaw === 'high' || confRaw === 'medium' || confRaw === 'low' ? confRaw : 'medium';
  const humanReportMarkdown = typeof rec['humanReportMarkdown'] === 'string' ? rec['humanReportMarkdown'].trim() : '';
  const reportRelPath = typeof rec['reportRelPath'] === 'string' ? rec['reportRelPath'].trim().replace(/\\/g, '/') : '';
  if (!humanReportMarkdown || !isSafeReportRelPath(reportRelPath)) return null;

  const evidenceRefs: ChatInspectionEvidenceRef[] = [];
  if (Array.isArray(rec['evidenceRefs'])) {
    for (const item of rec['evidenceRefs']) {
      if (!item || typeof item !== 'object') continue;
      const refRec = item as Record<string, unknown>;
      const refPath = typeof refRec['path'] === 'string' ? refRec['path'].trim().replace(/\\/g, '/') : '';
      if (!refPath || CONTROL_CHAR_RE.test(refPath) || path.isAbsolute(refPath) || /^[a-zA-Z]:/.test(refPath) || refPath.split('/').includes('..')) {
        continue;
      }
      const note = typeof refRec['note'] === 'string' ? refRec['note'].trim() : '';
      evidenceRefs.push({ path: refPath, note });
      if (evidenceRefs.length >= 25) break;
    }
  }
  const observedModel = typeof rec['observedModel'] === 'string' && rec['observedModel'].trim()
    ? rec['observedModel'].trim()
    : undefined;

  return {
    ...(typeof rec['qualityChangeId'] === 'string' && /^qc_[a-f0-9]{32}$/.test(rec['qualityChangeId'])
      ? { qualityChangeId: rec['qualityChangeId'] } : {}),
    inspectionId,
    targetScope,
    worktreeId,
    question,
    observedAt,
    confidence,
    humanReportMarkdown,
    evidenceRefs,
    reportRelPath,
    ...(observedModel ? { observedModel } : {}),
  };
}

/** Captures existing inspection IDs before an Orchestrator turn starts. */
export function snapshotInspectionIds(repoRoot: string): Set<string> {
  const dir = inspectionsDir(repoRoot);
  const ids = new Set<string>();
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.json')) {
        ids.add(entry.name.slice(0, -'.json'.length));
      }
    }
  } catch {
    // Directory may not exist yet.
  }
  return ids;
}

/**
 * Collects new inspection evidence records generated during a turn for `sessionId`.
 * Enforces strict session attribution so concurrent sessions never cross-contaminate evidence cards.
 */
export function collectNewSessionInspections(params: {
  repoRoot: string;
  sessionId: string;
  beforeIds: ReadonlySet<string>;
  startedAtMs: number;
  otherSessionsRunning: boolean;
}): ChatInspectionEvidence[] {
  const dir = inspectionsDir(params.repoRoot);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const collected: ChatInspectionEvidence[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const id = entry.name.slice(0, -'.json'.length);
    if (params.beforeIds.has(id)) continue;
    const fullPath = path.join(dir, entry.name);
    let parsed: unknown;
    try {
      const st = fs.lstatSync(fullPath);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object') continue;
    const rawRec = parsed as Record<string, unknown>;
    const rawSessionId = typeof rawRec['sessionId'] === 'string' && rawRec['sessionId'].trim()
      ? rawRec['sessionId'].trim()
      : null;
    const normalized = normalizeChatInspectionEvidence(parsed);
    if (!normalized) continue;

    const observedMs = Date.parse(normalized.observedAt);
    const belongsToSession = rawSessionId === params.sessionId
      || (rawSessionId === null
        && !params.otherSessionsRunning
        && Number.isFinite(observedMs)
        && observedMs >= params.startedAtMs - 2000);
    if (!belongsToSession) continue;

    collected.push(normalized);
  }

  return collected.sort((a, b) => a.observedAt.localeCompare(b.observedAt) || a.inspectionId.localeCompare(b.inspectionId));
}
