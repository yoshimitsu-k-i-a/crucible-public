import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertSafeSlug, DEFAULT_CONFIG, DEFAULT_PROJECT_PATHS, resolveSpecRelPath, workOrderSpecPath, globToRegExp, isGovernanceRelPath, isPlainObject, loadConfig, normalizeFindingSeverity, normalizeWinPath, resolveProjectPaths, SAFE_SLUG_PATTERN } from '../../config.js';
import { deprecateKnowledgeCard, saveDiscardPitfallCard } from '../../intelligence/knowledge/knowledge-store.js';
import { runLifecycleMaintenanceHook } from '../../governance/protocol/lifecycle.js';
import { DEFAULT_ONTOLOGY_DIR, loadOntologyCatalog, removeOntologyPlaybookEntry, resolveOntologyConfig, resolveOntologyForPaths, sanitizeOntologyPlaybookEntry } from '../../governance/ontology/ontology-catalog.js';
import { evaluateIntegrationEligibility, evaluateIntegrationEligibilityInTx, getEvaluationBaseline, recordIntegrationOutcomeInTx } from '../../governance/protocol/protocol-ledger.js';
import { renderTrialMarkdown } from '../../observability/telemetry/report-renderer.js';
import { assertWorktreeClean, listDirtyPaths, rebaseOnto, runGit, runGitRaw } from './git-client.js';
import { assertSafeContainedSpecPath, getBranchName, getWorktreePath } from './worktree-paths.js';
export { assertWorktreeClean, listDirtyPaths, runGit, runGitRaw, assertSafeContainedSpecPath, getBranchName, getWorktreePath };
import { getStateDbPath, withStateDb } from '../../infrastructure/database/state-db.js';
import { OVERVIEW_FILE_NAME, readTaskStatus, removeTaskStatus, updateTaskOverview, writeFileAtomic, writeOverviewSnapshot } from '../../infrastructure/database/state-snapshot.js';
import {
  buildGateReceipt,
  buildTaskContract,
  computeVerificationSurfaceHash,
  computeVerifyConfigHash,
  detectCandidateHistoricalGateFailures,
  getStatusGateReceipt,
  matchesGateReceipt,
  resolveExpectedGateStatuses,
  resolveNextGateReceiptStatuses,
  withE2eEvidenceWriteGuardConfig,
} from '../../governance/protocol/task-contract.js';
import type { CrucibleConfig, EvaluatorTrialResult, SeverityLevel, TrialRecord, VerificationResult, VerifyEvidenceReceipt, VerifyStepResult, WorktreeConfig, WriteGuardMode } from '../../types.js';
import {
  classifyFileArtifact, collectWorkspaceConversationUsage, computeUsageCostUsd, DEFAULT_USD_TO_JPY, type LedgerEntry,
  parseDiffNumstatFiles, readLedgerEntries, resolveTaskFeature, stampRuntimeMeta,
  type UsageLedgerEntry, writeLedgerAndReport,
} from '../../observability/cost/usage-cost.js';
import { runWorkspaceBuild, summarizeFailureLine, verifyWorkspace } from '../../verification/evidence/verifier.js';
import { hasFastTierSkippedStep, resolveVerifyWorktreeJudgment } from '../../verification/evidence/verify-judgment.js';
import { assertVisualReviewCurrent } from '../../verification/visual/review-policy.js';
import { computeNormalizedSpecHash, type WriteGuardGovernanceContext } from '../../governance/write-guard/write-guard.js';
import { withRepoLock, withVerifyLock } from './worktree-locks.js';
export { withRepoLock, withVerifyLock };
export { listRegisteredWorktreeSlugs, parseRegisteredWorktreeSlugs } from './worktree-discovery.js';

export const RUNTIME_TRIALS_DIR = '.crucible-runtime/trials';
export const RUNTIME_DISCARDS_DIR = '.crucible-runtime/discards';

export const getTrialPaths = (repoRoot: string, slug: string, config?: Pick<CrucibleConfig, 'paths' | 'loc'>): { jsonPath: string; mdPath: string } => {
  const root = normalizeWinPath(repoRoot), safe = assertSafeSlug(slug), dir = path.join(root, resolveProjectPaths(root, config).trialsDir);
  return { jsonPath: path.join(dir, `${safe}.json`), mdPath: path.join(dir, `${safe}.md`) };
};

function isOntologyDocRelPath(relPath: string, ontologyDir: string): boolean {
  const norm = relPath.replace(/\\/g, '/'), pfx = `${ontologyDir}/`;
  if (!norm.startsWith(pfx) || !norm.endsWith('.md')) return false;
  const cand = norm.slice(pfx.length, -3);
  return !cand.includes('/') && SAFE_SLUG_PATTERN.test(cand);
}

function recordLifecycleOntologyPlaybook(params: {
  repoRoot: string; slug: string; changedFiles: readonly string[]; kind: 'DEAD_END';
  summary: string; config?: CrucibleConfig;
}): boolean {
  try {
    const resolved = resolveOntologyForPaths({
      repoRoot: params.repoRoot, paths: params.changedFiles,
      ...(params.config?.rules ? { config: params.config.rules } : {}),
      ...(params.config?.e2e?.criteria ? { rubricConfig: params.config.e2e.criteria } : {}),
    });
    if (resolved.matchedDocuments.length === 0) return false;
    const primary = [...resolved.matchedDocuments].sort((a, b) =>
      (resolved.matchedPathsByDomain[b.id]?.length ?? 0) - (resolved.matchedPathsByDomain[a.id]?.length ?? 0)
      || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0]!;
    const clean = sanitizeOntologyPlaybookEntry({ kind: params.kind, ref: params.slug, summary: params.summary });
    if (!clean) return false;
    return withStateDb(params.repoRoot, (db) => db.upsertOntologyPlaybookEntry({
      domainId: primary.id,
      kind: clean.kind,
      ref: clean.ref,
      summary: clean.summary,
    }));
  } catch {
    return false;
  }
}

export function isAllowedRootTaskArtifact(relPath: string, slug: string, repoRoot?: string): boolean {
  let cfg: CrucibleConfig | undefined;
  if (repoRoot) { try { cfg = loadConfig(normalizeWinPath(repoRoot)); } catch { /* ignore */ } }
  const paths = repoRoot ? resolveProjectPaths(repoRoot, cfg) : DEFAULT_PROJECT_PATHS;
  const norm = relPath.replace(/\\/g, '/');
  if (norm === `${paths.specsDir}/${slug}.md` || norm === OVERVIEW_FILE_NAME || norm === `${paths.trialsDir}/${slug}.json` || norm === `${paths.trialsDir}/${slug}.md` || norm === paths.usageLedgerRel || norm === paths.costReportRel) return true;
  const ontologyDir = cfg?.rules ? resolveOntologyConfig(cfg.rules).dir : DEFAULT_ONTOLOGY_DIR;
  if (isOntologyDocRelPath(norm, ontologyDir)) return true;
  const specPfx = `${paths.specsDir}/`;
  if (norm.startsWith(specPfx) && norm.endsWith('.md')) {
    const cand = norm.slice(specPfx.length, -3);
    if (!cand.includes('/') && SAFE_SLUG_PATTERN.test(cand)) return true;
  }
  if (repoRoot) {
    const trialPfx = `${paths.trialsDir}/`;
    if (norm.startsWith(trialPfx)) {
      const cand = norm.endsWith('.json') ? norm.slice(trialPfx.length, -5) : norm.endsWith('.md') ? norm.slice(trialPfx.length, -3) : '';
      if (cand && !cand.includes('/') && SAFE_SLUG_PATTERN.test(cand) && fs.existsSync(getWorktreePath(repoRoot, cand))) return true;
    }
  }
  return false;
}

const hasLstat = (p: string): boolean => { try { fs.lstatSync(p); return true; } catch { return false; } };
const linkDir = (target: string, link: string): void => { fs.mkdirSync(path.dirname(link), { recursive: true }); fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir'); };
function detachSymlink(p: string): void { try { if (fs.lstatSync(p).isSymbolicLink()) try { fs.unlinkSync(p); } catch { fs.rmdirSync(p); } } catch { /* absent */ } }

function detachAllSymlinksUnder(dir: string): void {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    let isLink = entry.isSymbolicLink();
    if (!isLink && !entry.isFile()) { try { isLink = fs.lstatSync(full).isSymbolicLink(); } catch { continue; } }
    if (isLink) detachSymlink(full); else if (entry.isDirectory()) detachAllSymlinksUnder(full);
  }
}

export function ensureNodeModulesJunction(repoRoot: string, worktreePath: string): void {
  const srcMods = path.join(normalizeWinPath(repoRoot), 'node_modules'), dstMods = path.join(normalizeWinPath(worktreePath), 'node_modules');
  if (fs.existsSync(srcMods) && !hasLstat(dstMods)) linkDir(srcMods, dstMods);
}

export function applyWorktreeJunctions(repoRoot: string, worktreePath: string, wtCfg?: WorktreeConfig): void {
  const root = normalizeWinPath(repoRoot), wt = normalizeWinPath(worktreePath);
  ensureNodeModulesJunction(root, wt);
  const resolvedCfg = wtCfg ?? loadConfig(root).worktree;
  for (const { link, target } of resolvedCfg?.junctions ?? []) {
    const linkAbs = path.join(wt, link);
    if (hasLstat(linkAbs)) continue;
    const resolved = fs.existsSync(path.join(wt, target)) ? path.join(wt, target) : fs.existsSync(path.join(root, target)) ? path.join(root, target) : null;
    if (resolved) linkDir(resolved, linkAbs);
  }
}

export async function applyWorktreeCopies(
  repoRoot: string,
  worktreePath: string,
  wtCfg?: WorktreeConfig,
  copyEntry?: (srcAbs: string, dstAbs: string) => Promise<void>,
): Promise<void> {
  const root = normalizeWinPath(repoRoot), wt = normalizeWinPath(worktreePath);
  const resolvedCfg = wtCfg ?? loadConfig(root).worktree;
  for (const { from, to } of resolvedCfg?.copyIfMissing ?? []) {
    const srcAbs = path.join(root, from), dstAbs = path.join(wt, to);
    if (!fs.existsSync(srcAbs) || hasLstat(dstAbs)) continue;
    await fs.promises.mkdir(path.dirname(dstAbs), { recursive: true });
    if (copyEntry) await copyEntry(srcAbs, dstAbs);
    else await fs.promises.cp(srcAbs, dstAbs, { recursive: true });
  }
}

export async function removeWorktreeSafely(
  repoRoot: string,
  worktreePath: string,
  options?: { runGitFn?: (cwd: string, args: string[]) => Promise<string> },
): Promise<void> {
  const wt = normalizeWinPath(worktreePath);
  const gitExec = options?.runGitFn ?? runGit;
  let links: string[] = [];
  try { links = loadConfig(repoRoot).worktree?.junctions?.map((j) => j.link) ?? []; } catch { /* ignore */ }
  for (const rel of ['node_modules', ...links]) detachSymlink(path.join(wt, rel));
  detachAllSymlinksUnder(wt);

  let gitRemoveFailed = false;
  try { await gitExec(repoRoot, ['worktree', 'remove', '--force', wt]); } catch { gitRemoveFailed = true; }

  if (hasLstat(wt)) {
    detachSymlink(wt);
    if (hasLstat(wt)) {
      detachAllSymlinksUnder(wt);
      fs.rmSync(wt, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
    await gitExec(repoRoot, ['worktree', 'prune']).catch(() => '');
  } else if (gitRemoveFailed) {
    await gitExec(repoRoot, ['worktree', 'prune']).catch(() => '');
  }
}

export async function cleanupOrphanedWorktreeDirIfSafe(repoRoot: string, slug: string): Promise<boolean> {
  const root = normalizeWinPath(repoRoot);
  const safeSlug = assertSafeSlug(slug);
  const worktreesRoot = path.join(root, '.crucible-runtime', 'worktrees');
  const worktreePath = getWorktreePath(root, safeSlug);

  let st: fs.Stats;
  try { st = fs.lstatSync(worktreePath); } catch { return false; }
  if (!st.isDirectory() || st.isSymbolicLink()) return false;

  const rel = path.relative(worktreesRoot, worktreePath);
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep)) return false;

  const cmp = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
  let realWorktreesCmp: string;
  let realWorktreeCmp: string;
  try {
    realWorktreesCmp = cmp(normalizeWinPath(fs.realpathSync(worktreesRoot)));
    realWorktreeCmp = cmp(normalizeWinPath(fs.realpathSync(worktreePath)));
  } catch {
    return false;
  }
  const rootWithSep = realWorktreesCmp.endsWith(path.sep) ? realWorktreesCmp : `${realWorktreesCmp}${path.sep}`;
  if (realWorktreeCmp === realWorktreesCmp || !realWorktreeCmp.startsWith(rootWithSep)) return false;

  if (hasLstat(path.join(worktreePath, '.git'))) return false;
  if (await runGit(root, ['branch', '--list', getBranchName(safeSlug)])) return false;

  const normForCmp = (p: string): string => cmp(normalizeWinPath(p).replace(/\\/g, '/').replace(/\/+$/, ''));
  const candidates = new Set<string>([normForCmp(worktreePath)]);
  for (const resolveFn of [fs.realpathSync.native, fs.realpathSync]) {
    try { candidates.add(normForCmp(resolveFn(worktreePath))); } catch { /* ignore */ }
  }
  const isListed = (porcelain: string): boolean => {
    for (const rawLine of porcelain.split(/\r?\n/)) {
      if (!rawLine.startsWith('worktree ')) continue;
      const listed = rawLine.slice('worktree '.length).trim();
      if (listed && candidates.has(normForCmp(listed))) return true;
    }
    return false;
  };
  const porcelain = await runGit(root, ['worktree', 'list', '--porcelain']);
  if (isListed(porcelain)) {
    await runGit(root, ['worktree', 'prune']).catch(() => '');
    const rechecked = await runGit(root, ['worktree', 'list', '--porcelain']);
    if (isListed(rechecked)) return false;
  }

  await removeWorktreeSafely(root, worktreePath);
  await runGit(root, ['worktree', 'prune']).catch(() => '');
  return true;
}

export async function resolveDefaultBaseRef(repoRoot: string): Promise<string> {
  try { await runGit(repoRoot, ['rev-parse', '--verify', 'main']); return 'main'; } catch { return runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']); }
}

/** Creates an isolated Git Worktree on branch `crucible/<slug>` for a single Surgeon agent. */
export async function startWorktree(params: {
  repoRoot: string;
  slug: string;
  baseRef?: string;
  initSpec?: boolean;
  config?: Pick<CrucibleConfig, 'paths' | 'loc'> & Partial<Pick<CrucibleConfig, 'worktree'>>;
  copyEntry?: (srcAbs: string, dstAbs: string) => Promise<void>;
}): Promise<{ worktreePath: string; branchName: string; baseRef: string; specPath: string }> {
  const root = normalizeWinPath(params.repoRoot), slug = assertSafeSlug(params.slug);
  const { result, wtCfg } = await withRepoLock(root, async () => {
    const paths = resolveProjectPaths(root, params.config), specRel = resolveSpecRelPath(root, paths, slug);
    const branchName = getBranchName(slug), worktreePath = getWorktreePath(root, slug), baseRef = params.baseRef?.trim() || (await resolveDefaultBaseRef(root));
    if (fs.existsSync(worktreePath)) throw new Error(`Worktree already exists: ${worktreePath}`);
    if (await runGit(root, ['branch', '--list', branchName])) throw new Error(`Branch already exists: ${branchName}`);
    const rootSpec = path.join(root, specRel);
    if (!fs.existsSync(rootSpec) && !params.initSpec) throw new Error(`Specification not found: ${specRel}. Write the spec first or pass --init-spec.`);

    fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
    await runGit(root, ['worktree', 'add', '-b', branchName, worktreePath, baseRef]);
    const resolvedWtCfg = params.config?.worktree ?? loadConfig(root).worktree;
    applyWorktreeJunctions(root, worktreePath, resolvedWtCfg);

    const generated = specRel.startsWith('.crucible-runtime/');
    const wtSpec = path.join(worktreePath, generated ? workOrderSpecPath(worktreePath, slug) : specRel);
    if (fs.existsSync(rootSpec) && !fs.existsSync(wtSpec)) { fs.mkdirSync(path.dirname(wtSpec), { recursive: true }); fs.copyFileSync(rootSpec, wtSpec); }
    else if (params.initSpec && !fs.existsSync(wtSpec)) {
      fs.mkdirSync(path.dirname(wtSpec), { recursive: true });
      fs.writeFileSync(wtSpec, `# Specification: ${slug}\n\n## Goal\n\nDescribe observable behavior and public APIs.\n\n## Acceptance Criteria\n\n- Criterion 1\n`, 'utf8');
    }
    const headSha = await runGit(worktreePath, ['rev-parse', 'HEAD']).catch(() => null);
    const nowIso = new Date().toISOString();
    if (fs.existsSync(wtSpec)) {
      recordSyncedTaskSpecHash(root, slug, fs.readFileSync(wtSpec, 'utf8'), nowIso);
    }
    updateTaskOverview(root, slug, { phase: 'STARTED', baseRef, headSha, verifiedSha: null, verifyPassed: null, verifyAttempts: 0, startedAt: nowIso, updatedAt: nowIso, note: specRel });
    return {
      result: { worktreePath, branchName, baseRef, specPath: specRel },
      wtCfg: resolvedWtCfg,
    };
  });
  await applyWorktreeCopies(root, result.worktreePath, wtCfg, params.copyEntry);
  return result;
}

/** Lists repo-relative paths changed in `worktreePath` (committed since `baseRef` plus dirty/untracked). */
export async function listWorktreeChangedFiles(worktreePath: string, baseRef: string): Promise<string[]> {
  const committed = await runGit(worktreePath, ['-c', 'core.quotepath=false', 'diff', '--no-renames', '--name-only', `${baseRef}...HEAD`]).catch(() => '');
  const dirty = await listDirtyPaths(worktreePath);
  return [...new Set([
    ...committed.split(/\r?\n/).map((l) => l.trim().replace(/\\/g, '/')).filter(Boolean),
    ...dirty.map((p) => p.replace(/\\/g, '/')),
  ])].sort();
}

/** Lists repo-relative paths deleted relative to `baseRef` (both committed and uncommitted). */
export async function listWorktreeDeletedFiles(worktreePath: string, baseRef: string): Promise<string[]> {
  const mergeBase = await runGit(worktreePath, ['merge-base', baseRef, 'HEAD']).catch(() => '');
  const diffTarget = mergeBase || `${baseRef}...HEAD`;
  const deleted = await runGit(worktreePath, ['-c', 'core.quotepath=false', 'diff', '--no-renames', '--name-only', '--diff-filter=D', diffTarget]).catch(() => '');
  return [...new Set(deleted.split(/\r?\n/).map((l) => l.trim().replace(/\\/g, '/')).filter(Boolean))].sort();
}

export function resolveTaskSpecPath(repoRoot: string, worktreePath: string, slug: string, config?: Pick<CrucibleConfig, 'paths' | 'loc'>): string | undefined {
  const root = normalizeWinPath(repoRoot), wt = normalizeWinPath(worktreePath);
  const specRel = resolveSpecRelPath(root, resolveProjectPaths(root, config), slug);
  const rootSpec = path.join(root, specRel);
  if (assertSafeContainedSpecPath(root, rootSpec) === 'ok') return rootSpec;
  const wtSpec = path.join(wt, specRel);
  return assertSafeContainedSpecPath(wt, wtSpec) === 'ok' ? wtSpec : undefined;
}

const syncedSpecCacheKey = (slug: string): string => `synced_spec_hash:${assertSafeSlug(slug)}`;

/** Records the normalized SHA-256 of the task specification synced by Crucible into SQLite outside the worktree. */
export function recordSyncedTaskSpecHash(repoRoot: string, slug: string, specContent: string, now?: string): void {
  try {
    const hash = computeNormalizedSpecHash(specContent);
    withStateDb(normalizeWinPath(repoRoot), (db) => {
      db.setCache(syncedSpecCacheKey(slug), hash, now ?? new Date().toISOString());
    });
  } catch {
    /* fail-safe telemetry/cache */
  }
}

function readSyncedTaskSpecHash(repoRoot: string, slug: string): string | undefined {
  try {
    const root = normalizeWinPath(repoRoot);
    if (!fs.existsSync(getStateDbPath(root))) return undefined;
    const raw = withStateDb(root, (db) => db.getCache(syncedSpecCacheKey(slug)), { readonly: true });
    const trimmed = raw?.trim();
    return trimmed ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

/** Detects whether a non-default-base worktree inherits commits from `defaultBaseRef` (e.g. `main`) absent from `baseRef`. */
export async function detectForeignDefaultBaseAncestry(params: {
  repoRoot: string;
  worktreePath: string;
  baseRef: string;
  defaultBaseRef?: string;
}): Promise<{ detected: boolean; defaultBaseRef: string; foreignCommitSha?: string; foreignFiles?: string[] }> {
  const defaultBaseRef = params.defaultBaseRef?.trim() || (await resolveDefaultBaseRef(params.repoRoot));
  if (params.baseRef === defaultBaseRef) return { detected: false, defaultBaseRef };
  const mbDefault = await runGit(params.worktreePath, ['merge-base', 'HEAD', defaultBaseRef]).catch(() => '');
  if (!mbDefault) return { detected: false, defaultBaseRef };
  const inBaseRef = await runGit(params.worktreePath, ['merge-base', '--is-ancestor', mbDefault, params.baseRef]).then(() => true, () => false);
  if (inBaseRef) return { detected: false, defaultBaseRef };
  const diffRaw = await runGit(params.worktreePath, ['-c', 'core.quotepath=false', 'diff', '--name-only', `${params.baseRef}...${mbDefault}`]).catch(() => '');
  const foreignFiles = [...new Set(diffRaw.split(/\r?\n/).map((l) => l.trim().replace(/\\/g, '/')).filter(Boolean))].slice(0, 8);
  return {
    detected: true,
    defaultBaseRef,
    foreignCommitSha: mbDefault,
    ...(foreignFiles.length > 0 ? { foreignFiles } : {}),
  };
}

export function buildWorktreeGovernanceGuard(
  repoRoot: string,
  worktreePath: string,
  slug: string,
  config?: Pick<CrucibleConfig, 'paths' | 'loc'>,
  opts?: { expectedSpecContent?: string },
): WriteGuardGovernanceContext {
  const root = normalizeWinPath(repoRoot), wt = normalizeWinPath(worktreePath);
  const taskSpecRelPath = resolveSpecRelPath(root, resolveProjectPaths(root, config), slug);
  const rootSpec = path.join(root, taskSpecRelPath), wtSpec = path.join(wt, taskSpecRelPath);
  const rootSpecContent = assertSafeContainedSpecPath(root, rootSpec) === 'ok' ? fs.readFileSync(rootSpec, 'utf8') : undefined;
  const worktreeSpecContent = assertSafeContainedSpecPath(wt, wtSpec) === 'ok' ? fs.readFileSync(wtSpec, 'utf8') : undefined;
  const expectedSpecHash = readSyncedTaskSpecHash(root, slug);
  return {
    taskSpecRelPath,
    ...(rootSpecContent !== undefined ? { rootSpecContent } : {}),
    ...(worktreeSpecContent !== undefined ? { worktreeSpecContent } : {}),
    ...(opts?.expectedSpecContent !== undefined ? { expectedSpecContent: opts.expectedSpecContent } : {}),
    ...(expectedSpecHash ? { expectedSpecHash } : {}),
  };
}

/** Runs deterministic verification on a Worktree and updates task status + `overview.md`. */
export async function verifyWorktreeTask(params: { repoRoot: string; slug: string; config: CrucibleConfig; tier?: 'fast' | 'full'; noWriteGuard?: boolean }): Promise<VerificationResult> {
  const root = normalizeWinPath(params.repoRoot), slug = assertSafeSlug(params.slug), worktreePath = getWorktreePath(root, slug);
  if (!fs.existsSync(worktreePath)) throw new Error(`Worktree not found: ${worktreePath}`);
  const tier = params.tier ?? 'full', prev = readTaskStatus(root, slug);
  const baseRef = prev?.baseRef ?? readTrialRecord(root, slug, params.config)?.baseRef ?? (await resolveDefaultBaseRef(root));
  const [changedFiles, deletedFiles] = await Promise.all([
    listWorktreeChangedFiles(worktreePath, baseRef),
    listWorktreeDeletedFiles(worktreePath, baseRef),
  ]);
  const specPath = resolveTaskSpecPath(root, worktreePath, slug, params.config);
  const governanceGuard = {
    ...buildWorktreeGovernanceGuard(root, worktreePath, slug, params.config),
    ...(deletedFiles.length > 0 ? { deletedFiles } : {}),
  };
  const verifyConfig = withE2eEvidenceWriteGuardConfig(params.config, slug);
  const preRunHeadSha = await runGit(worktreePath, ['rev-parse', 'HEAD']);
  const res = await verifyWorkspace(worktreePath, verifyConfig, { environmentOwner: { root, slug },
    tier,
    changedFiles,
    baseRef,
    ...(specPath ? { specPath } : {}),
    governanceGuard,
    ...(params.noWriteGuard ? { disableWriteGuard: true } : {}),
    ...(tier === 'full'
      ? {
          withStepLock: (lockGroup, fn, lockOpts) => withVerifyLock(root, fn, {
            lockGroup,
            worktreePath,
            ...(lockOpts?.lockScope ? { lockScope: lockOpts.lockScope } : {}),
            ...(lockOpts?.maxConcurrency ?? params.config.verifyLockLimits?.[lockGroup]
              ? { maxConcurrency: lockOpts?.maxConcurrency ?? params.config.verifyLockLimits?.[lockGroup]! }
              : {}),
            timeoutMs: Math.max(params.config.evaluatorTimeoutMs * 2, 300_000),
          }),
        }
      : {}),
  });
  const latestPrev = readTaskStatus(root, slug) ?? prev;
  const headSha = await runGit(worktreePath, ['rev-parse', 'HEAD']);
  const baseSha = await runGit(root, ['rev-parse', baseRef]).catch(() => baseRef);
  const specMarkdown = specPath && fs.existsSync(specPath) ? fs.readFileSync(specPath, 'utf8') : '';
  const { contractHash } = buildTaskContract({ slug, baseRef, specMarkdown, config: params.config });
  const verifyConfigHash = computeVerifyConfigHash(params.config);
  const surfaceHash = computeVerificationSurfaceHash(worktreePath);
  const writeGuardMode: WriteGuardMode = params.config.writeGuard?.mode ?? 'scoped-strict';
  const writeGuardEnabled = !params.noWriteGuard && writeGuardMode !== 'off';
  const dirty = await listDirtyPaths(worktreePath);
  const expectedBinding = { baseSha, candidateSha: headSha, contractHash, verifyConfigHash, surfaceHash };
  const expectedGates = resolveExpectedGateStatuses({ config: params.config, specMarkdown, changedFiles });
  const { e2eStatus, semanticContractStatus } = resolveNextGateReceiptStatuses({
    prevStatus: latestPrev,
    expected: expectedBinding,
    expectedGates,
    allowPassedCarryover: dirty.length === 0 && preRunHeadSha === headSha,
  });
  const gateReceipt = buildGateReceipt({
    baseSha,
    candidateSha: headSha,
    contractHash,
    verifyConfigHash,
    surfaceHash,
    governanceApplied: true,
    writeGuardMode,
    writeGuardEnabled,
    e2eStatus,
    semanticContractStatus,
  });
  const hasGateFailure = e2eStatus === 'failed' || semanticContractStatus === 'failed';
  const effectivePassed = res.passed && !hasGateFailure;
  const annotatedRes: VerificationResult = { ...res, passed: effectivePassed, contractHash, gateReceipt };
  const locNote = res.maxProductionLines > 0 ? `${res.productionLines}/${res.maxProductionLines} LOC` : `${res.productionLines} LOC`;
  const judgment = resolveVerifyWorktreeJudgment({
    prev: latestPrev,
    headSha,
    preRunHeadSha,
    expectedBinding,
    currentResult: annotatedRes,
    rawPassed: res.passed,
    tier,
    noWriteGuard: Boolean(params.noWriteGuard),
    dirtyCount: dirty.length,
    e2eStatus,
    semanticContractStatus,
    locNote,
    summarizeFailureLine,
  });
  updateTaskOverview(root, slug, {
    phase: judgment.phase,
    headSha,
    verifiedSha: judgment.verifiedSha,
    verifyPassed: judgment.verifyPassed,
    verifyAttempts: judgment.verifyAttempts,
    verification: judgment.verification,
    note: judgment.note,
  });
  const paths = resolveProjectPaths(root, params.config);
  const nonGovChangedFiles = changedFiles.filter((f) => !isGovernanceRelPath(f, paths));
  if (judgment.shouldWriteVerifyEvidence) {
    writeVerifyEvidenceReceiptSafe(root, {
      slug,
      commitSha: headSha,
      passed: effectivePassed,
      changedFiles: nonGovChangedFiles,
      steps: judgment.verification.steps,
    });
  }
  await runLifecycleMaintenanceHook({ repoRoot: root, trigger: 'verify', originSlug: slug, config: params.config, withRepoLock, removeWorktreeSafely });
  return annotatedRes;
}

export function writeTrialRecord(repoRoot: string, trial: TrialRecord, minBlockingSeverity: SeverityLevel = 4, _config?: Pick<CrucibleConfig, 'paths' | 'loc'>): void {
  const root = normalizeWinPath(repoRoot);
  const safeSlug = assertSafeSlug(trial.slug);
  const reportMd = renderTrialMarkdown(trial, minBlockingSeverity);
  const payloadJson = JSON.stringify(trial);
  withStateDb(root, (db) => {
    db.upsertTrialRecord({
      slug: safeSlug,
      overallRecommendation: trial.overallRecommendation,
      mergedCommitSha: trial.mergedCommitSha ?? null,
      pendingEvaluators: trial.pendingEvaluators ?? [],
      payloadJson,
      reportMd,
      createdAt: trial.createdAt,
      updatedAt: trial.updatedAt,
    });
  });
  writeFileAtomic(path.join(root, RUNTIME_TRIALS_DIR, `${safeSlug}.md`), reportMd);
}

export function normalizeTrialRecord(trial: TrialRecord): TrialRecord {
  return { ...trial, evaluatorResults: trial.evaluatorResults.map((ev) => ev.audit ? { ...ev, audit: { ...ev.audit, findings: ev.audit.findings.map((f) => ({ ...f, severity: normalizeFindingSeverity(f.severity) })) } } : ev) };
}

function isTrialNewerOrEqual(aIso: string, bIso: string): boolean {
  const aMs = Date.parse(aIso), bMs = Date.parse(bIso);
  if (Number.isFinite(aMs) && Number.isFinite(bMs)) return aMs >= bMs;
  return aIso >= bIso;
}

export function readTrialRecord(repoRoot: string, slug: string, config?: Pick<CrucibleConfig, 'paths' | 'loc'>): TrialRecord | null {
  const root = normalizeWinPath(repoRoot);
  const safeSlug = assertSafeSlug(slug);
  let dbTrial: TrialRecord | null = null;
  if (fs.existsSync(getStateDbPath(root))) {
    try {
      const row = withStateDb(root, (db) => db.getTrialRecord(safeSlug), { readonly: true });
      if (row) dbTrial = normalizeTrialRecord(row.trial);
    } catch { /* fall back to legacy JSON */ }
  }
  const { jsonPath } = getTrialPaths(root, safeSlug, config);
  let fileTrial: TrialRecord | null = null;
  if (fs.existsSync(jsonPath)) {
    try { fileTrial = normalizeTrialRecord(JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as TrialRecord); } catch { /* ignore corrupt legacy JSON */ }
  }
  if (dbTrial && fileTrial) return isTrialNewerOrEqual(dbTrial.updatedAt, fileTrial.updatedAt) ? dbTrial : fileTrial;
  return dbTrial ?? fileTrial;
}

export function readAllTrialRecords(repoRoot: string, config?: Pick<CrucibleConfig, 'paths' | 'loc'>): TrialRecord[] {
  const root = normalizeWinPath(repoRoot);
  const bySlug = new Map<string, TrialRecord>();
  const trialsDir = path.join(root, resolveProjectPaths(root, config).trialsDir);
  if (fs.existsSync(trialsDir)) {
    for (const f of fs.readdirSync(trialsDir).filter((name) => name.endsWith('.json'))) {
      try {
        const parsed = normalizeTrialRecord(JSON.parse(fs.readFileSync(path.join(trialsDir, f), 'utf8')) as TrialRecord);
        if (parsed.slug) bySlug.set(parsed.slug, parsed);
      } catch { /* skip unreadable legacy JSON */ }
    }
  }
  if (fs.existsSync(getStateDbPath(root))) {
    try {
      const rows = withStateDb(root, (db) => db.listTrialRecords(), { readonly: true });
      for (const row of rows) {
        const normalized = normalizeTrialRecord(row.trial);
        const existing = bySlug.get(normalized.slug);
        if (!existing || isTrialNewerOrEqual(normalized.updatedAt, existing.updatedAt)) {
          bySlug.set(normalized.slug, normalized);
        }
      }
    } catch { /* fall back to legacy JSON */ }
  }
  return [...bySlug.values()];
}

export function listPendingTrials(repoRoot: string, config?: Pick<CrucibleConfig, 'paths' | 'loc'>): TrialRecord[] {
  return readAllTrialRecords(repoRoot, config).filter((t) => t.pendingEvaluators.length > 0).sort((a, b) => a.slug.localeCompare(b.slug));
}

async function cleanRootArtifactBeforeMerge(root: string, relPath: string): Promise<void> {
  const abs = path.join(root, relPath);
  if (!fs.existsSync(abs)) return;
  const tracked = await runGit(root, ['ls-files', '--error-unmatch', relPath]).then(() => true, () => false);
  if (tracked) await runGit(root, ['checkout', '--', relPath]); else fs.unlinkSync(abs);
}

async function assertRootReadyForTaskOp(root: string, slug: string, baseRef: string, op: string): Promise<string[]> {
  const currentBranch = await runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (currentBranch !== baseRef) throw new Error(`Main repo must be on "${baseRef}" (currently "${currentBranch}") before ${op}.`);
  const rootDirty = await listDirtyPaths(root);
  const unrelated = rootDirty.filter((p) => !isAllowedRootTaskArtifact(p, slug, root));
  if (unrelated.length > 0) throw new Error(`Main repo has unrelated uncommitted changes before ${op}: ${unrelated.join(', ')}`);
  return rootDirty;
}



function buildGovernanceDiffArgs(paths: ReturnType<typeof resolveProjectPaths>): string[] {
  return [
    '--', '.', `:(exclude)${OVERVIEW_FILE_NAME}`, `:(exclude)${paths.specsDir}`, `:(exclude)${paths.trialsDir}`,
    `:(exclude)${paths.discardsDir}`, `:(exclude)${paths.usageLedgerRel}`, `:(exclude)${paths.costReportRel}`,
  ];
}

async function canReuseBlindAfterRebase(
  root: string, worktreePath: string, trial: TrialRecord, baseSha: string, headSha: string, config?: Pick<CrucibleConfig, 'paths' | 'loc'>,
): Promise<boolean> {
  if (trial.visualReview) return false;
  const paths = resolveProjectPaths(root, config);
  const govDiffArgs = buildGovernanceDiffArgs(paths);
  const baseRaw = await runGit(root, ['-c', 'core.quotepath=false', 'diff', '--name-only', `${trial.baseCommitSha}..${baseSha}`]).catch(() => null);
  const candRaw = await runGit(worktreePath, ['-c', 'core.quotepath=false', 'diff', '--name-only', `${baseSha}..${headSha}`]).catch(() => null);
  if (baseRaw === null || candRaw === null) return false;
  const baseFiles = new Set(baseRaw.split(/\r?\n/).map((l) => l.trim().replace(/\\/g, '/')).filter((p) => p && !isGovernanceRelPath(p, paths)));
  const candFiles = candRaw.split(/\r?\n/).map((l) => l.trim().replace(/\\/g, '/')).filter((p) => p && !isGovernanceRelPath(p, paths));
  if (trial.noChange?.files.some(file => baseFiles.has(file))) return false;
  if (candFiles.length === 0 || candFiles.some((f) => baseFiles.has(f))) return false;
  const oldDiff = await runGitRaw(root, ['diff', '--no-color', '-M70%', `${trial.baseCommitSha}..${trial.candidateCommitSha}`, ...govDiffArgs]).catch(() => null);
  const newDiff = await runGitRaw(worktreePath, ['diff', '--no-color', '-M70%', `${baseSha}..${headSha}`, ...govDiffArgs]).catch(() => null);
  return Boolean(oldDiff && newDiff && oldDiff === newDiff);
}

const FAST_VERIFY_HOTSPOT_FILES = new Set([
  'src/types.ts',
  'src/config.ts',
  'src/state-db.ts',
  'src/infrastructure/database/state-db.ts',
  'src/state-snapshot.ts',
  'src/infrastructure/database/state-snapshot.ts',
  'src/worktree.ts',
  'src/execution/worktree/worktree.ts',
  'src/verifier.ts',
  'src/verification/evidence/verifier.ts',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'tsconfig.test.json',
  'vscode-extension/tsconfig.json',
  'vscode-extension/package.json',
  'vitest.config.ts',
  'crucible.config.json',
  'scripts/run-tests.mjs',
]);

/** Returns true when a rebased worktree can safely run `tier: 'fast'` verify because base and candidate changes are disjoint. */
export async function canUseFastVerifyAfterDisjointRebase(params: {
  root: string;
  worktreePath: string;
  mergeBase: string;
  baseSha: string;
  preRebaseHeadSha: string;
  headSha: string;
  preRebaseVerified: boolean;
  config: Pick<CrucibleConfig, 'allowDisjointRebaseFastVerify' | 'verifyCommands' | 'paths' | 'loc'>;
}): Promise<boolean> {
  if (params.config.allowDisjointRebaseFastVerify !== true || params.preRebaseVerified !== true) return false;
  const fullCommands = params.config.verifyCommands?.filter((c) => c.tier === 'full') ?? [];
  if (fullCommands.length === 0) return false;

  const paths = resolveProjectPaths(params.root, params.config);
  const govDiffArgs = buildGovernanceDiffArgs(paths);
  const [baseRaw, candRaw] = await Promise.all([
    runGit(params.root, ['-c', 'core.quotepath=false', 'diff', '--no-renames', '--name-only', `${params.mergeBase}..${params.baseSha}`]).catch(() => null),
    runGit(params.worktreePath, ['-c', 'core.quotepath=false', 'diff', '--no-renames', '--name-only', `${params.baseSha}..${params.headSha}`]).catch(() => null),
  ]);
  if (baseRaw === null || candRaw === null) return false;
  const baseFiles = new Set(baseRaw.split(/\r?\n/).map((l) => l.trim().replace(/\\/g, '/')).filter((p) => p && !isGovernanceRelPath(p, paths)));
  const candFiles = candRaw.split(/\r?\n/).map((l) => l.trim().replace(/\\/g, '/')).filter((p) => p && !isGovernanceRelPath(p, paths));
  if (candFiles.length === 0 || candFiles.some((f) => baseFiles.has(f))) return false;
  for (const f of baseFiles) if (FAST_VERIFY_HOTSPOT_FILES.has(f)) return false;
  for (const f of candFiles) if (FAST_VERIFY_HOTSPOT_FILES.has(f)) return false;

  const [oldDiff, newDiff] = await Promise.all([
    runGitRaw(params.root, ['diff', '--no-color', '-M70%', `${params.mergeBase}..${params.preRebaseHeadSha}`, ...govDiffArgs]).catch(() => null),
    runGitRaw(params.worktreePath, ['diff', '--no-color', '-M70%', `${params.baseSha}..${params.headSha}`, ...govDiffArgs]).catch(() => null),
  ]);
  if (!oldDiff || !newDiff || oldDiff !== newDiff) return false;

  for (const cmd of fullCommands) {
    if (!cmd.whenChanged?.length) continue;
    const matchers = cmd.whenChanged.map((g) => globToRegExp(g));
    const baseMatches = baseFiles.size > 0 && matchers.some((re) => [...baseFiles].some((f) => re.test(f)));
    const candMatches = matchers.some((re) => candFiles.some((f) => re.test(f)));
    if (baseMatches && candMatches) return false;
  }
  return true;
}

function mergePreRebaseFullVerifySteps(
  postSteps: readonly VerifyStepResult[],
  preSteps?: readonly VerifyStepResult[],
): VerifyStepResult[] {
  const passedPreByStep = new Map<string, VerifyStepResult>();
  for (const s of preSteps ?? []) {
    if (s.passed === true && !s.skipped) passedPreByStep.set(s.step, s);
  }
  return postSteps.map((s) =>
    s.skipped === true && s.detail === 'skipped (tier=full)' ? (passedPreByStep.get(s.step) ?? s) : s,
  );
}

const resolveTaskSyncCutoffMs = (startedAt?: string): number => {
  const parsed = startedAt ? Date.parse(startedAt) : NaN;
  return Number.isFinite(parsed) ? parsed - 5 * 60_000 : Date.now() - 24 * 3_600_000;
};

function collectTaskSyncedUsage(params: {
  repoRoot: string; slug: string; startedAt?: string; existingEntries: readonly LedgerEntry[];
  config?: CrucibleConfig; brainDir?: string; env?: NodeJS.ProcessEnv; crucibleVersion?: string; crucibleSha?: string;
}): LedgerEntry[] {
  try {
    return collectWorkspaceConversationUsage({
      repoRoot: params.repoRoot,
      cutoffMs: resolveTaskSyncCutoffMs(params.startedAt),
      existingEntries: params.existingEntries,
      persistCache: true,
      ...(params.config ? { config: params.config } : {}),
      ...(params.brainDir !== undefined ? { brainDir: params.brainDir } : {}),
      ...(params.env ? { env: params.env } : {}),
      ...(params.crucibleVersion ? { crucibleVersion: params.crucibleVersion } : {}),
      ...(params.crucibleSha ? { crucibleSha: params.crucibleSha } : {}),
      slugFilter: (cls) => cls.slug === params.slug || cls.role === 'plan',
    }).entries;
  } catch {
    return [];
  }
}

function getVerifyEvidencePath(repoRoot: string, slug: string): string {
  return path.join(repoRoot, '.crucible-runtime', 'verify-evidence', `${assertSafeSlug(slug)}.json`);
}

function toCompactVerifySteps(
  steps: ReadonlyArray<{ step: string; passed: boolean; durationMs: number; skipped?: boolean }>,
): VerifyEvidenceReceipt['steps'] {
  return steps.map((s) => ({
    step: s.step,
    passed: s.passed,
    durationMs: Number.isFinite(s.durationMs) && s.durationMs >= 0 ? Math.round(s.durationMs) : 0,
    ...(s.skipped === true ? { skipped: true } : {}),
  }));
}

function readExistingVerifyEvidenceSteps(repoRoot: string, slug: string): VerifyEvidenceReceipt['steps'] | undefined {
  try {
    const filePath = getVerifyEvidencePath(repoRoot, slug);
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return undefined;
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!isPlainObject(parsed) || parsed['schemaVersion'] !== 'crucible-verify-evidence-v1') return undefined;
    if (!Array.isArray(parsed['steps'])) return undefined;
    const out: VerifyEvidenceReceipt['steps'] = [];
    for (const item of parsed['steps']) {
      if (!isPlainObject(item)) return undefined;
      if (typeof item['step'] !== 'string' || typeof item['passed'] !== 'boolean' || typeof item['durationMs'] !== 'number') return undefined;
      if (item['skipped'] !== undefined && typeof item['skipped'] !== 'boolean') return undefined;
      out.push({
        step: item['step'],
        passed: item['passed'],
        durationMs: Number.isFinite(item['durationMs']) && item['durationMs'] >= 0 ? Math.round(item['durationMs']) : 0,
        ...(item['skipped'] === true ? { skipped: true } : {}),
      });
    }
    return out;
  } catch {
    return undefined;
  }
}

function writeVerifyEvidenceReceiptSafe(
  repoRoot: string,
  input: {
    slug: string;
    commitSha: string | null;
    passed: boolean;
    accepted?: boolean;
    mergeVerification?: VerifyEvidenceReceipt['mergeVerification'];
    changedFiles: readonly string[];
    steps: ReadonlyArray<{ step: string; passed: boolean; durationMs: number; skipped?: boolean }>;
  },
): void {
  try {
    const normalizedFiles = [...new Set(
      input.changedFiles
        .map((f) => f.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, ''))
        .filter(Boolean),
    )].sort();
    const receipt: VerifyEvidenceReceipt = {
      schemaVersion: 'crucible-verify-evidence-v1',
      slug: assertSafeSlug(input.slug),
      timestamp: new Date().toISOString(),
      commitSha: input.commitSha?.trim() || null,
      passed: input.passed,
      ...(input.accepted ? { accepted: true } : {}),
      ...(input.mergeVerification ? { mergeVerification: input.mergeVerification } : {}),
      changedFiles: normalizedFiles,
      steps: toCompactVerifySteps(input.steps),
    };
    writeFileAtomic(getVerifyEvidencePath(repoRoot, input.slug), `${JSON.stringify(receipt, null, 2)}\n`);
  } catch {
    /* fail-safe: verify receipt write errors must never fail verify or accept */
  }
}

function syncVibeQueueAfterWorktreeOp(
  repoRoot: string,
  slug: string,
  op: { kind: 'accept' } | { kind: 'discard'; reason: string },
): void {
  const queuePath = path.join(repoRoot, '.crucible-runtime', 'vibe-queue.json');
  if (!fs.existsSync(queuePath)) return;
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(queuePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const rawTasks = (parsed as Record<string, unknown>)['tasks'];
    if (!Array.isArray(rawTasks)) return;

    const nowIso = new Date().toISOString();
    let changed = false;
    for (const item of rawTasks) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const task = item as Record<string, unknown>;
      if (task['slug'] !== slug) continue;
      delete task['lane'];
      delete task['blockedReason'];
      delete task['acceptError'];
      if (op.kind === 'accept') {
        task['status'] = 'done';
        task['verifyPassed'] = true;
        task['acceptStatus'] = 'accepted';
        delete task['error'];
      } else {
        const collapsed = op.reason.replace(/\s+/g, ' ').trim();
        task['status'] = 'cancelled';
        delete task['acceptStatus'];
        task['error'] = collapsed ? `Discarded: ${collapsed.slice(0, 200)}` : 'Discarded';
      }
      task['updatedAt'] = nowIso;
      changed = true;
    }
    if (changed) {
      writeFileAtomic(queuePath, `${JSON.stringify(parsed, null, 2)}\n`);
    }
  } catch {
    /* fail-safe: missing/malformed vibe-queue.json must never fail accept/discard */
  }
}

export const CHAT_SESSION_ENV_VAR = 'CRUCIBLE_CHAT_SESSION_ID';
const TASK_OWNERS_SCHEMA_VERSION = 'crucible-task-owners-v1';
const SAFE_CHAT_SESSION_ID_RE = /^[A-Za-z0-9_-]+$/;

function chatSessionsDir(repoRoot: string): string {
  return path.join(normalizeWinPath(repoRoot), '.crucible-runtime', 'chat-sessions');
}

function taskOwnersFilePath(repoRoot: string): string {
  return path.join(chatSessionsDir(repoRoot), 'task-owners.json');
}

function normalizeTaskOwnerSlug(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return SAFE_SLUG_PATTERN.test(trimmed) ? trimmed : undefined;
}

function normalizeOwnedSlugList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const slug = normalizeTaskOwnerSlug(item);
    if (slug && !seen.has(slug)) {
      seen.add(slug);
      out.push(slug);
    }
  }
  return out;
}

/** Reads the active owner record for `slug` from `.crucible-runtime/chat-sessions/task-owners.json`. */
export function readActiveTaskOwner(repoRoot: string, slug: string): { slug: string; sessionId: string; state: 'active' } | null {
  const safeSlug = assertSafeSlug(slug);
  const ownersPath = taskOwnersFilePath(repoRoot);
  if (!fs.existsSync(ownersPath)) return null;
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(ownersPath, 'utf8'));
    if (!isPlainObject(parsed) || parsed['schemaVersion'] !== TASK_OWNERS_SCHEMA_VERSION || !isPlainObject(parsed['owners'])) {
      return null;
    }
    const rec = parsed['owners'][safeSlug];
    if (!isPlainObject(rec) || rec['state'] !== 'active') return null;
    const sessionId = typeof rec['sessionId'] === 'string' ? rec['sessionId'].trim() : '';
    if (!SAFE_CHAT_SESSION_ID_RE.test(sessionId)) return null;
    return { slug: safeSlug, sessionId, state: 'active' };
  } catch {
    return null;
  }
}

/** Fails closed when `CRUCIBLE_CHAT_SESSION_ID` targets a task actively owned by a different chat session. */
export function assertChatSessionTaskAccess(params: {
  repoRoot: string;
  slug: string;
  command: string;
  env?: NodeJS.ProcessEnv | undefined;
}): void {
  const callerSessionId = (params.env ?? process.env)[CHAT_SESSION_ENV_VAR]?.trim() ?? '';
  if (!callerSessionId) return;
  const safeSlug = assertSafeSlug(params.slug);
  const owner = readActiveTaskOwner(params.repoRoot, safeSlug);
  if (owner && owner.sessionId !== callerSessionId) {
    throw new Error(
      `Session scope violation: task "${safeSlug}" is owned by chat session "${owner.sessionId}", not "${callerSessionId}". Switch to session "${owner.sessionId}" or adopt ownership in Consultation Chat before running "crucible ${params.command} ${safeSlug}".`,
    );
  }
}

function syncChatSessionOwnershipFile(
  chatDir: string,
  sessionId: string,
  slug: string,
  mode: 'claim' | 'release',
  nowIso: string,
): void {
  try {
    const sessPath = path.join(chatDir, `${sessionId}.json`);
    if (!fs.existsSync(sessPath)) return;
    const parsedSess: unknown = JSON.parse(fs.readFileSync(sessPath, 'utf8'));
    if (!isPlainObject(parsedSess) || parsedSess['id'] !== sessionId) return;

    const prevOwned = normalizeOwnedSlugList(parsedSess['ownedSlugs']);
    const prevActive = normalizeTaskOwnerSlug(parsedSess['activeSlug']) ?? normalizeTaskOwnerSlug(parsedSess['slug']);
    let nextOwned: string[];
    let nextActive: string | undefined;

    if (mode === 'claim') {
      nextOwned = [...prevOwned];
      if (prevActive && !nextOwned.includes(prevActive)) nextOwned.push(prevActive);
      if (!nextOwned.includes(slug)) nextOwned.push(slug);
      nextActive = slug;
    } else {
      const hadSlug = prevOwned.includes(slug) || prevActive === slug;
      if (!hadSlug) return;
      nextOwned = prevOwned.filter((s) => s !== slug);
      nextActive = prevActive === slug ? nextOwned.at(-1) : prevActive;
    }

    const applyOwnershipFields = (target: Record<string, unknown>): void => {
      if (nextOwned.length > 0) target['ownedSlugs'] = nextOwned;
      else delete target['ownedSlugs'];
      if (nextActive) {
        target['activeSlug'] = nextActive;
        target['slug'] = nextActive;
      } else {
        delete target['activeSlug'];
        delete target['slug'];
      }
      target['updatedAt'] = nowIso;
    };

    applyOwnershipFields(parsedSess);
    writeFileAtomic(sessPath, `${JSON.stringify(parsedSess, null, 2)}\n`);

    const idxPath = path.join(chatDir, 'index.json');
    if (!fs.existsSync(idxPath)) return;
    const parsedIdx: unknown = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
    if (!isPlainObject(parsedIdx) || !Array.isArray(parsedIdx['sessions'])) return;
    let idxChanged = false;
    for (const entry of parsedIdx['sessions']) {
      if (isPlainObject(entry) && entry['id'] === sessionId) {
        applyOwnershipFields(entry);
        idxChanged = true;
        break;
      }
    }
    if (idxChanged) {
      writeFileAtomic(idxPath, `${JSON.stringify(parsedIdx, null, 2)}\n`);
    }
  } catch {
    /* fail-safe: session file sync errors must never fail CLI worktree operations */
  }
}

/** Auto-claims an unowned or closed task for the calling chat session when running in a chat-enabled workspace. */
export function claimTaskOwnerIfChatWorkspace(params: {
  repoRoot: string;
  slug: string;
  env?: NodeJS.ProcessEnv | undefined;
}): void {
  const callerSessionId = (params.env ?? process.env)[CHAT_SESSION_ENV_VAR]?.trim() ?? '';
  if (!SAFE_CHAT_SESSION_ID_RE.test(callerSessionId)) return;
  const safeSlug = assertSafeSlug(params.slug);
  const chatDir = chatSessionsDir(params.repoRoot);
  try {
    if (!fs.existsSync(chatDir) || !fs.statSync(chatDir).isDirectory()) return;
    const ownersPath = path.join(chatDir, 'task-owners.json');
    let owners: Record<string, unknown> = {};
    if (fs.existsSync(ownersPath)) {
      const parsed: unknown = JSON.parse(fs.readFileSync(ownersPath, 'utf8'));
      if (!isPlainObject(parsed) || parsed['schemaVersion'] !== TASK_OWNERS_SCHEMA_VERSION || !isPlainObject(parsed['owners'])) {
        return;
      }
      owners = { ...parsed['owners'] };
    }
    const existing = owners[safeSlug];
    if (
      isPlainObject(existing) &&
      existing['state'] === 'active' &&
      typeof existing['sessionId'] === 'string' &&
      SAFE_CHAT_SESSION_ID_RE.test(existing['sessionId'].trim())
    ) {
      return;
    }
    const nowIso = new Date().toISOString();
    owners[safeSlug] = {
      slug: safeSlug,
      sessionId: callerSessionId,
      state: 'active',
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    writeFileAtomic(ownersPath, `${JSON.stringify({ schemaVersion: TASK_OWNERS_SCHEMA_VERSION, owners }, null, 2)}\n`);
    syncChatSessionOwnershipFile(chatDir, callerSessionId, safeSlug, 'claim', nowIso);
  } catch {
    /* fail-safe: corrupt/transient task-owners I/O must never crash CLI commands */
  }
}

function syncTaskOwnersAfterWorktreeOp(repoRoot: string, slug: string, reason: 'accepted' | 'discarded'): void {
  const ownersPath = taskOwnersFilePath(repoRoot);
  if (!fs.existsSync(ownersPath)) return;
  try {
    const safeSlug = assertSafeSlug(slug);
    const parsed: unknown = JSON.parse(fs.readFileSync(ownersPath, 'utf8'));
    if (!isPlainObject(parsed) || parsed['schemaVersion'] !== TASK_OWNERS_SCHEMA_VERSION || !isPlainObject(parsed['owners'])) {
      return;
    }
    const owners = { ...parsed['owners'] };
    const rec = owners[safeSlug];
    if (!isPlainObject(rec) || rec['state'] !== 'active') return;
    const nowIso = new Date().toISOString();
    owners[safeSlug] = {
      ...rec,
      slug: safeSlug,
      state: 'closed',
      closedReason: reason,
      updatedAt: nowIso,
    };
    writeFileAtomic(ownersPath, `${JSON.stringify({ schemaVersion: TASK_OWNERS_SCHEMA_VERSION, owners }, null, 2)}\n`);
    const ownerSessionId = typeof rec['sessionId'] === 'string' ? rec['sessionId'].trim() : '';
    if (SAFE_CHAT_SESSION_ID_RE.test(ownerSessionId)) {
      syncChatSessionOwnershipFile(chatSessionsDir(repoRoot), ownerSessionId, safeSlug, 'release', nowIso);
    }
  } catch {
    /* fail-safe: task-owners.json sync errors must never fail accept/discard */
  }
}

/** Validates that a blind trial has complete, non-degraded required evidence before merging. */
export function assertTrialAcceptableForMerge(
  trial: TrialRecord,
  config: Pick<CrucibleConfig, 'evaluators'>,
  slug: string,
  trialsDir: string,
  allowPrune = false,
): void {
  if (trial.quickOnly === true) {
    throw new Error(`Trial "${slug}" is triage-only and cannot be accepted. Run full 'crucible blind ${slug}' before accept.`);
  }
  const hasVisualUnavailable =
    trial.visualEvaluationStatus === 'unavailable' ||
    trial.evaluatorResults.some((r) => r.status === 'UNAVAILABLE' || r.visualEvaluationStatus === 'unavailable');
  if (hasVisualUnavailable) {
    throw new Error(`Trial "${slug}" has unavailable visual evaluation and cannot be accepted. Re-run 'crucible blind ${slug}' with an image-capable evaluator.`);
  }
  const resultById = new Map(trial.evaluatorResults.map((r) => [r.evaluatorId, r]));
  const missingRequired = config.evaluators.filter((e) => e.required).filter((e) => resultById.get(e.id)?.status !== 'COMPLETED').map((e) => e.id);
  if (missingRequired.length > 0) {
    throw new Error(`Trial "${slug}" is missing completed required evaluator(s): ${missingRequired.join(', ')}. Re-run 'crucible blind ${slug}'.`);
  }
  if (trial.requiredDiffTruncated === true) {
    throw new Error(`Trial "${slug}" had required changed-file diffs truncated from the audit bundle and cannot be accepted. Raise maxBundleBytes or tune auditExcludeGlobs and re-run 'crucible blind ${slug}'.`);
  }
  const isValidBlackbox = (r: EvaluatorTrialResult): boolean =>
    Boolean(r.blackbox?.outcome && r.blackbox.outcome.compiled && r.blackbox.outcome.executed && (r.blackbox.outcome.passedTests + r.blackbox.outcome.failedTests) > 0);
  const completed = trial.evaluatorResults.filter((r) => r.status === 'COMPLETED');
  const hasBoundVisuals = Boolean(trial.visualAttachmentIds?.length);
  const expectedVisualHash = trial.visualAttachmentsHash?.trim() ?? '';
  if (
    hasBoundVisuals &&
    (trial.visualEvaluationStatus !== 'evaluated' ||
      completed.some(
        (r) =>
          r.visualEvaluationStatus !== 'evaluated' ||
          (Boolean(expectedVisualHash) && r.visualAttachmentsHash !== expectedVisualHash),
      ))
  ) {
    throw new Error(`Trial "${slug}" lacks complete visual evaluation for the current bound WorkOrder attachments. Re-run 'crucible blind ${slug}'.`);
  }
  const blackboxExpected = !trial.blackboxDegraded && (trial.mode === 'blackbox' || trial.mode === 'both');
  const blackboxRan = blackboxExpected || completed.some((r) => r.blackbox !== null);
  const requiredIdSet = new Set(config.evaluators.filter((e) => e.required).map((e) => e.id));
  if (blackboxExpected && (!completed.some(isValidBlackbox) || completed.filter((r) => r.required || requiredIdSet.has(r.evaluatorId)).some((r) => !isValidBlackbox(r)))) {
    throw new Error(`Trial "${slug}" lacks valid executed black-box test evidence for mode="${trial.mode}". Re-run 'crucible blind ${slug}'.`);
  }
  const allowPruneOk = allowPrune && trial.overallRecommendation === 'SIMPLIFY' && trial.deterministicPassed &&
    trial.evaluatorResults.every((r) => r.status !== 'ERROR' && r.status !== 'UNAVAILABLE') && completed.length > 0 &&
    trial.evaluatorResults.every((r) => !(r.blackbox?.outcome.compiled && r.blackbox.outcome.failedTests > 0)) &&
    (!blackboxRan || (completed.some(isValidBlackbox) && completed.every((r) => (r.blackbox === null ? !blackboxExpected : isValidBlackbox(r)))));
  if (!trial.canMerge && !allowPruneOk) {
    throw new Error(`Trial "${slug}" is blocked (recommendation=${trial.overallRecommendation}). Inspect ${trialsDir}/${slug}.md or discard.`);
  }
}

/** Computes the repo.lock wait timeout for `acceptWorktree` based on `evaluatorTimeoutMs`. */
export function computeAcceptRepoLockTimeoutMs(evaluatorTimeoutMs: number): number {
  return Math.max(evaluatorTimeoutMs * 2, 600_000);
}

/** Merges a verified Worktree branch (routine or blind-escalated) into base and updates `overview.md`. */
export async function acceptWorktree(params: { repoRoot: string; slug: string; allowPrune?: boolean; reuseReview?: boolean; expectedSha?: string; repoLockTimeoutMs?: number; brainDir?: string; env?: NodeJS.ProcessEnv; crucibleVersion?: string; crucibleSha?: string }): Promise<{ mergedCommitSha: string; pendingEvaluators: string[]; rootBuildRan?: boolean }> {
  const root = normalizeWinPath(params.repoRoot), slug = assertSafeSlug(params.slug);
  let normalizedExpectedSha: string | undefined;
  if (params.expectedSha !== undefined) {
    normalizedExpectedSha = params.expectedSha.trim().toLowerCase();
    if (!/^[0-9a-f]{7,40}$/.test(normalizedExpectedSha)) {
      throw new Error(`Invalid expectedSha "${params.expectedSha}". Expected a 7-40 character hexadecimal commit SHA.`);
    }
  }
  let initialEvaluatorTimeoutMs = DEFAULT_CONFIG.evaluatorTimeoutMs;
  if (params.repoLockTimeoutMs === undefined) {
    try { initialEvaluatorTimeoutMs = loadConfig(root, params.env).evaluatorTimeoutMs; } catch { /* fallback to default */ }
  }
  const repoLockTimeoutMs = params.repoLockTimeoutMs ?? computeAcceptRepoLockTimeoutMs(initialEvaluatorTimeoutMs);
  let acceptedConfig: CrucibleConfig | undefined;
  const acceptResult = await withRepoLock(root, async () => {
    const worktreePath = getWorktreePath(root, slug);
    if (!fs.existsSync(worktreePath)) throw new Error(`Worktree not found: ${worktreePath}`);

    const config = loadConfig(root, params.env), paths = resolveProjectPaths(root, config);
    acceptedConfig = config;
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
    let headSha = await assertWorktreeClean(worktreePath, slug);
    if (normalizedExpectedSha) {
      const normalizedHead = headSha.trim().toLowerCase();
      if (!normalizedHead.startsWith(normalizedExpectedSha)) {
        throw new Error(`Refusing to accept "${slug}": worktree HEAD (${normalizedHead.slice(0, 12)}) does not match expected inspected SHA (${normalizedExpectedSha}).`);
      }
    }
    const branchName = getBranchName(slug);
    const assertBranchRefMatchesHead = async (expectedSha: string): Promise<void> => {
      const branchSha = await runGit(root, ['rev-parse', `refs/heads/${branchName}`]);
      if (branchSha !== expectedSha) {
        throw new Error(`Branch ref "refs/heads/${branchName}" (${branchSha.slice(0, 7)}) diverged from worktree HEAD (${expectedSha.slice(0, 7)}).`);
      }
    };
    const wtBranch = await runGit(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (wtBranch !== branchName) {
      throw new Error(`Worktree "${slug}" must be on branch "${branchName}" (currently "${wtBranch}").`);
    }
    await assertBranchRefMatchesHead(headSha);

    const preRebaseHeadSha = headSha;
    const status = readTaskStatus(root, slug);
    let latestVerifySteps = status?.verification?.steps;
    let trial = readTrialRecord(root, slug, config);
    const baseRef = trial?.baseRef ?? status?.baseRef ?? (await resolveDefaultBaseRef(root));
    const rootDirty = await assertRootReadyForTaskOp(root, slug, baseRef, 'accept');

    const specRel = resolveSpecRelPath(root, paths, slug), rootSpecAbs = path.join(root, specRel);
    const needsSpecClean = rootDirty.includes(specRel) && fs.existsSync(rootSpecAbs);
    let cleanRootSpec = false, commitUntrackedRootSpec = false;
    if (needsSpecClean) {
      const branchSpec = await runGitRaw(root, ['show', `${branchName}:${specRel}`]).catch(() => null);
      if (branchSpec === null) {
        const trackedOnRoot = await runGit(root, ['ls-files', '--error-unmatch', specRel]).then(() => true, () => false);
        if (trackedOnRoot) throw new Error(`Refusing to overwrite modified ${specRel} on ${baseRef} during accept.`);
        commitUntrackedRootSpec = true;
      } else if (fs.readFileSync(rootSpecAbs, 'utf8').replace(/\r\n/g, '\n').trimEnd() !== branchSpec.replace(/\r\n/g, '\n').trimEnd()) {
        throw new Error(`Refusing to overwrite modified ${specRel} on ${baseRef} during accept.`);
      } else {
        cleanRootSpec = true;
      }
    }

    if (trial) {
      if (headSha !== trial.candidateCommitSha) throw new Error(`Worktree HEAD (${headSha.slice(0, 7)}) changed after last blind run (${trial.candidateCommitSha.slice(0, 7)}). Re-run 'crucible blind ${slug}'.`);
      assertTrialAcceptableForMerge(trial, config, slug, paths.trialsDir, Boolean(params.allowPrune));
    } else if (status?.phase === 'REVIEW_ACTION_NEEDED' || status?.phase === 'REVIEW_RUNNING') {
      throw new Error(`Refusing to merge "${slug}": task status is "${status.phase}" but the review trial record is missing. Re-run 'crucible review ${slug}' before merging.`);
    }

    const managedWoBaseline = (() => {
      try { return getEvaluationBaseline(root, slug, config); } catch { return null; }
    })();
    if (managedWoBaseline) {
      const preCheckChangedFiles = await listWorktreeChangedFiles(worktreePath, baseRef).catch(() => [] as string[]);
      const eligibility = evaluateIntegrationEligibility(root, {
        workOrderId: slug,
        candidateSha: headSha,
        changedFiles: preCheckChangedFiles,
        targetBranch: baseRef,
        minBlockingSeverity: config.minBlockingSeverity,
      });
      if (!eligibility.eligible) {
        throw new Error(`Refusing to merge managed WorkOrder "${slug}" (${eligibility.status}): ${eligibility.reasons.join('; ')}`);
      }
    }

    const baseSha = await runGit(root, ['rev-parse', baseRef]), mergeBase = await runGit(worktreePath, ['merge-base', baseRef, 'HEAD']);
    const specPath = resolveTaskSpecPath(root, worktreePath, slug, config);
    const statusReceipt = getStatusGateReceipt(status);
    let mergeVerification: NonNullable<VerifyEvidenceReceipt['mergeVerification']>;
    const complete = status?.verifyPassed === true && !hasFastTierSkippedStep(status.verification?.steps);
    const historicalFailures = detectCandidateHistoricalGateFailures(status, headSha);
    if (historicalFailures.e2eFailed) {
      throw new Error(`Worktree "${slug}" failed Layer-2 E2E verification at ${headSha.slice(0, 7)}. Fix and re-run E2E verification before accept.`);
    }
    if (historicalFailures.semanticContractFailed) {
      throw new Error(`Worktree "${slug}" failed Semantic contract verification at ${headSha.slice(0, 7)}. Fix and re-run semantic contract verification before accept.`);
    }
    if (mergeBase !== baseSha) {
      let preRebaseVerified = false;
      if (complete && status.verifiedSha === preRebaseHeadSha) {
        const preRebaseSpecMd = specPath && fs.existsSync(specPath) ? fs.readFileSync(specPath, 'utf8') : '';
        const preRebaseChangedFiles = await listWorktreeChangedFiles(worktreePath, baseRef);
        const preRebaseExpectedGates = resolveExpectedGateStatuses({ config, specMarkdown: preRebaseSpecMd, changedFiles: preRebaseChangedFiles });
        const { contractHash: preRebaseContractHash } = buildTaskContract({ slug, baseRef, specMarkdown: preRebaseSpecMd, config });
        preRebaseVerified = matchesGateReceipt(statusReceipt, {
          baseSha: mergeBase,
          candidateSha: preRebaseHeadSha,
          contractHash: preRebaseContractHash,
          verifyConfigHash: computeVerifyConfigHash(config),
          surfaceHash: computeVerificationSurfaceHash(worktreePath),
          e2eStatus: preRebaseExpectedGates.e2eStatus,
          semanticContractStatus: preRebaseExpectedGates.semanticContractStatus,
        }).ok;
      }
      const failure = await rebaseOnto(worktreePath, baseRef);
      if (failure) {
        updateTaskOverview(root, slug, { phase: 'VERIFY_FAILED', headSha, verifiedSha: null, verifyPassed: false, note: `${failure.label} on ${baseRef}` });
        throw new Error(`${failure.label} for "${slug}" onto "${baseRef}": ${failure.detail}`);
      }
      headSha = await runGit(worktreePath, ['rev-parse', 'HEAD']);
      await assertBranchRefMatchesHead(headSha);
      const [changedFiles, deletedFiles] = await Promise.all([
        listWorktreeChangedFiles(worktreePath, baseRef),
        listWorktreeDeletedFiles(worktreePath, baseRef),
      ]);
      const postRebaseSpecPath = resolveTaskSpecPath(root, worktreePath, slug, config);
      const governanceGuard = {
        ...buildWorktreeGovernanceGuard(root, worktreePath, slug, config),
        ...(deletedFiles.length > 0 ? { deletedFiles } : {}),
      };
      const useFastVerify = await canUseFastVerifyAfterDisjointRebase({
        root,
        worktreePath,
        mergeBase,
        baseSha,
        preRebaseHeadSha,
        headSha,
        preRebaseVerified,
        config,
      });
      let baseChangedFiles: string[] | null = null;
      if (!useFastVerify) {
        const baseRaw = await runGit(root, ['-c', 'core.quotepath=false', 'diff', '--no-renames', '--name-only', `${mergeBase}..${baseSha}`]).catch(() => null);
        if (baseRaw !== null) {
          baseChangedFiles = baseRaw
            .split(/\r?\n/)
            .map((l) => l.trim().replace(/\\/g, '/'))
            .filter((p) => p && !isGovernanceRelPath(p, paths));
        }
      }
      const verifyOptions = useFastVerify
        ? { tier: 'fast' as const }
        : baseChangedFiles !== null && preRebaseVerified
          ? { tier: 'full' as const, scopeChangedFiles: Array.from(new Set([...changedFiles, ...baseChangedFiles])) }
          : { tier: 'full' as const, fullScope: true };
      mergeVerification = { mode: verifyOptions.tier, reason: 'rebased onto updated base' };
      const verifyRes = await verifyWorkspace(worktreePath, withE2eEvidenceWriteGuardConfig(config, slug), { environmentOwner: { root, slug },
        ...verifyOptions,
        changedFiles,
        baseRef,
        ...(postRebaseSpecPath ? { specPath: postRebaseSpecPath } : {}),
        governanceGuard,
        withStepLock: stepLock,
      });
      if (!verifyRes.passed) {
        const failed = verifyRes.steps.find((s) => !s.passed);
        updateTaskOverview(root, slug, {
          phase: 'VERIFY_FAILED', headSha, initialHeadSha: baseSha, verifiedSha: null, verifyPassed: false,
          verifyAttempts: (status?.verifyAttempts ?? 0) + 1, verification: verifyRes,
          note: `検証失敗 [${failed?.step ?? 'verify'}]: ${summarizeFailureLine(failed?.detail ?? '', 60)}`,
        });
        throw new Error(`Verification failed for "${slug}" after rebasing onto "${baseRef}" [${failed?.step ?? 'verify'}]: ${failed?.detail ?? 'verify failed'}`);
      }
      latestVerifySteps = useFastVerify ? mergePreRebaseFullVerifySteps(verifyRes.steps, status?.verification?.steps) : verifyRes.steps;
      const postRebaseSpecMd = postRebaseSpecPath && fs.existsSync(postRebaseSpecPath) ? fs.readFileSync(postRebaseSpecPath, 'utf8') : '';
      const postRebaseExpectedGates = resolveExpectedGateStatuses({ config, specMarkdown: postRebaseSpecMd, changedFiles });
      const needsPostRebaseE2e = postRebaseExpectedGates.e2eStatus === 'passed';
      const needsPostRebaseSemantic = postRebaseExpectedGates.semanticContractStatus === 'passed';
      if (needsPostRebaseE2e || needsPostRebaseSemantic) {
        const { contractHash } = buildTaskContract({ slug, baseRef, specMarkdown: postRebaseSpecMd, config });
        const writeGuardMode: WriteGuardMode = config.writeGuard?.mode ?? 'scoped-strict';
        const rebasedReceipt = buildGateReceipt({
          baseSha,
          candidateSha: headSha,
          contractHash,
          verifyConfigHash: computeVerifyConfigHash(config),
          surfaceHash: computeVerificationSurfaceHash(worktreePath),
          governanceApplied: true,
          writeGuardMode,
          writeGuardEnabled: writeGuardMode !== 'off',
          e2eStatus: needsPostRebaseE2e ? 'pending' : 'not-required',
          semanticContractStatus: needsPostRebaseSemantic ? 'pending' : 'not-required',
        });
        const pendingLabels = [
          ...(needsPostRebaseE2e ? ['Layer-2 E2E'] : []),
          ...(needsPostRebaseSemantic ? ['Semantic contract'] : []),
        ].join(' and ');
        updateTaskOverview(root, slug, {
          phase: 'STARTED', headSha, initialHeadSha: baseSha, verifiedSha: null, verifyPassed: true,
          verification: { ...verifyRes, steps: latestVerifySteps, contractHash, gateReceipt: rebasedReceipt },
          note: `Rebased onto ${baseRef}; re-run ${pendingLabels} verification`,
        });
        const blindSuffix = trial && !((params.reuseReview || config.allowDisjointRebaseReviewReuse) && (await canReuseBlindAfterRebase(root, worktreePath, trial, baseSha, headSha, config)))
          ? ` and 'crucible blind ${slug}'`
          : '';
        throw new Error(`Worktree "${slug}" was rebased onto "${baseRef}" (${headSha.slice(0, 7)}) and requires requalification of ${pendingLabels} verification${blindSuffix} before accept.`);
      }
      if (trial) {
        if ((params.reuseReview || config.allowDisjointRebaseReviewReuse) && (await canReuseBlindAfterRebase(root, worktreePath, trial, baseSha, headSha, config))) {
          trial = { ...trial, baseCommitSha: baseSha, candidateCommitSha: headSha, updatedAt: new Date().toISOString() };
        } else {
          const { contractHash } = buildTaskContract({ slug, baseRef, specMarkdown: postRebaseSpecMd, config });
          const writeGuardMode: WriteGuardMode = config.writeGuard?.mode ?? 'scoped-strict';
          const rebasedReceipt = buildGateReceipt({
            baseSha,
            candidateSha: headSha,
            contractHash,
            verifyConfigHash: computeVerifyConfigHash(config),
            surfaceHash: computeVerificationSurfaceHash(worktreePath),
            governanceApplied: true,
            writeGuardMode,
            writeGuardEnabled: writeGuardMode !== 'off',
            e2eStatus: 'not-required',
            semanticContractStatus: 'not-required',
          });
          const locNote = verifyRes.maxProductionLines > 0 ? `${verifyRes.productionLines}/${verifyRes.maxProductionLines} LOC` : `${verifyRes.productionLines} LOC`;
          updateTaskOverview(root, slug, { phase: 'VERIFIED_READY', headSha, initialHeadSha: baseSha, verifiedSha: headSha, verifyPassed: true, verification: { ...verifyRes, steps: latestVerifySteps, contractHash, gateReceipt: rebasedReceipt }, note: `Rebased onto ${baseRef} (${locNote}); re-run blind` });
          throw new Error(`Base "${baseRef}" advanced after blind trial for "${slug}". Worktree was rebased onto "${baseRef}" (${headSha.slice(0, 7)}) and verified; re-run 'crucible blind ${slug}' before accept.`);
        }
      }
    } else {
      const [changedFiles, deletedFiles] = await Promise.all([
        listWorktreeChangedFiles(worktreePath, baseRef),
        listWorktreeDeletedFiles(worktreePath, baseRef),
      ]);
      const specMarkdown = specPath && fs.existsSync(specPath) ? fs.readFileSync(specPath, 'utf8') : '';
      const expectedGates = resolveExpectedGateStatuses({ config, specMarkdown, changedFiles });
      const { contractHash } = buildTaskContract({ slug, baseRef, specMarkdown, config });
      const receiptCheck = matchesGateReceipt(statusReceipt, {
        baseSha,
        candidateSha: headSha,
        contractHash,
        verifyConfigHash: computeVerifyConfigHash(config),
        surfaceHash: computeVerificationSurfaceHash(worktreePath),
        e2eStatus: expectedGates.e2eStatus,
        semanticContractStatus: expectedGates.semanticContractStatus,
      });
      const receiptQualifiesCandidate = complete && status.verifiedSha === headSha && receiptCheck.ok;
      mergeVerification = receiptQualifiesCandidate
        ? { mode: 'reused', reason: 'complete matching gate receipt' }
        : { mode: 'full', reason: statusReceipt && statusReceipt.verifyConfigHash !== computeVerifyConfigHash(config)
          ? 'verifyConfigHash mismatch' : receiptCheck.reason ?? (!complete ? 'incomplete verification' : 'verifiedSha mismatch') };
      if (!receiptQualifiesCandidate) {
        const missingGates = [
          ...(expectedGates.e2eStatus === 'passed' ? ['Layer-2 E2E'] : []),
          ...(expectedGates.semanticContractStatus === 'passed' ? ['Semantic contract'] : []),
        ];
        if (missingGates.length > 0) {
          throw new Error(`Worktree "${slug}" requires ${missingGates.join(' and ')} gate requalification (${receiptCheck.reason ?? 'candidate unverified'}). Re-run 'crucible forge ${slug}' before accept.`);
        }
        const governanceGuard = {
          ...buildWorktreeGovernanceGuard(root, worktreePath, slug, config),
          ...(deletedFiles.length > 0 ? { deletedFiles } : {}),
        };
        // A fast retry cannot qualify a candidate without matching complete evidence.
        const verifyRes = await verifyWorkspace(worktreePath, withE2eEvidenceWriteGuardConfig(config, slug), { environmentOwner: { root, slug }, tier: 'full', changedFiles, baseRef, ...(specPath ? { specPath } : {}), governanceGuard, withStepLock: stepLock });
        if (!verifyRes.passed) {
          const failed = verifyRes.steps.find((s) => !s.passed);
          throw new Error(`Verification failed for "${slug}" [${failed?.step ?? 'verify'}]: ${failed?.detail ?? 'verify failed'}`);
        }
        latestVerifySteps = verifyRes.steps;
      }
    }

    await assertBranchRefMatchesHead(headSha);
    const numstatFiles = parseDiffNumstatFiles(await runGitRaw(root, ['-c', 'core.quotepath=false', 'diff', '--numstat', `${baseSha}..${headSha}`]).catch(() => ''), paths);
    const deliveredLines = numstatFiles.reduce((s, f) => s + f.added, 0);
    const deletedLines = numstatFiles.reduce((s, f) => s + f.deleted, 0);
    const changedFiles = [...new Set(numstatFiles.map((f) => f.filePath))].sort();
    const artifacts = [...new Set(changedFiles.map((f) => classifyFileArtifact(f, config.cost?.artifacts)))].sort();
    await checkVisualMerge(root, worktreePath, slug, baseSha, config);
    const rootSpecBackup = cleanRootSpec ? fs.readFileSync(rootSpecAbs) : undefined;
    const restoreRootSpecBackup = (): void => {
      if (!cleanRootSpec || rootSpecBackup === undefined) return;
      fs.mkdirSync(path.dirname(rootSpecAbs), { recursive: true });
      fs.writeFileSync(rootSpecAbs, rootSpecBackup);
    };
    for (const rel of [specRel]) {
      if (cleanRootSpec) await cleanRootArtifactBeforeMerge(root, rel);
    }

    const mergeMsg = [
      `crucible: accept ${slug}`, '',
      `Crucible-Slug: ${slug}`, 'Crucible-Outcome: accepted',
      `Crucible-Candidate-Sha: ${preRebaseHeadSha}`, `Crucible-Merged-Head: ${headSha}`,
    ].join('\n');
    try { await runGit(root, ['merge', '--no-ff', branchName, '-m', mergeMsg]); } catch (err: unknown) {
      await runGit(root, ['merge', '--abort']).catch(() => '');
      restoreRootSpecBackup();
      throw err;
    }
    const mergedCommitSha = await runGit(root, ['rev-parse', 'HEAD']);
    let buildRes!: { ran: boolean; passed: boolean; detail: string };
    let buildFailureDetail: string | undefined;
    try {
      buildRes = await runWorkspaceBuild(root, config, { changedFiles, withStepLock: stepLock });
      if (!buildRes.passed) buildFailureDetail = buildRes.detail;
    } catch (err: unknown) {
      buildFailureDetail = err instanceof Error ? err.message : String(err);
    }
    if (buildFailureDetail !== undefined) {
      let rollbackErrMsg: string | undefined;
      try {
        await runGit(root, ['reset', '--hard', baseSha]);
        restoreRootSpecBackup();
      } catch (rbErr: unknown) {
        rollbackErrMsg = rbErr instanceof Error ? rbErr.message : String(rbErr);
      }
      const rbSuffix = rollbackErrMsg
        ? `Rollback to ${baseSha.slice(0, 7)} (${baseSha}) ALSO failed: ${rollbackErrMsg}`
        : `Rolled back "${baseRef}" to ${baseSha.slice(0, 7)} (${baseSha}).`;
      throw new Error(`Root build failed after merging "${slug}": ${buildFailureDetail}. ${rbSuffix}`);
    }
    let writeLedgerFn = writeLedgerAndReport, writeOverviewFn = writeOverviewSnapshot;
    if (buildRes.ran) {
      const compiledModule = (folder: string, file: string) => {
        const nested = path.join(root, 'dist', folder, file);
        return fs.existsSync(nested) ? nested : path.join(root, 'dist', file);
      };
      const distCost = compiledModule('observability/cost', 'usage-cost.js');
      const distSnap = compiledModule('infrastructure/database', 'state-snapshot.js');
      if (fs.existsSync(distCost)) try { const mod = (await import(`${pathToFileURL(fs.realpathSync.native(distCost)).href}?t=${Date.now()}`)) as { writeLedgerAndReport?: typeof writeLedgerAndReport }; if (typeof mod.writeLedgerAndReport === 'function') writeLedgerFn = mod.writeLedgerAndReport; } catch { /* fallback */ }
      if (fs.existsSync(distSnap)) try { const mod = (await import(`${pathToFileURL(fs.realpathSync.native(distSnap)).href}?t=${Date.now()}`)) as { writeOverviewSnapshot?: typeof writeOverviewSnapshot }; if (typeof mod.writeOverviewSnapshot === 'function') writeOverviewFn = mod.writeOverviewSnapshot; } catch { /* fallback */ }
    }
    const existingEntries = readLedgerEntries(root, config);
    const syncedEntries = collectTaskSyncedUsage({
      repoRoot: root, slug, existingEntries, config,
      ...(status?.startedAt ? { startedAt: status.startedAt } : {}),
      ...(params.brainDir !== undefined ? { brainDir: params.brainDir } : {}),
      ...(params.env ? { env: params.env } : {}),
      ...(params.crucibleVersion ? { crucibleVersion: params.crucibleVersion } : {}),
      ...(params.crucibleSha ? { crucibleSha: params.crucibleSha } : {}),
    });
    const combinedEntries: LedgerEntry[] = [...existingEntries, ...syncedEntries];
    if (combinedEntries.some((e) => e.kind === 'usage')) {
      const newEntries: LedgerEntry[] = [
        ...syncedEntries,
        {
          id: randomUUID(), kind: 'lifecycle', timestamp: new Date().toISOString(), event: 'merge', slug, feature: resolveTaskFeature(root, slug, combinedEntries, config),
          deliveredLines, deletedLines, ...(changedFiles.length > 0 ? { changedFiles } : {}), ...(artifacts.length > 0 ? { artifacts } : {}),
          commitSha: mergedCommitSha, candidateCommitSha: preRebaseHeadSha, ...stampRuntimeMeta(params),
        },
      ];
      writeLedgerFn(root, newEntries, config, { excludeWorktrees: [slug] });
    }

    // A manual main accept has no dispatch completion to close its queue item.
    // Let active sessions and integration batches finish via their own transactions.
    if (managedWoBaseline && baseRef === 'main') {
      withStateDb(root, db => db.runInTransaction(() => {
        const item = db.getOrchestratorItemBySlug(slug);
        if (!item || item.sourceChatId !== 'orchestrator-main' || item.activeSessionId || item.integrationBatchId ||
            (item.targetBranch && item.targetBranch !== 'main') ||
            (item.stage !== 'AWAITING_MERGE_APPROVAL' && item.stage !== 'MERGE_QUEUED')) return;
        const approval = evaluateIntegrationEligibilityInTx(db, root, {
          workOrderId: slug, candidateSha: preRebaseHeadSha, targetBranch: baseRef, changedFiles,
          minBlockingSeverity: config.minBlockingSeverity,
        });
        if (!approval.eligible || approval.workOrder?.revision !== managedWoBaseline.workOrder.revision ||
            approval.workOrder.baselineHash !== managedWoBaseline.workOrder.baselineHash ||
            approval.verdict?.headSha !== preRebaseHeadSha) {
          throw new Error('Main merged but approval changed during integration. Inspect the ledger before reconciliation.');
        }
        const now = new Date().toISOString();
        recordIntegrationOutcomeInTx(db, { workOrderId: slug, outcome: 'MERGED', mergedCommitSha,
          summary: 'Accepted on main by direct merge.', now });
        db.upsertOrchestratorItem({ ...item, stage: 'MERGED', blockedReason: null, updatedAt: now });
      }));
    }
    removeTaskStatus(root, slug);
    writeOverviewFn(root, { excludeWorktrees: [slug] });
    const rootSpecFiles = commitUntrackedRootSpec ? [specRel] : [];
    const ontologyDir = resolveOntologyConfig(config.rules).dir;
    const ontologyFiles = rootDirty.filter((p) => isOntologyDocRelPath(p, ontologyDir));

    if (trial) {
      writeTrialRecord(root, { ...trial, mergedCommitSha, updatedAt: new Date().toISOString() }, config.minBlockingSeverity, config);
    }
    const legacyTrialFiles: string[] = [];
    for (const trialRel of [`${paths.trialsDir}/${slug}.json`, `${paths.trialsDir}/${slug}.md`]) {
      const tracked = await runGit(root, ['ls-files', '--error-unmatch', trialRel]).then(() => true, () => false);
      if (tracked && rootDirty.includes(trialRel)) legacyTrialFiles.push(trialRel);
    }
    const metaFiles = [...legacyTrialFiles, ...rootSpecFiles, ...ontologyFiles];
    if (metaFiles.length > 0) {
      await runGit(root, ['add', '--', ...metaFiles]);
      if (await runGit(root, ['diff', '--cached', '--name-only', '--', ...metaFiles])) {
        const msg = legacyTrialFiles.length > 0
          ? `crucible: record trial ${slug}`
          : rootSpecFiles.length > 0
            ? `crucible: record spec ${slug}`
            : `crucible: record ontology ${slug}`;
        await runGit(root, ['commit', '--only', ...metaFiles, '-m', msg]);
      }
    }

    await removeWorktreeSafely(root, worktreePath);
    await runGit(root, ['branch', '-d', branchName]);
    syncVibeQueueAfterWorktreeOp(root, slug, { kind: 'accept' });
    syncTaskOwnersAfterWorktreeOp(root, slug, 'accepted');
    writeVerifyEvidenceReceiptSafe(root, {
      slug,
      commitSha: mergedCommitSha,
      passed: true,
      accepted: true,
      mergeVerification,
      changedFiles,
      steps: latestVerifySteps ?? readExistingVerifyEvidenceSteps(root, slug) ?? [],
    });
    return { mergedCommitSha, pendingEvaluators: trial?.pendingEvaluators ?? [], rootBuildRan: buildRes.ran };
  }, repoLockTimeoutMs);
  await runLifecycleMaintenanceHook({ repoRoot: root, trigger: 'accept', originSlug: slug, ...(acceptedConfig ? { config: acceptedConfig } : {}), withRepoLock, removeWorktreeSafely });
  return acceptResult;
}

function extractSpecCardMeta(root: string, worktreePath: string, specRel: string): { title?: string; feature?: string; subsystem?: string } {
  try {
    const rootSpec = path.join(root, specRel);
    const wtSpec = path.join(worktreePath, specRel);
    const specFile = fs.existsSync(rootSpec) ? rootSpec : fs.existsSync(wtSpec) ? wtSpec : null;
    if (!specFile) return {};
    let title: string | undefined;
    let feature: string | undefined;
    let subsystem: string | undefined;
    let inFence = false;
    for (const raw of fs.readFileSync(specFile, 'utf8').replace(/\r\n?/g, '\n').split('\n')) {
      const line = raw.trim();
      if (/^(?:```|~~~)/.test(line)) { inFence = !inFence; continue; }
      if (inFence) continue;
      if (/^##\s+/.test(line)) break;
      if (!title && /^#\s+/.test(line)) {
        title = line.slice(1).trim().replace(/^(?:Specification|Spec):\s*/i, '').trim() || undefined;
        continue;
      }
      const m = /^[-*]\s+\*\*(Feature|Subsystem):\*\*\s*(.+)$/i.exec(line);
      if (!m) continue;
      const key = m[1]!.toLowerCase();
      const val = m[2]!.trim().replace(/^`+|`+$/g, '').trim();
      if (!val || !SAFE_SLUG_PATTERN.test(val)) continue;
      if (key === 'feature' && !feature) feature = val;
      if (key === 'subsystem' && !subsystem) subsystem = val;
    }
    return { ...(title ? { title } : {}), ...(feature ? { feature } : {}), ...(subsystem ? { subsystem } : {}) };
  } catch {
    return {};
  }
}

/** Saves a discard post-mortem on base branch and cleanly removes the failed Worktree/branch. */
export async function discardWorktree(params: { repoRoot: string; slug: string; reason: string; saveKnowledge?: boolean; brainDir?: string; env?: NodeJS.ProcessEnv; crucibleVersion?: string; crucibleSha?: string }): Promise<{ discardReportPath: string; knowledgeCardPath?: string }> {
  const root = normalizeWinPath(params.repoRoot), slug = assertSafeSlug(params.slug), reason = params.reason.trim();
  if (!reason) throw new Error('discard requires a non-empty --reason.');

  let discardedConfig: CrucibleConfig | undefined;
  const discardResult = await withRepoLock(root, async () => {
    let cfg: CrucibleConfig | undefined;
    try { cfg = loadConfig(root); } catch { /* ignore */ }
    discardedConfig = cfg;
    const paths = resolveProjectPaths(root, cfg), specRel = resolveSpecRelPath(root, paths, slug);
    const worktreePath = getWorktreePath(root, slug), branchName = getBranchName(slug);
    const status = readTaskStatus(root, slug), trial = readTrialRecord(root, slug, cfg);
    const baseRef = trial?.baseRef ?? status?.baseRef ?? (await resolveDefaultBaseRef(root));
    const rootDirty = await assertRootReadyForTaskOp(root, slug, baseRef, 'discard');
    const candidateCommitSha = fs.existsSync(worktreePath) ? (await runGit(worktreePath, ['rev-parse', 'HEAD']).catch(() => '')) || undefined : undefined;

    const diffStat = fs.existsSync(worktreePath) ? (await runGit(worktreePath, ['diff', '--stat', `${baseRef}...HEAD`]).catch(() => '')) || '(no committed diff)' : '(no branch diff available)';
    const signals = trial
      ? trial.evaluatorResults.filter((r) => r.audit).map((r) => `- **${r.label}** (${r.audit!.recommendation}, CI=${r.audit!.conceptualIntegrityScore}/10): ${r.audit!.summary}`).join('\n')
      : '- (no blind trial recorded)';

    const now = new Date(), p = (n: number): string => String(n).padStart(2, '0');
    const stamp = `${now.getUTCFullYear()}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}-${p(now.getUTCHours())}${p(now.getUTCMinutes())}`;
    const relDiscard = `${RUNTIME_DISCARDS_DIR}/${stamp}-${slug}.md`, absDiscard = path.join(root, relDiscard);
    const discardMd = [`# Discard Post-Mortem: ${slug}`, '', `- **Date (UTC):** ${now.toISOString()}`, `- **Reason:** ${reason}`, '', '## Blind Panel Signals', signals, '', '## Discarded Diff Summary', '```text', diffStat, '```', '', '## Next Attempt Guardrail', `- Re-read \`${specRel}\` and avoid repeating the discarded abstraction.`, ''].join('\n');
    writeFileAtomic(absDiscard, discardMd);

    const discardChangedFiles = fs.existsSync(worktreePath)
      ? (await listWorktreeChangedFiles(worktreePath, baseRef).catch(() => [])).filter((f) => !isGovernanceRelPath(f, paths))
      : [];
    const discardDiffArtifacts = [
      ...new Set(discardChangedFiles.map((f) => classifyFileArtifact(f, cfg?.cost?.artifacts)).filter((a) => a !== 'unclassified')),
    ].sort();
    const shouldSaveKnowledge = params.saveKnowledge === true;
    const specMeta = extractSpecCardMeta(root, worktreePath, specRel);
    try {
      withStateDb(root, (db) => {
        db.insertDiscardRecord({
          slug,
          kind: 'discard',
          reason,
          changedFiles: discardChangedFiles,
          feature: specMeta.feature ?? null,
          subsystem: specMeta.subsystem ?? null,
          candidateCommitSha: candidateCommitSha ?? null,
          revertedCommitSha: null,
          reportPath: relDiscard,
          reportMd: discardMd,
          createdAt: now.toISOString(),
        });
        db.deleteTrialRecord(slug);
      });
    } catch { /* fail-safe: DB write must not block worktree cleanup */ }
    try { fs.rmSync(path.join(root, RUNTIME_TRIALS_DIR, `${slug}.md`), { force: true }); } catch { /* ignore */ }
    removeTaskStatus(root, slug);
    if (fs.existsSync(worktreePath)) await removeWorktreeSafely(root, worktreePath);
    if (await runGit(root, ['branch', '--list', branchName])) await runGit(root, ['branch', '-D', branchName]);

    const commitPaths: string[] = [];
    let knowledgeCardPath: string | undefined;
    if (shouldSaveKnowledge) {
      try {
        const savedCard = saveDiscardPitfallCard({
          repoRoot: root,
          slug,
          reason,
          changedFiles: discardChangedFiles,
          discardReportPath: relDiscard,
          ...(specMeta.feature ? { feature: specMeta.feature } : {}),
          ...(specMeta.subsystem ? { subsystem: specMeta.subsystem } : {}),
          knowledgeDir: `${paths.docsDir}/knowledge`,
        });
        knowledgeCardPath = savedCard.card.relPath;
        commitPaths.push(savedCard.card.relPath);
      } catch {
        /* fail-safe: knowledge capture must never fail discard */
      }
    }
    const ontologyDir = resolveOntologyConfig(cfg?.rules).dir;
    for (const p of rootDirty) {
      if (isOntologyDocRelPath(p, ontologyDir) && !commitPaths.includes(p)) commitPaths.push(p);
    }
    if (discardChangedFiles.length > 0) {
      recordLifecycleOntologyPlaybook({
        repoRoot: root, slug, changedFiles: discardChangedFiles, kind: 'DEAD_END', summary: reason, ...(cfg ? { config: cfg } : {}),
      });
    }
    const { jsonPath: trialJson, mdPath: trialMd } = getTrialPaths(root, slug, cfg);
    for (const trialRel of [`${paths.trialsDir}/${slug}.json`, `${paths.trialsDir}/${slug}.md`]) {
      const abs = trialRel.endsWith('.json') ? trialJson : trialMd;
      if (fs.existsSync(abs)) {
        const tracked = await runGit(root, ['ls-files', '--error-unmatch', trialRel]).then(() => true, () => false);
        if (!tracked) fs.unlinkSync(abs); else if (rootDirty.includes(trialRel)) commitPaths.push(trialRel);
      } else if (rootDirty.includes(trialRel)) commitPaths.push(trialRel);
    }
    if (rootDirty.includes(specRel)) commitPaths.push(specRel);
    const existingEntries = readLedgerEntries(root, cfg);
    const syncedEntries = collectTaskSyncedUsage({
      repoRoot: root, slug, existingEntries,
      ...(cfg ? { config: cfg } : {}),
      ...(status?.startedAt ? { startedAt: status.startedAt } : {}),
      ...(params.brainDir !== undefined ? { brainDir: params.brainDir } : {}),
      ...(params.env ? { env: params.env } : {}),
      ...(params.crucibleVersion ? { crucibleVersion: params.crucibleVersion } : {}),
      ...(params.crucibleSha ? { crucibleSha: params.crucibleSha } : {}),
    });
    const combinedEntries: LedgerEntry[] = [...existingEntries, ...syncedEntries];
    if (combinedEntries.some((e) => e.kind === 'usage')) {
      const discardTsMs = Math.max(Date.now(), ...syncedEntries.filter((e) => e.slug === slug).map((e) => Date.parse(e.timestamp)).filter(Number.isFinite));
      const fallbackArtifacts = discardChangedFiles.length === 0
        ? [...new Set(combinedEntries
            .filter((e): e is UsageLedgerEntry => e.kind === 'usage' && e.slug === slug)
            .flatMap((e) => e.artifacts ?? [])
            .filter((a) => Boolean(a) && a !== 'unclassified'))].sort()
        : [];
      const discardArtifacts = discardChangedFiles.length > 0 ? discardDiffArtifacts : fallbackArtifacts;
      const newEntries: LedgerEntry[] = [
        ...syncedEntries,
        {
          id: randomUUID(), kind: 'lifecycle', timestamp: new Date(discardTsMs).toISOString(),
          event: 'cancel', slug, feature: resolveTaskFeature(root, slug, combinedEntries, cfg), reason,
          ...(discardChangedFiles.length > 0 ? { changedFiles: discardChangedFiles } : {}),
          ...(discardArtifacts.length > 0 ? { artifacts: discardArtifacts } : {}),
          ...(candidateCommitSha ? { candidateCommitSha } : {}),
          ...stampRuntimeMeta(params),
        },
      ];
      writeLedgerAndReport(root, newEntries, cfg, { excludeWorktrees: [slug] });
    }
    writeOverviewSnapshot(root, { excludeWorktrees: [slug] });

    if (commitPaths.length > 0) {
      await runGit(root, ['add', '-A', '--', ...commitPaths]);
      if (await runGit(root, ['diff', '--cached', '--name-only', '--', ...commitPaths])) {
        const discardMsg = [
          `crucible: discard ${slug}`, '',
          `Crucible-Slug: ${slug}`, 'Crucible-Outcome: discarded',
          ...(candidateCommitSha ? [`Crucible-Candidate-Sha: ${candidateCommitSha}`] : []),
        ].join('\n');
        await runGit(root, ['commit', '--only', ...commitPaths, '-m', discardMsg]);
      }
    }
    syncVibeQueueAfterWorktreeOp(root, slug, { kind: 'discard', reason });
    syncTaskOwnersAfterWorktreeOp(root, slug, 'discarded');
    return { discardReportPath: relDiscard, ...(knowledgeCardPath ? { knowledgeCardPath } : {}) };
  });
  await runLifecycleMaintenanceHook({ repoRoot: root, trigger: 'discard', originSlug: slug, ...(discardedConfig ? { config: discardedConfig } : {}), withRepoLock, removeWorktreeSafely });
  return discardResult;
}

export interface RevertWorktreeParams {
  repoRoot: string;
  slug: string;
  reason: string;
  commit?: string;
  baseRef?: string;
  saveKnowledge?: boolean;
  runBuild?: boolean;
  repoLockTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  crucibleVersion?: string;
  crucibleSha?: string;
}

export interface RevertWorktreeResult {
  revertedCommitSha: string;
  revertCommitSha: string;
  discardReportPath: string;
  knowledgeCardPath?: string;
  deprecatedKnowledgeCardPath?: string;
  rootBuildRan: boolean;
}

/** Atomically reverts an accepted commit on base while preserving spec and withdrawing semantic artifacts. */
export async function revertWorktree(params: RevertWorktreeParams): Promise<RevertWorktreeResult> {
  const root = normalizeWinPath(params.repoRoot);
  const slug = assertSafeSlug(params.slug);
  const reason = params.reason.trim();
  if (!reason) throw new Error('revert requires a non-empty --reason.');

  let explicitCommit: string | undefined;
  if (params.commit !== undefined) {
    explicitCommit = params.commit.trim().toLowerCase();
    if (!/^[0-9a-f]{7,64}$/.test(explicitCommit)) {
      throw new Error(`Invalid commit "${params.commit}". Expected a 7-64 character hexadecimal commit SHA.`);
    }
  }

  let initialEvaluatorTimeoutMs = DEFAULT_CONFIG.evaluatorTimeoutMs;
  if (params.repoLockTimeoutMs === undefined) {
    try { initialEvaluatorTimeoutMs = loadConfig(root, params.env).evaluatorTimeoutMs; } catch { /* fallback */ }
  }
  const repoLockTimeoutMs = params.repoLockTimeoutMs ?? computeAcceptRepoLockTimeoutMs(initialEvaluatorTimeoutMs);

  return withRepoLock(root, async () => {
    const config = loadConfig(root, params.env);
    const paths = resolveProjectPaths(root, config);
    const baseRef = params.baseRef?.trim() || (await resolveDefaultBaseRef(root));
    const currentBranch = await runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (currentBranch !== baseRef) {
      throw new Error(`Main repo must be on "${baseRef}" (currently "${currentBranch}") before revert.`);
    }

    const stagedChanges = await runGit(root, ['diff', '--cached', '--name-only']);
    if (stagedChanges) {
      throw new Error(`Main repo has staged changes before revert: ${stagedChanges.split(/\r?\n/).filter(Boolean).join(', ')}`);
    }
    const modifiedTracked = await runGit(root, ['diff', '--name-only']);
    if (modifiedTracked) {
      throw new Error(`Main repo has uncommitted tracked changes before revert: ${modifiedTracked.split(/\r?\n/).filter(Boolean).join(', ')}`);
    }
    const dirtyPaths = await listDirtyPaths(root);
    const disallowedDirty = dirtyPaths.filter((p) => !isAllowedRootTaskArtifact(p, slug, root));
    if (disallowedDirty.length > 0) {
      throw new Error(`Main repo has unrelated uncommitted changes before revert: ${disallowedDirty.join(', ')}`);
    }

    const revertedShas = new Set<string>();
    const revertLogRaw = await runGitRaw(root, ['log', '--format=%B%x1e', '--grep=^crucible: revert ', baseRef]).catch(() => '');
    for (const record of revertLogRaw.split('\x1e')) {
      for (const m of record.matchAll(/^Crucible-Reverted-Commit:\s*([0-9a-f]{7,64})\b/gim)) {
        revertedShas.add(m[1]!.toLowerCase());
      }
    }
    const isAlreadyReverted = (sha: string): boolean => {
      const lower = sha.toLowerCase();
      if (revertedShas.has(lower)) return true;
      for (const r of revertedShas) {
        if (lower.startsWith(r) || r.startsWith(lower)) return true;
      }
      return false;
    };

    let targetCommitSha: string;
    if (explicitCommit) {
      targetCommitSha = (await runGit(root, ['rev-parse', '--verify', '--end-of-options', `${explicitCommit}^{commit}`])).toLowerCase();
      try {
        await runGit(root, ['merge-base', '--is-ancestor', targetCommitSha, baseRef]);
      } catch {
        throw new Error(`Commit ${targetCommitSha} is not an ancestor of "${baseRef}".`);
      }
      if (isAlreadyReverted(targetCommitSha)) {
        throw new Error(`Commit ${targetCommitSha} has already been reverted on "${baseRef}".`);
      }
      const commitMsg = await runGitRaw(root, ['log', '-1', '--format=%B', targetCommitSha]);
      const slugTrailer = /^Crucible-Slug:\s*(\S+)/im.exec(commitMsg)?.[1]?.trim();
      if (slugTrailer && slugTrailer !== slug) {
        throw new Error(`Commit ${targetCommitSha} belongs to Crucible-Slug "${slugTrailer}", not "${slug}".`);
      }
    } else {
      const acceptLogRaw = await runGitRaw(root, ['log', '--first-parent', '--grep=^crucible: accept ', '--format=%H%x1f%s', baseRef]).catch(() => '');
      const matchingCommits: string[] = [];
      for (const line of acceptLogRaw.split(/\r?\n/)) {
        if (!line) continue;
        const sep = line.indexOf('\x1f');
        if (sep <= 0) continue;
        const sha = line.slice(0, sep).trim().toLowerCase();
        const subj = line.slice(sep + 1).trim();
        if (sha && subj === `crucible: accept ${slug}`) matchingCommits.push(sha);
      }
      if (matchingCommits.length === 0) {
        throw new Error(`No accepted commit found for "${slug}" on "${baseRef}".`);
      }
      const unReverted = matchingCommits.find((sha) => !isAlreadyReverted(sha));
      if (!unReverted) {
        throw new Error(`Accepted commit for "${slug}" on "${baseRef}" has already been reverted.`);
      }
      targetCommitSha = unReverted;
    }

    const parentsLine = await runGit(root, ['rev-list', '--parents', '-n', '1', targetCommitSha]);
    const parents = parentsLine.split(/\s+/).filter(Boolean).slice(1);
    if (parents.length === 0) {
      throw new Error(`Cannot revert root commit ${targetCommitSha} (0 parents).`);
    }
    const revertArgs = parents.length >= 2
      ? ['revert', '--no-commit', '-m', '1', targetCommitSha]
      : ['revert', '--no-commit', targetCommitSha];

    const preRevertSha = await runGit(root, ['rev-parse', 'HEAD']);
    const numstatRaw = await runGitRaw(root, ['show', '-m', '--first-parent', '--no-ext-diff', '--numstat', '--format=', '--end-of-options', targetCommitSha]).catch(() => '');
    const revertedCodeFiles = [...new Set(parseDiffNumstatFiles(numstatRaw, paths).map((f) => f.filePath))].sort();
    const diffStat = (await runGit(root, ['show', '-m', '--first-parent', '--stat', '--format=', '--end-of-options', targetCommitSha]).catch(() => '')) || '(no diff stat available)';

    try {
      await runGit(root, revertArgs);
    } catch (err: unknown) {
      const conflictsRaw = await runGit(root, ['diff', '--name-only', '--diff-filter=U']).catch(() => '');
      const conflicts = conflictsRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      await runGit(root, ['revert', '--abort']).catch(() => '');
      const remainingTracked = await runGit(root, ['diff', '--name-only']).catch(() => '') || await runGit(root, ['diff', '--cached', '--name-only']).catch(() => '');
      if (remainingTracked) await runGit(root, ['reset', '--hard', preRevertSha]).catch(() => '');
      const conflictSuffix = conflicts.length > 0 ? ` Conflicting files: ${conflicts.join(', ')}` : '';
      throw new Error(`Revert conflict for "${slug}" (${targetCommitSha.slice(0, 7)}): ${err instanceof Error ? err.message : String(err)}.${conflictSuffix}`);
    }

    const specRel = resolveSpecRelPath(root, paths, slug);
    const specExistedAtPreRevert = await runGit(root, ['cat-file', '-e', `${preRevertSha}:${specRel}`]).then(() => true, () => false);
    if (specExistedAtPreRevert) {
      await runGit(root, ['checkout', preRevertSha, '--', specRel]);
    }

    let rootBuildRan = false;
    if (params.runBuild !== false) {
      const stepLock = <T>(lockGroup: string, fn: () => Promise<T>, lockOpts?: { lockScope?: 'repo' | 'worktree'; maxConcurrency?: number }): Promise<T> =>
        withVerifyLock(root, fn, {
          lockGroup,
          worktreePath: root,
          ...(lockOpts?.lockScope ? { lockScope: lockOpts.lockScope } : {}),
          ...(lockOpts?.maxConcurrency ?? config.verifyLockLimits?.[lockGroup]
            ? { maxConcurrency: lockOpts?.maxConcurrency ?? config.verifyLockLimits?.[lockGroup]! }
            : {}),
          timeoutMs: Math.max(config.evaluatorTimeoutMs * 2, 300_000),
          ...(params.env ? { env: params.env } : {}),
        });
      let buildFailureDetail: string | undefined;
      try {
        const buildRes = await runWorkspaceBuild(root, config, { changedFiles: revertedCodeFiles, withStepLock: stepLock });
        rootBuildRan = buildRes.ran;
        if (!buildRes.passed) buildFailureDetail = buildRes.detail;
      } catch (err: unknown) {
        buildFailureDetail = err instanceof Error ? err.message : String(err);
      }
      if (buildFailureDetail !== undefined) {
        let rollbackErrMsg: string | undefined;
        try {
          await runGit(root, ['revert', '--abort']).catch(() => '');
          await runGit(root, ['reset', '--hard', preRevertSha]);
        } catch (rbErr: unknown) {
          rollbackErrMsg = rbErr instanceof Error ? rbErr.message : String(rbErr);
        }
        const rbSuffix = rollbackErrMsg
          ? `Rollback to ${preRevertSha.slice(0, 7)} (${preRevertSha}) ALSO failed: ${rollbackErrMsg}`
          : `Rolled back "${baseRef}" to ${preRevertSha.slice(0, 7)} (${preRevertSha}).`;
        throw new Error(`Root build failed after reverting "${slug}": ${buildFailureDetail}. ${rbSuffix}`);
      }
    }

    const extraCommitPaths: string[] = [];
    const now = new Date();
    const pad2 = (n: number): string => String(n).padStart(2, '0');
    const stamp = `${now.getUTCFullYear()}${pad2(now.getUTCMonth() + 1)}${pad2(now.getUTCDate())}-${pad2(now.getUTCHours())}${pad2(now.getUTCMinutes())}`;
    const relDiscard = `${RUNTIME_DISCARDS_DIR}/${stamp}-${slug}.md`;
    const absDiscard = path.join(root, relDiscard);
    const revertMd = [
      `# Revert Post-Mortem: ${slug}`,
      '',
      `- **Date (UTC):** ${now.toISOString()}`,
      `- **Reverted Commit:** \`${targetCommitSha}\``,
      `- **Reason:** ${reason}`,
      '',
      '## Reverted Diff Summary',
      '```text',
      diffStat,
      '```',
      '',
      '## Next Attempt Guardrail',
      `- Re-read \`${specRel}\` and avoid repeating the reverted approach.`,
      '',
    ].join('\n');
    writeFileAtomic(absDiscard, revertMd);

    const specMeta = extractSpecCardMeta(root, root, specRel);
    const knowledgeDir = `${paths.docsDir}/knowledge`;

    try {
      withStateDb(root, (db) => {
        db.insertDiscardRecord({
          slug,
          kind: 'revert',
          reason,
          changedFiles: revertedCodeFiles,
          feature: specMeta.feature ?? null,
          subsystem: specMeta.subsystem ?? null,
          candidateCommitSha: null,
          revertedCommitSha: targetCommitSha,
          reportPath: relDiscard,
          reportMd: revertMd,
          createdAt: now.toISOString(),
        });
      });
    } catch { /* fail-safe: DB write must not block revert */ }

    let knowledgeCardPath: string | undefined;
    if (params.saveKnowledge === true) {
      try {
        const savedCard = saveDiscardPitfallCard({
          repoRoot: root,
          slug,
          reason: `Reverted (${targetCommitSha.slice(0, 7)}): ${reason}`,
          changedFiles: revertedCodeFiles,
          discardReportPath: relDiscard,
          ...(specMeta.feature ? { feature: specMeta.feature } : {}),
          ...(specMeta.subsystem ? { subsystem: specMeta.subsystem } : {}),
          knowledgeDir,
        });
        knowledgeCardPath = savedCard.card.relPath;
        extraCommitPaths.push(savedCard.card.relPath);
      } catch {
        /* fail-safe: knowledge capture must never fail revert */
      }
    }

    let deprecatedKnowledgeCardPath: string | undefined;
    try {
      const depRes = deprecateKnowledgeCard({
        repoRoot: root,
        id: `auto-${slug}`,
        knowledgeDir,
      });
      if (depRes.deprecated && depRes.relPath) {
        deprecatedKnowledgeCardPath = depRes.relPath;
        extraCommitPaths.push(depRes.relPath);
      }
    } catch {
      /* fail-safe: knowledge deprecation must never fail revert */
    }

    try {
      withStateDb(root, (db) => db.removeOntologyPlaybookEntries({ ref: slug, kind: 'WORKED' }));
    } catch {
      /* fail-safe */
    }
    try {
      const ontDocs = loadOntologyCatalog({ repoRoot: root, ...(config.rules ? { config: config.rules } : {}) });
      for (const doc of ontDocs) {
        if (!doc.playbook.some((e) => e.kind === 'WORKED' && e.ref === slug)) continue;
        const rmOnt = removeOntologyPlaybookEntry({
          repoRoot: root,
          domainId: doc.id,
          ref: slug,
          kind: 'WORKED',
          ...(config.rules ? { config: config.rules } : {}),
        });
        if (rmOnt.changed) extraCommitPaths.push(rmOnt.filePath);
      }
    } catch {
      /* fail-safe */
    }
    if (revertedCodeFiles.length > 0) {
      recordLifecycleOntologyPlaybook({
        repoRoot: root,
        slug,
        changedFiles: revertedCodeFiles,
        kind: 'DEAD_END',
        summary: `Reverted: ${reason}`,
        config,
      });
    }

    try {
      const trial = readTrialRecord(root, slug, config);
      if (trial && trial.mergedCommitSha?.toLowerCase() === targetCommitSha.toLowerCase()) {
        const resetTrial: TrialRecord = {
          ...trial,
          mergedCommitSha: null,
          pendingEvaluators: [],
          postMergeRegression: false,
          updatedAt: new Date().toISOString(),
        };
        writeTrialRecord(root, resetTrial, config.minBlockingSeverity, config);
        const { jsonPath: legacyJson, mdPath: legacyMd } = getTrialPaths(root, slug, config);
        if (fs.existsSync(legacyJson)) {
          writeFileAtomic(legacyJson, `${JSON.stringify(resetTrial, null, 2)}\n`);
          writeFileAtomic(legacyMd, renderTrialMarkdown(resetTrial, config.minBlockingSeverity));
          extraCommitPaths.push(`${paths.trialsDir}/${slug}.json`, `${paths.trialsDir}/${slug}.md`);
        }
      }
    } catch {
      /* fail-safe */
    }

    const uniqueExtraCommitPaths = [...new Set(extraCommitPaths.filter(Boolean))];
    if (uniqueExtraCommitPaths.length > 0) {
      await runGit(root, ['add', '-A', '--', ...uniqueExtraCommitPaths]);
    }
    const revertMsg = [
      `crucible: revert ${slug}`,
      '',
      `Crucible-Slug: ${slug}`,
      'Crucible-Outcome: reverted',
      `Crucible-Reverted-Commit: ${targetCommitSha}`,
    ].join('\n');
    await runGit(root, ['commit', '-m', revertMsg]);
    const revertCommitSha = await runGit(root, ['rev-parse', 'HEAD']);

    const existingEntries = readLedgerEntries(root, config);
    if (existingEntries.some((e) => e.kind === 'usage')) {
      const artifacts = [...new Set(revertedCodeFiles.map((f) => classifyFileArtifact(f, config.cost?.artifacts)))].sort();
      const revertEntry: LedgerEntry = {
        id: randomUUID(),
        kind: 'lifecycle',
        timestamp: new Date().toISOString(),
        event: 'cancel',
        slug,
        feature: resolveTaskFeature(root, slug, existingEntries, config),
        reason: `Reverted (${targetCommitSha.slice(0, 7)}): ${reason}`,
        commitSha: revertCommitSha,
        ...(revertedCodeFiles.length > 0 ? { changedFiles: revertedCodeFiles } : {}),
        ...(artifacts.length > 0 ? { artifacts } : {}),
        ...stampRuntimeMeta(params),
      };
      writeLedgerAndReport(root, [revertEntry], config);
    }

    try {
      const evPath = getVerifyEvidencePath(root, slug);
      if (assertSafeContainedSpecPath(root, evPath) === 'ok') {
        const evParsed = JSON.parse(fs.readFileSync(evPath, 'utf8')) as unknown;
        if (
          isPlainObject(evParsed) &&
          typeof evParsed['commitSha'] === 'string' &&
          evParsed['commitSha'].toLowerCase() === targetCommitSha.toLowerCase()
        ) {
          fs.unlinkSync(evPath);
        }
      }
    } catch {
      /* fail-safe */
    }

    writeOverviewSnapshot(root);
    return {
      revertedCommitSha: targetCommitSha,
      revertCommitSha,
      discardReportPath: relDiscard,
      ...(knowledgeCardPath ? { knowledgeCardPath } : {}),
      ...(deprecatedKnowledgeCardPath ? { deprecatedKnowledgeCardPath } : {}),
      rootBuildRan,
    };
  }, repoLockTimeoutMs);
}

/** Checks out a detached ephemeral worktree for post-accept quota re-verification. */
export async function createEphemeralWorktree(repoRoot: string, commitSha: string, tag: string): Promise<{ worktreePath: string; cleanup: () => Promise<void> }> {
  const root = normalizeWinPath(repoRoot), worktreePath = path.join(root, '.crucible-runtime', 'reverify', tag);
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  await runGit(root, ['worktree', 'add', '--detach', worktreePath, commitSha]);
  const wtCfg = loadConfig(root).worktree;
  applyWorktreeJunctions(root, worktreePath, wtCfg);
  await applyWorktreeCopies(root, worktreePath, wtCfg);
  return { worktreePath, cleanup: () => removeWorktreeSafely(root, worktreePath) };
}

export async function listReviewFiles(worktreePath: string, baseSha: string, sha: string): Promise<string[]> {
  const diff = await runGitRaw(worktreePath, ['diff', '--no-renames', '--name-only', '-z', baseSha, sha, '--']);
  return diff.split('\0').filter(Boolean);
}

/** Check the exact commits about to be merged, even on reuse or promotion retries. */
export async function checkVisualMerge(
  root: string, worktreePath: string, slug: string, baseSha: string, config: CrucibleConfig,
  sessionId?: string,
): Promise<void> {
  if (!config.inspector?.capturePresets?.some(p => p.review)) return;
  const sha = await assertWorktreeClean(worktreePath, slug);
  const files = await listReviewFiles(worktreePath, baseSha, sha);
  await assertVisualReviewCurrent(root, config, files, sha, readTrialRecord(root, slug, config), baseSha, sessionId);
}

function isRuntimeIgnoredPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/');
  return norm === '.crucible-runtime' || norm.startsWith('.crucible-runtime/');
}

/** Creates (or reuses) a branch worktree from `baseRef` without requiring a `specs/<slug>.md` file. */
export async function createBranchWorktree(params: {
  repoRoot: string;
  slug: string;
  baseRef: string;
  config?: Pick<CrucibleConfig, 'paths' | 'loc'> & Partial<Pick<CrucibleConfig, 'worktree'>>;
  copyEntry?: (srcAbs: string, dstAbs: string) => Promise<void>;
}): Promise<{ created: boolean; worktreePath: string; branchName: string; baseRef: string; baseCommitSha: string }> {
  const root = normalizeWinPath(params.repoRoot);
  const slug = assertSafeSlug(params.slug);
  const baseRef = params.baseRef.trim();
  if (!baseRef) throw new Error('baseRef is required for createBranchWorktree.');
  const branchName = getBranchName(slug);
  const worktreePath = getWorktreePath(root, slug);

  const locked = await withRepoLock(root, async () => {
    const wtCfg = params.config?.worktree ?? loadConfig(root).worktree;
    if (fs.existsSync(worktreePath) && !fs.existsSync(path.join(worktreePath, '.git'))) {
      await cleanupOrphanedWorktreeDirIfSafe(root, slug);
    }
    if (fs.existsSync(path.join(worktreePath, '.git'))) {
      applyWorktreeJunctions(root, worktreePath, wtCfg);
      const headSha = await runGit(worktreePath, ['rev-parse', 'HEAD']).catch(() => '');
      return { created: false, wtCfg, baseCommitSha: headSha };
    }
    fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
    const branchExists = Boolean(await runGit(root, ['branch', '--list', branchName]));
    if (branchExists) {
      await runGit(root, ['worktree', 'add', worktreePath, branchName]);
    } else {
      await runGit(root, ['worktree', 'add', '-b', branchName, worktreePath, baseRef]);
    }
    applyWorktreeJunctions(root, worktreePath, wtCfg);
    const baseCommitSha = await runGit(worktreePath, ['rev-parse', 'HEAD']).catch(() => '');
    return { created: true, wtCfg, baseCommitSha };
  });

  if (locked.created) {
    await applyWorktreeCopies(root, worktreePath, locked.wtCfg, params.copyEntry);
  }
  return {
    created: locked.created,
    worktreePath,
    branchName,
    baseRef,
    baseCommitSha: locked.baseCommitSha,
  };
}

export interface MergeBranchIntoWorktreeResult {
  ok: boolean;
  merged: boolean;
  mergedCommitSha?: string;
  phase?: 'precondition-failed' | 'target-dirty' | 'target-moved' | 'rebase-conflict' | 'rebase-failed' | 'merge-failed';
  dirtyFiles?: string[];
  conflictFiles?: string[];
  error?: string;
  cleanupWarning?: string;
}

/**
 * Safely rebases `sourceSlug`'s branch onto `targetBranch` and fast-forward merges it into `targetWorktreePath`
 * without checking or touching `repoRoot` (`main`) branch or dirty state.
 */
export async function mergeBranchIntoWorktree(params: {
  repoRoot: string;
  sourceSlug: string;
  targetWorktreePath: string;
  targetBranch: string;
  cleanupSource?: boolean;
  allowRebase?: boolean;
}): Promise<MergeBranchIntoWorktreeResult> {
  const root = normalizeWinPath(params.repoRoot);
  const sourceSlug = assertSafeSlug(params.sourceSlug, 'sourceSlug');
  const sourceBranch = getBranchName(sourceSlug);
  const sourceWorktreePath = getWorktreePath(root, sourceSlug);
  const targetWorktreePath = normalizeWinPath(params.targetWorktreePath);
  const targetBranch = params.targetBranch.trim();
  const cleanupSource = params.cleanupSource !== false;

  if (!targetBranch) {
    return {
      ok: false,
      merged: false,
      phase: 'precondition-failed',
      error: 'targetBranch is required for mergeBranchIntoWorktree.',
    };
  }

  return withRepoLock(root, async () => {
    if (!fs.existsSync(path.join(sourceWorktreePath, '.git'))) {
      return {
        ok: false,
        merged: false,
        phase: 'precondition-failed',
        error: `Source worktree not found: ${sourceWorktreePath}`,
      };
    }
    if (!fs.existsSync(path.join(targetWorktreePath, '.git'))) {
      return {
        ok: false,
        merged: false,
        phase: 'precondition-failed',
        error: `Target worktree not found: ${targetWorktreePath}`,
      };
    }

    const srcBranch = await runGit(sourceWorktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (srcBranch !== sourceBranch) {
      return {
        ok: false,
        merged: false,
        phase: 'precondition-failed',
        error: `Source worktree "${sourceSlug}" must be on branch "${sourceBranch}" (currently "${srcBranch}").`,
      };
    }
    const tgtBranch = await runGit(targetWorktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (tgtBranch !== targetBranch) {
      return {
        ok: false,
        merged: false,
        phase: 'precondition-failed',
        error: `Target worktree must be on branch "${targetBranch}" (currently "${tgtBranch}").`,
      };
    }

    const sourceDirty = (await listDirtyPaths(sourceWorktreePath)).filter((p) => !isRuntimeIgnoredPath(p));
    if (sourceDirty.length > 0) {
      return {
        ok: false,
        merged: false,
        phase: 'precondition-failed',
        dirtyFiles: sourceDirty,
        error: `Source worktree "${sourceSlug}" has uncommitted changes: ${sourceDirty.slice(0, 8).join(', ')}`,
      };
    }

    const targetDirty = (await listDirtyPaths(targetWorktreePath)).filter((p) => !isRuntimeIgnoredPath(p));
    if (targetDirty.length > 0) {
      return {
        ok: false,
        merged: false,
        phase: 'target-dirty',
        dirtyFiles: targetDirty,
        error: `Target branch "${targetBranch}" has uncommitted changes: ${targetDirty.slice(0, 8).join(', ')}`,
      };
    }

    const targetSha = await runGit(targetWorktreePath, ['rev-parse', 'HEAD']);
    const mergeBase = await runGit(sourceWorktreePath, ['merge-base', targetBranch, 'HEAD']);
    if (mergeBase !== targetSha) {
      if (params.allowRebase === false) {
        return {
          ok: false,
          merged: false,
          phase: 'target-moved',
          error: `Target branch "${targetBranch}" advanced (${targetSha.slice(0, 7)}) since verification (merge-base ${mergeBase.slice(0, 7)}); re-verification required.`,
        };
      }
      const failure = await rebaseOnto(sourceWorktreePath, targetBranch);
      if (failure) {
        return {
          ok: false,
          merged: false,
          phase: failure.phase,
          conflictFiles: failure.files,
          error: `${failure.label} for "${sourceSlug}" onto "${targetBranch}": ${failure.detail}`,
        };
      }
    }

    let mergedCommitSha: string;
    try {
      await checkVisualMerge(root, sourceWorktreePath, sourceSlug, targetSha, loadConfig(root));
      await runGit(targetWorktreePath, ['merge', '--ff-only', sourceBranch]);
      mergedCommitSha = await runGit(targetWorktreePath, ['rev-parse', 'HEAD']);
    } catch (err: unknown) {
      return {
        ok: false,
        merged: false,
        phase: 'merge-failed',
        error: `Fast-forward merge failed for "${sourceSlug}" into "${targetBranch}": ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const warnings: string[] = [];
    if (cleanupSource) {
      try {
        await removeWorktreeSafely(root, sourceWorktreePath);
        if (fs.existsSync(sourceWorktreePath)) {
          warnings.push(`Source worktree still exists (possibly locked): ${sourceWorktreePath}`);
        }
      } catch (err: unknown) {
        warnings.push(`Failed to remove source worktree "${sourceWorktreePath}": ${err instanceof Error ? err.message : String(err)}`);
      }
      try {
        const exists = Boolean(await runGit(root, ['branch', '--list', sourceBranch]));
        if (exists) await runGit(root, ['branch', '-D', sourceBranch]);
      } catch (err: unknown) {
        warnings.push(`Failed to delete source branch "${sourceBranch}": ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return {
      ok: true,
      merged: true,
      mergedCommitSha,
      ...(warnings.length > 0 ? { cleanupWarning: warnings.join(' ') } : {}),
    };
  });
}
