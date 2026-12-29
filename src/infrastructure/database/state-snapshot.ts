import { writeFileAtomic } from './atomic-file.js';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describeBlindActionNeeded, resolveEffectiveTrialDisposition } from '../../verification/blind/blind-decision.js';
import { assertSafeRelPath, assertSafeSlug, CONFIG_FILE_NAME, DEFAULT_CONFIG, isPlainObject, loadConfig, normalizeWinPath, resolveProductionRoots, resolveProjectPaths, resolveSpecRelPath, SAFE_SLUG_PATTERN } from '../../config.js';
import { CRUCIBLE_DOC_FILE_NAME, INIT_CRUCIBLE_MD, INIT_SKILL_MD } from '../../intelligence/context/crucible-guidance.js';
export { CRUCIBLE_DOC_FILE_NAME, ESSENTIAL_DOC_FILE_NAME, INIT_CRUCIBLE_MD, INIT_SKILL_MD } from '../../intelligence/context/crucible-guidance.js';
import { resolveRubricConfig, scaffoldRubricMarkdown } from '../../verification/review/rubric-catalog.js';
import { getStateDbPath, STATE_DB_REL_PATH, type TaskEventInput, type TaskEventRecord, type TaskStatusEventOption, withStateDb } from './state-db.js';
import type { CrucibleConfig, PathsConfig, TrialRecord, VerificationResult } from '../../types.js';
import { readLedgerEntries, readLedgerEntriesSafe, RUNTIME_COST_REPORT_REL_PATH } from '../../observability/cost/usage-cost-core.js';
import { computeOverviewCostTotals, formatOverviewCostLineFromTotals } from '../../observability/cost/usage-cost-report.js';
import { readTaskStatus, statusPath, type ActiveTaskStatus, type TaskPhase } from './task-status-reader.js';
export { readTaskStatus, type ActiveTaskStatus, type TaskPhase };
import { countProductionLines, isProductionFileRel } from '../../verification/evidence/production-lines.js';
import { listRegisteredWorktreeSlugs } from '../../execution/worktree/worktree-discovery.js';

export const OVERVIEW_FILE_NAME = 'overview.md';
export const RUNTIME_OVERVIEW_REL_PATH = '.crucible-runtime/overview.md';
export const MAX_OVERVIEW_LINES = 80;
const MAX_RECENT_ACCEPTED_DATA = 20;
const MAX_RECENT_ACCEPTED_MD = 5;
export const FALLBACK_SKILL_MD = INIT_SKILL_MD;

function buildInitProjectOntologyMd(root: string, paths: { srcDir: string; testsDir: string }): string {
  const appliesTo = [`${paths.srcDir}/**`];
  if (fs.existsSync(path.join(root, paths.testsDir))) {
    appliesTo.push(`${paths.testsDir}/**`);
  }
  return [
    '# Ontology: Project',
    '',
    '- **Status:** active',
    `- **AppliesTo:** ${appliesTo.join(', ')}`,
    '- **Rubrics:** review.*',
    '',
    '## Concepts',
    '',
    '- `ProjectModule` | Core source and test modules governed by this review contract.',
    '',
    '## Invariants',
    '',
    '- [blocking] `PROJECT_INV_1` | Public interfaces, input validation, and error handling remain deterministic and tested.',
    '',
    '## Quality Checks',
    '',
    '- [blocking] `PROJECT_CHK_1` | Targeted tests and type checks pass cleanly for every modified module.',
    '',
    '## Metrics',
    '',
    '## Playbook',
    '',
  ].join('\n');
}

function listDirectMarkdownFiles(absDir: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => !entry.isSymbolicLink() && entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

const PHASE_BADGES: Record<TaskPhase, string> = {
  STARTED: '📝 **作業中 (IN_PROGRESS)**',
  WORKER_RUNNING: '🔨 **実装中 (RUNNING)**',
  VERIFIED_READY: '✅ **承認待ち (READY)**',
  VERIFY_FAILED: '⚠️ **詰まり (VERIFY_FAILED)**',
  REVIEW_RUNNING: '🔬 **監査中 (REVIEW_RUNNING)**',
  REVIEW_PASSED: '🟢 **監査OK・承認待ち (REVIEW_PASSED)**',
  REVIEW_ACTION_NEEDED: '🛑 **要対応 (REVIEW_ACTION_NEEDED)**',
};

const ACTION_TEXT: Record<TaskPhase, (slug: string, status?: ActiveTaskStatus | null, trialsDir?: string) => string> = {
  STARTED: (s) => `実装中または検証待ちです。完了後に \`npm run crucible -- verify ${s}\` を実行してください。`,
  WORKER_RUNNING: () => 'Worktree 内で Antigravity Surgeon が自動実装・検証を実行中です。完了まで待機してください。',
  VERIFIED_READY: () => '通常検証 (`verify`) を通過済みです。このまま `accept` してよいですか？',
  VERIFY_FAILED: (s, st) => st?.lastExitReason === 'breaker'
    ? `\`forge-resume\` サーキットブレーカー発動 (${st.resumeCount ?? 0}回再開)。\`specs/${s}.md\` を分割するか、\`${st.lastLogPath ?? `.crucible-runtime/forge-logs/${s}.log`}\` を確認し、\`crucible pivot ${s} --reason "..."\` による方針転換または \`crucible discard ${s} --reason "..."\` を検討してください。`
    : st?.lastExitReason === 'timeout'
      ? `Surgeon がタイムアウトしました。保存済み引き継ぎメモ (\`.crucible-runtime/forge-logs/${s}-handoff.md\`) とログ (\`${st.lastLogPath ?? `.crucible-runtime/forge-logs/${s}.log`}\`) を確認し、\`crucible forge ${s}\` で引き継ぎ再開するか、必要に応じて \`specs/${s}.md\` を分割してください。`
      : (st?.verifyAttempts ?? 0) >= 2
      ? `検証失敗が ${st!.verifyAttempts} 回連続しています。\`crucible pivot ${s} --reason "..."\` で構造転換を診断するか、\`crucible consult "..." --slug ${s}\` (\`/codex\`) による原因調査・早期 \`discard\`、またはブラインド監査 (\`blind\`) を検討してください。`
      : `Antigravity単体の自動修正で解消しませんでした。\`crucible consult "..." --slug ${s}\` (\`/codex\`) で調査するか、ブラインド監査 (\`blind\`) / \`discard\` を選択してください。`,
  REVIEW_RUNNING: () => 'ブラインド監査を実行中です。完了まで待機してください。',
  REVIEW_PASSED: () => 'ブラインド監査 (`blind`) を通過しました。このまま `accept` してよいですか？',
  REVIEW_ACTION_NEEDED: (s, _st, trialsDir = 'docs/trials') => `レビューで L4-L5 指摘があります (\`${trialsDir}/${s}.md\`)。指摘内容を確認し、\`crucible run ${s}\` で修正するか、\`crucible cancel ${s} --reason "..."\` で破棄してください。`,
};

const escCell = (text: string, maxLen = 72): string => Array.from(text.replace(/[\r\n|]+/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, maxLen).join('') || '-';
const gitOut = (cwd: string, args: string[]): string => {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  return res.status === 0 ? (res.stdout ?? '').trim() : '';
};
export { writeFileAtomic };

export const hasTaskStatusMirror = (repoRoot: string, slug: string): boolean =>
  fs.existsSync(statusPath(repoRoot, slug));

export const syncTaskStatusMirrorIfPresent = (repoRoot: string, status: ActiveTaskStatus): boolean => {
  const root = normalizeWinPath(repoRoot), safeSlug = assertSafeSlug(status.slug), file = statusPath(root, safeSlug);
  if (!fs.existsSync(file)) return false;
  const normalized: ActiveTaskStatus = { ...status, slug: safeSlug };
  writeFileAtomic(file, `${JSON.stringify(normalized, null, 2)}\n`);
  return true;
};

export const writeTaskStatus = (repoRoot: string, status: ActiveTaskStatus, event?: TaskStatusEventOption | false | null): void => {
  const root = normalizeWinPath(repoRoot), safeSlug = assertSafeSlug(status.slug);
  const normalized: ActiveTaskStatus = { ...status, slug: safeSlug };
  withStateDb(root, (db) => { db.upsertTaskStatus(normalized, event); });
  writeFileAtomic(statusPath(root, safeSlug), `${JSON.stringify(normalized, null, 2)}\n`);
};

/** Appends a standalone diagnostic event to SQLite `task_events` without truncating detail. */
export const recordTaskEvent = (repoRoot: string, input: TaskEventInput): TaskEventRecord =>
  withStateDb(normalizeWinPath(repoRoot), (db) => db.appendTaskEvent(input));

export const removeTaskStatus = (repoRoot: string, slug: string): void => {
  const root = normalizeWinPath(repoRoot), safeSlug = assertSafeSlug(slug);
  if (fs.existsSync(getStateDbPath(root))) {
    try { withStateDb(root, (db) => { db.deleteTaskStatus(safeSlug, { eventType: 'status_delete' }); }); } catch { /* ignore */ }
  }
  removeTaskStatusMirror(root, safeSlug);
};

/** Only remove the file after a caller has deleted the status in its own transaction. */
export const removeTaskStatusMirror = (repoRoot: string, slug: string): void => {
  const root = normalizeWinPath(repoRoot), safeSlug = assertSafeSlug(slug);
  try { fs.rmSync(statusPath(root, safeSlug), { force: true }); } catch { /* ignore */ }
};

/** Atomically updates gitignored `.crucible-runtime/status/<slug>.json` and optionally refreshes `overview.md`. */
export function updateTaskOverview(
  repoRoot: string,
  slug: string,
  patch: Partial<Omit<ActiveTaskStatus, 'slug'>> & { phase: TaskPhase; note: string },
  options?: { refreshOverview?: boolean; event?: TaskStatusEventOption | false | null },
): ActiveTaskStatus {
  const prev = readTaskStatus(repoRoot, slug), baseRef = patch.baseRef ?? prev?.baseRef, verification = patch.verification ?? prev?.verification, startedAt = patch.startedAt ?? prev?.startedAt;
  const lastConversationId = patch.lastConversationId !== undefined ? patch.lastConversationId : prev?.lastConversationId, initialHeadSha = patch.initialHeadSha !== undefined ? patch.initialHeadSha : prev?.initialHeadSha;
  const rawResume = patch.resumeCount !== undefined ? patch.resumeCount : prev?.resumeCount;
  const resumeCount = rawResume !== undefined && Number.isFinite(rawResume) && rawResume > 0 ? Math.trunc(rawResume) : undefined;
  const lastExitReason = patch.lastExitReason !== undefined ? patch.lastExitReason : prev?.lastExitReason;
  const lastLogPath = patch.lastLogPath !== undefined ? patch.lastLogPath : prev?.lastLogPath;
  const effortExcludedFailures = patch.effortExcludedFailures ?? prev?.effortExcludedFailures ?? 0;
  const next: ActiveTaskStatus = {
    ...(effortExcludedFailures > 0 && effortExcludedFailures <= (patch.verifyAttempts ?? prev?.verifyAttempts ?? 0) ? { effortExcludedFailures } : {}),
    slug, phase: patch.phase, note: patch.note, ...(baseRef ? { baseRef } : {}),
    headSha: patch.headSha !== undefined ? patch.headSha : (prev?.headSha ?? null), verifiedSha: patch.verifiedSha !== undefined ? patch.verifiedSha : (prev?.verifiedSha ?? null),
    verifyPassed: patch.verifyPassed !== undefined ? patch.verifyPassed : (prev?.verifyPassed ?? null), verifyAttempts: patch.verifyAttempts !== undefined ? patch.verifyAttempts : (prev?.verifyAttempts ?? 0),
    ...(lastConversationId !== undefined ? { lastConversationId } : {}), ...(initialHeadSha !== undefined ? { initialHeadSha } : {}),
    ...(resumeCount !== undefined ? { resumeCount } : {}), ...(lastExitReason ? { lastExitReason } : {}), ...(lastLogPath ? { lastLogPath } : {}),
    ...(verification ? { verification } : {}), ...(startedAt ? { startedAt } : {}), updatedAt: patch.updatedAt ?? new Date().toISOString(),
  };
  writeTaskStatus(repoRoot, next, options?.event);
  if (options?.refreshOverview !== false) writeOverviewSnapshot(repoRoot);
  return next;
}

function readTrialsDirect(root: string, trialsDir: string): TrialRecord[] {
  const bySlug = new Map<string, TrialRecord>();
  const dir = path.join(root, trialsDir);
  if (fs.existsSync(dir)) {
    for (const f of fs.readdirSync(dir).filter((name) => name.endsWith('.json'))) {
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        if (isPlainObject(parsed) && typeof parsed['slug'] === 'string' && SAFE_SLUG_PATTERN.test(parsed['slug'])) {
          bySlug.set(parsed['slug'], parsed as unknown as TrialRecord);
        }
      } catch { /* skip corrupt legacy JSON */ }
    }
  }
  if (fs.existsSync(getStateDbPath(root))) {
    try {
      const rows = withStateDb(root, (db) => db.listTrialRecords(), { readonly: true });
      for (const row of rows) {
        if (!SAFE_SLUG_PATTERN.test(row.slug)) continue;
        const existing = bySlug.get(row.slug);
        if (!existing || Date.parse(row.updatedAt) >= Date.parse(existing.updatedAt) || row.updatedAt >= existing.updatedAt) {
          bySlug.set(row.slug, row.trial);
        }
      }
    } catch { /* ignore */ }
  }
  return [...bySlug.values()];
}

function readDiscardsDirect(root: string, discardsDir: string): Array<{ file: string; slug: string; reason: string; dateIso: string; relPath: string }> {
  const items: Array<{ file: string; slug: string; reason: string; dateIso: string; relPath: string }> = [];
  const seenKeys = new Set<string>();
  if (fs.existsSync(getStateDbPath(root))) {
    try {
      const rows = withStateDb(root, (db) => db.listDiscardRecords(), { readonly: true });
      for (const row of rows) {
        const relPath = row.reportPath ?? `.crucible-runtime/discards/${row.slug}.md`;
        const file = path.posix.basename(relPath.replace(/\\/g, '/'));
        const dedupeKey = `${row.slug}\0${row.createdAt.slice(0, 16)}`;
        seenKeys.add(dedupeKey);
        items.push({
          file,
          slug: row.slug,
          reason: escCell(row.reason || 'See post-mortem', 80),
          dateIso: row.createdAt,
          relPath,
        });
      }
    } catch { /* ignore */ }
  }
  const dir = path.join(root, discardsDir);
  if (fs.existsSync(dir)) {
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort().reverse()) {
      const content = fs.readFileSync(path.join(dir, file), 'utf8');
      const slug = file.replace(/^\d{8}-\d{4}-/, '').replace(/\.md$/, '');
      const dateIso = /\*\*Date \(UTC\):\*\*\s*(\S+)/.exec(content)?.[1]?.trim() ?? '';
      const dedupeKey = `${slug}\0${dateIso.slice(0, 16)}`;
      if (dateIso && seenKeys.has(dedupeKey)) continue;
      items.push({
        file,
        slug,
        reason: escCell(/\*\*Reason:\*\*\s*(.+)/.exec(content)?.[1]?.trim() ?? 'See post-mortem', 80),
        dateIso,
        relPath: `${discardsDir}/${file}`,
      });
    }
  }
  return items.sort((a, b) => (b.dateIso || b.file).localeCompare(a.dateIso || a.file));
}

function formatJstStamp(timestamps: string[]): string {
  const valid = timestamps.map((t) => Date.parse(t)).filter((ms) => Number.isFinite(ms));
  if (valid.length === 0) return 'init';
  const d = new Date(Math.max(...valid) + 9 * 3600_000), p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} JST`;
}

export interface OverviewCostSummary {
  grossUsd: number;
  grossJpy: number;
  subscriptionJpy: number;
  paidApiJpy: number;
  reworkRatePct: number;
  reportPath: string;
  line: string;
}

export interface OverviewActiveTaskItem {
  slug: string;
  phase: TaskPhase;
  verifyCol: string;
  blindCol: string;
  note: string;
  status: ActiveTaskStatus | null;
}

export interface OverviewActionItem {
  slug: string;
  kind: 'task' | 'post-accept-regression';
  phase?: TaskPhase;
  text: string;
}

export interface OverviewAcceptedItem {
  slug: string;
  commitSha: string;
  date: string;
  detail: string | null;
  deterministicPassed: boolean;
  blindLabel: string;
  grossJpy: number | null;
  reworkRatePct: number | null;
}

export interface OverviewDiscardItem {
  file: string;
  relPath: string;
  slug: string;
  reason: string;
  dateIso: string;
}

export interface OverviewPendingBlindItem {
  slug: string;
  pendingEvaluators: string[];
}

export const DEFAULT_STRUCTURAL_HOTSPOT_FILES = ['src/types.ts', 'src/config.ts', 'src/state-db.ts', 'src/infrastructure/database/state-db.ts', 'src/state-snapshot.ts', 'src/infrastructure/database/state-snapshot.ts', 'src/worktree.ts', 'src/execution/worktree/worktree.ts', 'src/verifier.ts', 'src/verification/evidence/verifier.ts', 'src/cli.ts', 'src/forge.ts', 'src/execution/forge/forge.ts', 'package.json', 'crucible.config.json', 'vscode-extension/package.json', 'scripts/run-tests.mjs'] as const;
export const DEFAULT_DRIFT_THRESHOLDS = { windowCommits: 10, hubChurnCommits: 3, additiveStreak: 5, hotspotHitRate: 0.5, minHotspotCommits: 3 } as const;
export interface RecentAcceptFileStat { filePath: string; addedLines: number; deletedLines: number; isProduction?: boolean; }
export interface RecentAcceptCommitStat { commitSha: string; slug: string; date: string; files: RecentAcceptFileStat[]; }
export interface OverviewStructuralHealth { windowCommits: number; rollingAdded: number; rollingDeleted: number; rollingNet: number; additiveStreak: number; hotspotHitCommits: number; hotspotHitRate: number; topChurnFiles: Array<{ filePath: string; touchCommits: number; netLines: number }>; driftWarnings: string[]; }
const normStat = (s: string): string => s.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, ''), signedLoc = (n: number): string => (n >= 0 ? `+${n}` : String(n));
const isRevertedSha = (h: string, rev: ReadonlySet<string>): boolean => { const l = h.trim().toLowerCase(); if (!l) return false; if (rev.has(l)) return true; for (const r of rev) if (l.startsWith(r) || r.startsWith(l)) return true; return false; };
/** Reads per-file numstat records for recent non-reverted `crucible: accept` commits (newest-first). */
export function readRecentAcceptCommitStats(repoRoot: string, cfg?: CrucibleConfig, maxCommits: number = DEFAULT_DRIFT_THRESHOLDS.windowCommits, revertedHashes?: ReadonlySet<string>): RecentAcceptCommitStat[] {
  const root = normalizeWinPath(repoRoot), limit = Math.max(1, Math.trunc(maxCommits));
  const raw = gitOut(root, ['-c', 'core.quotepath=false', 'log', '--grep=^crucible: accept ', '-m', '--first-parent', '-z', '-n', String(limit * 3), '--numstat', '--format=%x1e%H|%cs|%s']);
  if (!raw) return [];
  const reverted = revertedHashes ?? new Set([...gitOut(root, ['log', '--grep=^crucible: revert ', '--format=%B%x1e']).matchAll(/^Crucible-Reverted-Commit:\s*([0-9a-f]{7,64})\b/gim)].map((m) => m[1]!.toLowerCase()));
  const prodRoots = resolveProductionRoots(root, cfg?.loc, cfg?.paths), hotSet = new Set([...DEFAULT_STRUCTURAL_HOTSPOT_FILES, ...(cfg?.structureChecks?.hubFiles ?? [])].map((f) => normStat(f).toLowerCase()));
  const out: RecentAcceptCommitStat[] = [], seen = new Set<string>(), tokens = raw.split('\0');
  let cur: RecentAcceptCommitStat | null = null;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!.replace(/^[\r\n]+/, ''); if (!tok) continue;
    if (tok.startsWith('\x1e')) {
      if (cur && !seen.has(cur.slug)) { seen.add(cur.slug); out.push(cur); if (out.length >= limit) break; }
      const [hash = '', date = '', subj = ''] = tok.slice(1).split('|'), slug = subj.replace(/^crucible:\s*accept\s+/, '').trim();
      cur = hash && slug && !isRevertedSha(hash, reverted) && !seen.has(slug) ? { commitSha: hash, slug, date, files: [] } : null; continue;
    }
    const m = cur ? /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(tok) : null; if (!m || !cur) continue;
    let fp = m[3] ?? ''; if (fp === '') { if (i + 2 >= tokens.length) break; fp = tokens[i + 2]!.replace(/^[\r\n]+/, ''); i += 2; }
    const norm = normStat(fp), isProduction = Boolean(norm) && isProductionFileRel(norm, cfg?.loc, prodRoots);
    if (norm && (isProduction || hotSet.has(norm.toLowerCase()))) cur.files.push({ filePath: norm, addedLines: m[1] === '-' ? 0 : Number(m[1]), deletedLines: m[2] === '-' ? 0 : Number(m[2]), isProduction });
  }
  if (cur && out.length < limit && !seen.has(cur.slug)) out.push(cur);
  return out;
}
/** Computes compact rolling LOC, churn, hotspot, and drift summary from recent accept stats. */
export function summarizeOverviewStructuralHealth(commits: readonly RecentAcceptCommitStat[], hubFiles?: readonly string[]): OverviewStructuralHealth {
  const win = commits.slice(0, DEFAULT_DRIFT_THRESHOLDS.windowCommits), hotSet = new Set([...DEFAULT_STRUCTURAL_HOTSPOT_FILES, ...(hubFiles ?? [])].map((f) => normStat(f).toLowerCase()));
  let rollingAdded = 0, rollingDeleted = 0, additiveStreak = 0, streakOpen = true, hotspotHitCommits = 0, hotspotNet = 0;
  const churn = new Map<string, { filePath: string; touchCommits: number; netLines: number }>();
  for (const c of win) {
    let prodNet = 0, hitHotspot = false; const seen = new Set<string>();
    for (const f of c.files) {
      const fp = normStat(f.filePath), key = fp.toLowerCase(), net = f.addedLines - f.deletedLines;
      if (hotSet.has(key)) { hitHotspot = true; hotspotNet += net; } if (f.isProduction === false) continue;
      rollingAdded += f.addedLines; rollingDeleted += f.deletedLines; prodNet += net;
      const cur = churn.get(key) ?? { filePath: fp, touchCommits: 0, netLines: 0 }; cur.netLines += net; if (!seen.has(key)) { seen.add(key); cur.touchCommits += 1; } churn.set(key, cur);
    }
    if (hitHotspot) hotspotHitCommits += 1; if (streakOpen && prodNet > 0) additiveStreak += 1; else streakOpen = false;
  }
  const rollingNet = rollingAdded - rollingDeleted, hotspotHitRate = win.length > 0 ? hotspotHitCommits / win.length : 0;
  const sorted = [...churn.values()].sort((a, b) => (b.touchCommits - a.touchCommits) || (b.netLines - a.netLines) || a.filePath.localeCompare(b.filePath));
  const driftWarnings = sorted.filter((f) => f.touchCommits >= DEFAULT_DRIFT_THRESHOLDS.hubChurnCommits && f.netLines >= 0).slice(0, 2).map((f) => `hub_churn: ${f.filePath} (${f.touchCommits}x, ${signedLoc(f.netLines)})`);
  if (additiveStreak >= DEFAULT_DRIFT_THRESHOLDS.additiveStreak && rollingNet > 0) driftWarnings.push(`additive_streak: ${additiveStreak}件連続増加`);
  if (win.length >= DEFAULT_DRIFT_THRESHOLDS.minHotspotCommits && hotspotHitRate >= DEFAULT_DRIFT_THRESHOLDS.hotspotHitRate && hotspotNet >= 0) driftWarnings.push(`hotspot_hit_rate: ${Math.round(hotspotHitRate * 100)}%`);
  return { windowCommits: win.length, rollingAdded, rollingDeleted, rollingNet, additiveStreak, hotspotHitCommits, hotspotHitRate, topChurnFiles: sorted.slice(0, 3), driftWarnings };
}
/** Formats the compact (<= 4 lines) Structural Health band for `overview.md`. */
export const formatOverviewStructuralHealthLines = (h?: OverviewStructuralHealth | null): string[] => (!h || h.windowCommits === 0) ? ['## Structural Health', '- 直近の accept 履歴なし'] : ['## Structural Health', `- **直近${h.windowCommits}件**: 生産LOC \`${signedLoc(h.rollingNet)}\` (+${h.rollingAdded}/-${h.rollingDeleted}) | 連続増加: ${h.additiveStreak}件 | Hotspot命中: ${h.hotspotHitCommits}/${h.windowCommits} (${Math.round(h.hotspotHitRate * 100)}%)`, ...(h.topChurnFiles.length > 0 ? [`- **高チャーン**: ${h.topChurnFiles.map((f) => `\`${f.filePath}\` (${f.touchCommits}回, ${signedLoc(f.netLines)})`).join(', ')}`] : []), `- **ドリフト**: ${h.driftWarnings.length > 0 ? `⚠ ${h.driftWarnings.join(' / ')}` : 'なし'}`];

export interface OverviewHealthAlertBanner { uncertainClaims: number; failingTestFiles: number; testWallDurationMs: number | null; lines: string[]; }
function readOverviewHealthAlerts(root: string): OverviewHealthAlertBanner | null {
  let uncertainClaims = 0, failingTestFiles = 0, testWallDurationMs: number | null = null;
  const isUnc = (x: unknown): boolean => isPlainObject(x) && (x['uncertain'] === true || /^(unknown|uncertain|claimed)$/i.test(String(x['status'] ?? x['state'] ?? x['evidence'] ?? x['certainty'] ?? '')));
  if (fs.existsSync(getStateDbPath(root))) try {
    const raw = withStateDb(root, (db) => db.getCache('lifecycle_alerts_v1'), { readonly: true }), p: unknown = raw ? JSON.parse(raw) : null;
    if (Array.isArray(p)) uncertainClaims = p.filter((x) => !isPlainObject(x) || String(x['status'] ?? x['evidence'] ?? '') !== 'confirmed').length;
    else if (isPlainObject(p)) { const rc = p['uncertainClaimCount'] ?? p['uncertainCount'], nc = typeof rc === 'number' && Number.isFinite(rc) ? Math.max(0, Math.trunc(rc)) : 0; uncertainClaims = Math.max(nc, Array.isArray(p['uncertainClaims']) ? p['uncertainClaims'].length : Array.isArray(p['claims']) ? p['claims'].filter(isUnc).length : 0); }
  } catch { /* ignore unreadable cache */ }
  try {
    const p: unknown = JSON.parse(fs.readFileSync(path.join(root, '.crucible-runtime', 'test-profile.json'), 'utf8'));
    if (isPlainObject(p) && p['schemaVersion'] === 'crucible-test-profile-v1') {
      testWallDurationMs = typeof p['wallDurationMs'] === 'number' && Number.isFinite(p['wallDurationMs']) && p['wallDurationMs'] >= 0 ? Math.round(p['wallDurationMs']) : null;
      const files = Array.isArray(p['files']) ? p['files'] : Array.isArray(p['topSlowFiles']) ? p['topSlowFiles'] : [];
      failingTestFiles = files.filter((f) => isPlainObject(f) && typeof f['failed'] === 'number' && f['failed'] > 0).length;
    }
  } catch { /* missing/invalid test profile */ }
  const lines = [
    ...(uncertainClaims > 0 ? [`> ⚠ Lifecycle: ${uncertainClaims} uncertain claim(s) — run \`crucible brief\` or \`crucible doctor --md\`.`] : []),
    ...(failingTestFiles > 0 ? [`> ⚠ TestProfile: ${failingTestFiles} failing test file(s) — run \`crucible doctor --md\` or \`crucible brief\`.`] : []),
    ...(testWallDurationMs !== null && testWallDurationMs >= 120_000 ? [`> ⚠ TestProfile: slow test run (${Math.round(testWallDurationMs / 1000)}s >= 120s) — run \`crucible doctor --md\`.`] : []),
  ].slice(0, 3);
  return lines.length > 0 ? { uncertainClaims, failingTestFiles, testWallDurationMs, lines } : null;
}

export interface OverviewSnapshotData {
  updatedAt: string;
  branch: string;
  shortSha: string;
  productionLines: number;
  maxProductionLines: number;
  costSummary: OverviewCostSummary | null;
  healthAlerts?: OverviewHealthAlertBanner | null;
  structuralHealth?: OverviewStructuralHealth | null;
  activeTasks: OverviewActiveTaskItem[];
  actionItems: OverviewActionItem[];
  recentAccepted: OverviewAcceptedItem[];
  discards: OverviewDiscardItem[];
  pendingBlind: OverviewPendingBlindItem[];
}

type TaskLifecycle = 'active' | 'discarded' | 'merged';

/** Keep archived Git checkouts separate from current work. A running session still owns its checkout. */
export function readTaskLifecycles(root: string, slugs: readonly string[]): ReadonlyMap<string, TaskLifecycle> {
  if (!slugs.length || !fs.existsSync(getStateDbPath(root))) return new Map();
  try {
    return withStateDb(root, db => {
      const states = new Map<string, TaskLifecycle>();
      const running = new Set(db.listOrchestratorSessions({ status: 'RUNNING' }).map(s => s.slug));
      for (const slug of new Set(slugs)) {
        if (!SAFE_SLUG_PATTERN.test(slug)) continue;
        if (running.has(slug)) { states.set(slug, 'active'); continue; }
        // Prefer the current queue row over history if a slug has been issued again.
        const item = db.getOrchestratorItemBySlug(slug);
        const order = db.getWorkOrder(slug);
        if (order?.status === 'MERGED' || item?.stage === 'MERGED') states.set(slug, 'merged');
        else if (order?.status === 'CANCELLED' || item?.stage === 'DISCARDED') states.set(slug, 'discarded');
        else if (order || item) states.set(slug, 'active');
      }
      return states;
    }, { readonly: true });
  } catch {
    // Legacy or unavailable state must not hide a potentially active checkout.
    return new Map();
  }
}

function buildOverviewState(
  repoRoot: string,
  options?: { excludeWorktrees?: string[]; readonly?: boolean },
): { data: OverviewSnapshotData; specsDir: string } {
  const root = normalizeWinPath(repoRoot), excluded = new Set(options?.excludeWorktrees ?? []);
  const registeredSlugs = listRegisteredWorktreeSlugs(root).filter((slug) => !excluded.has(slug));
  let cfg: CrucibleConfig | undefined;
  try { cfg = loadConfig(root); } catch { /* fallback */ }
  const paths = resolveProjectPaths(root, cfg);
  const trials = readTrialsDirect(root, paths.trialsDir), trialBySlug = new Map(trials.map((t) => [t.slug, t])), allDiscards = readDiscardsDirect(root, paths.discardsDir);
  const lifecycles = readTaskLifecycles(root, [...registeredSlugs, ...trials.filter(t => t.pendingEvaluators?.length).map(t => t.slug)]);
  const activeSlugs = registeredSlugs.filter(slug => !lifecycles.has(slug) || lifecycles.get(slug) === 'active');
  const [rawSha = '', headCommitIso = '', rawDeco = ''] = gitOut(root, ['log', '-1', '--decorate=short', '--format=%h%x09%cI%x09%D']).split('\t');
  const shortSha = rawSha || 'unborn';
  const headRef = rawDeco.split(', ').find((tok) => tok.startsWith('HEAD -> '))?.slice('HEAD -> '.length);
  const branch = rawSha ? (headRef || (rawDeco ? 'HEAD' : gitOut(root, ['rev-parse', '--abbrev-ref', 'HEAD']) || 'main')) : 'main';
  const { lines: loc } = countProductionLines(root, cfg?.loc, cfg?.paths), maxLoc = cfg?.maxProductionLines ?? DEFAULT_CONFIG.maxProductionLines;

  const timestamps: string[] = [headCommitIso, ...trials.map((t) => t.updatedAt), ...allDiscards.map((d) => d.dateIso)];
  const activeTasks: OverviewActiveTaskItem[] = activeSlugs.map((slug) => {
    const st = readTaskStatus(root, slug, options?.readonly === true), trial = trialBySlug.get(slug);
    if (st?.updatedAt) timestamps.push(st.updatedAt);
    const phase: TaskPhase = st?.phase ?? (trial ? (trial.canMerge ? 'REVIEW_PASSED' : 'REVIEW_ACTION_NEEDED') : 'STARTED');
    const verifyCol = st?.verifyPassed === true ? 'PASS' : st?.verifyPassed === false ? `FAIL (${Math.max(1, st.verifyAttempts)}回失敗)` : trial ? (trial.deterministicPassed ? 'PASS' : 'FAIL') : '未実施';
    const needsReaudit = Boolean(trial && (trial.mergedCommitSha !== null || (st?.headSha && st.headSha !== trial.candidateCommitSha)));
    const roundTag = (trial?.roundCount ?? 1) >= 3 ? ` (R${trial!.roundCount})` : '';
    const truncTag = trial?.bundleTruncated ? ' (切詰)' : '';
    const blindCol = phase === 'REVIEW_RUNNING'
      ? '実行中'
      : trial
        ? `${needsReaudit ? '再監査要' : `${trial.overallRecommendation}${trial.pendingEvaluators.length > 0 ? ` (保留:${trial.pendingEvaluators.length})` : ''}`}${roundTag}${truncTag}`
        : '未実施';
    const specRel = resolveSpecRelPath(root, paths, slug);
    const note = escCell(st?.note || (fs.existsSync(path.join(root, specRel)) ? specRel : slug), 68);
    return { slug, phase, verifyCol, blindCol, note, status: st };
  });

  const actionItems: OverviewActionItem[] = activeTasks.slice(0, 4).map(({ slug, phase, status }) => {
    const trial = trialBySlug.get(slug);
    const matchingTrial = trial && (!status?.headSha || trial.candidateCommitSha === status.headSha) ? trial : undefined;
    if (phase === 'REVIEW_ACTION_NEEDED' && matchingTrial) {
      const minSev = cfg?.minBlockingSeverity ?? DEFAULT_CONFIG.minBlockingSeverity;
      const requiredIds = cfg?.evaluators.filter((e) => e.required).map((e) => e.id);
      const disposition = resolveEffectiveTrialDisposition(
        matchingTrial,
        minSev,
        requiredIds ? { requiredEvaluatorIds: requiredIds } : undefined,
      );
      return {
        slug,
        kind: 'task' as const,
        phase,
        text: describeBlindActionNeeded(slug, disposition, minSev, paths.trialsDir).actionItemText,
      };
    }
    const actionFormatter = ACTION_TEXT[phase] ?? ACTION_TEXT.STARTED;
    return {
      slug,
      kind: 'task' as const,
      phase,
      text: actionFormatter(slug, status, paths.trialsDir),
    };
  });
  for (const reg of trials.filter((t) => t.postMergeRegression)) {
    actionItems.push({
      slug: reg.slug,
      kind: 'post-accept-regression',
      text: `マージ後のクォータ再検証で L4-L5 指摘が検出されました (\`${paths.trialsDir}/${reg.slug}.md\`)。修正または見直しが必要です。`,
    });
  }

  const ledgerEntries = options?.readonly
    ? (fs.existsSync(getStateDbPath(root)) ? (() => { try { return withStateDb(root, (db) => db.listLedgerEntries(), { readonly: true }); } catch { return readLedgerEntriesSafe(root, cfg, { allowCreateDb: false }); } })() : readLedgerEntriesSafe(root, cfg, { allowCreateDb: false }))
    : readLedgerEntries(root, cfg), hasUsageEntries = ledgerEntries.some((e) => e.kind === 'usage');
  let costSummary: OverviewCostSummary | null = null;
  let slugTotals: Map<string, { grossJpy: number; reworkRatePct: number }> | null = null;
  if (hasUsageEntries) {
    const overviewCost = computeOverviewCostTotals(root, { ...(cfg ? { config: cfg } : {}), entries: ledgerEntries });
    const t = overviewCost.totals;
    costSummary = {
      grossUsd: t.grossUsd,
      grossJpy: t.grossJpy,
      subscriptionJpy: t.subscriptionJpy,
      paidApiJpy: t.paidApiJpy,
      reworkRatePct: t.reworkRatePct,
      reportPath: RUNTIME_COST_REPORT_REL_PATH,
      line: formatOverviewCostLineFromTotals(t),
    };
    slugTotals = overviewCost.bySlug;
  }

  const recentAccepted: OverviewAcceptedItem[] = [], seenAccepted = new Set<string>();
  const acceptedRows: Array<{ hash: string; date: string; secondParent: string; slug: string }> = [];
  const revertedCommitShas = new Set<string>();
  const isRevertedHash = (hash: string): boolean => {
    const lower = hash.trim().toLowerCase();
    if (!lower) return false;
    if (revertedCommitShas.has(lower)) return true;
    for (const r of revertedCommitShas) {
      if (lower.startsWith(r) || r.startsWith(lower)) return true;
    }
    return false;
  };
  if (rawSha) {
    const revertLogRaw = gitOut(root, ['log', '--grep=^crucible: revert ', '--format=%B%x1e']);
    for (const record of revertLogRaw.split('\x1e')) {
      for (const m of record.matchAll(/^Crucible-Reverted-Commit:\s*([0-9a-f]{7,64})\b/gim)) {
        revertedCommitShas.add(m[1]!.toLowerCase());
      }
    }
    for (const line of gitOut(root, ['log', '--grep=^crucible: accept ', '-n', String(MAX_RECENT_ACCEPTED_DATA * 3), '--format=%H|%cs|%P|%s']).split(/\r?\n/).filter(Boolean)) {
      const [hash = '', date = '', parents = '', subj = ''] = line.split('|'), slug = subj.replace(/^crucible:\s*accept\s+/, '').trim();
      if (!slug || !hash || isRevertedHash(hash) || seenAccepted.has(slug)) continue;
      seenAccepted.add(slug);
      acceptedRows.push({ hash, date, secondParent: parents.trim().split(/\s+/)[1] ?? '', slug });
      if (acceptedRows.length >= MAX_RECENT_ACCEPTED_DATA) break;
    }
  }
  const secondParents = [...new Set(acceptedRows.map((r) => r.secondParent).filter(Boolean))];
  const parentSubjects = new Map<string, string>();
  if (secondParents.length > 0) {
    for (const line of gitOut(root, ['log', '--no-walk', '--format=%H%x09%s', ...secondParents]).split(/\r?\n/).filter(Boolean)) {
      const tab = line.indexOf('\t');
      if (tab > 0) parentSubjects.set(line.slice(0, tab), line.slice(tab + 1));
    }
  }
  for (const { hash, date, secondParent, slug } of acceptedRows) {
    const detail = escCell((secondParent && parentSubjects.get(secondParent)) || '統合完了', 60), tr = trialBySlug.get(slug), sc = slugTotals?.get(slug) ?? null;
    recentAccepted.push({
      slug,
      commitSha: hash,
      date,
      detail,
      deterministicPassed: true,
      blindLabel: tr ? `Blind: ${tr.overallRecommendation}` : 'Blind: スキップ (通常)',
      grossJpy: sc ? sc.grossJpy : null,
      reworkRatePct: sc ? sc.reworkRatePct : null,
    });
  }
  for (const tr of trials.filter((t) => t.mergedCommitSha && !isRevertedHash(t.mergedCommitSha) && !seenAccepted.has(t.slug)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) {
    if (recentAccepted.length >= MAX_RECENT_ACCEPTED_DATA) break;
    const sc = slugTotals?.get(tr.slug) ?? null;
    recentAccepted.push({
      slug: tr.slug,
      commitSha: tr.mergedCommitSha!,
      date: tr.updatedAt.slice(0, 10),
      detail: null,
      deterministicPassed: tr.deterministicPassed,
      blindLabel: `Blind: ${tr.overallRecommendation}`,
      grossJpy: sc ? sc.grossJpy : null,
      reworkRatePct: sc ? sc.reworkRatePct : null,
    });
  }

  const discards: OverviewDiscardItem[] = allDiscards.slice(0, 5).map((d) => ({
    file: d.file,
    slug: d.slug,
    reason: d.reason,
    dateIso: d.dateIso,
    relPath: d.relPath,
  }));
  const pendingBlind: OverviewPendingBlindItem[] = trials
    .filter((t) => lifecycles.get(t.slug) !== 'discarded' && t.pendingEvaluators.length > 0)
    .sort((a, b) => a.slug.localeCompare(b.slug))
    .slice(0, 5)
    .map((t) => ({ slug: t.slug, pendingEvaluators: t.pendingEvaluators }));

  return {
    data: {
      updatedAt: formatJstStamp(timestamps),
      branch,
      shortSha,
      productionLines: loc,
      maxProductionLines: maxLoc,
      costSummary,
      healthAlerts: readOverviewHealthAlerts(root),
      structuralHealth: rawSha ? summarizeOverviewStructuralHealth(readRecentAcceptCommitStats(root, cfg, DEFAULT_DRIFT_THRESHOLDS.windowCommits, revertedCommitShas), cfg?.structureChecks?.hubFiles) : null,
      activeTasks,
      actionItems,
      recentAccepted: recentAccepted.slice(0, MAX_RECENT_ACCEPTED_DATA),
      discards,
      pendingBlind,
    },
    specsDir: paths.specsDir,
  };
}

/** Builds structured overview snapshot data from SQLite state, Git history, and trial/discard files. */
export function buildOverviewData(repoRoot: string, options?: { excludeWorktrees?: string[]; readonly?: boolean }): OverviewSnapshotData {
  return buildOverviewState(repoRoot, options).data;
}

/** Formats a compact (<= 80 lines) shared Markdown overview from precomputed `OverviewSnapshotData`. */
export function formatOverviewMarkdownFromData(data: OverviewSnapshotData, specsDir = 'specs'): string {
  const locDisplay = data.maxProductionLines > 0 ? `${data.productionLines} / ${data.maxProductionLines} LOC` : `${data.productionLines} LOC (無制限)`;
  const activeRows = data.activeTasks.slice(0, 4).map((t) => `| \`${t.slug}\` | ${PHASE_BADGES[t.phase]} | ${t.verifyCol} | ${t.blindCol} | ${t.note} |`);
  const actions = data.actionItems.slice(0, 6).map((a) => `- [ ] **\`${a.slug}\`**: ${a.text}`);
  const accepted = data.recentAccepted.slice(0, MAX_RECENT_ACCEPTED_MD).map((item) => {
    const jpyBadge = item.grossJpy !== null ? ` \`¥${Math.round(item.grossJpy).toLocaleString('en-US')}\`` : '';
    const reworkTag = item.reworkRatePct !== null ? ` [手戻り${item.reworkRatePct.toFixed(0)}%]` : '';
    return `- \`${item.date}\`${jpyBadge} **\`${item.slug}\`** (\`${item.commitSha.slice(0, 7)}\`) — Verify: ${item.deterministicPassed ? 'PASS' : 'FAIL'} / ${item.blindLabel}${item.detail ? ` — ${item.detail}` : ''}${reworkTag}`;
  });
  const out: string[] = [
    '# Crucible Overview', '', `- **最終更新**: ${data.updatedAt} | **Base (\`${data.branch}\`)**: \`${data.shortSha}\` | **コア行数**: \`${locDisplay}\``,
    ...(data.costSummary ? [data.costSummary.line] : []), ...(data.healthAlerts?.lines.length ? data.healthAlerts.lines.slice(0, 3) : []), '', ...formatOverviewStructuralHealthLines(data.structuralHealth), '', '## 1. 進行中・確認待ちタスク (Active Tasks)',
    ...(data.activeTasks.length === 0 ? ['- 進行中のタスクはありません。'] : ['| タスク (`slug`) | 状態 | 通常検証 (`verify`) | ブラインド監査 (`blind`) | 概要・最新メモ |', '| :--- | :--- | :---: | :---: | :--- |', ...activeRows, ...(data.activeTasks.length > 4 ? [`- ... (+${data.activeTasks.length - 4}件; \`.crucible-runtime/worktrees/\` を参照)`] : [])]),
    '', '## 2. チャットでの相談・判断事項 (Action Items)', ...(actions.length > 0 ? actions : [`- 現在判断待ちの項目はありません。次のタスクの仕様 (\`${specsDir}/<slug>.md\`) を相談できます。`]),
    '', '## 3. 直近の完了タスク (Recent Accepted - 最新5件)', ...(accepted.length > 0 ? accepted : ['- なし']),
    '', '## 4. 廃棄ログ・再発防止メモ (Discarded Guardrails - 最新5件)', ...(data.discards.length > 0 ? data.discards.map((d) => `- **\`${d.slug}\`**: ${d.reason} (\`${d.relPath}\`)`) : ['- なし']),
    '', '## 5. クォータ回復待ちの再検証 (Deferred Blind Quota)', ...(data.pendingBlind.length > 0 ? data.pendingBlind.map((t) => `- **\`${t.slug}\`**: 保留モデル \`[${t.pendingEvaluators.join(', ')}]\` → \`npm run crucible -- reverify ${t.slug}\``) : ['- なし']),
  ];
  return `${out.slice(0, MAX_OVERVIEW_LINES - 1).join('\n')}\n`;
}

/** Renders a compact (<= 80 lines) shared Markdown overview for Consultation-Room visibility. */
export function renderOverviewMarkdown(repoRoot: string, options?: { excludeWorktrees?: string[]; readonly?: boolean }): string {
  const { data, specsDir } = buildOverviewState(repoRoot, options);
  return formatOverviewMarkdownFromData(data, specsDir);
}

/** Writes `.crucible-runtime/overview.md` and SQLite `runtime_cache` (`overview_md`) deterministically. */
export function writeOverviewSnapshot(repoRoot: string, options?: { excludeWorktrees?: string[] }): string {
  const root = normalizeWinPath(repoRoot);
  const md = renderOverviewMarkdown(root, options);
  withStateDb(root, (db) => { db.setCache('overview_md', md); });
  writeFileAtomic(path.join(root, RUNTIME_OVERVIEW_REL_PATH), md);
  return RUNTIME_OVERVIEW_REL_PATH;
}

/** Scaffolds Crucible config, CRUCIBLE.md, SQLite state DB, `.crucible-runtime/overview.md`, and skill without touching project AGENTS.md/CLAUDE.md. */
export function initWorkspace(repoRoot: string): { created: string[]; refreshed: string[]; preserved: string[] } {
  const root = normalizeWinPath(repoRoot), created: string[] = [], refreshed: string[] = [], preserved: string[] = [];
  const paths = resolveProjectPaths(root);
  for (const dir of [paths.specsDir, paths.discardsDir, paths.trialsDir, path.join('.agents', 'skills', 'crucible')]) fs.mkdirSync(path.join(root, dir), { recursive: true });
  const writeIfMissing = (relPath: string, content: string): void => {
    const abs = path.join(root, relPath);
    if (fs.existsSync(abs)) preserved.push(relPath); else { fs.writeFileSync(abs, content, 'utf8'); created.push(relPath); }
  };
  const hasNodeOrTs = fs.existsSync(path.join(root, 'package.json')) || fs.existsSync(path.join(root, 'tsconfig.json'));
  const isPolyglotNative = !hasNodeOrTs && fs.readdirSync(root).some((n) => { const l = n.toLowerCase(); return l === 'project.godot' || l.endsWith('.sln') || l.endsWith('.slnx') || l.endsWith('.csproj'); });
  const detectedPaths: PathsConfig = {
    ...(paths.specsDir !== 'specs' ? { specs: paths.specsDir } : {}),
    ...(paths.docsDir !== 'docs' ? { docs: paths.docsDir } : {}),
    ...(paths.srcDir !== 'src' ? { src: paths.srcDir } : {}),
    ...(paths.testsDir !== 'tests' ? { tests: paths.testsDir } : {}),
  };
  const cfgPayload = {
    ...DEFAULT_CONFIG,
    ...(isPolyglotNative ? { defaultReviewMode: 'audit' as const } : {}),
    ...(Object.keys(detectedPaths).length > 0 ? { paths: detectedPaths } : {}),
  };
  writeIfMissing(CONFIG_FILE_NAME, `${JSON.stringify(cfgPayload, null, 2)}\n`);
  writeIfMissing(CRUCIBLE_DOC_FILE_NAME, INIT_CRUCIBLE_MD);
  writeIfMissing('.agents/skills/crucible/SKILL.md', INIT_SKILL_MD);
  for (const dir of [paths.specsDir, paths.trialsDir, paths.discardsDir]) {
    const keepRel = `${dir}/.gitkeep`;
    const keepAbs = path.join(root, keepRel);
    if (fs.existsSync(keepAbs)) {
      preserved.push(keepRel);
    } else if (fs.readdirSync(path.join(root, dir)).length === 0) {
      fs.writeFileSync(keepAbs, '', 'utf8');
      created.push(keepRel);
    }
  }

  let existingCfg: CrucibleConfig | undefined;
  try { existingCfg = loadConfig(root); } catch { /* ignore absent/invalid config */ }
  const rubricsDir = existingCfg?.e2e?.criteria?.dir ? resolveRubricConfig(existingCfg.e2e.criteria).dir : `${paths.docsDir}/rubrics`;
  const ontologyDir = existingCfg?.rules?.dir ? assertSafeRelPath(existingCfg.rules.dir, 'ontology.dir') : `${paths.docsDir}/ontology`;
  const existingRubrics = listDirectMarkdownFiles(path.join(root, rubricsDir));
  if (existingRubrics.length === 0) {
    const rubricRel = `${rubricsDir}/review.md`;
    writeFileAtomic(path.join(root, rubricRel), scaffoldRubricMarkdown({ id: 'review', title: 'Project Review Contract' }));
    created.push(rubricRel);
  } else {
    for (const fileName of existingRubrics) preserved.push(`${rubricsDir}/${fileName}`);
  }
  const existingOntologies = listDirectMarkdownFiles(path.join(root, ontologyDir));
  if (existingOntologies.length === 0) {
    const ontologyRel = `${ontologyDir}/project.md`;
    writeFileAtomic(path.join(root, ontologyRel), buildInitProjectOntologyMd(root, paths));
    created.push(ontologyRel);
  } else {
    for (const fileName of existingOntologies) preserved.push(`${ontologyDir}/${fileName}`);
  }

  const gitignoreRel = '.gitignore', gitignoreAbs = path.join(root, gitignoreRel);
  if (!fs.existsSync(gitignoreAbs)) { fs.writeFileSync(gitignoreAbs, '.crucible-runtime/\n', 'utf8'); created.push(gitignoreRel); }
  else {
    const rawIgnore = fs.readFileSync(gitignoreAbs, 'utf8');
    if (/^\s*\/?\.crucible-runtime\/?\s*$/m.test(rawIgnore)) preserved.push(gitignoreRel);
    else { fs.writeFileSync(gitignoreAbs, `${rawIgnore}${rawIgnore.length === 0 || rawIgnore.endsWith('\n') ? '' : '\n'}.crucible-runtime/\n`, 'utf8'); refreshed.push(gitignoreRel); }
  }
  const dbExisted = fs.existsSync(getStateDbPath(root));
  withStateDb(root, (db) => { db.seedLegacyState({ usageLedgerRel: paths.usageLedgerRel, includeStatusJson: true }); });
  (dbExisted ? preserved : created).push(STATE_DB_REL_PATH);

  const overviewAbs = path.join(root, RUNTIME_OVERVIEW_REL_PATH);
  const renderedOverview = renderOverviewMarkdown(root);
  if (!fs.existsSync(overviewAbs)) {
    writeOverviewSnapshot(root);
    created.push(RUNTIME_OVERVIEW_REL_PATH);
  } else {
    const existingOverview = fs.readFileSync(overviewAbs, 'utf8');
    if (existingOverview === renderedOverview) {
      withStateDb(root, (db) => { db.setCache('overview_md', renderedOverview); });
      preserved.push(RUNTIME_OVERVIEW_REL_PATH);
    } else {
      writeOverviewSnapshot(root);
      refreshed.push(RUNTIME_OVERVIEW_REL_PATH);
    }
  }
  return { created, refreshed, preserved };
}
