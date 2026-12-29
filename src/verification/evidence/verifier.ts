import { countProductionLines, isProductionFileRel, DEFAULT_EXTENSIONS, DEFAULT_EXCLUDE_DIRS, DEFAULT_EXCLUDE_SUFFIXES } from './production-lines.js';
export { countProductionLines, isProductionFileRel };
import { matchesVerification } from './verification-selection.js';
import { computeVerifyConfigHash } from '../../governance/protocol/task-contract.js';
import { ensureEnvironment } from '../../infrastructure/environment/environment-manager.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import ts from 'typescript';
import { globToRegExp, normalizeWinPath, resolveProductionRoots, resolveProjectPaths } from '../../config.js';
import { createProcessActivityTimeoutProbe, MIN_ACTIVITY_PROBE_TIMEOUT_MS } from '../../execution/runners/process-activity.js';
import { runChildProcess } from '../../execution/runners/process-runner.js';
import { evaluateTaskTestHygiene, isTestFileRel } from './test-hygiene.js';
import type {
  ArchitecturalTransitionWaiver, BlackboxExecutionOutcome, CrucibleConfig, LocConfig, PathsConfig,
  StructuralRatchetConfig, StructuralRatchetHubFinding, StructuralRatchetMode, StructuralRatchetReport,
  TaskKind, TestHygieneTaskDiffReport, VerificationResult, VerifyCommandConfig, VerifyStepResult,
} from '../../types.js';
import {
  evaluateSpecWriteGuard, evaluateTransitionWaiverEligibility, formatWriteGuardStepResult,
  parseSpecHeaderKindAndTransition, type WriteGuardGovernanceContext,
} from '../../governance/write-guard/write-guard.js';

const OUTPUT_TAIL_CHARS = 1200;
const TRUNCATION_MARKER = '\n…(truncated)…\n';
const FAILURE_LINE_RE = /(?:^|\b)(?:FAIL|Failed|Error|AssertionError|Exception|error\s+TS\d+|CS\d{4}|Command failed|Second-System)/i;
const GENERIC_SUMMARY_LINE_RE = /^(?:Test Files|Tests)\s+\d+\s+failed\b/i;

const tailText = (text: string): string => {
  const t = text.trim();
  if (t.length <= OUTPUT_TAIL_CHARS) return t;
  const idx = t.length - OUTPUT_TAIL_CHARS, c = t.charCodeAt(idx);
  return t.slice(c >= 0xdc00 && c <= 0xdfff ? idx + 1 : idx);
};

const sliceHeadSafe = (text: string, maxLen: number): string => {
  if (maxLen <= 0 || !text) return '';
  if (text.length <= maxLen) return text;
  let end = maxLen;
  const c = text.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end -= 1;
  return text.slice(0, Math.max(0, end));
};

const sliceTailSafe = (text: string, maxLen: number): string => {
  if (maxLen <= 0 || !text) return '';
  if (text.length <= maxLen) return text;
  let start = text.length - maxLen;
  const c = text.charCodeAt(start);
  if (c >= 0xdc00 && c <= 0xdfff) start += 1;
  return text.slice(Math.min(text.length, start));
};

const truncateHeadTail = (text: string, budget: number): string => {
  if (budget <= 0 || !text) return '';
  if (text.length <= budget) return text;
  if (budget <= TRUNCATION_MARKER.length + 2) return sliceHeadSafe(text, budget);
  const rem = budget - TRUNCATION_MARKER.length;
  const headBudget = Math.ceil(rem / 2);
  const tailBudget = rem - headBudget;
  return `${sliceHeadSafe(text, headBudget)}${TRUNCATION_MARKER}${sliceTailSafe(text, tailBudget)}`;
};

/** Formats both stderr and stdout into a bounded failure detail preserving stderr priority and head+tail context. */
export function formatStepFailureDetail(stderr: string, stdout: string, maxChars = 2400): string {
  if (maxChars <= 0) return '';
  const err = stderr.trim();
  const out = stdout.trim();
  if (!err && !out) return '';
  if (!out) return truncateHeadTail(err, maxChars);
  if (!err) return truncateHeadTail(out, maxChars);
  const overhead = 19; // '[stderr]\n' (9) + '\n[stdout]\n' (10)
  if (maxChars <= overhead) return sliceHeadSafe(`[stderr]\n${err}\n[stdout]\n${out}`, maxChars);
  const contentBudget = maxChars - overhead;
  let errBudget = Math.floor(contentBudget * 0.6);
  let outBudget = contentBudget - errBudget;
  if (err.length < errBudget) {
    outBudget += errBudget - err.length;
    errBudget = err.length;
  } else if (out.length < outBudget) {
    errBudget += outBudget - out.length;
    outBudget = out.length;
  }
  return `[stderr]\n${truncateHeadTail(err, errBudget)}\n[stdout]\n${truncateHeadTail(out, outBudget)}`;
}

/** Extracts the last meaningful failure line (skipping ANSI, section markers, stack frames, and bare Error headers) and truncates by Unicode code points. */
export function summarizeFailureLine(detail: string, maxChars = 60): string {
  if (maxChars <= 0) return '';
  const lines = detail
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => Boolean(l) && !/^(?:\[stderr\]|\[stdout\]|…\(truncated\)…)$/.test(l));
  if (lines.length === 0) return '';
  let specificMatch: string | undefined;
  let genericMatch: string | undefined;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const l = lines[i]!;
    if (/^at\s/.test(l) || /^(?:[A-Za-z]*Error|Exception):\s*$/i.test(l)) continue;
    if (!FAILURE_LINE_RE.test(l)) continue;
    if (GENERIC_SUMMARY_LINE_RE.test(l)) {
      genericMatch ??= l;
      continue;
    }
    specificMatch = l;
    break;
  }
  const chosen = specificMatch ?? genericMatch ?? lines[lines.length - 1]!;
  const pts = Array.from(chosen);
  return pts.length <= maxChars ? chosen : `${pts.slice(0, maxChars - 1).join('')}…`;
}

const normRelSlash = (raw: string): string => raw.trim().replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^(?:\/+|\.\/)+/, '');

interface TaskProductionLineDeltas { netTotal: number; perFileNet: Map<string, number>; }

function accumulateNumstatDeltas(numstatOutput: string, perFileNet: Map<string, number>, loc?: LocConfig, defaultRoots?: readonly string[]): number {
  let net = 0;
  for (const row of numstatOutput.split(/\r?\n/)) {
    if (!row.trim()) continue;
    const parts = row.split('\t');
    const added = parts.length >= 3 ? Number(parts[0]) : NaN, deleted = parts.length >= 3 ? Number(parts[1]) : NaN;
    if (!Number.isFinite(added) || !Number.isFinite(deleted)) continue;
    const rawPath = parts.slice(2).join('\t').trim();
    const rel = normRelSlash(rawPath.includes(' => ') ? rawPath.replace(/\{[^}]*=>\s*([^}]*)\}/g, '$1').split(' => ').pop()! : rawPath);
    if (isProductionFileRel(rel, loc, defaultRoots)) { const delta = added - deleted; net += delta; perFileNet.set(rel, (perFileNet.get(rel) ?? 0) + delta); }
  }
  return net;
}

/** Computes signed net and per-file production line deltas across committed, dirty, and untracked changes. */
export async function computeTaskProductionLineDeltas(targetDir: string, baseRef: string, loc?: LocConfig, paths?: Pick<PathsConfig, 'src'>): Promise<TaskProductionLineDeltas> {
  const cwd = normalizeWinPath(targetDir), roots = resolveProductionRoots(cwd, loc, paths);
  const git = (args: string[]) => runChildProcess({ command: 'git', args: ['-c', 'core.quotepath=false', ...args], cwd, timeoutMs: 60_000 });
  const [committed, dirty, untracked] = await Promise.all([git(['diff', '--numstat', `${baseRef}...HEAD`]), git(['diff', '--numstat', 'HEAD']), git(['ls-files', '--others', '--exclude-standard'])]);
  const perFileNet = new Map<string, number>();
  let net = 0;
  if (committed.exitCode === 0) net += accumulateNumstatDeltas(committed.stdout, perFileNet, loc, roots);
  if (dirty.exitCode === 0) net += accumulateNumstatDeltas(dirty.stdout, perFileNet, loc, roots);
  if (untracked.exitCode === 0) {
    for (const rel of untracked.stdout.split(/\r?\n/).map(normRelSlash).filter(Boolean)) {
      if (!isProductionFileRel(rel, loc, roots)) continue;
      const full = path.join(cwd, rel);
      try {
        const st = fs.lstatSync(full);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        const content = fs.readFileSync(full, 'utf8').replace(/\r?\n$/, '');
        if (content.length > 0) { const count = content.split(/\r?\n/).length; net += count; perFileNet.set(rel, (perFileNet.get(rel) ?? 0) + count); }
      } catch { /* ignore */ }
    }
  }
  return { netTotal: net === 0 ? 0 : net, perFileNet };
}

/** Computes signed net added production lines across committed, dirty, and untracked changes relative to `baseRef`. */
export async function computeTaskNetProductionLines(targetDir: string, baseRef: string, loc?: LocConfig, paths?: Pick<PathsConfig, 'src'>): Promise<number> {
  return (await computeTaskProductionLineDeltas(targetDir, baseRef, loc, paths)).netTotal;
}

export interface ResolvedStructuralRatchetConfig {
  mode: StructuralRatchetMode; hubFiles: string[]; hubFanInThreshold: number;
  hubLineThreshold: number; maxHubNetLines: number; rejectNewCycles: boolean;
}
export const DEFAULT_STRUCTURAL_RATCHET_CONFIG: Readonly<ResolvedStructuralRatchetConfig> = {
  mode: 'advisory', hubFiles: [], hubFanInThreshold: 12, hubLineThreshold: 1200, maxHubNetLines: 80, rejectNewCycles: true,
};
const RATCHET_IMPORT_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const RATCHET_EXT_TRY = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

/** Resolves optional structural ratchet configuration with deterministic defaults. */
export function resolveStructuralRatchetConfig(config?: StructuralRatchetConfig): ResolvedStructuralRatchetConfig {
  return {
    mode: config?.mode ?? DEFAULT_STRUCTURAL_RATCHET_CONFIG.mode,
    hubFiles: (config?.hubFiles ?? []).map(normRelSlash).filter(Boolean),
    hubFanInThreshold: config?.hubFanInThreshold ?? DEFAULT_STRUCTURAL_RATCHET_CONFIG.hubFanInThreshold,
    hubLineThreshold: config?.hubLineThreshold ?? DEFAULT_STRUCTURAL_RATCHET_CONFIG.hubLineThreshold,
    maxHubNetLines: config?.maxHubNetLines ?? DEFAULT_STRUCTURAL_RATCHET_CONFIG.maxHubNetLines,
    rejectNewCycles: config?.rejectNewCycles ?? DEFAULT_STRUCTURAL_RATCHET_CONFIG.rejectNewCycles,
  };
}

function resolveRatchetImport(fromRel: string, specifier: string, allFiles: Set<string>): string | undefined {
  const clean = specifier.split(/[?#]/, 1)[0] ?? '';
  if (!clean.startsWith('./') && !clean.startsWith('../') && clean !== '.' && clean !== '..') return undefined;
  const joined = path.posix.normalize(path.posix.dirname(fromRel) === '.' ? clean : path.posix.join(path.posix.dirname(fromRel), clean));
  if (!joined || joined === '..' || joined.startsWith('../')) return undefined;
  const cands: string[] = [];
  if (joined.endsWith('.js')) { const s = joined.slice(0, -3); cands.push(`${s}.ts`, `${s}.tsx`, `${s}.mts`, `${s}.mjs`, `${s}.js`); }
  else if (joined.endsWith('.jsx')) { const s = joined.slice(0, -4); cands.push(`${s}.tsx`, `${s}.ts`, `${s}.jsx`, `${s}.js`); }
  else if (joined.endsWith('.mjs')) { const s = joined.slice(0, -4); cands.push(`${s}.mts`, `${s}.ts`, `${s}.mjs`); }
  else if (joined.endsWith('.cjs')) { const s = joined.slice(0, -4); cands.push(`${s}.cts`, `${s}.ts`, `${s}.cjs`); }
  else if (RATCHET_IMPORT_EXTS.has(path.posix.extname(joined).toLowerCase())) cands.push(joined);
  else { for (const e of RATCHET_EXT_TRY) cands.push(`${joined}${e}`); for (const e of RATCHET_EXT_TRY) cands.push(`${joined}/index${e}`); }
  return cands.find((c) => allFiles.has(c));
}

function extractRelativeImports(fromRel: string, content: string, allFiles: Set<string>): string[] {
  if (!RATCHET_IMPORT_EXTS.has(path.posix.extname(fromRel).toLowerCase())) return [];
  const info = ts.preProcessFile(content, true, true), out = new Set<string>();
  for (const imp of info.importedFiles ?? []) {
    const target = resolveRatchetImport(fromRel, imp.fileName, allFiles);
    if (target && target !== fromRel) out.add(target);
  }
  return [...out].sort();
}

function findShortestPath(edges: Map<string, string[]>, start: string, goal: string): string[] | null {
  if (start === goal) return [start];
  const visited = new Set<string>([start]), parent = new Map<string, string>(), queue: string[] = [start];
  for (let head = 0; head < queue.length; head += 1) {
    const cur = queue[head]!;
    for (const next of edges.get(cur) ?? []) {
      if (visited.has(next)) continue;
      parent.set(next, cur);
      if (next === goal) {
        const rev: string[] = [goal];
        for (let n: string | undefined = cur; n !== undefined; n = parent.get(n)) rev.push(n);
        return rev.reverse();
      }
      visited.add(next); queue.push(next);
    }
  }
  return null;
}

function canonicalizeCycle(nodes: readonly string[]): string[] {
  if (nodes.length === 0) return [];
  let minIdx = 0;
  for (let i = 1; i < nodes.length; i += 1) if (nodes[i]! < nodes[minIdx]!) minIdx = i;
  const rotated = [...nodes.slice(minIdx), ...nodes.slice(0, minIdx)];
  return [...rotated, rotated[0]!];
}

function scanProductionGraph(targetDir: string, loc?: LocConfig, paths?: Pick<PathsConfig, 'src'>) {
  const base = normalizeWinPath(targetDir), exts = new Set((loc?.extensions ?? DEFAULT_EXTENSIONS).map((e) => e.toLowerCase()));
  const skipDirs = new Set([...(loc?.excludeDirs ?? DEFAULT_EXCLUDE_DIRS), '.git', '.crucible-runtime'].map((d) => d.toLowerCase()));
  const excludeSuffixes = (loc?.excludeSuffixes ?? DEFAULT_EXCLUDE_SUFFIXES).map((s) => s.toLowerCase());
  const contents = new Map<string, string>(), lineCounts = new Map<string, number>();
  const walk = (dir: string, relPrefix: string): void => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || skipDirs.has(entry.name.toLowerCase())) continue;
      const full = path.join(dir, entry.name), rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { walk(full, rel); continue; }
      if (!entry.isFile()) continue;
      const lower = entry.name.toLowerCase(), norm = normRelSlash(rel);
      if (!exts.has(path.extname(lower)) || excludeSuffixes.some((s) => lower.endsWith(s)) || contents.has(norm)) continue;
      try {
        const raw = fs.readFileSync(full, 'utf8'), stripped = raw.replace(/\r?\n$/, '');
        contents.set(norm, raw); lineCounts.set(norm, stripped.length > 0 ? stripped.split(/\r?\n/).length : 0);
      } catch { /* ignore unreadable */ }
    }
  };
  for (const relRoot of resolveProductionRoots(base, loc, paths)) {
    const cleanRoot = normRelSlash(relRoot).replace(/\/+$/, '');
    try { const abs = path.join(base, cleanRoot), st = fs.lstatSync(abs); if (!st.isSymbolicLink() && st.isDirectory()) walk(abs, cleanRoot === '.' ? '' : cleanRoot); } catch { /* absent */ }
  }
  const fileSet = new Set(contents.keys()), edges = new Map<string, string[]>(), fanIn = new Map<string, number>();
  for (const [rel, raw] of contents) {
    const imps = extractRelativeImports(rel, raw, fileSet);
    edges.set(rel, imps);
    for (const target of imps) fanIn.set(target, (fanIn.get(target) ?? 0) + 1);
  }
  return { fileSet, lineCounts, edges, fanIn };
}

/** Runs fast zero-LLM structural ratchets (new import cycles & hub net growth) relative to `baseRef`. */
export async function evaluateStructuralRatchets(params: {
  targetDir: string; baseRef: string; changedFiles: readonly string[]; loc?: LocConfig; paths?: Pick<PathsConfig, 'src'>;
  config?: StructuralRatchetConfig; taskKind?: TaskKind; transitionWaiver?: ArchitecturalTransitionWaiver | null;
  perFileNet?: Map<string, number>; netTotal?: number; slug?: string; now?: string;
}): Promise<StructuralRatchetReport> {
  const t0 = Date.now(), resolved = resolveStructuralRatchetConfig(params.config);
  const skip = (summary: string): StructuralRatchetReport => ({
    enabled: false, mode: resolved.mode, passed: true, ...(params.taskKind ? { taskKind: params.taskKind } : {}),
    newCycles: [], hubFindings: [], waivedHubFindings: [], durationMs: Date.now() - t0, summary,
  });
  if (resolved.mode === 'off') return skip('Structural ratchets disabled (mode=off).');
  if (params.taskKind === 'explore') return skip('Structural ratchets skipped for explore task.');
  const baseRef = params.baseRef.trim();
  if (!baseRef) return skip('Structural ratchets skipped (no baseRef).');
  const cwd = normalizeWinPath(params.targetDir), roots = resolveProductionRoots(cwd, params.loc, params.paths);
  const changedProd = [...new Set(params.changedFiles.map(normRelSlash).filter((f) => isProductionFileRel(f, params.loc, roots)))].sort();
  if (changedProd.length === 0) return skip('Structural ratchets skipped (no changed production files).');
  if ((await runChildProcess({ command: 'git', args: ['rev-parse', '--verify', baseRef], cwd, timeoutMs: 15_000 })).exitCode !== 0) {
    return skip('Structural ratchets skipped (baseRef unavailable).');
  }

  const computedDeltas = params.perFileNet === undefined
    ? await computeTaskProductionLineDeltas(cwd, baseRef, params.loc, params.paths)
    : undefined;
  const effectivePerFileNet = new Map<string, number>();
  for (const [rawKey, delta] of params.perFileNet ?? computedDeltas!.perFileNet) {
    const key = normRelSlash(rawKey);
    if (!key) continue;
    if (rawKey === key || !effectivePerFileNet.has(key)) {
      effectivePerFileNet.set(key, delta);
    }
  }
  const effectiveNetTotal = params.netTotal ?? computedDeltas?.netTotal;

  const graph = scanProductionGraph(cwd, params.loc, params.paths);
  const waiverCheck = evaluateTransitionWaiverEligibility(params.transitionWaiver, {
    ...(params.slug ? { slug: params.slug } : {}), ...(params.now ? { now: params.now } : {}),
    ...(effectiveNetTotal !== undefined ? { netProductionLines: effectiveNetTotal } : {}),
  });
  const activeWaiver = waiverCheck.active ? params.transitionWaiver! : null;
  const waiverScopeMatchers = activeWaiver ? activeWaiver.scopeGlobs.map((g) => new RegExp(globToRegExp(g).source, 'i')) : [];
  const waiverHubMatchers = activeWaiver?.allowedHubs?.length ? activeWaiver.allowedHubs.map((g) => new RegExp(globToRegExp(g).source, 'i')) : null;
  const matchesWaiverScope = (rel: string): boolean => waiverScopeMatchers.length === 0 || waiverScopeMatchers.some((re) => re.test(rel));

  const newCycles: string[][] = [];
  let waivedCycleCount = 0;
  if (resolved.rejectNewCycles) {
    const baseEdges = new Map<string, string[]>(graph.edges);
    const existingChanged = changedProd.filter((f) => graph.fileSet.has(f));
    for (let i = 0; i < existingChanged.length; i += 8) {
      const slice = existingChanged.slice(i, i + 8);
      const shown = await Promise.all(slice.map((rel) => runChildProcess({ command: 'git', args: ['-c', 'core.quotepath=false', 'show', `${baseRef}:${rel}`], cwd, timeoutMs: 15_000 })));
      for (let j = 0; j < slice.length; j += 1) {
        baseEdges.set(slice[j]!, shown[j]!.exitCode === 0 ? extractRelativeImports(slice[j]!, shown[j]!.stdout, graph.fileSet) : []);
      }
    }
    const seenCycles = new Set<string>();
    for (const u of existingChanged) {
      const baseOut = new Set(baseEdges.get(u) ?? []);
      for (const v of graph.edges.get(u) ?? []) {
        if (baseOut.has(v)) continue;
        const pathBack = findShortestPath(graph.edges, v, u);
        if (!pathBack || (findShortestPath(baseEdges, u, v) && findShortestPath(baseEdges, v, u))) continue;
        const cycle = canonicalizeCycle(pathBack), key = cycle.join(' -> ');
        if (seenCycles.has(key)) continue;
        seenCycles.add(key);
        if (activeWaiver?.allowTemporaryCycles && cycle.slice(0, -1).every(matchesWaiverScope)) waivedCycleCount += 1;
        else newCycles.push(cycle);
      }
    }
  }

  const hubFileSet = new Set(resolved.hubFiles.map((f) => (process.platform === 'win32' ? f.toLowerCase() : f)));
  const hubFindings: StructuralRatchetHubFinding[] = [], waivedHubFindings: StructuralRatchetHubFinding[] = [];
  for (const rel of changedProd) {
    const netAddedLines = effectivePerFileNet.get(rel) ?? 0;
    if (netAddedLines <= resolved.maxHubNetLines) continue;
    const key = process.platform === 'win32' ? rel.toLowerCase() : rel;
    const fanIn = graph.fanIn.get(rel) ?? 0, lines = graph.lineCounts.get(rel) ?? 0;
    const reason: StructuralRatchetHubFinding['reason'] | null = hubFileSet.has(key) ? 'declared'
      : fanIn >= resolved.hubFanInThreshold ? 'high-fan-in' : lines >= resolved.hubLineThreshold ? 'oversized' : null;
    if (!reason) continue;
    const isWaived = activeWaiver !== null && (waiverHubMatchers ? waiverHubMatchers.some((re) => re.test(rel)) : matchesWaiverScope(rel));
    const finding: StructuralRatchetHubFinding = { filePath: rel, fanIn, lines, netAddedLines, maxHubNetLines: resolved.maxHubNetLines, reason, ...(isWaived ? { waived: true } : {}) };
    if (isWaived) waivedHubFindings.push(finding); else hubFindings.push(finding);
  }

  const hasIssues = newCycles.length > 0 || hubFindings.length > 0;
  const passed = resolved.mode !== 'blocking' || !hasIssues;
  const parts = [`Structural ratchets ${hasIssues ? (passed ? 'advisory' : 'failed (blocking)') : 'passed'} (mode=${resolved.mode}):`, `${newCycles.length} new cycle(s), ${hubFindings.length} hub growth violation(s)`];
  if (waivedHubFindings.length > 0 || waivedCycleCount > 0) parts.push(`(waived: ${waivedCycleCount} cycle(s), ${waivedHubFindings.length} hub(s) via ${activeWaiver?.id ?? 'waiver'})`);
  return {
    enabled: true, mode: resolved.mode, passed, ...(params.taskKind ? { taskKind: params.taskKind } : {}),
    ...(activeWaiver ? { waiverId: activeWaiver.id } : {}),
    newCycles, hubFindings, waivedHubFindings, durationMs: Date.now() - t0, summary: parts.join(' '),
  };
}

/** Formats a structural ratchet evaluation as a deterministic `structural-ratchet` verification step. */
export function formatStructuralRatchetStepResult(report: StructuralRatchetReport): VerifyStepResult {
  const lines = [report.summary];
  for (const c of report.newCycles) lines.push(`- New import cycle: ${c.join(' -> ')}`);
  for (const h of report.hubFindings) lines.push(`- Hub growth (${h.reason}): ${h.filePath} +${h.netAddedLines} LOC > ${h.maxHubNetLines} (fanIn=${h.fanIn}, lines=${h.lines})`);
  if (!report.passed) lines.push('Extract a smaller module/helper to break cycles or hub growth, or declare a bounded Architectural Transition waiver.');
  return { step: 'structural-ratchet', passed: report.passed, durationMs: report.durationMs, detail: lines.join('\n') };
}

const TRIVIAL_NODE_EXIT_RE = /^\s*node\s+(?:-e|--eval)\s+(['"])\s*process\.exit\(\s*(\d+)\s*\)\s*;?\s*\1\s*$/;

/** Evaluates side-effect-free single-statement `node -e "process.exit(N)"` commands without spawning a process. */
export function tryEvaluateTrivialNodeExitCommand(command: string): { exitCode: number } | null {
  const match = TRIVIAL_NODE_EXIT_RE.exec(command);
  if (!match) return null;
  const exitCode = Number(match[2]);
  if (!Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255) return null;
  return { exitCode };
}

function makeTrivialVerifyStepResult(step: string, exitCode: number): VerifyStepResult {
  const passed = exitCode === 0;
  return {
    step,
    passed,
    durationMs: 0,
    detail: passed ? `${step} passed` : `${step} failed (${exitCode})`,
  };
}

async function runVerifyStep(step: string, cwd: string, command: string, args: string[], timeoutMs: number, env?: NodeJS.ProcessEnv, windowsVerbatimArguments?: boolean): Promise<VerifyStepResult> {
  const useActivityProbe = timeoutMs >= MIN_ACTIVITY_PROBE_TIMEOUT_MS;
  const started = Date.now(), res = await runChildProcess({
    command,
    args,
    cwd,
    timeoutMs,
    ...(useActivityProbe ? {
      hardTimeoutMs: Math.max(timeoutMs * 3, 1_800_000),
      onSoftTimeout: createProcessActivityTimeoutProbe({
        label: step,
        softTimeoutMs: timeoutMs,
        extensionMs: Math.min(timeoutMs, 120_000),
      }),
    } : {}),
    ...(env ? { env } : {}),
    ...(windowsVerbatimArguments !== undefined ? { windowsVerbatimArguments } : {}),
  }), passed = res.exitCode === 0;
  return { step, passed, durationMs: Date.now() - started, detail: passed ? `${step} passed` : formatStepFailureDetail(res.stderr, res.stdout) || `${step} failed (${String(res.exitCode)})` };
}

const isWin = process.platform === 'win32';
const winEnv = isWin ? { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' } : undefined;
const VERIFY_CONTEXT_ENV_KEYS = new Set([
  'CRUCIBLE_VERIFY_TIER',
  'CRUCIBLE_VERIFY_BASE_REF',
  'CRUCIBLE_CHANGED_FILES',
  'CRUCIBLE_CHANGED_FILES_OVERFLOW',
  'CRUCIBLE_VERIFY_FULL_SCOPE',
]);
const MAX_VERIFY_CHANGED_FILES_ENV_CHARS = 16_384;

/** Returns true iff `name` identifies a verifyCommands build step (`build`, `build-*`, or `build:*`). */
export function isBuildVerifyCommandName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return lower === 'build' || lower.startsWith('build-') || lower.startsWith('build:');
}

/** Returns true iff `name` identifies a verifyCommands test step (`test`, `test-*`, or `test:*`). */
export function isTestVerifyCommandName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return lower === 'test' || lower.startsWith('test-') || lower.startsWith('test:');
}

/** Builds child-process env for verifyWorkspace steps with normalized changed-files context and overflow protection. */
export function buildVerifyStepEnv(
  options?: { tier?: 'fast' | 'full'; changedFiles?: readonly string[]; baseRef?: string; fullScope?: boolean },
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of Object.keys(env)) {
    if (VERIFY_CONTEXT_ENV_KEYS.has(key.toUpperCase())) delete env[key];
  }
  if (isWin) {
    env['PYTHONUTF8'] = '1';
    env['PYTHONIOENCODING'] = 'utf-8';
  }
  env['CRUCIBLE_VERIFY_TIER'] = options?.tier ?? 'full';
  const trimmedBaseRef = options?.baseRef?.trim();
  if (trimmedBaseRef) env['CRUCIBLE_VERIFY_BASE_REF'] = trimmedBaseRef;
  if (options?.fullScope === true) env['CRUCIBLE_VERIFY_FULL_SCOPE'] = '1';
  if (options?.changedFiles !== undefined) {
    const changedNorm = options.changedFiles.map((f) => f.replace(/\\/g, '/'));
    const serialized = JSON.stringify(changedNorm);
    if (serialized.length <= MAX_VERIFY_CHANGED_FILES_ENV_CHARS) {
      env['CRUCIBLE_CHANGED_FILES'] = serialized;
    } else {
      env['CRUCIBLE_CHANGED_FILES_OVERFLOW'] = '1';
    }
  }
  return env;
}

const wrapTask = (step: string, command: string, nixCmd: string, nixArgs: string[]) =>
  isWin ? { step, cmd: process.env['ComSpec'] || 'cmd.exe', args: ['/d', '/s', '/c', `"chcp 65001 >nul 2>nul & ${command}"`], verbatim: true as const }
    : { step, cmd: nixCmd, args: nixArgs, verbatim: undefined };

/** Runs the configured verifyCommands build step(s) or package.json scripts.build in `targetDir`. */
export async function runWorkspaceBuild(
  targetDir: string,
  config: Pick<CrucibleConfig, 'evaluatorTimeoutMs'> & Partial<Pick<CrucibleConfig, 'verifyCommands'>>,
  options?: { changedFiles?: string[]; withStepLock?: <T>(lockGroup: string, fn: () => Promise<T>) => Promise<T> },
): Promise<{ ran: boolean; passed: boolean; detail: string }> {
  const normalized = normalizeWinPath(targetDir), changedNorm = options?.changedFiles?.map((f) => f.replace(/\\/g, '/'));
  const execBuild = (step: string, rawCommand: string, cmd: string, args: string[], verbatim: true | undefined, lockGroup: string): Promise<VerifyStepResult> => {
    const run = async (): Promise<VerifyStepResult> => {
      const trivial = tryEvaluateTrivialNodeExitCommand(rawCommand);
      if (trivial) return makeTrivialVerifyStepResult(step, trivial.exitCode);
      return runVerifyStep(step, normalized, cmd, args, config.evaluatorTimeoutMs, winEnv, verbatim);
    };
    return lockGroup !== 'none' && options?.withStepLock ? options.withStepLock(lockGroup, run) : run();
  };
  if (config.verifyCommands) {
    const builds = config.verifyCommands.filter((c) => isBuildVerifyCommandName(c.name));
    if (builds.length === 0) return { ran: false, passed: true, detail: 'no build command configured' };
    let ran = false;
    for (const c of builds) {
      if (!matchesVerification(c, changedNorm)) continue;
      ran = true;
      const t = wrapTask(c.name, c.command, '/bin/sh', ['-c', c.command]);
      const lockGroup = c.lockGroup?.trim() || 'default';
      const stepRes = await execBuild(t.step, c.command, t.cmd, t.args, t.verbatim, lockGroup);
      if (!stepRes.passed) return { ran: true, passed: false, detail: stepRes.detail };
    }
    return { ran, passed: true, detail: ran ? 'build passed' : 'skipped (no matching changed files)' };
  }
  const pkgPath = path.join(normalized, 'package.json');
  const scripts = fs.existsSync(pkgPath) ? ((JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> }).scripts ?? {}) : {};
  if (!scripts['build']) return { ran: false, passed: true, detail: 'no build script in package.json' };
  const t = wrapTask('build', 'npm run build', 'npm', ['run', 'build']);
  const stepRes = await execBuild(t.step, 'npm run build', t.cmd, t.args, t.verbatim, 'default');
  return { ran: true, passed: stepRes.passed, detail: stepRes.detail };
}

async function detectWorktreeExistingAndDeletedFiles(
  cwd: string,
  baseRef: string,
): Promise<{ existingFiles: string[]; deletedFiles: string[] } | null> {
  try {
    const git = (args: string[]) => runChildProcess({ command: 'git', args: ['-c', 'core.quotepath=false', ...args], cwd, timeoutMs: 60_000 });
    const mergeBase = await git(['merge-base', baseRef, 'HEAD']);
    const diffTarget = mergeBase.exitCode === 0 && mergeBase.stdout.trim() ? mergeBase.stdout.trim() : `${baseRef}...HEAD`;
    const diffRes = await git(['diff', '--no-renames', '--name-status', '-z', diffTarget]);
    if (diffRes.exitCode !== 0) return null;

    const existingSet = new Set<string>();
    const deletedSet = new Set<string>();
    const tokens = diffRes.stdout.split('\0');
    for (let i = 0; i < tokens.length; ) {
      const status = tokens[i++] ?? '';
      if (!status) continue;
      const code = status[0]!.toUpperCase();
      const rawPath = tokens[i++];
      if (!rawPath) break;
      const filePath = rawPath.replace(/\\/g, '/');
      if (code === 'R' || code === 'C') {
        const destPath = tokens[i++];
        existingSet.add(filePath);
        if (destPath === undefined) break;
      } else if (code === 'M' || code === 'T' || code === 'D' || code === 'U') {
        existingSet.add(filePath);
        if (code === 'D') deletedSet.add(filePath);
      }
    }
    return { existingFiles: [...existingSet].sort(), deletedFiles: [...deletedSet].sort() };
  } catch {
    return null;
  }
}

function formatTestHygieneStepDetail(report: TestHygieneTaskDiffReport): string {
  const status = report.warnings.length === 0 ? 'passed' : 'advisory';
  const summary = `Test hygiene ${status} (mode=${report.mode}): net +${report.netAddedTestLines} test LOC, ${report.newTestFiles.length} new test file(s), ${report.totalMirrorFindings} mirror pattern(s).`;
  if (report.warnings.length === 0) return summary;
  return [summary, ...report.warnings.map((w) => `- ${w}`)].join('\n');
}

export interface VerifyStepLockOptions {
  lockScope?: 'repo' | 'worktree';
  maxConcurrency?: number;
}

const NON_PROMOTABLE_TEST_EXT_RE = /\.(?:md|txt|json|yml|yaml|lock|svg|png|jpe?g|webp)$/i;
const PROMOTABLE_TEST_DIR_RE = /(?:^|\/)(?:tests?|__tests__|specs?|verification-test-suites)\//i;
const PROMOTABLE_TEST_FILE_SUFFIX_RE = /(?:\.test|\.spec|_test|tests)\.[a-z0-9]+$/i;

function isPromotableTestFile(
  relPath: string,
  config: Pick<CrucibleConfig, 'testQuality' | 'paths' | 'loc'>,
): boolean {
  const norm = relPath.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  if (!norm) return false;
  const testPathsHint: Pick<PathsConfig, 'tests'> | undefined = config.paths?.tests
    ? { tests: config.paths.tests }
    : undefined;
  if (isTestFileRel(norm, config.testQuality, testPathsHint, config.loc)) return true;
  if (NON_PROMOTABLE_TEST_EXT_RE.test(norm)) return false;
  return PROMOTABLE_TEST_DIR_RE.test(norm) || PROMOTABLE_TEST_FILE_SUFFIX_RE.test(norm);
}

/** Resolves `tier: 'full'` verify command names that should be promoted into a `fast` tier run. */
export function resolvePromotedFullVerifySteps(params: {
  config: Pick<CrucibleConfig, 'verifyCommands' | 'testQuality' | 'paths' | 'loc'>;
  changedFiles: readonly string[];
  prevVerificationSteps?: readonly VerifyStepResult[];
}): string[] {
  const commands = params.config.verifyCommands ?? [];
  if (commands.length === 0) return [];
  const failedPrevSteps = new Set(
    (params.prevVerificationSteps ?? [])
      .filter((s) => !s.passed && !s.skipped)
      .map((s) => s.step),
  );
  const promotableChanged = params.changedFiles
    .map((f) => f.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, ''))
    .filter((f) => Boolean(f) && isPromotableTestFile(f, params.config));

  const promoted: string[] = [];
  const seen = new Set<string>();
  for (const cmd of commands) {
    if (cmd.tier !== 'full' || seen.has(cmd.name)) continue;
    const failedBefore = failedPrevSteps.has(cmd.name);
    const touchedMatchingTest = Boolean(
      matchesVerification(cmd, params.changedFiles) && cmd.whenChanged?.length
      && promotableChanged.length > 0
      && cmd.whenChanged.some((g) => {
        const re = globToRegExp(g);
        return promotableChanged.some((f) => re.test(f));
      }),
    );
    if (failedBefore || touchedMatchingTest) {
      seen.add(cmd.name);
      promoted.push(cmd.name);
    }
  }
  return promoted;
}

/** Executes LOC-cap, optional task-net-LOC check, and tiered/path-filtered verifyCommands or npm fallback scripts. */
export async function verifyWorkspace(
  targetDir: string,
  config: Pick<CrucibleConfig, 'maxProductionLines' | 'evaluatorTimeoutMs'> & Partial<Pick<CrucibleConfig, 'loc' | 'paths' | 'verifyCommands' | 'verifyLockLimits' | 'maxTaskNetLines' | 'writeGuard' | 'testQuality' | 'structureChecks' | 'environment'>>,
  options?: {
    environmentOwner?: { root: string; slug: string };
    tier?: 'fast' | 'full'; promoteFullSteps?: readonly string[]; changedFiles?: string[]; scopeChangedFiles?: string[]; baseRef?: string; fullScope?: boolean; specPath?: string; specMarkdown?: string;
    existingFiles?: readonly string[];
    disableWriteGuard?: boolean; governanceGuard?: WriteGuardGovernanceContext;
    taskKind?: TaskKind;
    transitionWaiver?: ArchitecturalTransitionWaiver | null;
    consolidateMaxExtraCallerFiles?: number;
    now?: string;
    withStepLock?: <T>(lockGroup: string, fn: () => Promise<T>, lockOpts?: VerifyStepLockOptions) => Promise<T>;
  },
): Promise<VerificationResult> {
  const verifyConfigHash = computeVerifyConfigHash(config);
  const normalized = normalizeWinPath(targetDir), { files, lines } = countProductionLines(normalized, config.loc, config.paths), steps: VerifyStepResult[] = [];
  let testQuality: TestHygieneTaskDiffReport | undefined;
  let structureChecks: StructuralRatchetReport | undefined;
  const failResult = (): VerificationResult => ({
    targetDir: normalized, passed: false, productionFiles: files, productionLines: lines, maxProductionLines: config.maxProductionLines, steps,
    ...(testQuality ? { testHygiene: testQuality } : {}),
    ...(structureChecks ? { structuralRatchet: structureChecks } : {}),
  });

  const specMd = options?.specMarkdown !== undefined
    ? options.specMarkdown
    : options?.specPath && fs.existsSync(options.specPath) ? fs.readFileSync(options.specPath, 'utf8') : undefined;
  const effectiveTaskKind = options?.taskKind ?? (specMd ? parseSpecHeaderKindAndTransition(specMd).taskKind : undefined);
  let cachedDeltas: TaskProductionLineDeltas | null = null;
  const getTaskLineDeltas = async (): Promise<TaskProductionLineDeltas | null> => {
    if (!options?.baseRef) return null;
    if (!cachedDeltas) cachedDeltas = await computeTaskProductionLineDeltas(normalized, options.baseRef, config.loc, config.paths);
    return cachedDeltas;
  };

  if (config.maxProductionLines > 0) {
    const locPassed = lines <= config.maxProductionLines;
    steps.push({ step: 'loc-cap', passed: locPassed, durationMs: 0, detail: locPassed ? `Production LOC ${lines}/${config.maxProductionLines} across ${files} files.` : `Second-System LOC ceiling exceeded: ${lines} > ${config.maxProductionLines} across ${files} files.` });
    if (!locPassed) return failResult();
  }
  if (config.maxTaskNetLines && config.maxTaskNetLines > 0 && options?.baseRef) {
    const t0 = Date.now(), netAdded = (await getTaskLineDeltas())!.netTotal;
    const taskLocPassed = netAdded <= config.maxTaskNetLines;
    steps.push({
      step: 'task-loc-cap', passed: taskLocPassed, durationMs: Date.now() - t0,
      detail: taskLocPassed ? `Task net production LOC ${netAdded}/${config.maxTaskNetLines} (base ${options.baseRef}).` : `Task net LOC ceiling exceeded: ${netAdded} > ${config.maxTaskNetLines} (base ${options.baseRef}).`,
    });
    if (!taskLocPassed) return failResult();
  }
  if (!options?.disableWriteGuard && config.writeGuard?.mode !== 'off' && options?.changedFiles !== undefined) {
    if (specMd !== undefined || options.governanceGuard !== undefined) {
      const t0 = Date.now();
      const lineDeltas = effectiveTaskKind === 'consolidate' && options.baseRef ? await getTaskLineDeltas() : null;
      const explicitExisting = options.existingFiles ?? options.governanceGuard?.existingFiles;
      const detected = explicitExisting === undefined && options.baseRef && options.changedFiles.length > 0
        ? await detectWorktreeExistingAndDeletedFiles(normalized, options.baseRef)
        : null;
      const resolvedExisting = explicitExisting ?? detected?.existingFiles;
      const mergedDeleted = [...new Set([
        ...(options.governanceGuard?.deletedFiles ?? []),
        ...(detected?.deletedFiles ?? []),
      ])];
      const mergedGovernance = options.governanceGuard
        ? {
            ...options.governanceGuard,
            ...(mergedDeleted.length > 0 ? { deletedFiles: mergedDeleted } : {}),
          }
        : undefined;
      const wgEval = evaluateSpecWriteGuard({
        specMarkdown: specMd ?? '',
        ...(options.specPath ? { specPath: options.specPath } : {}),
        changedFiles: options.changedFiles,
        ...(resolvedExisting !== undefined ? { existingFiles: resolvedExisting } : {}),
        ...(!mergedGovernance && mergedDeleted.length > 0 ? { deletedFiles: mergedDeleted } : {}),
        ...(config.writeGuard ? { config: config.writeGuard } : {}),
        ...(mergedGovernance ? { governanceGuard: mergedGovernance } : {}),
        ...(effectiveTaskKind !== undefined ? { taskKind: effectiveTaskKind } : {}),
        ...(lineDeltas ? { netProductionLines: lineDeltas.netTotal } : {}),
        ...(options.transitionWaiver !== undefined ? { transitionWaiver: options.transitionWaiver } : {}),
        ...(options.consolidateMaxExtraCallerFiles !== undefined ? { consolidateMaxExtraCallerFiles: options.consolidateMaxExtraCallerFiles } : {}),
        ...(options.now ? { now: options.now } : {}),
        paths: resolveProjectPaths(normalized, config),
      });
      steps.push(formatWriteGuardStepResult(wgEval, Date.now() - t0));
      if (!wgEval.passed) return failResult();
    }
  }
  const trimmedBaseRef = options?.baseRef?.trim();
  if (config.structureChecks?.mode !== 'off' && trimmedBaseRef && options?.changedFiles?.length) {
    const lineDeltas = await getTaskLineDeltas();
    const specSlug = options.specPath ? path.posix.basename(options.specPath.replace(/\\/g, '/'), path.posix.extname(options.specPath)) : undefined;
    const report = await evaluateStructuralRatchets({
      targetDir: normalized,
      baseRef: trimmedBaseRef,
      changedFiles: options.changedFiles,
      ...(config.loc ? { loc: config.loc } : {}),
      ...(config.paths ? { paths: config.paths } : {}),
      ...(config.structureChecks ? { config: config.structureChecks } : {}),
      ...(effectiveTaskKind !== undefined ? { taskKind: effectiveTaskKind } : {}),
      ...(options.transitionWaiver !== undefined ? { transitionWaiver: options.transitionWaiver } : {}),
      ...(lineDeltas ? { perFileNet: lineDeltas.perFileNet, netTotal: lineDeltas.netTotal } : {}),
      ...(specSlug ? { slug: specSlug } : {}),
      ...(options.now ? { now: options.now } : {}),
    });
    if (report.enabled) {
      structureChecks = report;
      steps.push(formatStructuralRatchetStepResult(report));
      if (!report.passed) return failResult();
    }
  }
  if (config.testQuality?.mode !== 'off' && trimmedBaseRef && options?.changedFiles?.length) {
    const testPathsHint: Pick<PathsConfig, 'tests'> | undefined = config.paths?.tests
      ? { tests: config.paths.tests }
      : config.testQuality?.testRoots?.length
        ? undefined
        : { tests: resolveProjectPaths(normalized, config).testsDir };
    if (options.changedFiles.some((f) => isTestFileRel(f, config.testQuality, testPathsHint, config.loc))) {
      const t0 = Date.now();
      const report = await evaluateTaskTestHygiene(normalized, trimmedBaseRef, options.changedFiles, config);
      testQuality = report;
      const hygienePassed = true;
      steps.push({
        step: 'test-hygiene',
        passed: hygienePassed,
        durationMs: Date.now() - t0,
        detail: formatTestHygieneStepDetail(report),
      });
    }
  }

  const pkgPath = path.join(normalized, 'package.json');
  const scripts = !config.verifyCommands && fs.existsSync(pkgPath) ? ((JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> }).scripts ?? {}) : {};
  const stepChangedFiles = options?.scopeChangedFiles ?? options?.changedFiles;
  const changedNorm = stepChangedFiles?.map((f) => f.replace(/\\/g, '/'));
  let preparedEnv = process.env;
  if (config.environment?.verifyProfile) {
    const started = Date.now();
    const { root, slug } = options?.environmentOwner ?? { root: normalized, slug: 'repo-main' };
    try {
      preparedEnv = await ensureEnvironment(root, normalized, config.environment, config.environment.verifyProfile, slug);
    } catch (error) {
      steps.push({ step: 'environment', passed: false, durationMs: Date.now() - started, detail: String(error) });
      return failResult();
    }
  }
  const promotedFullSet = new Set(options?.promoteFullSteps ?? []);
  const applicable = new Set(config.verifyCommands?.filter(c =>
    matchesVerification(c, changedNorm, promotedFullSet.has(c.name))));
  // Commands may branch on CRUCIBLE_VERIFY_TIER. When no full check is
  // deferred, execute the complete selection with the same env as a full run.
  const deferredFull = options?.tier === 'fast' && (config.verifyCommands
    ? config.verifyCommands.some(c => c.tier === 'full' && applicable.has(c) && !promotedFullSet.has(c.name))
    : Boolean(scripts.test));
  const stepEnv = buildVerifyStepEnv({
    tier: deferredFull ? 'fast' : 'full',
    ...(stepChangedFiles !== undefined ? { changedFiles: stepChangedFiles } : {}),
    ...(options?.baseRef !== undefined ? { baseRef: options.baseRef } : {}),
    ...(options?.fullScope !== undefined ? { fullScope: options.fullScope } : {}),
  }, preparedEnv);

  const runOneCommand = async (item: { step: string; cmd: string; nixCmd: string; nixArgs: string[] }): Promise<VerifyStepResult> => {
    const trivial = tryEvaluateTrivialNodeExitCommand(item.cmd);
    if (trivial) return makeTrivialVerifyStepResult(item.step, trivial.exitCode);
    const t = wrapTask(item.step, item.cmd, item.nixCmd, item.nixArgs);
    const timeoutMs = isTestVerifyCommandName(item.step) ? 0 : config.evaluatorTimeoutMs;
    return runVerifyStep(t.step, normalized, t.cmd, t.args, timeoutMs, stepEnv, t.verbatim);
  };

  const runCommandsSeq = async (items: Array<{ step: string; cmd: string; nixCmd: string; nixArgs: string[] }>): Promise<boolean> => {
    for (const item of items) {
      const stepRes = await runOneCommand(item);
      steps.push(stepRes);
      if (!stepRes.passed) return false;
    }
    return true;
  };

  const runCommandsParallel = async (items: Array<{ step: string; cmd: string; nixCmd: string; nixArgs: string[] }>): Promise<boolean> => {
    const results = await Promise.all(items.map((item) => runOneCommand(item)));
    steps.push(...results);
    return results.every((r) => r.passed);
  };

  if (config.verifyCommands) {
    type PlannedStep =
      | { kind: 'skip'; step: string; detail: string }
      | { kind: 'run'; cmd: VerifyCommandConfig; lockGroup: string; lockScope: 'repo' | 'worktree'; maxConcurrency?: number };
    const planned: PlannedStep[] = config.verifyCommands.map((c) => {
      // Only an applicable full check makes a fast verification incomplete.
      if (!applicable.has(c)) {
        return { kind: 'skip', step: c.name, detail: 'skipped (no matching changed files)' };
      }
      if (deferredFull && c.tier === 'full' && !promotedFullSet.has(c.name)) {
        return { kind: 'skip', step: c.name, detail: 'skipped (tier=full)' };
      }
      const lockGroup = c.lockGroup?.trim() || 'default';
      const lockScope: 'repo' | 'worktree' = c.lockScope ?? 'repo';
      const maxConcurrency = c.lockConcurrency ?? config.verifyLockLimits?.[lockGroup];
      return {
        kind: 'run',
        cmd: c,
        lockGroup,
        lockScope,
        ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
      };
    });

    for (let i = 0; i < planned.length; ) {
      const item = planned[i]!;
      if (item.kind === 'skip') {
        steps.push({ step: item.step, passed: true, durationMs: 0, detail: item.detail, skipped: true });
        i += 1;
        continue;
      }
      const group = item.lockGroup;
      const scope = item.lockScope;
      const maxConcurrency = item.maxConcurrency;
      const batch: VerifyCommandConfig[] = [];
      while (i < planned.length) {
        const cur = planned[i]!;
        if (cur.kind !== 'run' || cur.lockGroup !== group || cur.lockScope !== scope || cur.maxConcurrency !== maxConcurrency) break;
        batch.push(cur.cmd);
        i += 1;
      }
      const runBatch = async (): Promise<boolean> => {
        for (let j = 0; j < batch.length; ) {
          const cur = batch[j]!;
          const pg = cur.parallelGroup?.trim() || '';
          if (!pg) {
            const ok = await runCommandsSeq([{ step: cur.name, cmd: cur.command, nixCmd: '/bin/sh', nixArgs: ['-c', cur.command] }]);
            if (!ok) return false;
            j += 1;
            continue;
          }
          const sub: VerifyCommandConfig[] = [];
          while (j < batch.length && (batch[j]!.parallelGroup?.trim() || '') === pg) {
            sub.push(batch[j]!);
            j += 1;
          }
          const mapped = sub.map((c) => ({ step: c.name, cmd: c.command, nixCmd: '/bin/sh', nixArgs: ['-c', c.command] }));
          const ok = mapped.length > 1 ? await runCommandsParallel(mapped) : await runCommandsSeq(mapped);
          if (!ok) return false;
        }
        return true;
      };
      const batchPassed = group === 'none' || !options?.withStepLock
        ? await runBatch()
        : await options.withStepLock(group, runBatch, {
            lockScope: scope,
            ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
          });
      if (!batchPassed) return failResult();
    }
  } else {
    const fallbackKeys = deferredFull
      ? (['build', 'typecheck'] as const)
      : (['build', 'typecheck', 'test'] as const);
    const runnable = fallbackKeys.filter((k) => Boolean(scripts[k]));
    if (runnable.length > 0) {
      const runFallback = () => runCommandsSeq(runnable.map((s) => ({ step: s, cmd: `npm run ${s}`, nixCmd: 'npm', nixArgs: ['run', s] })));
      const ok = options?.withStepLock ? await options.withStepLock('default', runFallback) : await runFallback();
      if (!ok) return failResult();
    }
    if (deferredFull) {
      steps.push({ step: 'test', passed: true, durationMs: 0, detail: 'skipped (tier=fast fallback)', skipped: true });
    }
  }
  return {
    targetDir: normalized, passed: true, verifyConfigHash, productionFiles: files, productionLines: lines, maxProductionLines: config.maxProductionLines, steps,
    ...(testQuality ? { testHygiene: testQuality } : {}),
    ...(structureChecks ? { structuralRatchet: structureChecks } : {}),
  };
}

const BLACKBOX_ENV_ALLOWLIST = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'COMSPEC', 'WINDIR', 'OS',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
  'LANG', 'TZ', 'TERM', 'CI', 'NODE_ENV', 'NO_COLOR', 'FORCE_COLOR',
]);

/** Builds a strictly allowlisted child-process environment for executing untrusted black-box Vitest files. */
export function buildSanitizedBlackboxEnv(reportDir: string, sourceEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, val] of Object.entries(sourceEnv)) {
    if (val === undefined) continue;
    const upper = key.toUpperCase();
    if (BLACKBOX_ENV_ALLOWLIST.has(upper) || upper.startsWith('LC_')) env[key] = val;
  }
  env['HOME'] = reportDir;
  env['USERPROFILE'] = reportDir;
  env['TEMP'] = reportDir;
  env['TMP'] = reportDir;
  env['TMPDIR'] = reportDir;
  return env;
}

/** Writes and runs a blind-generated Vitest file inside a worktree, cleaning it up deterministically. */
export async function executeBlackboxTestFile(params: { worktreePath: string; evaluatorId: string; testFileContent: string; timeoutMs?: number; testsDir?: string }): Promise<BlackboxExecutionOutcome> {
  const root = normalizeWinPath(params.worktreePath);
  const testsDir = (params.testsDir ?? 'tests').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') || 'tests';
  const relPath = `${testsDir}/__crucible_blind_${params.evaluatorId}__.test.ts`;
  const absPath = path.join(root, relPath);

  const sf = ts.createSourceFile(relPath, params.testFileContent, ts.ScriptTarget.ES2023, true);
  const parseDiags = (sf as unknown as { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics;
  if (parseDiags && parseDiags.length > 0) {
    return { compiled: false, executed: false, passedTests: 0, failedTests: 0, failureSummary: `Syntax error: ${parseDiags.slice(0, 3).map((d) => ts.flattenDiagnosticMessageText(d.messageText, ' ')).join('; ')}`, generatedTestRelPath: relPath };
  }

  const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-vitest-'));
  const jsonReportPath = path.join(reportDir, 'report.json');
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, params.testFileContent, 'utf8');

  try {
    const localVitest = path.join(root, 'node_modules', 'vitest', 'vitest.mjs');
    const hasLocal = fs.existsSync(localVitest);
    const vitestArgs = ['run', relPath, '--reporter=json', `--outputFile=${jsonReportPath}`];
    const command = hasLocal ? process.execPath : process.platform === 'win32' ? process.env['ComSpec'] || 'cmd.exe' : 'npx';
    const args = hasLocal ? [localVitest, ...vitestArgs] : process.platform === 'win32' ? ['/d', '/c', 'npx', 'vitest', ...vitestArgs] : ['vitest', ...vitestArgs];

    const proc = await runChildProcess({ command, args, cwd: root, env: buildSanitizedBlackboxEnv(reportDir), timeoutMs: 0 });
    if (!fs.existsSync(jsonReportPath)) {
      return { compiled: false, executed: false, passedTests: 0, failedTests: 0, failureSummary: tailText(proc.stderr || proc.stdout || 'Vitest produced no JSON report.'), generatedTestRelPath: relPath };
    }

    const report = JSON.parse(fs.readFileSync(jsonReportPath, 'utf8')) as {
      numPassedTests?: number; numFailedTests?: number; numTotalTests?: number;
      testResults?: Array<{ status?: string; message?: string; assertionResults?: Array<{ status?: string; fullName?: string; failureMessages?: string[] }> }>;
    };
    const suite = report.testResults?.[0];
    const assertions = suite?.assertionResults ?? [];
    const totalTests = report.numTotalTests ?? assertions.length;
    const passedTests = report.numPassedTests ?? 0;
    const failedTests = report.numFailedTests ?? 0;

    if ((totalTests === 0 || passedTests + failedTests === 0) && (suite?.status === 'failed' || proc.exitCode !== 0)) {
      return { compiled: false, executed: false, passedTests: 0, failedTests: 0, failureSummary: tailText(suite?.message || proc.stderr || proc.stdout), generatedTestRelPath: relPath };
    }
    if (totalTests === 0 || passedTests + failedTests === 0) {
      return { compiled: true, executed: false, passedTests: 0, failedTests: 0, failureSummary: 'Blackbox test file executed 0 tests.', generatedTestRelPath: relPath };
    }
    const failedMsgs = assertions.filter((a) => a.status === 'failed').map((a) => `${a.fullName ?? 'test'}: ${(a.failureMessages ?? []).join(' ')}`).join('\n');
    return { compiled: true, executed: true, passedTests, failedTests, failureSummary: failedTests > 0 ? tailText(failedMsgs || proc.stderr || proc.stdout) : null, generatedTestRelPath: relPath };
  } finally {
    fs.rmSync(absPath, { force: true });
    fs.rmSync(reportDir, { recursive: true, force: true });
  }
}
