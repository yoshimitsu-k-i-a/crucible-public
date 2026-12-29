import * as fs from 'node:fs';
import * as path from 'node:path';
import { assertSafeSlug, isPlainObject, normalizeWinPath, resolveProjectPaths } from '../../config.js';
import { getStateDbPath, withStateDb } from './state-db.js';
import type { VerificationResult } from '../../types.js';
import type { ForgeExitReason } from '../../observability/cost/usage-cost-core.js';

export type TaskPhase = 'STARTED' | 'WORKER_RUNNING' | 'VERIFIED_READY' | 'VERIFY_FAILED' | 'REVIEW_RUNNING' | 'REVIEW_PASSED' | 'REVIEW_ACTION_NEEDED';

export interface ActiveTaskStatus {
  slug: string;
  phase: TaskPhase;
  baseRef?: string;
  headSha: string | null;
  verifiedSha: string | null;
  verifyPassed: boolean | null;
  verifyAttempts: number;
  effortExcludedFailures?: number;
  lastConversationId?: string | null;
  initialHeadSha?: string | null;
  resumeCount?: number;
  lastExitReason?: ForgeExitReason;
  lastLogPath?: string;
  verification?: VerificationResult;
  note: string;
  startedAt?: string;
  updatedAt: string;
}

export const statusPath = (repoRoot: string, slug: string): string => path.join(normalizeWinPath(repoRoot), '.crucible-runtime', 'status', `${assertSafeSlug(slug)}.json`);

export function readTaskStatus(repoRoot: string, slug: string, readonly = false): ActiveTaskStatus | null {
  const root = normalizeWinPath(repoRoot), safeSlug = assertSafeSlug(slug), file = statusPath(root, safeSlug);
  const dbExists = fs.existsSync(getStateDbPath(root)), jsonExists = fs.existsSync(file);
  if (!dbExists && !jsonExists) return null;
  if (readonly) {
    if (dbExists) { try { const row = withStateDb(root, (db) => db.getTaskStatus(safeSlug), { readonly: true }); if (row) return row; } catch { /* fallback */ } }
    if (!jsonExists) return null;
    try { const p = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown; return isPlainObject(p) && typeof p['phase'] === 'string' && typeof p['updatedAt'] === 'string' ? (p as unknown as ActiveTaskStatus) : null; } catch { return null; }
  }
  return withStateDb(root, (db) => {
    if (jsonExists) db.seedLegacyState({ includeStatusJson: true, usageLedgerRel: resolveProjectPaths(root).usageLedgerRel });
    return db.getTaskStatus(safeSlug);
  });
}
