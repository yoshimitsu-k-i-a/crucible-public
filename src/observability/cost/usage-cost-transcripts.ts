import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { assertSafeSlug, isGovernanceRelPath, isPlainObject, nonNeg, normalizeWinPath, posUsd, resolveProjectPaths, SAFE_SLUG_PATTERN, type ResolvedProjectPaths } from '../../config.js';
import { withStateDb } from '../../infrastructure/database/state-db.js';
import { writeFileAtomic, writeOverviewSnapshot } from '../../infrastructure/database/state-snapshot.js';
import type { ActualBilling, ArtifactRuleConfig, CrucibleConfig, ModelUsageBucket, TokenUsage } from '../../types.js';
import { backfillLifecycleFromGit, classifyFileArtifact, computeUsageCostUsd, DEFAULT_USD_TO_JPY, extractSpecFeature, extractSpecModelHints, readLedgerEntries, resolveBilling, safeLoadCfg, stampRuntimeMeta, unwrapQuoted, usageTotalTokens, type LedgerEntry, type UsageLedgerEntry, type WorkspaceTranscriptClassification } from './usage-cost-core.js';
import { recordUsageEntry, refreshRuntimeCostReport } from './usage-cost-report.js';

const SAFE_CONV_RE = /^[A-Za-z0-9._-]+$/;
function assertSafeConvId(id: string): string {
  const t = id.trim();
  if (!t || t.includes('..') || !SAFE_CONV_RE.test(t)) throw new Error(`Invalid conversationId: "${id}".`);
  return t;
}

function resolvePackageVersionMtimeMs(packageDir?: string): number | undefined {
  try {
    const dir = normalizeWinPath(packageDir ?? path.resolve(import.meta.dirname, '../../..'));
    const mtimeMs = fs.statSync(path.join(dir, 'package.json')).mtimeMs;
    return Number.isFinite(mtimeMs) ? mtimeMs : undefined;
  } catch {
    return undefined;
  }
}

export function resolveAgyBrainDirs(env: NodeJS.ProcessEnv = process.env, explicitBrainDir?: string): string[] {
  const raw = explicitBrainDir?.trim() || env['CRUCIBLE_AGY_BRAIN_DIR']?.trim();
  if (raw) {
    const seen = new Set<string>(), dirs: string[] = [];
    for (const part of raw.split(path.delimiter)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const norm = normalizeWinPath(trimmed), key = process.platform === 'win32' ? norm.toLowerCase() : norm;
      if (!seen.has(key)) { seen.add(key); dirs.push(norm); }
    }
    return dirs;
  }
  return [path.join(os.homedir(), '.gemini', 'antigravity', 'brain'), path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain')];
}
export const resolveAgyBrainDir = (env: NodeJS.ProcessEnv = process.env): string => resolveAgyBrainDirs(env)[0]!;
export const getTranscriptPath = (conversationId: string, brainDir = resolveAgyBrainDir()): string => path.join(brainDir, assertSafeConvId(conversationId), '.system_generated', 'logs', 'transcript.jsonl');

export function findAgyTranscriptPath(conversationId: string, brainDirs: readonly string[] = resolveAgyBrainDirs()): string | null {
  const safeId = assertSafeConvId(conversationId);
  for (const dir of brainDirs) {
    const p = path.join(dir, safeId, '.system_generated', 'logs', 'transcript.jsonl');
    if (fs.existsSync(p)) return p;
  }
  return null;
}

type TranscriptRow = { stepIdx: number; rec: Record<string, unknown> };
const TRANSCRIPT_SCAN_CACHE_REL = '.crucible-runtime/transcript-scan-cache.json';
const TRANSCRIPT_SCAN_CACHE_VERSION = 2;
interface TranscriptScanCacheEntry {
  path: string;
  mtimeMs: number;
  size: number;
  matched: boolean;
  slug: string;
  role: 'worker' | 'plan';
  maxStep: number;
}
interface RepoScanCacheState {
  entries: Map<string, TranscriptScanCacheEntry>;
  diskMtimeMs: number | undefined;
  diskSize: number | undefined;
}
const transcriptScanCacheByRepo = new Map<string, RepoScanCacheState>();
const repoCacheKey = (root: string): string => (process.platform === 'win32' ? root.toLowerCase() : root);
const sameFsPath = (a: string, b: string): boolean => {
  const na = normalizeWinPath(a), nb = normalizeWinPath(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
};

function isValidScanCacheEntry(raw: unknown): raw is TranscriptScanCacheEntry {
  if (!isPlainObject(raw)) return false;
  return typeof raw['path'] === 'string' && raw['path'].length > 0 &&
    typeof raw['mtimeMs'] === 'number' && Number.isFinite(raw['mtimeMs']) &&
    typeof raw['size'] === 'number' && Number.isFinite(raw['size']) && raw['size'] >= 0 &&
    typeof raw['matched'] === 'boolean' &&
    typeof raw['slug'] === 'string' && raw['slug'].length > 0 &&
    (raw['role'] === 'worker' || raw['role'] === 'plan') &&
    typeof raw['maxStep'] === 'number' && Number.isInteger(raw['maxStep']) && raw['maxStep'] >= -1;
}

function loadRepoScanCache(root: string): { state: RepoScanCacheState; diskExists: boolean; diskCorrupt: boolean } {
  const key = repoCacheKey(root);
  let state = transcriptScanCacheByRepo.get(key);
  if (!state) {
    state = { entries: new Map(), diskMtimeMs: undefined, diskSize: undefined };
    transcriptScanCacheByRepo.set(key, state);
  }
  const cachePath = path.join(root, TRANSCRIPT_SCAN_CACHE_REL);
  let stat: fs.Stats;
  try { stat = fs.statSync(cachePath); } catch {
    if (state.diskMtimeMs !== undefined) {
      state.entries.clear();
      state.diskMtimeMs = undefined;
      state.diskSize = undefined;
    }
    return { state, diskExists: false, diskCorrupt: false };
  }
  if (state.diskMtimeMs === stat.mtimeMs && state.diskSize === stat.size) {
    return { state, diskExists: true, diskCorrupt: false };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as unknown;
    if (!isPlainObject(parsed) || parsed['version'] !== TRANSCRIPT_SCAN_CACHE_VERSION || !isPlainObject(parsed['entries'])) {
      state.entries.clear();
      state.diskMtimeMs = undefined;
      state.diskSize = undefined;
      return { state, diskExists: true, diskCorrupt: true };
    }
    let diskCorrupt = false;
    for (const [convId, rawEntry] of Object.entries(parsed['entries'])) {
      if (!SAFE_CONV_RE.test(convId) || !isValidScanCacheEntry(rawEntry)) { diskCorrupt = true; continue; }
      state.entries.set(convId, { ...rawEntry });
    }
    state.diskMtimeMs = stat.mtimeMs;
    state.diskSize = stat.size;
    return { state, diskExists: true, diskCorrupt };
  } catch {
    state.entries.clear();
    state.diskMtimeMs = undefined;
    state.diskSize = undefined;
    return { state, diskExists: true, diskCorrupt: true };
  }
}

function persistRepoScanCache(root: string, state: RepoScanCacheState): void {
  const cachePath = path.join(root, TRANSCRIPT_SCAN_CACHE_REL);
  const entriesObj: Record<string, TranscriptScanCacheEntry> = {};
  for (const key of [...state.entries.keys()].sort()) entriesObj[key] = state.entries.get(key)!;
  try {
    writeFileAtomic(cachePath, `${JSON.stringify({ version: TRANSCRIPT_SCAN_CACHE_VERSION, entries: entriesObj }, null, 2)}\n`);
    const st = fs.statSync(cachePath);
    state.diskMtimeMs = st.mtimeMs;
    state.diskSize = st.size;
  } catch { /* ignore cache write failures */ }
}

export function parseTranscriptText(raw: string): TranscriptRow[] {
  return raw.split(/\r?\n/).flatMap((line, idx) => {
    const trimmed = line.trim();
    if (!trimmed) return [];
    try { const rec = JSON.parse(trimmed) as unknown; return isPlainObject(rec) ? [{ stepIdx: typeof rec['step_index'] === 'number' && Number.isFinite(rec['step_index']) ? rec['step_index'] : idx, rec }] : []; } catch { return []; }
  });
}

function parseTranscriptRows(filePath: string): TranscriptRow[] {
  try { return fs.existsSync(filePath) ? parseTranscriptText(fs.readFileSync(filePath, 'utf8')) : []; } catch { return []; }
}

export function getMaxAgyTranscriptStepIndex(conversationId: string, brainDirOrDirs: string | readonly string[] = resolveAgyBrainDirs()): number {
  try {
    const dirs = typeof brainDirOrDirs === 'string' ? [brainDirOrDirs] : brainDirOrDirs;
    const p = findAgyTranscriptPath(conversationId, dirs);
    return p ? parseTranscriptRows(p).reduce((max, { rec }) => (typeof rec['step_index'] === 'number' && Number.isFinite(rec['step_index']) ? Math.max(max, rec['step_index']) : max), -1) : -1;
  } catch { return -1; }
}

function extractLatestAgyStepTimestampFromRows(rows: readonly TranscriptRow[], minStepIndex: number): string | undefined {
  let latestMs = -Infinity, latestIso: string | undefined;
  for (const { stepIdx, rec } of rows) {
    if (stepIdx <= minStepIndex) continue;
    const ts = typeof rec['created_at'] === 'string' ? rec['created_at'].trim() : '', ms = /^\d{4}-\d{2}-\d{2}/.test(ts) ? Date.parse(ts) : NaN;
    if (Number.isFinite(ms) && ms >= latestMs) { latestMs = ms; latestIso = ts; }
  }
  return latestIso;
}

export function mergeTokenUsages(usages: Array<TokenUsage | undefined>, fallbackModel: string): TokenUsage | undefined {
  const present = usages.filter((u): u is TokenUsage => Boolean(u));
  if (present.length === 0) return undefined;
  let inputTokens = 0, cachedInputTokens = 0, cacheCreationTokens = 0, outputTokens = 0, reportedCostUsd = 0, hasCost = false;
  const buckets = new Map<string, ModelUsageBucket>();
  const hasAnyBreakdown = present.some((u) => Boolean(u.modelBreakdown?.length));
  for (const u of present) {
    inputTokens += u.inputTokens; cachedInputTokens += u.cachedInputTokens;
    cacheCreationTokens += u.cacheCreationTokens ?? 0; outputTokens += u.outputTokens;
    if (u.reportedCostUsd !== undefined) { reportedCostUsd += u.reportedCostUsd; hasCost = true; }
    if (!hasAnyBreakdown) continue;
    const list = u.modelBreakdown?.length ? u.modelBreakdown : [{ model: fallbackModel, inputTokens: u.inputTokens, cachedInputTokens: u.cachedInputTokens, ...(u.cacheCreationTokens ? { cacheCreationTokens: u.cacheCreationTokens } : {}), outputTokens: u.outputTokens, ...(u.reportedCostUsd !== undefined ? { reportedCostUsd: u.reportedCostUsd } : {}) }];
    for (const b of list) addUsageBucket(buckets, b);
  }
  const modelBreakdown = [...buckets.values()];
  return { inputTokens, cachedInputTokens, ...(cacheCreationTokens > 0 ? { cacheCreationTokens } : {}), outputTokens, ...(hasCost ? { reportedCostUsd } : {}), ...(modelBreakdown.length > 0 ? { modelBreakdown } : {}) };
}

export function addUsageBucket(map: Map<string, ModelUsageBucket>, b: ModelUsageBucket): void {
  const cur = map.get(b.model);
  if (!cur) { map.set(b.model, { ...b }); return; }
  cur.inputTokens += b.inputTokens; cur.cachedInputTokens += b.cachedInputTokens;
  if (b.cacheCreationTokens) cur.cacheCreationTokens = (cur.cacheCreationTokens ?? 0) + b.cacheCreationTokens;
  cur.outputTokens += b.outputTokens;
  if (b.reportedCostUsd !== undefined) cur.reportedCostUsd = (cur.reportedCostUsd ?? 0) + b.reportedCostUsd;
}

const normalizeObservedModel = (raw: unknown): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const t = raw.trim();
  return t && t.toLowerCase() !== 'unknown' ? t : undefined;
};

function inferObservedTranscriptModel(rows: readonly TranscriptRow[]): string | undefined {
  let latestStep = -Infinity, latestModel: string | undefined;
  for (const { stepIdx, rec } of rows) {
    const m = normalizeObservedModel(rec['model']) ?? normalizeObservedModel(rec['model_name']);
    if (m && stepIdx >= latestStep) { latestStep = stepIdx; latestModel = m; }
  }
  return latestModel;
}

function extractRowUsageBucket(rec: Record<string, unknown>, defaultModel?: string): ModelUsageBucket | null {
  const inputTokens = nonNeg(rec['input_tokens'] ?? rec['inputTokens']);
  const cachedInputTokens = nonNeg(rec['cache_read_tokens'] ?? rec['cached_input_tokens'] ?? rec['cachedInputTokens'] ?? rec['cache_read_input_tokens']);
  const cacheWrite = nonNeg(rec['cache_creation_tokens'] ?? rec['cache_creation_input_tokens'] ?? rec['cacheCreationTokens']);
  const outputTokens = nonNeg(rec['output_tokens'] ?? rec['outputTokens']);
  const reportedCostUsd = posUsd(rec['total_cost_usd'] ?? rec['cost_usd'] ?? rec['reportedCostUsd']);
  if (inputTokens + cachedInputTokens + cacheWrite + outputTokens <= 0 && reportedCostUsd === undefined) return null;
  const model = normalizeObservedModel(rec['model']) ?? normalizeObservedModel(rec['model_name']) ?? normalizeObservedModel(defaultModel) ?? 'unknown';
  return { model, inputTokens, cachedInputTokens, ...(cacheWrite > 0 ? { cacheCreationTokens: cacheWrite } : {}), outputTokens, ...(reportedCostUsd !== undefined ? { reportedCostUsd } : {}) };
}

function getMaxUsageStepFromRows(rows: readonly TranscriptRow[]): number {
  let maxStep = -1;
  for (const { stepIdx, rec } of rows) if (extractRowUsageBucket(rec)) maxStep = Math.max(maxStep, stepIdx);
  return maxStep;
}

function extractAgyTranscriptUsageFromRows(
  safeId: string,
  rows: readonly TranscriptRow[],
  opts?: { brainDirs?: readonly string[]; minStepIndex?: number; visited?: Set<string>; skipConversationIds?: ReadonlySet<string>; defaultModel?: string; includeChildren?: boolean },
): TokenUsage | null {
  const visited = opts?.visited ?? new Set<string>(), minStepIndex = opts?.minStepIndex ?? -1;
  const effectiveDefaultModel = inferObservedTranscriptModel(rows) ?? normalizeObservedModel(opts?.defaultModel);
  const buckets = new Map<string, ModelUsageBucket>(), childIds: string[] = [];
  let pendingSubagents = 0, minStep = Infinity, maxStep = -1, hasRootSteps = false, reportedCostUsd = 0, hasCost = false;
  for (const { stepIdx, rec } of rows) {
    if (stepIdx <= minStepIndex) continue;
    hasRootSteps = true; minStep = Math.min(minStep, stepIdx); maxStep = Math.max(maxStep, stepIdx);

    const bucket = extractRowUsageBucket(rec, effectiveDefaultModel);
    if (bucket) {
      addUsageBucket(buckets, bucket);
      if (bucket.reportedCostUsd !== undefined) { reportedCostUsd += bucket.reportedCostUsd; hasCost = true; }
    }
    for (const k of ['subagent_conversation_id', 'child_conversation_id'] as const) { const v = rec[k]; if (typeof v === 'string' && SAFE_CONV_RE.test(v.trim())) childIds.push(v.trim()); }
    if (Array.isArray(rec['tool_calls'])) {
      for (const tc of rec['tool_calls']) {
        if (!isPlainObject(tc) || tc['name'] !== 'invoke_subagent') continue;
        const inlineId = tc['conversationId'] ?? tc['conversation_id'] ?? (isPlainObject(tc['result']) ? tc['result']['conversationId'] : undefined);
        if (typeof inlineId === 'string' && SAFE_CONV_RE.test(inlineId.trim())) childIds.push(inlineId.trim()); else pendingSubagents += 1;
      }
    }
    if (rec['type'] === 'GENERIC' && typeof rec['content'] === 'string') {
      let found = false;
      for (const m of rec['content'].matchAll(/Created the following subagent:\s*\{[\s\S]*?"conversationId"\s*:\s*"([A-Za-z0-9._-]+)"/g)) { childIds.push(m[1]!); found = true; if (pendingSubagents > 0) pendingSubagents -= 1; }
      if (!found && pendingSubagents > 0) { const m = /"conversationId"\s*:\s*"([A-Za-z0-9._-]+)"/.exec(rec['content']); if (m) { childIds.push(m[1]!); pendingSubagents -= 1; } }
    }
  }
  if (opts?.includeChildren !== false) {
    const brainDirs = opts?.brainDirs?.length ? opts.brainDirs : resolveAgyBrainDirs();
    for (const cid of childIds) {
      if (cid === safeId || visited.has(cid) || opts?.skipConversationIds?.has(cid)) continue;
      const child = readAgyTranscriptUsage(cid, { brainDirs, minStepIndex: -1, visited, ...(opts?.skipConversationIds ? { skipConversationIds: opts.skipConversationIds } : {}), ...(effectiveDefaultModel ? { defaultModel: effectiveDefaultModel } : {}) });
      if (!child) continue;
      if (child.modelBreakdown?.length) for (const b of child.modelBreakdown) addUsageBucket(buckets, b);
      else addUsageBucket(buckets, { model: effectiveDefaultModel || 'unknown', inputTokens: child.inputTokens, cachedInputTokens: child.cachedInputTokens, ...(child.cacheCreationTokens ? { cacheCreationTokens: child.cacheCreationTokens } : {}), outputTokens: child.outputTokens, ...(child.reportedCostUsd !== undefined ? { reportedCostUsd: child.reportedCostUsd } : {}) });
      if (child.reportedCostUsd !== undefined) { reportedCostUsd += child.reportedCostUsd; hasCost = true; }
    }
  }
  const modelBreakdown = [...buckets.values()];
  const inputTokens = modelBreakdown.reduce((s, b) => s + b.inputTokens, 0), cachedInputTokens = modelBreakdown.reduce((s, b) => s + b.cachedInputTokens, 0);
  const cacheCreationTokens = modelBreakdown.reduce((s, b) => s + (b.cacheCreationTokens ?? 0), 0), outputTokens = modelBreakdown.reduce((s, b) => s + b.outputTokens, 0);
  if (inputTokens + cachedInputTokens + cacheCreationTokens + outputTokens <= 0 && !hasCost) return null;
  return { inputTokens, cachedInputTokens, ...(cacheCreationTokens > 0 ? { cacheCreationTokens } : {}), outputTokens, ...(hasCost ? { reportedCostUsd } : {}), ...(modelBreakdown.length > 0 ? { modelBreakdown } : {}), conversationId: safeId, ...(hasRootSteps ? { stepRange: [minStep, maxStep] as [number, number] } : {}) };
}

/** Reads and aggregates Antigravity `transcript.jsonl` usage per model, folding child `invoke_subagent` runs cycle-safely. */
export function readAgyTranscriptUsage(
  conversationId: string,
  opts?: { brainDir?: string; brainDirs?: readonly string[]; env?: NodeJS.ProcessEnv; minStepIndex?: number; visited?: Set<string>; skipConversationIds?: ReadonlySet<string>; defaultModel?: string; includeChildren?: boolean },
): TokenUsage | null {
  const safeId = assertSafeConvId(conversationId), visited = opts?.visited ?? new Set<string>();
  if (visited.has(safeId)) return null;
  visited.add(safeId);
  const brainDirs = opts?.brainDirs?.length ? [...opts.brainDirs] : resolveAgyBrainDirs(opts?.env, opts?.brainDir);
  const filePath = findAgyTranscriptPath(safeId, brainDirs);
  if (!filePath) return null;
  return extractAgyTranscriptUsageFromRows(safeId, parseTranscriptRows(filePath), { ...opts, brainDirs, visited });
}

const TOOL_PATH_KEYS = ['Path', 'AbsolutePath', 'SearchPath', 'TargetFile', 'Cwd', 'DirectoryPath', 'path', 'file_path', 'cwd'] as const;
const DIR_TOOL_PATH_KEYS = new Set<string>(['SearchPath', 'DirectoryPath', 'Cwd', 'cwd']);
const IGNORED_TOOL_PATH_PARTS = ['/.gemini/', '/windows/', '/program files/', '/usr/', '/etc/', '/bin/'] as const;

function extractToolOtherBucket(normVal: string, cmpVal: string, tmpNorm: string): string | undefined {
  if (!(/^[a-zA-Z]:\//.test(normVal) || normVal.startsWith('/'))) return undefined;
  const lower = cmpVal.toLowerCase();
  if (IGNORED_TOOL_PATH_PARTS.some((p) => lower.includes(p))) return undefined;
  if (tmpNorm && cmpVal.startsWith(`${tmpNorm}/`)) {
    const firstSeg = cmpVal.slice(tmpNorm.length + 1).split('/')[0];
    return firstSeg ? `${tmpNorm}/${firstSeg}` : undefined;
  }
  const m = (process.platform === 'win32' ? /^([a-z]:\/[^/]+\/[^/]+)/.exec(cmpVal) : null) ?? /^(\/[^/]+\/[^/]+)/.exec(cmpVal);
  return m?.[1];
}

function classifyWorkspaceTranscriptRaw(raw: string, root: string): { cls: WorkspaceTranscriptClassification; rows?: TranscriptRow[] } {
  const miss: WorkspaceTranscriptClassification = { matched: false, slug: 'consultation', role: 'plan' };
  if (!raw.trim()) return { cls: miss };

  const cmp = (s: string): string => (process.platform === 'win32' ? s.toLowerCase() : s);
  const normRoot = normalizeWinPath(root).replace(/\\/g, '/').replace(/\/+$/, '');
  const escRoot = cmp(normRoot).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const baseName = cmp(path.posix.basename(normRoot));
  const cmpRaw = cmp(raw.replace(/\\+/g, '/'));
  const rootRe = new RegExp(`(?<![A-Za-z0-9_.-])${escRoot}(?=$|[/"'\\s,;:|)\\]}>\`]|\\.(?=$|\\s))`);
  if ((baseName && !cmpRaw.includes(baseName)) || !rootRe.test(cmpRaw)) return { cls: miss };

  const anchoredWtRe = new RegExp(`${escRoot}/\\.crucible-runtime/worktrees/([a-z0-9-]+)(?=$|[/"'\\s,;:|)\\]}>\`]|\\.(?=$|\\s))`, process.platform === 'win32' ? 'gi' : 'g');
  const unanchoredWtRe = /(?:^|[\s"'`(\[:=])(?:\.\/)?\.crucible-runtime\/worktrees\/([a-z0-9-]+)(?=$|[/"'\s,;:|)\]\}>`]|\.(?=$|\s))/g;
  const addSlugHits = (text: string, re: RegExp, target: Map<string, number>): void => {
    for (const m of text.replace(/\\+/g, '/').matchAll(re)) {
      const slug = m[1]!;
      if (SAFE_SLUG_PATTERN.test(slug)) target.set(slug, (target.get(slug) ?? 0) + 1);
    }
  };

  let inPrompt = false, hasSubagentCall = false, isConsultationPartner = false, rootToolHits = 0;
  const toolAnchoredSlugHits = new Map<string, number>(), promptAnchoredSlugHits = new Map<string, number>(), promptUnanchoredSlugHits = new Map<string, number>(), otherRepoHits = new Map<string, number>();
  const tmpNorm = cmp(normalizeWinPath(os.tmpdir()).replace(/\\/g, '/').replace(/\/+$/, ''));
  const rows = parseTranscriptText(raw);

  for (const { rec } of rows) {
    const type = rec['type'];
    if (type === 'USER_INPUT' && typeof rec['content'] === 'string' && /You are an independent Clean-Room\b/.test(rec['content'])) return { cls: miss };
    if (type === 'USER_INPUT' && typeof rec['content'] === 'string' && /You are the Crucible (?:planning chat|Consultation Room) partner\b/.test(rec['content'])) isConsultationPartner = true;
    if ((type === 'USER_INPUT' || type === 'SYSTEM_MESSAGE') && typeof rec['content'] === 'string') {
      const normContent = rec['content'].replace(/\\+/g, '/');
      if (rootRe.test(cmp(normContent))) inPrompt = true;
      addSlugHits(normContent, anchoredWtRe, promptAnchoredSlugHits);
      addSlugHits(normContent, unanchoredWtRe, promptUnanchoredSlugHits);
    }
    if (rec['tool_name'] === 'invoke_subagent' || (isPlainObject(rec['tool_info']) && rec['tool_info']['name'] === 'invoke_subagent')) hasSubagentCall = true;
    if ((type === 'PLANNER_RESPONSE' || type === undefined) && Array.isArray(rec['tool_calls'])) {
      for (const tc of rec['tool_calls']) {
        if (!isPlainObject(tc)) continue;
        if (tc['name'] === 'invoke_subagent') hasSubagentCall = true;
        if (!isPlainObject(tc['args'])) continue;
        for (const key of TOOL_PATH_KEYS) {
          const val = tc['args'][key];
          if (typeof val !== 'string') continue;
          const unwrapped = unwrapQuoted(val);
          if (!unwrapped) continue;
          const normVal = unwrapped.replace(/\\+/g, '/'), cmpVal = cmp(normVal);
          addSlugHits(normVal, anchoredWtRe, toolAnchoredSlugHits);
          if (rootRe.test(cmpVal)) rootToolHits += 1;
          else {
            const bucket = extractToolOtherBucket(normVal, cmpVal, tmpNorm);
            if (bucket) otherRepoHits.set(bucket, (otherRepoHits.get(bucket) ?? 0) + 1);
          }
        }
      }
    }
  }

  const maxOtherHits = Math.max(0, ...otherRepoHits.values());
  const matched = inPrompt ? (toolAnchoredSlugHits.size > 0 || promptAnchoredSlugHits.size > 0 || rootToolHits >= maxOtherHits) : (rootToolHits > 0 && maxOtherHits === 0);
  if (!matched) return { cls: miss };
  if (!hasSubagentCall && !isConsultationPartner) {
    if (toolAnchoredSlugHits.size === 1) return { cls: { matched: true, slug: [...toolAnchoredSlugHits.keys()][0]!, role: 'worker' }, rows };
    if (toolAnchoredSlugHits.size > 1) {
      const sorted = [...toolAnchoredSlugHits.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      const totalToolHits = sorted.reduce((s, [, c]) => s + c, 0);
      const [topSlug, topCount] = sorted[0]!;
      const secondCount = sorted[1]![1];
      if (topCount / totalToolHits >= 0.7 && topCount >= secondCount * 2) return { cls: { matched: true, slug: topSlug, role: 'worker' }, rows };
      return { cls: { matched: true, slug: 'consultation', role: 'plan' }, rows };
    }
    const promptSlugs = promptAnchoredSlugHits.size > 0 ? promptAnchoredSlugHits : promptUnanchoredSlugHits;
    if (promptSlugs.size === 1) return { cls: { matched: true, slug: [...promptSlugs.keys()][0]!, role: 'worker' }, rows };
  }
  return { cls: { matched: true, slug: 'consultation', role: 'plan' }, rows };
}

function extractTranscriptAttributionFromRows(rows: readonly TranscriptRow[], root: string, artifacts?: readonly ArtifactRuleConfig[], paths?: ResolvedProjectPaths): { referencedSlugs: string[]; artifacts: string[] } {
  const empty = { referencedSlugs: [] as string[], artifacts: [] as string[] };
  if (rows.length === 0) return empty;

  const projPaths = paths ?? resolveProjectPaths(root);
  const escSpecs = projPaths.specsDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const cmp = (s: string): string => (process.platform === 'win32' ? s.toLowerCase() : s);
  const normRoot = normalizeWinPath(root).replace(/\\/g, '/').replace(/\/+$/, '');
  const cmpRoot = cmp(normRoot);
  const slugSet = new Set<string>(), artifactSet = new Set<string>();
  const addSlug = (s: string | undefined): void => { if (s && s !== 'consultation' && s !== 'plan' && SAFE_SLUG_PATTERN.test(s)) slugSet.add(s); };
  const textRefRe = new RegExp(`(?:([A-Za-z]:/[^\\s"'\`(\\[<>|]*|/[^\\s"'\`(\\[<>|]*?)/)?(?:\\./)?(?:\\.crucible-runtime/worktrees/([a-z0-9-]+)|${escSpecs}/([a-z0-9-]+)\\.md)(?=$|[/"'\\s,;:|)\\]\\}>\`.!?])`, 'g');
  const specMatchRe = new RegExp(`^${escSpecs}/([a-z0-9-]+)\\.md$`, 'i');

  const scanTextRefs = (text: string): void => {
    const norm = text.replace(/\\+/g, '/');
    for (const m of norm.matchAll(textRefRe)) {
      const absPrefix = m[1]?.replace(/\/+$/, '');
      if (absPrefix) {
        const cmpPre = cmp(absPrefix);
        if (cmpPre !== cmpRoot && !cmpPre.startsWith(`${cmpRoot}/.crucible-runtime/worktrees/`)) continue;
      }
      addSlug(m[2] ?? m[3]);
    }
  };

  const inspectToolPath = (rawVal: string, isDirKey: boolean): void => {
    const unwrapped = unwrapQuoted(rawVal);
    if (!unwrapped) return;
    const normVal = unwrapped.replace(/\\+/g, '/').replace(/\/+$/, ''), cmpVal = cmp(normVal);
    let rel: string | undefined;
    if (cmpVal === cmpRoot) return;
    if (cmpVal.startsWith(`${cmpRoot}/`)) rel = normVal.slice(normRoot.length + 1);
    else if (!normVal.startsWith('/') && !/^[a-zA-Z]:\//.test(normVal)) {
      const cleanRel = normVal.replace(/^(\.\/)+/, '');
      if (cleanRel && !cleanRel.split('/').includes('..')) rel = cleanRel;
    }
    if (!rel) return;

    const wtMatch = /^\.crucible-runtime\/worktrees\/([a-z0-9-]+)(?:\/(.*))?$/i.exec(rel);
    if (wtMatch) {
      addSlug(wtMatch[1]!.toLowerCase());
      rel = wtMatch[2] ?? '';
      if (!rel) return;
    }
    const specMatch = specMatchRe.exec(rel);
    if (specMatch) { addSlug(specMatch[1]!.toLowerCase()); return; }
    if (isGovernanceRelPath(rel, projPaths)) return;

    let art = classifyFileArtifact(rel, artifacts);
    if (isDirKey) {
      if (artifacts?.length && art === 'unclassified') art = classifyFileArtifact(`${rel}/`, artifacts);
      else if (!artifacts?.length && !rel.includes('/')) art = rel;
    }
    if (art !== 'unclassified') artifactSet.add(art);
  };

  for (const { rec } of rows) {
    const type = rec['type'];
    if ((type === 'USER_INPUT' || type === 'SYSTEM_MESSAGE' || type === 'PLANNER_RESPONSE') && typeof rec['content'] === 'string') {
      scanTextRefs(rec['content']);
    }
    if ((type === 'PLANNER_RESPONSE' || type === undefined) && Array.isArray(rec['tool_calls'])) {
      for (const tc of rec['tool_calls']) {
        if (!isPlainObject(tc) || !isPlainObject(tc['args'])) continue;
        for (const [k, v] of Object.entries(tc['args'])) {
          if (typeof v !== 'string') continue;
          if ((TOOL_PATH_KEYS as readonly string[]).includes(k)) inspectToolPath(v, DIR_TOOL_PATH_KEYS.has(k));
          scanTextRefs(v);
        }
      }
    }
  }
  return { referencedSlugs: [...slugSet].sort(), artifacts: [...artifactSet].sort() };
}

function indexRecordedConversations(entries: readonly LedgerEntry[]): { prevMaxStepByConv: Map<string, number>; unsteppedConvs: Set<string> } {
  const prevMaxStepByConv = new Map<string, number>(), unsteppedConvs = new Set<string>();
  for (const e of entries) {
    if (e.kind !== 'usage' || !e.usage.conversationId) continue;
    if (e.usage.stepRange) prevMaxStepByConv.set(e.usage.conversationId, Math.max(prevMaxStepByConv.get(e.usage.conversationId) ?? -1, e.usage.stepRange[1]));
    else unsteppedConvs.add(e.usage.conversationId);
  }
  return { prevMaxStepByConv, unsteppedConvs };
}

function resolveTranscriptDefaultModel(
  root: string,
  slug: string,
  role: string,
  rows: readonly TranscriptRow[],
  config?: CrucibleConfig,
): string {
  const observed = inferObservedTranscriptModel(rows);
  if (observed) return observed;
  if (role === 'worker' || role === 'run-resume') {
    const specModel = normalizeObservedModel(extractSpecModelHints(root, slug, config).model);
    if (specModel) return specModel;
  }
  return normalizeObservedModel(config?.worker.model) ?? 'gemini-pro-orchestrator-neon-xhigh';
}

/** Scans workspace Antigravity transcripts across brain dirs using an mtime/size-validated scan cache. */
export function collectWorkspaceConversationUsage(params: {
  repoRoot: string; brainDir?: string; brainDirs?: readonly string[]; sinceHours?: number; cutoffMs?: number;
  existingEntries?: readonly LedgerEntry[]; billing?: ActualBilling; config?: CrucibleConfig; env?: NodeJS.ProcessEnv;
  slugFilter?: (cls: WorkspaceTranscriptClassification) => boolean; crucibleVersion?: string; crucibleSha?: string; persistCache?: boolean; versionFloorMs?: number;
}): { scanned: number; entries: UsageLedgerEntry[]; totalNewTokens: number; totalNewCostJpy: number } {
  const root = normalizeWinPath(params.repoRoot), config = params.config ?? safeLoadCfg(root), paths = resolveProjectPaths(root, config);
  if (params.sinceHours !== undefined && (!Number.isFinite(params.sinceHours) || params.sinceHours < 0)) throw new Error('sinceHours must be >= 0.');
  const cutoffMs = params.cutoffMs !== undefined ? params.cutoffMs : (() => { const h = params.sinceHours ?? 168; return h > 0 ? Date.now() - h * 3_600_000 : -Infinity; })();
  const brainDirs = params.brainDirs?.length ? [...params.brainDirs] : resolveAgyBrainDirs(params.env, params.brainDir);
  const baseEntries = params.existingEntries ?? readLedgerEntries(root, config);
  const { prevMaxStepByConv, unsteppedConvs } = indexRecordedConversations(baseEntries);
  const { state: scanCache, diskExists, diskCorrupt } = loadRepoScanCache(root);

  const usdToJpy = config?.cost?.usdToJpy ?? DEFAULT_USD_TO_JPY, billing = params.billing ?? resolveBilling('agy', config, params.env);
  const meta = stampRuntimeMeta(params);
  const hasExplicitMetaOverride = params.crucibleVersion !== undefined || params.crucibleSha !== undefined;
  let otherVersionMaxMs = -Infinity, effectiveFloorMs: number | undefined;
  if (!hasExplicitMetaOverride && meta.crucibleVersion) {
    let currentVersionMinMs = Infinity;
    for (const e of baseEntries) {
      if (!e.crucibleVersion) continue;
      const ms = Date.parse(e.timestamp);
      if (!Number.isFinite(ms)) continue;
      if (e.crucibleVersion === meta.crucibleVersion) currentVersionMinMs = Math.min(currentVersionMinMs, ms);
      else otherVersionMaxMs = Math.max(otherVersionMaxMs, ms);
    }
    const rawPkgFloor = params.versionFloorMs ?? resolvePackageVersionMtimeMs();
    const pkgFloorMs = rawPkgFloor !== undefined && Number.isFinite(rawPkgFloor) ? rawPkgFloor : undefined;
    const hasCurMin = Number.isFinite(currentVersionMinMs);
    if (hasCurMin && pkgFloorMs !== undefined) effectiveFloorMs = Math.min(currentVersionMinMs, pkgFloorMs);
    else if (hasCurMin) effectiveFloorMs = currentVersionMinMs;
    else if (pkgFloorMs !== undefined) effectiveFloorMs = pkgFloorMs;
  }
  const seenConvs = new Set<string>(), entries: UsageLedgerEntry[] = [];
  let scanned = 0, totalNewTokens = 0, totalNewCostJpy = 0, cacheDirty = false;

  for (const dir of brainDirs) {
    let dirents: fs.Dirent[];
    try { if (!fs.existsSync(dir)) continue; dirents = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch { continue; }
    for (const d of dirents) {
      if (!d.isDirectory() || !SAFE_CONV_RE.test(d.name) || seenConvs.has(d.name)) continue;
      const transcriptPath = getTranscriptPath(d.name, dir);
      let stat: fs.Stats;
      try { stat = fs.statSync(transcriptPath); } catch { continue; }
      seenConvs.add(d.name);
      if (stat.mtimeMs < cutoffMs) continue;
      scanned += 1;
      if (unsteppedConvs.has(d.name) && !prevMaxStepByConv.has(d.name)) continue;

      const prevMaxStep = prevMaxStepByConv.get(d.name) ?? -1;
      const normTranscriptPath = normalizeWinPath(transcriptPath);
      const cached = scanCache.entries.get(d.name);
      const cacheHit = Boolean(cached && sameFsPath(cached.path, normTranscriptPath) && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size);
      if (cacheHit && cached) {
        if (!cached.matched) continue;
        if (params.slugFilter && !params.slugFilter({ matched: true, slug: cached.slug, role: cached.role })) continue;
        if (cached.maxStep <= prevMaxStep) continue;
      }

      let raw: string;
      try { raw = fs.readFileSync(transcriptPath, 'utf8'); } catch { continue; }
      let cls: WorkspaceTranscriptClassification;
      let rows: TranscriptRow[] | undefined;
      if (cacheHit && cached) {
        cls = { matched: true, slug: cached.slug, role: cached.role };
        rows = parseTranscriptText(raw);
      } else {
        const classified = classifyWorkspaceTranscriptRaw(raw, root);
        cls = classified.cls;
        rows = classified.rows;
        const maxStep = cls.matched && rows ? getMaxUsageStepFromRows(rows) : -1;
        scanCache.entries.set(d.name, { path: normTranscriptPath, mtimeMs: stat.mtimeMs, size: stat.size, matched: cls.matched, slug: cls.slug, role: cls.role, maxStep });
        cacheDirty = true;
        if (!cls.matched || (params.slugFilter && !params.slugFilter(cls)) || !rows || maxStep <= prevMaxStep) continue;
      }

      const defaultModel = resolveTranscriptDefaultModel(root, cls.slug, cls.role, rows, config);
      const usage = extractAgyTranscriptUsageFromRows(d.name, rows, { minStepIndex: prevMaxStep, includeChildren: false, defaultModel });
      if (!usage) continue;
      const model = usage.modelBreakdown?.map((b) => normalizeObservedModel(b.model)).find(Boolean) ?? defaultModel;
      const timestamp = extractLatestAgyStepTimestampFromRows(rows, prevMaxStep);
      const parsedTsMs = timestamp ? Date.parse(timestamp) : NaN;
      const effectiveEntryMs = Number.isFinite(parsedTsMs) ? parsedTsMs : stat.mtimeMs;
      const shouldStampMeta = hasExplicitMetaOverride || (
        !(Number.isFinite(otherVersionMaxMs) && effectiveEntryMs <= otherVersionMaxMs) &&
        !(effectiveFloorMs !== undefined && effectiveEntryMs < effectiveFloorMs - 60_000)
      );
      const attr = extractTranscriptAttributionFromRows(rows, root, config?.cost?.artifacts, paths);
      entries.push({
        id: randomUUID(), kind: 'usage', timestamp: timestamp ?? new Date().toISOString(),
        slug: cls.slug, feature: extractSpecFeature(root, cls.slug, config), role: cls.role, provider: 'agy', model, billing, rework: false, usage,
        ...(shouldStampMeta ? meta : {}),
        ...(attr.artifacts.length > 0 ? { artifacts: attr.artifacts } : {}),
        ...(attr.referencedSlugs.length > 0 ? { referencedSlugs: attr.referencedSlugs } : {}),
      });
      totalNewTokens += usageTotalTokens(usage);
      totalNewCostJpy += computeUsageCostUsd(model, usage, config) * usdToJpy;
    }
  }
  if (params.persistCache && (cacheDirty || diskCorrupt || (scanCache.entries.size > 0 && !diskExists))) {
    persistRepoScanCache(root, scanCache);
  }
  const attemptOf = new Map<string, number>(), firstImplConv = new Map<string, string>();
  const combined = [...baseEntries.map((e, idx) => ({ e, isNew: false, idx })), ...entries.map((e, idx) => ({ e, isNew: true, idx }))].sort((a, b) => a.e.timestamp.localeCompare(b.e.timestamp) || Number(a.isNew) - Number(b.isNew) || a.idx - b.idx);
  for (const { e, isNew } of combined) {
    const attempt = attemptOf.get(e.slug) ?? 0, key = `${e.slug}:${attempt}`;
    if (e.kind === 'lifecycle') { if (e.event === 'cancel') attemptOf.set(e.slug, attempt + 1); continue; }
    const convId = e.usage.conversationId?.trim();
    if (!convId || (e.role !== 'run' && e.role !== 'worker' && e.role !== 'run-resume')) continue;
    const first = firstImplConv.get(key);
    if (!first) firstImplConv.set(key, convId); else if (isNew && e.role === 'worker' && first !== convId) { e.role = 'run-resume'; e.rework = true; }
  }
  return { scanned, entries, totalNewTokens, totalNewCostJpy };
}

/** Auto-discovers recent workspace Antigravity transcripts, imports usage incrementally, and persists git lifecycle backfill. */
export function syncWorkspaceConversationUsage(params: {
  repoRoot: string; brainDir?: string; brainDirs?: readonly string[]; sinceHours?: number; billing?: ActualBilling; config?: CrucibleConfig; env?: NodeJS.ProcessEnv;
}): { scanned: number; importedCount: number; backfilledLifecycleCount: number; totalNewTokens: number; totalNewCostJpy: number } {
  const root = normalizeWinPath(params.repoRoot), config = params.config ?? safeLoadCfg(root), paths = resolveProjectPaths(root, config);
  const existingEntries = readLedgerEntries(root, config);
  const collected = collectWorkspaceConversationUsage({
    repoRoot: root, existingEntries, persistCache: true, ...(config ? { config } : {}),
    ...(params.brainDir !== undefined ? { brainDir: params.brainDir } : {}),
    ...(params.brainDirs !== undefined ? { brainDirs: params.brainDirs } : {}),
    ...(params.sinceHours !== undefined ? { sinceHours: params.sinceHours } : {}),
    ...(params.billing ? { billing: params.billing } : {}),
    ...(params.env ? { env: params.env } : {}),
  });
  const afterUsage: LedgerEntry[] = [...existingEntries, ...collected.entries];
  const backfilled = afterUsage.some((e) => e.kind === 'usage') ? backfillLifecycleFromGit(root, afterUsage, config) : [];
  const newEntries: LedgerEntry[] = [...collected.entries, ...backfilled];
  if (newEntries.length > 0 && afterUsage.some((e) => e.kind === 'usage')) {
    const persisted = withStateDb(root, (db) => {
      db.seedLegacyState({ usageLedgerRel: paths.usageLedgerRel, includeStatusJson: false });
      db.insertLedgerEntries(newEntries);
      return db.listLedgerEntries();
    });
    refreshRuntimeCostReport(root, persisted, config);
    writeOverviewSnapshot(root);
  }
  return { scanned: collected.scanned, importedCount: collected.entries.length, backfilledLifecycleCount: backfilled.length, totalNewTokens: collected.totalNewTokens, totalNewCostJpy: collected.totalNewCostJpy };
}

export function importConversationUsage(params: {
  repoRoot: string; conversationId: string; slug?: string; feature?: string; role?: 'chat' | 'plan' | 'worker' | 'run-resume' | 'quick';
  includeChildren?: boolean; rework?: boolean; billing?: ActualBilling; brainDir?: string; config?: CrucibleConfig; env?: NodeJS.ProcessEnv;
  crucibleVersion?: string; crucibleSha?: string;
}): { imported: boolean; conversationId: string; slug: string; feature: string; entry?: UsageLedgerEntry; totalTokens: number; costJpy: number } {
  const root = normalizeWinPath(params.repoRoot), safeId = assertSafeConvId(params.conversationId);
  const config = params.config ?? safeLoadCfg(root), paths = resolveProjectPaths(root, config), brainDirs = resolveAgyBrainDirs(params.env, params.brainDir);
  const slug = params.slug ? assertSafeSlug(params.slug, 'slug') : params.feature ? assertSafeSlug(params.feature, 'feature') : 'chat-import';
  const feature = params.feature ? assertSafeSlug(params.feature, 'feature') : extractSpecFeature(root, slug, config);
  const { prevMaxStepByConv, unsteppedConvs } = indexRecordedConversations(readLedgerEntries(root, config));
  if (unsteppedConvs.has(safeId) && !prevMaxStepByConv.has(safeId)) return { imported: false, conversationId: safeId, slug, feature, totalTokens: 0, costJpy: 0 };
  const prevMaxStep = prevMaxStepByConv.get(safeId) ?? -1;
  const skipConversationIds = new Set<string>([...prevMaxStepByConv.keys(), ...unsteppedConvs].filter((id) => id !== safeId));
  const transcriptPath = findAgyTranscriptPath(safeId, brainDirs);
  if (!transcriptPath) return { imported: false, conversationId: safeId, slug, feature, totalTokens: 0, costJpy: 0 };
  const rows = parseTranscriptRows(transcriptPath);
  const role = params.role ?? 'chat';
  const defaultModel = resolveTranscriptDefaultModel(root, slug, role, rows, config);
  const usage = readAgyTranscriptUsage(safeId, { brainDirs, minStepIndex: prevMaxStep, skipConversationIds, defaultModel, ...(params.includeChildren !== undefined ? { includeChildren: params.includeChildren } : {}) });
  if (!usage) return { imported: false, conversationId: safeId, slug, feature, totalTokens: 0, costJpy: 0 };
  const model = usage.modelBreakdown?.map((b) => normalizeObservedModel(b.model)).find(Boolean) ?? defaultModel;
  const timestamp = extractLatestAgyStepTimestampFromRows(rows, prevMaxStep);
  const attr = extractTranscriptAttributionFromRows(rows, root, config?.cost?.artifacts, paths);
  const entry = recordUsageEntry(root, {
    slug, feature, role, provider: 'agy', model, ...(params.billing ? { billing: params.billing } : {}), rework: params.rework ?? (params.role === 'run-resume'), usage,
    ...(timestamp ? { timestamp } : {}), ...(params.env ? { env: params.env } : {}),
    ...(params.crucibleVersion ? { crucibleVersion: params.crucibleVersion } : {}),
    ...(params.crucibleSha ? { crucibleSha: params.crucibleSha } : {}),
    ...(attr.artifacts.length > 0 ? { artifacts: attr.artifacts } : {}),
    ...(attr.referencedSlugs.length > 0 ? { referencedSlugs: attr.referencedSlugs } : {}),
  }, config);
  writeOverviewSnapshot(root);
  return { imported: true, conversationId: safeId, slug, feature, entry, totalTokens: usageTotalTokens(usage), costJpy: computeUsageCostUsd(model, usage, config) * (config?.cost?.usdToJpy ?? DEFAULT_USD_TO_JPY) };
}
