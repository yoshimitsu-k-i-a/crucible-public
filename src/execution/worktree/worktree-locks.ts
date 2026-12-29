import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { assertSafeSlug, normalizeWinPath } from '../../config.js';
import { withStateDb } from '../../infrastructure/database/state-db.js';

const LOCK_POLL_MS = 40;

const isPidAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err: unknown) { return (err as NodeJS.ErrnoException).code === 'EPERM'; }
};

function isLockStale(lockDir: string, ownerFile: string, staleMs: number): boolean {
  let dirStat: fs.Stats;
  try { dirStat = fs.statSync(lockDir); } catch { return false; }
  try {
    const [pidStr = '', tsStr = ''] = fs.readFileSync(ownerFile, 'utf8').trim().split(':');
    const ownerPid = pidStr ? Number(pidStr) : NaN;
    const startedAt = tsStr ? Number(tsStr) : NaN;
    if (Number.isInteger(ownerPid) && ownerPid > 0) {
      return ownerPid !== process.pid && !isPidAlive(ownerPid);
    }
    if (Number.isFinite(startedAt)) return Date.now() - startedAt > staleMs;
  } catch { /* missing or mid-write owner file */ }
  return Date.now() - dirStat.mtimeMs >= 2000;
}

async function withDirectoryLock<T>(
  params: { repoRoot: string; lockName: string; label: string; timeoutMs: number; minStaleMs: number; onWait?: () => void },
  fn: () => Promise<T>,
): Promise<T> {
  const lockDir = path.join(normalizeWinPath(params.repoRoot), '.crucible-runtime', params.lockName);
  const ownerFile = path.join(lockDir, 'owner');
  const staleMs = Math.max(params.timeoutMs * 2, params.minStaleMs);
  const deadline = Date.now() + params.timeoutMs;
  let notifiedWait = false;
  let ownerToken = '';
  while (true) {
    fs.mkdirSync(path.dirname(lockDir), { recursive: true });
    try {
      fs.mkdirSync(lockDir);
      ownerToken = `${process.pid}:${Date.now()}:${randomUUID()}`;
      try { fs.writeFileSync(ownerFile, ownerToken, 'utf8'); } catch (err) { fs.rmSync(lockDir, { recursive: true, force: true }); throw err; }
      break;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      if (isLockStale(lockDir, ownerFile, staleMs)) {
        const trash = `${lockDir}.stale-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        try { fs.renameSync(lockDir, trash); fs.rmSync(trash, { recursive: true, force: true }); } catch { /* raced */ }
        continue;
      }
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${params.label} (${lockDir}) after ${params.timeoutMs}ms.`);
      if (!notifiedWait && params.onWait) {
        notifiedWait = true;
        try { params.onWait(); } catch { /* ignore listener errors */ }
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
    }
  }
  try {
    return await fn();
  } finally {
    let stillOwner = false;
    try { stillOwner = fs.readFileSync(ownerFile, 'utf8').trim() === ownerToken; } catch { /* missing/unreadable */ }
    if (stillOwner) fs.rmSync(lockDir, { recursive: true, force: true });
  }
}

/** Serializes repo-level git/worktree/overview mutations across same-process async calls and CLI processes. */
export async function withRepoLock<T>(repoRoot: string, fn: () => Promise<T>, timeoutMs = 120_000): Promise<T> {
  return withDirectoryLock({ repoRoot, lockName: 'repo.lock', label: 'Crucible repository lock', timeoutMs, minStaleMs: 300_000 }, fn);
}

async function tryAcquireDirectoryLockSlot(
  lockDir: string,
  ownerFile: string,
  staleMs: number,
): Promise<{ acquired: true; ownerToken: string } | { acquired: false }> {
  fs.mkdirSync(path.dirname(lockDir), { recursive: true });
  try {
    fs.mkdirSync(lockDir);
    const ownerToken = `${process.pid}:${Date.now()}:${randomUUID()}`;
    try {
      fs.writeFileSync(ownerFile, ownerToken, 'utf8');
    } catch (err) {
      fs.rmSync(lockDir, { recursive: true, force: true });
      throw err;
    }
    return { acquired: true, ownerToken };
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    if (isLockStale(lockDir, ownerFile, staleMs)) {
      const trash = `${lockDir}.stale-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      try { fs.renameSync(lockDir, trash); fs.rmSync(trash, { recursive: true, force: true }); } catch { /* raced */ }
    }
    return { acquired: false };
  }
}

async function withSemaphoreDirectoryLock<T>(
  params: { repoRoot: string; lockName: string; label: string; timeoutMs: number; minStaleMs: number; maxConcurrency: number; onWait?: () => void },
  fn: () => Promise<T>,
): Promise<T> {
  const slots = Math.max(1, Math.trunc(params.maxConcurrency));
  const runtimeDir = path.join(normalizeWinPath(params.repoRoot), '.crucible-runtime');
  const staleMs = Math.max(params.timeoutMs * 2, params.minStaleMs);
  const deadline = Date.now() + params.timeoutMs;
  let notifiedWait = false;
  let acquiredDir = '';
  let acquiredOwnerFile = '';
  let ownerToken = '';
  while (true) {
    for (let slot = 0; slot < slots; slot += 1) {
      const slotName = slot === 0 ? params.lockName : `${params.lockName}-s${slot}`;
      const lockDir = path.join(runtimeDir, slotName);
      const ownerFile = path.join(lockDir, 'owner');
      const res = await tryAcquireDirectoryLockSlot(lockDir, ownerFile, staleMs);
      if (res.acquired) {
        acquiredDir = lockDir;
        acquiredOwnerFile = ownerFile;
        ownerToken = res.ownerToken;
        break;
      }
    }
    if (ownerToken) break;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${params.label} (${params.lockName}, slots=${slots}) after ${params.timeoutMs}ms.`);
    }
    if (!notifiedWait && params.onWait) {
      notifiedWait = true;
      try { params.onWait(); } catch { /* ignore listener errors */ }
    }
    await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
  }
  try {
    return await fn();
  } finally {
    let stillOwner = false;
    try { stillOwner = fs.readFileSync(acquiredOwnerFile, 'utf8').trim() === ownerToken; } catch { /* missing/unreadable */ }
    if (stillOwner) fs.rmSync(acquiredDir, { recursive: true, force: true });
  }
}

/** Serializes full workspace verification across concurrent worktrees without blocking repo.lock mutations. */
export async function withVerifyLock<T>(
  repoRoot: string,
  fn: () => Promise<T>,
  options?: {
    lockGroup?: string;
    lockScope?: 'repo' | 'worktree';
    worktreePath?: string;
    maxConcurrency?: number;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    onWait?: () => void;
    observation?: { slug: string; spanId: string | null };
  },
): Promise<T> {
  const bypassRaw = (options?.env ?? process.env)['CRUCIBLE_VERIFY_LOCK']?.trim().toLowerCase();
  if (bypassRaw === '0' || bypassRaw === 'false') return fn();
  const rawGroup = options?.lockGroup?.trim();
  if (rawGroup === 'none') return fn();
  const isDefault = !rawGroup || rawGroup === 'default';
  const safeGroup = isDefault ? 'default' : assertSafeSlug(rawGroup, 'lockGroup');
  const scopeSuffix = options?.lockScope === 'worktree' && options?.worktreePath?.trim()
    ? `-wt-${createHash('sha256').update(normalizeWinPath(options.worktreePath).toLowerCase(), 'utf8').digest('hex').slice(0, 8)}`
    : '';
  const lockName = isDefault ? `verify${scopeSuffix}.lock` : `verify-${safeGroup}${scopeSuffix}.lock`;
  const observer = options?.observation;
  if (observer?.spanId) {
    const { observation: _observation, ...rest } = options!;
    let waitId: string | undefined;
    const record = (eventType: string) => {
      try {
        withStateDb(repoRoot, db => db.appendTaskEvent({
          slug: observer.slug, eventType, detail: JSON.stringify({ waitId, spanId: observer.spanId, lockName }),
        }), { busyTimeoutMs: 50 });
      } catch { /* Lock acquisition and release must not depend on telemetry. */ }
    };
    const end = () => {
      if (!waitId) return;
      record('verify_wait_end');
      waitId = undefined;
    };
    try {
      return await withVerifyLock(repoRoot, () => { end(); return fn(); }, {
        ...rest,
        onWait: () => {
          waitId = randomUUID();
          record('verify_wait_start');
          rest.onWait?.();
        },
      });
    } finally { end(); }
  }
  const label = isDefault
    ? `Crucible verify lock${scopeSuffix ? ' (worktree)' : ''}`
    : `Crucible verify lock (${safeGroup}${scopeSuffix ? ', worktree' : ''})`;
  const timeoutMs = options?.timeoutMs ?? 600_000;
  const maxConcurrency = options?.maxConcurrency !== undefined && Number.isFinite(options.maxConcurrency)
    ? Math.max(1, Math.trunc(options.maxConcurrency))
    : 1;
  if (maxConcurrency > 1) {
    return withSemaphoreDirectoryLock(
      {
        repoRoot,
        lockName,
        label,
        timeoutMs,
        minStaleMs: 600_000,
        maxConcurrency,
        ...(options?.onWait ? { onWait: options.onWait } : {}),
      },
      fn,
    );
  }
  return withDirectoryLock(
    {
      repoRoot,
      lockName,
      label,
      timeoutMs,
      minStaleMs: 600_000,
      ...(options?.onWait ? { onWait: options.onWait } : {}),
    },
    fn,
  );
}
