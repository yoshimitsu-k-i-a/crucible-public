import * as fs from 'node:fs';
import * as path from 'node:path';
import { DEFAULT_CONFIG, isPlainObject, loadConfig, normalizeWinPath, resolveProjectPaths, SAFE_SLUG_PATTERN } from '../../config.js';
import { auditKnowledgeStore, DEFAULT_KNOWLEDGE_DIR } from '../../intelligence/knowledge/knowledge-store.js';
import { resolveOntologyConfig } from '../../governance/ontology/ontology-catalog.js';
import { resolveRubricConfig } from '../../verification/review/rubric-catalog.js';
import { getStateDbPath, withStateDb, type StateDbHandle } from '../../infrastructure/database/state-db.js';
import { readTaskLifecycles, type ActiveTaskStatus, type TaskPhase } from '../../infrastructure/database/state-snapshot.js';
import { buildSubsystemsBoardSnapshot, resolveSubsystemDefinitions } from '../../verification/evidence/subsystem-evidence.js';
import { collectTestHygieneSnapshot, resolveTestHygieneConfig } from '../../verification/evidence/test-hygiene.js';
import type { CrucibleConfig, ProviderKind, TestHygieneConfig, TestHygieneSnapshot, TrialRecord, VerifyCommandConfig } from '../../types.js';
import {
  computeUsageCostUsd, DEFAULT_USD_TO_JPY, formatDurationCompact, isSkippedVerifyStep, sanitizeVerifySteps,
  type LedgerEntry, type LifecycleLedgerEntry,
} from '../cost/usage-cost.js';
import { listRegisteredWorktreeSlugs, normalizeTrialRecord } from '../../execution/worktree/worktree.js';

export type HealthStatus = 'ok' | 'warn' | 'error';
export type HealthFindingCategory = 'verify' | 'review' | 'freshness' | 'runtime';

export interface DashboardHealthProbes {
  auditKnowledgeStore?: typeof auditKnowledgeStore;
  buildSubsystemsBoardSnapshot?: typeof buildSubsystemsBoardSnapshot;
}
export interface BuildDashboardHealthOptions { config?: CrucibleConfig; nowMs?: number; probes?: DashboardHealthProbes; }
export interface DashboardHealthAmbientTopBottleneck {
  severity: HealthStatus; source: 'verify-step' | 'rework' | 'none'; label: string; detail: string;
}
export interface DashboardHealthAmbient {
  actionNeededCount: number;
  topBottleneck: DashboardHealthAmbientTopBottleneck;
  healthSummary: { status: HealthStatus; issueCount: number; headline: string };
}
export interface DashboardHealthVerifyStep {
  step: string; runs: number; failures: number; failureRatePct: number;
  totalDurationMs: number; avgDurationMs: number; maxDurationMs: number; sharePct: number; status: HealthStatus;
}
export interface DashboardHealthVerification {
  steps: DashboardHealthVerifyStep[];
  totalAiDurationMs: number; totalVerifyDurationMs: number; verifyTimeSharePct: number;
  reworkRatePct: number; discardCount: number;
}
export interface DashboardHealthEvaluatorInfo {
  id: string; label: string; provider: ProviderKind; model: string;
  required: boolean; quotaExempt: boolean; hasQuotaFallback: boolean;
}
export interface DashboardHealthDeferredTrial { slug: string; evaluators: string[]; updatedAt: string; }
export interface DashboardHealthTrialsSummary {
  total: number; passed: number; actionNeeded: number; deferredQuota: number;
  consensusRuns: number; fallbackUsedCount: number;
}
export interface DashboardHealthBlindAndEvaluators {
  configuredEvaluators: DashboardHealthEvaluatorInfo[];
  deferredQuotaCount: number;
  deferredQuotaTrials: DashboardHealthDeferredTrial[];
  trialsSummary: DashboardHealthTrialsSummary;
}
export interface DashboardHealthFreshness {
  knowledge: { total: number; fresh: number; warning: number; stale: number; deprecated: number };
  subsystems: { total: number; fresh: number; stale: number; missing: number };
}
export interface DashboardHealthStalledTask { slug: string; phase: TaskPhase; updatedAt: string; ageMs: number; }
export interface DashboardHealthRuntimeHygiene {
  hasStateDb: boolean; stateDbSizeBytes: number | null;
  worktrees: {
    activeCount: number; orphanCount: number; orphanSlugs: string[];
    retainedCount?: number; retainedSlugs?: string[];
  };
  stalledTasks: DashboardHealthStalledTask[];
}
export interface DashboardHealthFinding {
  id: string; category: HealthFindingCategory; severity: 'warn' | 'error';
  title: string; detail: string; recommendedCommand?: string;
}
export interface DashboardHealthSnapshot {
  generatedAt: string; overallStatus: HealthStatus; ambient: DashboardHealthAmbient;
  verification: DashboardHealthVerification; blindAndEvaluators: DashboardHealthBlindAndEvaluators;
  freshness: DashboardHealthFreshness; runtimeHygiene: DashboardHealthRuntimeHygiene;
  findings: DashboardHealthFinding[];
}
export interface WorkspaceHarnessLayerCounts {
  specs: number; knowledge: number; ontology: number;
  rubrics: number; subsystems: number; trials: number; discards: number;
}
export interface WorkspaceHarnessUtilization {
  counts: WorkspaceHarnessLayerCounts;
  e2eEnabled: boolean;
  hasRubrics: boolean;
  hasOntology: boolean;
  hasKnowledge: boolean;
  hasConfiguredSubsystems: boolean;
  activeLayers: string[];
  idleLayers: string[];
}
export interface DoctorCostSplitSummary {
  grossJpy: number; execJpy: number; consultJpy: number;
  execRuns: number; consultRuns: number; execSharePct: number; consultSharePct: number;
}
export interface DoctorTestProfileFileEntry {
  file: string; durationMs: number; tests?: number; failed?: number;
}
export interface DoctorTestProfileSummary {
  recordedAt: string; mode: 'full' | 'scoped' | 'skipped'; reason: string;
  selectedFileCount: number; totalFileCount: number; wallDurationMs: number; totalFileDurationMs: number;
  topSlowFiles: DoctorTestProfileFileEntry[];
}
export interface DoctorDiagnosticsSnapshot {
  harness: WorkspaceHarnessUtilization;
  health: DashboardHealthSnapshot;
  costSplit: DoctorCostSplitSummary;
  testProfile: DoctorTestProfileSummary | null;
  testQuality: TestHygieneSnapshot;
}

const STALLED_TASK_THRESHOLD_MS = 7_200_000;
const LATEST_TRIALS_LIMIT = 30;
const ACTION_NEEDED_PHASES = new Set<TaskPhase>(['VERIFIED_READY', 'REVIEW_PASSED', 'VERIFY_FAILED', 'REVIEW_ACTION_NEEDED']);
const VALID_TASK_PHASES = new Set<TaskPhase>([
  'STARTED', 'WORKER_RUNNING', 'VERIFIED_READY', 'VERIFY_FAILED', 'REVIEW_RUNNING', 'REVIEW_PASSED', 'REVIEW_ACTION_NEEDED',
]);

const safeLoadConfig = (root: string): CrucibleConfig => { try { return loadConfig(root); } catch { return DEFAULT_CONFIG; } };

function tryReadDbReadonly<T>(root: string, hasStateDb: boolean, fallback: T, fn: (db: StateDbHandle) => T): T {
  if (!hasStateDb) return fallback;
  try { return withStateDb(root, fn, { readonly: true }); } catch { return fallback; }
}

function statStateDb(root: string): { hasStateDb: boolean; stateDbSizeBytes: number | null } {
  try {
    const st = fs.statSync(getStateDbPath(root));
    return st.isFile() ? { hasStateDb: true, stateDbSizeBytes: st.size } : { hasStateDb: false, stateDbSizeBytes: null };
  } catch { return { hasStateDb: false, stateDbSizeBytes: null }; }
}

const sanitizeNonNegMs = (raw: unknown): number | undefined =>
  typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : undefined;

function normalizeLedgerEntry(entry: LedgerEntry): LedgerEntry {
  if (entry.kind !== 'usage') return entry;
  const durationMs = sanitizeNonNegMs(entry.durationMs);
  const verifySteps = sanitizeVerifySteps(entry.verifySteps);
  const verifyDurationMs = sanitizeNonNegMs(entry.verifyDurationMs);
  const copy = { ...entry };
  if (durationMs !== undefined) copy.durationMs = durationMs; else delete copy.durationMs;
  if (verifyDurationMs !== undefined) copy.verifyDurationMs = verifyDurationMs; else delete copy.verifyDurationMs;
  if (verifySteps !== undefined) copy.verifySteps = verifySteps; else delete copy.verifySteps;
  return copy;
}

function parseLedgerJsonlDirect(usagePath: string): LedgerEntry[] {
  let raw: string;
  try { raw = fs.readFileSync(usagePath, 'utf8'); } catch { return []; }
  const out: LedgerEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const p = JSON.parse(trimmed) as unknown;
      if (!isPlainObject(p)) continue;
      if ((p['kind'] !== 'usage' && p['kind'] !== 'lifecycle') || typeof p['id'] !== 'string' || !p['id'].trim()) continue;
      if (typeof p['timestamp'] !== 'string' || typeof p['slug'] !== 'string' || typeof p['feature'] !== 'string') continue;
      out.push(normalizeLedgerEntry(p as unknown as LedgerEntry));
    } catch { /* skip corrupt line */ }
  }
  return out;
}

function readLedgerEntriesReadonly(root: string, hasStateDb: boolean, usageLedgerRel: string): LedgerEntry[] {
  const dbEntries = tryReadDbReadonly<LedgerEntry[]>(root, hasStateDb, [], (db) => db.listLedgerEntries()).map(normalizeLedgerEntry);
  const usagePath = path.isAbsolute(usageLedgerRel) ? normalizeWinPath(usageLedgerRel) : path.join(root, usageLedgerRel);
  const seen = new Set<string>();
  const combined: Array<{ entry: LedgerEntry; idx: number }> = [];
  for (const list of [dbEntries, parseLedgerJsonlDirect(usagePath)]) {
    for (const entry of list) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      combined.push({ entry, idx: combined.length });
    }
  }
  combined.sort((a, b) => (a.entry.timestamp < b.entry.timestamp ? -1 : a.entry.timestamp > b.entry.timestamp ? 1 : a.idx - b.idx));
  return combined.map((x) => x.entry);
}

function readDiscardRecordsReadonly(root: string, discardsDir: string): Array<{ slug: string; timestamp: string }> {
  const records: Array<{ slug: string; timestamp: string }> = [];
  const seen = new Set<string>();
  if (fs.existsSync(getStateDbPath(root))) {
    try {
      for (const row of withStateDb(root, (db) => db.listDiscardRecords(), { readonly: true })) {
        if (!SAFE_SLUG_PATTERN.test(row.slug)) continue;
        seen.add(`${row.slug}\0${row.createdAt.slice(0, 16)}`);
        records.push({ slug: row.slug, timestamp: row.createdAt });
      }
    } catch { /* ignore */ }
  }
  const dir = path.join(root, discardsDir);
  let files: string[];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort(); } catch { return records; }
  for (const file of files) {
    const slug = file.replace(/^\d{8}-\d{4}-/, '').replace(/\.md$/, '');
    if (!SAFE_SLUG_PATTERN.test(slug)) continue;
    try {
      const abs = path.join(dir, file), content = fs.readFileSync(abs, 'utf8');
      const ts = /\*\*Date \(UTC\):\*\*\s*(\S+)/.exec(content)?.[1]?.trim() || fs.statSync(abs).mtime.toISOString();
      if (seen.has(`${slug}\0${ts.slice(0, 16)}`)) continue;
      records.push({ slug, timestamp: ts });
    } catch { /* skip unreadable discard */ }
  }
  return records;
}

function classifyReworkIds(entries: readonly LedgerEntry[]): Set<string> {
  const sorted = entries.map((e, idx) => ({ e, idx })).sort((a, b) => a.e.timestamp.localeCompare(b.e.timestamp) || a.idx - b.idx);
  const attemptOf = new Map<string, number>(), latestForge = new Map<string, number>(), firstImplConv = new Map<string, string>();
  const discards = new Map<string, Array<{ ts: string; order: number }>>();
  const tagged = sorted.map(({ e }, order) => {
    const attempt = attemptOf.get(e.slug) ?? 0, key = `${e.slug}:${attempt}`;
    if (e.kind === 'lifecycle') {
      attemptOf.set(e.slug, attempt + 1);
      if (e.event === 'cancel') discards.set(e.slug, [...(discards.get(e.slug) ?? []), { ts: e.timestamp, order }]);
      return { e, order, attempt, isResumeRole: false };
    }
    const isImpl = e.role === 'run' || e.role === 'worker' || e.role === 'run-resume';
    const convId = e.usage?.conversationId?.trim(), firstConvId = isImpl ? firstImplConv.get(key) : undefined;
    if (isImpl && convId && !firstConvId) firstImplConv.set(key, convId);
    if (e.role === 'run') latestForge.set(key, order);
    const isResumeRole = e.role === 'run-resume' || (e.role === 'worker' && Boolean(convId && firstConvId && convId !== firstConvId));
    return { e, order, attempt, isResumeRole };
  });
  const reworkIds = new Set<string>();
  for (const { e, order, attempt, isResumeRole } of tagged) {
    if (e.kind !== 'usage') continue;
    const isDiscarded = (discards.get(e.slug) ?? []).some((d) => d.ts > e.timestamp || (d.ts === e.timestamp && d.order > order));
    const isSupersededForge = e.role === 'run' && (latestForge.get(`${e.slug}:${attempt}`) ?? -1) > order;
    if (isDiscarded || isResumeRole || isSupersededForge || e.rework) reworkIds.add(e.id);
  }
  return reworkIds;
}

export interface StepLatencyThresholds {
  warnMs: number;
  errorMs: number;
}

export const DEFAULT_FAST_STEP_THRESHOLDS: StepLatencyThresholds = { warnMs: 30_000, errorMs: 120_000 };
export const DEFAULT_FULL_STEP_THRESHOLDS: StepLatencyThresholds = { warnMs: 120_000, errorMs: 300_000 };

/** Resolves per-step latency thresholds from `verifyCommands`, falling back to tier-aware defaults. */
export function resolveStepLatencyThresholds(
  step: string,
  verifyCommands?: readonly VerifyCommandConfig[],
): StepLatencyThresholds {
  const cmd = verifyCommands?.find((c) => c.name.trim() === step);
  const base = cmd?.tier === 'full' ? DEFAULT_FULL_STEP_THRESHOLDS : DEFAULT_FAST_STEP_THRESHOLDS;
  const rawWarn = typeof cmd?.warnMs === 'number' && Number.isFinite(cmd.warnMs) && cmd.warnMs > 0 ? cmd.warnMs : undefined;
  const rawError = typeof cmd?.errorMs === 'number' && Number.isFinite(cmd.errorMs) && cmd.errorMs > 0 ? cmd.errorMs : undefined;
  if (rawWarn !== undefined && rawError !== undefined) return { warnMs: rawWarn, errorMs: Math.max(rawError, rawWarn) };
  if (rawWarn !== undefined) return { warnMs: rawWarn, errorMs: Math.max(base.errorMs, rawWarn) };
  if (rawError !== undefined) return { warnMs: Math.min(base.warnMs, rawError), errorMs: rawError };
  return { ...base };
}

/** Classifies verify step health status against failure-rate rules and latency thresholds. */
export function classifyStepStatus(
  avgDurationMs: number,
  failureRatePct: number,
  runs: number,
  thresholds: StepLatencyThresholds = DEFAULT_FAST_STEP_THRESHOLDS,
): HealthStatus {
  if ((failureRatePct >= 50 && runs >= 2) || avgDurationMs >= thresholds.errorMs) return 'error';
  if ((failureRatePct >= 25 && runs >= 2) || avgDurationMs >= thresholds.warnMs) return 'warn';
  return 'ok';
}

function computeVerificationSection(
  root: string, cfg: CrucibleConfig, entries: readonly LedgerEntry[], discardsDir: string,
): { verification: DashboardHealthVerification; grossJpy: number } {
  const discardRecords = readDiscardRecordsReadonly(root, discardsDir);
  const mdDiscardsBySlug = new Map<string, number>(), ledgerDiscardsBySlug = new Map<string, number>();
  const lifecycleSlugs = new Set<string>(), usageSlugs = new Set<string>();
  for (const rec of discardRecords) mdDiscardsBySlug.set(rec.slug, (mdDiscardsBySlug.get(rec.slug) ?? 0) + 1);
  for (const e of entries) {
    if (e.kind === 'lifecycle') {
      lifecycleSlugs.add(e.slug);
      if (e.event === 'cancel') ledgerDiscardsBySlug.set(e.slug, (ledgerDiscardsBySlug.get(e.slug) ?? 0) + 1);
    } else if (e.kind === 'usage') usageSlugs.add(e.slug);
  }
  const syntheticDiscards: LifecycleLedgerEntry[] = [];
  for (const rec of discardRecords) {
    if (usageSlugs.has(rec.slug) && !lifecycleSlugs.has(rec.slug)) {
      syntheticDiscards.push({ id: `synthetic-discard:${rec.slug}:${syntheticDiscards.length}`, kind: 'lifecycle', timestamp: rec.timestamp, event: 'cancel', slug: rec.slug, feature: rec.slug });
    }
  }
  const allEntries = syntheticDiscards.length > 0 ? [...entries, ...syntheticDiscards] : entries;
  const reworkIds = classifyReworkIds(allEntries), usdToJpy = cfg.cost?.usdToJpy ?? DEFAULT_USD_TO_JPY;
  let grossJpy = 0, reworkJpy = 0, totalAiDurationMs = 0, totalVerifyDurationMs = 0;
  const stepMap = new Map<string, { runs: number; failures: number; totalDurationMs: number; maxDurationMs: number }>();

  for (const e of allEntries) {
    if (e.kind !== 'usage') continue;
    let jpy = 0;
    try { if (isPlainObject(e.usage)) jpy = computeUsageCostUsd(e.model, e.usage, cfg) * usdToJpy; } catch { jpy = 0; }
    if (!Number.isFinite(jpy) || jpy < 0) jpy = 0;
    grossJpy += jpy;
    if (reworkIds.has(e.id)) reworkJpy += jpy;
    totalAiDurationMs += typeof e.durationMs === 'number' && Number.isFinite(e.durationMs) && e.durationMs > 0 ? e.durationMs : 0;
    const validSteps = sanitizeVerifySteps(e.verifySteps);
    totalVerifyDurationMs += sanitizeNonNegMs(e.verifyDurationMs) ?? (validSteps ? validSteps.reduce((s, st) => s + st.durationMs, 0) : 0);
    if (validSteps) {
      for (const st of validSteps) {
        if (isSkippedVerifyStep(st)) continue;
        const cur = stepMap.get(st.step) ?? { runs: 0, failures: 0, totalDurationMs: 0, maxDurationMs: 0 };
        cur.runs += 1;
        if (!st.passed) cur.failures += 1;
        cur.totalDurationMs += st.durationMs;
        if (st.durationMs > cur.maxDurationMs) cur.maxDurationMs = st.durationMs;
        stepMap.set(st.step, cur);
      }
    }
  }

  const totalVerifyStepMs = [...stepMap.values()].reduce((s, v) => s + v.totalDurationMs, 0);
  const steps: DashboardHealthVerifyStep[] = [...stepMap.entries()]
    .map(([step, v]) => {
      const avgDurationMs = v.runs > 0 ? v.totalDurationMs / v.runs : 0;
      const failureRatePct = v.runs > 0 ? (v.failures / v.runs) * 100 : 0;
      const thresholds = resolveStepLatencyThresholds(step, cfg.verifyCommands);
      return {
        step, runs: v.runs, failures: v.failures, failureRatePct, totalDurationMs: v.totalDurationMs,
        avgDurationMs, maxDurationMs: v.maxDurationMs,
        sharePct: totalVerifyStepMs > 0 ? (v.totalDurationMs / totalVerifyStepMs) * 100 : 0,
        status: classifyStepStatus(avgDurationMs, failureRatePct, v.runs, thresholds),
      };
    })
    .sort((a, b) => b.totalDurationMs - a.totalDurationMs || a.step.localeCompare(b.step));

  let discardCount = 0;
  for (const slug of new Set<string>([...ledgerDiscardsBySlug.keys(), ...mdDiscardsBySlug.keys()])) {
    discardCount += Math.max(ledgerDiscardsBySlug.get(slug) ?? 0, mdDiscardsBySlug.get(slug) ?? 0);
  }
  const combinedDurationMs = totalAiDurationMs + totalVerifyDurationMs;
  return {
    verification: {
      steps, totalAiDurationMs, totalVerifyDurationMs,
      verifyTimeSharePct: combinedDurationMs > 0 ? (totalVerifyDurationMs / combinedDurationMs) * 100 : 0,
      reworkRatePct: grossJpy > 0 ? (reworkJpy / grossJpy) * 100 : 0,
      discardCount,
    },
    grossJpy,
  };
}

function readTrialsReadonly(root: string, hasStateDb: boolean, trialsDir: string): TrialRecord[] {
  const bySlug = new Map<string, TrialRecord>();
  const dir = path.join(root, trialsDir);
  let files: string[] = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort(); } catch { files = []; }
  for (const file of files) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')) as unknown;
      if (!isPlainObject(parsed)) continue;
      const slug = parsed['slug'];
      const hasCanMerge = typeof parsed['canMerge'] === 'boolean';
      const hasCanAccept = typeof parsed['canAccept'] === 'boolean';
      if (typeof slug === 'string' && SAFE_SLUG_PATTERN.test(slug) && (hasCanMerge || hasCanAccept) && typeof parsed['updatedAt'] === 'string') {
        const normalized = normalizeTrialRecord((hasCanMerge ? parsed : { ...parsed, canMerge: parsed['canAccept'] }) as unknown as TrialRecord);
        bySlug.set(normalized.slug, normalized);
      }
    } catch { /* skip malformed trial */ }
  }
  const dbTrials = tryReadDbReadonly<TrialRecord[]>(root, hasStateDb, [], (db) => db.listTrialRecords().map((r) => normalizeTrialRecord(r.trial)));
  for (const t of dbTrials) {
    const prev = bySlug.get(t.slug);
    if (!prev) { bySlug.set(t.slug, t); continue; }
    const am = Date.parse(t.updatedAt), bm = Date.parse(prev.updatedAt);
    if (Number.isFinite(am) && Number.isFinite(bm) ? am >= bm : t.updatedAt >= prev.updatedAt) {
      bySlug.set(t.slug, t);
    }
  }
  const trials = [...bySlug.values()];
  trials.sort((a, b) => {
    const am = Date.parse(a.updatedAt), bm = Date.parse(b.updatedAt);
    if (Number.isFinite(am) && Number.isFinite(bm) && bm !== am) return bm - am;
    return b.updatedAt.localeCompare(a.updatedAt) || a.slug.localeCompare(b.slug);
  });
  return trials;
}

const trialUsedFallback = (t: TrialRecord): boolean =>
  (Array.isArray(t.evaluatorResults) && t.evaluatorResults.some((ev) => Boolean(ev?.fallbackFrom))) ||
  Boolean(t.consensus && Array.isArray(t.consensus.rounds) && t.consensus.rounds.some((r) => Array.isArray(r.ballots) && r.ballots.some((b) => Boolean(b?.fallbackFrom))));

function readStatusJsonFiles(root: string): ActiveTaskStatus[] {
  const statusDir = path.join(root, '.crucible-runtime', 'status');
  let files: string[];
  try { files = fs.readdirSync(statusDir).filter((f) => f.endsWith('.json')).sort(); } catch { return []; }
  const out: ActiveTaskStatus[] = [];
  for (const file of files) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(statusDir, file), 'utf8')) as unknown;
      if (!isPlainObject(raw)) continue;
      const slug = raw['slug'], phase = raw['phase'], note = raw['note'], updatedAt = raw['updatedAt'];
      if (typeof slug !== 'string' || !SAFE_SLUG_PATTERN.test(slug.trim())) continue;
      if (typeof phase !== 'string' || !VALID_TASK_PHASES.has(phase as TaskPhase)) continue;
      if (typeof note !== 'string' || typeof updatedAt !== 'string' || !updatedAt.trim()) continue;
      out.push({
        slug: slug.trim(), phase: phase as TaskPhase,
        headSha: typeof raw['headSha'] === 'string' ? raw['headSha'] : null,
        verifiedSha: typeof raw['verifiedSha'] === 'string' ? raw['verifiedSha'] : null,
        verifyPassed: typeof raw['verifyPassed'] === 'boolean' ? raw['verifyPassed'] : null,
        verifyAttempts: typeof raw['verifyAttempts'] === 'number' && Number.isFinite(raw['verifyAttempts']) ? Math.max(0, Math.trunc(raw['verifyAttempts'])) : 0,
        note, updatedAt: updatedAt.trim(),
      });
    } catch { /* skip corrupt status file */ }
  }
  return out;
}

function readMergedTaskStatuses(root: string, hasStateDb: boolean): Map<string, ActiveTaskStatus> {
  const dbStatuses = tryReadDbReadonly<ActiveTaskStatus[]>(root, hasStateDb, [], (db) => db.listTaskStatuses());
  const bySlug = new Map<string, ActiveTaskStatus>();
  for (const st of [...dbStatuses, ...readStatusJsonFiles(root)]) {
    const prev = bySlug.get(st.slug);
    if (!prev) { bySlug.set(st.slug, st); continue; }
    const curMs = Date.parse(st.updatedAt), prevMs = Date.parse(prev.updatedAt);
    if (Number.isFinite(curMs) && Number.isFinite(prevMs) ? curMs > prevMs : st.updatedAt > prev.updatedAt) bySlug.set(st.slug, st);
  }
  return bySlug;
}

function listWorktreeSlugs(root: string): string[] {
  try {
    return fs.readdirSync(path.join(root, '.crucible-runtime', 'worktrees'), { withFileTypes: true })
      .filter((d) => d.isDirectory() && SAFE_SLUG_PATTERN.test(d.name)).map((d) => d.name).sort();
  } catch { return []; }
}

function readFreshness(root: string, cfg: CrucibleConfig, probes?: DashboardHealthProbes): { freshness: DashboardHealthFreshness; probeErrors: string[] } {
  const probeErrors: string[] = [];
  let knowledge = { total: 0, fresh: 0, warning: 0, stale: 0, deprecated: 0 };
  try {
    const audit = (probes?.auditKnowledgeStore ?? auditKnowledgeStore)({ repoRoot: root });
    knowledge = { total: audit.totalCards, fresh: audit.freshCount, warning: audit.unanchoredCount, stale: audit.staleCount, deprecated: audit.deprecatedCount };
  } catch (err: unknown) {
    probeErrors.push(`knowledge: ${err instanceof Error ? err.message : String(err)}`);
  }
  let subsystems = { total: 0, fresh: 0, stale: 0, missing: 0 };
  try {
    if (probes?.buildSubsystemsBoardSnapshot || resolveSubsystemDefinitions(root, cfg).length > 0) {
      const board = (probes?.buildSubsystemsBoardSnapshot ?? buildSubsystemsBoardSnapshot)(root, { config: cfg });
      subsystems = { total: board.totals.totalSubsystems, fresh: board.totals.freshCount, stale: board.totals.staleCount, missing: board.totals.missingCount };
    }
  } catch (err: unknown) {
    probeErrors.push(`subsystems: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { freshness: { knowledge, subsystems }, probeErrors };
}

function pickTopBottleneck(
  steps: readonly DashboardHealthVerifyStep[], reworkRatePct: number, grossJpy: number,
): DashboardHealthAmbientTopBottleneck {
  const rank = (s: HealthStatus): number => (s === 'error' ? 2 : s === 'warn' ? 1 : 0);
  const worst = steps.filter((s) => s.status !== 'ok').sort((a, b) =>
    (rank(b.status) - rank(a.status)) || (b.avgDurationMs - a.avgDurationMs) ||
    (b.failureRatePct - a.failureRatePct) || (b.totalDurationMs - a.totalDurationMs) || a.step.localeCompare(b.step),
  )[0];
  if (worst) {
    return {
      severity: worst.status, source: 'verify-step',
      label: `${worst.step} ${formatDurationCompact(worst.avgDurationMs).replace(/\s+/g, '')}`,
      detail: `avg ${formatDurationCompact(worst.avgDurationMs)}, fails ${worst.failures}/${worst.runs} (${worst.failureRatePct.toFixed(1)}%)`,
    };
  }
  if (reworkRatePct >= 20 && grossJpy > 0) {
    return {
      severity: reworkRatePct >= 40 ? 'error' : 'warn', source: 'rework',
      label: `rework ${reworkRatePct.toFixed(1)}%`, detail: `${reworkRatePct.toFixed(1)}% of cost spent on rework`,
    };
  }
  return { severity: 'ok', source: 'none', label: 'No bottlenecks', detail: 'Verify steps and rework within healthy thresholds' };
}

/** Builds a read-only, zero-dependency operational health snapshot for the Crucible dashboard. */
export function buildDashboardHealthSnapshot(repoRoot: string, options?: BuildDashboardHealthOptions): DashboardHealthSnapshot {
  const root = normalizeWinPath(repoRoot), cfg = options?.config ?? safeLoadConfig(root), paths = resolveProjectPaths(root, cfg);
  const nowMs = options?.nowMs !== undefined && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const generatedAt = new Date(nowMs).toISOString();
  const { hasStateDb, stateDbSizeBytes } = statStateDb(root);
  const { verification, grossJpy } = computeVerificationSection(root, cfg, readLedgerEntriesReadonly(root, hasStateDb, paths.usageLedgerRel), paths.discardsDir);
  const trials = readTrialsReadonly(root, hasStateDb, paths.trialsDir), trialBySlug = new Map<string, TrialRecord>(trials.map((t) => [t.slug, t]));

  const statusBySlug = readMergedTaskStatuses(root, hasStateDb);
  const onDiskSlugs = listWorktreeSlugs(root);
  const lifecycles = readTaskLifecycles(root, [...onDiskSlugs, ...statusBySlug.keys(), ...trials.filter(t => t.pendingEvaluators?.length).map(t => t.slug)]);
  const isRetired = (slug: string) => lifecycles.has(slug) && lifecycles.get(slug) !== 'active';
  const configuredEvaluators: DashboardHealthEvaluatorInfo[] = (cfg.evaluators ?? []).map((ev) => ({
    id: ev.id, label: ev.label, provider: ev.provider, model: ev.model,
    required: ev.required, quotaExempt: ev.quotaExempt, hasQuotaFallback: Boolean(ev.quotaFallback),
  }));
  const deferredQuotaTrials: DashboardHealthDeferredTrial[] = trials
    .filter((t) => lifecycles.get(t.slug) !== 'discarded' && Array.isArray(t.pendingEvaluators) && t.pendingEvaluators.length > 0)
    .map((t) => ({ slug: t.slug, evaluators: [...t.pendingEvaluators], updatedAt: t.updatedAt }));
  const recentTrials = trials.slice(0, LATEST_TRIALS_LIMIT);
  const trialsSummary: DashboardHealthTrialsSummary = {
    total: recentTrials.length,
    passed: recentTrials.filter((t) => t.canMerge && !t.postMergeRegression).length,
    actionNeeded: recentTrials.filter((t) => !t.canMerge || t.postMergeRegression).length,
    deferredQuota: recentTrials.filter((t) => Array.isArray(t.pendingEvaluators) && t.pendingEvaluators.length > 0).length,
    consensusRuns: recentTrials.filter((t) => Boolean(t.consensus && t.consensus.roundsExecuted > 0)).length,
    fallbackUsedCount: recentTrials.filter(trialUsedFallback).length,
  };

  const registeredSet = new Set(listRegisteredWorktreeSlugs(root));
  const retainedSlugs = onDiskSlugs.filter(slug => registeredSet.has(slug) && isRetired(slug));
  const orphanSlugs = onDiskSlugs.filter(slug => !registeredSet.has(slug)
    || (!lifecycles.has(slug) && !statusBySlug.has(slug) && !trialBySlug.has(slug)));
  const unregisteredSlugs = orphanSlugs.filter(slug => !registeredSet.has(slug));
  const untrackedRegisteredSlugs = orphanSlugs.filter(slug => registeredSet.has(slug));
  const worktrees = {
    activeCount: onDiskSlugs.length - orphanSlugs.length - retainedSlugs.length,
    orphanCount: orphanSlugs.length, orphanSlugs,
    ...(retainedSlugs.length ? { retainedCount: retainedSlugs.length, retainedSlugs } : {}),
  };

  for (const slug of statusBySlug.keys()) if (isRetired(slug)) statusBySlug.delete(slug);
  const effectivePhases = new Map<string, TaskPhase>();
  for (const [slug, st] of statusBySlug) effectivePhases.set(slug, st.phase);
  for (const slug of onDiskSlugs) {
    if (!isRetired(slug) && registeredSet.has(slug) && !effectivePhases.has(slug) && trialBySlug.has(slug)) {
      effectivePhases.set(slug, trialBySlug.get(slug)!.canMerge ? 'REVIEW_PASSED' : 'REVIEW_ACTION_NEEDED');
    }
  }

  const stalledTasks: DashboardHealthStalledTask[] = [];
  for (const st of statusBySlug.values()) {
    if (st.phase !== 'WORKER_RUNNING' && st.phase !== 'REVIEW_RUNNING') continue;
    const updatedMs = Date.parse(st.updatedAt), ageMs = Number.isFinite(updatedMs) ? nowMs - updatedMs : NaN;
    if (Number.isFinite(ageMs) && ageMs > STALLED_TASK_THRESHOLD_MS) {
      stalledTasks.push({ slug: st.slug, phase: st.phase, updatedAt: st.updatedAt, ageMs });
    }
  }
  stalledTasks.sort((a, b) => b.ageMs - a.ageMs || a.slug.localeCompare(b.slug));

  const { freshness, probeErrors } = readFreshness(root, cfg, options?.probes);
  const runtimeHygiene: DashboardHealthRuntimeHygiene = { hasStateDb, stateDbSizeBytes, worktrees, stalledTasks };
  const findings: DashboardHealthFinding[] = [];
  for (const step of verification.steps) {
    if (step.status !== 'ok') {
      findings.push({
        id: `verify-step:${step.step}`, category: 'verify', severity: step.status,
        title: `Verify step "${step.step}" ${step.status === 'error' ? 'critical bottleneck' : 'slow or flaky'}`,
        detail: `avg ${formatDurationCompact(step.avgDurationMs)}, fails ${step.failures}/${step.runs} (${step.failureRatePct.toFixed(1)}%)`,
        recommendedCommand: 'crucible metrics',
      });
    }
  }
  if (verification.reworkRatePct >= 20 && grossJpy > 0) {
    findings.push({
      id: 'verify-high-rework', category: 'verify', severity: verification.reworkRatePct >= 40 ? 'error' : 'warn',
      title: `High rework rate (${verification.reworkRatePct.toFixed(1)}%)`,
      detail: `${verification.reworkRatePct.toFixed(1)}% of cost went to rework (${verification.discardCount} discard(s)).`,
      recommendedCommand: 'crucible metrics',
    });
  }
  if (deferredQuotaTrials.length > 0) {
    findings.push({
      id: 'blind-deferred-quota', category: 'review', severity: 'warn',
      title: `${deferredQuotaTrials.length} trial(s) awaiting quota reverify`,
      detail: deferredQuotaTrials.map((t) => `${t.slug} (${t.evaluators.join(', ')})`).join('; '),
      recommendedCommand: 'crucible pending',
    });
  }
  if (freshness.knowledge.stale > 0) {
    findings.push({
      id: 'freshness-stale-knowledge', category: 'freshness', severity: 'warn',
      title: `${freshness.knowledge.stale} stale knowledge card(s)`,
      detail: `${freshness.knowledge.stale} of ${freshness.knowledge.total} knowledge card(s) have modified or missing anchors.`,
      recommendedCommand: 'crucible knowledge check',
    });
  }
  if (freshness.subsystems.stale > 0 || freshness.subsystems.missing > 0) {
    findings.push({
      id: 'freshness-subsystems', category: 'freshness', severity: 'warn',
      title: 'Subsystem evidence needs attention',
      detail: `${freshness.subsystems.stale} stale, ${freshness.subsystems.missing} missing of ${freshness.subsystems.total} subsystem(s).`,
      recommendedCommand: 'crucible subsystems',
    });
  }
  if (probeErrors.length > 0) {
    findings.push({
      id: 'freshness-probe-unknown', category: 'freshness', severity: 'warn',
      title: 'Freshness probe status unknown',
      detail: `Freshness probe failed (unknown): ${probeErrors.join('; ')}`,
      recommendedCommand: 'crucible doctor --md',
    });
  }
  if (worktrees.orphanCount > 0) {
    const detailParts: string[] = [];
    if (unregisteredSlugs.length > 0) detailParts.push(`Unregistered remnant directories (not in git worktree list): ${unregisteredSlugs.join(', ')}`);
    if (untrackedRegisteredSlugs.length > 0) detailParts.push(`Worktrees without status or trial record: ${untrackedRegisteredSlugs.join(', ')}`);
    findings.push({
      id: 'runtime-orphan-worktrees', category: 'runtime', severity: 'warn',
      title: `${worktrees.orphanCount} orphan worktree(s)`,
      detail: detailParts.join('; '),
      recommendedCommand: 'crucible doctor --md',
    });
  }
  if (stalledTasks.length > 0) {
    findings.push({
      id: 'runtime-stalled-tasks', category: 'runtime', severity: 'error',
      title: `${stalledTasks.length} stalled running task(s)`,
      detail: stalledTasks.map((t) => `${t.slug} (${t.phase}, ${formatDurationCompact(t.ageMs)})`).join('; '),
      recommendedCommand: 'crucible brief',
    });
  }
  if (!hasStateDb) {
    findings.push({
      id: 'runtime-missing-state-db', category: 'runtime', severity: 'warn',
      title: 'SQLite state DB missing',
      detail: 'No .crucible-runtime/crucible.db found; run crucible init or status commands to initialize.',
      recommendedCommand: 'crucible doctor --md',
    });
  }

  findings.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1));
  const overallStatus: HealthStatus = findings.some((f) => f.severity === 'error') ? 'error' : findings.some((f) => f.severity === 'warn') ? 'warn' : 'ok';
  let activeActionNeeded = 0;
  for (const phase of effectivePhases.values()) { if (ACTION_NEEDED_PHASES.has(phase)) activeActionNeeded += 1; }
  const headline = findings.length === 0 ? 'All systems healthy' : findings.length === 1 ? findings[0]!.title : `${findings[0]!.title} (+${findings.length - 1} more)`;

  return {
    generatedAt, overallStatus,
    ambient: {
      actionNeededCount: activeActionNeeded + deferredQuotaTrials.length,
      topBottleneck: pickTopBottleneck(verification.steps, verification.reworkRatePct, grossJpy),
      healthSummary: { status: overallStatus, issueCount: findings.length, headline },
    },
    verification,
    blindAndEvaluators: { configuredEvaluators, deferredQuotaCount: deferredQuotaTrials.length, deferredQuotaTrials, trialsSummary },
    freshness, runtimeHygiene, findings,
  };
}

/** Counts direct non-symlink regular files matching `ext` inside `absDir` (0 on missing/unreadable). */
export function countDirectFilesWithExt(absDir: string, ext: string): number {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let count = 0;
  for (const d of entries) {
    if (!d.isSymbolicLink() && d.isFile() && d.name.endsWith(ext)) count += 1;
  }
  return count;
}

/** Probes optional workspace harness layers via zero-LLM direct directory counts. */
export function inspectWorkspaceHarness(repoRoot: string, config?: CrucibleConfig): WorkspaceHarnessUtilization {
  const root = normalizeWinPath(repoRoot);
  const cfg = config ?? safeLoadConfig(root);
  const paths = resolveProjectPaths(root, cfg);
  let ontologyDir = 'docs/ontology';
  try { ontologyDir = resolveOntologyConfig(cfg.rules).dir; } catch { /* fallback default */ }
  let rubricDir = 'docs/rubrics';
  try { rubricDir = resolveRubricConfig(cfg.e2e?.criteria).dir; } catch { /* fallback default */ }
  const knowledgeDir = DEFAULT_KNOWLEDGE_DIR;

  let dbTrialCount = 0;
  let dbDiscardCount = 0;
  if (fs.existsSync(getStateDbPath(root))) {
    try {
      withStateDb(root, (db) => {
        dbTrialCount = db.listTrialRecords().length;
        dbDiscardCount = db.listDiscardRecords().length;
      }, { readonly: true });
    } catch { /* ignore */ }
  }
  const counts: WorkspaceHarnessLayerCounts = {
    specs: countDirectFilesWithExt(path.join(root, paths.specsDir), '.md'),
    knowledge: countDirectFilesWithExt(path.join(root, knowledgeDir), '.md'),
    ontology: countDirectFilesWithExt(path.join(root, ontologyDir), '.md'),
    rubrics: countDirectFilesWithExt(path.join(root, rubricDir), '.md'),
    subsystems: cfg.subsystems?.length ?? 0,
    trials: countDirectFilesWithExt(path.join(root, paths.trialsDir), '.json') + dbTrialCount,
    discards: countDirectFilesWithExt(path.join(root, paths.discardsDir), '.md') + dbDiscardCount,
  };
  const e2eEnabled = Boolean(cfg.e2e && cfg.e2e.enabled !== false && cfg.e2e.command?.trim());
  const activeLayers: string[] = [];
  const idleLayers: string[] = [];
  const layerOrder: Array<keyof WorkspaceHarnessLayerCounts> = [
    'specs', 'knowledge', 'ontology', 'rubrics', 'subsystems', 'trials', 'discards',
  ];
  for (const name of layerOrder) {
    const count = counts[name];
    if (count > 0) activeLayers.push(`${name}:${count}`);
    else idleLayers.push(`${name}:0`);
  }
  if (e2eEnabled) activeLayers.push('e2e:on');
  else idleLayers.push('e2e:off');

  return {
    counts,
    e2eEnabled,
    hasRubrics: counts.rubrics > 0,
    hasOntology: counts.ontology > 0,
    hasKnowledge: counts.knowledge > 0,
    hasConfiguredSubsystems: counts.subsystems > 0,
    activeLayers,
    idleLayers,
  };
}

/** Reads `.crucible-runtime/test-profile.json` (`crucible-test-profile-v1`) safely when present. */
export function readLatestTestProfileSummary(repoRoot: string): DoctorTestProfileSummary | null {
  const root = normalizeWinPath(repoRoot);
  const profilePath = path.join(root, '.crucible-runtime', 'test-profile.json');
  let raw: string;
  try {
    raw = fs.readFileSync(profilePath, 'utf8');
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  if (parsed['schemaVersion'] !== 'crucible-test-profile-v1') return null;
  const mode = parsed['mode'];
  if (mode !== 'full' && mode !== 'scoped' && mode !== 'skipped') return null;

  const nonNegInt = (v: unknown): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0;
  const nonNegMs = (v: unknown): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0;

  const rawFiles = Array.isArray(parsed['topSlowFiles'])
    ? parsed['topSlowFiles']
    : Array.isArray(parsed['files'])
      ? parsed['files']
      : [];
  const topSlowFiles: DoctorTestProfileFileEntry[] = [];
  for (const item of rawFiles) {
    if (topSlowFiles.length >= 5) break;
    if (!isPlainObject(item)) continue;
    const file = typeof item['file'] === 'string' ? item['file'].trim() : '';
    const durationMs = item['durationMs'];
    if (!file || typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) continue;
    const tests = typeof item['tests'] === 'number' && Number.isFinite(item['tests']) && item['tests'] >= 0
      ? Math.trunc(item['tests'])
      : undefined;
    const failed = typeof item['failed'] === 'number' && Number.isFinite(item['failed']) && item['failed'] >= 0
      ? Math.trunc(item['failed'])
      : undefined;
    topSlowFiles.push({
      file,
      durationMs: Math.round(durationMs),
      ...(tests !== undefined ? { tests } : {}),
      ...(failed !== undefined ? { failed } : {}),
    });
  }

  return {
    recordedAt: typeof parsed['recordedAt'] === 'string' ? parsed['recordedAt'] : '',
    mode,
    reason: typeof parsed['reason'] === 'string' ? parsed['reason'] : '',
    selectedFileCount: nonNegInt(parsed['selectedFileCount']),
    totalFileCount: nonNegInt(parsed['totalFileCount']),
    wallDurationMs: nonNegMs(parsed['wallDurationMs']),
    totalFileDurationMs: nonNegMs(parsed['totalFileDurationMs']),
    topSlowFiles,
  };
}

function buildMissingReviewContractFinding(harness: WorkspaceHarnessUtilization): DashboardHealthFinding | null {
  if (harness.hasRubrics && harness.hasOntology) return null;
  const cmds: string[] = [];
  if (!harness.hasRubrics) cmds.push('crucible rubric init review');
  if (!harness.hasOntology) cmds.push('crucible ontology init project');
  return {
    id: 'harness-missing-review-contract',
    category: 'freshness',
    severity: 'warn',
    title: 'Review contract not configured',
    detail: `Missing review contract layer(s); run ${cmds.join(' and ')} to configure.`,
    recommendedCommand: cmds[0] ?? 'crucible doctor --md',
  };
}

function buildTestHygieneFindings(
  snapshot: TestHygieneSnapshot,
  config?: TestHygieneConfig,
): DashboardHealthFinding[] {
  if (snapshot.mode === 'off') return [];
  const resolved = resolveTestHygieneConfig(config);
  const findings: DashboardHealthFinding[] = [];
  if (snapshot.productionLines > 0 && snapshot.testToProdRatio > resolved.maxTestToProdRatio) {
    findings.push({
      id: 'test-hygiene-ratio',
      category: 'verify',
      severity: 'warn',
      title: `High test-to-production LOC ratio (${snapshot.testToProdRatio.toFixed(2)}x)`,
      detail: `Tests total ${snapshot.testLines} LOC vs ${snapshot.productionLines} production LOC (threshold ${resolved.maxTestToProdRatio}x).`,
      recommendedCommand: 'crucible doctor --md',
    });
  }
  if (snapshot.oversizedTestFiles.length > 0) {
    const top = snapshot.oversizedTestFiles.slice(0, 3).map((f) => `${f.file} (${f.lines}L)`).join(', ');
    findings.push({
      id: 'test-hygiene-oversized-files',
      category: 'verify',
      severity: 'warn',
      title: `${snapshot.oversizedTestFiles.length} oversized test file(s)`,
      detail: `Exceeds ${resolved.maxLinesPerTestFile} lines: ${top}.`,
      recommendedCommand: 'crucible doctor --md',
    });
  }
  if (snapshot.totalMirrorFindings > 0) {
    const sample = snapshot.mirrorFindings.slice(0, 3).map((m) => `${m.file}:${m.line} (${m.kind})`).join(', ');
    findings.push({
      id: 'test-hygiene-mirror-patterns',
      category: 'verify',
      severity: 'warn',
      title: `${snapshot.totalMirrorFindings} potential test mirror pattern(s)`,
      detail: sample,
      recommendedCommand: 'crucible doctor --md',
    });
  }
  return findings;
}

/** Builds combined read-only diagnostics (harness utilization, health snapshot, cost split, test profile, test hygiene). */
export function buildDoctorDiagnostics(repoRoot: string, options?: BuildDashboardHealthOptions): DoctorDiagnosticsSnapshot {
  const root = normalizeWinPath(repoRoot);
  const cfg = options?.config ?? safeLoadConfig(root);
  const paths = resolveProjectPaths(root, cfg);
  const harness = inspectWorkspaceHarness(root, cfg);
  const baseHealth = buildDashboardHealthSnapshot(root, {
    config: cfg,
    ...(options?.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
  });
  const testQuality = collectTestHygieneSnapshot(root, cfg);
  const missingContractFinding = buildMissingReviewContractFinding(harness);
  const extraFindings: DashboardHealthFinding[] = [
    ...(missingContractFinding ? [missingContractFinding] : []),
    ...buildTestHygieneFindings(testQuality, cfg.testQuality),
  ];
  const health: DashboardHealthSnapshot = (() => {
    if (extraFindings.length === 0) return baseHealth;
    const findings = [...baseHealth.findings, ...extraFindings].sort((a, b) =>
      a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1,
    );
    const overallStatus: HealthStatus = findings.some((f) => f.severity === 'error') ? 'error' : 'warn';
    const headline = findings.length === 1 ? findings[0]!.title : `${findings[0]!.title} (+${findings.length - 1} more)`;
    return {
      ...baseHealth,
      overallStatus,
      ambient: {
        ...baseHealth.ambient,
        healthSummary: { status: overallStatus, issueCount: findings.length, headline },
      },
      findings,
    };
  })();
  const testProfile = readLatestTestProfileSummary(root);

  const { hasStateDb } = statStateDb(root);
  const entries = readLedgerEntriesReadonly(root, hasStateDb, paths.usageLedgerRel);
  const usdToJpy = cfg.cost?.usdToJpy ?? DEFAULT_USD_TO_JPY;
  let execJpy = 0;
  let consultJpy = 0;
  let execRuns = 0;
  let consultRuns = 0;
  for (const e of entries) {
    if (e.kind !== 'usage') continue;
    let jpy = 0;
    try {
      if (isPlainObject(e.usage)) jpy = computeUsageCostUsd(e.model, e.usage, cfg) * usdToJpy;
    } catch {
      jpy = 0;
    }
    if (!Number.isFinite(jpy) || jpy < 0) jpy = 0;
    const isConsult =
      e.slug === 'plan' ||
      e.slug === 'chat-import' ||
      e.role === 'plan' ||
      e.role === 'quick' ||
      e.role === 'chat';
    if (isConsult) {
      consultJpy += jpy;
      consultRuns += 1;
    } else {
      execJpy += jpy;
      execRuns += 1;
    }
  }
  const grossJpy = execJpy + consultJpy;
  const costSplit: DoctorCostSplitSummary = {
    grossJpy,
    execJpy,
    consultJpy,
    execRuns,
    consultRuns,
    execSharePct: grossJpy > 0 ? (execJpy / grossJpy) * 100 : 0,
    consultSharePct: grossJpy > 0 ? (consultJpy / grossJpy) * 100 : 0,
  };

  return { harness, health, costSplit, testProfile, testQuality };
}
