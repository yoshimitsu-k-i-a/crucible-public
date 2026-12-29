import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { assertSafeRelPath, isPlainObject, normalizeWinPath } from '../../config.js';
import { runChildProcess } from '../../execution/runners/process-runner.js';
import { getStateDbPath, withStateDb } from '../../infrastructure/database/state-db.js';
import type {
  E2eEvidenceFile, EvalCacheConfig, EvalCacheEntry, EvalCacheKeyInputs, EvalCacheKind,
  EvalCacheStats, MetricMeasurement, MetricOperator, MetricTarget,
} from '../../types.js';

export const EVAL_CACHE_SCHEMA_VERSION = 'crucible-eval-cache-v1' as const;
export const EVAL_CACHE_KEY_PREFIX = 'eval_cache:';
export const DEFAULT_EVAL_CACHE_TTL_HOURS = 168;
export const DEFAULT_EVAL_CACHE_MAX_ENTRIES = 200;

const MS_PER_HOUR = 3_600_000;
const FORBIDDEN_KEY_PARTS = new Set(['__proto__', 'constructor', 'prototype']);
const cmpPath = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);

/** Resolves effective evaluation cache & short-circuit settings with defaults. */
export function resolveEvalCacheConfig(config?: EvalCacheConfig): {
  enabled: boolean; ttlHours: number; maxEntries: number; shortCircuitOnMetricFail: boolean;
} {
  return {
    enabled: config?.enabled ?? true,
    ttlHours: config?.ttlHours ?? DEFAULT_EVAL_CACHE_TTL_HOURS,
    maxEntries: config?.maxEntries ?? DEFAULT_EVAL_CACHE_MAX_ENTRIES,
    shortCircuitOnMetricFail: config?.shortCircuitOnMetricFail ?? true,
  };
}

/** Computes SHA-256 hex digest of text with normalized LF line endings. */
export function computeTextSha256(text: string): string {
  return crypto.createHash('sha256').update(text.replace(/\r\n?/g, '\n'), 'utf8').digest('hex');
}

function isContainedUnder(baseAbs: string, targetAbs: string): boolean {
  try {
    const baseCmp = cmpPath(fs.realpathSync(baseAbs));
    const targetCmp = cmpPath(fs.realpathSync(targetAbs));
    return targetCmp === baseCmp || targetCmp.startsWith(`${baseCmp}${path.sep}`);
  } catch {
    return false;
  }
}

/** Computes deterministic SHA-256 over unique sorted non-symlink repo-relative files; returns `''` if none readable. */
export function computeFilesContentHash(rootDir: string, relPaths: readonly string[]): string {
  const root = normalizeWinPath(rootDir);
  if (!fs.existsSync(root)) return '';
  const uniquePaths = new Set<string>();
  for (const raw of relPaths) {
    try {
      uniquePaths.add(assertSafeRelPath(raw, 'file path'));
    } catch { /* skip unsafe path */ }
  }
  const sorted = [...uniquePaths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const hash = crypto.createHash('sha256');
  let included = 0;
  for (const relPath of sorted) {
    const full = path.resolve(root, ...relPath.split('/'));
    try {
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink() || !st.isFile() || !isContainedUnder(root, full)) continue;
      hash.update(`${relPath}\0`, 'utf8');
      hash.update(fs.readFileSync(full));
      hash.update('\0', 'utf8');
      included += 1;
    } catch { /* skip unreadable */ }
  }
  return included === 0 ? '' : hash.digest('hex');
}

/** Computes fail-safe SHA-256 of worktree diff (+ untracked non-runtime files when uncommitted); returns `''` on non-git dirs. */
export async function computeWorktreeDiffHash(worktreePath: string, baseRef?: string, headRef?: string): Promise<string> {
  const cwd = normalizeWinPath(worktreePath);
  const runGitRaw = (args: string[]) =>
    runChildProcess({ command: 'git', args: ['-c', 'core.quotepath=false', ...args], cwd, timeoutMs: 30_000 }).catch(() => null);

  if (baseRef && headRef) {
    const diffRes = await runGitRaw(['diff', '--no-renames', '--binary', `${baseRef}..${headRef}`, '--']);
    if (!diffRes || diffRes.exitCode !== 0) return '';
    return crypto.createHash('sha256').update(diffRes.stdout, 'utf8').digest('hex');
  }

  const readUntrackedHash = async (): Promise<string> => {
    const lsRes = await runGitRaw(['ls-files', '--others', '--exclude-standard', '-z']);
    if (!lsRes || lsRes.exitCode !== 0 || !lsRes.stdout) return '';
    const rels = lsRes.stdout
      .split('\0')
      .map((s) => s.trim().replace(/\\/g, '/'))
      .filter((s) => Boolean(s) && !s.startsWith('.crucible-runtime/'));
    return computeFilesContentHash(cwd, rels);
  };

  if (baseRef) {
    const diffRes = await runGitRaw(['diff', '--no-renames', '--binary', baseRef, '--']);
    if (!diffRes || diffRes.exitCode !== 0) return '';
    const untrackedHash = await readUntrackedHash();
    return crypto.createHash('sha256').update(`${diffRes.stdout}\0untracked:${untrackedHash}`, 'utf8').digest('hex');
  }

  const headRes = await runGitRaw(['rev-parse', 'HEAD']);
  const diffRes = await runGitRaw(['diff', '--no-renames', '--binary', 'HEAD', '--']);
  if (!headRes || headRes.exitCode !== 0 || !diffRes || diffRes.exitCode !== 0) return '';
  const untrackedHash = await readUntrackedHash();
  return crypto
    .createHash('sha256')
    .update(`head:${headRes.stdout.trim()}\0${diffRes.stdout}\0untracked:${untrackedHash}`, 'utf8')
    .digest('hex');
}

/** Computes canonical SHA-256 evaluation cache key. */
export function computeEvalCacheKey(inputs: EvalCacheKeyInputs): string {
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        v: 1,
        kind: inputs.kind,
        diffHash: inputs.diffHash,
        ontologyHash: inputs.ontologyHash,
        evidenceHash: inputs.evidenceHash,
        specHash: inputs.specHash,
        configFingerprint: inputs.configFingerprint,
      }),
      'utf8',
    )
    .digest('hex');
}

const makeStorageKey = (kind: EvalCacheKind, cacheKey: string): string => `${EVAL_CACHE_KEY_PREFIX}${kind}:${cacheKey}`;

function parseEvalCacheEntry<T>(rawValue: string): EvalCacheEntry<T> | null {
  try {
    const parsed: unknown = JSON.parse(rawValue);
    if (!isPlainObject(parsed)) return null;
    if (parsed['schemaVersion'] !== EVAL_CACHE_SCHEMA_VERSION) return null;
    if (parsed['kind'] !== 'e2e' && parsed['kind'] !== 'review' && parsed['kind'] !== 'semantic-contract') return null;
    if (typeof parsed['cacheKey'] !== 'string' || !parsed['cacheKey']) return null;
    if (typeof parsed['createdAt'] !== 'string' || !Number.isFinite(Date.parse(parsed['createdAt']))) return null;
    if (typeof parsed['hitCount'] !== 'number' || !Number.isFinite(parsed['hitCount'])) return null;
    if (!('payload' in parsed)) return null;
    return parsed as unknown as EvalCacheEntry<T>;
  } catch {
    return null;
  }
}

const isEntryExpired = (entry: EvalCacheEntry<unknown>, ttlHours: number, nowMs: number): boolean => {
  const createdMs = Date.parse(entry.createdAt);
  return !Number.isFinite(createdMs) || nowMs - createdMs > ttlHours * MS_PER_HOUR;
};

const isNegativeSemanticStatus = (v: unknown): boolean => v === 'VIOLATED' || v === 'INSUFFICIENT_EVIDENCE';

/** Returns false when an evaluation payload represents a negative, failed, deferred, or inconclusive verdict. */
export function isCacheableEvalPayload(payload: unknown): boolean {
  if (!isPlainObject(payload)) return true;
  if (payload['passed'] === false || payload['canMerge'] === false || payload['canAccept'] === false) return false;
  if (isNegativeSemanticStatus(payload['overallStatus']) || isNegativeSemanticStatus(payload['status'])) return false;
  if (payload['verdict'] === 'FAIL') return false;

  const evalOutput = payload['evalOutput'];
  if (isPlainObject(evalOutput)) {
    if (evalOutput['passed'] === false || evalOutput['verdict'] === 'FAIL') return false;
    if (isNegativeSemanticStatus(evalOutput['overallStatus'])) return false;
    if (Array.isArray(evalOutput['checks'])) {
      for (const chk of evalOutput['checks']) {
        if (!isPlainObject(chk) || chk['blocking'] !== true) continue;
        if (chk['pass'] === false || isNegativeSemanticStatus(chk['status'])) return false;
      }
    }
  }

  if (Array.isArray(payload['blockingFailures']) && payload['blockingFailures'].length > 0) return false;
  if (Array.isArray(payload['blockingFindings']) && payload['blockingFindings'].length > 0) return false;
  if (payload['overallRecommendation'] !== undefined && payload['overallRecommendation'] !== 'APPROVE') return false;
  if (payload['quickOnly'] === true || payload['triageOnly'] === true) return false;
  if (
    payload['status'] === 'UNAVAILABLE' ||
    payload['overallStatus'] === 'UNAVAILABLE' ||
    payload['visualEvaluationStatus'] === 'unavailable' ||
    payload['visualEvaluationUnavailable'] === true
  ) return false;
  if (Array.isArray(payload['unevaluableReasons']) && payload['unevaluableReasons'].length > 0) return false;
  const payloadVisualHash = typeof payload['visualAttachmentsHash'] === 'string' ? payload['visualAttachmentsHash'].trim() : '';
  const requiresVisualEval =
    (Array.isArray(payload['visualAttachmentIds']) && payload['visualAttachmentIds'].length > 0) ||
    payloadVisualHash.length > 0;
  if (requiresVisualEval && payload['visualEvaluationStatus'] !== 'evaluated') return false;
  if (
    payload['requiredDiffTruncated'] === true &&
    !(payload['testRefactorScopeAware'] === true && payload['astSummaryIncluded'] === true)
  ) {
    return false;
  }
  if (Array.isArray(payload['pendingEvaluators']) && payload['pendingEvaluators'].length > 0) return false;

  if (Array.isArray(payload['evaluatorResults'])) {
    if (payload['evaluatorResults'].length === 0) return false;
    const consensus = payload['consensus'];
    const consensusSettled =
      isPlainObject(consensus) &&
      (consensus['status'] === 'CONVERGED_UNANIMOUS' ||
        consensus['status'] === 'RESOLVED_MAJORITY' ||
        consensus['status'] === 'DEADLOCK_TIE_BREAK');
    const coveredBbEvals = new Set<string>();
    if (isPlainObject(consensus)) {
      if (consensus['status'] === 'FALLBACK_ERROR') return false;
      if (Array.isArray(consensus['outcomes'])) {
        for (const out of consensus['outcomes']) {
          if (isPlainObject(out) && out['blocking'] === true) return false;
        }
      }
      if (Array.isArray(consensus['rounds']) && consensus['rounds'].length > 0) {
        const lastRound = consensus['rounds'][consensus['rounds'].length - 1];
        if (isPlainObject(lastRound) && Array.isArray(lastRound['ballots'])) {
          for (const b of lastRound['ballots']) {
            if (isPlainObject(b) && (b['status'] === 'ERROR' || b['status'] === 'DEFERRED_QUOTA' || b['status'] === 'UNAVAILABLE')) {
              return false;
            }
          }
        }
      }
      if (Array.isArray(consensus['issues'])) {
        for (const issue of consensus['issues']) {
          if (
            isPlainObject(issue) &&
            issue['kind'] === 'blackbox-failure' &&
            typeof issue['sourceEvaluatorId'] === 'string'
          ) {
            coveredBbEvals.add(issue['sourceEvaluatorId']);
          }
        }
      }
    }
    const rawMin = payload['minBlockingSeverity'];
    const minSev =
      typeof rawMin === 'number' && Number.isInteger(rawMin) && rawMin >= 1 && rawMin <= 5
        ? rawMin
        : 4;
    for (const ev of payload['evaluatorResults']) {
      if (!isPlainObject(ev) || ev['status'] !== 'COMPLETED' || Boolean(ev['fallbackFrom'])) return false;
      if (ev['visualEvaluationStatus'] === 'unavailable') return false;
      if (
        requiresVisualEval &&
        (ev['visualEvaluationStatus'] !== 'evaluated' ||
          (payloadVisualHash.length > 0 && ev['visualAttachmentsHash'] !== payloadVisualHash))
      ) {
        return false;
      }
      if (isPlainObject(ev['blackbox'])) {
        const outcome = ev['blackbox']['outcome'];
        if (!isPlainObject(outcome)) return false;
        if (outcome['compiled'] !== true || outcome['executed'] !== true) return false;
        if (
          typeof outcome['passedTests'] !== 'number' ||
          typeof outcome['failedTests'] !== 'number' ||
          outcome['passedTests'] + outcome['failedTests'] <= 0
        ) {
          return false;
        }
        if (
          outcome['failedTests'] > 0 &&
          !(consensusSettled && typeof ev['evaluatorId'] === 'string' && coveredBbEvals.has(ev['evaluatorId']))
        ) {
          return false;
        }
      }
      if (!consensusSettled && isPlainObject(ev['audit']) && Array.isArray(ev['audit']['findings'])) {
        for (const f of ev['audit']['findings']) {
          if (isPlainObject(f) && typeof f['severity'] === 'number' && f['severity'] >= minSev) {
            return false;
          }
        }
      }
    }
  }
  return true;
}

/** Reads an active evaluation cache entry, incrementing `hitCount`/`lastHitAt`, or returning `null` on miss/expiry/error. */
export function readEvalCache<T>(
  repoRoot: string, kind: EvalCacheKind, cacheKey: string, config?: EvalCacheConfig,
): EvalCacheEntry<T> | null {
  const resolved = resolveEvalCacheConfig(config);
  if (!resolved.enabled) return null;
  const root = normalizeWinPath(repoRoot);
  if (!fs.existsSync(getStateDbPath(root))) return null;
  const storageKey = makeStorageKey(kind, cacheKey);
  try {
    return withStateDb(root, (db) => {
      const raw = db.getCache(storageKey);
      if (raw === null) return null;
      const entry = parseEvalCacheEntry<T>(raw);
      if (
        !entry ||
        entry.kind !== kind ||
        entry.cacheKey !== cacheKey ||
        isEntryExpired(entry, resolved.ttlHours, Date.now()) ||
        !isCacheableEvalPayload(entry.payload)
      ) {
        db.deleteCache(storageKey);
        return null;
      }
      const nowIso = new Date().toISOString();
      const updated: EvalCacheEntry<T> = { ...entry, hitCount: entry.hitCount + 1, lastHitAt: nowIso };
      db.setCache(storageKey, JSON.stringify(updated), nowIso);
      return updated;
    });
  } catch {
    return null;
  }
}

/** Writes an evaluation cache entry and enforces TTL pruning + `maxEntries` LRU eviction. */
export function writeEvalCache<T>(
  repoRoot: string, entry: Omit<EvalCacheEntry<T>, 'schemaVersion' | 'createdAt' | 'hitCount'>, config?: EvalCacheConfig,
): void {
  const resolved = resolveEvalCacheConfig(config);
  if (!resolved.enabled) return;
  const root = normalizeWinPath(repoRoot);
  const storageKey = makeStorageKey(entry.kind, entry.cacheKey);
  if (!isCacheableEvalPayload(entry.payload)) {
    try {
      if (fs.existsSync(getStateDbPath(root))) {
        withStateDb(root, (db) => { db.deleteCache(storageKey); });
      }
    } catch { /* fail-safe against locked or unavailable DB */ }
    return;
  }
  try {
    withStateDb(root, (db) => {
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const fullEntry: EvalCacheEntry<T> = {
        ...entry,
        schemaVersion: EVAL_CACHE_SCHEMA_VERSION,
        createdAt: nowIso,
        hitCount: 0,
      };
      db.setCache(storageKey, JSON.stringify(fullEntry), nowIso);

      const active: Array<{ key: string; touchMs: number }> = [];
      for (const row of db.listCacheByPrefix(EVAL_CACHE_KEY_PREFIX)) {
        const parsed = parseEvalCacheEntry(row.value);
        if (!parsed || isEntryExpired(parsed, resolved.ttlHours, nowMs) || !isCacheableEvalPayload(parsed.payload)) {
          db.deleteCache(row.key);
          continue;
        }
        const touchMs = Date.parse(parsed.lastHitAt ?? parsed.createdAt);
        active.push({ key: row.key, touchMs: Number.isFinite(touchMs) ? touchMs : 0 });
      }
      if (active.length <= resolved.maxEntries) return;
      active.sort((a, b) => {
        if (a.touchMs !== b.touchMs) return a.touchMs - b.touchMs;
        if (a.key === storageKey) return 1;
        if (b.key === storageKey) return -1;
        return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
      });
      const excess = active.length - resolved.maxEntries;
      for (let i = 0; i < excess; i += 1) {
        db.deleteCache(active[i]!.key);
      }
    });
  } catch { /* fail-safe against locked or unavailable DB */ }
}

/** Returns summary statistics across active non-expired evaluation cache entries. */
export function getEvalCacheStats(repoRoot: string, config?: EvalCacheConfig): EvalCacheStats {
  const resolved = resolveEvalCacheConfig(config);
  const base: EvalCacheStats = {
    enabled: resolved.enabled,
    ttlHours: resolved.ttlHours,
    maxEntries: resolved.maxEntries,
    shortCircuitOnMetricFail: resolved.shortCircuitOnMetricFail,
    totalEntries: 0,
    e2eEntries: 0,
    blindEntries: 0,
    semanticContractEntries: 0,
    totalHits: 0,
    oldestEntryAt: null,
    newestEntryAt: null,
  };
  const root = normalizeWinPath(repoRoot);
  if (!fs.existsSync(getStateDbPath(root))) return base;
  try {
    return withStateDb(root, (db) => {
      const nowMs = Date.now();
      let oldestMs = Infinity;
      let newestMs = -Infinity;
      for (const row of db.listCacheByPrefix(EVAL_CACHE_KEY_PREFIX)) {
        const parsed = parseEvalCacheEntry(row.value);
        if (!parsed || isEntryExpired(parsed, resolved.ttlHours, nowMs) || !isCacheableEvalPayload(parsed.payload)) continue;
        base.totalEntries += 1;
        if (parsed.kind === 'e2e') base.e2eEntries += 1;
        else if (parsed.kind === 'review') base.blindEntries += 1;
        else base.semanticContractEntries = (base.semanticContractEntries ?? 0) + 1;
        base.totalHits += parsed.hitCount;
        const createdMs = Date.parse(parsed.createdAt);
        if (createdMs < oldestMs) { oldestMs = createdMs; base.oldestEntryAt = parsed.createdAt; }
        if (createdMs > newestMs) { newestMs = createdMs; base.newestEntryAt = parsed.createdAt; }
      }
      return base;
    }, { readonly: true });
  } catch {
    return base;
  }
}

/** Deletes all evaluation cache entries (or entries for a specific kind) and returns deleted count. */
export function clearEvalCache(repoRoot: string, kind?: EvalCacheKind): number {
  const root = normalizeWinPath(repoRoot);
  if (!fs.existsSync(getStateDbPath(root))) return 0;
  const prefix = kind ? `${EVAL_CACHE_KEY_PREFIX}${kind}:` : EVAL_CACHE_KEY_PREFIX;
  try {
    return withStateDb(root, (db) => db.deleteCacheByPrefix(prefix));
  } catch {
    return 0;
  }
}

/** Formats evaluation cache statistics for CLI display. */
export function formatEvalCacheStatsCli(stats: EvalCacheStats): string {
  const scPart = stats.semanticContractEntries !== undefined ? `, semantic-contract=${stats.semanticContractEntries}` : '';
  return [
    `Eval Cache: ${stats.enabled ? 'enabled' : 'disabled'} | ttl=${stats.ttlHours}h | maxEntries=${stats.maxEntries} | metricShortCircuit=${stats.shortCircuitOnMetricFail ? 'on' : 'off'}`,
    `Entries: ${stats.totalEntries} total (e2e=${stats.e2eEntries}, blind=${stats.blindEntries}${scPart}) | totalHits=${stats.totalHits}`,
    `Window: oldest=${stats.oldestEntryAt ?? '(none)'} | newest=${stats.newestEntryAt ?? '(none)'}`,
  ].join('\n') + '\n';
}

function readSafeJsonFile(baseAbs: string, relPosix: string): { ok: true; data: unknown } | { ok: false; missing: boolean; error: string } {
  const full = path.resolve(baseAbs, ...relPosix.split('/'));
  if (!cmpPath(full).startsWith(`${cmpPath(path.resolve(baseAbs))}${path.sep}`)) {
    return { ok: false, missing: false, error: `Unsafe metric source path outside root: ${relPosix}` };
  }
  let st: fs.Stats;
  try {
    st = fs.lstatSync(full);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    return { ok: false, missing: code === 'ENOENT' || code === 'ENOTDIR', error: `Missing metric source: ${relPosix}` };
  }
  if (st.isSymbolicLink() || !st.isFile() || !isContainedUnder(baseAbs, full)) {
    return { ok: false, missing: false, error: `Unsafe or symlinked metric source: ${relPosix}` };
  }
  try {
    return { ok: true, data: JSON.parse(fs.readFileSync(full, 'utf8')) as unknown };
  } catch (err: unknown) {
    return { ok: false, missing: false, error: `Invalid JSON in ${relPosix}: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function validateMetricKeySegments(key: string): string[] | null {
  if (!key || FORBIDDEN_KEY_PARTS.has(key)) return null;
  const segs = key.split(/[./]/);
  return segs.some((s) => !s || FORBIDDEN_KEY_PARTS.has(s)) ? null : segs;
}

function resolveMetricKeyValue(obj: Record<string, unknown>, key: string, segs: string[]): { found: boolean; value: unknown } {
  if (Object.prototype.hasOwnProperty.call(obj, key)) return { found: true, value: obj[key] };
  let cur: unknown = obj;
  for (const seg of segs) {
    if (!isPlainObject(cur) || !Object.prototype.hasOwnProperty.call(cur, seg)) return { found: false, value: undefined };
    cur = cur[seg];
  }
  return { found: true, value: cur };
}

function evalMetricOperator(value: number, op: MetricOperator, target: number): boolean {
  return op === '>=' ? value >= target : op === '<=' ? value <= target : op === '>' ? value > target : value < target;
}

function makeMeasurement(target: MetricTarget, value: number | null, passed: boolean | null, source?: string, error?: string): MetricMeasurement {
  const effectiveSource = source ?? target.source;
  return {
    key: target.key,
    operator: target.operator,
    target: target.target,
    ...(target.unit !== undefined ? { unit: target.unit } : {}),
    ...(effectiveSource !== undefined ? { source: effectiveSource } : {}),
    value,
    passed,
    ...(error !== undefined ? { error } : {}),
  };
}

/** Deterministically evaluates numeric metric targets against staged JSON evidence (`passed: null` when unmeasured). */
export function evaluateDeterministicMetricTargets(params: {
  repoRoot: string; targets: readonly MetricTarget[]; evidenceDirAbs?: string; evidenceFiles?: readonly E2eEvidenceFile[];
}): MetricMeasurement[] {
  const root = normalizeWinPath(params.repoRoot);
  const evidenceDir = params.evidenceDirAbs ? normalizeWinPath(params.evidenceDirAbs) : undefined;
  const jsonFiles = [...(params.evidenceFiles ?? [])]
    .filter((f) => f.relPath.toLowerCase().endsWith('.json'))
    .sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));

  const readJsonCandidate = (file: E2eEvidenceFile): Record<string, unknown> | null => {
    let safeRel: string;
    try { safeRel = assertSafeRelPath(file.relPath, 'evidence path'); } catch { return null; }
    const candidates: Array<{ base: string; rel: string }> = [];
    if (evidenceDir) candidates.push({ base: evidenceDir, rel: safeRel });
    if (file.archivedPath) {
      try { candidates.push({ base: root, rel: assertSafeRelPath(file.archivedPath, 'archived path') }); } catch { /* ignore */ }
    }
    candidates.push({ base: root, rel: safeRel });
    for (const c of candidates) {
      const res = readSafeJsonFile(c.base, c.rel);
      if (res.ok && isPlainObject(res.data)) return res.data;
      if (!res.ok && !res.missing) return null;
    }
    return null;
  };

  return params.targets.map((target) => {
    const segs = validateMetricKeySegments(target.key);
    if (!segs) return makeMeasurement(target, null, null, undefined, `Unsafe metric key "${target.key}".`);

    let resolvedObj: Record<string, unknown> | null = null;
    let resolvedSource: string | undefined;
    if (target.source !== undefined) {
      let safeSource: string;
      try { safeSource = assertSafeRelPath(target.source, 'metric source'); }
      catch (err: unknown) { return makeMeasurement(target, null, null, undefined, err instanceof Error ? err.message : String(err)); }
      let readRes = evidenceDir ? readSafeJsonFile(evidenceDir, safeSource) : undefined;
      if (!readRes || (!readRes.ok && readRes.missing)) readRes = readSafeJsonFile(root, safeSource);
      if (!readRes.ok) return makeMeasurement(target, null, null, safeSource, readRes.error);
      if (!isPlainObject(readRes.data)) return makeMeasurement(target, null, null, safeSource, `Metric source "${safeSource}" must contain a JSON object.`);
      resolvedObj = readRes.data;
      resolvedSource = safeSource;
    } else {
      for (const file of jsonFiles) {
        const obj = readJsonCandidate(file);
        if (obj && resolveMetricKeyValue(obj, target.key, segs).found) {
          resolvedObj = obj;
          resolvedSource = file.relPath;
          break;
        }
      }
      if (!resolvedObj) return makeMeasurement(target, null, null, undefined, `Metric "${target.key}" not found in JSON evidence.`);
    }

    const found = resolveMetricKeyValue(resolvedObj, target.key, segs);
    if (!found.found) return makeMeasurement(target, null, null, resolvedSource, `Metric key "${target.key}" missing in JSON source.`);
    if (typeof found.value !== 'number' || !Number.isFinite(found.value)) {
      return makeMeasurement(target, null, null, resolvedSource, `Metric "${target.key}" is not a finite number.`);
    }
    return makeMeasurement(target, found.value, evalMetricOperator(found.value, target.operator, target.target), resolvedSource);
  });
}
