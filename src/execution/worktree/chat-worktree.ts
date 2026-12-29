import { rebaseOnto, listConflictFiles as readConflictFiles } from './git-client.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { deriveChatWorktreeSlug } from './chat-worktree-id.js';
export { deriveChatWorktreeSlug } from './chat-worktree-id.js';
import {
  assertSafeSlug,
  resolveSpecRelPath,
  loadConfig,
  normalizeWinPath,
  resolveProjectPaths,
} from '../../config.js';
import {
  cancelWorkOrder,
  listLogicalChatWorktrees,
  recordIntegrationOutcome,
  type LogicalChatWorktreeView,
} from '../../governance/protocol/protocol-ledger.js';

export { listLogicalChatWorktrees, type LogicalChatWorktreeView };
import { getStateDbPath, withStateDb } from '../../infrastructure/database/state-db.js';
import { writeOverviewSnapshot } from '../../infrastructure/database/state-snapshot.js';
import type { CrucibleConfig, VerificationResult } from '../../types.js';
import { verifyWorkspace } from '../../verification/evidence/verifier.js';
import {
  applyWorktreeCopies,
  applyWorktreeJunctions,
  assertSafeContainedSpecPath,
  checkVisualMerge,
  cleanupOrphanedWorktreeDirIfSafe,
  getBranchName,
  getWorktreePath,
  listDirtyPaths,
  listWorktreeChangedFiles,
  removeWorktreeSafely,
  resolveDefaultBaseRef,
  runGit,
  runGitRaw,
  withRepoLock,
  withVerifyLock,
} from './worktree.js';

export interface ChatWorktreeActiveBatchSummary {
  batchId: string;
  status: string;
  stagedCount: number;
  totalCount: number;
  failureReason?: string;
}

export interface ChatWorktreeStatus {
  exists: boolean;
  slug: string;
  branchName: string;
  worktreePath: string;
  baseRef: string;
  dirtyCount: number;
  dirtyFiles: string[];
  aheadCount: number;
  behindMainCount: number;
  hasChanges: boolean;
  conflictFiles: string[];
  activeBatch?: ChatWorktreeActiveBatchSummary;
}

export interface ChatWorktreeInitResult {
  created: boolean;
  slug: string;
  branchName: string;
  worktreePath: string;
  baseRef: string;
  status: ChatWorktreeStatus;
}

export interface ChatWorktreeSyncResult {
  ok: boolean;
  synced: boolean;
  alreadyUpToDate: boolean;
  conflicted: boolean;
  conflictFiles: string[];
  stashPreserved?: boolean;
  error?: string;
  status: ChatWorktreeStatus;
}

export interface ChatWorktreeMergeResult {
  ok: boolean;
  merged: boolean;
  noChanges: boolean;
  phase?: 'rebase-conflict' | 'rebase-failed' | 'verify-failed' | 'precondition-failed';
  slug: string;
  branchName: string;
  mergedCommitSha?: string;
  conflictFiles?: string[];
  failedSteps?: Array<{ step: string; detail: string }>;
  error?: string;
  cleanupWarning?: string;
}

export interface ChatWorktreeDiscardResult {
  ok: true;
  slug: string;
  branchName: string;
  removedWorktree: boolean;
  removedBranch: boolean;
  cleanupWarning?: string;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function listConflictFiles(worktreePath: string): Promise<string[]> {
  return readConflictFiles(worktreePath).catch(() => []);
}

async function revCount(cwd: string, range: string): Promise<number> {
  try {
    const raw = await runGit(cwd, ['rev-list', '--count', range]);
    const parsed = Number.parseInt(raw.trim(), 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

function isIgnoredRuntimeDirtyPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/');
  return norm === '.crucible-runtime' || norm.startsWith('.crucible-runtime/');
}

async function removeUntrackedRootSpecIfUntracked(root: string, slug: string, config?: CrucibleConfig): Promise<boolean> {
  try {
    const paths = resolveProjectPaths(root, config);
    const specRel = resolveSpecRelPath(root, paths, slug);
    if (specRel.startsWith('.crucible-runtime/')) return false;
    const specAbs = path.join(root, specRel);
    if (!fs.existsSync(specAbs)) return false;
    const isTracked = await runGit(root, ['ls-files', '--error-unmatch', specRel]).then(() => true, () => false);
    if (!isTracked) {
      fs.rmSync(specAbs, { force: true });
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function readStatusUnlocked(root: string, slug: string, baseRef: string): Promise<ChatWorktreeStatus> {
  const branchName = getBranchName(slug);
  const worktreePath = getWorktreePath(root, slug);
  if (!fs.existsSync(path.join(worktreePath, '.git'))) {
    return {
      exists: false,
      slug,
      branchName,
      worktreePath,
      baseRef,
      dirtyCount: 0,
      dirtyFiles: [],
      aheadCount: 0,
      behindMainCount: 0,
      hasChanges: false,
      conflictFiles: [],
    };
  }
  const [dirtyFiles, aheadCount, behindMainCount, conflictFiles] = await Promise.all([
    listDirtyPaths(worktreePath).catch(() => [] as string[]),
    revCount(worktreePath, `${baseRef}..HEAD`),
    revCount(worktreePath, `HEAD..${baseRef}`),
    listConflictFiles(worktreePath),
  ]);
  return {
    exists: true,
    slug,
    branchName,
    worktreePath,
    baseRef,
    dirtyCount: dirtyFiles.length,
    dirtyFiles,
    aheadCount,
    behindMainCount,
    hasChanges: dirtyFiles.length > 0 || aheadCount > 0,
    conflictFiles,
  };
}

/** Reads the live Git status of a chat session's dedicated worktree relative to `baseRef` (`main`). */
export async function getChatWorktreeStatus(params: {
  repoRoot: string;
  sessionId: string;
  baseRef?: string;
}): Promise<ChatWorktreeStatus> {
  const root = normalizeWinPath(params.repoRoot);
  const slug = deriveChatWorktreeSlug(params.sessionId);
  const baseRef = params.baseRef?.trim() || (await resolveDefaultBaseRef(root));
  const status = await readStatusUnlocked(root, slug, baseRef);
  if (!status.exists) return status;
  try {
    if (fs.existsSync(getStateDbPath(root))) {
      const activeBatch = withStateDb(root, (db) => {
        const b = db.getActiveIntegrationBatchForChat(params.sessionId);
        if (!b) return undefined;
        const members = db.listOrchestratorItems({ includeTerminal: true }).filter(
          (i) => i.integrationBatchId === b.batchId && i.stage !== 'DISCARDED',
        );
        return {
          batchId: b.batchId,
          status: b.status,
          stagedCount: b.stagedSlugs.length,
          totalCount: Math.max(members.length, b.stagedSlugs.length),
          ...(b.failureReason ? { failureReason: b.failureReason } : {}),
        };
      }, { readonly: true });
      if (activeBatch) {
        return { ...status, activeBatch };
      }
    }
  } catch { /* best-effort readonly batch summary */ }
  return status;
}

/** Idempotently creates a dedicated Git Worktree (`crucible/chat-<id>`) with Windows junctions/copies. */
export async function ensureChatWorktree(params: {
  repoRoot: string;
  sessionId: string;
  baseRef?: string;
  config?: CrucibleConfig;
}): Promise<ChatWorktreeInitResult> {
  const root = normalizeWinPath(params.repoRoot);
  const slug = deriveChatWorktreeSlug(params.sessionId);
  const branchName = getBranchName(slug);
  const worktreePath = getWorktreePath(root, slug);

  const createdResult = await withRepoLock(root, async () => {
    const baseRef = params.baseRef?.trim() || (await resolveDefaultBaseRef(root));
    const resolvedWtCfg = params.config?.worktree ?? loadConfig(root).worktree;

    if (fs.existsSync(worktreePath) && !fs.existsSync(path.join(worktreePath, '.git'))) {
      await cleanupOrphanedWorktreeDirIfSafe(root, slug);
    }

    if (fs.existsSync(path.join(worktreePath, '.git'))) {
      applyWorktreeJunctions(root, worktreePath, resolvedWtCfg);
      const status = await readStatusUnlocked(root, slug, baseRef);
      return { created: false, baseRef, status, wtCfg: resolvedWtCfg };
    }

    fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
    const branchExists = Boolean(await runGit(root, ['branch', '--list', branchName]));
    if (branchExists) {
      await runGit(root, ['worktree', 'add', worktreePath, branchName]);
    } else {
      await runGit(root, ['worktree', 'add', '-b', branchName, worktreePath, baseRef]);
    }
    applyWorktreeJunctions(root, worktreePath, resolvedWtCfg);
    const status = await readStatusUnlocked(root, slug, baseRef);
    return { created: true, baseRef, status, wtCfg: resolvedWtCfg };
  });

  if (createdResult.created) {
    await applyWorktreeCopies(root, worktreePath, createdResult.wtCfg);
  }
  return {
    created: createdResult.created,
    slug,
    branchName,
    worktreePath,
    baseRef: createdResult.baseRef,
    status: createdResult.status,
  };
}

function hasInFlightIntegrationBatch(repoRoot: string, sessionId: string): boolean {
  try {
    return withStateDb(repoRoot, (db) => {
      const active = db.getActiveIntegrationBatchForChat(sessionId);
      return Boolean(active && (active.status === 'INTEGRATION_VERIFYING' || active.status === 'INTEGRATION_REVIEWING'));
    });
  } catch {
    return false;
  }
}

/** Approval covers one commit on main and only the untouched chat that started on its parent. */
async function syncApprovedCommit(root: string, sessionId: string, slug: string, oldHead: string, commit: string): Promise<ChatWorktreeSyncResult> {
  const fullSha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
  if (!fullSha.test(oldHead) || !fullSha.test(commit)) throw Error('同期には変更前後の完全なコミット SHA が必要です。');
  const wt = getWorktreePath(root, slug);
  const dotGit = path.join(wt, '.git');
  const checkPath = () => {
    if (assertSafeContainedSpecPath(root, dotGit) !== 'ok') throw Error('元チャットの Worktree が見つかりません。');
  };
  checkPath(); // Validate the runtime directory before taking a lock inside it.
  return withRepoLock(root, async () => {
    checkPath();
    const [top, common, admin, head, branch] = (await runGit(wt, [
      'rev-parse', '--show-toplevel', '--path-format=absolute', '--git-common-dir', '--git-dir', 'HEAD', '--symbolic-full-name', 'HEAD',
    ])).split(/\r?\n/);
    if (!top || path.relative(wt, top) || !common || path.relative(path.join(root, '.git'), common) ||
        !admin || path.relative(path.join(common, 'worktrees'), path.dirname(admin))) {
      throw Error('リポジトリに紐づくチャット Worktree ではありません。');
    }
    const backLink = path.join(admin, 'gitdir');
    if (assertSafeContainedSpecPath(root, backLink) !== 'ok' ||
        path.relative(dotGit, path.resolve(admin, fs.readFileSync(backLink, 'utf8').trim()))) {
      throw Error('Worktree の登録先が一致しないため同期を保留しました。');
    }
    if (branch !== 'refs/heads/' + getBranchName(slug) || head !== oldHead || (await listDirtyPaths(wt)).length) {
      throw Error('元チャットのブランチまたは作業内容が変わったため同期を保留しました。');
    }
    if (await runGit(root, ['symbolic-ref', 'HEAD']) !== 'refs/heads/main' ||
        await runGit(root, ['rev-list', '--parents', '-n', '1', 'HEAD']) !== commit + ' ' + oldHead) {
      throw Error('main が承認された変更と一致しないため同期を保留しました。');
    }
    // A linked directory in the chat (even one ignored by Git) must not redirect the write.
    const changed = await runGitRaw(root, ['diff', '--no-renames', '--name-only', '-z', oldHead, commit]);
    for (const file of changed.split('\0')) if (file) assertSafeContainedSpecPath(wt, path.join(wt, file));
    if (assertSafeContainedSpecPath(root, getStateDbPath(root)) === 'ok' &&
        withStateDb(root, db => db.listIntegrationBatches().some(b => b.chatSessionId === sessionId || b.chatWorktreeSlug === slug), { readonly: true })) {
      throw Error('元チャットに未完了の統合バッチがあるため同期を保留しました。');
    }
    await runGit(wt, ['merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', commit]);
    return { ok: true, synced: true, alreadyUpToDate: false, conflicted: false, conflictFiles: [],
      status: await readStatusUnlocked(root, slug, commit) };
  });
}

/** Updates a chat session's worktree to the latest `baseRef`, safely stashing/restoring uncommitted edits. */
export async function syncChatWorktreeFromMain(params: {
  cleanOnly?: boolean;
  expectedCleanHead?: string;
  repoRoot: string;
  sessionId: string;
  baseRef?: string;
}): Promise<ChatWorktreeSyncResult> {
  const root = normalizeWinPath(params.repoRoot);
  const slug = deriveChatWorktreeSlug(params.sessionId);
  if (params.expectedCleanHead !== undefined) {
    // Git expands Windows short paths in both rev-parse and the linked worktree registration.
    return syncApprovedCommit(fs.realpathSync.native(root), params.sessionId, slug, params.expectedCleanHead, params.baseRef ?? '');
  }
  const worktreePath = getWorktreePath(root, slug);

  return withRepoLock(root, async () => {
    const baseRef = params.baseRef?.trim() || (await resolveDefaultBaseRef(root));
    const before = await readStatusUnlocked(root, slug, baseRef);
    if (params.cleanOnly && before.dirtyCount) throw Error('未コミット変更のため同期保留');
    if (hasInFlightIntegrationBatch(root, params.sessionId)) {
      return {
        ok: false,
        synced: false,
        alreadyUpToDate: false,
        conflicted: false,
        conflictFiles: [],
        error: `Cannot sync "${slug}" while a batch integration verification/review is in progress.`,
        status: before,
      };
    }
    if (!before.exists) {
      return {
        ok: false,
        synced: false,
        alreadyUpToDate: false,
        conflicted: false,
        conflictFiles: [],
        error: `Chat worktree not found: ${worktreePath}`,
        status: before,
      };
    }
    if (before.behindMainCount === 0) {
      return {
        ok: true,
        synced: false,
        alreadyUpToDate: true,
        conflicted: false,
        conflictFiles: [],
        status: before,
      };
    }

    let stashed = false;
    let stashRef: string | null = null;
    if (before.dirtyCount > 0) {
      const marker = `crucible-chat-sync-${Date.now()}`;
      const beforeStashTop = await runGit(worktreePath, ['rev-parse', '--verify', 'refs/stash']).catch(() => '');
      await runGit(worktreePath, ['stash', 'push', '--include-untracked', '-m', marker]);
      const afterStashTop = await runGit(worktreePath, ['rev-parse', '--verify', 'refs/stash']).catch(() => '');
      if (afterStashTop && afterStashTop !== beforeStashTop) {
        stashed = true;
        stashRef = afterStashTop;
      }
    }

    const restoreStashIfNeeded = async (): Promise<{ ok: boolean; conflictFiles: string[]; error?: string }> => {
      if (!stashed || !stashRef) return { ok: true, conflictFiles: [] };
      try {
        await runGit(worktreePath, ['stash', 'pop', 'stash@{0}']);
        return { ok: true, conflictFiles: [] };
      } catch (err: unknown) {
        const conflictFiles = await listConflictFiles(worktreePath);
        return {
          ok: false,
          conflictFiles,
          error: errorMessage(err),
        };
      }
    };

    if (before.aheadCount === 0) {
      await runGit(worktreePath, ['reset', '--hard', baseRef]);
    } else {
      const failure = await rebaseOnto(worktreePath, baseRef);
      if (failure) {
        const restored = failure.unfinished ? { ok: !stashed, conflictFiles: [] } : await restoreStashIfNeeded();
        const status = await readStatusUnlocked(root, slug, baseRef);
        const allConflicts = Array.from(new Set([...failure.files, ...restored.conflictFiles]));
        return {
          ok: false,
          synced: false,
          alreadyUpToDate: false,
          conflicted: allConflicts.length > 0,
          conflictFiles: allConflicts,
          ...(restored.ok ? {} : { stashPreserved: true }),
          error: `${failure.label} onto "${baseRef}" while syncing "${slug}": ${failure.detail}`,
          status,
        };
      }
    }

    const restored = await restoreStashIfNeeded();
    const after = await readStatusUnlocked(root, slug, baseRef);
    if (!restored.ok) {
      return {
        ok: false,
        synced: false,
        alreadyUpToDate: false,
        conflicted: true,
        conflictFiles: restored.conflictFiles,
        stashPreserved: true,
        error: `Updated to "${baseRef}", but restoring uncommitted changes hit conflicts: ${restored.error ?? 'stash pop conflict'}`,
        status: after,
      };
    }

    return {
      ok: true,
      synced: true,
      alreadyUpToDate: false,
      conflicted: false,
      conflictFiles: [],
      status: after,
    };
  });
}

function markProtocolMergedBestEffort(repoRoot: string, slug: string, mergedCommitSha: string): void {
  try {
    const now = new Date().toISOString();
    withStateDb(repoRoot, (db) => {
      const wo = db.getWorkOrder(slug);
      if (wo && wo.status !== 'MERGED' && wo.status !== 'CANCELLED') {
        db.upsertWorkOrder({ ...wo, status: 'MERGED', updatedAt: now });
      }
      const item = db.getOrchestratorItemBySlug(slug);
      if (item && item.stage !== 'MERGED' && item.stage !== 'DISCARDED') {
        db.upsertOrchestratorItem({ ...item, stage: 'MERGED', activeSessionId: null, blockedReason: null, updatedAt: now });
      }
    });
    recordIntegrationOutcome(repoRoot, {
      workOrderId: slug,
      outcome: 'MERGED',
      mergedCommitSha,
      summary: `Merged chat worktree ${slug} into local base branch.`,
    });
  } catch { /* best-effort when no protocol WorkOrder exists */ }
}

function cleanupDeletedChatSessionState(repoRoot: string, sessionId: string, primarySlug: string): string[] {
  const ownedSlugs = new Set<string>([primarySlug]);
  const now = new Date().toISOString();
  const nowMs = Date.now();
  try {
    withStateDb(repoRoot, (db) => {
      const allItems = db.listOrchestratorItems({ includeTerminal: true });
      const allWorkOrders = db.listWorkOrders({ includeTerminal: true });
      const sessionSpans = db.listExecutionSpans({ chatSessionId: sessionId });
      for (const item of allItems) {
        if (item.sourceChatId === sessionId) ownedSlugs.add(item.slug);
      }
      for (const wo of allWorkOrders) {
        if (wo.sessionId === sessionId) ownedSlugs.add(wo.id);
      }
      for (const span of sessionSpans) {
        if (span.workOrderId && span.workOrderId !== 'repo-main') {
          ownedSlugs.add(span.workOrderId);
        }
      }
    });
  } catch { /* best-effort if DB unavailable */ }

  for (const taskSlug of ownedSlugs) {
    try {
      cancelWorkOrder(repoRoot, taskSlug, 'Chat session deleted by user.');
    } catch { /* no WorkOrder present or already terminal */ }
  }

  try {
    withStateDb(repoRoot, (db) => {
      for (const taskSlug of ownedSlugs) {
        const item = db.getOrchestratorItemBySlug(taskSlug);
        if (item && item.stage !== 'MERGED' && item.stage !== 'DISCARDED') {
          db.upsertOrchestratorItem({
            ...item,
            stage: 'DISCARDED',
            activeSessionId: null,
            blockedReason: 'Chat session deleted by user.',
            updatedAt: now,
          });
        }
        db.deleteTaskStatus(taskSlug);

        const taskSpans = db.listExecutionSpans({ workOrderId: taskSlug });
        for (const span of taskSpans) {
          if (span.status !== 'RUNNING') continue;
          const startedMs = Date.parse(span.startedAt);
          const durationMs = Number.isFinite(startedMs) && nowMs >= startedMs ? Math.round(nowMs - startedMs) : 0;
          db.finishExecutionSpan(span.spanId, {
            status: 'HALTED',
            endedAt: now,
            durationMs,
            detailSummary: 'Chat session deleted',
          });
        }

        const openMsgs = db.listProtocolMessages({ workOrderId: taskSlug, limit: 500 });
        for (const msg of openMsgs) {
          // Canonical OPEN holds belong to every affected task. cancelWorkOrder
          // already retired the exclusively owned ones in its transaction.
          if (msg.status === 'OPEN' && (msg.kind === 'product_quality_alert' || msg.kind === 'human_decision_request')) continue;
          const st = msg.status.toLowerCase();
          if (st !== 'open' && st !== 'pending') continue;
          db.upsertProtocolMessage({
            ...msg,
            status: 'cancelled',
            updatedAt: now,
          });
        }
      }

      const sessionSpans = db.listExecutionSpans({ chatSessionId: sessionId });
      for (const span of sessionSpans) {
        if (span.status !== 'RUNNING') continue;
        const startedMs = Date.parse(span.startedAt);
        const durationMs = Number.isFinite(startedMs) && nowMs >= startedMs ? Math.round(nowMs - startedMs) : 0;
        db.finishExecutionSpan(span.spanId, {
          status: 'HALTED',
          endedAt: now,
          durationMs,
          detailSummary: 'Chat session deleted',
        });
      }
    });
  } catch { /* best-effort */ }

  return [...ownedSlugs].filter((s) => s !== primarySlug);
}

async function cleanupWorktreeAndBranch(root: string, slug: string, branchName: string, worktreePath: string): Promise<{
  removedWorktree: boolean;
  removedBranch: boolean;
  cleanupWarning?: string;
}> {
  const warnings: string[] = [];
  let removedWorktree = false;
  if (fs.existsSync(worktreePath)) {
    try {
      await removeWorktreeSafely(root, worktreePath);
      removedWorktree = !fs.existsSync(worktreePath);
      if (!removedWorktree) warnings.push(`Worktree directory still exists (possibly locked by another process): ${worktreePath}`);
    } catch (err: unknown) {
      warnings.push(`Failed to remove worktree "${worktreePath}": ${errorMessage(err)}`);
    }
  }
  let removedBranch = false;
  try {
    const exists = Boolean(await runGit(root, ['branch', '--list', branchName]));
    if (exists) {
      await runGit(root, ['branch', '-D', branchName]);
      removedBranch = true;
    }
  } catch (err: unknown) {
    warnings.push(`Failed to delete branch "${branchName}": ${errorMessage(err)}`);
  }
  return {
    removedWorktree,
    removedBranch,
    ...(warnings.length > 0 ? { cleanupWarning: warnings.join(' ') } : {}),
  };
}

/**
 * Integrates a chat worktree into local `main` (NO auto-push):
 * clean commit -> rebase onto latest base -> deterministic `verify` -> `--ff-only` merge -> safe cleanup.
 */
export async function mergeChatWorktreeToMain(params: {
  repoRoot: string;
  sessionId: string;
  commitMessage?: string;
  baseRef?: string;
  config?: CrucibleConfig;
  env?: NodeJS.ProcessEnv;
  verifyFn?: typeof verifyWorkspace;
}): Promise<ChatWorktreeMergeResult> {
  const root = normalizeWinPath(params.repoRoot);
  const slug = deriveChatWorktreeSlug(params.sessionId);
  const branchName = getBranchName(slug);
  const worktreePath = getWorktreePath(root, slug);

  return withRepoLock(root, async () => {
    const config = params.config ?? loadConfig(root, params.env);
    const paths = resolveProjectPaths(root, config);
    const specRel = resolveSpecRelPath(root, paths, slug);
    const baseRef = params.baseRef?.trim() || (await resolveDefaultBaseRef(root));

    if (hasInFlightIntegrationBatch(root, params.sessionId)) {
      return {
        ok: false,
        merged: false,
        noChanges: false,
        phase: 'precondition-failed',
        slug,
        branchName,
        error: `Cannot merge "${slug}" to "${baseRef}" while a batch integration verification/review is in progress.`,
      };
    }

    if (!fs.existsSync(path.join(worktreePath, '.git'))) {
      return {
        ok: false,
        merged: false,
        noChanges: false,
        phase: 'precondition-failed',
        slug,
        branchName,
        error: `Chat worktree not found: ${worktreePath}`,
      };
    }

    const wtBranch = await runGit(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (wtBranch !== branchName) {
      return {
        ok: false,
        merged: false,
        noChanges: false,
        phase: 'precondition-failed',
        slug,
        branchName,
        error: `Worktree "${slug}" must be on branch "${branchName}" (currently "${wtBranch}").`,
      };
    }

    const rootBranch = await runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (rootBranch !== baseRef) {
      return {
        ok: false,
        merged: false,
        noChanges: false,
        phase: 'precondition-failed',
        slug,
        branchName,
        error: `Repository root must be checked out on "${baseRef}" (currently "${rootBranch}").`,
      };
    }

    const ownedSpecRelPaths = new Set<string>();
    if (fs.existsSync(getStateDbPath(root))) {
      try {
        withStateDb(root, (db) => {
          const ownedSlugs = new Set<string>();
          for (const b of db.listIntegrationBatches({ chatSessionId: params.sessionId, includeTerminal: true })) {
            for (const s of b.stagedSlugs) ownedSlugs.add(s);
          }
          for (const i of db.listOrchestratorItems({ includeTerminal: true })) {
            if (i.sourceChatId === params.sessionId) ownedSlugs.add(i.slug);
          }
          for (const w of db.listWorkOrders({ includeTerminal: true })) {
            if (w.sessionId === params.sessionId) ownedSlugs.add(w.id);
          }
          ownedSlugs.delete(slug);
          for (const s of ownedSlugs) {
            ownedSpecRelPaths.add(resolveSpecRelPath(root, paths, s).replace(/\\/g, '/'));
          }
        }, { readonly: true });
      } catch { /* best-effort */ }
    }

    const rawRootDirty = (await listDirtyPaths(root)).filter((p) => !isIgnoredRuntimeDirtyPath(p));
    const rootDirty: string[] = [];
    const safeOwnedUntrackedSpecs: string[] = [];
    for (const rawPath of rawRootDirty) {
      const norm = rawPath.replace(/\\/g, '/');
      if (norm === specRel) continue;
      if (ownedSpecRelPaths.has(norm)) {
        const specAbs = path.join(root, ...norm.split('/'));
        const isTrackedOnRoot = await runGit(root, ['ls-files', '--error-unmatch', norm]).then(() => true, () => false);
        let isRegularFile = false;
        try { isRegularFile = fs.lstatSync(specAbs).isFile(); } catch { isRegularFile = false; }
        if (!isTrackedOnRoot && isRegularFile) {
          const branchContent = await runGit(root, ['show', `${branchName}:${norm}`]).catch(() => null);
          if (branchContent !== null) {
            const rootContent = fs.readFileSync(specAbs, 'utf8').replace(/\r\n/g, '\n').trimEnd();
            if (rootContent === branchContent.replace(/\r\n/g, '\n').trimEnd()) {
              safeOwnedUntrackedSpecs.push(norm);
              continue;
            }
          }
        }
      }
      rootDirty.push(rawPath);
    }
    if (rootDirty.length > 0) {
      return {
        ok: false,
        merged: false,
        noChanges: false,
        phase: 'precondition-failed',
        slug,
        branchName,
        error: `Repository root has uncommitted changes on "${baseRef}": ${rootDirty.slice(0, 8).join(', ')}`,
      };
    }

    const cleanupSafeOwnedRootSpecs = (): void => {
      for (const rel of safeOwnedUntrackedSpecs) {
        try {
          const abs = path.join(root, ...rel.split('/'));
          if (fs.existsSync(abs) && fs.lstatSync(abs).isFile()) fs.rmSync(abs, { force: true });
        } catch { /* best-effort */ }
      }
    };

    // 1. Cleanly commit any uncommitted work inside the chat worktree (no per-turn auto-commit).
    const dirtyBefore = await listDirtyPaths(worktreePath);
    if (dirtyBefore.length > 0) {
      await runGit(worktreePath, ['add', '-A']);
      const staged = await runGit(worktreePath, ['diff', '--cached', '--name-only']);
      if (staged.trim()) {
        const msg = params.commitMessage?.trim() || `feat(${slug}): integrate chat worktree`;
        await runGit(worktreePath, ['commit', '-m', msg]);
      }
    }

    // 2. Skip verification & merge when there are zero committed changes vs baseRef.
    const aheadCount = await revCount(worktreePath, `${baseRef}..HEAD`);
    if (aheadCount === 0) {
      await removeUntrackedRootSpecIfUntracked(root, slug, config);
      cleanupSafeOwnedRootSpecs();
      const cleanup = await cleanupWorktreeAndBranch(root, slug, branchName, worktreePath);
      return {
        ok: true,
        merged: false,
        noChanges: true,
        slug,
        branchName,
        ...(cleanup.cleanupWarning ? { cleanupWarning: cleanup.cleanupWarning } : {}),
      };
    }

    // 3. Rebase onto latest baseRef when behind.
    const baseSha = await runGit(root, ['rev-parse', baseRef]);
    const mergeBase = await runGit(worktreePath, ['merge-base', baseRef, 'HEAD']);
    if (mergeBase !== baseSha) {
      const failure = await rebaseOnto(worktreePath, baseRef);
      if (failure) {
        return {
          ok: false,
          merged: false,
          noChanges: false,
          phase: failure.phase,
          slug,
          branchName,
          conflictFiles: failure.files,
          error: `${failure.label} onto "${baseRef}" for "${slug}": ${failure.detail}`,
        };
      }
    }

    // 4. Deterministic verify (Option A: full build/typecheck/test, blind optional).
    const changedFiles = await listWorktreeChangedFiles(worktreePath, baseRef).catch(() => [] as string[]);
    const stepLock = <T>(lockGroup: string, fn: () => Promise<T>, lockOpts?: { lockScope?: 'repo' | 'worktree'; maxConcurrency?: number }): Promise<T> =>
      withVerifyLock(root, fn, {
        lockGroup,
        worktreePath,
        ...(lockOpts?.lockScope ? { lockScope: lockOpts.lockScope } : {}),
        ...(lockOpts?.maxConcurrency ?? config.verifyLockLimits?.[lockGroup]
          ? { maxConcurrency: lockOpts?.maxConcurrency ?? config.verifyLockLimits?.[lockGroup]! }
          : {}),
        timeoutMs: Math.max(config.evaluatorTimeoutMs * 2, 300_000),
        ...(params.env ? { env: params.env } : {}),
      });
    const verification: VerificationResult = await (params.verifyFn ?? verifyWorkspace)(worktreePath, config, {
      tier: 'full',
      baseRef,
      changedFiles,
      disableWriteGuard: true,
      withStepLock: stepLock,
    });
    if (!verification.passed) {
      const failedSteps = verification.steps
        .filter((s) => !s.passed)
        .map((s) => ({ step: s.step, detail: s.detail }));
      const summary = failedSteps.map((s) => `[${s.step}] ${s.detail}`).join('; ') || 'Verification failed.';
      return {
        ok: false,
        merged: false,
        noChanges: false,
        phase: 'verify-failed',
        slug,
        branchName,
        failedSteps,
        error: `Verification failed before merging "${slug}" into "${baseRef}": ${summary}`,
      };
    }

    // 5. Fast-forward merge to local baseRef (NO git push).
    try {
      await checkVisualMerge(root, worktreePath, slug, baseSha, config, params.sessionId);
    } catch (err) {
      return {
        ok: false, merged: false, noChanges: false, phase: 'precondition-failed', slug, branchName,
        error: `${errorMessage(err)} Run crucible chat-wt review ${params.sessionId} before merging.`,
      };
    }
    await removeUntrackedRootSpecIfUntracked(root, slug, config);
    cleanupSafeOwnedRootSpecs();
    await runGit(root, ['merge', '--ff-only', branchName]);
    const mergedCommitSha = await runGit(root, ['rev-parse', 'HEAD']);

    // 6. Sync protocol ledger (if managed) and safely remove worktree & branch.
    markProtocolMergedBestEffort(root, slug, mergedCommitSha);
    const cleanup = await cleanupWorktreeAndBranch(root, slug, branchName, worktreePath);

    return {
      ok: true,
      merged: true,
      noChanges: false,
      slug,
      branchName,
      mergedCommitSha,
      ...(cleanup.cleanupWarning ? { cleanupWarning: cleanup.cleanupWarning } : {}),
    };
  });
}

/** Discards a chat session's dedicated worktree, branch, and any linked pending WorkOrder state. */
export async function discardChatWorktree(params: {
  repoRoot: string;
  sessionId: string;
  config?: CrucibleConfig;
}): Promise<ChatWorktreeDiscardResult> {
  const root = normalizeWinPath(params.repoRoot);
  const slug = deriveChatWorktreeSlug(params.sessionId);
  const branchName = getBranchName(slug);
  const worktreePath = getWorktreePath(root, slug);

  return withRepoLock(root, async () => {
    const childSlugs = cleanupDeletedChatSessionState(root, params.sessionId, slug);
    const warnings: string[] = [];
    const cleanup = await cleanupWorktreeAndBranch(root, slug, branchName, worktreePath);
    if (cleanup.cleanupWarning) warnings.push(cleanup.cleanupWarning);
    const batchExtraSlugs: string[] = [];
    const batchSpecSlugs: string[] = [];
    try {
      withStateDb(root, (db) => {
        const batches = db.listIntegrationBatches({ chatSessionId: params.sessionId, includeTerminal: true });
        for (const b of batches) {
          if (b.stagingSlug) {
            batchExtraSlugs.push(b.stagingSlug);
            batchSpecSlugs.push(b.stagingSlug);
          }
          if (b.status !== 'PROMOTED' && b.status !== 'DISCARDED') {
            db.upsertIntegrationBatch({
              ...b,
              status: 'DISCARDED',
              failureReason: 'Chat session deleted by user.',
              updatedAt: new Date().toISOString(),
            });
          }
        }
      });
    } catch { /* best-effort */ }
    for (const sSlug of batchSpecSlugs) {
      try {
        const abs = path.join(root, '.crucible-runtime', 'staging-specs', `${assertSafeSlug(sSlug, 'stagingSlug')}.md`);
        if (fs.existsSync(abs)) fs.rmSync(abs, { force: true });
      } catch { /* best-effort */ }
    }
    const allChildSlugs = [...new Set([...childSlugs, ...batchExtraSlugs])];
    for (const childSlug of allChildSlugs) {
      let safeChildSlug: string;
      try {
        safeChildSlug = assertSafeSlug(childSlug, 'childWorktreeSlug');
      } catch {
        continue;
      }
      const childBranch = getBranchName(safeChildSlug);
      const childWtPath = getWorktreePath(root, safeChildSlug);
      if (fs.existsSync(childWtPath)) {
        const childCleanup = await cleanupWorktreeAndBranch(root, safeChildSlug, childBranch, childWtPath);
        if (childCleanup.cleanupWarning) warnings.push(childCleanup.cleanupWarning);
      } else {
        try {
          if (await runGit(root, ['branch', '--list', childBranch])) {
            await runGit(root, ['branch', '-D', childBranch]);
          }
        } catch (err: unknown) {
          warnings.push(`Failed to delete branch "${childBranch}": ${errorMessage(err)}`);
        }
      }
    }
    const cfg = params.config ?? (() => { try { return loadConfig(root); } catch { return undefined; } })();
    await removeUntrackedRootSpecIfUntracked(root, slug, cfg);
    try { writeOverviewSnapshot(root); } catch { /* best-effort */ }
    return {
      ok: true,
      slug,
      branchName,
      removedWorktree: cleanup.removedWorktree,
      removedBranch: cleanup.removedBranch,
      ...(warnings.length > 0 ? { cleanupWarning: warnings.join(' ') } : {}),
    };
  });
}
