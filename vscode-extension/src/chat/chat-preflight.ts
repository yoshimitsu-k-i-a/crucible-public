import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveWorkspacePaths } from '../shared/project-paths.js';

export type PreflightFindingKind =
  | 'dirty-workspace'
  | 'active-worktree'
  | 'other-session-worktree'
  | 'failing-trial'
  | 'missing-ref'
  | 'spec-status'
  | 'slow-verify'
  | 'preflight-degraded';

export interface PreflightSessionScope {
  sessionId: string;
  otherSessionOwners?: ReadonlyMap<string, string> | undefined;
}

export type ProbeState = 'ok' | 'unknown' | 'skipped';

export interface ProbeStatus {
  probe: 'refs' | 'worktrees' | 'dirty-workspace' | 'slow-verify';
  state: ProbeState;
  detail?: string | undefined;
}

export interface PreflightOptions {
  isFreshBackend: boolean;
  userMessage: string;
  budgetMs?: number | undefined;
  gitTimeoutMs?: number | undefined;
  maxChars?: number | undefined;
  now?: (() => number) | undefined;
  execGit?: ((repoRoot: string, args: string[], timeoutMs: number) => string | null) | undefined;
  sessionScope?: PreflightSessionScope | undefined;
}

export interface PreflightFinding {
  kind: PreflightFindingKind;
  summary: string;
}

export interface PreflightResult {
  findings: PreflightFinding[];
  section: string;
  elapsedMs: number;
  truncatedByBudget: boolean;
  probeStates: ProbeStatus[];
  degraded: boolean;
}

interface ParsedTaskInfo {
  slug: string;
  statusLabel: string;
  verifyPassed?: boolean | undefined;
  verifyAttempts?: number | undefined;
  failedStep?: string | undefined;
  deferredQuota: boolean;
  postAcceptRegression: boolean;
  hasPendingEvaluators: boolean;
  isFailing: boolean;
  isActiveForSpec: boolean;
}

interface ParsedVerifyRow {
  step: string;
  runs: number;
  fails: number;
  avgRaw: string;
  avgMs: number | null;
}

const DEFAULT_BUDGET_MS = 400;
const DEFAULT_GIT_TIMEOUT_MS = 250;
const DEFAULT_MAX_CHARS = 1200;
const MAX_TRIAL_FILES = 50;
const MAX_TRIAL_FILE_BYTES = 512 * 1024;
const MAX_COST_REPORT_BYTES = 64 * 1024;
const MAX_REF_CANDIDATES = 10;
const MAX_SLOW_VERIFY_FINDINGS = 3;
const SLOW_VERIFY_THRESHOLD_MS = 30_000;
const TRUNCATED_SUFFIX = '\n... (truncated)';

const ROOT_CONFIG_FILES = new Set([
  'crucible.config.json',
  'package.json',
  'tsconfig.json',
  'tsconfig.test.json',
  'AGENTS.md',
  'CRUCIBLE.md',
  'ESSENTIAL.md',
  'overview.md',
]);

const DEFAULT_REF_PREFIXES = [
  'specs',
  'src',
  'vscode-extension',
  'tests',
  'docs',
];

const isPlainObject = (val: unknown): val is Record<string, unknown> =>
  typeof val === 'object' && val !== null && !Array.isArray(val);

function defaultExecGit(repoRoot: string, args: string[], timeoutMs: number): string | null {
  try {
    return execFileSync('git', args, {
      cwd: repoRoot,
      timeout: timeoutMs,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

function clampNonNegNumber(raw: number | undefined, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return Math.max(0, raw);
}

function clampPositiveInt(raw: number | undefined, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return Math.max(1, Math.floor(raw));
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\');
  }
  return trimmed;
}

function parsePorcelainPath(line: string): string | null {
  if (line.length < 4) return null;
  let body = line.slice(3);
  const arrowIdx = body.lastIndexOf(' -> ');
  if (arrowIdx >= 0) {
    body = body.slice(arrowIdx + 4);
  }
  const normalized = unquoteGitPath(body).replace(/\\/g, '/').replace(/^\.\//, '');
  return normalized || null;
}

function isRuntimePath(relPath: string): boolean {
  return relPath === '.crucible-runtime' || relPath.startsWith('.crucible-runtime/');
}

function extractSpecSlugFromRelPath(relPath: string, specPrefixes: readonly string[]): string | null {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  for (const prefix of specPrefixes) {
    const cleanPrefix = prefix.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!cleanPrefix) continue;
    if (normalized.startsWith(`${cleanPrefix}/`) && normalized.endsWith('.md')) {
      const slug = normalized.slice(cleanPrefix.length + 1, -3);
      if (slug && !slug.includes('/')) return slug;
    }
  }
  return null;
}

function collectDirtyWorkspaceFinding(
  repoRoot: string,
  execGit: (repoRoot: string, args: string[], timeoutMs: number) => string | null,
  timeoutMs: number,
  filter?: { specPrefixes: readonly string[]; otherSessionOwners: ReadonlyMap<string, string> },
): { state: 'ok'; finding: PreflightFinding | null } | { state: 'unknown'; detail: string } {
  const out = execGit(repoRoot, ['status', '--porcelain', '-uall'], timeoutMs);
  if (out === null) return { state: 'unknown', detail: 'git timeout/error' };
  const changed: string[] = [];
  const seen = new Set<string>();
  for (const line of out.split(/\r?\n/)) {
    const parsed = parsePorcelainPath(line);
    if (!parsed || isRuntimePath(parsed) || seen.has(parsed)) continue;
    if (filter && filter.otherSessionOwners.size > 0) {
      const specSlug = extractSpecSlugFromRelPath(parsed, filter.specPrefixes);
      if (specSlug && filter.otherSessionOwners.has(specSlug)) continue;
    }
    seen.add(parsed);
    changed.push(parsed);
  }
  if (changed.length === 0) return { state: 'ok', finding: null };
  const preview = changed.slice(0, 5).join(', ');
  const suffix = changed.length > 5 ? ', ...' : '';
  return {
    state: 'ok',
    finding: {
      kind: 'dirty-workspace',
      summary: `Uncommitted workspace changes: ${changed.length} file(s) (${preview}${suffix})`,
    },
  };
}

function listWorktreeSlugs(repoRoot: string): string[] {
  const wtDir = path.join(repoRoot, '.crucible-runtime', 'worktrees');
  try {
    if (!fs.existsSync(wtDir)) return [];
    const entries = fs.readdirSync(wtDir, { withFileTypes: true });
    return entries
      .filter((ent) => !ent.isSymbolicLink() && ent.isDirectory())
      .map((ent) => ent.name)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

function extractFailedStep(
  rec: Record<string, unknown>,
  verifyObj: Record<string, unknown> | undefined,
  verificationObj?: Record<string, unknown> | undefined,
): string | undefined {
  const containers: Array<Record<string, unknown> | undefined> = [verifyObj, verificationObj, rec];
  for (const obj of containers) {
    if (!obj) continue;
    for (const key of ['failedStep', 'failingStep']) {
      const val = obj[key];
      if (typeof val === 'string' && val.trim()) return val.trim();
    }
  }
  for (const obj of containers) {
    if (!obj || !Array.isArray(obj['steps'])) continue;
    for (const item of obj['steps']) {
      if (!isPlainObject(item)) continue;
      if (item['passed'] === false && typeof item['step'] === 'string' && item['step'].trim()) {
        return item['step'].trim();
      }
    }
  }
  return undefined;
}

function parseStatusRecord(raw: unknown, fallbackSlug: string): ParsedTaskInfo | null {
  if (!isPlainObject(raw)) return null;
  const slug = typeof raw['slug'] === 'string' && raw['slug'].trim() ? raw['slug'].trim() : fallbackSlug;
  const rawPhase = typeof raw['phase'] === 'string' && raw['phase'].trim()
    ? raw['phase'].trim()
    : typeof raw['status'] === 'string' && raw['status'].trim()
      ? raw['status'].trim()
      : undefined;
  const verifyObj = isPlainObject(raw['verify']) ? raw['verify'] : undefined;
  const verificationObj = isPlainObject(raw['verification']) ? raw['verification'] : undefined;
  const verifyPassed = typeof raw['verifyPassed'] === 'boolean'
    ? raw['verifyPassed']
    : typeof verificationObj?.['passed'] === 'boolean'
      ? verificationObj['passed']
      : typeof verifyObj?.['passed'] === 'boolean'
        ? verifyObj['passed']
        : undefined;
  const verifyAttempts = typeof raw['verifyAttempts'] === 'number' && Number.isFinite(raw['verifyAttempts'])
    ? raw['verifyAttempts']
    : undefined;
  const failedStep = extractFailedStep(raw, verifyObj, verificationObj);

  const statusLabel = rawPhase
    ?? (verifyPassed === false ? 'VERIFY_FAILED' : verifyPassed === true ? 'VERIFIED_READY' : 'UNKNOWN');
  const upperPhase = statusLabel.toUpperCase();
  const isClosed = upperPhase === 'MERGED' || upperPhase === 'ACCEPTED' || upperPhase === 'DISCARDED';
  const isFailing = (
    verifyPassed === false
    || upperPhase === 'VERIFY_FAILED'
    || upperPhase === 'REVIEW_ACTION_NEEDED'
    || (!isClosed && verifyAttempts !== undefined && verifyAttempts >= 2)
  );
  const isActiveForSpec = isFailing || !isClosed;

  return {
    slug,
    statusLabel,
    ...(verifyPassed !== undefined ? { verifyPassed } : {}),
    ...(verifyAttempts !== undefined ? { verifyAttempts } : {}),
    ...(failedStep !== undefined ? { failedStep } : {}),
    deferredQuota: false,
    postAcceptRegression: false,
    hasPendingEvaluators: false,
    isFailing,
    isActiveForSpec,
  };
}

function parseTrialRecord(raw: unknown, fallbackSlug: string): ParsedTaskInfo | null {
  if (!isPlainObject(raw)) return null;
  const slug = typeof raw['slug'] === 'string' && raw['slug'].trim() ? raw['slug'].trim() : fallbackSlug;
  const mergedSha = typeof raw['mergedCommitSha'] === 'string' && raw['mergedCommitSha'].trim()
    ? raw['mergedCommitSha'].trim()
    : undefined;
  const rawStatus = typeof raw['status'] === 'string' && raw['status'].trim()
    ? raw['status'].trim()
    : undefined;
  const overallRec = typeof raw['overallRecommendation'] === 'string' && raw['overallRecommendation'].trim()
    ? raw['overallRecommendation'].trim()
    : undefined;
  const deterministicPassed = typeof raw['deterministicPassed'] === 'boolean' ? raw['deterministicPassed'] : undefined;
  const canMerge = typeof raw['canMerge'] === 'boolean' ? raw['canMerge'] : undefined;
  const postAcceptRegression = raw['postMergeRegression'] === true || raw['postAcceptRegression'] === true;
  const pendingEvaluators = Array.isArray(raw['pendingEvaluators'])
    ? raw['pendingEvaluators'].filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];
  const hasPendingEvaluators = pendingEvaluators.length > 0;

  const verifyObj = isPlainObject(raw['verify']) ? raw['verify'] : undefined;
  const verifyPassed = typeof verifyObj?.['passed'] === 'boolean'
    ? verifyObj['passed']
    : deterministicPassed;
  const verifyAttempts = typeof raw['verifyAttempts'] === 'number' && Number.isFinite(raw['verifyAttempts'])
    ? raw['verifyAttempts']
    : undefined;
  const failedStep = extractFailedStep(raw, verifyObj);

  const blindObj = isPlainObject(raw['blind']) ? raw['blind'] : undefined;
  const hasDeferredEvaluator = Array.isArray(raw['evaluatorResults'])
    && raw['evaluatorResults'].some((ev) => isPlainObject(ev) && ev['status'] === 'DEFERRED_QUOTA');
  const deferredQuota = blindObj?.['deferredQuota'] === true || raw['deferredQuota'] === true || hasDeferredEvaluator;

  const rawUpperStatus = rawStatus?.toUpperCase();
  const isAcceptedOrMerged = (
    (Boolean(mergedSha) || rawUpperStatus === 'MERGED' || rawUpperStatus === 'ACCEPTED')
    && !postAcceptRegression
    && !hasPendingEvaluators
    && !deferredQuota
    && verifyPassed !== false
  );

  const isFailing = (
    verifyPassed === false
    || postAcceptRegression
    || deferredQuota
    || (!isAcceptedOrMerged && (
      rawUpperStatus === 'FAILED'
      || rawUpperStatus === 'REVIEW_ACTION_NEEDED'
      || canMerge === false
      || (verifyAttempts !== undefined && verifyAttempts >= 2)
      || hasPendingEvaluators
    ))
  );

  const statusLabel = rawStatus
    ?? (mergedSha
      ? (postAcceptRegression ? 'REGRESSION' : 'ACCEPTED')
      : overallRec ?? (verifyPassed === false ? 'FAILED' : 'PENDING'));

  const upperStatus = statusLabel.toUpperCase();
  const isActiveForSpec = isFailing || (!mergedSha && upperStatus !== 'MERGED' && upperStatus !== 'ACCEPTED' && upperStatus !== 'DISCARDED');

  return {
    slug,
    statusLabel,
    ...(verifyPassed !== undefined ? { verifyPassed } : {}),
    ...(verifyAttempts !== undefined ? { verifyAttempts } : {}),
    ...(failedStep !== undefined ? { failedStep } : {}),
    deferredQuota,
    postAcceptRegression,
    hasPendingEvaluators,
    isFailing,
    isActiveForSpec,
  };
}

function readTaskRecordsDir(
  dirPath: string,
  hasBudget: () => boolean,
  parseRecord: (raw: unknown, fallbackSlug: string) => ParsedTaskInfo | null,
): { bySlug: Map<string, ParsedTaskInfo>; truncatedByBudget: boolean } {
  const bySlug = new Map<string, ParsedTaskInfo>();
  let truncatedByBudget = false;
  try {
    if (!fs.existsSync(dirPath)) return { bySlug, truncatedByBudget };
    const candidates: Array<{ name: string; fullPath: string; mtimeMs: number }> = [];
    for (const ent of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (ent.isSymbolicLink() || !ent.isFile() || !ent.name.toLowerCase().endsWith('.json')) continue;
      const fullPath = path.join(dirPath, ent.name);
      try {
        const st = fs.statSync(fullPath);
        if (!st.isFile() || st.size > MAX_TRIAL_FILE_BYTES) continue;
        candidates.push({ name: ent.name, fullPath, mtimeMs: st.mtimeMs });
      } catch {
        continue;
      }
    }
    candidates.sort((a, b) => (b.mtimeMs - a.mtimeMs) || a.name.localeCompare(b.name));
    for (const cand of candidates.slice(0, MAX_TRIAL_FILES)) {
      if (!hasBudget()) {
        truncatedByBudget = true;
        break;
      }
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(cand.fullPath, 'utf8'));
        const info = parseRecord(parsed, path.basename(cand.name, '.json'));
        if (info && !bySlug.has(info.slug)) {
          bySlug.set(info.slug, info);
        }
      } catch {
        continue;
      }
    }
  } catch {
    return { bySlug, truncatedByBudget };
  }
  return { bySlug, truncatedByBudget };
}

function mergeTaskRecords(
  statusesBySlug: ReadonlyMap<string, ParsedTaskInfo>,
  trialsBySlug: ReadonlyMap<string, ParsedTaskInfo>,
): Map<string, ParsedTaskInfo> {
  const merged = new Map<string, ParsedTaskInfo>();
  for (const [slug, trial] of trialsBySlug) {
    merged.set(slug, trial);
  }
  for (const [slug, status] of statusesBySlug) {
    const trial = trialsBySlug.get(slug);
    if (!trial) {
      merged.set(slug, status);
      continue;
    }
    const isFailing = status.isFailing || trial.deferredQuota || trial.postAcceptRegression || trial.hasPendingEvaluators;
    merged.set(slug, {
      ...status,
      deferredQuota: trial.deferredQuota,
      postAcceptRegression: trial.postAcceptRegression,
      hasPendingEvaluators: trial.hasPendingEvaluators,
      isFailing,
      isActiveForSpec: isFailing || status.isActiveForSpec,
    });
  }
  return merged;
}

function formatTrialDetails(trial: ParsedTaskInfo): string {
  const parts = [`status: ${trial.statusLabel}`];
  if (trial.verifyAttempts !== undefined) parts.push(`verifyAttempts: ${trial.verifyAttempts}`);
  if (trial.failedStep) parts.push(`failedStep: ${trial.failedStep}`);
  if (trial.deferredQuota) parts.push('deferredQuota: true');
  return parts.join(', ');
}

function sanitizeCandidateToken(raw: string): string {
  let clean = raw.trim();
  clean = clean.replace(/^[`'"(\[]+/, '').replace(/[`'")\],.;:!?]+$/, '');
  clean = clean.replace(/#L\d+(?:-L?\d+)?$/i, '');
  clean = clean.replace(/:\d+(?::\d+)?$/, '');
  clean = clean.replace(/[`'")\],.;:!?]+$/, '');
  clean = clean.replace(/\\/g, '/').replace(/^\.\//, '');
  return clean;
}

function isSafeRepoRelativePath(repoRoot: string, relCandidate: string): boolean {
  if (!relCandidate || relCandidate.includes('\0')) return false;
  if (relCandidate.startsWith('/') || /^[a-zA-Z]:/.test(relCandidate)) return false;
  const normRoot = path.resolve(repoRoot);
  const resolved = path.resolve(normRoot, relCandidate);
  const rel = path.relative(normRoot, resolved);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractReferencedPaths(repoRoot: string, userMessage: string, extraPrefixes: readonly string[]): string[] {
  if (!userMessage) return [];
  const prefixes = Array.from(new Set([...DEFAULT_REF_PREFIXES, ...extraPrefixes].filter(Boolean)));
  const prefixAlt = prefixes.map(escapeRegex).join('|');
  const rootFileAlt = Array.from(ROOT_CONFIG_FILES).map(escapeRegex).join('|');
  const tokenRe = new RegExp(
    `(?:^|[\\s\`'"(\\[])((?:(?:${prefixAlt})\\/[^\\s\`'"()\\[\\]<>]+)|(?:${rootFileAlt}))(?=$|[\\s\`'")\\],.;:!?])`,
    'g',
  );

  const candidates: string[] = [];
  const seen = new Set<string>();

  const pushCandidate = (raw: string): void => {
    if (candidates.length >= MAX_REF_CANDIDATES) return;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) return;
    const clean = sanitizeCandidateToken(raw);
    if (!clean || /[*?<>{}$]/.test(clean)) return;
    if (clean.endsWith('/')) return;
    const isRootCfg = ROOT_CONFIG_FILES.has(clean);
    const hasPrefix = prefixes.some((p) => clean.startsWith(`${p}/`) && clean.length > p.length + 1);
    if (!isRootCfg && !hasPrefix) return;
    if (!isSafeRepoRelativePath(repoRoot, clean)) return;
    if (seen.has(clean)) return;
    seen.add(clean);
    candidates.push(clean);
  };

  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(userMessage)) !== null) {
    const hit = m[1];
    if (hit) pushCandidate(hit);
    if (candidates.length >= MAX_REF_CANDIDATES) break;
  }
  return candidates;
}

function readCappedText(filePath: string, maxBytes: number): string | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function parseDurationMs(raw: string): number | null {
  const cleaned = raw.replace(/`/g, '').trim().toLowerCase();
  if (!cleaned || cleaned === '-') return null;
  const partRe = /(\d+(?:\.\d+)?)\s*(ms|h|m|s)\b/g;
  let totalMs = 0;
  let matched = false;
  let m: RegExpExecArray | null;
  while ((m = partRe.exec(cleaned)) !== null) {
    const num = Number(m[1]);
    const unit = m[2];
    if (!Number.isFinite(num)) continue;
    matched = true;
    if (unit === 'ms') totalMs += num;
    else if (unit === 's') totalMs += num * 1000;
    else if (unit === 'm') totalMs += num * 60_000;
    else if (unit === 'h') totalMs += num * 3_600_000;
  }
  return matched ? totalMs : null;
}

function splitMarkdownRow(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|') || !trimmed.includes('|', 1)) return null;
  const inner = trimmed.replace(/^\|/, '').replace(/\|$/, '');
  return inner.split('|').map((c) => c.trim());
}

function isSeparatorRow(cells: readonly string[]): boolean {
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function parseSlowVerifyFindings(costReportText: string): PreflightFinding[] {
  const lines = costReportText.split(/\r?\n/);
  const rows: ParsedVerifyRow[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const headerCells = splitMarkdownRow(lines[i] ?? '');
    if (!headerCells) continue;
    const lower = headerCells.map((c) => c.toLowerCase());
    const stepIdx = lower.findIndex((h) => h === 'step' || h.includes('step'));
    const avgIdx = lower.findIndex((h) => h === 'avg' || h === '平均' || h.startsWith('avg ') || h.includes('avg'));
    const failsIdx = lower.findIndex((h) => h === 'fails' || h === 'failures' || h === '失敗数' || h.includes('fail'));
    const runsIdx = lower.findIndex((h) => h === 'runs' || h === '実行数' || h.includes('run'));
    if (stepIdx < 0 || (avgIdx < 0 && failsIdx < 0)) continue;

    const sep = splitMarkdownRow(lines[i + 1] ?? '');
    if (!sep || !isSeparatorRow(sep)) continue;

    for (let r = i + 2; r < lines.length; r += 1) {
      const cells = splitMarkdownRow(lines[r] ?? '');
      if (!cells) {
        i = r;
        break;
      }
      const rawStep = (cells[stepIdx] ?? '').replace(/`/g, '').trim();
      if (!rawStep || rawStep === '-') continue;
      const runs = runsIdx >= 0 ? (Number.parseInt(cells[runsIdx] ?? '0', 10) || 0) : 0;
      const fails = failsIdx >= 0 ? (Number.parseInt(cells[failsIdx] ?? '0', 10) || 0) : 0;
      const avgRaw = avgIdx >= 0 ? (cells[avgIdx] ?? '').replace(/`/g, '').trim() : '-';
      const avgMs = parseDurationMs(avgRaw);
      if ((avgMs !== null && avgMs >= SLOW_VERIFY_THRESHOLD_MS) || fails > 0) {
        rows.push({ step: rawStep, runs, fails, avgRaw: avgRaw || '-', avgMs });
      }
      if (r === lines.length - 1) i = r;
    }
  }

  rows.sort((a, b) => (b.fails - a.fails) || ((b.avgMs ?? 0) - (a.avgMs ?? 0)) || a.step.localeCompare(b.step));

  return rows.slice(0, MAX_SLOW_VERIFY_FINDINGS).map((row) => ({
    kind: 'slow-verify',
    summary: `Verify step "${row.step}" is slow/failing (avg: ${row.avgRaw}, fails: ${row.fails}/${row.runs})`,
  }));
}

function truncateUtf16Safe(text: string, maxChars: number): string {
  if (maxChars <= 0 || text.length <= maxChars) return maxChars <= 0 ? '' : text;
  let end = maxChars;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

function formatPreflightSection(findings: readonly PreflightFinding[], maxChars: number): string {
  if (findings.length === 0 || maxChars <= 0) return '';
  const raw = [
    '## Deterministic Preflight Findings',
    ...findings.map((f) => `- [${f.kind}] ${f.summary}`),
  ].join('\n');
  if (raw.length <= maxChars) return raw;
  if (maxChars <= TRUNCATED_SUFFIX.length) {
    return truncateUtf16Safe(TRUNCATED_SUFFIX.trimStart(), maxChars);
  }
  const head = truncateUtf16Safe(raw, maxChars - TRUNCATED_SUFFIX.length).trimEnd();
  return `${head}${TRUNCATED_SUFFIX}`;
}

function errDetail(err: unknown): string {
  return err instanceof Error && err.message ? err.message : String(err || 'unknown error');
}

/**
 * Runs fast, read-only, zero-LLM workspace probes before a Consultation turn
 * and formats only detected anomalies/facts into a bounded Markdown section.
 */
export function runConsultationPreflight(repoRoot: string, options: PreflightOptions): PreflightResult {
  const now = options.now ?? Date.now;
  const startMs = now();
  const budgetMs = clampNonNegNumber(options.budgetMs, DEFAULT_BUDGET_MS);
  const gitTimeoutMs = clampPositiveInt(options.gitTimeoutMs, DEFAULT_GIT_TIMEOUT_MS);
  const maxChars = clampNonNegNumber(options.maxChars, DEFAULT_MAX_CHARS);
  const execGit = options.execGit ?? defaultExecGit;

  const findings: PreflightFinding[] = [];
  const probeStates: ProbeStatus[] = [];
  let truncatedByBudget = false;
  const hasBudget = (): boolean => (now() - startMs) < budgetMs;

  if (!repoRoot) {
    return {
      findings,
      section: '',
      elapsedMs: Math.max(0, now() - startMs),
      truncatedByBudget,
      probeStates,
      degraded: false,
    };
  }

  let cachedWorkspacePaths: ReturnType<typeof resolveWorkspacePaths> | undefined;
  const getWorkspacePaths = () => {
    cachedWorkspacePaths ??= resolveWorkspacePaths(repoRoot);
    return cachedWorkspacePaths;
  };
  const referencedSpecs: Array<{ relPath: string; slug: string }> = [];
  const otherOwners = options.sessionScope?.otherSessionOwners;
  const activeOtherOwners = otherOwners && otherOwners.size > 0 ? otherOwners : undefined;

  // Probe 1: Referenced Path Integrity (fast local fs check, runs before slow git)
  if (!hasBudget()) {
    truncatedByBudget = true;
    probeStates.push({ probe: 'refs', state: 'skipped', detail: 'budget exceeded' });
  } else {
    try {
      const ws = getWorkspacePaths();
      const extraPrefixes = [ws.specsDir, ws.docsDir, ws.srcDir, ws.testsDir, ...ws.srcRoots];
      const candidates = extractReferencedPaths(repoRoot, options.userMessage, extraPrefixes);
      const specPrefixes = Array.from(new Set([ws.specsDir, 'specs']));
      for (const cand of candidates) {
        if (!isSafeRepoRelativePath(repoRoot, cand)) continue;
        if (!fs.existsSync(path.resolve(repoRoot, cand))) {
          findings.push({ kind: 'missing-ref', summary: `Referenced path not found: ${cand}` });
          continue;
        }
        const specSlug = extractSpecSlugFromRelPath(cand, specPrefixes);
        if (specSlug) referencedSpecs.push({ relPath: cand, slug: specSlug });
      }
      probeStates.push({ probe: 'refs', state: 'ok' });
    } catch (err: unknown) {
      probeStates.push({ probe: 'refs', state: 'unknown', detail: errDetail(err) });
    }
  }

  // Probe 2: Status-First Worktree & Task State Resolution (fresh & resumed)
  if (truncatedByBudget || !hasBudget()) {
    truncatedByBudget = true;
    probeStates.push({ probe: 'worktrees', state: 'skipped', detail: 'budget exceeded' });
  } else {
    try {
      const ws = getWorkspacePaths();
      const worktrees = listWorktreeSlugs(repoRoot);
      const statusDir = path.join(repoRoot, '.crucible-runtime', 'status');
      const statusRes = readTaskRecordsDir(statusDir, hasBudget, parseStatusRecord);
      if (statusRes.truncatedByBudget) truncatedByBudget = true;

      const trialsDir = path.join(repoRoot, ...ws.trialsDir.split('/'));
      const trialsRes = truncatedByBudget
        ? { bySlug: new Map<string, ParsedTaskInfo>(), truncatedByBudget: true }
        : readTaskRecordsDir(trialsDir, hasBudget, parseTrialRecord);
      if (trialsRes.truncatedByBudget) truncatedByBudget = true;

      const tasksBySlug = mergeTaskRecords(statusRes.bySlug, trialsRes.bySlug);
      const worktreeSet = new Set(worktrees);

      for (const slug of worktrees) {
        const task = tasksBySlug.get(slug);
        const otherOwnerId = activeOtherOwners?.get(slug);
        if (otherOwnerId) {
          findings.push({
            kind: 'other-session-worktree',
            summary: `worktree "${slug}" (Owned by another session. Do not modify or run; owner: ${otherOwnerId}, status: ${task ? task.statusLabel : 'orphan'})`,
          });
          continue;
        }
        findings.push({
          kind: 'active-worktree',
          summary: task
            ? `worktree "${slug}" (status: ${task.statusLabel})`
            : `worktree "${slug}" (orphan: no status or trial record)`,
        });
      }

      const failingTasks = Array.from(tasksBySlug.values())
        .filter((t) => t.isFailing && !activeOtherOwners?.has(t.slug))
        .sort((a, b) => a.slug.localeCompare(b.slug));
      for (const t of failingTasks) {
        findings.push({
          kind: 'failing-trial',
          summary: `trial "${t.slug}" (${formatTrialDetails(t)})`,
        });
      }

      for (const spec of referencedSpecs) {
        const otherOwnerId = activeOtherOwners?.get(spec.slug);
        if (otherOwnerId) {
          findings.push({
            kind: 'other-session-worktree',
            summary: `Spec "${spec.relPath}" (Owned by another session. Do not modify or run; owner: ${otherOwnerId}; DO NOT MODIFY/RUN)`,
          });
          continue;
        }
        const hasWorktree = worktreeSet.has(spec.slug);
        const task = tasksBySlug.get(spec.slug);
        const hasActiveTask = Boolean(task && task.isActiveForSpec);
        if (hasWorktree || hasActiveTask) {
          const parts: string[] = [];
          if (hasWorktree) parts.push('active worktree');
          if (task) parts.push(formatTrialDetails(task));
          findings.push({
            kind: 'spec-status',
            summary: `Spec "${spec.relPath}" has ${parts.join('; ')}`,
          });
        }
      }

      if (truncatedByBudget) {
        probeStates.push({ probe: 'worktrees', state: 'skipped', detail: 'budget exceeded' });
      } else {
        probeStates.push({ probe: 'worktrees', state: 'ok' });
      }
    } catch (err: unknown) {
      probeStates.push({ probe: 'worktrees', state: 'unknown', detail: errDetail(err) });
    }
  }

  // Probe 3: Dirty Workspace (fresh & resumed)
  if (truncatedByBudget || !hasBudget()) {
    truncatedByBudget = true;
    probeStates.push({ probe: 'dirty-workspace', state: 'skipped', detail: 'budget exceeded' });
  } else {
    try {
      const remainingMs = Math.max(1, Math.floor(budgetMs - (now() - startMs)));
      const dirtyFilter = activeOtherOwners
        ? { specPrefixes: Array.from(new Set([getWorkspacePaths().specsDir, 'specs'])), otherSessionOwners: activeOtherOwners }
        : undefined;
      const dirtyRes = collectDirtyWorkspaceFinding(repoRoot, execGit, Math.min(gitTimeoutMs, remainingMs), dirtyFilter);
      if (dirtyRes.state === 'unknown') {
        probeStates.push({ probe: 'dirty-workspace', state: 'unknown', detail: dirtyRes.detail });
      } else {
        if (dirtyRes.finding) findings.push(dirtyRes.finding);
        probeStates.push({ probe: 'dirty-workspace', state: 'ok' });
      }
    } catch (err: unknown) {
      probeStates.push({ probe: 'dirty-workspace', state: 'unknown', detail: errDetail(err) });
    }
  }

  // Probe 4: Slow Verify Bottleneck (fresh turns only)
  if (options.isFreshBackend) {
    if (truncatedByBudget || !hasBudget()) {
      truncatedByBudget = true;
      probeStates.push({ probe: 'slow-verify', state: 'skipped', detail: 'budget exceeded' });
    } else {
      try {
        const ws = getWorkspacePaths();
        const reportPath = path.join(repoRoot, ...ws.runtimeCostReportRel.split('/'));
        if (fs.existsSync(reportPath)) {
          const content = readCappedText(reportPath, MAX_COST_REPORT_BYTES);
          if (content) {
            findings.push(...parseSlowVerifyFindings(content));
          }
        }
        probeStates.push({ probe: 'slow-verify', state: 'ok' });
      } catch (err: unknown) {
        probeStates.push({ probe: 'slow-verify', state: 'unknown', detail: errDetail(err) });
      }
    }
  }

  const degradedProbes = probeStates.filter((p) => p.state !== 'ok');
  const degraded = degradedProbes.length > 0;
  if (degraded) {
    const summaryParts = degradedProbes.map((p) =>
      p.detail ? `${p.probe}=${p.state} (${p.detail})` : `${p.probe}=${p.state}`,
    );
    findings.push({
      kind: 'preflight-degraded',
      summary: `Preflight degraded: ${summaryParts.join(', ')}`,
    });
  }

  return {
    findings,
    section: formatPreflightSection(findings, maxChars),
    elapsedMs: Math.max(0, now() - startMs),
    truncatedByBudget,
    probeStates,
    degraded,
  };
}

export type TurnPreflightRunner = (
  repoRoot: string,
  options: { isFreshBackend: boolean; userMessage: string; sessionScope?: PreflightSessionScope | undefined },
) => { section: string; degraded?: boolean | undefined; probeStates?: readonly ProbeStatus[] | undefined };

function formatDegradedPreflightDetail(section: string, probeStates?: readonly ProbeStatus[]): string {
  const match = /^- \[preflight-degraded\]\s*(.+)$/m.exec(section);
  if (match?.[1]?.trim()) return match[1].trim();
  const degraded = (probeStates ?? []).filter((p) => p.state !== 'ok');
  if (degraded.length > 0) {
    const parts = degraded.map((p) => (p.detail ? `${p.probe}=${p.state} (${p.detail})` : `${p.probe}=${p.state}`));
    return `Preflight degraded: ${parts.join(', ')}`;
  }
  return 'Preflight degraded: one or more workspace probes did not complete';
}

/** Runs turn preflight safely, ensuring degraded/throwing probes surface `[preflight-degraded]` in both prompt and UI. */
export function runTurnPreflightSafe(
  runPreflightFn: TurnPreflightRunner,
  repoRoot: string,
  options: { isFreshBackend: boolean; userMessage: string; sessionScope?: PreflightSessionScope | undefined },
): { section: string; degradedLabel?: string | undefined } {
  try {
    const preflight = runPreflightFn(repoRoot, options);
    let section = preflight.section;
    if (preflight.degraded === true || section.includes('[preflight-degraded]')) {
      const detail = formatDegradedPreflightDetail(section, preflight.probeStates);
      if (!section.includes('[preflight-degraded]')) {
        section = section.trim()
          ? `${section.trimEnd()}\n- [preflight-degraded] ${detail}`
          : `## Deterministic Preflight Findings\n- [preflight-degraded] ${detail}`;
      }
      return { section, degradedLabel: `[preflight-degraded] ${detail}` };
    }
    return { section };
  } catch (err: unknown) {
    const summary = `Preflight degraded: preflight error (${errDetail(err)})`;
    return {
      section: `## Deterministic Preflight Findings\n- [preflight-degraded] ${summary}`,
      degradedLabel: `[preflight-degraded] ${summary}`,
    };
  }
}
