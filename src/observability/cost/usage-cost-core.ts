import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { contextFocusOutcomes } from '../../types.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DEFAULT_PROJECT_PATHS, globToRegExp, isGovernanceRelPath, isPlainObject, loadConfig, normalizeWinPath, resolveProjectPaths, resolveSpecRelPath, type ResolvedProjectPaths } from '../../config.js';
import { getStateDbPath, withStateDb } from '../../infrastructure/database/state-db.js';
import type { ActualBilling, ArtifactRuleConfig, ContextPackCohortKind, ContextPackSpecificity, ContextPackTelemetryEntry, CrucibleConfig, ModelRateConfig, ProviderKind, TaskComplexity, TokenUsage, UsageRole, VerifyStepDurationEntry } from '../../types.js';

export const COST_REPORT_REL_PATH = 'docs/cost-report.md';
export const RUNTIME_COST_REPORT_REL_PATH = '.crucible-runtime/cost-report.md';
export const DEFAULT_USD_TO_JPY = 160;
export const COMMIT_SHA_RE = /^[0-9a-f]{7,64}$/i;
export const FULL_COMMIT_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
export const GIT_DET_CONFIG_ARGS = ['-c', 'core.quotepath=false', '-c', 'diff.algorithm=myers', '-c', 'diff.noprefix=false'] as const;

/** Validates a git commit SHA-1/SHA-256 hex string (7..64 hex chars, rejecting flags and refs). */
export function isValidCommitSha(value: string): boolean {
  return typeof value === 'string' && COMMIT_SHA_RE.test(value);
}

export type ForgeExitReason = 'completed' | 'timeout' | 'verify_failed' | 'quota' | 'breaker' | 'crash';

export type { ContextPackCohortKind, ContextPackSpecificity, ContextPackTelemetryEntry, VerifyStepDurationEntry };

export interface UsageLedgerEntry {
  id: string; kind: 'usage'; timestamp: string; slug: string; feature: string; role: UsageRole; provider: ProviderKind; model: string; billing: ActualBilling; rework: boolean; usage: TokenUsage;
  durationMs?: number; verifyDurationMs?: number; verifySteps?: VerifyStepDurationEntry[]; exitReason?: ForgeExitReason; contextPack?: ContextPackTelemetryEntry;
  crucibleVersion?: string; crucibleSha?: string; artifacts?: string[]; referencedSlugs?: string[]; complexity?: TaskComplexity;
}
export interface LifecycleLedgerEntry {
  id: string; kind: 'lifecycle'; timestamp: string; event: 'merge' | 'cancel'; slug: string; feature: string; deliveredLines?: number; commitSha?: string; candidateCommitSha?: string; reason?: string;
  crucibleVersion?: string; crucibleSha?: string; deletedLines?: number; changedFiles?: string[]; artifacts?: string[];
}
export type LedgerEntry = UsageLedgerEntry | LifecycleLedgerEntry;
export interface CostReportDailyRow {
  date: string; grossJpy: number; agyJpy: number; otherJpy: number; agySubJpy: number; otherSubJpy: number; paidApiJpy: number; dailyOverflowJpy: number; runs: number;
  durationMs: number; verifyDurationMs: number; timedRuns?: number; verifyTimedRuns?: number; tokensPerMin: number | null; jpyPerMin: number | null;
}
export interface CostReportSpilloverScenario { spilloverPct: number; extraPaidApiJpy: number; totalOutOfPocketJpy: number; }
export interface CostReportFeatureRow {
  feature: string; slugs: string[]; status: 'ACCEPTED' | 'ACTIVE' | 'DISCARDED' | 'LOGGED';
  grossJpy: number; effectiveJpy: number; reworkJpy: number; reworkRatePct: number;
  forgeRuns: number; resumeRuns: number; fixRuns: number; blindRuns: number; discards: number; chatImports: number;
  deliveredLines: number; jpyPerLine: number | null; effectiveJpyPerLine: number | null; tokensPerLine: number | null;
  durationMs: number; verifyDurationMs: number; timedRuns?: number; verifyTimedRuns?: number; tokensPerMin: number | null; jpyPerMin: number | null;
}
export interface CostReportArtifactRow {
  artifact: string; label: string; slugs: string[]; addedLines: number; deletedLines: number; netLines: number; churnRatePct: number;
  directJpy: number; consultJpy: number; totalJpy: number; internalReworkJpy: number; internalReworkRatePct: number; totalTokens: number;
  jpyPerNetLine: number | null; tokensPerNetLine: number | null;
}
export interface CostReportVersionRow {
  version: string; latestSha: string | null; runs: number; execRuns: number; consultRuns: number; acceptedTasks: number;
  grossJpy: number; execJpy: number; consultJpy: number; avgJpyPerTask: number; execAvgJpyPerTask: number;
  totalTokens: number; execTokens: number; consultTokens: number; avgTokensPerTask: number;
  deliveredLines: number; tokensPerLine: number | null; execTokensPerLine: number | null; reworkRatePct: number; cacheHitRatePct: number;
}
export interface CostReportModelRow {
  model: string; runs: number; inputTokens: number; cachedInputTokens: number; cacheCreationTokens: number; outputTokens: number;
  grossJpy: number; rateSource: 'custom' | 'reported' | 'built-in'; inputPer1M: number; outputPer1M: number;
  durationMs: number; timedRuns?: number; tokensPerMin: number | null; jpyPerMin: number | null;
}
export interface CostReportVerifyStepRow {
  step: string; runs: number; failures: number; totalDurationMs: number; avgDurationMs: number; maxDurationMs: number; sharePct: number;
}
export interface CostReportContextPackCohortRow {
  cohort: ContextPackCohortKind;
  runs: number;
  verifiedRuns: number;
  firstTryPassRatePct: number | null;
  avgJpy: number;
  avgInputTokens: number;
  avgTotalTokens: number;
  cacheHitRatePct: number;
  avgPromptTokens: number;
  avgDepSignatureTokens: number;
  avgCompressionRatio: number;
}
export interface CostReport {
  usdToJpy: number; dailySubscriptionBudgetJpy: number;
  totals: {
    grossUsd: number; grossJpy: number; execJpy: number; consultJpy: number; subscriptionJpy: number; paidApiJpy: number; agySubscriptionJpy: number; effectiveJpy: number; reworkJpy: number; resumeReworkJpy: number; fixReworkJpy: number; discardReworkJpy: number; reworkRatePct: number;
    inputTokens: number; cachedInputTokens: number; cacheCreationTokens: number; outputTokens: number; execTokens: number; consultTokens: number; cacheHitRatePct: number;
    totalDurationMs: number; verifyDurationMs: number; timedRuns: number; verifyTimedRuns?: number; tokensPerMin: number | null; jpyPerMin: number | null;
  };
  dailyBreakdown: CostReportDailyRow[]; acceptedTaskCount: number; avgAcceptedTaskJpy: number; avgAcceptedTaskAgyJpy: number; latestDayAgyJpy: number; avgDailyAgyJpy: number;
  quotaProjection?: { quotaPct: number; observedAgyJpy: number; impliedFullQuotaJpy: number; remainingQuotaJpy: number; spilloverRateAfter100Pct: number; postQuotaJpyPerTask: number };
  spilloverScenarios: CostReportSpilloverScenario[]; featureRows: CostReportFeatureRow[];
  roleBreakdown: Array<{ role: string; runs: number; grossJpy: number; cacheHitRatePct: number; durationMs: number; timedRuns?: number; avgDurationMs: number | null; tokensPerMin: number | null; jpyPerMin: number | null }>;
  artifactRows: CostReportArtifactRow[]; versionRows: CostReportVersionRow[]; modelRows: CostReportModelRow[];
  verifyStepBreakdown: CostReportVerifyStepRow[];
  contextPackCohorts?: CostReportContextPackCohortRow[];
}
export interface WorkspaceTranscriptClassification { matched: boolean; slug: string; role: 'worker' | 'plan'; }

const RATE_FLASH: ModelRateConfig = { inputPer1M: 0.5, cachedInputPer1M: 0.05, cacheWritePer1M: 0.625, outputPer1M: 3 };
const RATE_GEMINI_HYDROGEN: ModelRateConfig = { inputPer1M: 1.5, cachedInputPer1M: 0.075, cacheWritePer1M: 1.875, outputPer1M: 7.5 };
const RATE_GEMINI_HELIUM: ModelRateConfig = { inputPer1M: 1.5, cachedInputPer1M: 0.075, cacheWritePer1M: 1.875, outputPer1M: 7.5 };
const RATE_GEMINI_ARGON: ModelRateConfig = { inputPer1M: 2.0, cachedInputPer1M: 0.1, cacheWritePer1M: 2.5, outputPer1M: 10 };
const RATE_GEMINI_PRO: ModelRateConfig = { inputPer1M: 2.0, cachedInputPer1M: 0.2, cacheWritePer1M: 2.5, outputPer1M: 12 };
const RATE_GEMINI_NEON: ModelRateConfig = { inputPer1M: 3.0, cachedInputPer1M: 0.15, cacheWritePer1M: 3.75, outputPer1M: 15 };
const RATE_GEMINI_CARBON: ModelRateConfig = { inputPer1M: 4.0, cachedInputPer1M: 0.2, cacheWritePer1M: 5.0, outputPer1M: 20 };
const RATE_GPT_OSS: ModelRateConfig = { inputPer1M: 0.2, cachedInputPer1M: 0.02, cacheWritePer1M: 0.25, outputPer1M: 0.8 };
const RATE_GPT_SOL: ModelRateConfig = { inputPer1M: 2.0, cachedInputPer1M: 0.1, cacheWritePer1M: 2.5, outputPer1M: 10 };
const RATE_GPT_ASTRA: ModelRateConfig = { inputPer1M: 8.0, cachedInputPer1M: 0.4, cacheWritePer1M: 10.0, outputPer1M: 40 };
const RATE_SONNET: ModelRateConfig = { inputPer1M: 3.0, cachedInputPer1M: 0.3, cacheWritePer1M: 3.75, outputPer1M: 15 };
const RATE_FABLE: ModelRateConfig = { inputPer1M: 8.0, cachedInputPer1M: 0.2, cacheWritePer1M: 10.0, outputPer1M: 40 };
const RATE_OPUS: ModelRateConfig = { inputPer1M: 4.0, cachedInputPer1M: 0.2, cacheWritePer1M: 5.0, outputPer1M: 20 };
const RATE_FALLBACK: ModelRateConfig = { inputPer1M: 2.5, cachedInputPer1M: 0.25, cacheWritePer1M: 2.5, outputPer1M: 15 };
/** Formats a millisecond duration into a compact human-readable string (`-` when missing/negative, `0s`, `250ms`, `42s`, `3m 15s`, `1h 12m`). */
export function formatDurationCompact(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '-';
  const roundedMs = Math.round(ms);
  if (roundedMs <= 0) return '0s';
  if (roundedMs < 1000) return `${roundedMs}ms`;
  const totalSec = Math.floor(roundedMs / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (totalMin < 60) return remSec > 0 ? `${totalMin}m ${remSec}s` : `${totalMin}m`;
  const hours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  return remMin > 0 ? `${hours}h ${remMin}m` : `${hours}h`;
}
export function sanitizeNonNegDurationMs(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : undefined;
}
export function sanitizeVerifySteps(raw: unknown): VerifyStepDurationEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: VerifyStepDurationEntry[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const step = typeof item['step'] === 'string' ? item['step'].trim() : '';
    const durationMs = sanitizeNonNegDurationMs(item['durationMs']);
    const passed = item['passed'];
    if (!step || durationMs === undefined || typeof passed !== 'boolean') continue;
    out.push({ step, durationMs, passed, ...(item['skipped'] === true ? { skipped: true } : {}) });
  }
  return out.length > 0 ? out : undefined;
}
export function isSkippedVerifyStep(st: VerifyStepDurationEntry): boolean {
  return st.skipped === true || (st.skipped === undefined && st.passed === true && st.durationMs === 0);
}
const CONTEXT_PACK_MODES = new Set<ContextPackTelemetryEntry['mode']>(['sliced', 'index-only', 'skipped', 'error']);
const CONTEXT_PACK_SPECIFICITIES = new Set<ContextPackSpecificity>([
  'concrete',
  'abstract',
  'explicit-files',
  'symbol-exact',
  'concept-only',
  'broad',
]);
const sanitizeNonNegInt = (raw: unknown): number | undefined =>
  typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 ? (raw === 0 ? 0 : raw) : undefined;
const sanitizeNonNegNum = (raw: unknown): number | undefined =>
  typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? (raw === 0 ? 0 : raw) : undefined;

/** Validates and normalizes an untrusted Context Pack telemetry payload for ledger persistence/aggregation. */
export function sanitizeContextPackTelemetry(raw: unknown): ContextPackTelemetryEntry | undefined {
  if (!isPlainObject(raw)) return undefined;
  const mode = raw['mode'];
  if (typeof mode !== 'string' || !CONTEXT_PACK_MODES.has(mode as ContextPackTelemetryEntry['mode'])) return undefined;
  const includedFiles = sanitizeNonNegInt(raw['includedFiles']);
  const omittedFiles = sanitizeNonNegInt(raw['omittedFiles']);
  const includedSlices = sanitizeNonNegInt(raw['includedSlices']);
  const promptTokens = sanitizeNonNegInt(raw['promptTokens']);
  const fullScanTokens = sanitizeNonNegInt(raw['fullScanTokens']);
  const compressionRatio = sanitizeNonNegNum(raw['compressionRatio']);
  const truncated = raw['truncated'];
  if (
    includedFiles === undefined ||
    omittedFiles === undefined ||
    includedSlices === undefined ||
    promptTokens === undefined ||
    fullScanTokens === undefined ||
    compressionRatio === undefined ||
    typeof truncated !== 'boolean'
  ) {
    return undefined;
  }
  const specificity = typeof raw['specificity'] === 'string' && CONTEXT_PACK_SPECIFICITIES.has(raw['specificity'] as ContextPackSpecificity)
    ? (raw['specificity'] as ContextPackSpecificity)
    : undefined;
  const depSignaturesEnabled = typeof raw['depSignaturesEnabled'] === 'boolean' ? raw['depSignaturesEnabled'] : undefined;
  const depSignatureFiles = sanitizeNonNegInt(raw['depSignatureFiles']);
  const depSignatureSymbols = sanitizeNonNegInt(raw['depSignatureSymbols']);
  const depSignatureTokens = sanitizeNonNegInt(raw['depSignatureTokens']);
  const focusOutcome = contextFocusOutcomes.find(value => value === raw['focusOutcome']);
  const inputSpanId = raw['inputSpanId'];
  const ordinaryPromptTokens = sanitizeNonNegInt(raw['ordinaryPromptTokens']);
  const chars = raw['promptChars'];
  let promptChars: ContextPackTelemetryEntry['promptChars'];
  if (isPlainObject(chars)) {
    const instructions = sanitizeNonNegInt(chars['instructions']);
    const supporting = sanitizeNonNegInt(chars['supporting']);
    const pack = sanitizeNonNegInt(chars['pack']);
    const repeated = sanitizeNonNegInt(chars['repeated']);
    if (instructions !== undefined && supporting !== undefined && pack !== undefined &&
        repeated !== undefined && repeated <= instructions + supporting + pack) {
      promptChars = { instructions, supporting, pack, repeated };
    }
  }
  const skipReasonRaw = typeof raw['skipReason'] === 'string' ? raw['skipReason'].trim() : '';
  return {
    mode: mode as ContextPackTelemetryEntry['mode'],
    ...(specificity !== undefined ? { specificity } : {}),
    includedFiles,
    omittedFiles,
    includedSlices,
    promptTokens,
    fullScanTokens,
    compressionRatio,
    truncated,
    ...(depSignaturesEnabled !== undefined ? { depSignaturesEnabled } : {}),
    ...(depSignatureFiles !== undefined ? { depSignatureFiles } : {}),
    ...(depSignatureSymbols !== undefined ? { depSignatureSymbols } : {}),
    ...(depSignatureTokens !== undefined ? { depSignatureTokens } : {}),
    ...(focusOutcome ? { focusOutcome } : {}),
    ...(typeof inputSpanId === 'string' && /^span_[a-z0-9]{1,12}_[a-f0-9]{8}$/.test(inputSpanId) ? { inputSpanId } : {}),
    ...(ordinaryPromptTokens !== undefined ? { ordinaryPromptTokens } : {}),
    ...(promptChars ? { promptChars } : {}),
    ...(skipReasonRaw ? { skipReason: skipReasonRaw } : {}),
  };
}

/** Classifies a Context Pack telemetry entry into its empirical A/B cohort. */
export function classifyContextPackCohort(cp: ContextPackTelemetryEntry): ContextPackCohortKind {
  if (cp.mode === 'sliced' && cp.depSignaturesEnabled === true && (cp.depSignatureFiles ?? 0) > 0) return '1hop-injected';
  if (cp.mode === 'sliced' && cp.depSignaturesEnabled === true) return '1hop-enabled-0dep';
  if (cp.mode === 'sliced') return '1hop-disabled';
  if (cp.mode === 'index-only') return 'index-only';
  return 'skipped';
}

function normalizeLedgerEntry(entry: LedgerEntry): LedgerEntry {
  if (entry.kind !== 'usage') return entry;
  const durationMs = sanitizeNonNegDurationMs(entry.durationMs);
  const verifySteps = sanitizeVerifySteps(entry.verifySteps);
  const verifyDurationMs = sanitizeNonNegDurationMs(entry.verifyDurationMs);
  const contextPack = sanitizeContextPackTelemetry(entry.contextPack);
  const copy = { ...entry };
  if (durationMs !== undefined) copy.durationMs = durationMs;
  else delete copy.durationMs;
  if (verifyDurationMs !== undefined) copy.verifyDurationMs = verifyDurationMs;
  else delete copy.verifyDurationMs;
  if (verifySteps !== undefined) copy.verifySteps = verifySteps;
  else delete copy.verifySteps;
  if (contextPack !== undefined) copy.contextPack = contextPack;
  else delete copy.contextPack;
  return copy;
}
export const safeLoadCfg = (root: string): CrucibleConfig | undefined => { try { return loadConfig(root); } catch { return undefined; } };
export const usageTotalTokens = (u: TokenUsage): number => u.inputTokens + u.cachedInputTokens + (u.cacheCreationTokens ?? 0) + u.outputTokens;

const runtimeMetaCache = new Map<string, { crucibleVersion?: string; crucibleSha?: string }>();
/** Resolves Crucible package version and short git HEAD SHA for ledger telemetry stamping. */
export function resolveCrucibleRuntimeMeta(packageDir?: string): { crucibleVersion?: string; crucibleSha?: string } {
  const dir = normalizeWinPath(packageDir ?? path.resolve(import.meta.dirname, '../../..'));
  const key = process.platform === 'win32' ? dir.toLowerCase() : dir;
  const cached = runtimeMetaCache.get(key);
  if (cached) return { ...cached };
  let crucibleVersion: string | undefined;
  let crucibleSha: string | undefined;
  try {
    const pkgPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as unknown;
      if (isPlainObject(pkg) && typeof pkg['version'] === 'string' && pkg['version'].trim()) crucibleVersion = pkg['version'].trim();
    }
  } catch { /* ignore */ }
  try {
    if (fs.existsSync(dir)) {
      const res = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: dir, encoding: 'utf8', windowsHide: true });
      const sha = res.status === 0 ? (res.stdout ?? '').trim() : '';
      if (sha) crucibleSha = sha;
    }
  } catch { /* ignore */ }
  const meta = { ...(crucibleVersion ? { crucibleVersion } : {}), ...(crucibleSha ? { crucibleSha } : {}) };
  runtimeMetaCache.set(key, meta);
  return { ...meta };
}

export function stampRuntimeMeta(overrides?: { crucibleVersion?: string; crucibleSha?: string }): { crucibleVersion?: string; crucibleSha?: string } {
  const base = resolveCrucibleRuntimeMeta();
  const crucibleVersion = overrides?.crucibleVersion ?? base.crucibleVersion;
  const crucibleSha = overrides?.crucibleSha ?? base.crucibleSha;
  return { ...(crucibleVersion ? { crucibleVersion } : {}), ...(crucibleSha ? { crucibleSha } : {}) };
}

const BUILT_IN_RATE_RULES: ReadonlyArray<readonly [RegExp, ModelRateConfig, string]> = [
  [/hydrogen/, RATE_GEMINI_HYDROGEN, 'gemini-hydrogen'],
  [/helium/, RATE_GEMINI_HELIUM, 'gemini-helium'],
  [/flash/, RATE_FLASH, 'gemini-flash'],
  [/argon/, RATE_GEMINI_ARGON, 'gemini-argon'],
  [/neon/, RATE_GEMINI_NEON, 'gemini-neon'],
  [/sonnet/, RATE_SONNET, 'claude-sonnet'],
  [/fable/, RATE_FABLE, 'claude-fable'],
  [/opus|claude/, RATE_OPUS, 'claude-opus'],
  [/carbon|orchestrator/, RATE_GEMINI_CARBON, 'gemini-carbon'],
  [/gemini/, RATE_GEMINI_PRO, 'gemini-pro'],
  [/gpt-oss/, RATE_GPT_OSS, 'gpt-oss'],
  [/gpt-6\.3-astra/, RATE_GPT_ASTRA, 'gpt-6.3-astra'],
  [/gpt-6\.2-sol/, RATE_GPT_SOL, 'gpt-6.2-sol'],
  [/gpt-6\.1-sol/, RATE_GPT_SOL, 'gpt-6.1-sol'],
];

function resolveBuiltInRate(model: string): { rate: ModelRateConfig; tier: string } {
  const m = model.toLowerCase();
  for (const [re, rate, tier] of BUILT_IN_RATE_RULES) if (re.test(m)) return { rate, tier };
  return { rate: RATE_FALLBACK, tier: 'fallback' };
}

export const getBuiltInRate = (model: string): ModelRateConfig => resolveBuiltInRate(model).rate;

export function findCustomRateEntry(model: string, modelRates?: Record<string, ModelRateConfig>): [string, ModelRateConfig] | undefined {
  if (!modelRates) return undefined;
  if (Object.prototype.hasOwnProperty.call(modelRates, model)) return [model, modelRates[model]!];
  const lower = model.toLowerCase();
  return Object.entries(modelRates).find(([k]) => lower.includes(k.toLowerCase()));
}

/** Resolves the API-equivalent pricing rate, source (`custom` vs `built-in`), and tier name for a model. */
export function resolveModelRate(model: string, config?: CrucibleConfig): { rate: ModelRateConfig; source: 'custom' | 'built-in'; tier: string } {
  const custom = findCustomRateEntry(model, config?.cost?.modelRates);
  return custom ? { rate: custom[1], source: 'custom', tier: custom[0] } : { ...resolveBuiltInRate(model), source: 'built-in' };
}

export const calcTokensUsd = (t: { inputTokens: number; cachedInputTokens: number; cacheCreationTokens?: number; outputTokens: number }, r: ModelRateConfig): number =>
  (t.inputTokens * r.inputPer1M + t.cachedInputTokens * r.cachedInputPer1M + (t.cacheCreationTokens ?? 0) * (r.cacheWritePer1M ?? r.inputPer1M) + t.outputTokens * r.outputPer1M) / 1_000_000;

export function computeUsageCostUsd(model: string, usage: TokenUsage, config?: CrucibleConfig): number {
  const rates = config?.cost?.modelRates;
  if (usage.modelBreakdown?.length) {
    const anyCustom = usage.modelBreakdown.some((b) => findCustomRateEntry(b.model, rates) !== undefined);
    if (!anyCustom && usage.reportedCostUsd !== undefined && !usage.modelBreakdown.every((b) => b.reportedCostUsd !== undefined)) return usage.reportedCostUsd;
    return usage.modelBreakdown.reduce((sum, b) => {
      const custom = findCustomRateEntry(b.model, rates);
      return sum + (custom ? calcTokensUsd(b, custom[1]) : (b.reportedCostUsd ?? calcTokensUsd(b, getBuiltInRate(b.model))));
    }, 0);
  }
  const custom = findCustomRateEntry(model, rates);
  return custom ? calcTokensUsd(usage, custom[1]) : (usage.reportedCostUsd ?? calcTokensUsd(usage, getBuiltInRate(model)));
}

/** Resolves the Antigravity CLI settings.json path from explicit override, env override, or user home. */
export function resolveAgySettingsPath(env: NodeJS.ProcessEnv = process.env, explicitSettingsPath?: string): string {
  const raw = explicitSettingsPath?.trim() || env['CRUCIBLE_AGY_SETTINGS_PATH']?.trim();
  if (raw) return normalizeWinPath(raw);
  const home = (process.platform === 'win32' ? env['USERPROFILE']?.trim() || env['HOME']?.trim() : env['HOME']?.trim() || env['USERPROFILE']?.trim()) || os.homedir();
  return path.join(normalizeWinPath(home), '.gemini', 'antigravity-cli', 'settings.json');
}

function isAgyGeminiApiProviderConfigured(settingsPath: string): boolean {
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as unknown;
    return isPlainObject(parsed) && typeof parsed['modelProvider'] === 'string' && parsed['modelProvider'].trim() === 'gemini';
  } catch { return false; }
}

/** Resolves whether a provider invocation uses subscription or paid API billing. */
export function resolveBilling(
  provider: ProviderKind,
  config?: CrucibleConfig,
  env: NodeJS.ProcessEnv = process.env,
  agySettingsPath?: string,
): ActualBilling {
  const mode = config?.cost?.providerBilling?.[provider] ?? 'auto';
  if (mode === 'subscription' || mode === 'api') return mode;
  if (provider === 'agy') {
    return Boolean(env['GEMINI_API_KEY']?.trim()) && isAgyGeminiApiProviderConfigured(resolveAgySettingsPath(env, agySettingsPath)) ? 'api' : 'subscription';
  }
  if (provider === 'codex') return env['OPENAI_API_KEY']?.trim() ? 'api' : 'subscription';
  return env['ANTHROPIC_API_KEY']?.trim() ? 'api' : 'subscription';
}

function readExplicitSpecFeature(repoRoot: string, slug: string, config?: Pick<CrucibleConfig, 'paths' | 'loc'>): string | undefined {
  const root = normalizeWinPath(repoRoot), specPath = path.join(root, resolveSpecRelPath(root, resolveProjectPaths(root, config), slug));
  if (!fs.existsSync(specPath)) return undefined;
  const m = /^(?:-\s*)?(?:\*\*Feature(?::\*\*|\*\*:)|Feature:)\s*(?:`([a-z0-9]+(?:-[a-z0-9]+)*)`|([a-z0-9]+(?:-[a-z0-9]+)*))\s*$/im.exec(fs.readFileSync(specPath, 'utf8'));
  const val = (m?.[1] ?? m?.[2])?.trim().toLowerCase();
  return val || undefined;
}

export function extractSpecFeature(repoRoot: string, slug: string, config?: Pick<CrucibleConfig, 'paths' | 'loc'>): string {
  return readExplicitSpecFeature(repoRoot, slug, config) ?? slug;
}

/** Resolves a task's canonical feature: explicit spec Feature header > latest non-slug ledger feature > slug. */
export function resolveTaskFeature(
  repoRoot: string,
  slug: string,
  existingEntries: readonly LedgerEntry[] = [],
  config?: Pick<CrucibleConfig, 'paths' | 'loc'>,
): string {
  const explicit = readExplicitSpecFeature(repoRoot, slug, config);
  if (explicit) return explicit;
  if (slug !== 'consultation' && slug !== 'chat-import') {
    let latestMs = -Infinity, latestTs = '', latestFeat: string | undefined;
    for (const e of existingEntries) {
      if (e.slug !== slug) continue;
      const feat = e.feature.trim();
      if (!feat || feat === slug) continue;
      const parsed = Date.parse(e.timestamp), ms = Number.isFinite(parsed) ? parsed : -Infinity;
      if (ms > latestMs || (ms === latestMs && e.timestamp >= latestTs)) { latestMs = ms; latestTs = e.timestamp; latestFeat = feat; }
    }
    if (latestFeat) return latestFeat;
  }
  return slug;
}

export function extractSpecModelHints(repoRoot: string, slug: string, config?: Pick<CrucibleConfig, 'paths' | 'loc'>): { complexity?: TaskComplexity; profile?: string; model?: string; effort?: string } {
  const root = normalizeWinPath(repoRoot), specPath = path.join(root, resolveSpecRelPath(root, resolveProjectPaths(root, config), slug));
  if (!fs.existsSync(specPath)) return {};
  const raw = fs.readFileSync(specPath, 'utf8'), hint = (k: string, p: string) => new RegExp(`^(?:-\\s*\\*\\*${k}(?::\\*\\*|\\*\\*:)|${k}:)\\s*\`?(${p})\`?\\s*$`, 'im').exec(raw)?.[1]?.trim();
  const complexity = hint('Complexity', 'simple|standard|complex')?.toLowerCase() as TaskComplexity | undefined;
  const profile = hint('(?:Worker\\s+Profile|Profile)', '[A-Za-z0-9][A-Za-z0-9_-]*');
  const rawM = hint('Model', '[A-Za-z0-9._-]+'), model = rawM && !rawM.includes('..') ? rawM : undefined;
  const effort = hint('Effort', 'default|low|medium|high|xhigh|max|ultra')?.toLowerCase();
  return { ...(complexity ? { complexity } : {}), ...(profile ? { profile } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

function mergeDedupeSortLedgerEntries(primary: readonly LedgerEntry[], secondary: readonly LedgerEntry[]): LedgerEntry[] {
  const seen = new Set<string>();
  const combined: Array<{ entry: LedgerEntry; idx: number }> = [];
  for (const list of [primary, secondary]) {
    for (const entry of list) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      combined.push({ entry, idx: combined.length });
    }
  }
  combined.sort((a, b) => (a.entry.timestamp < b.entry.timestamp ? -1 : a.entry.timestamp > b.entry.timestamp ? 1 : a.idx - b.idx));
  return combined.map((item) => item.entry);
}

function parseLedgerJsonlDirect(usagePath: string): LedgerEntry[] {
  let raw: string;
  try { raw = fs.readFileSync(usagePath, 'utf8'); } catch { return []; }
  const parsed: LedgerEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const p = JSON.parse(trimmed) as unknown;
      if (!isPlainObject(p)) continue;
      if ((p['kind'] !== 'usage' && p['kind'] !== 'lifecycle') || typeof p['id'] !== 'string' || !p['id'].trim()) continue;
      if (typeof p['timestamp'] !== 'string' || typeof p['slug'] !== 'string' || typeof p['feature'] !== 'string') continue;
      parsed.push(normalizeLedgerEntry(p as unknown as LedgerEntry));
    } catch { /* skip corrupt JSONL line */ }
  }
  return mergeDedupeSortLedgerEntries(parsed, []);
}

/** Fail-open ledger reader that optionally avoids creating `.crucible-runtime/crucible.db` on cold read paths. */
export function readLedgerEntriesSafe(
  repoRoot: string,
  config?: Pick<CrucibleConfig, 'paths' | 'loc'>,
  opts?: { allowCreateDb?: boolean },
): LedgerEntry[] {
  const root = normalizeWinPath(repoRoot), paths = resolveProjectPaths(root, config ?? safeLoadCfg(root));
  const dbPath = getStateDbPath(root);
  const usagePath = path.isAbsolute(paths.usageLedgerRel) ? normalizeWinPath(paths.usageLedgerRel) : path.join(root, paths.usageLedgerRel);
  if (!fs.existsSync(dbPath)) {
    if (opts?.allowCreateDb === false || !fs.existsSync(usagePath)) return parseLedgerJsonlDirect(usagePath);
  }
  try {
    return withStateDb(root, (db) => {
      db.seedLegacyState({ usageLedgerRel: paths.usageLedgerRel, includeStatusJson: false });
      return db.listLedgerEntries().map(normalizeLedgerEntry);
    });
  } catch {
    try {
      return withStateDb(root, (db) => {
        const dbEntries = db.listLedgerEntries().map(normalizeLedgerEntry);
        const sig = db.getMeta('legacy_usage_sig');
        let currentSig: string | null = null;
        try {
          const st = fs.statSync(usagePath);
          if (st.isFile()) currentSig = `${st.mtimeMs}:${st.size}`;
        } catch { /* missing */ }
        if (currentSig !== null && currentSig !== sig) {
          return mergeDedupeSortLedgerEntries(dbEntries, parseLedgerJsonlDirect(usagePath));
        }
        return dbEntries;
      }, { readonly: true });
    } catch {
      return parseLedgerJsonlDirect(usagePath);
    }
  }
}

export function readLedgerEntries(repoRoot: string, config?: Pick<CrucibleConfig, 'paths' | 'loc'>): LedgerEntry[] {
  return readLedgerEntriesSafe(repoRoot, config, { allowCreateDb: true });
}

export function unwrapQuoted(val: string): string {
  const t = val.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    try { const parsed = JSON.parse(t) as unknown; if (typeof parsed === 'string') return parsed.trim(); } catch { /* fallback */ }
    return t.slice(1, -1).trim();
  }
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1).trim();
  return t;
}

/** Parses `git diff --numstat` rows into non-governance file line deltas, unwrapping git renames. */
export function parseDiffNumstatFiles(numstatOutput: string, paths: ResolvedProjectPaths = DEFAULT_PROJECT_PATHS): Array<{ filePath: string; added: number; deleted: number }> {
  const files: Array<{ filePath: string; added: number; deleted: number }> = [];
  for (const row of numstatOutput.split(/\r?\n/)) {
    if (!row.trim()) continue;
    const parts = row.split('\t');
    if (parts.length < 3) continue;
    const added = Number(parts[0]), deleted = Number(parts[1]);
    if (!Number.isFinite(added) || added < 0 || !Number.isFinite(deleted) || deleted < 0) continue;
    const rawPath = parts.slice(2).join('\t').trim();
    const unwrapped = rawPath.includes(' => ') ? rawPath.replace(/\{[^}]*=>\s*([^}]*)\}/g, '$1').split(' => ').pop()!.trim() : rawPath;
    const filePath = unwrapped.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+/, '');
    if (!filePath || isGovernanceRelPath(filePath, paths)) continue;
    files.push({ filePath, added, deleted });
  }
  return files;
}

const compiledGlobCache = new WeakMap<ArtifactRuleConfig, RegExp[]>();
const getRuleRegexes = (rule: ArtifactRuleConfig): RegExp[] => {
  let cached = compiledGlobCache.get(rule);
  if (!cached) { cached = rule.globs.map((g) => globToRegExp(g)); compiledGlobCache.set(rule, cached); }
  return cached;
};

/** Classifies a repo-relative path into an artifact ID (first-match-wins) or top-level directory fallback. */
export function classifyFileArtifact(relPath: string, artifacts?: readonly ArtifactRuleConfig[]): string {
  const norm = relPath.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '');
  if (!norm) return 'unclassified';
  if (artifacts && artifacts.length > 0) {
    for (const rule of artifacts) if (getRuleRegexes(rule).some((re) => re.test(norm))) return rule.id;
    return 'unclassified';
  }
  const clean = norm.replace(/\/+$/, '');
  if (!clean) return 'unclassified';
  const slashIdx = norm.indexOf('/');
  return slashIdx === -1 ? 'root' : norm.slice(0, slashIdx);
}

function parseDiscardedDiffSummaryFiles(content: string, paths: ResolvedProjectPaths = DEFAULT_PROJECT_PATHS): string[] {
  const m = /^##\s+Discarded Diff Summary\s*$/im.exec(content);
  if (!m) return [];
  const after = content.slice(m.index + m[0].length);
  const nextHeading = /^##\s+/m.exec(after);
  const section = nextHeading ? after.slice(0, nextHeading.index) : after;
  const files = new Set<string>();
  for (const line of section.split(/\r?\n/)) {
    const statMatch = /^\s*(.+?)\s+\|\s+(?:\d+\s*[+-]*|Bin\b.*)\s*$/.exec(line);
    if (!statMatch) continue;
    let rawPath = statMatch[1]!.trim();
    if (rawPath.includes(' => ')) rawPath = rawPath.replace(/\{[^}]*=>\s*([^}]*)\}/g, '$1').split(' => ').pop()!.trim();
    const filePath = unwrapQuoted(rawPath).replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '');
    if (!filePath || isGovernanceRelPath(filePath, paths)) continue;
    files.add(filePath);
  }
  return [...files].sort();
}

/** Synthesizes missing `accept`/`discard` lifecycle records in-memory from git history and discard logs. */
export function backfillLifecycleFromGit(repoRoot: string, entries: readonly LedgerEntry[], config?: CrucibleConfig): LifecycleLedgerEntry[] {
  const root = normalizeWinPath(repoRoot);
  const usageSlugs = new Set(entries.filter((e): e is UsageLedgerEntry => e.kind === 'usage').map((e) => e.slug));
  const hasLifecycle = new Set(entries.filter((e): e is LifecycleLedgerEntry => e.kind === 'lifecycle').map((e) => e.slug));
  const missing = new Set([...usageSlugs].filter((s) => !hasLifecycle.has(s)));
  if (missing.size === 0) return [];

  const cfg = config ?? safeLoadCfg(root), paths = resolveProjectPaths(root, cfg), rules = cfg?.cost?.artifacts;
  const backfilled: LifecycleLedgerEntry[] = [];
  const acceptedSlugs = new Set<string>();
  const logRes = spawnSync('git', [...GIT_DET_CONFIG_ARGS, 'log', '--grep=^crucible: accept ', '--format=%H%x1f%cI%x1f%P%x1f%s'], { cwd: root, encoding: 'utf8', windowsHide: true });
  if (logRes.status === 0 && !logRes.error && logRes.stdout) {
    for (const line of logRes.stdout.split(/\r?\n/).filter(Boolean)) {
      const [rawSha = '', ts = '', parentsRaw = '', subj = ''] = line.split('\x1f');
      const commitSha = rawSha.trim();
      if (!isValidCommitSha(commitSha)) continue;
      const slug = subj.replace(/^crucible:\s*accept\s+/, '').trim();
      if (!slug || !missing.has(slug) || acceptedSlugs.has(slug)) continue;
      acceptedSlugs.add(slug);
      const parents = parentsRaw.trim().split(/\s+/).filter((p) => isValidCommitSha(p));
      const diffArgs = parents.length >= 2
        ? [...GIT_DET_CONFIG_ARGS, 'diff', '--no-ext-diff', '--numstat', '--end-of-options', `${parents[0]}..${commitSha}`]
        : [...GIT_DET_CONFIG_ARGS, 'show', '-m', '--first-parent', '--no-ext-diff', '--numstat', '--format=', '--end-of-options', commitSha];
      const diffRes = spawnSync('git', diffArgs, { cwd: root, encoding: 'utf8', windowsHide: true });
      const files = diffRes.status === 0 && !diffRes.error ? parseDiffNumstatFiles(diffRes.stdout ?? '', paths) : [];
      const deliveredLines = files.reduce((s, f) => s + f.added, 0);
      const deletedLines = files.reduce((s, f) => s + f.deleted, 0);
      const changedFiles = [...new Set(files.map((f) => f.filePath))].sort();
      const artifacts = [...new Set(changedFiles.map((f) => classifyFileArtifact(f, rules)))].sort();
      backfilled.push({
        id: randomUUID(), kind: 'lifecycle', timestamp: ts || new Date().toISOString(),
        event: 'merge', slug, feature: resolveTaskFeature(root, slug, entries, cfg), deliveredLines, deletedLines, commitSha,
        ...(changedFiles.length > 0 ? { changedFiles } : {}),
        ...(artifacts.length > 0 ? { artifacts } : {}),
      });
    }
  }

  const seenDiscardKeys = new Set<string>();
  if (fs.existsSync(getStateDbPath(root))) {
    try {
      for (const row of withStateDb(root, (db) => db.listDiscardRecords({ kind: 'discard' }), { readonly: true })) {
        if (!missing.has(row.slug)) continue;
        seenDiscardKeys.add(`${row.slug}\0${row.createdAt.slice(0, 16)}`);
        const artifacts = [...new Set(row.changedFiles.map((f) => classifyFileArtifact(f, rules)).filter((a) => a !== 'unclassified'))].sort();
        backfilled.push({
          id: randomUUID(), kind: 'lifecycle', timestamp: row.createdAt, event: 'cancel', slug: row.slug,
          feature: row.feature ?? resolveTaskFeature(root, row.slug, entries, cfg),
          ...(row.reason ? { reason: row.reason } : {}),
          ...(row.changedFiles.length > 0 ? { changedFiles: row.changedFiles } : {}),
          ...(artifacts.length > 0 ? { artifacts } : {}),
        });
      }
    } catch { /* ignore */ }
  }

  const discardsDir = path.join(root, paths.discardsDir);
  if (fs.existsSync(discardsDir)) {
    for (const file of fs.readdirSync(discardsDir).filter((f) => f.endsWith('.md')).sort()) {
      const slug = file.replace(/^\d{8}-\d{4}-/, '').replace(/\.md$/, '');
      if (!missing.has(slug)) continue;
      const abs = path.join(discardsDir, file), content = fs.readFileSync(abs, 'utf8');
      const ts = /\*\*Date \(UTC\):\*\*\s*(\S+)/.exec(content)?.[1]?.trim() || fs.statSync(abs).mtime.toISOString();
      if (seenDiscardKeys.has(`${slug}\0${ts.slice(0, 16)}`)) continue;
      const reason = /\*\*Reason:\*\*\s*(.+)/.exec(content)?.[1]?.trim();
      const changedFiles = parseDiscardedDiffSummaryFiles(content, paths);
      const artifacts = [...new Set(changedFiles.map((f) => classifyFileArtifact(f, rules)).filter((a) => a !== 'unclassified'))].sort();
      backfilled.push({
        id: randomUUID(), kind: 'lifecycle', timestamp: ts, event: 'cancel', slug,
        feature: resolveTaskFeature(root, slug, entries, cfg),
        ...(reason ? { reason } : {}),
        ...(changedFiles.length > 0 ? { changedFiles } : {}),
        ...(artifacts.length > 0 ? { artifacts } : {}),
      });
    }
  }
  return backfilled.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}
