import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  assertSafeRelPath,
  assertSafeSlug,
  normalizeWinPath,
} from '../../config.js';
import {
  DEFAULT_DRIFT_THRESHOLDS,
  DEFAULT_STRUCTURAL_HOTSPOT_FILES,
  readRecentAcceptCommitStats,
  type RecentAcceptCommitStat,
  type RecentAcceptFileStat,
} from '../../infrastructure/database/state-snapshot.js';
import type { CrucibleConfig, TaskKind, TrialRecord, VerificationResult } from '../../types.js';
import type { ForgeExitReason } from '../../observability/cost/usage-cost.js';

export const DEFAULT_PLATEAU_VERIFY_ATTEMPTS = 2;
export const DEFAULT_PLATEAU_RESUME_COUNT = 2;
export const DEFAULT_PLATEAU_LOC_RATIO = 0.85;

function collapseSingleLine(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

export type CrossCommitDriftSignalKind = 'hub_churn' | 'additive_streak' | 'hotspot_hit_rate';
export type PlateauSignalKind = 'verify_streak' | 'resume_breaker' | 'loc_bloat' | 'blind_blocked' | CrossCommitDriftSignalKind;

export type AcceptedCommitFileChange = RecentAcceptFileStat;

export interface AcceptedCommitDriftSample {
  commitSha: string;
  slug?: string;
  date?: string;
  files: readonly AcceptedCommitFileChange[];
}

export interface CrossCommitDriftThresholds {
  windowCommits?: number;
  hubChurnCommits?: number;
  additiveStreak?: number;
  hotspotHitRate?: number;
  minHotspotCommits?: number;
}

export interface CrossCommitDriftInput {
  commits: readonly AcceptedCommitDriftSample[];
  hotspotFiles?: readonly string[];
  extraHotspotFiles?: readonly string[];
  thresholds?: CrossCommitDriftThresholds;
}

export interface FileChurnStat {
  filePath: string;
  touchCommits: number;
  addedLines: number;
  deletedLines: number;
  netLines: number;
  isHotspot: boolean;
}

export interface CrossCommitDriftResult {
  triggered: boolean;
  windowCommits: number;
  rollingAdded: number;
  rollingDeleted: number;
  rollingNet: number;
  additiveStreak: number;
  hotspotHitCommits: number;
  hotspotHitRate: number;
  fileChurn: FileChurnStat[];
  churnedFiles: FileChurnStat[];
  signals: PlateauSignal[];
  summary: string;
}

export interface PreSpecStructuralDiagnostic {
  code: 'HOTSPOT_TARGET_FILE' | 'HIGH_CHURN_TARGET_FILE' | 'ACTIVE_DRIFT_WARNING';
  severity: 'warning';
  message: string;
  filePath?: string;
}

export interface PreSpecStructuralDiagnosticsResult {
  drift: CrossCommitDriftResult;
  hotspotTargets: string[];
  highChurnTargets: string[];
  diagnostics: PreSpecStructuralDiagnostic[];
}

export interface PlateauSignal {
  kind: PlateauSignalKind;
  summary: string;
}

export interface PlateauDetectionInput {
  slug: string;
  verifyPassed: boolean;
  verifyAttempts: number;
  resumeCount?: number;
  lastExitReason?: ForgeExitReason | null;
  verification?: VerificationResult | null;
  trial?: TrialRecord | null;
  taskNetLines?: number;
  maxTaskNetLines?: number;
  recentAccepts?: readonly AcceptedCommitDriftSample[];
  crossCommitDrift?: CrossCommitDriftResult | null;
  hotspotFiles?: readonly string[];
  driftThresholds?: CrossCommitDriftThresholds;
  thresholds?: {
    verifyAttempts?: number;
    resumeCount?: number;
    locRatio?: number;
  };
}

export interface PlateauDetectionResult {
  triggered: boolean;
  signals: PlateauSignal[];
  drift?: CrossCommitDriftResult;
  suggestedReason?: string;
  suggestedCommand?: string;
}

const normDriftPath = (raw: string): string => raw.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
const signedDriftLoc = (n: number): string => (n >= 0 ? `+${n}` : String(n));
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[a-z0-9]+$|Tests?\.[a-z0-9]+$/i;

function countCandidateFileLines(repoRoot: string, relPath: string): number | null {
  if (relPath.includes('*') || relPath.includes('?')) return null;
  let safeRel: string;
  try { safeRel = assertSafeRelPath(relPath, 'target file'); } catch { return null; }
  const abs = path.join(repoRoot, ...safeRel.split('/'));
  try {
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const stripped = fs.readFileSync(abs, 'utf8').replace(/\r?\n$/, '');
    return stripped.length > 0 ? stripped.split(/\r?\n/).length : 0;
  } catch {
    return null;
  }
}

function buildHotspotSet(hotspotFiles?: readonly string[], extraHotspotFiles?: readonly string[]): Set<string> {
  const base = hotspotFiles ?? DEFAULT_STRUCTURAL_HOTSPOT_FILES;
  return new Set([...base, ...(extraHotspotFiles ?? [])].map((f) => normDriftPath(f).toLowerCase()).filter(Boolean));
}

/** Detects deterministic, zero-LLM cross-commit structural drift over recent accepted commits (newest-first). */
export function detectCrossCommitDrift(input: CrossCommitDriftInput): CrossCommitDriftResult {
  const windowLimit = Math.max(1, Math.trunc(input.thresholds?.windowCommits ?? DEFAULT_DRIFT_THRESHOLDS.windowCommits));
  const hubChurnThreshold = Math.max(2, Math.trunc(input.thresholds?.hubChurnCommits ?? DEFAULT_DRIFT_THRESHOLDS.hubChurnCommits));
  const additiveStreakThreshold = Math.max(2, Math.trunc(input.thresholds?.additiveStreak ?? DEFAULT_DRIFT_THRESHOLDS.additiveStreak));
  const hotspotRateThreshold = input.thresholds?.hotspotHitRate ?? DEFAULT_DRIFT_THRESHOLDS.hotspotHitRate;
  const minHotspotCommits = Math.max(1, Math.trunc(input.thresholds?.minHotspotCommits ?? DEFAULT_DRIFT_THRESHOLDS.minHotspotCommits));
  const hotSet = buildHotspotSet(input.hotspotFiles, input.extraHotspotFiles);
  const win = input.commits.slice(0, windowLimit);

  let rollingAdded = 0;
  let rollingDeleted = 0;
  let additiveStreak = 0;
  let streakOpen = true;
  let hotspotHitCommits = 0;
  let hotspotNet = 0;
  const churnMap = new Map<string, FileChurnStat>();

  for (const commit of win) {
    let commitProdNet = 0;
    let commitHitHotspot = false;
    const seenInCommit = new Set<string>();
    for (const file of commit.files) {
      const fp = normDriftPath(file.filePath);
      if (!fp) continue;
      const key = fp.toLowerCase();
      const net = file.addedLines - file.deletedLines;
      const isHotspot = hotSet.has(key);
      if (isHotspot) {
        commitHitHotspot = true;
        hotspotNet += net;
      }
      if (file.isProduction === false) continue;
      rollingAdded += file.addedLines;
      rollingDeleted += file.deletedLines;
      commitProdNet += net;
      let stat = churnMap.get(key);
      if (!stat) {
        stat = { filePath: fp, touchCommits: 0, addedLines: 0, deletedLines: 0, netLines: 0, isHotspot };
        churnMap.set(key, stat);
      }
      stat.addedLines += file.addedLines;
      stat.deletedLines += file.deletedLines;
      stat.netLines += net;
      if (!seenInCommit.has(key)) {
        seenInCommit.add(key);
        stat.touchCommits += 1;
      }
    }
    if (commitHitHotspot) hotspotHitCommits += 1;
    if (streakOpen && commitProdNet > 0) additiveStreak += 1;
    else streakOpen = false;
  }

  const rollingNet = rollingAdded - rollingDeleted;
  const hotspotHitRate = win.length > 0 ? hotspotHitCommits / win.length : 0;
  const fileChurn = [...churnMap.values()].sort(
    (a, b) => (b.touchCommits - a.touchCommits) || (b.netLines - a.netLines) || a.filePath.localeCompare(b.filePath),
  );
  const churnedFiles = fileChurn.filter((f) => f.touchCommits >= hubChurnThreshold && f.netLines >= 0);

  const signals: PlateauSignal[] = [];
  for (const f of churnedFiles.slice(0, 2)) {
    signals.push({
      kind: 'hub_churn',
      summary: `hub churn on ${f.filePath} (${f.touchCommits}/${win.length} accepts, ${signedDriftLoc(f.netLines)} LOC)`,
    });
  }
  if (additiveStreak >= additiveStreakThreshold && rollingNet > 0) {
    signals.push({
      kind: 'additive_streak',
      summary: `${additiveStreak} consecutive net-additive accepts (${signedDriftLoc(rollingNet)} LOC rolling)`,
    });
  }
  if (win.length >= minHotspotCommits && hotspotHitRate >= hotspotRateThreshold && hotspotNet >= 0) {
    signals.push({
      kind: 'hotspot_hit_rate',
      summary: `hotspot hit rate ${Math.round(hotspotHitRate * 100)}% (${hotspotHitCommits}/${win.length} accepts, ${signedDriftLoc(hotspotNet)} LOC)`,
    });
  }

  const summary = signals.length > 0
    ? signals.map((s) => s.summary).join('; ')
    : win.length === 0
      ? 'no accepted commit history'
      : `healthy (${win.length} accepts, ${signedDriftLoc(rollingNet)} LOC, streak=${additiveStreak}, hotspot=${Math.round(hotspotHitRate * 100)}%)`;

  return {
    triggered: signals.length > 0,
    windowCommits: win.length,
    rollingAdded,
    rollingDeleted,
    rollingNet,
    additiveStreak,
    hotspotHitCommits,
    hotspotHitRate,
    fileChurn,
    churnedFiles,
    signals,
    summary,
  };
}

/** Collects recent accepted commits from Git and evaluates cross-commit structural drift (gracefully degrading when unavailable). */
export function collectCrossCommitDrift(params: {
  repoRoot: string;
  config?: CrucibleConfig;
  maxCommits?: number;
  thresholds?: CrossCommitDriftThresholds;
}): CrossCommitDriftResult {
  const maxCommits = params.maxCommits ?? params.thresholds?.windowCommits ?? DEFAULT_DRIFT_THRESHOLDS.windowCommits;
  const commits: RecentAcceptCommitStat[] = readRecentAcceptCommitStats(params.repoRoot, params.config, maxCommits);
  return detectCrossCommitDrift({
    commits,
    extraHotspotFiles: params.config?.structureChecks?.hubFiles ?? [],
    thresholds: { ...params.thresholds, windowCommits: maxCommits },
  });
}

/** Evaluates pre-spec hotspot, high-churn, and active cross-commit drift warnings before target files are locked in. */
export function evaluatePreSpecStructuralDiagnostics(params: {
  repoRoot: string;
  candidatePaths: readonly string[];
  config?: CrucibleConfig;
  taskKind?: TaskKind;
  commits?: readonly AcceptedCommitDriftSample[];
}): PreSpecStructuralDiagnosticsResult {
  const root = normalizeWinPath(params.repoRoot);
  const extraHubs = params.config?.structureChecks?.hubFiles ?? [];
  const hubLineThreshold = Math.max(1, Math.trunc(params.config?.structureChecks?.hubLineThreshold ?? 1200));
  const hotSet = buildHotspotSet(undefined, extraHubs);
  const commits = params.commits ?? readRecentAcceptCommitStats(root, params.config, DEFAULT_DRIFT_THRESHOLDS.windowCommits);
  const drift = detectCrossCommitDrift({ commits, extraHotspotFiles: extraHubs });
  const churnByKey = new Map(drift.churnedFiles.map((f) => [f.filePath.toLowerCase(), f]));

  const normalizedCandidates = [...new Set(params.candidatePaths.map(normDriftPath).filter(Boolean))].sort();
  const hotspotTargets: string[] = [];
  const highChurnTargets: string[] = [];
  const diagnostics: PreSpecStructuralDiagnostic[] = [];

  for (const rel of normalizedCandidates) {
    const key = rel.toLowerCase();
    if (hotSet.has(key)) {
      hotspotTargets.push(rel);
      diagnostics.push({
        code: 'HOTSPOT_TARGET_FILE',
        severity: 'warning',
        filePath: rel,
        message: `Pre-spec hotspot warning: target "${rel}" is a high-fan-in/shared hotspot; prefer extracting a focused helper or verifying hub-growth budget.`,
      });
    } else if (!TEST_FILE_RE.test(rel)) {
      const lineCount = countCandidateFileLines(root, rel);
      if (lineCount !== null && lineCount >= hubLineThreshold) {
        hotspotTargets.push(rel);
        diagnostics.push({
          code: 'HOTSPOT_TARGET_FILE',
          severity: 'warning',
          filePath: rel,
          message: `Pre-spec hotspot warning: target "${rel}" is oversized (${lineCount} lines >= ${hubLineThreshold}); prefer extracting new logic into a dedicated (new) module and keeping edits minimal.`,
        });
      }
    }
    const churnHit = churnByKey.get(key);
    if (churnHit) {
      highChurnTargets.push(rel);
      diagnostics.push({
        code: 'HIGH_CHURN_TARGET_FILE',
        severity: 'warning',
        filePath: rel,
        message: `Pre-spec churn warning: target "${rel}" was touched in ${churnHit.touchCommits}/${drift.windowCommits} recent accepts (${signedDriftLoc(churnHit.netLines)} LOC); consider consolidation before adding patches.`,
      });
    }
  }

  if (drift.triggered && params.taskKind !== 'consolidate') {
    diagnostics.push({
      code: 'ACTIVE_DRIFT_WARNING',
      severity: 'warning',
      message: `Pre-spec structural drift warning: ${drift.summary}. Consider scoping a subtractive "consolidate" task or splitting changes away from drifting hubs.`,
    });
  }

  return { drift, hotspotTargets, highChurnTargets, diagnostics };
}

/** Parses `task-loc-cap` step details from a verification result, returning null if absent or unparseable. */
export function parseTaskLocCapMetrics(
  verification?: VerificationResult | null,
): { netLines: number; maxLines: number; exceeded: boolean } | null {
  const step = verification?.steps.find((s) => s.step === 'task-loc-cap');
  if (!step) return null;
  const match = /(\d+)\s*(?:\/|>)\s*(\d+)/.exec(step.detail);
  if (!match) return null;
  const netLines = Number(match[1]);
  const maxLines = Number(match[2]);
  if (!Number.isFinite(netLines) || !Number.isFinite(maxLines)) return null;
  return {
    netLines,
    maxLines,
    exceeded: !step.passed || netLines > maxLines,
  };
}

/** Evaluates deterministic, zero-LLM plateau signals from verification, resume, LOC, blind, and optional cross-commit drift outcomes. */
export function detectPlateauSignals(input: PlateauDetectionInput): PlateauDetectionResult {
  const safeSlug = assertSafeSlug(input.slug);
  const singleTaskPassed = input.verifyPassed === true && (!input.trial || input.trial.canMerge === true);
  const hasDriftInput = input.crossCommitDrift !== undefined && input.crossCommitDrift !== null
    || input.recentAccepts !== undefined;
  if (singleTaskPassed && !hasDriftInput) {
    return { triggered: false, signals: [] };
  }

  const verifyThreshold = input.thresholds?.verifyAttempts ?? DEFAULT_PLATEAU_VERIFY_ATTEMPTS;
  const resumeThreshold = input.thresholds?.resumeCount ?? DEFAULT_PLATEAU_RESUME_COUNT;
  const locRatio = input.thresholds?.locRatio ?? DEFAULT_PLATEAU_LOC_RATIO;
  const signals: PlateauSignal[] = [];

  if (!singleTaskPassed) {
    if (!input.verifyPassed && input.verifyAttempts >= verifyThreshold) {
      signals.push({
        kind: 'verify_streak',
        summary: `verify failed ${input.verifyAttempts}x consecutively`,
      });
    }

    const resumeCount = input.resumeCount ?? 0;
    if (input.lastExitReason === 'breaker' || resumeCount >= resumeThreshold) {
      const summary = input.lastExitReason === 'breaker'
        ? (resumeCount > 0 ? `circuit breaker tripped after ${resumeCount} resume(s)` : 'circuit breaker tripped')
        : `resumed ${resumeCount}x without passing`;
      signals.push({ kind: 'resume_breaker', summary });
    }

    if (!input.verifyPassed || input.trial?.canMerge === false) {
      const parsedLoc = parseTaskLocCapMetrics(input.verification);
      const netLines = input.taskNetLines ?? parsedLoc?.netLines;
      const maxLines = input.maxTaskNetLines ?? parsedLoc?.maxLines;
      const exceeded = Boolean(
        parsedLoc?.exceeded
        || (netLines !== undefined && maxLines !== undefined && maxLines > 0 && netLines > maxLines),
      );
      const ratioTriggered = netLines !== undefined && maxLines !== undefined && maxLines > 0
        && netLines / maxLines >= locRatio;
      if (exceeded || ratioTriggered) {
        const summary = netLines !== undefined && maxLines !== undefined && maxLines > 0
          ? (exceeded
            ? `task net LOC exceeded (${netLines}/${maxLines})`
            : `task net LOC at ${Math.round((netLines / maxLines) * 100)}% of cap (${netLines}/${maxLines})`)
          : 'task net LOC ceiling exceeded';
        signals.push({ kind: 'loc_bloat', summary });
      }
    }

    if (
      input.trial !== null
      && input.trial !== undefined
      && !input.trial.canMerge
      && (input.trial.overallRecommendation === 'CANCEL' || (input.trial.roundCount ?? 1) >= 2)
    ) {
      const rounds = input.trial.roundCount ?? 1;
      const summary = input.trial.overallRecommendation === 'CANCEL'
        ? (rounds >= 2 ? `blind verdict DISCARD after ${rounds} rounds` : 'blind verdict DISCARD')
        : `blind blocked after ${rounds} rounds`;
      signals.push({ kind: 'blind_blocked', summary });
    }
  }

  let drift: CrossCommitDriftResult | undefined;
  if (input.crossCommitDrift) {
    drift = input.crossCommitDrift;
  } else if (input.recentAccepts) {
    drift = detectCrossCommitDrift({
      commits: input.recentAccepts,
      ...(input.hotspotFiles ? { hotspotFiles: input.hotspotFiles } : {}),
      ...(input.driftThresholds ? { thresholds: input.driftThresholds } : {}),
    });
  }
  if (drift?.triggered) {
    signals.push(...drift.signals);
  }

  if (signals.length === 0) {
    return { triggered: false, signals: [] };
  }

  const sanitizedReason = collapseSingleLine(signals.map((s) => s.summary).join('; ')).replace(/"/g, "'");
  const suggestedReason = Array.from(sanitizedReason).slice(0, 120).join('').trim() || 'plateau detected';
  const suggestedCommand = `crucible pivot ${safeSlug} --reason "${suggestedReason}"`;
  return {
    triggered: true,
    signals,
    ...(drift ? { drift } : {}),
    suggestedReason,
    suggestedCommand,
  };
}
