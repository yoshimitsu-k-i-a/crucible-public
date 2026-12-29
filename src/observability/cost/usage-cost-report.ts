import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DEFAULT_PROJECT_PATHS, normalizeWinPath, resolveProjectPaths, type ResolvedProjectPaths } from '../../config.js';
import { getStateDbPath, withStateDb } from '../../infrastructure/database/state-db.js';
import { readTaskStatus } from '../../infrastructure/database/task-status-reader.js';
import { writeFileAtomic } from '../../infrastructure/database/atomic-file.js';
import type { ActualBilling, ArtifactRuleConfig, ContextPackCohortKind, ContextPackTelemetryEntry, CrucibleConfig, ModelUsageBucket, ProviderKind, TaskComplexity, TokenUsage, UsageRole, VerifyStepDurationEntry } from '../../types.js';
import { backfillLifecycleFromGit, calcTokensUsd, classifyContextPackCohort, classifyFileArtifact, computeUsageCostUsd, DEFAULT_USD_TO_JPY, extractSpecFeature, findCustomRateEntry, formatDurationCompact, FULL_COMMIT_SHA_RE, getBuiltInRate, GIT_DET_CONFIG_ARGS, isSkippedVerifyStep, isValidCommitSha, parseDiffNumstatFiles, readLedgerEntries, resolveBilling, resolveModelRate, resolveTaskFeature, RUNTIME_COST_REPORT_REL_PATH, safeLoadCfg, sanitizeContextPackTelemetry, sanitizeNonNegDurationMs, sanitizeVerifySteps, stampRuntimeMeta, usageTotalTokens, type CostReport, type CostReportArtifactRow, type CostReportContextPackCohortRow, type CostReportDailyRow, type CostReportFeatureRow, type CostReportModelRow, type CostReportSpilloverScenario, type CostReportVerifyStepRow, type CostReportVersionRow, type ForgeExitReason, type LedgerEntry, type LifecycleLedgerEntry, type UsageLedgerEntry } from './usage-cost-core.js';
import { listRegisteredWorktreeSlugs } from '../../execution/worktree/worktree-discovery.js';

const ROLE_GROUPS = ['plan', 'worker', 'run-resume', 'review', 'second-opinion', 'quick', 'chat'] as const;
const roleGroupOf = (role: UsageRole): (typeof ROLE_GROUPS)[number] =>
  role === 'plan' ? 'plan' : role === 'second-opinion' ? 'second-opinion' : role === 'quick' ? 'quick' : role === 'chat' ? 'chat' : role === 'review' || role === 'recheck' ? 'review': role === 'run-resume' ? 'run-resume' : 'worker';
const fmtJpy = (n: number): string => Math.round(n).toLocaleString('en-US');
const CONTEXT_PACK_COHORT_ORDER: readonly ContextPackCohortKind[] = [
  '1hop-injected',
  '1hop-enabled-0dep',
  '1hop-disabled',
  'index-only',
  'skipped',
];

/** Computes and writes `.crucible-runtime/cost-report.md` plus SQLite `runtime_cache` (`cost_report_md`). */
export function refreshRuntimeCostReport(
  repoRoot: string,
  entries: readonly LedgerEntry[],
  config?: CrucibleConfig,
  options?: { excludeWorktrees?: string[] },
): string {
  const root = normalizeWinPath(repoRoot), cfg = config ?? safeLoadCfg(root);
  const md = renderCostReportMarkdown(computeCostReport(root, { ...(cfg ? { config: cfg } : {}), entries, ...(options?.excludeWorktrees ? { excludeWorktrees: options.excludeWorktrees } : {}) }));
  withStateDb(root, (db) => { db.setCache('cost_report_md', md); });
  writeFileAtomic(path.join(root, RUNTIME_COST_REPORT_REL_PATH), md);
  return md;
}

export function writeLedgerAndReport(repoRoot: string, entries: readonly LedgerEntry[], config?: CrucibleConfig, options?: { excludeWorktrees?: string[] }): void {
  const root = normalizeWinPath(repoRoot), cfg = config ?? safeLoadCfg(root), paths = resolveProjectPaths(root, cfg);
  const hasIncomingUsage = entries.some((e) => e.kind === 'usage');
  if (!hasIncomingUsage && !fs.existsSync(getStateDbPath(root)) && !fs.existsSync(path.join(root, paths.usageLedgerRel))) return;
  const persisted = withStateDb(root, (db) => {
    db.seedLegacyState({ usageLedgerRel: paths.usageLedgerRel, includeStatusJson: false });
    if (!hasIncomingUsage && !db.hasUsageEntries()) return null;
    db.insertLedgerEntries(entries);
    return db.listLedgerEntries();
  });
  if (persisted !== null) refreshRuntimeCostReport(root, persisted, cfg, options);
}

export function recordUsageEntry(
  repoRoot: string,
  params: {
    slug: string; feature?: string; role: UsageRole; provider: ProviderKind; model: string; billing?: ActualBilling; rework?: boolean; usage: TokenUsage; timestamp?: string; env?: NodeJS.ProcessEnv;
    durationMs?: number; verifyDurationMs?: number; verifySteps?: VerifyStepDurationEntry[]; exitReason?: ForgeExitReason; contextPack?: ContextPackTelemetryEntry;
    crucibleVersion?: string; crucibleSha?: string; artifacts?: string[]; referencedSlugs?: string[]; complexity?: TaskComplexity;
  },
  config?: CrucibleConfig,
): UsageLedgerEntry {
  const root = normalizeWinPath(repoRoot), cfg = config ?? safeLoadCfg(root), paths = resolveProjectPaths(root, cfg);
  const durationMs = sanitizeNonNegDurationMs(params.durationMs);
  const verifySteps = sanitizeVerifySteps(params.verifySteps);
  const verifyDurationMs = sanitizeNonNegDurationMs(params.verifyDurationMs) ?? (verifySteps ? verifySteps.reduce((s, st) => s + st.durationMs, 0) : undefined);
  const contextPack = sanitizeContextPackTelemetry(params.contextPack);
  const entry: UsageLedgerEntry = {
    id: randomUUID(), kind: 'usage', timestamp: params.timestamp ?? new Date().toISOString(),
    slug: params.slug, feature: params.feature ?? extractSpecFeature(root, params.slug, config),
    role: params.role, provider: params.provider, model: params.model,
    billing: params.billing ?? resolveBilling(params.provider, config, params.env), rework: params.rework ?? false, usage: params.usage,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(verifyDurationMs !== undefined ? { verifyDurationMs } : {}),
    ...(verifySteps ? { verifySteps } : {}),
    ...(params.exitReason ? { exitReason: params.exitReason } : {}),
    ...(contextPack ? { contextPack } : {}),
    ...stampRuntimeMeta(params),
    ...(params.artifacts?.length ? { artifacts: params.artifacts } : {}),
    ...(params.referencedSlugs?.length ? { referencedSlugs: params.referencedSlugs } : {}),
    ...(params.complexity ? { complexity: params.complexity } : {}),
  };
  const persisted = withStateDb(root, (db) => {
    db.seedLegacyState({ usageLedgerRel: paths.usageLedgerRel, includeStatusJson: false });
    db.insertLedgerEntries([entry]);
    return db.listLedgerEntries();
  });
  refreshRuntimeCostReport(root, persisted, cfg);
  return entry;
}

/** Updates duration, verify telemetry, or exitReason on an existing usage ledger entry in-place and refreshes the cost report. */
export function updateUsageEntry(
  repoRoot: string,
  entryId: string,
  patch: {
    durationMs?: number;
    verifyDurationMs?: number;
    verifySteps?: VerifyStepDurationEntry[];
    exitReason?: ForgeExitReason;
  },
  config?: CrucibleConfig,
): UsageLedgerEntry | null {
  const root = normalizeWinPath(repoRoot), cfg = config ?? safeLoadCfg(root), paths = resolveProjectPaths(root, cfg);
  const res = withStateDb(root, (db) => {
    db.seedLegacyState({ usageLedgerRel: paths.usageLedgerRel, includeStatusJson: false });
    const existing = db.getLedgerEntry(entryId);
    if (!existing || existing.kind !== 'usage') return null;
    const durationMs = patch.durationMs !== undefined ? sanitizeNonNegDurationMs(patch.durationMs) : existing.durationMs;
    const verifySteps = patch.verifySteps !== undefined ? sanitizeVerifySteps(patch.verifySteps) : existing.verifySteps;
    const verifyDurationMs = patch.verifyDurationMs !== undefined || patch.verifySteps !== undefined
      ? (sanitizeNonNegDurationMs(patch.verifyDurationMs) ?? (verifySteps ? verifySteps.reduce((s, st) => s + st.durationMs, 0) : existing.verifyDurationMs))
      : existing.verifyDurationMs;
    const exitReason = patch.exitReason !== undefined ? patch.exitReason : existing.exitReason;
    const updated: UsageLedgerEntry = {
      ...existing,
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(verifyDurationMs !== undefined ? { verifyDurationMs } : {}),
      ...(verifySteps !== undefined ? { verifySteps } : {}),
      ...(exitReason !== undefined ? { exitReason } : {}),
    };
    db.updateLedgerEntry(updated);
    return { updated, entries: db.listLedgerEntries() };
  });
  if (!res) return null;
  refreshRuntimeCostReport(root, res.entries, cfg);
  return res.updated;
}

function jstDateKey(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return 'unknown';
  const d = new Date(ms + 9 * 3600_000);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

function liveWorktreeDiffFiles(repoRoot: string, slug: string, paths: ResolvedProjectPaths = DEFAULT_PROJECT_PATHS): Array<{ filePath: string; added: number; deleted: number }> {
  const wt = path.join(repoRoot, '.crucible-runtime', 'worktrees', slug);
  if (!fs.existsSync(wt)) return [];
  const baseRef = readTaskStatus(repoRoot, slug)?.baseRef ?? 'main';
  const res = spawnSync('git', ['-c', 'core.quotepath=false', 'diff', '--numstat', `${baseRef}...HEAD`], { cwd: wt, encoding: 'utf8', windowsHide: true });
  return res.status === 0 ? parseDiffNumstatFiles(res.stdout ?? '', paths) : [];
}

type ReworkKind = 'discard' | 'resume' | 'fix';

function classifyRework(entries: readonly LedgerEntry[]): { reworkKindById: Map<string, ReworkKind>; resumeIds: Set<string> } {
  const sorted = entries.map((e, idx) => ({ e, idx })).sort((a, b) => a.e.timestamp.localeCompare(b.e.timestamp) || a.idx - b.idx);
  const attemptOf = new Map<string, number>(), latestForge = new Map<string, number>(), firstImplConv = new Map<string, string>(), discards = new Map<string, Array<{ ts: string; order: number }>>();
  const tagged = sorted.map(({ e }, order) => {
    const attempt = attemptOf.get(e.slug) ?? 0, key = `${e.slug}:${attempt}`;
    if (e.kind === 'lifecycle') {
      attemptOf.set(e.slug, attempt + 1);
      if (e.event === 'cancel') discards.set(e.slug, [...(discards.get(e.slug) ?? []), { ts: e.timestamp, order }]);
      return { e, order, attempt, isResumeRole: false };
    }
    const isImpl = e.role === 'run' || e.role === 'worker' || e.role === 'run-resume', convId = e.usage.conversationId?.trim(), firstConvId = isImpl ? firstImplConv.get(key) : undefined;
    if (isImpl && convId && !firstConvId) firstImplConv.set(key, convId);
    if (e.role === 'run') latestForge.set(key, order);
    return { e, order, attempt, isResumeRole: e.role === 'run-resume' || (e.role === 'worker' && Boolean(convId && firstConvId && convId !== firstConvId)) };
  });
  const reworkKindById = new Map<string, ReworkKind>(), resumeIds = new Set<string>();
  for (const { e, order, attempt, isResumeRole } of tagged) {
    if (e.kind !== 'usage') continue;
    if (isResumeRole) resumeIds.add(e.id);
    const isDiscarded = (discards.get(e.slug) ?? []).some((d) => d.ts > e.timestamp || (d.ts === e.timestamp && d.order > order));
    const isSupersededForge = e.role === 'run' && (latestForge.get(`${e.slug}:${attempt}`) ?? -1) > order;
    if (isDiscarded) reworkKindById.set(e.id, 'discard'); else if (isResumeRole || isSupersededForge) reworkKindById.set(e.id, 'resume'); else if (e.rework) reworkKindById.set(e.id, 'fix');
  }
  return { reworkKindById, resumeIds };
}

type CommitNumstatFiles = Array<{ filePath: string; added: number; deleted: number }>;
const COMMIT_NUMSTAT_CHUNK_SIZE = 500;
const COMMIT_MARKER_RE = /^__CRUCIBLE_COMMIT__([0-9a-f]{40})$/i;
const commitNumstatCache = new Map<string, CommitNumstatFiles | null>();
const commitNumstatCacheKey = (repoRoot: string, canonicalSha: string, paths: ResolvedProjectPaths): string =>
  `${process.platform === 'win32' ? repoRoot.toLowerCase() : repoRoot}\0${canonicalSha}\0${JSON.stringify(paths)}`;

function prefetchCommitNumstatFiles(repoRoot: string, commitShas: Iterable<string>, paths: ResolvedProjectPaths = DEFAULT_PROJECT_PATHS): void {
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const rawSha of commitShas) {
    const raw = rawSha.trim();
    if (!FULL_COMMIT_SHA_RE.test(raw)) continue;
    const sha = raw.toLowerCase();
    if (seen.has(sha)) continue;
    seen.add(sha);
    if (!commitNumstatCache.has(commitNumstatCacheKey(repoRoot, sha, paths))) missing.push(sha);
  }
  for (let i = 0; i < missing.length; i += COMMIT_NUMSTAT_CHUNK_SIZE) {
    const chunk = missing.slice(i, i + COMMIT_NUMSTAT_CHUNK_SIZE);
    const res = spawnSync(
      'git',
      [...GIT_DET_CONFIG_ARGS, 'log', '--root', '--no-walk', '--ignore-missing', '-m', '--first-parent', '--no-ext-diff', '--numstat', '--format=__CRUCIBLE_COMMIT__%H', '--stdin'],
      { cwd: repoRoot, input: `${chunk.join('\n')}\n`, encoding: 'utf8', timeout: 15_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
    );
    if (res.status !== 0 || res.error || typeof res.stdout !== 'string') continue;
    const emitted = new Set<string>();
    let currentSha: string | null = null;
    let currentLines: string[] = [];
    const flush = (): void => {
      if (!currentSha) return;
      emitted.add(currentSha);
      commitNumstatCache.set(commitNumstatCacheKey(repoRoot, currentSha, paths), parseDiffNumstatFiles(currentLines.join('\n'), paths));
    };
    for (const line of res.stdout.split(/\r?\n/)) {
      const m = COMMIT_MARKER_RE.exec(line);
      if (m) {
        flush();
        currentSha = m[1]!.toLowerCase();
        currentLines = [];
      } else if (currentSha) {
        currentLines.push(line);
      }
    }
    flush();
    for (const sha of chunk) {
      if (!emitted.has(sha)) commitNumstatCache.set(commitNumstatCacheKey(repoRoot, sha, paths), null);
    }
  }
}

function readCommitNumstatFiles(repoRoot: string, commitSha: string, paths: ResolvedProjectPaths = DEFAULT_PROJECT_PATHS): CommitNumstatFiles | null {
  const raw = commitSha.trim();
  if (!isValidCommitSha(raw)) return null;
  let canonicalSha: string;
  if (FULL_COMMIT_SHA_RE.test(raw)) {
    canonicalSha = raw.toLowerCase();
  } else {
    const revRes = spawnSync(
      'git',
      [...GIT_DET_CONFIG_ARGS, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${raw}^{commit}`],
      { cwd: repoRoot, encoding: 'utf8', timeout: 4000, windowsHide: true },
    );
    const resolved = revRes.status === 0 && !revRes.error && typeof revRes.stdout === 'string' ? revRes.stdout.trim() : '';
    if (!FULL_COMMIT_SHA_RE.test(resolved)) return null;
    canonicalSha = resolved.toLowerCase();
  }
  const key = commitNumstatCacheKey(repoRoot, canonicalSha, paths);
  if (commitNumstatCache.has(key)) return commitNumstatCache.get(key) ?? null;
  const res = spawnSync(
    'git',
    [...GIT_DET_CONFIG_ARGS, 'show', '-m', '--first-parent', '--no-ext-diff', '--numstat', '--format=', '--end-of-options', canonicalSha],
    { cwd: repoRoot, encoding: 'utf8', timeout: 4000, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
  );
  if (res.status !== 0 || res.error || typeof res.stdout !== 'string') return null;
  const parsed = parseDiffNumstatFiles(res.stdout, paths);
  commitNumstatCache.set(key, parsed);
  return parsed;
}

function allocateWeightedTotals(total: number, weights: ReadonlyArray<[string, number]>): Map<string, number> {
  const out = new Map<string, number>();
  if (total <= 0 || weights.length === 0) return out;
  const totalW = weights.reduce((s, [, w]) => s + w, 0);
  if (totalW <= 0) return out;
  let assigned = 0;
  const rows = weights.map(([key, w]) => {
    const exact = (total * w) / totalW, floorVal = Math.floor(exact);
    assigned += floorVal;
    return { key, floorVal, rem: exact - floorVal };
  });
  rows.sort((a, b) => b.rem - a.rem);
  for (let i = 0; i < total - assigned; i += 1) rows[i]!.floorVal += 1;
  for (const r of rows) out.set(r.key, (out.get(r.key) ?? 0) + r.floorVal);
  return out;
}

function resolveAcceptArtifactLines(repoRoot: string, entry: LifecycleLedgerEntry, rules?: readonly ArtifactRuleConfig[], paths: ResolvedProjectPaths = DEFAULT_PROJECT_PATHS, skipGitNumstat = false): Map<string, { added: number; deleted: number }> {
  const out = new Map<string, { added: number; deleted: number }>();
  const addDelta = (art: string, added: number, deleted: number): void => {
    const cur = out.get(art) ?? { added: 0, deleted: 0 };
    cur.added += added; cur.deleted += deleted;
    out.set(art, cur);
  };
  const commitFiles = !skipGitNumstat && entry.commitSha ? readCommitNumstatFiles(repoRoot, entry.commitSha, paths) : null;
  if (commitFiles !== null) {
    for (const f of commitFiles) addDelta(classifyFileArtifact(f.filePath, rules), f.added, f.deleted);
    return out;
  }
  const weightMap = new Map<string, number>();
  if (entry.changedFiles?.length) {
    for (const f of entry.changedFiles) { const art = classifyFileArtifact(f, rules); weightMap.set(art, (weightMap.get(art) ?? 0) + 1); }
  } else if (entry.artifacts?.length) {
    for (const art of new Set(entry.artifacts)) weightMap.set(art, 1);
  } else {
    weightMap.set('unclassified', 1);
  }
  const weights = [...weightMap.entries()];
  const addedAlloc = allocateWeightedTotals(entry.deliveredLines ?? 0, weights), deletedAlloc = allocateWeightedTotals(entry.deletedLines ?? 0, weights);
  for (const [art] of weights) addDelta(art, addedAlloc.get(art) ?? 0, deletedAlloc.get(art) ?? 0);
  return out;
}

const normalizeWeights = (raw: ReadonlyMap<string, number>): Array<{ artifact: string; fraction: number }> => {
  const total = [...raw.values()].reduce((s, v) => s + v, 0);
  if (total <= 0) return [];
  return [...raw.entries()].map(([artifact, w]) => ({ artifact, fraction: w / total }));
};

const isConsultUsage = (e: UsageLedgerEntry): boolean =>
  e.slug === 'plan' || e.slug === 'chat-import' || e.role === 'plan' || e.role === 'quick' || e.role === 'chat';

const compareSemverAsc = (a: string, b: string): number => {
  if (a === b) return 0;
  if (a === 'unversioned') return -1;
  if (b === 'unversioned') return 1;
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  if (pa.every(Number.isFinite) && pb.every(Number.isFinite)) {
    for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
      const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
      if (diff !== 0) return diff;
    }
  }
  return a.localeCompare(b);
};

/** Computes cumulative cost, Ultra spillover simulation, JST daily pace, and 2-axis artifact/version ROI. */
export function computeCostReport(
  repoRoot: string,
  opts?: { config?: CrucibleConfig; entries?: readonly LedgerEntry[]; slug?: string; feature?: string; artifact?: string; version?: string; quotaPct?: number; dailySubscriptionBudgetJpy?: number; usdToJpy?: number; excludeWorktrees?: string[]; skipArtifactGitStats?: boolean },
): CostReport {
  const root = normalizeWinPath(repoRoot), cfg = opts?.config ?? safeLoadCfg(root), paths = resolveProjectPaths(root, cfg), rules = cfg?.cost?.artifacts;
  const skipGitArtifacts = opts?.skipArtifactGitStats === true && !opts?.artifact;
  const usdToJpy = opts?.usdToJpy ?? cfg?.cost?.usdToJpy ?? DEFAULT_USD_TO_JPY;
  const dailyBudget = opts?.dailySubscriptionBudgetJpy ?? cfg?.cost?.dailySubscriptionBudgetJpy ?? 0;
  const rawEntries = opts?.entries ?? readLedgerEntries(root, cfg);
  const allEntries = rawEntries.some((e) => e.kind === 'usage') ? [...rawEntries, ...backfillLifecycleFromGit(root, rawEntries, cfg)] : rawEntries;
  const { reworkKindById, resumeIds } = classifyRework(allEntries);

  const entriesBySlug = new Map<string, LedgerEntry[]>();
  for (const e of allEntries) {
    if (e.slug === 'plan' || e.slug === 'chat-import') continue;
    const list = entriesBySlug.get(e.slug);
    if (list) list.push(e); else entriesBySlug.set(e.slug, [e]);
  }
  const canonicalFeatureBySlug = new Map<string, string>();
  for (const [slug, slugEntries] of entriesBySlug) canonicalFeatureBySlug.set(slug, resolveTaskFeature(root, slug, slugEntries, cfg));
  const resolveEntryFeature = (e: LedgerEntry): string => canonicalFeatureBySlug.get(e.slug) ?? e.feature;

  const acceptLinesById = new Map<string, Map<string, { added: number; deleted: number }>>();
  const slugArtWeights = new Map<string, Map<string, number>>();
  const addSlugWeight = (slug: string, art: string, w: number): void => {
    const m = slugArtWeights.get(slug) ?? new Map<string, number>();
    m.set(art, (m.get(art) ?? 0) + w);
    slugArtWeights.set(slug, m);
  };
  const resolveDiscardArtifactWeights = (e: LifecycleLedgerEntry): Map<string, number> => {
    const w = new Map<string, number>();
    if (e.changedFiles?.length) {
      for (const f of e.changedFiles) {
        const art = classifyFileArtifact(f, rules);
        if (art !== 'unclassified') w.set(art, (w.get(art) ?? 0) + 1);
      }
      if (w.size > 0) return w;
    }
    for (const art of new Set(e.artifacts ?? [])) {
      if (art && art !== 'unclassified') w.set(art, 1);
    }
    return w;
  };
  if (!skipGitArtifacts) {
    const acceptShas: string[] = [];
    for (const e of allEntries) {
      if (e.kind === 'lifecycle' && e.event === 'merge' && e.commitSha) acceptShas.push(e.commitSha);
    }
    if (acceptShas.length > 0) prefetchCommitNumstatFiles(root, acceptShas, paths);
  }
  for (const e of allEntries) {
    if (e.kind === 'lifecycle' && e.event === 'merge') {
      const linesMap = resolveAcceptArtifactLines(root, e, rules, paths, skipGitArtifacts);
      acceptLinesById.set(e.id, linesMap);
      for (const [art, d] of linesMap) addSlugWeight(e.slug, art, Math.max(1, d.added + d.deleted));
    }
  }
  const gitWeightedSlugs = new Set(slugArtWeights.keys());
  const discardDiffWeightedSlugs = new Set<string>();
  const checkedWt = new Set<string>();
  const wtRoot = path.join(root, '.crucible-runtime', 'worktrees'), excluded = new Set(opts?.excludeWorktrees ?? []);
  const isGitRepo = fs.existsSync(path.join(root, '.git'));
  let registeredWorktrees: Set<string> | null = null;
  const isActiveWorktree = (slug: string): boolean => {
    if (excluded.has(slug)) return false;
    if (isGitRepo) {
      if (registeredWorktrees === null) registeredWorktrees = new Set(listRegisteredWorktreeSlugs(root));
      return registeredWorktrees.has(slug);
    }
    return fs.existsSync(path.join(wtRoot, slug, '.git'));
  };
  if (!skipGitArtifacts) {
    for (const e of allEntries) {
      if (gitWeightedSlugs.has(e.slug)) continue;
      if (!checkedWt.has(e.slug) && e.slug !== 'plan' && e.slug !== 'chat-import' && isActiveWorktree(e.slug)) {
        checkedWt.add(e.slug);
        for (const f of liveWorktreeDiffFiles(root, e.slug, paths)) addSlugWeight(e.slug, classifyFileArtifact(f.filePath, rules), Math.max(1, f.added + f.deleted));
        if (slugArtWeights.has(e.slug)) gitWeightedSlugs.add(e.slug);
      }
    }
  }
  for (const e of allEntries) {
    if (gitWeightedSlugs.has(e.slug)) continue;
    if (e.kind === 'lifecycle' && e.event === 'cancel') {
      const dw = resolveDiscardArtifactWeights(e);
      if (dw.size > 0) {
        for (const [art, w] of dw) addSlugWeight(e.slug, art, w);
        if (e.changedFiles?.length) discardDiffWeightedSlugs.add(e.slug);
      }
    }
  }
  for (const e of allEntries) {
    if (gitWeightedSlugs.has(e.slug) || discardDiffWeightedSlugs.has(e.slug)) continue;
    if (e.artifacts?.length && (e.kind === 'lifecycle' || !isConsultUsage(e))) {
      for (const art of new Set(e.artifacts)) if (art && art !== 'unclassified') addSlugWeight(e.slug, art, 1);
    }
  }

  const resolveUsageShares = (e: UsageLedgerEntry): Array<{ artifact: string; fraction: number }> => {
    if (isConsultUsage(e)) {
      if (e.artifacts?.length) {
        const uniq = [...new Set(e.artifacts)];
        return uniq.map((artifact) => ({ artifact, fraction: 1 / uniq.length }));
      }
      if (e.referencedSlugs?.length) {
        const merged = new Map<string, number>();
        for (const rs of new Set(e.referencedSlugs)) {
          const w = slugArtWeights.get(rs);
          if (!w) continue;
          for (const s of normalizeWeights(w)) merged.set(s.artifact, (merged.get(s.artifact) ?? 0) + s.fraction);
        }
        const norm = normalizeWeights(merged);
        if (norm.length > 0) return norm;
      }
      if (e.slug !== 'plan' && e.slug !== 'chat-import') {
        const w = slugArtWeights.get(e.slug);
        if (w) { const norm = normalizeWeights(w); if (norm.length > 0) return norm; }
      }
      return [{ artifact: 'consultation-unattributed', fraction: 1 }];
    }
    const w = slugArtWeights.get(e.slug);
    if (w) { const norm = normalizeWeights(w); if (norm.length > 0) return norm; }
    if (e.artifacts?.length) {
      const uniq = [...new Set(e.artifacts)];
      return uniq.map((artifact) => ({ artifact, fraction: 1 / uniq.length }));
    }
    return [{ artifact: 'unclassified', fraction: 1 }];
  };

  const baseFiltered = allEntries.filter((e) =>
    (!opts?.slug || e.slug === opts.slug) && (!opts?.feature || resolveEntryFeature(e) === opts.feature) && (!opts?.version || (e.crucibleVersion ?? 'unversioned') === opts.version),
  );

  let grossUsd = 0, grossJpy = 0, execJpy = 0, consultJpy = 0, subscriptionJpy = 0, paidApiJpy = 0, agySubscriptionJpy = 0, reworkJpy = 0, resumeReworkJpy = 0, fixReworkJpy = 0, discardReworkJpy = 0;
  let inputTokens = 0, cachedInputTokens = 0, cacheCreationTokens = 0, outputTokens = 0, execTokens = 0, consultTokens = 0;
  let totalDurationMs = 0, totalVerifyDurationMs = 0, timedRuns = 0, verifyTimedRuns = 0, timedDurationMs = 0, timedTokens = 0, timedJpy = 0;
  const calcPace = (toks: number, jpyAmt: number, durMs: number): { tokensPerMin: number | null; jpyPerMin: number | null } => {
    if (durMs <= 0) return { tokensPerMin: null, jpyPerMin: null };
    const mins = durMs / 60_000;
    return { tokensPerMin: toks / mins, jpyPerMin: jpyAmt / mins };
  };
  const dayMap = new Map<string, { grossJpy: number; agyJpy: number; agySubJpy: number; otherJpy: number; otherSubJpy: number; paidApiJpy: number; runs: number; durationMs: number; verifyDurationMs: number; timedRuns: number; verifyTimedRuns: number; timedDurationMs: number; timedTokens: number; timedJpy: number }>();
  const slugStats = new Map<string, { grossJpy: number; agyJpy: number; accepted: boolean }>();
  const roleMap = new Map<(typeof ROLE_GROUPS)[number], { runs: number; grossJpy: number; cachedIn: number; totalIn: number; durationMs: number; timedRuns: number; timedDurationMs: number; timedTokens: number; timedJpy: number }>();
  const featMap = new Map<string, { slugs: Set<string>; lastEv: Map<string, 'merge' | 'cancel'>; grossJpy: number; reworkJpy: number; tokens: number; forgeRuns: number; resumeRuns: number; fixRuns: number; blindRuns: number; discards: number; chatImports: number; deliveredLines: number; durationMs: number; verifyDurationMs: number; timedRuns: number; verifyTimedRuns: number; timedDurationMs: number; timedTokens: number; timedJpy: number }>();
  const artMap = new Map<string, { slugs: Set<string>; addedLines: number; deletedLines: number; directJpy: number; consultJpy: number; internalReworkJpy: number; totalTokens: number }>();
  const verMap = new Map<string, { latestMs: number; latestTs: string; latestSha: string | null; runs: number; execRuns: number; consultRuns: number; acceptedSlugs: Set<string>; grossJpy: number; execJpy: number; consultJpy: number; reworkJpy: number; totalTokens: number; execTokens: number; consultTokens: number; deliveredLines: number; cachedIn: number; totalIn: number }>();
  const modelMap = new Map<string, { runs: number; inputTokens: number; cachedInputTokens: number; cacheCreationTokens: number; outputTokens: number; grossJpy: number; hasCustom: boolean; hasReported: boolean; durationMs: number; timedRuns: number; timedDurationMs: number; timedTokens: number; timedJpy: number }>();
  const verifyStepMap = new Map<string, { runs: number; failures: number; totalDurationMs: number; maxDurationMs: number }>();
  const cohortMap = new Map<ContextPackCohortKind, {
    runs: number; verifiedRuns: number; passedRuns: number; grossJpy: number;
    inputTokens: number; totalTokens: number; cachedIn: number; totalIn: number;
    promptTokens: number; depSignatureTokens: number; compressionRatio: number;
  }>();

  const getOrInit = <K, V>(map: Map<K, V>, key: K, init: () => V): V => {
    let v = map.get(key);
    if (!v) { v = init(); map.set(key, v); }
    return v;
  };
  const ensureArt = (art: string) => getOrInit(artMap, art, () => ({ slugs: new Set<string>(), addedLines: 0, deletedLines: 0, directJpy: 0, consultJpy: 0, internalReworkJpy: 0, totalTokens: 0 }));
  const ensureVer = (ver: string) => getOrInit(verMap, ver, () => ({ latestMs: -Infinity, latestTs: '', latestSha: null, runs: 0, execRuns: 0, consultRuns: 0, acceptedSlugs: new Set<string>(), grossJpy: 0, execJpy: 0, consultJpy: 0, reworkJpy: 0, totalTokens: 0, execTokens: 0, consultTokens: 0, deliveredLines: 0, cachedIn: 0, totalIn: 0 }));
  const ensureFeat = (feature: string) => getOrInit(featMap, feature, () => ({ slugs: new Set<string>(), lastEv: new Map<string, 'merge' | 'cancel'>(), grossJpy: 0, reworkJpy: 0, tokens: 0, forgeRuns: 0, resumeRuns: 0, fixRuns: 0, blindRuns: 0, discards: 0, chatImports: 0, deliveredLines: 0, durationMs: 0, verifyDurationMs: 0, timedRuns: 0, verifyTimedRuns: 0, timedDurationMs: 0, timedTokens: 0, timedJpy: 0 }));
  const ensureSlug = (slug: string) => getOrInit(slugStats, slug, () => ({ grossJpy: 0, agyJpy: 0, accepted: false }));
  const stampVerSha = (vr: ReturnType<typeof ensureVer>, e: LedgerEntry): void => {
    if (!e.crucibleSha) return;
    const parsed = Date.parse(e.timestamp), ms = Number.isFinite(parsed) ? parsed : -Infinity;
    if (ms > vr.latestMs || (ms === vr.latestMs && e.timestamp >= vr.latestTs)) { vr.latestMs = ms; vr.latestTs = e.timestamp; vr.latestSha = e.crucibleSha; }
  };

  for (const e of baseFiltered) {
    const verKey = e.crucibleVersion ?? 'unversioned';
    if (e.kind === 'lifecycle') {
      const acceptMap = e.event === 'merge' ? (acceptLinesById.get(e.id) ?? resolveAcceptArtifactLines(root, e, rules, paths, skipGitArtifacts)) : null;
      const artFilter = opts?.artifact;
      if (e.event === 'merge') {
        const scoped = artFilter ? (acceptMap?.has(artFilter) ? [[artFilter, acceptMap.get(artFilter)!] as const] : []) : [...acceptMap!];
        if (artFilter && scoped.length === 0) continue;
        const addedSum = scoped.reduce((s, [, d]) => s + d.added, 0), lines = artFilter ? addedSum : (e.deliveredLines ?? addedSum);
        for (const [art, d] of scoped) { const ar = ensureArt(art); ar.addedLines += d.added; ar.deletedLines += d.deleted; ar.slugs.add(e.slug); }
        const f = ensureFeat(resolveEntryFeature(e)); f.slugs.add(e.slug); f.lastEv.set(e.slug, 'merge'); f.deliveredLines += lines;
        ensureSlug(e.slug).accepted = true;
        const vr = ensureVer(verKey); vr.acceptedSlugs.add(e.slug); vr.deliveredLines += lines; stampVerSha(vr, e);
      } else {
        const slugArts = [...(slugArtWeights.get(e.slug)?.keys() ?? resolveDiscardArtifactWeights(e).keys())];
        const matchedArts = artFilter ? (slugArts.includes(artFilter) ? [artFilter] : []) : slugArts;
        if (artFilter && matchedArts.length === 0) continue;
        for (const art of matchedArts) ensureArt(art).slugs.add(e.slug);
        const f = ensureFeat(resolveEntryFeature(e)); f.slugs.add(e.slug); f.lastEv.set(e.slug, 'cancel'); f.discards += 1;
        if (!artFilter) { ensureSlug(e.slug); stampVerSha(ensureVer(verKey), e); }
      }
      continue;
    }

    const rawShares = resolveUsageShares(e);
    const matchedShare = opts?.artifact ? rawShares.find((s) => s.artifact === opts.artifact)?.fraction ?? 0 : 1;
    if (opts?.artifact && matchedShare <= 0) continue;
    const shares = opts?.artifact ? [{ artifact: opts.artifact, fraction: 1 }] : rawShares;

    const fullUsd = computeUsageCostUsd(e.model, e.usage, cfg), usd = fullUsd * matchedShare, jpy = usd * usdToJpy;
    const tokTotal = usageTotalTokens(e.usage) * matchedShare;
    const sanitizedDurationMs = sanitizeNonNegDurationMs(e.durationMs);
    const hasDuration = sanitizedDurationMs !== undefined;
    const rawDurationMs = sanitizedDurationMs ?? 0;
    const isPositiveTimed = rawDurationMs > 0;
    const durationMs = rawDurationMs * matchedShare;
    const validVerifySteps = sanitizeVerifySteps(e.verifySteps);
    const sanitizedVerifyMs = sanitizeNonNegDurationMs(e.verifyDurationMs) ?? (validVerifySteps ? validVerifySteps.reduce((s, st) => s + st.durationMs, 0) : undefined);
    const hasVerifyDuration = sanitizedVerifyMs !== undefined;
    const rawVerifyMs = sanitizedVerifyMs ?? 0;
    const verifyDurationMs = rawVerifyMs * matchedShare;
    const rwKind = reworkKindById.get(e.id), isRework = rwKind !== undefined, isConsult = isConsultUsage(e);

    const f = ensureFeat(resolveEntryFeature(e)); f.slugs.add(e.slug);
    const ss = ensureSlug(e.slug);
    grossUsd += usd; grossJpy += jpy; f.grossJpy += jpy; ss.grossJpy += jpy;
    totalDurationMs += durationMs; totalVerifyDurationMs += verifyDurationMs;
    f.durationMs += durationMs; f.verifyDurationMs += verifyDurationMs;
    if (hasDuration) { timedRuns += 1; f.timedRuns += 1; }
    if (hasVerifyDuration) { verifyTimedRuns += 1; f.verifyTimedRuns += 1; }
    if (isPositiveTimed) {
      timedDurationMs += durationMs; timedTokens += tokTotal; timedJpy += jpy;
      f.timedDurationMs += durationMs; f.timedTokens += tokTotal; f.timedJpy += jpy;
    }
    if (validVerifySteps) {
      for (const st of validVerifySteps) {
        if (isSkippedVerifyStep(st)) continue;
        const stDur = st.durationMs * matchedShare;
        const vs = verifyStepMap.get(st.step) ?? { runs: 0, failures: 0, totalDurationMs: 0, maxDurationMs: 0 };
        vs.runs += 1;
        if (!st.passed) vs.failures += 1;
        vs.totalDurationMs += stDur;
        if (stDur > vs.maxDurationMs) vs.maxDurationMs = stDur;
        verifyStepMap.set(st.step, vs);
      }
    }
    if (isConsult) { consultJpy += jpy; consultTokens += tokTotal; } else { execJpy += jpy; execTokens += tokTotal; }
    if (e.billing === 'subscription') { subscriptionJpy += jpy; if (e.provider === 'agy') agySubscriptionJpy += jpy; }
    else paidApiJpy += jpy;
    if (isRework) {
      reworkJpy += jpy; f.reworkJpy += jpy;
      if (rwKind === 'discard') discardReworkJpy += jpy; else if (rwKind === 'resume') resumeReworkJpy += jpy; else fixReworkJpy += jpy;
    }

    const inT = e.usage.inputTokens * matchedShare, caT = e.usage.cachedInputTokens * matchedShare;
    const cwT = (e.usage.cacheCreationTokens ?? 0) * matchedShare, outT = e.usage.outputTokens * matchedShare;
    inputTokens += inT; cachedInputTokens += caT; cacheCreationTokens += cwT; outputTokens += outT;
    if (e.role === 'run') {
      const validContextPack = sanitizeContextPackTelemetry(e.contextPack);
      if (validContextPack) {
        const cohort = classifyContextPackCohort(validContextPack);
        const c = getOrInit(cohortMap, cohort, () => ({
          runs: 0, verifiedRuns: 0, passedRuns: 0, grossJpy: 0,
          inputTokens: 0, totalTokens: 0, cachedIn: 0, totalIn: 0,
          promptTokens: 0, depSignatureTokens: 0, compressionRatio: 0,
        }));
        c.runs += 1;
        c.grossJpy += jpy;
        c.inputTokens += inT;
        c.totalTokens += tokTotal;
        c.cachedIn += caT;
        c.totalIn += inT + caT + cwT;
        c.promptTokens += validContextPack.promptTokens;
        c.depSignatureTokens += validContextPack.depSignatureTokens ?? 0;
        c.compressionRatio += validContextPack.compressionRatio;
        if (validVerifySteps && validVerifySteps.length > 0) {
          c.verifiedRuns += 1;
          if (validVerifySteps.every((st) => isSkippedVerifyStep(st) || st.passed === true)) c.passedRuns += 1;
        } else if (e.exitReason === 'completed' || e.exitReason === 'verify_failed') {
          c.verifiedRuns += 1;
          if (e.exitReason === 'completed') c.passedRuns += 1;
        }
      }
    }
    f.tokens += tokTotal;
    if (e.role === 'run') f.forgeRuns += 1;
    else if (resumeIds.has(e.id)) f.resumeRuns += 1;
    else if (e.role === 'run-fix') f.fixRuns += 1;
    else if (e.role === 'review' || e.role === 'recheck') f.blindRuns += 1;
    else if (e.role === 'chat' || e.role === 'plan' || e.role === 'quick') f.chatImports += 1;
    if (e.provider === 'agy') ss.agyJpy += jpy;

    const rg = roleGroupOf(e.role), rs = roleMap.get(rg) ?? { runs: 0, grossJpy: 0, cachedIn: 0, totalIn: 0, durationMs: 0, timedRuns: 0, timedDurationMs: 0, timedTokens: 0, timedJpy: 0 };
    rs.runs += 1; rs.grossJpy += jpy; rs.cachedIn += caT; rs.totalIn += inT + caT + cwT;
    rs.durationMs += durationMs;
    if (hasDuration) rs.timedRuns += 1;
    if (isPositiveTimed) { rs.timedDurationMs += durationMs; rs.timedTokens += tokTotal; rs.timedJpy += jpy; }
    roleMap.set(rg, rs);

    const dk = jstDateKey(e.timestamp), day = dayMap.get(dk) ?? { grossJpy: 0, agyJpy: 0, agySubJpy: 0, otherJpy: 0, otherSubJpy: 0, paidApiJpy: 0, runs: 0, durationMs: 0, verifyDurationMs: 0, timedRuns: 0, verifyTimedRuns: 0, timedDurationMs: 0, timedTokens: 0, timedJpy: 0 };
    day.grossJpy += jpy; day.runs += 1;
    day.durationMs += durationMs; day.verifyDurationMs += verifyDurationMs;
    if (hasDuration) day.timedRuns += 1;
    if (hasVerifyDuration) day.verifyTimedRuns += 1;
    if (isPositiveTimed) { day.timedDurationMs += durationMs; day.timedTokens += tokTotal; day.timedJpy += jpy; }
    if (e.provider === 'agy') day.agyJpy += jpy; else day.otherJpy += jpy;
    if (e.billing === 'subscription') {
      if (e.provider === 'agy') day.agySubJpy += jpy; else day.otherSubJpy += jpy;
    } else day.paidApiJpy += jpy;
    dayMap.set(dk, day);

    for (const s of shares) {
      const ar = ensureArt(s.artifact);
      if (isConsult) ar.consultJpy += jpy * s.fraction; else ar.directJpy += jpy * s.fraction;
      if (isRework) ar.internalReworkJpy += jpy * s.fraction;
      ar.totalTokens += tokTotal * s.fraction;
      if (!isConsult) ar.slugs.add(e.slug);
    }

    const vr = ensureVer(verKey);
    vr.runs += 1; vr.grossJpy += jpy; if (isRework) vr.reworkJpy += jpy;
    if (isConsult) { vr.consultRuns += 1; vr.consultJpy += jpy; vr.consultTokens += tokTotal; } else { vr.execRuns += 1; vr.execJpy += jpy; vr.execTokens += tokTotal; }
    vr.totalTokens += tokTotal; vr.cachedIn += caT; vr.totalIn += inT + caT + cwT;
    stampVerSha(vr, e);

    // Aggregate per-model buckets matching computeUsageCostUsd exactly
    const rates = cfg?.cost?.modelRates;
    const buckets: ModelUsageBucket[] = e.usage.modelBreakdown?.length
      ? e.usage.modelBreakdown
      : [{ model: e.model, inputTokens: e.usage.inputTokens, cachedInputTokens: e.usage.cachedInputTokens, ...(e.usage.cacheCreationTokens ? { cacheCreationTokens: e.usage.cacheCreationTokens } : {}), outputTokens: e.usage.outputTokens, ...(e.usage.reportedCostUsd !== undefined ? { reportedCostUsd: e.usage.reportedCostUsd } : {}) }];
    const useEntryReported = Boolean(e.usage.modelBreakdown?.length && !buckets.some((b) => findCustomRateEntry(b.model, rates)) && e.usage.reportedCostUsd !== undefined && !buckets.every((b) => b.reportedCostUsd !== undefined));
    const estCosts = useEntryReported ? buckets.map((b) => calcTokensUsd(b, getBuiltInRate(b.model))) : [];
    const estSum = estCosts.reduce((s, c) => s + c, 0);
    const bucketTokenTotals = buckets.map((b) => usageTotalTokens(b));
    const bucketTokensSum = bucketTokenTotals.reduce((s, n) => s + n, 0);
    const seenEntryModels = new Set<string>();
    buckets.forEach((b, idx) => {
      const custom = findCustomRateEntry(b.model, rates);
      const bUsd = custom ? calcTokensUsd(b, custom[1])
        : useEntryReported ? (estSum > 0 ? e.usage.reportedCostUsd! * (estCosts[idx]! / estSum) : e.usage.reportedCostUsd! / buckets.length)
        : (b.reportedCostUsd ?? calcTokensUsd(b, getBuiltInRate(b.model)));
      const bDurMs = durationMs * (bucketTokensSum > 0 ? bucketTokenTotals[idx]! / bucketTokensSum : 1 / buckets.length);
      const mr = modelMap.get(b.model) ?? { runs: 0, inputTokens: 0, cachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 0, grossJpy: 0, hasCustom: false, hasReported: false, durationMs: 0, timedRuns: 0, timedDurationMs: 0, timedTokens: 0, timedJpy: 0 };
      if (!seenEntryModels.has(b.model)) {
        seenEntryModels.add(b.model);
        mr.runs += 1;
        if (hasDuration) mr.timedRuns += 1;
      }
      mr.inputTokens += b.inputTokens * matchedShare; mr.cachedInputTokens += b.cachedInputTokens * matchedShare;
      mr.cacheCreationTokens += (b.cacheCreationTokens ?? 0) * matchedShare; mr.outputTokens += b.outputTokens * matchedShare;
      mr.grossJpy += bUsd * matchedShare * usdToJpy;
      mr.durationMs += bDurMs;
      if (bDurMs > 0) {
        mr.timedDurationMs += bDurMs;
        mr.timedTokens += bucketTokenTotals[idx]! * matchedShare;
        mr.timedJpy += bUsd * matchedShare * usdToJpy;
      }
      if (custom) mr.hasCustom = true;
      else if (useEntryReported || b.reportedCostUsd !== undefined) mr.hasReported = true;
      modelMap.set(b.model, mr);
    });
  }

  const effectiveJpy = Math.max(0, grossJpy - reworkJpy), totalIn = inputTokens + cachedInputTokens + cacheCreationTokens;
  const dailyBreakdown: CostReportDailyRow[] = [...dayMap.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([date, d]) => ({
    date, grossJpy: d.grossJpy, agyJpy: d.agyJpy, otherJpy: d.otherJpy, agySubJpy: d.agySubJpy, otherSubJpy: d.otherSubJpy, paidApiJpy: d.paidApiJpy,
    dailyOverflowJpy: dailyBudget > 0 ? Math.max(0, d.agySubJpy - dailyBudget) : 0, runs: d.runs,
    durationMs: d.durationMs, verifyDurationMs: d.verifyDurationMs, timedRuns: d.timedRuns, verifyTimedRuns: d.verifyTimedRuns, ...calcPace(d.timedTokens, d.timedJpy, d.timedDurationMs),
  }));
  const accepted = [...slugStats.values()].filter((s) => s.accepted && s.grossJpy > 0);
  const avgAcceptedTaskJpy = accepted.length > 0 ? accepted.reduce((s, x) => s + x.grossJpy, 0) / accepted.length : 0;
  const avgAcceptedTaskAgyJpy = accepted.length > 0 ? accepted.reduce((s, x) => s + x.agyJpy, 0) / accepted.length : 0;
  const latestDayAgyJpy = dailyBreakdown.at(-1)?.agyJpy ?? 0;
  const avgDailyAgyJpy = dailyBreakdown.length > 0 ? dailyBreakdown.reduce((s, d) => s + d.agyJpy, 0) / dailyBreakdown.length : 0;

  let quotaProjection: CostReport['quotaProjection'];
  if (opts?.quotaPct !== undefined) {
    const observedAgyJpy = latestDayAgyJpy > 0 ? latestDayAgyJpy : agySubscriptionJpy;
    const impliedFullQuotaJpy = observedAgyJpy * (100 / opts.quotaPct);
    quotaProjection = { quotaPct: opts.quotaPct, observedAgyJpy, impliedFullQuotaJpy, remainingQuotaJpy: Math.max(0, impliedFullQuotaJpy - observedAgyJpy), spilloverRateAfter100Pct: 100, postQuotaJpyPerTask: avgAcceptedTaskAgyJpy };
  }
  const spilloverScenarios: CostReportSpilloverScenario[] = [25, 50, 100].map((pct) => {
    const extraPaidApiJpy = agySubscriptionJpy * (pct / 100);
    return { spilloverPct: pct, extraPaidApiJpy, totalOutOfPocketJpy: paidApiJpy + extraPaidApiJpy };
  });

  const featureRows: CostReportFeatureRow[] = [...featMap.entries()].map(([feature, f]) => {
    const slugs = [...f.slugs];
    const activeSlugs = opts?.artifact ? [] : slugs.filter((s) => isActiveWorktree(s));
    const deliveredLines = f.deliveredLines + (skipGitArtifacts ? 0 : activeSlugs.reduce((s, slug) => s + liveWorktreeDiffFiles(root, slug, paths).reduce((a, df) => a + df.added, 0), 0));
    const evs = [...f.lastEv.values()];
    const status: CostReportFeatureRow['status'] = activeSlugs.length > 0 ? 'ACTIVE' : evs.includes('merge') ? 'ACCEPTED' : evs.includes('cancel') ? 'DISCARDED' : 'LOGGED';
    const eff = Math.max(0, f.grossJpy - f.reworkJpy);
    return {
      feature, slugs, status, grossJpy: f.grossJpy, effectiveJpy: eff, reworkJpy: f.reworkJpy,
      reworkRatePct: f.grossJpy > 0 ? (f.reworkJpy / f.grossJpy) * 100 : 0,
      forgeRuns: f.forgeRuns, resumeRuns: f.resumeRuns, fixRuns: f.fixRuns, blindRuns: f.blindRuns, discards: f.discards, chatImports: f.chatImports, deliveredLines,
      jpyPerLine: deliveredLines > 0 ? f.grossJpy / deliveredLines : null,
      effectiveJpyPerLine: deliveredLines > 0 ? eff / deliveredLines : null,
      tokensPerLine: deliveredLines > 0 ? f.tokens / deliveredLines : null,
      durationMs: f.durationMs, verifyDurationMs: f.verifyDurationMs, timedRuns: f.timedRuns, verifyTimedRuns: f.verifyTimedRuns, ...calcPace(f.timedTokens, f.timedJpy, f.timedDurationMs),
    };
  });

  const roleBreakdown = ROLE_GROUPS.flatMap((role) => {
    const r = roleMap.get(role);
    return r && r.runs > 0
      ? [{
          role, runs: r.runs, grossJpy: r.grossJpy, cacheHitRatePct: r.totalIn > 0 ? (r.cachedIn / r.totalIn) * 100 : 0,
          durationMs: r.durationMs, timedRuns: r.timedRuns, avgDurationMs: r.timedRuns > 0 ? r.durationMs / r.timedRuns : null,
          ...calcPace(r.timedTokens, r.timedJpy, r.timedDurationMs),
        }]
      : [];
  });

  const labelByArt = new Map<string, string>(rules?.map((r) => [r.id, r.label ?? r.id]) ?? []);
  labelByArt.set('consultation-unattributed', 'Consultation (Unattributed)');
  labelByArt.set('unclassified', 'Unclassified');
  const artifactRows: CostReportArtifactRow[] = [...artMap.entries()].map(([artifact, a]) => {
    const netLines = a.addedLines - a.deletedLines, totalJpy = a.directJpy + a.consultJpy;
    return {
      artifact, label: labelByArt.get(artifact) ?? artifact, slugs: [...a.slugs].sort(),
      addedLines: a.addedLines, deletedLines: a.deletedLines, netLines,
      churnRatePct: a.addedLines > 0 ? (a.deletedLines / a.addedLines) * 100 : 0,
      directJpy: a.directJpy, consultJpy: a.consultJpy, totalJpy,
      internalReworkJpy: a.internalReworkJpy, internalReworkRatePct: totalJpy > 0 ? (a.internalReworkJpy / totalJpy) * 100 : 0,
      totalTokens: a.totalTokens,
      jpyPerNetLine: netLines > 0 ? totalJpy / netLines : null,
      tokensPerNetLine: netLines > 0 ? a.totalTokens / netLines : null,
    };
  }).sort((a, b) => b.totalJpy - a.totalJpy || b.addedLines - a.addedLines || a.artifact.localeCompare(b.artifact));

  const versionRows: CostReportVersionRow[] = [...verMap.entries()].sort((a, b) => compareSemverAsc(a[0], b[0])).map(([version, v]) => {
    const acceptedTasks = v.acceptedSlugs.size;
    return {
      version, latestSha: v.latestSha, runs: v.runs, execRuns: v.execRuns, consultRuns: v.consultRuns, acceptedTasks,
      grossJpy: v.grossJpy, execJpy: v.execJpy, consultJpy: v.consultJpy,
      avgJpyPerTask: acceptedTasks > 0 ? v.grossJpy / acceptedTasks : 0,
      execAvgJpyPerTask: acceptedTasks > 0 ? v.execJpy / acceptedTasks : 0,
      totalTokens: v.totalTokens, execTokens: v.execTokens, consultTokens: v.consultTokens,
      avgTokensPerTask: acceptedTasks > 0 ? v.totalTokens / acceptedTasks : 0,
      deliveredLines: v.deliveredLines,
      tokensPerLine: v.deliveredLines > 0 ? v.totalTokens / v.deliveredLines : null,
      execTokensPerLine: v.deliveredLines > 0 ? v.execTokens / v.deliveredLines : null,
      reworkRatePct: v.grossJpy > 0 ? (v.reworkJpy / v.grossJpy) * 100 : 0,
      cacheHitRatePct: v.totalIn > 0 ? (v.cachedIn / v.totalIn) * 100 : 0,
    };
  });

  const modelRows: CostReportModelRow[] = [...modelMap.entries()].map(([model, m]) => {
    const resolved = resolveModelRate(model, cfg);
    const rateSource: CostReportModelRow['rateSource'] = m.hasCustom ? 'custom' : m.hasReported ? 'reported' : 'built-in';
    return {
      model, runs: m.runs, inputTokens: m.inputTokens, cachedInputTokens: m.cachedInputTokens,
      cacheCreationTokens: m.cacheCreationTokens, outputTokens: m.outputTokens, grossJpy: m.grossJpy,
      rateSource, inputPer1M: resolved.rate.inputPer1M, outputPer1M: resolved.rate.outputPer1M,
      durationMs: m.durationMs, timedRuns: m.timedRuns, ...calcPace(m.timedTokens, m.timedJpy, m.timedDurationMs),
    };
  }).sort((a, b) => b.grossJpy - a.grossJpy || a.model.localeCompare(b.model));

  const totalVerifyStepMs = [...verifyStepMap.values()].reduce((s, v) => s + v.totalDurationMs, 0);
  const verifyStepBreakdown: CostReportVerifyStepRow[] = [...verifyStepMap.entries()]
    .map(([step, v]) => ({
      step, runs: v.runs, failures: v.failures, totalDurationMs: v.totalDurationMs,
      avgDurationMs: v.runs > 0 ? v.totalDurationMs / v.runs : 0,
      maxDurationMs: v.maxDurationMs,
      sharePct: totalVerifyStepMs > 0 ? (v.totalDurationMs / totalVerifyStepMs) * 100 : 0,
    }))
    .sort((a, b) => b.totalDurationMs - a.totalDurationMs || a.step.localeCompare(b.step));

  const contextPackCohorts: CostReportContextPackCohortRow[] = CONTEXT_PACK_COHORT_ORDER.flatMap((cohort) => {
    const c = cohortMap.get(cohort);
    if (!c || c.runs <= 0) return [];
    return [{
      cohort,
      runs: c.runs,
      verifiedRuns: c.verifiedRuns,
      firstTryPassRatePct: c.verifiedRuns > 0 ? (c.passedRuns / c.verifiedRuns) * 100 : null,
      avgJpy: c.grossJpy / c.runs,
      avgInputTokens: c.inputTokens / c.runs,
      avgTotalTokens: c.totalTokens / c.runs,
      cacheHitRatePct: c.totalIn > 0 ? (c.cachedIn / c.totalIn) * 100 : 0,
      avgPromptTokens: c.promptTokens / c.runs,
      avgDepSignatureTokens: c.depSignatureTokens / c.runs,
      avgCompressionRatio: c.compressionRatio / c.runs,
    }];
  });

  return {
    usdToJpy, dailySubscriptionBudgetJpy: dailyBudget,
    totals: {
      grossUsd, grossJpy, execJpy, consultJpy, subscriptionJpy, paidApiJpy, agySubscriptionJpy, effectiveJpy, reworkJpy, resumeReworkJpy, fixReworkJpy, discardReworkJpy,
      reworkRatePct: grossJpy > 0 ? (reworkJpy / grossJpy) * 100 : 0,
      inputTokens, cachedInputTokens, cacheCreationTokens, outputTokens, execTokens, consultTokens,
      cacheHitRatePct: totalIn > 0 ? (cachedInputTokens / totalIn) * 100 : 0,
      totalDurationMs, verifyDurationMs: totalVerifyDurationMs, timedRuns, verifyTimedRuns, ...calcPace(timedTokens, timedJpy, timedDurationMs),
    },
    dailyBreakdown, acceptedTaskCount: accepted.length, avgAcceptedTaskJpy, avgAcceptedTaskAgyJpy, latestDayAgyJpy, avgDailyAgyJpy,
    ...(quotaProjection ? { quotaProjection } : {}), spilloverScenarios, featureRows, roleBreakdown, artifactRows, versionRows, modelRows,
    verifyStepBreakdown,
    contextPackCohorts,
  };
}

const fmtMeasuredDuration = (ms: number | null | undefined, measuredRuns?: number): string =>
  measuredRuns === 0 ? '-' : formatDurationCompact(ms);

/** Renders the Japanese Markdown report (`docs/cost-report.md`) using `USD xx.xx` (no `$` currency signs). */
export function renderCostReportMarkdown(report: CostReport): string {
  const t = report.totals;
  const rwBreakdown = t.reworkJpy > 0 ? ` (中断再開 ¥${fmtJpy(t.resumeReworkJpy)} / 検証修正 ¥${fmtJpy(t.fixReworkJpy)} / 廃棄 ¥${fmtJpy(t.discardReworkJpy)})` : '';
  const lines: string[] = [
    '# Crucible トークン使用量・コスト・ROI レポート', '',
    `- **為替レート**: 1 USD = ${report.usdToJpy} JPY | **日次サブスク上限目安**: ${report.dailySubscriptionBudgetJpy > 0 ? `¥${fmtJpy(report.dailySubscriptionBudgetJpy)}/日` : '未設定'}`,
    `- **API換算総額**: **¥${fmtJpy(t.grossJpy)}** (\`USD ${t.grossUsd.toFixed(2)}\`) | **有効コスト**: ¥${fmtJpy(t.effectiveJpy)} | **手戻りコスト**: ¥${fmtJpy(t.reworkJpy)} (${t.reworkRatePct.toFixed(1)}%)${rwBreakdown}`,
    `- **用途別内訳**: 実装/検証 (EXEC) ¥${fmtJpy(t.execJpy)} / 相談/整理 (CONSULT) ¥${fmtJpy(t.consultJpy)}`,
    `- **課金内訳**: サブスクリプション枠消化 ¥${fmtJpy(t.subscriptionJpy)} (うち Agy ¥${fmtJpy(t.agySubscriptionJpy)}) / 有料API課金 **¥${fmtJpy(t.paidApiJpy)}**`,
    `- **トークン内訳**: Uncached Input ${fmtJpy(t.inputTokens)} | Cache Read ${fmtJpy(t.cachedInputTokens)} | Cache Write ${fmtJpy(t.cacheCreationTokens)} | Output ${fmtJpy(t.outputTokens)} | **Cache Hit Rate ${t.cacheHitRatePct.toFixed(1)}%**`,
    `- **完了タスク平均 (${report.acceptedTaskCount}件)**: 総コスト ¥${fmtJpy(report.avgAcceptedTaskJpy)}/件 (うち Agy ¥${fmtJpy(report.avgAcceptedTaskAgyJpy)}/件) | **Agy日次ペース**: 最新日 ¥${fmtJpy(report.latestDayAgyJpy)} / 平均 ¥${fmtJpy(report.avgDailyAgyJpy)}/日`,
    `- **所要時間 (AI / Verify)**: AI ${fmtMeasuredDuration(t.totalDurationMs, t.timedRuns)} / Verify ${fmtMeasuredDuration(t.verifyDurationMs, t.verifyTimedRuns)} (計測済 ${t.timedRuns}回) | **消費ペース (Tok/分・円/分)**: ${t.tokensPerMin !== null ? `${fmtJpy(t.tokensPerMin)} tok/分` : '-'} / ${t.jpyPerMin !== null ? `¥${t.jpyPerMin.toFixed(1)}/分` : '-'}`,
    '', '## 1. Google AI Ultra スピルオーバー試算',
  ];
  if (report.quotaProjection) {
    const q = report.quotaProjection;
    lines.push(
      `- **クォータ消化率 ${q.quotaPct}% 時点の実績**: 観測 Agy 消費 ¥${fmtJpy(q.observedAgyJpy)} → **推定100%上限 ¥${fmtJpy(q.impliedFullQuotaJpy)}** (残枠 ¥${fmtJpy(q.remainingQuotaJpy)})`,
      `- **100%超過後スピルオーバー率**: ${q.spilloverRateAfter100Pct}% (API換算単価そのまま・追加完了タスク目安 ¥${fmtJpy(q.postQuotaJpyPerTask)}/件)`,
    );
  }
  lines.push('', '| スピルオーバー率 (Agy枠超過) | 追加有料API課金 (円) | 総実費見込 (Paid API + 超過分) |', '| :---: | :---: | :---: |');
  for (const s of report.spilloverScenarios) lines.push(`| ${s.spilloverPct}% | ¥${fmtJpy(s.extraPaidApiJpy)} | ¥${fmtJpy(s.totalOutOfPocketJpy)} |`);
  lines.push('', '## 2. 日別サマリ (JST)', '', '| 日付 (JST) | 実行数 | API換算 (円) | Agy (円) | 他 (円) | 有料API (円) | 日次超過 (円) |', '| :--- | :---: | :---: | :---: | :---: | :---: | :---: |');
  if (report.dailyBreakdown.length === 0) lines.push('| - | 0 | ¥0 | ¥0 | ¥0 | ¥0 | ¥0 |');
  for (const d of report.dailyBreakdown) lines.push(`| ${d.date} | ${d.runs} | ¥${fmtJpy(d.grossJpy)} | ¥${fmtJpy(d.agyJpy)} | ¥${fmtJpy(d.otherJpy)} | ¥${fmtJpy(d.paidApiJpy)} | ¥${fmtJpy(d.dailyOverflowJpy)} |`);
  lines.push('', '## 3. Feature別 ROI (手戻り補正)', '', '| Feature | 状態 | Slugs | 納品行 | 総コスト (円) | 有効コスト (円) | 手戻り (円/率) | 円/行 | 有効円/行 | Tok/行 | 実行 (forge/resume/fix/blind/discard/chat) | 所要時間 (AI/Verify) | Tok/分 | 円/分 |', '| :--- | :---: | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- | :---: | :---: | :---: |');
  if (report.featureRows.length === 0) lines.push('| - | LOGGED | - | 0 | ¥0 | ¥0 | ¥0 (0.0%) | - | - | - | 0/0/0/0/0/0 | - / - | - | - |');
  for (const f of report.featureRows) {
    lines.push(`| \`${f.feature}\` | ${f.status} | ${f.slugs.map((s) => `\`${s}\``).join(', ')} | ${f.deliveredLines} | ¥${fmtJpy(f.grossJpy)} | ¥${fmtJpy(f.effectiveJpy)} | ¥${fmtJpy(f.reworkJpy)} (${f.reworkRatePct.toFixed(1)}%) | ${f.jpyPerLine !== null ? `¥${f.jpyPerLine.toFixed(1)}` : '-'} | ${f.effectiveJpyPerLine !== null ? `¥${f.effectiveJpyPerLine.toFixed(1)}` : '-'} | ${f.tokensPerLine !== null ? Math.round(f.tokensPerLine) : '-'} | ${f.forgeRuns}/${f.resumeRuns}/${f.fixRuns}/${f.blindRuns}/${f.discards}/${f.chatImports} | ${fmtMeasuredDuration(f.durationMs, f.timedRuns)} / ${fmtMeasuredDuration(f.verifyDurationMs, f.verifyTimedRuns)} | ${f.tokensPerMin !== null ? fmtJpy(f.tokensPerMin) : '-'} | ${f.jpyPerMin !== null ? `¥${f.jpyPerMin.toFixed(1)}` : '-'} |`);
  }
  lines.push('', '## 4. Role別内訳', '', '| Role | 実行数 | API換算 (円) | Cache Hit Rate | 合計時間 | 平均時間 | Tok/分 | 円/分 |', '| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |');
  if (report.roleBreakdown.length === 0) lines.push('| - | 0 | ¥0 | 0.0% | - | - | - | - |');
  for (const r of report.roleBreakdown) lines.push(`| ${r.role} | ${r.runs} | ¥${fmtJpy(r.grossJpy)} | ${r.cacheHitRatePct.toFixed(1)}% | ${fmtMeasuredDuration(r.durationMs, r.timedRuns)} | ${r.avgDurationMs !== null ? formatDurationCompact(r.avgDurationMs) : '-'} | ${r.tokensPerMin !== null ? fmtJpy(r.tokensPerMin) : '-'} | ${r.jpyPerMin !== null ? `¥${r.jpyPerMin.toFixed(1)}` : '-'} |`);
  lines.push('', '## 5. Artifact別 コスト・チャーン・効率 (2軸手戻り)', '', '| Artifact | Slugs | 追加行 | 削除行 | 純増行 | チャーン率 | 直接 (円) | 相談/整理 (円) | 総コスト (円) | 内部手戻り (円/率) | 円/純増行 | Tok/純増行 |', '| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |');
  if (report.artifactRows.length === 0) lines.push('| - | - | 0 | 0 | 0 | 0.0% | ¥0 | ¥0 | ¥0 | ¥0 (0.0%) | - | - |');
  for (const a of report.artifactRows) {
    const name = a.label !== a.artifact ? `${a.label} (\`${a.artifact}\`)` : `\`${a.artifact}\``;
    lines.push(`| ${name} | ${a.slugs.length > 0 ? a.slugs.map((s) => `\`${s}\``).join(', ') : '-'} | ${a.addedLines} | ${a.deletedLines} | ${a.netLines} | ${a.churnRatePct.toFixed(1)}% | ¥${fmtJpy(a.directJpy)} | ¥${fmtJpy(a.consultJpy)} | ¥${fmtJpy(a.totalJpy)} | ¥${fmtJpy(a.internalReworkJpy)} (${a.internalReworkRatePct.toFixed(1)}%) | ${a.jpyPerNetLine !== null ? `¥${a.jpyPerNetLine.toFixed(1)}` : '-'} | ${a.tokensPerNetLine !== null ? Math.round(a.tokensPerNetLine) : '-'} |`);
  }
  lines.push('', '## 6. Crucible バージョン別 効率比較', '', '| Version | Latest SHA | 実行数 (EXEC/CONSULT) | 完了タスク | EXEC (円) | EXEC 円/タスク | CONSULT (円) | 総コスト (円) | 納品行 | EXEC Tok/行 | 手戻り率 | Cache Hit Rate |', '| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |');
  if (report.versionRows.length === 0) lines.push('| - | - | 0 (0/0) | 0 | ¥0 | - | ¥0 | ¥0 | 0 | - | 0.0% | 0.0% |');
  for (const v of report.versionRows) {
    lines.push(`| \`${v.version}\` | ${v.latestSha ? `\`${v.latestSha}\`` : '-'} | ${v.runs} (${v.execRuns}/${v.consultRuns}) | ${v.acceptedTasks} | ¥${fmtJpy(v.execJpy)} | ${v.acceptedTasks > 0 ? `¥${fmtJpy(v.execAvgJpyPerTask)}` : '-'} | ¥${fmtJpy(v.consultJpy)} | ¥${fmtJpy(v.grossJpy)} | ${v.deliveredLines} | ${v.execTokensPerLine !== null ? Math.round(v.execTokensPerLine) : '-'} | ${v.reworkRatePct.toFixed(1)}% | ${v.cacheHitRatePct.toFixed(1)}% |`);
  }
  lines.push('', '## 7. Model別 内訳・適用単価', '', '| Model | 実行数 | Uncached In | Cache Read | Cache Write | Output | API換算 (円) | 単価ソース | In/1M (USD) | Out/1M (USD) | 所要時間 | Tok/分 | 円/分 |', '| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |');
  if (report.modelRows.length === 0) lines.push('| - | 0 | 0 | 0 | 0 | 0 | ¥0 | - | - | - | - | - | - |');
  for (const m of report.modelRows) {
    lines.push(`| \`${m.model}\` | ${m.runs} | ${fmtJpy(m.inputTokens)} | ${fmtJpy(m.cachedInputTokens)} | ${fmtJpy(m.cacheCreationTokens)} | ${fmtJpy(m.outputTokens)} | ¥${fmtJpy(m.grossJpy)} | ${m.rateSource} | USD ${m.inputPer1M.toFixed(2)} | USD ${m.outputPer1M.toFixed(2)} | ${fmtMeasuredDuration(m.durationMs, m.timedRuns)} | ${m.tokensPerMin !== null ? fmtJpy(m.tokensPerMin) : '-'} | ${m.jpyPerMin !== null ? `¥${m.jpyPerMin.toFixed(1)}` : '-'} |`);
  }
  lines.push('', '## 8. Verify ステップ別 所要時間', '', '| Step | 実行数 | 失敗数 | 合計時間 | 平均 | 最大 | 構成比 |', '| :--- | :---: | :---: | :---: | :---: | :---: | :---: |');
  if (report.verifyStepBreakdown.length === 0) lines.push('| - | 0 | 0 | - | - | - | 0.0% |');
  for (const v of report.verifyStepBreakdown) {
    lines.push(`| \`${v.step}\` | ${v.runs} | ${v.failures} | ${formatDurationCompact(v.totalDurationMs)} | ${formatDurationCompact(v.avgDurationMs)} | ${formatDurationCompact(v.maxDurationMs)} | ${v.sharePct.toFixed(1)}% |`);
  }
  const cohorts = report.contextPackCohorts ?? [];
  if (cohorts.length > 0) {
    lines.push('', '## 9. Context Pack / 1-Hop シグネチャ効果計測 (A/B)', '', '| Cohort | 実行数 | 初回Verify通過率 | 平均コスト(円) | 平均Uncached In | 平均総Tok | Cache Hit Rate | 平均Pack Tok | 平均1-Hop Tok | 平均圧縮率 |', '| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |');
    for (const c of cohorts) {
      lines.push(`| \`${c.cohort}\` | ${c.runs} | ${c.firstTryPassRatePct !== null ? `${c.firstTryPassRatePct.toFixed(1)}%` : '-'} | ¥${fmtJpy(c.avgJpy)} | ${fmtJpy(c.avgInputTokens)} | ${fmtJpy(c.avgTotalTokens)} | ${c.cacheHitRatePct.toFixed(1)}% | ${fmtJpy(c.avgPromptTokens)} | ${fmtJpy(c.avgDepSignatureTokens)} | ${c.avgCompressionRatio.toFixed(2)}x |`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function renderCostCliSummary(report: CostReport): string {
  const t = report.totals;
  const tokPace = t.tokensPerMin !== null ? fmtJpy(t.tokensPerMin) : '-';
  const jpyPace = t.jpyPerMin !== null ? `¥${t.jpyPerMin.toFixed(1)}` : '-';
  const out = [
    `Total: ¥${fmtJpy(t.grossJpy)} (USD ${t.grossUsd.toFixed(2)}, exec=¥${fmtJpy(t.execJpy)} consult=¥${fmtJpy(t.consultJpy)}) | Sub: ¥${fmtJpy(t.subscriptionJpy)} (Agy ¥${fmtJpy(t.agySubscriptionJpy)}) | Paid API: ¥${fmtJpy(t.paidApiJpy)}`,
    `Effective: ¥${fmtJpy(t.effectiveJpy)} | Rework: ¥${fmtJpy(t.reworkJpy)} (${t.reworkRatePct.toFixed(1)}%) | Cache Hit: ${t.cacheHitRatePct.toFixed(1)}%`,
    `Tokens: in=${fmtJpy(t.inputTokens)} cached=${fmtJpy(t.cachedInputTokens)} write=${fmtJpy(t.cacheCreationTokens)} out=${fmtJpy(t.outputTokens)}`,
    `Duration: AI ${fmtMeasuredDuration(t.totalDurationMs, t.timedRuns)} / Verify ${fmtMeasuredDuration(t.verifyDurationMs, t.verifyTimedRuns)} | Pace: ${tokPace} tok/min, ${jpyPace}/min`,
  ];
  if (report.quotaProjection) {
    const q = report.quotaProjection;
    out.push(`Ultra (${q.quotaPct}%): observed=¥${fmtJpy(q.observedAgyJpy)} implied100%=¥${fmtJpy(q.impliedFullQuotaJpy)} remaining=¥${fmtJpy(q.remainingQuotaJpy)} spilloverAfter100%=${q.spilloverRateAfter100Pct}%`);
  }
  out.push(`Spillover (25%/50%/100%): ${report.spilloverScenarios.map((s) => `${s.spilloverPct}%=>¥${fmtJpy(s.extraPaidApiJpy)} (total ¥${fmtJpy(s.totalOutOfPocketJpy)})`).join(' | ')}`);
  for (const f of report.featureRows) {
    out.push(`Feature ${f.feature} [${f.status}]: ¥${fmtJpy(f.grossJpy)} (rework ${f.reworkRatePct.toFixed(1)}%) lines=${f.deliveredLines} jpy/line=${f.jpyPerLine !== null ? f.jpyPerLine.toFixed(1) : '-'} eff/line=${f.effectiveJpyPerLine !== null ? f.effectiveJpyPerLine.toFixed(1) : '-'}`);
  }
  for (const a of report.artifactRows) {
    out.push(`Artifact ${a.artifact}: ¥${fmtJpy(a.totalJpy)} (direct ¥${fmtJpy(a.directJpy)} + consult ¥${fmtJpy(a.consultJpy)}) net=${a.netLines} (+${a.addedLines}/-${a.deletedLines}, churn ${a.churnRatePct.toFixed(1)}%) rework=${a.internalReworkRatePct.toFixed(1)}%`);
  }
  for (const v of report.versionRows) {
    out.push(`Version ${v.version}${v.latestSha ? ` (${v.latestSha})` : ''}: ¥${fmtJpy(v.grossJpy)} (exec=¥${fmtJpy(v.execJpy)} consult=¥${fmtJpy(v.consultJpy)}) runs=${v.runs} accepted=${v.acceptedTasks} lines=${v.deliveredLines} rework=${v.reworkRatePct.toFixed(1)}%`);
  }
  if (report.verifyStepBreakdown.length > 0) {
    out.push(`Verify Steps: ${report.verifyStepBreakdown.slice(0, 5).map((v) => `${v.step}=${formatDurationCompact(v.totalDurationMs)} (${v.sharePct.toFixed(1)}%, ${v.runs}x${v.failures > 0 ? `, ${v.failures}fail` : ''})`).join(' | ')}`);
  }
  const cohorts = report.contextPackCohorts ?? [];
  if (cohorts.length > 0) {
    out.push(`ContextPack A/B: ${cohorts.map((c) => `${c.cohort}=${c.runs}x, ¥${fmtJpy(c.avgJpy)}/run, cache=${c.cacheHitRatePct.toFixed(1)}%, pass1=${c.firstTryPassRatePct !== null ? `${c.firstTryPassRatePct.toFixed(1)}%` : '-'}`).join(' | ')}`);
  }
  return `${out.join('\n')}\n`;
}

export interface OverviewCostTotalsResult {
  totals: {
    grossUsd: number;
    grossJpy: number;
    subscriptionJpy: number;
    paidApiJpy: number;
    reworkRatePct: number;
  };
  bySlug: Map<string, { grossJpy: number; reworkRatePct: number }>;
}

/** Computes overall and per-slug overview cost totals in a single pass without per-commit git numstat or worktree diffs. */
export function computeOverviewCostTotals(
  repoRoot: string,
  opts?: { config?: CrucibleConfig; entries?: readonly LedgerEntry[]; usdToJpy?: number },
): OverviewCostTotalsResult {
  const root = normalizeWinPath(repoRoot), cfg = opts?.config ?? safeLoadCfg(root);
  const usdToJpy = opts?.usdToJpy ?? cfg?.cost?.usdToJpy ?? DEFAULT_USD_TO_JPY;
  const rawEntries = opts?.entries ?? readLedgerEntries(root, cfg);
  const allEntries = rawEntries.some((e) => e.kind === 'usage') ? [...rawEntries, ...backfillLifecycleFromGit(root, rawEntries, cfg)] : rawEntries;
  const { reworkKindById } = classifyRework(allEntries);

  let grossUsd = 0, grossJpy = 0, subscriptionJpy = 0, paidApiJpy = 0, reworkJpy = 0;
  const slugAccum = new Map<string, { grossJpy: number; reworkJpy: number }>();

  for (const e of allEntries) {
    if (e.kind !== 'usage') continue;
    const usd = computeUsageCostUsd(e.model, e.usage, cfg);
    const jpy = usd * usdToJpy;
    const isRework = reworkKindById.has(e.id);
    grossUsd += usd;
    grossJpy += jpy;
    if (e.billing === 'subscription') subscriptionJpy += jpy;
    else paidApiJpy += jpy;
    if (isRework) reworkJpy += jpy;

    let sa = slugAccum.get(e.slug);
    if (!sa) {
      sa = { grossJpy: 0, reworkJpy: 0 };
      slugAccum.set(e.slug, sa);
    }
    sa.grossJpy += jpy;
    if (isRework) sa.reworkJpy += jpy;
  }

  const bySlug = new Map<string, { grossJpy: number; reworkRatePct: number }>();
  for (const [slug, sa] of slugAccum) {
    bySlug.set(slug, {
      grossJpy: sa.grossJpy,
      reworkRatePct: sa.grossJpy > 0 ? (sa.reworkJpy / sa.grossJpy) * 100 : 0,
    });
  }

  return {
    totals: {
      grossUsd,
      grossJpy,
      subscriptionJpy,
      paidApiJpy,
      reworkRatePct: grossJpy > 0 ? (reworkJpy / grossJpy) * 100 : 0,
    },
    bySlug,
  };
}

/** Formats the cumulative cost summary line from precomputed report totals (contains no `LOC`). */
export function formatOverviewCostLineFromTotals(t: OverviewCostTotalsResult['totals']): string {
  return `- **累計開発コスト**: API換算 **\`¥${fmtJpy(t.grossJpy)}\`** (\`USD ${t.grossUsd.toFixed(2)}\`) | サブスク枠消化 \`¥${fmtJpy(t.subscriptionJpy)}\` / 有料API課金 **\`¥${fmtJpy(t.paidApiJpy)}\`** | 手戻り率 \`${t.reworkRatePct.toFixed(1)}%\` → 詳細: \`${RUNTIME_COST_REPORT_REL_PATH}\``;
}
