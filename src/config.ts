import { parseEnvironment } from './infrastructure/environment/environment-profile.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ArtifactRuleConfig, AutoAcceptConfig, AutoAcceptOracleGuardAction, BillingMode, BlindConsensusConfig, BlindMode, ConsensusTwoModelTieBreak, ContextPackConfig, CostConfig, CrucibleConfig, DashboardConfig, DebtScanConfig, DebtScanMode, DebtScanRotation, E2eConfig, E2eRubricConfig, EvalCacheConfig, EvaluatorConfig, EvaluatorFallbackConfig, ForgeConfig, ForgeScoutConfig, ForgeVerifyTier, InspectorCapturePresetConfig, InspectorConfig, LocConfig, ModelRateConfig, ModelSpecConfig, ModelsConfig, OntologyConfig, PathsConfig, ProviderKind, ReviewProfileConfig, SemanticContractAttachMediaMode, SemanticContractConfig, SeverityLevel, SpecLintConfig, SubsystemConfig, SurgeonAdaptiveTimeoutConfig, TaskComplexity, TestHygieneConfig, TestHygieneMode, VerifyCommandConfig, WorktreeConfig, WriteGuardConfig, WriteGuardMode } from './types.js';

export const CONFIG_FILE_NAME = 'crucible.config.json';
export const SAFE_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export interface ResolvedProjectPaths {
  specsDir: string; docsDir: string; srcDir: string; testsDir: string;
  trialsDir: string; discardsDir: string; usageLedgerRel: string; costReportRel: string;
}
export const DEFAULT_PROJECT_PATHS: ResolvedProjectPaths = {
  specsDir: 'specs', docsDir: 'docs', srcDir: 'src', testsDir: 'tests',
  trialsDir: 'docs/trials', discardsDir: 'docs/discards', usageLedgerRel: 'docs/usage.jsonl', costReportRel: 'docs/cost-report.md',
};
const ALLOWED_PROVIDERS = new Set<ProviderKind>(['agy', 'codex', 'claude']);
const ALLOWED_MODES = new Set<BlindMode>(['blackbox', 'audit', 'both']);
const ALLOWED_BILLING = new Set<BillingMode>(['subscription', 'api', 'auto']);
const ALLOWED_COMPLEXITIES = new Set<TaskComplexity>(['simple', 'standard', 'complex']);
const ALLOWED_TIE_BREAKS = new Set<ConsensusTwoModelTieBreak>(['block', 'required-evaluator']);
const ALLOWED_WRITE_GUARD_MODES = new Set<WriteGuardMode>(['off', 'forbidden-only', 'scoped-strict', 'strict']);
const ALLOWED_ORACLE_GUARD_ACTIONS = new Set<AutoAcceptOracleGuardAction>(['review', 'skip', 'off']);
const ALLOWED_TEST_HYGIENE_MODES = new Set<TestHygieneMode>(['off', 'advisory', 'blocking']);
const ALLOWED_ATTACH_MEDIA_MODES = new Set<SemanticContractAttachMediaMode>(['auto', 'always', 'never']);
const ALLOWED_FORGE_VERIFY_TIERS = new Set<ForgeVerifyTier>(['fast', 'full']);

export function getDefaultEvaluators(evaluators: readonly EvaluatorConfig[]): EvaluatorConfig[] {
  return evaluators.filter((e) => e.optIn !== true);
}

export const DEFAULT_CONFIG: CrucibleConfig = {
  schemaVersion: 'crucible-config-v1',
  maxProductionLines: 0,
  defaultReviewMode: 'audit',
  maxBundleBytes: 180_000,
  evaluatorTimeoutMs: 900_000,
  minBlockingSeverity: 4,
  worker: { provider: 'agy', model: 'gemini-4-neon-low', effort: 'low' },
  autoDomainWorkers: true,
  evaluators: [
    { id: 'antigravity', label: 'Gemini 4 Neon Low', provider: 'agy', model: 'gemini-4-neon-low', effort: 'low', required: true, quotaExempt: false },
    { id: 'codex', label: 'Codex GPT-6.3 Astra Ultra', provider: 'codex', model: 'gpt-6.3-astra', effort: 'ultra', required: false, quotaExempt: true, optIn: true },
    { id: 'claude', label: 'Claude Code Fable 5.2 High', provider: 'claude', model: 'claude-fable-5-2', effort: 'high', required: false, quotaExempt: true, optIn: true },
  ],
};

/** Normalizes Windows drive letters to uppercase so ESM module resolution avoids split singletons. */
export function normalizeWinPath(inputPath: string): string {
  const resolved = path.resolve(inputPath);
  return process.platform === 'win32'
    ? resolved.replace(/^([a-z]):/, (_, drive: string) => `${drive.toUpperCase()}:`)
    : resolved;
}

export function normalizeFindingSeverity(raw: unknown): SeverityLevel {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= 5) {
    return raw as SeverityLevel;
  }
  if (raw === 'CRITICAL') return 5;
  if (raw === 'MAJOR') return 4;
  if (raw === 'MINOR') return 2;
  throw new Error(`Severity must be an integer 1..5 (got ${String(raw)}).`);
}

const FORBIDDEN_PROFILE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function assertSafeSlug(raw: string, label = 'slug'): string {
  const trimmed = raw.trim();
  if (!SAFE_SLUG_PATTERN.test(trimmed)) throw new Error(`Invalid ${label}: "${raw}". Expected lowercase kebab-case (e.g. "audio-synth").`);
  return trimmed;
}

export function assertSafeProfileName(raw: string, label = 'profile'): string {
  const trimmed = raw.trim();
  if (FORBIDDEN_PROFILE_KEYS.has(trimmed)) {
    throw new Error(`Invalid ${label}: "${raw}" is a reserved name.`);
  }
  return assertSafeSlug(raw, label);
}

export function assertSafeRelPath(raw: unknown, label = 'path'): string {
  if (typeof raw !== 'string' || raw.includes('\0')) throw new Error(`Invalid ${label}: must be a string without NUL bytes.`);
  const trimmed = raw.trim(), body = trimmed.replace(/[/\\]+$/, '');
  if (!body || trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[a-zA-Z]:/.test(trimmed) || path.win32.isAbsolute(trimmed) || path.posix.isAbsolute(trimmed)) {
    throw new Error(`Invalid ${label}: "${raw}" must be a safe repo-relative path.`);
  }
  const segs = body.split(/[/\\]/);
  if (segs.some((s) => !s || s === '.' || s === '..') || segs[0]!.toLowerCase() === '.git') throw new Error(`Invalid ${label}: "${raw}" contains unsafe path segment.`);
  return segs.join('/');
}

export const isPlainObject = (val: unknown): val is Record<string, unknown> => typeof val === 'object' && val !== null && !Array.isArray(val);
export const nonNeg = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
export const posUsd = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);
const parseNonEmptyStr = (raw: unknown, label: string): string => {
  if (typeof raw !== 'string' || raw.includes('\0') || !raw.trim()) throw new Error(`${label} must be a non-empty string without NUL bytes.`);
  return raw.trim();
};
const parseStringList = (raw: unknown, label: string, transform?: (s: string, idx: number) => string): string[] | undefined => {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new Error(`${label} must be an array.`);
  return raw.map((item, idx) => { const s = parseNonEmptyStr(item, `${label}[${idx}]`); return transform ? transform(s, idx) : s; });
};
const parseObjList = <T>(raw: unknown, label: string, mapItem: (item: Record<string, unknown>, idx: number) => T): T[] | undefined => {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new Error(`${label} must be an array.`);
  return raw.map((item, idx) => { if (!isPlainObject(item)) throw new Error(`${label}[${idx}] must be an object.`); return mapItem(item, idx); });
};

/** Compiles a repo-relative glob (`**`, `*`, `?`) to an anchored RegExp. */
export function globToRegExp(glob: string): RegExp {
  const norm = glob.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  let re = '^';
  for (let i = 0; i < norm.length; ) {
    if (norm.startsWith('**/', i)) { re += '(?:.+/)?'; i += 3; }
    else if (norm.startsWith('**', i)) { re += '.*'; i += 2; }
    else if (norm[i] === '*') { re += '[^/]*'; i += 1; }
    else if (norm[i] === '?') { re += '[^/]'; i += 1; }
    else { re += norm[i]!.replace(/[.+^${}()|[\]\\]/g, '\\$&'); i += 1; }
  }
  return new RegExp(`${re}$`);
}

function parsePathsConfig(raw: unknown): PathsConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) throw new Error('paths must be an object.');
  const out: PathsConfig = {};
  for (const k of ['specs', 'docs', 'src', 'tests'] as const) {
    if (raw[k] === undefined) continue;
    const val = assertSafeRelPath(raw[k], `paths.${k}`), lower = val.toLowerCase();
    if (lower === '.crucible-runtime' || lower.startsWith('.crucible-runtime/')) throw new Error(`Invalid paths.${k}: "${String(raw[k])}" cannot target .crucible-runtime.`);
    out[k] = val;
  }
  return out;
}

const isExistingDir = (root: string, rel: string): boolean => { try { return fs.statSync(path.join(root, rel)).isDirectory(); } catch { return false; } };
const normOptPath = (v?: string): string | undefined => v?.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') || undefined;

/** Resolves repo-relative project directory paths with config precedence and full-name alias detection. */
export function resolveProjectPaths(repoRoot: string, config?: Pick<CrucibleConfig, 'paths' | 'loc'>): ResolvedProjectPaths {
  const root = normalizeWinPath(repoRoot);
  let cfg = config;
  if (cfg === undefined) { try { cfg = loadConfig(root); } catch { /* ignore */ } }
  const pick = (explicit: string | undefined, shortName: string, longName: string): string =>
    normOptPath(explicit) ?? (isExistingDir(root, shortName) ? shortName : isExistingDir(root, longName) ? longName : shortName);
  const specsDir = pick(cfg?.paths?.specs, 'specs', 'specifications');
  const docsDir = pick(cfg?.paths?.docs, 'docs', 'documentation');
  const srcDir = normOptPath(cfg?.paths?.src) ?? normOptPath(cfg?.loc?.roots?.[0]) ?? (isExistingDir(root, 'src') ? 'src' : isExistingDir(root, 'source') ? 'source' : 'src');
  const testsDir = pick(cfg?.paths?.tests, 'tests', 'test');
  return { specsDir, docsDir, srcDir, testsDir, trialsDir: `${docsDir}/trials`, discardsDir: `${docsDir}/discards`, usageLedgerRel: `${docsDir}/usage.jsonl`, costReportRel: `${docsDir}/cost-report.md` };
}

/** Resolves production source roots for LOC counting (`loc.roots` > `paths.src` > `src/` > `source/` > `['src']`). */
export function resolveProductionRoots(targetDir: string, loc?: LocConfig, paths?: Pick<PathsConfig, 'src'>): string[] {
  if (loc?.roots?.length) return loc.roots;
  const src = normOptPath(paths?.src);
  if (src) return [src];
  const root = normalizeWinPath(targetDir);
  return isExistingDir(root, 'src') ? ['src'] : isExistingDir(root, 'source') ? ['source'] : ['src'];
}

/** WorkOrder projections are local inputs, never Git artifacts. */
export function workOrderSpecPath(root: string, slug: string): string {
  const rel = `.crucible-runtime/work-orders/${assertSafeSlug(slug)}.md`;
  let current = root;
  for (const part of rel.split('/')) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) break;
    if (stat.isSymbolicLink() || (part.endsWith('.md') ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())) {
      throw new Error(`Unsafe WorkOrder projection: ${current}`);
    }
  }
  return rel;
}

export function resolveSpecRelPath(root: string, paths: Pick<ResolvedProjectPaths, 'specsDir'>, slug: string): string {
  const rel = workOrderSpecPath(root, slug);
  return fs.existsSync(path.join(root, rel)) ? rel : getSpecRelPath(paths, slug);
}

export const getSpecRelPath = (paths: Pick<ResolvedProjectPaths, 'specsDir'>, slug: string): string => `${paths.specsDir}/${assertSafeSlug(slug)}.md`;

export function isGovernanceRelPath(relPath: string, paths: ResolvedProjectPaths = DEFAULT_PROJECT_PATHS): boolean {
  const p = relPath.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '');
  return p === 'overview.md' || p.startsWith('.crucible-runtime/') || p === paths.usageLedgerRel || p === paths.costReportRel ||
    p.startsWith(`${paths.specsDir}/`) || p.startsWith(`${paths.trialsDir}/`) || p.startsWith(`${paths.discardsDir}/`) || p.startsWith(`${paths.docsDir}/knowledge/`);
}

/** Returns true for Tier 3 protected governance/contract/config paths requiring explicit human approval. */
export function isTier3ProtectedPath(relPath: string, paths: ResolvedProjectPaths = DEFAULT_PROJECT_PATHS): boolean {
  const p = relPath.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '');
  return (
    p === 'crucible.config.json' ||
    p === 'ESSENTIAL.md' ||
    p === 'CRUCIBLE.md' ||
    p === 'AGENTS.md' ||
    p === 'CLAUDE.md' ||
    p === 'scripts/run-tests.mjs' ||
    p.startsWith('docs/ontology/') ||
    p.startsWith('docs/rubrics/') ||
    p.startsWith(`${paths.docsDir}/ontology/`) ||
    p.startsWith(`${paths.docsDir}/rubrics/`)
  );
}

function parseLocConfig(raw: unknown): LocConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) throw new Error('loc must be an object.');
  const roots = parseStringList(raw['roots'], 'loc.roots', (s, idx) => assertSafeRelPath(s, `loc.roots[${idx}]`));
  const extensions = parseStringList(raw['extensions'], 'loc.extensions', (s, idx) => { if (!s.startsWith('.') || s.length < 2) throw new Error(`loc.extensions[${idx}] must start with "." (got "${s}").`); return s; });
  const excludeDirs = parseStringList(raw['excludeDirs'], 'loc.excludeDirs'), excludeSuffixes = parseStringList(raw['excludeSuffixes'], 'loc.excludeSuffixes');
  return { ...(roots ? { roots } : {}), ...(extensions ? { extensions } : {}), ...(excludeDirs ? { excludeDirs } : {}), ...(excludeSuffixes ? { excludeSuffixes } : {}) };
}

function parseWorktreeConfig(raw: unknown): WorktreeConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) throw new Error('worktree must be an object.');
  const cmp = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
  const junctions = parseObjList(raw['junctions'], 'worktree.junctions', (item, idx) => {
    const link = assertSafeRelPath(item['link'], `worktree.junctions[${idx}].link`), target = assertSafeRelPath(item['target'], `worktree.junctions[${idx}].target`);
    if (cmp(link) === cmp(target) || cmp(target).startsWith(`${cmp(link)}/`)) throw new Error(`worktree.junctions[${idx}]: target cannot equal or be nested under link.`);
    return { link, target };
  });
  const copyIfMissing = parseObjList(raw['copyIfMissing'], 'worktree.copyIfMissing', (item, idx) => ({ from: assertSafeRelPath(item['from'], `worktree.copyIfMissing[${idx}].from`), to: assertSafeRelPath(item['to'], `worktree.copyIfMissing[${idx}].to`) }));
  return { ...(junctions ? { junctions } : {}), ...(copyIfMissing ? { copyIfMissing } : {}) };
}

function parseFiniteNum(raw: unknown, min: number, exclusive: boolean, label: string): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || (exclusive ? raw <= min : raw < min)) throw new Error(`${label} must be a finite number ${exclusive ? '>' : '>='} ${min}.`);
  return raw;
}

function parseCostConfig(raw: unknown): CostConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) throw new Error('cost must be an object.');
  const usdToJpy = raw['usdToJpy'] !== undefined ? parseFiniteNum(raw['usdToJpy'], 0, true, 'cost.usdToJpy') : undefined;
  const dailySubscriptionBudgetJpy = raw['dailySubscriptionBudgetJpy'] !== undefined ? parseFiniteNum(raw['dailySubscriptionBudgetJpy'], 0, false, 'cost.dailySubscriptionBudgetJpy') : undefined;
  let providerBilling: Partial<Record<ProviderKind, BillingMode>> | undefined;
  if (raw['providerBilling'] !== undefined) {
    if (!isPlainObject(raw['providerBilling'])) throw new Error('cost.providerBilling must be an object.');
    providerBilling = {};
    for (const [k, v] of Object.entries(raw['providerBilling'])) {
      if (!ALLOWED_PROVIDERS.has(k as ProviderKind)) throw new Error(`cost.providerBilling invalid provider: "${k}".`);
      if (typeof v !== 'string' || !ALLOWED_BILLING.has(v as BillingMode)) throw new Error(`cost.providerBilling.${k} must be subscription, api, or auto.`);
      providerBilling[k as ProviderKind] = v as BillingMode;
    }
  }
  let modelRates: Record<string, ModelRateConfig> | undefined;
  if (raw['modelRates'] !== undefined) {
    if (!isPlainObject(raw['modelRates'])) throw new Error('cost.modelRates must be an object.');
    modelRates = {};
    for (const [k, v] of Object.entries(raw['modelRates'])) {
      const key = parseNonEmptyStr(k, 'cost.modelRates key');
      if (!isPlainObject(v)) throw new Error(`cost.modelRates.${key} must be an object.`);
      const cacheWritePer1M = v['cacheWritePer1M'] !== undefined ? parseFiniteNum(v['cacheWritePer1M'], 0, false, `cost.modelRates.${key}.cacheWritePer1M`) : undefined;
      modelRates[key] = { inputPer1M: parseFiniteNum(v['inputPer1M'], 0, false, `cost.modelRates.${key}.inputPer1M`), cachedInputPer1M: parseFiniteNum(v['cachedInputPer1M'], 0, false, `cost.modelRates.${key}.cachedInputPer1M`), ...(cacheWritePer1M !== undefined ? { cacheWritePer1M } : {}), outputPer1M: parseFiniteNum(v['outputPer1M'], 0, false, `cost.modelRates.${key}.outputPer1M`) };
    }
  }
  const artifacts = parseObjList<ArtifactRuleConfig>(raw['artifacts'], 'cost.artifacts', (item, idx) => {
    const id = assertSafeSlug(parseNonEmptyStr(item['id'], `cost.artifacts[${idx}].id`), `cost.artifacts[${idx}].id`);
    const label = item['label'] !== undefined ? parseNonEmptyStr(item['label'], `cost.artifacts[${idx}].label`) : undefined;
    const globs = parseStringList(item['globs'], `cost.artifacts[${idx}].globs`);
    if (!globs || globs.length === 0) throw new Error(`cost.artifacts[${idx}].globs must be a non-empty string array.`);
    return { id, ...(label !== undefined ? { label } : {}), globs };
  });
  if (artifacts && new Set(artifacts.map((a) => a.id)).size !== artifacts.length) {
    throw new Error('Duplicate artifact id in cost.artifacts.');
  }
  return { ...(usdToJpy !== undefined ? { usdToJpy } : {}), ...(dailySubscriptionBudgetJpy !== undefined ? { dailySubscriptionBudgetJpy } : {}), ...(providerBilling ? { providerBilling } : {}), ...(modelRates ? { modelRates } : {}), ...(artifacts ? { artifacts } : {}) };
}

function parseModelSpec(v: unknown, lbl: string): ModelSpecConfig {
  if (!isPlainObject(v) || typeof v['provider'] !== 'string' || !ALLOWED_PROVIDERS.has(v['provider'] as ProviderKind)) {
    throw new Error(`${lbl}${!isPlainObject(v) ? ' must be an object.' : '.provider must be agy, codex, or claude.'}`);
  }
  const timeoutMs = v['timeoutMs'] !== undefined ? parseIntSetting(v['timeoutMs'], 0, 1, `${lbl}.timeoutMs`) : undefined;
  return { provider: v['provider'] as ProviderKind, model: parseNonEmptyStr(v['model'], `${lbl}.model`), effort: parseNonEmptyStr(v['effort'], `${lbl}.effort`), ...(timeoutMs !== undefined ? { timeoutMs } : {}) };
}

function parseModelsConfig(raw: unknown): ModelsConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) throw new Error('models must be an object.');
  const quick = raw['quick'] !== undefined ? parseModelSpec(raw['quick'], 'models.quick') : undefined;
  const chat = raw['chat'] !== undefined ? parseModelSpec(raw['chat'], 'models.chat') : undefined;
  const ask = raw['ask'] !== undefined ? parseModelSpec(raw['ask'], 'models.ask') : undefined;
  const moderator = raw['moderator'] !== undefined ? parseModelSpec(raw['moderator'], 'models.moderator') : undefined;
  const inspector = raw['inspector'] !== undefined ? parseModelSpec(raw['inspector'], 'models.inspector') : undefined;
  const scout = raw['scout'] !== undefined ? parseModelSpec(raw['scout'], 'models.scout') : undefined;
  const rawProf = raw['workerProfiles'];
  if (rawProf !== undefined && !isPlainObject(rawProf)) throw new Error('models.workerProfiles must be an object.');
  const workerProfiles = rawProf ? Object.fromEntries(Object.entries(rawProf).map(([k, v]) => {
    const safeKey = assertSafeProfileName(k, 'models.workerProfiles key');
    return [safeKey, parseModelSpec(v, `models.workerProfiles.${safeKey}`)];
  })) as Record<string, ModelSpecConfig> : undefined;
  return {
    ...(quick ? { quick } : {}),
    ...(chat ? { chat } : {}),
    ...(ask ? { ask } : {}),
    ...(moderator ? { moderator } : {}),
    ...(inspector ? { inspector } : {}),
    ...(scout ? { scout } : {}),
    ...(workerProfiles ? { workerProfiles } : {}),
  };
}

export function assertSafeEvidenceGlob(raw: string, label: string): string {
  if (raw.includes('\0')) throw new Error(`Invalid ${label}: must not contain NUL bytes.`);
  const trimmed = raw.trim().replace(/\\/g, '/'), body = trimmed.replace(/\/+$/, '');
  if (!body || trimmed.startsWith('/') || /^[a-zA-Z]:/.test(trimmed) || path.win32.isAbsolute(trimmed) || path.posix.isAbsolute(trimmed)) {
    throw new Error(`Invalid ${label}: "${raw}" must be a safe repo-relative glob.`);
  }
  const segs = body.split('/');
  if (segs.some((s) => !s || s === '.' || s === '..') || segs[0]!.toLowerCase() === '.git') {
    throw new Error(`Invalid ${label}: "${raw}" contains unsafe path segment.`);
  }
  return segs.join('/');
}

function parseE2eRubricConfig(raw: unknown): E2eRubricConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) throw new Error('e2e.criteria must be an object.');
  let dir: string | undefined;
  if (raw['dir'] !== undefined) {
    dir = assertSafeRelPath(raw['dir'], 'e2e.rubric.dir');
    const lower = dir.toLowerCase();
    if (lower === '.crucible-runtime' || lower.startsWith('.crucible-runtime/')) {
      throw new Error(`Invalid e2e.criteria.dir: "${String(raw['dir'])}" cannot target .crucible-runtime.`);
    }
  }
  const maxChecksPerDomain = raw['maxChecksPerDomain'] !== undefined ? parseIntSetting(raw['maxChecksPerDomain'], 15, 1, 'e2e.rubric.maxChecksPerDomain') : undefined;
  const maxChecksPerTask = raw['maxChecksPerTask'] !== undefined ? parseIntSetting(raw['maxChecksPerTask'], 20, 1, 'e2e.rubric.maxChecksPerTask') : undefined;
  const maxCriterionChars = raw['maxCriterionChars'] !== undefined ? parseIntSetting(raw['maxCriterionChars'], 180, 20, 'e2e.rubric.maxCriterionChars') : undefined;
  const staleAfterSpecs = raw['staleAfterSpecs'] !== undefined ? parseIntSetting(raw['staleAfterSpecs'], 10, 1, 'e2e.rubric.staleAfterSpecs') : undefined;
  return {
    ...(dir !== undefined ? { dir } : {}),
    ...(maxChecksPerDomain !== undefined ? { maxChecksPerDomain } : {}),
    ...(maxChecksPerTask !== undefined ? { maxChecksPerTask } : {}),
    ...(maxCriterionChars !== undefined ? { maxCriterionChars } : {}),
    ...(staleAfterSpecs !== undefined ? { staleAfterSpecs } : {}),
  };
}

export function parseE2eConfig(raw: unknown): E2eConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) throw new Error('e2e must be an object.');
  const parseBool = (val: unknown, label: string): boolean | undefined => {
    if (val === undefined) return undefined;
    if (typeof val !== 'boolean') throw new Error(`${label} must be a boolean.`);
    return val;
  };
  const enabled = parseBool(raw['enabled'], 'e2e.enabled') ?? true;
  const command = raw['command'] !== undefined ? parseNonEmptyStr(raw['command'], 'e2e.command') : undefined;
  const whenChanged = parseStringList(raw['whenChanged'], 'e2e.whenChanged');
  const evidenceGlobs = parseStringList(raw['evidenceGlobs'], 'e2e.evidenceGlobs', (s, idx) => assertSafeEvidenceGlob(s, `e2e.evidenceGlobs[${idx}]`));
  const protectedPaths = parseStringList(raw['protectedPaths'], 'e2e.protectedPaths', (s, idx) => assertSafeEvidenceGlob(s, `e2e.protectedPaths[${idx}]`));
  const requireEvidence = parseBool(raw['requireEvidence'], 'e2e.requireEvidence');
  const maxEvidenceFiles = raw['maxEvidenceFiles'] !== undefined ? parseIntSetting(raw['maxEvidenceFiles'], 16, 1, 'e2e.maxEvidenceFiles') : undefined;
  const maxTextBytesPerFile = raw['maxTextBytesPerFile'] !== undefined ? parseIntSetting(raw['maxTextBytesPerFile'], 32768, 1, 'e2e.maxTextBytesPerFile') : undefined;
  const maxMediaFiles = raw['maxMediaFiles'] !== undefined ? parseIntSetting(raw['maxMediaFiles'], 0, 0, 'e2e.maxMediaFiles') : undefined;
  const maxMediaBytes = raw['maxMediaBytes'] !== undefined ? parseIntSetting(raw['maxMediaBytes'], 1, 1, 'e2e.maxMediaBytes') : undefined;
  const timeoutMs = raw['timeoutMs'] !== undefined ? parseIntSetting(raw['timeoutMs'], 0, 0, 'e2e.timeoutMs') : undefined;
  const evaluator = raw['evaluator'] !== undefined ? parseModelSpec(raw['evaluator'], 'e2e.evaluator') : undefined;
  const textEvaluator = raw['textEvaluator'] !== undefined ? parseModelSpec(raw['textEvaluator'], 'e2e.textEvaluator') : undefined;
  let minBlockingSeverity: SeverityLevel | undefined;
  if (raw['minBlockingSeverity'] !== undefined) {
    const sev = parseIntSetting(raw['minBlockingSeverity'], 4, 1, 'e2e.minBlockingSeverity');
    if (sev > 5) throw new Error('e2e.minBlockingSeverity must be an integer between 1 and 5.');
    minBlockingSeverity = sev as SeverityLevel;
  }
  const maxFixes = raw['maxFixes'] !== undefined ? parseIntSetting(raw['maxFixes'], 1, 0, 'e2e.maxFixes') : undefined;
  if ('rubric' in raw) throw new Error('Legacy config key "e2e.rubric" is no longer supported; rename it to "e2e.criteria".');
  const criteria = parseE2eRubricConfig(raw['criteria']);
  if (enabled && !command && (!evidenceGlobs || evidenceGlobs.length === 0)) {
    throw new Error('e2e requires command or non-empty evidenceGlobs when enabled.');
  }
  return {
    enabled, ...(command ? { command } : {}), ...(whenChanged ? { whenChanged } : {}), ...(evidenceGlobs ? { evidenceGlobs } : {}),
    ...(protectedPaths ? { protectedPaths } : {}),
    ...(requireEvidence !== undefined ? { requireEvidence } : {}), ...(maxEvidenceFiles !== undefined ? { maxEvidenceFiles } : {}),
    ...(maxTextBytesPerFile !== undefined ? { maxTextBytesPerFile } : {}), ...(maxMediaFiles !== undefined ? { maxMediaFiles } : {}),
    ...(maxMediaBytes !== undefined ? { maxMediaBytes } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(evaluator ? { evaluator } : {}), ...(textEvaluator ? { textEvaluator } : {}), ...(minBlockingSeverity !== undefined ? { minBlockingSeverity } : {}), ...(maxFixes !== undefined ? { maxFixes } : {}),
    ...(criteria ? { criteria } : {}),
  };
}

function parseDashboardConfig(raw: unknown): DashboardConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) throw new Error('dashboard must be an object.');
  let port: number | undefined;
  if (raw['port'] !== undefined) {
    const p = raw['port'];
    if (typeof p !== 'number' || !Number.isInteger(p) || (p !== 0 && (p < 1024 || p > 65535))) {
      throw new Error('dashboard.port must be 0 or an integer between 1024 and 65535.');
    }
    port = p;
  }
  return { ...(port !== undefined ? { port } : {}) };
}

function parseBlindConsensusConfig(raw: unknown): BlindConsensusConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) throw new Error('reviewConsensus must be an object.');
  const parseOptBool = (v: unknown, label: string): boolean | undefined => {
    if (v === undefined) return undefined;
    if (typeof v !== 'boolean') throw new Error(`${label} must be a boolean.`);
    return v;
  };
  const enabled = parseOptBool(raw['enabled'], 'reviewConsensus.enabled') ?? true;
  const maxRounds = parseIntSetting(raw['maxRounds'], 2, 0, 'reviewConsensus.maxRounds');
  if (maxRounds > 3) throw new Error('reviewConsensus.maxRounds must be an integer between 0 and 3.');
  const includeBlackboxFailures = parseOptBool(raw['includeBlackboxFailures'], 'reviewConsensus.includeBlackboxFailures') ?? true;
  const rawTieBreak = raw['twoModelTieBreak'];
  if (rawTieBreak !== undefined && (typeof rawTieBreak !== 'string' || !ALLOWED_TIE_BREAKS.has(rawTieBreak as ConsensusTwoModelTieBreak))) {
    throw new Error('reviewConsensus.twoModelTieBreak must be block or required-evaluator.');
  }
  const twoModelTieBreak = (rawTieBreak as ConsensusTwoModelTieBreak | undefined) ?? 'block';
  return { enabled, maxRounds, includeBlackboxFailures, twoModelTieBreak };
}

function parseContextPackConfig(raw: unknown): ContextPackConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) throw new Error('context must be an object.');
  const parseOptBool = (v: unknown, label: string): boolean | undefined => {
    if (v === undefined) return undefined;
    if (typeof v !== 'boolean') throw new Error(`${label} must be a boolean.`);
    return v;
  };
  const enabled = parseOptBool(raw['enabled'], 'contextPack.enabled');
  const enable1HopTests = parseOptBool(raw['enable1HopTests'], 'contextPack.enable1HopTests');
  const enable1HopSignatures = parseOptBool(raw['enable1HopSignatures'], 'contextPack.enable1HopSignatures');
  const injectOnResume = parseOptBool(raw['injectOnResume'], 'contextPack.injectOnResume');
  const budgetTokens = raw['budgetTokens'] !== undefined ? parseIntSetting(raw['budgetTokens'], 1_000_000, 1000, 'contextPack.budgetTokens') : undefined;
  const maxPromptTokens = raw['maxPromptTokens'] !== undefined ? parseIntSetting(raw['maxPromptTokens'], 1_000_000, 500, 'contextPack.maxPromptTokens') : undefined;
  const complexBudgetTokens = raw['complexBudgetTokens'] !== undefined ? parseIntSetting(raw['complexBudgetTokens'], 1_000_000, 1000, 'contextPack.complexBudgetTokens') : undefined;
  const complexMaxPromptTokens = raw['complexMaxPromptTokens'] !== undefined ? parseIntSetting(raw['complexMaxPromptTokens'], 1_000_000, 500, 'contextPack.complexMaxPromptTokens') : undefined;
  const smallFileLineThreshold = raw['smallFileLineThreshold'] !== undefined ? parseIntSetting(raw['smallFileLineThreshold'], 400, 1, 'contextPack.smallFileLineThreshold') : undefined;
  const max1HopSignatureTokens = raw['max1HopSignatureTokens'] !== undefined ? parseIntSetting(raw['max1HopSignatureTokens'], 100_000, 200, 'contextPack.max1HopSignatureTokens') : undefined;
  return {
    ...(enabled !== undefined ? { enabled } : {}),
    ...(budgetTokens !== undefined ? { budgetTokens } : {}),
    ...(maxPromptTokens !== undefined ? { maxPromptTokens } : {}),
    ...(complexBudgetTokens !== undefined ? { complexBudgetTokens } : {}),
    ...(complexMaxPromptTokens !== undefined ? { complexMaxPromptTokens } : {}),
    ...(smallFileLineThreshold !== undefined ? { smallFileLineThreshold } : {}),
    ...(enable1HopTests !== undefined ? { enable1HopTests } : {}),
    ...(enable1HopSignatures !== undefined ? { enable1HopSignatures } : {}),
    ...(max1HopSignatureTokens !== undefined ? { max1HopSignatureTokens } : {}),
    ...(injectOnResume !== undefined ? { injectOnResume } : {}),
  };
}

function parseWriteGuardConfig(raw: unknown): WriteGuardConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) throw new Error('writeGuard must be an object.');
  const rawMode = raw['mode'];
  if (rawMode !== undefined && (typeof rawMode !== 'string' || !ALLOWED_WRITE_GUARD_MODES.has(rawMode as WriteGuardMode))) {
    throw new Error('writeGuard.mode must be off, forbidden-only, scoped-strict, or strict.');
  }
  const rawAllowTest = raw['allowTestFiles'];
  if (rawAllowTest !== undefined && typeof rawAllowTest !== 'boolean') {
    throw new Error('writeGuard.allowTestFiles must be a boolean.');
  }
  const rawAllowExistingTest = raw['allowExistingTestFiles'];
  if (rawAllowExistingTest !== undefined && typeof rawAllowExistingTest !== 'boolean') {
    throw new Error('writeGuard.allowExistingTestFiles must be a boolean.');
  }
  const extraForbiddenGlobs = parseStringList(raw['extraForbiddenGlobs'], 'writeGuard.extraForbiddenGlobs', (s, idx) => assertSafeEvidenceGlob(s, `writeGuard.extraForbiddenGlobs[${idx}]`));
  const extraAllowedGlobs = parseStringList(raw['extraAllowedGlobs'], 'writeGuard.extraAllowedGlobs', (s, idx) => assertSafeEvidenceGlob(s, `writeGuard.extraAllowedGlobs[${idx}]`));
  return {
    ...(rawMode !== undefined ? { mode: rawMode as WriteGuardMode } : {}),
    ...(rawAllowTest !== undefined ? { allowTestFiles: rawAllowTest } : {}),
    ...(rawAllowExistingTest !== undefined ? { allowExistingTestFiles: rawAllowExistingTest } : {}),
    ...(extraForbiddenGlobs ? { extraForbiddenGlobs } : {}),
    ...(extraAllowedGlobs ? { extraAllowedGlobs } : {}),
  };
}

function parseOntologyConfig(raw: unknown): OntologyConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) throw new Error('rules must be an object.');
  let dir: string | undefined;
  if (raw['dir'] !== undefined) {
    dir = assertSafeRelPath(raw['dir'], 'ontology.dir');
    const lower = dir.toLowerCase();
    if (lower === '.crucible-runtime' || lower.startsWith('.crucible-runtime/')) {
      throw new Error(`Invalid rules.dir: "${String(raw['dir'])}" cannot target .crucible-runtime.`);
    }
  }
  const parseOptInt = (key: string, min: number): number | undefined =>
    raw[key] !== undefined ? parseIntSetting(raw[key], min, min, `ontology.${key}`) : undefined;
  const parseOptBool = (key: string): boolean | undefined => {
    const val = raw[key];
    if (val === undefined) return undefined;
    if (typeof val !== 'boolean') throw new Error(`rules.${key} must be a boolean.`);
    return val;
  };
  const maxConceptsPerDomain = parseOptInt('maxConceptsPerDomain', 0);
  const maxInvariantsPerDomain = parseOptInt('maxInvariantsPerDomain', 0);
  const maxChecksPerDomain = parseOptInt('maxChecksPerDomain', 0);
  const maxPlaybookEntries = parseOptInt('maxPlaybookEntries', 0);
  let maxPromptChars: number | undefined;
  if (raw['maxPromptChars'] !== undefined) {
    const v = raw['maxPromptChars'];
    if (typeof v !== 'number' || !Number.isInteger(v) || (v !== 0 && v < 200)) {
      throw new Error('rules.maxPromptChars must be 0 (unlimited) or an integer >= 200.');
    }
    maxPromptChars = v;
  }
  const autoInjectRun = parseOptBool('autoInjectRun');
  const autoInjectE2e = parseOptBool('autoInjectE2e');
  return {
    ...(dir !== undefined ? { dir } : {}),
    ...(maxConceptsPerDomain !== undefined ? { maxConceptsPerDomain } : {}),
    ...(maxInvariantsPerDomain !== undefined ? { maxInvariantsPerDomain } : {}),
    ...(maxChecksPerDomain !== undefined ? { maxChecksPerDomain } : {}),
    ...(maxPlaybookEntries !== undefined ? { maxPlaybookEntries } : {}),
    ...(maxPromptChars !== undefined ? { maxPromptChars } : {}),
    ...(autoInjectRun !== undefined ? { autoInjectRun } : {}),
    ...(autoInjectE2e !== undefined ? { autoInjectE2e } : {}),
  };
}

const INSPECTOR_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const INSPECTOR_MCP_SERVER_RE = /^[A-Za-z0-9_.-]+$/;
const INSPECTOR_MCP_TOOL_RE = /^(?:\*|[A-Za-z0-9_.-]+)$/;

/** Normalizes an inspector MCP allow-rule (`mcp(<serverId>/<tool|*>)` or `<serverId>/<tool|*>`). */
export function normalizeInspectorMcpToolRule(raw: string, label = 'inspector.allowMcpTools'): string {
  const trimmed = raw.trim();
  if (!trimmed || INSPECTOR_CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error(`Invalid ${label}: must be a non-empty string without control characters.`);
  }
  let inner = trimmed;
  const wrapped = /^mcp\((.+)\)$/.exec(trimmed);
  if (wrapped) {
    inner = wrapped[1]!.trim();
  } else if (/^mcp\(/i.test(trimmed)) {
    throw new Error(`Invalid ${label} "${raw}": malformed mcp(...) rule.`);
  }
  const slashIdx = inner.indexOf('/');
  if (slashIdx <= 0 || slashIdx !== inner.lastIndexOf('/')) {
    throw new Error(`Invalid ${label} "${raw}": expected "<serverId>/<tool>" or "mcp(<serverId>/<tool>)".`);
  }
  const serverId = inner.slice(0, slashIdx).trim();
  const toolName = inner.slice(slashIdx + 1).trim();
  if (!INSPECTOR_MCP_SERVER_RE.test(serverId) || serverId === '*') {
    throw new Error(`Invalid ${label} "${raw}": serverId must match [A-Za-z0-9_.-]+ and cannot be "*".`);
  }
  if (!INSPECTOR_MCP_TOOL_RE.test(toolName)) {
    throw new Error(`Invalid ${label} "${raw}": tool name must be "*" or match [A-Za-z0-9_.-]+.`);
  }
  return `mcp(${serverId}/${toolName})`;
}

function parseCaptureReview(raw: unknown, label: string): InspectorCapturePresetConfig['review'] {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) throw new Error(`${label} must be an object.`);
  const changedGlobs = parseStringList(raw['changedGlobs'], `${label}.changedGlobs`, (glob) =>
    assertSafeEvidenceGlob(glob, label));
  const image = (value: unknown) => {
    const file = assertSafeRelPath(value, label);
    if (/[:*?"<>|\x00-\x1f]/.test(file) || !/\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(file)) {
      throw new Error(`${label} requires relative raster image paths.`);
    }
    return file;
  };
  const views = parseObjList(raw['views'], `${label}.views`, (view) => ({
    target: image(view['target']), output: image(view['output']),
  }));
  if (!changedGlobs?.length || !views?.length || views.length > 12 ||
      new Set(views.map(v => v.output.toLowerCase())).size !== views.length) {
    throw new Error(`${label} requires changedGlobs and 1–12 views with distinct outputs.`);
  }
  if (raw['compareBase'] !== undefined && typeof raw['compareBase'] !== 'boolean') {
    throw new Error(`${label}.compareBase must be boolean.`);
  }
  const expectedModelId = raw['expectedModelId'];
  const group = raw['group'];
  if (group !== undefined && (typeof group !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(group))) {
    throw new Error(`${label}.group requires a review group identifier.`);
  }
  if (raw['sequence'] !== undefined && typeof raw['sequence'] !== 'boolean') {
    throw new Error(`${label}.sequence must be boolean.`);
  }
  if (expectedModelId !== undefined && (typeof expectedModelId !== 'string' ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(expectedModelId))) {
    throw new Error(`${label}.expectedModelId requires a model identifier (letters, digits, dot, dash, underscore).`);
  }
  return { changedGlobs, views, ...(raw['compareBase'] ? { compareBase: true } : {}),
    ...(group !== undefined ? { group } : {}), ...(raw['sequence'] ? { sequence: true } : {}),
    ...(expectedModelId !== undefined ? { expectedModelId } : {}) };
}

function parseInspectorConfig(raw: unknown): InspectorConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) throw new Error('inspector must be an object.');
  const rawAllowMcp = parseStringList(raw['allowMcpTools'], 'inspector.allowMcpTools', (s, idx) =>
    normalizeInspectorMcpToolRule(s, `inspector.allowMcpTools[${idx}]`),
  );
  const allowMcpTools = rawAllowMcp ? [...new Set(rawAllowMcp)] : undefined;
  const capturePresets = parseObjList<InspectorCapturePresetConfig>(raw['capturePresets'], 'inspector.capturePresets', (item, idx) => {
    const id = assertSafeSlug(parseNonEmptyStr(item['id'], `inspector.capturePresets[${idx}].id`), `inspector.capturePresets[${idx}].id`);
    const label = item['label'] !== undefined ? parseNonEmptyStr(item['label'], `inspector.capturePresets[${idx}].label`) : undefined;
    const description = item['description'] !== undefined ? parseNonEmptyStr(item['description'], `inspector.capturePresets[${idx}].description`) : undefined;
    const command = parseNonEmptyStr(item['command'], `inspector.capturePresets[${idx}].command`);
    const review = parseCaptureReview(item['review'], `inspector.capturePresets[${idx}].review`);
    const domains = parseStringList(item['domains'], `inspector.capturePresets[${idx}].domains`, (s, j) =>
      assertSafeSlug(s, `inspector.capturePresets[${idx}].domains[${j}]`),
    );
    const timeoutMs = item['timeoutMs'] !== undefined
      ? parseIntSetting(item['timeoutMs'], 300_000, 1000, `inspector.capturePresets[${idx}].timeoutMs`)
      : undefined;
    return {
      id,
      ...(label !== undefined ? { label } : {}),
      ...(description !== undefined ? { description } : {}),
      command,
      ...(review ? { review } : {}),
      ...(item['environmentProfile'] !== undefined ? { environmentProfile: parseNonEmptyStr(item['environmentProfile'], 'capture environmentProfile') } : {}),
      ...(domains ? { domains } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    };
  });
  if (capturePresets && new Set(capturePresets.map((p) => p.id)).size !== capturePresets.length) {
    throw new Error('Duplicate capture preset id in inspector.capturePresets.');
  }
  const registerCapturedAttachments = raw['registerCapturedAttachments'];
  if (registerCapturedAttachments !== undefined && typeof registerCapturedAttachments !== 'boolean') {
    throw new Error('inspector.registerCapturedAttachments must be a boolean.');
  }
  let maxRegisteredAttachments: number | undefined;
  if (raw['maxRegisteredAttachments'] !== undefined) {
    maxRegisteredAttachments = parseIntSetting(raw['maxRegisteredAttachments'], 12, 1, 'inspector.maxRegisteredAttachments');
    if (maxRegisteredAttachments > 32) {
      throw new Error('inspector.maxRegisteredAttachments must be an integer between 1 and 32.');
    }
  }
  return {
    ...(allowMcpTools ? { allowMcpTools } : {}),
    ...(capturePresets ? { capturePresets } : {}),
    ...(registerCapturedAttachments !== undefined ? { registerCapturedAttachments } : {}),
    ...(maxRegisteredAttachments !== undefined ? { maxRegisteredAttachments } : {}),
  };
}

function parseSubsystemsConfig(raw: unknown): SubsystemConfig[] | undefined {
  const list = parseObjList<SubsystemConfig>(raw, 'subsystems', (item, idx) => {
    const id = assertSafeSlug(parseNonEmptyStr(item['id'], `subsystems[${idx}].id`), `subsystems[${idx}].id`);
    const label = item['label'] !== undefined ? parseNonEmptyStr(item['label'], `subsystems[${idx}].label`) : undefined;
    const globs = parseStringList(item['globs'], `subsystems[${idx}].globs`, (s, j) => assertSafeEvidenceGlob(s, `subsystems[${idx}].globs[${j}]`));
    if (!globs || globs.length === 0) throw new Error(`subsystems[${idx}].globs must be a non-empty string array.`);
    const evidenceGlobs = parseStringList(item['evidenceGlobs'], `subsystems[${idx}].evidenceGlobs`, (s, j) => assertSafeEvidenceGlob(s, `subsystems[${idx}].evidenceGlobs[${j}]`));
    const verifyCommand = item['verifyCommand'] !== undefined ? parseNonEmptyStr(item['verifyCommand'], `subsystems[${idx}].verifyCommand`) : undefined;
    const ontologyDomains = parseStringList(item['ontologyDomains'], `subsystems[${idx}].ontologyDomains`, (s, j) => assertSafeSlug(s, `subsystems[${idx}].ontologyDomains[${j}]`));
    return {
      id,
      ...(label !== undefined ? { label } : {}),
      globs,
      ...(evidenceGlobs ? { evidenceGlobs } : {}),
      ...(verifyCommand !== undefined ? { verifyCommand } : {}),
      ...(ontologyDomains ? { ontologyDomains } : {}),
    };
  });
  if (list && new Set(list.map((s) => s.id)).size !== list.length) {
    throw new Error('Duplicate subsystem id in subsystems.');
  }
  return list;
}

function parseIntSetting(val: unknown, fallback: number, min: number, label: string): number {
  if (val === undefined) return fallback;
  if (typeof val !== 'number' || !Number.isInteger(val) || val < min) throw new Error(`${label} must be an integer >= ${min}.`);
  return val;
}

function parseForgeScoutConfig(raw: unknown): ForgeScoutConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) throw new Error('run.scout must be an object.');
  const enabled = raw['enabled'];
  if (enabled !== undefined && typeof enabled !== 'boolean') throw new Error('run.scout.enabled must be a boolean.');
  const adaptive = raw['adaptive'];
  if (adaptive !== undefined && typeof adaptive !== 'boolean') throw new Error('run.scout.adaptive must be a boolean.');
  const timeoutMs = raw['timeoutMs'] !== undefined ? parseIntSetting(raw['timeoutMs'], 180_000, 1000, 'run.scout.timeoutMs') : undefined;
  const maxContextPackTokens = raw['maxContextPackTokens'] !== undefined ? parseIntSetting(raw['maxContextPackTokens'], 12_000, 500, 'run.scout.maxContextPackTokens') : undefined;
  return {
    ...(enabled !== undefined ? { enabled } : {}),
    ...(adaptive !== undefined ? { adaptive } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(maxContextPackTokens !== undefined ? { maxContextPackTokens } : {}),
  };
}

export function parseReviewProfilesConfig(raw: unknown): Partial<Record<TaskComplexity, ReviewProfileConfig>> | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) throw new Error('reviewProfiles must be an object.');
  const out: Partial<Record<TaskComplexity, ReviewProfileConfig>> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!ALLOWED_COMPLEXITIES.has(k as TaskComplexity)) {
      throw new Error(`reviewProfiles key must be simple, standard, or complex (got "${k}").`);
    }
    if (!isPlainObject(v)) throw new Error(`reviewProfiles.${k} must be an object.`);
    const modeRaw = v['mode'];
    if (modeRaw !== undefined && (typeof modeRaw !== 'string' || !ALLOWED_MODES.has(modeRaw as BlindMode))) {
      throw new Error(`reviewProfiles.${k}.mode must be blackbox, audit, or both.`);
    }
    const model = v['model'] !== undefined ? parseNonEmptyStr(v['model'], `reviewProfiles.${k}.model`) : undefined;
    const effort = v['effort'] !== undefined ? parseNonEmptyStr(v['effort'], `reviewProfiles.${k}.effort`) : undefined;
    out[k as TaskComplexity] = {
      ...(modeRaw !== undefined ? { mode: modeRaw as BlindMode } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function parseForgeConfig(raw: unknown, evaluators: readonly EvaluatorConfig[]): ForgeConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) throw new Error('run must be an object.');
  const rawDefaultReview = raw['defaultReview'];
  if (rawDefaultReview !== undefined && typeof rawDefaultReview !== 'boolean') {
    throw new Error('run.defaultReview must be a boolean.');
  }
  const defaultReview = rawDefaultReview as boolean | undefined;
  const rawVerifyTier = raw['verifyTier'];
  if (rawVerifyTier !== undefined && (typeof rawVerifyTier !== 'string' || !ALLOWED_FORGE_VERIFY_TIERS.has(rawVerifyTier as ForgeVerifyTier))) {
    throw new Error('run.verifyTier must be fast or full.');
  }
  const verifyTier = rawVerifyTier as ForgeVerifyTier | undefined;
  let maxReviewFixes: number | undefined;
  if (raw['maxReviewFixes'] !== undefined) {
    maxReviewFixes = parseIntSetting(raw['maxReviewFixes'], 1, 0, 'run.maxReviewFixes');
    if (maxReviewFixes > 5) throw new Error('run.maxReviewFixes must be an integer between 0 and 5.');
  }
  const reviewEvaluators = parseStringList(raw['reviewEvaluators'], 'run.reviewEvaluators');
  if (reviewEvaluators !== undefined) {
    if (reviewEvaluators.length === 0) throw new Error('run.reviewEvaluators must be a non-empty string array.');
    const declaredIds = new Set(evaluators.map((e) => e.id));
    const unknownIds = reviewEvaluators.filter((id) => !declaredIds.has(id));
    if (unknownIds.length > 0) {
      throw new Error(`run.reviewEvaluators references unknown evaluator id(s): ${unknownIds.join(', ')}.`);
    }
  }
  const scout = parseForgeScoutConfig(raw['scout']);
  return {
    ...(defaultReview !== undefined ? { defaultReview } : {}),
    ...(verifyTier !== undefined ? { verifyTier } : {}),
    ...(maxReviewFixes !== undefined ? { maxReviewFixes } : {}),
    ...(reviewEvaluators !== undefined ? { reviewEvaluators } : {}),
    ...(scout ? { scout } : {}),
  };
}

export function resolveForgeConfig(config: Pick<CrucibleConfig, 'run'>): {
  defaultReview: boolean;
  verifyTier: ForgeVerifyTier;
  maxReviewFixes: number;
  reviewEvaluators: string[] | undefined;
  scout: { enabled: boolean; adaptive?: boolean; timeoutMs: number; maxContextPackTokens: number };
} {
  return {
    defaultReview: config.run?.defaultReview ?? false,
    verifyTier: config.run?.verifyTier ?? 'full',
    maxReviewFixes: config.run?.maxReviewFixes ?? 1,
    reviewEvaluators: config.run?.reviewEvaluators ? [...config.run.reviewEvaluators] : undefined,
    scout: {
      enabled: config.run?.scout?.enabled === true,
      ...(config.run?.scout?.adaptive !== undefined ? { adaptive: config.run.scout.adaptive } : {}),
      timeoutMs: config.run?.scout?.timeoutMs ?? 180_000,
      maxContextPackTokens: config.run?.scout?.maxContextPackTokens ?? 12_000,
    },
  };
}

export const DEFAULT_DEBT_SCAN_CONFIG: Readonly<Omit<Required<DebtScanConfig>, 'evaluator'>> = {
  mode: 'prompt',
  mergeInterval: 8,
  rotation: 'hybrid',
  cooldownDays: 30,
  maxCandidates: 5,
};

const DEBT_SCAN_MODES = new Set<DebtScanMode>(['auto', 'prompt', 'off']);
const DEBT_SCAN_ROTATIONS = new Set<DebtScanRotation>(['hotspots', 'subsystems', 'hybrid']);

export function parseDebtScanConfig(raw: unknown): DebtScanConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) throw new Error('healthScan must be an object.');
  const modeRaw = raw['mode'];
  if (modeRaw !== undefined && (typeof modeRaw !== 'string' || !DEBT_SCAN_MODES.has(modeRaw as DebtScanMode))) {
    throw new Error('healthScan.mode must be auto, prompt, or off.');
  }
  const rotationRaw = raw['rotation'];
  if (rotationRaw !== undefined && (typeof rotationRaw !== 'string' || !DEBT_SCAN_ROTATIONS.has(rotationRaw as DebtScanRotation))) {
    throw new Error('healthScan.rotation must be hotspots, subsystems, or hybrid.');
  }
  const mergeInterval = raw['mergeInterval'] !== undefined
    ? parseIntSetting(raw['mergeInterval'], DEFAULT_DEBT_SCAN_CONFIG.mergeInterval, 1, 'healthScan.mergeInterval')
    : undefined;
  const cooldownDays = raw['cooldownDays'] !== undefined
    ? parseIntSetting(raw['cooldownDays'], DEFAULT_DEBT_SCAN_CONFIG.cooldownDays, 0, 'healthScan.cooldownDays')
    : undefined;
  const maxCandidates = raw['maxCandidates'] !== undefined
    ? parseIntSetting(raw['maxCandidates'], DEFAULT_DEBT_SCAN_CONFIG.maxCandidates, 1, 'healthScan.maxCandidates')
    : undefined;
  let evaluator: string | undefined;
  if (raw['evaluator'] !== undefined) {
    if (typeof raw['evaluator'] !== 'string' || !raw['evaluator'].trim()) {
      throw new Error('healthScan.evaluator must be a non-empty string.');
    }
    evaluator = raw['evaluator'].trim();
  }
  return {
    ...(modeRaw !== undefined ? { mode: modeRaw as DebtScanMode } : {}),
    ...(mergeInterval !== undefined ? { mergeInterval } : {}),
    ...(rotationRaw !== undefined ? { rotation: rotationRaw as DebtScanRotation } : {}),
    ...(cooldownDays !== undefined ? { cooldownDays } : {}),
    ...(maxCandidates !== undefined ? { maxCandidates } : {}),
    ...(evaluator !== undefined ? { evaluator } : {}),
  };
}

export function resolveDebtScanConfig(cfg?: Pick<CrucibleConfig, 'healthScan'>): {
  mode: DebtScanMode;
  mergeInterval: number;
  rotation: DebtScanRotation;
  cooldownDays: number;
  maxCandidates: number;
  evaluator?: string;
} {
  const ds = cfg?.healthScan;
  return {
    mode: ds?.mode ?? DEFAULT_DEBT_SCAN_CONFIG.mode,
    mergeInterval: ds?.mergeInterval ?? DEFAULT_DEBT_SCAN_CONFIG.mergeInterval,
    rotation: ds?.rotation ?? DEFAULT_DEBT_SCAN_CONFIG.rotation,
    cooldownDays: ds?.cooldownDays ?? DEFAULT_DEBT_SCAN_CONFIG.cooldownDays,
    maxCandidates: ds?.maxCandidates ?? DEFAULT_DEBT_SCAN_CONFIG.maxCandidates,
    ...(ds?.evaluator ? { evaluator: ds.evaluator } : {}),
  };
}

export function parseEvalCacheConfig(raw: unknown): EvalCacheConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) throw new Error('evalCache must be an object.');
  const parseOptBool = (key: 'enabled' | 'shortCircuitOnMetricFail'): boolean | undefined => {
    const val = raw[key];
    if (val === undefined) return undefined;
    if (typeof val !== 'boolean') throw new Error(`evalCache.${key} must be a boolean.`);
    return val;
  };
  const enabled = parseOptBool('enabled');
  const shortCircuitOnMetricFail = parseOptBool('shortCircuitOnMetricFail');
  const ttlHours = raw['ttlHours'] !== undefined ? parseIntSetting(raw['ttlHours'], 168, 1, 'evalCache.ttlHours') : undefined;
  const maxEntries = raw['maxEntries'] !== undefined ? parseIntSetting(raw['maxEntries'], 200, 1, 'evalCache.maxEntries') : undefined;
  return {
    ...(enabled !== undefined ? { enabled } : {}),
    ...(ttlHours !== undefined ? { ttlHours } : {}),
    ...(maxEntries !== undefined ? { maxEntries } : {}),
    ...(shortCircuitOnMetricFail !== undefined ? { shortCircuitOnMetricFail } : {}),
  };
}

export function parseAutoAcceptConfig(raw: unknown): AutoAcceptConfig | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === 'boolean') return { enabled: raw };
  if (!isPlainObject(raw)) throw new Error('autoMerge must be a boolean or an object.');
  const parseOptBool = (key: 'enabled' | 'requireReview' | 'reuseReview'): boolean | undefined => {
    const val = raw[key];
    if (val === undefined) return undefined;
    if (typeof val !== 'boolean') throw new Error(`autoMerge.${key} must be a boolean.`);
    return val;
  };
  const enabled = parseOptBool('enabled');
  const requireReview = parseOptBool('requireReview');
  const reuseReview = parseOptBool('reuseReview');
  const rawMax = raw['maxComplexity'];
  if (rawMax !== undefined && (typeof rawMax !== 'string' || !ALLOWED_COMPLEXITIES.has(rawMax as TaskComplexity))) {
    throw new Error('autoMerge.maxComplexity must be simple, standard, or complex.');
  }
  const maxComplexity = rawMax as TaskComplexity | undefined;
  const rawEvaluatorGuard = raw['evaluatorGuard'];
  if (rawEvaluatorGuard !== undefined && (typeof rawEvaluatorGuard !== 'string' || !ALLOWED_ORACLE_GUARD_ACTIONS.has(rawEvaluatorGuard as AutoAcceptOracleGuardAction))) {
    throw new Error('autoMerge.evaluatorGuard must be review, skip, or off.');
  }
  const evaluatorGuard = rawEvaluatorGuard as AutoAcceptOracleGuardAction | undefined;
  return {
    ...(enabled !== undefined ? { enabled } : {}),
    ...(maxComplexity !== undefined ? { maxComplexity } : {}),
    ...(requireReview !== undefined ? { requireReview } : {}),
    ...(reuseReview !== undefined ? { reuseReview } : {}),
    ...(evaluatorGuard !== undefined ? { evaluatorGuard } : {}),
  };
}

export function resolveAutoAcceptConfig(config?: AutoAcceptConfig): Required<AutoAcceptConfig> {
  return {
    enabled: config?.enabled === true,
    maxComplexity: config?.maxComplexity ?? 'complex',
    requireReview: config?.requireReview === true,
    reuseReview: config?.reuseReview === true,
    evaluatorGuard: config?.evaluatorGuard ?? 'review',
  };
}

export function parseSpecLintConfig(raw: unknown): SpecLintConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) throw new Error('specLint must be an object.');
  const blockRunOnErrors = raw['blockRunOnErrors'];
  if (blockRunOnErrors !== undefined && typeof blockRunOnErrors !== 'boolean') {
    throw new Error('specLint.blockRunOnErrors must be a boolean.');
  }
  return {
    ...(blockRunOnErrors !== undefined ? { blockRunOnErrors } : {}),
  };
}

export function resolveSpecLintConfig(config?: SpecLintConfig): Required<SpecLintConfig> {
  return {
    blockRunOnErrors: config?.blockRunOnErrors === true,
  };
}

/** Parses and validates `semanticContracts` configuration entries. */
export function parseSemanticContractConfig(raw: unknown): SemanticContractConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) throw new Error('semanticContracts must be an object.');
  const enabled = raw['enabled'];
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    throw new Error('semanticContracts.enabled must be a boolean.');
  }
  const evaluator = raw['evaluator'] !== undefined ? parseModelSpec(raw['evaluator'], 'semanticContracts.evaluator') : undefined;
  const mediaEvaluator = raw['mediaEvaluator'] !== undefined ? parseModelSpec(raw['mediaEvaluator'], 'semanticContracts.mediaEvaluator') : undefined;
  const timeoutMs = raw['timeoutMs'] !== undefined ? parseIntSetting(raw['timeoutMs'], 0, 1, 'semanticContracts.timeoutMs') : undefined;
  const maxFixes = raw['maxFixes'] !== undefined ? parseIntSetting(raw['maxFixes'], 0, 0, 'semanticContracts.maxFixes') : undefined;
  const maxBundleBytes = raw['maxBundleBytes'] !== undefined ? parseIntSetting(raw['maxBundleBytes'], 0, 1, 'semanticContracts.maxBundleBytes') : undefined;
  const rawAttachMedia = raw['attachMedia'];
  if (rawAttachMedia !== undefined && (typeof rawAttachMedia !== 'string' || !ALLOWED_ATTACH_MEDIA_MODES.has(rawAttachMedia as SemanticContractAttachMediaMode))) {
    throw new Error('semanticContracts.attachMedia must be auto, always, or never.');
  }
  const maxMediaFiles = raw['maxMediaFiles'] !== undefined ? parseIntSetting(raw['maxMediaFiles'], 0, 0, 'semanticContracts.maxMediaFiles') : undefined;
  const maxMediaBytes = raw['maxMediaBytes'] !== undefined ? parseIntSetting(raw['maxMediaBytes'], 1, 1, 'semanticContracts.maxMediaBytes') : undefined;
  const baselineManifestPaths = parseStringList(
    raw['baselineManifestPaths'],
    'semanticContracts.baselineManifestPaths',
    (s, idx) => assertSafeRelPath(s, `semanticContracts.baselineManifestPaths[${idx}]`),
  );
  return {
    ...(enabled !== undefined ? { enabled } : {}),
    ...(evaluator ? { evaluator } : {}),
    ...(mediaEvaluator ? { mediaEvaluator } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(maxFixes !== undefined ? { maxFixes } : {}),
    ...(maxBundleBytes !== undefined ? { maxBundleBytes } : {}),
    ...(rawAttachMedia !== undefined ? { attachMedia: rawAttachMedia as SemanticContractAttachMediaMode } : {}),
    ...(maxMediaFiles !== undefined ? { maxMediaFiles } : {}),
    ...(maxMediaBytes !== undefined ? { maxMediaBytes } : {}),
    ...(baselineManifestPaths ? { baselineManifestPaths } : {}),
  };
}

/** Parses and validates `testHygiene` configuration entries. */
export function parseTestHygieneConfig(raw: unknown): TestHygieneConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) throw new Error('testQuality must be an object.');
  const rawMode = raw['mode'];
  if (rawMode !== undefined && (typeof rawMode !== 'string' || !ALLOWED_TEST_HYGIENE_MODES.has(rawMode as TestHygieneMode))) {
    throw new Error('testQuality.mode must be off, advisory, or blocking.');
  }
  const testRoots = parseStringList(raw['testRoots'], 'testHygiene.testRoots', (s, idx) => assertSafeRelPath(s, `testHygiene.testRoots[${idx}]`));
  const extensions = parseStringList(raw['extensions'], 'testHygiene.extensions');
  const excludeDirs = parseStringList(raw['excludeDirs'], 'testHygiene.excludeDirs');
  const parseOptNonNegNum = (key: string): number | undefined =>
    raw[key] !== undefined ? parseFiniteNum(raw[key], 0, false, `testHygiene.${key}`) : undefined;
  const maxTestToProdRatio = parseOptNonNegNum('maxTestToProdRatio');
  const maxLinesPerTestFile = parseOptNonNegNum('maxLinesPerTestFile');
  const maxTaskNetTestLines = parseOptNonNegNum('maxTaskNetTestLines');
  const maxNewTestFilesPerTask = parseOptNonNegNum('maxNewTestFilesPerTask');
  const maxMocksPerTestFile = parseOptNonNegNum('maxMocksPerTestFile');
  const detectMirrorPatterns = raw['detectMirrorPatterns'];
  if (detectMirrorPatterns !== undefined && typeof detectMirrorPatterns !== 'boolean') {
    throw new Error('testQuality.detectMirrorPatterns must be a boolean.');
  }
  return {
    ...(rawMode !== undefined ? { mode: rawMode as TestHygieneMode } : {}),
    ...(testRoots ? { testRoots } : {}),
    ...(extensions ? { extensions } : {}),
    ...(excludeDirs ? { excludeDirs } : {}),
    ...(maxTestToProdRatio !== undefined ? { maxTestToProdRatio } : {}),
    ...(maxLinesPerTestFile !== undefined ? { maxLinesPerTestFile } : {}),
    ...(maxTaskNetTestLines !== undefined ? { maxTaskNetTestLines } : {}),
    ...(maxNewTestFilesPerTask !== undefined ? { maxNewTestFilesPerTask } : {}),
    ...(detectMirrorPatterns !== undefined ? { detectMirrorPatterns } : {}),
    ...(maxMocksPerTestFile !== undefined ? { maxMocksPerTestFile } : {}),
  };
}

export interface ResolvedSurgeonAdaptiveTimeoutConfig {
  enabled: boolean;
  extensionMs: number;
  maxExtensions: number;
  hardTimeoutMs?: number;
  silenceThresholdMs: number;
  grayZoneLlm: boolean;
  llmTimeoutMs: number;
}

export const DEFAULT_ADAPTIVE_TIMEOUT_CONFIG: Readonly<Omit<ResolvedSurgeonAdaptiveTimeoutConfig, 'hardTimeoutMs'>> = {
  enabled: true,
  extensionMs: 300_000,
  maxExtensions: 0,
  silenceThresholdMs: 300_000,
  grayZoneLlm: true,
  llmTimeoutMs: 30_000,
};

export type ConfigModelRole = 'quick' | 'chat' | 'ask' | 'moderator';

/** Resolves a model spec for a named role with deterministic fallbacks to worker defaults. */
export function resolveRoleModel(config: CrucibleConfig, role: ConfigModelRole): ModelSpecConfig {
  const m = config.models;
  const pick =
    role === 'quick'
      ? (m?.quick ?? m?.chat ?? config.worker)
      : role === 'moderator'
        ? (m?.moderator ?? m?.chat ?? m?.quick ?? config.worker)
        : role === 'chat'
          ? (m?.chat ?? m?.quick ?? config.worker)
          : (m?.ask ?? config.worker);
  return {
    provider: pick.provider,
    model: pick.model,
    effort: pick.effort,
    ...(pick.timeoutMs !== undefined ? { timeoutMs: pick.timeoutMs } : {}),
  };
}

/** Resolves `surgeon.adaptiveTimeout` with safe bounds and defaults. */
export function resolveSurgeonAdaptiveTimeoutConfig(cfg?: SurgeonAdaptiveTimeoutConfig): ResolvedSurgeonAdaptiveTimeoutConfig {
  const posInt = (val: number | undefined, fallback: number, min = 1): number =>
    typeof val === 'number' && Number.isInteger(val) && val >= min ? val : fallback;
  const hardTimeoutMs =
    typeof cfg?.hardTimeoutMs === 'number' && Number.isInteger(cfg.hardTimeoutMs) && cfg.hardTimeoutMs >= 1
      ? cfg.hardTimeoutMs
      : undefined;
  return {
    enabled: cfg?.enabled ?? DEFAULT_ADAPTIVE_TIMEOUT_CONFIG.enabled,
    extensionMs: posInt(cfg?.extensionMs, DEFAULT_ADAPTIVE_TIMEOUT_CONFIG.extensionMs, 1),
    maxExtensions: posInt(cfg?.maxExtensions, DEFAULT_ADAPTIVE_TIMEOUT_CONFIG.maxExtensions, 0),
    ...(hardTimeoutMs !== undefined ? { hardTimeoutMs } : {}),
    silenceThresholdMs: posInt(cfg?.silenceThresholdMs, DEFAULT_ADAPTIVE_TIMEOUT_CONFIG.silenceThresholdMs, 1),
    grayZoneLlm: cfg?.grayZoneLlm ?? DEFAULT_ADAPTIVE_TIMEOUT_CONFIG.grayZoneLlm,
    llmTimeoutMs: posInt(cfg?.llmTimeoutMs, DEFAULT_ADAPTIVE_TIMEOUT_CONFIG.llmTimeoutMs, 1),
  };
}

/** Parses and validates `surgeon.adaptiveTimeout` configuration entries. */
export function parseSurgeonAdaptiveTimeoutConfig(raw: unknown): SurgeonAdaptiveTimeoutConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) throw new Error('worker.adaptiveTimeout must be an object.');
  const parseOptBool = (key: 'enabled' | 'grayZoneLlm'): boolean | undefined => {
    const val = raw[key];
    if (val === undefined) return undefined;
    if (typeof val !== 'boolean') throw new Error(`worker.adaptiveTimeout.${key} must be a boolean.`);
    return val;
  };
  const enabled = parseOptBool('enabled');
  const grayZoneLlm = parseOptBool('grayZoneLlm');
  const extensionMs = raw['extensionMs'] !== undefined ? parseIntSetting(raw['extensionMs'], 0, 1, 'surgeon.adaptiveTimeout.extensionMs') : undefined;
  const maxExtensions = raw['maxExtensions'] !== undefined ? parseIntSetting(raw['maxExtensions'], 0, 0, 'surgeon.adaptiveTimeout.maxExtensions') : undefined;
  const hardTimeoutMs = raw['hardTimeoutMs'] !== undefined ? parseIntSetting(raw['hardTimeoutMs'], 0, 1, 'surgeon.adaptiveTimeout.hardTimeoutMs') : undefined;
  const silenceThresholdMs = raw['silenceThresholdMs'] !== undefined ? parseIntSetting(raw['silenceThresholdMs'], 0, 1, 'surgeon.adaptiveTimeout.silenceThresholdMs') : undefined;
  const llmTimeoutMs = raw['llmTimeoutMs'] !== undefined ? parseIntSetting(raw['llmTimeoutMs'], 0, 1, 'surgeon.adaptiveTimeout.llmTimeoutMs') : undefined;
  return {
    ...(enabled !== undefined ? { enabled } : {}),
    ...(extensionMs !== undefined ? { extensionMs } : {}),
    ...(maxExtensions !== undefined ? { maxExtensions } : {}),
    ...(hardTimeoutMs !== undefined ? { hardTimeoutMs } : {}),
    ...(silenceThresholdMs !== undefined ? { silenceThresholdMs } : {}),
    ...(grayZoneLlm !== undefined ? { grayZoneLlm } : {}),
    ...(llmTimeoutMs !== undefined ? { llmTimeoutMs } : {}),
  };
}

function parseEvaluator(raw: unknown, idx: number): EvaluatorConfig {
  if (!isPlainObject(raw)) throw new Error(`evaluators[${idx}] must be an object.`);
  const id = typeof raw['id'] === 'string' ? assertSafeSlug(raw['id'], `evaluators[${idx}].id`) : '', provider = raw['provider'];
  if (typeof provider !== 'string' || !ALLOWED_PROVIDERS.has(provider as ProviderKind)) throw new Error(`evaluators[${idx}].provider must be agy, codex, or claude.`);
  const model = typeof raw['model'] === 'string' ? raw['model'].trim() : '', effort = typeof raw['effort'] === 'string' ? raw['effort'].trim() : '';
  if (!id || !model || !effort) throw new Error(`evaluators[${idx}] requires id, model, and effort.`);
  let quotaFallback: EvaluatorFallbackConfig | null | undefined;
  const rawFb = raw['quotaFallback'];
  if (rawFb === null) quotaFallback = null;
  else if (rawFb !== undefined) {
    if (!isPlainObject(rawFb)) throw new Error(`evaluators[${idx}].quotaFallback must be an object or null.`);
    const fbProv = rawFb['provider'], fbModel = typeof rawFb['model'] === 'string' ? rawFb['model'].trim() : '', fbEffort = typeof rawFb['effort'] === 'string' ? rawFb['effort'].trim() : '';
    if (typeof fbProv !== 'string' || !ALLOWED_PROVIDERS.has(fbProv as ProviderKind)) throw new Error(`evaluators[${idx}].quotaFallback.provider must be agy, codex, or claude.`);
    if (!fbModel || !fbEffort) throw new Error(`evaluators[${idx}].quotaFallback requires model and effort.`);
    quotaFallback = { provider: fbProv as ProviderKind, model: fbModel, effort: fbEffort };
  }
  const rawOptIn = raw['optIn'];
  if (rawOptIn !== undefined && typeof rawOptIn !== 'boolean') {
    throw new Error(`evaluators[${idx}].optIn must be a boolean.`);
  }
  const required = raw['required'] === true;
  const optIn = rawOptIn as boolean | undefined;
  if (required && optIn === true) {
    throw new Error(`evaluators[${idx}] cannot set both required: true and optIn: true.`);
  }
  return {
    id, label: typeof raw['label'] === 'string' && raw['label'].trim() ? raw['label'].trim() : id,
    provider: provider as ProviderKind, model, effort, required, quotaExempt: raw['quotaExempt'] === true,
    ...(optIn !== undefined ? { optIn } : {}),
    ...(quotaFallback !== undefined ? { quotaFallback } : {}),
  };
}

const LEGACY_CONFIG_KEYS: Readonly<Record<string, string>> = {
  defaultBlindMode: 'defaultReviewMode',
  blindConsensus: 'reviewConsensus',
  allowDisjointRebaseBlindReuse: 'allowDisjointRebaseReviewReuse',
  forge: 'run',
  surgeon: 'worker',
  surgeonAdaptiveTimeout: 'worker.adaptiveTimeout',
  autoAccept: 'autoMerge',
  testHygiene: 'testQuality',
  structuralRatchet: 'structureChecks',
  debtScan: 'healthScan',
  ontology: 'rules',
  contextPack: 'context',
  'models.triage': 'models.quick',
  'models.consultation': 'models.chat',
  'models.consult': 'models.ask',
  'models.surgeonProfiles': 'models.workerProfiles',
  'e2e.rubric': 'e2e.criteria',
};

/** Keep the strict loader and the explicit migration command on the same rename table. */
export function legacyConfigRenames(raw: Record<string, unknown>): [string, string][] {
  return Object.entries(LEGACY_CONFIG_KEYS).filter(([from]) => {
    const [group, key] = from.split('.');
    if (key === undefined) return Object.hasOwn(raw, from);
    const parent = raw[group!];
    return isPlainObject(parent) && Object.hasOwn(parent, key);
  });
}

/** Parses and validates a raw JSON configuration object into a normalized `CrucibleConfig`. */
export function parseConfig(raw: unknown): CrucibleConfig {
  if (!isPlainObject(raw)) throw new Error(`${CONFIG_FILE_NAME} must be a JSON object.`);

  const renames = legacyConfigRenames(raw);
  if (renames.length) {
    const issues = renames.map(([from, to]) => `Legacy config key "${from}" is no longer supported; rename it to "${to}".`);
    throw new Error([...issues, 'Preview all changes with "crucible config migrate".'].join('\n'));
  }

  const rawMode = raw['defaultReviewMode'];
  if (rawMode !== undefined && (typeof rawMode !== 'string' || !ALLOWED_MODES.has(rawMode as BlindMode))) throw new Error('defaultReviewMode must be blackbox, audit, or both.');
  if (raw['worker'] !== undefined && !isPlainObject(raw['worker'])) throw new Error('worker must be an object.');
  const rawWorker = isPlainObject(raw['worker']) ? raw['worker'] : undefined, workerProvider = rawWorker?.['provider'] ?? DEFAULT_CONFIG.worker.provider;
  if (typeof workerProvider !== 'string' || !ALLOWED_PROVIDERS.has(workerProvider as ProviderKind)) throw new Error('worker.provider must be agy, codex, or claude.');
  const workerTimeoutMs = rawWorker?.['timeoutMs'] !== undefined ? parseIntSetting(rawWorker['timeoutMs'], 0, 1, 'worker.timeoutMs') : undefined;
  if (raw['autoDomainWorkers'] !== undefined && typeof raw['autoDomainWorkers'] !== 'boolean')
    throw Error('autoDomainWorkers must be a boolean.');
  const adaptiveTimeout = parseSurgeonAdaptiveTimeoutConfig(rawWorker?.['adaptiveTimeout']);

  const evaluators = Array.isArray(raw['evaluators']) ? raw['evaluators'].map((entry, idx) => parseEvaluator(entry, idx)) : structuredClone(DEFAULT_CONFIG.evaluators);
  if (evaluators.length === 0) throw new Error(`${CONFIG_FILE_NAME} must declare at least one evaluator.`);
  if (new Set(evaluators.map((e) => e.id)).size !== evaluators.length) throw new Error(`Duplicate evaluator id in ${CONFIG_FILE_NAME}.`);
  if (getDefaultEvaluators(evaluators).length === 0) throw new Error(`${CONFIG_FILE_NAME} must declare at least one non-optIn evaluator.`);

  const minSeverity = parseIntSetting(raw['minBlockingSeverity'], DEFAULT_CONFIG.minBlockingSeverity, 1, 'minBlockingSeverity');
  if (minSeverity > 5) throw new Error('minBlockingSeverity must be an integer between 1 and 5.');
  const maxTaskNetLines = raw['maxTaskNetLines'] !== undefined ? parseIntSetting(raw['maxTaskNetLines'], 0, 0, 'maxTaskNetLines') : undefined;
  const allowDisjointRebaseReviewReuse = raw['allowDisjointRebaseReviewReuse'];
  if (allowDisjointRebaseReviewReuse !== undefined && typeof allowDisjointRebaseReviewReuse !== 'boolean') {
    throw new Error('allowDisjointRebaseReviewReuse must be a boolean.');
  }
  const allowDisjointRebaseFastVerify = raw['allowDisjointRebaseFastVerify'];
  if (allowDisjointRebaseFastVerify !== undefined && typeof allowDisjointRebaseFastVerify !== 'boolean') {
    throw new Error('allowDisjointRebaseFastVerify must be a boolean.');
  }
  const rawIntegrationMode = raw['integrationMode'];
  if (rawIntegrationMode !== undefined && rawIntegrationMode !== 'streaming' && rawIntegrationMode !== 'atomic') {
    throw new Error('integrationMode must be streaming or atomic.');
  }
  const deferredIntegrationReview = raw['deferredIntegrationReview'];
  if (deferredIntegrationReview !== undefined && typeof deferredIntegrationReview !== 'boolean') {
    throw new Error('deferredIntegrationReview must be a boolean.');
  }
  const auditIncludeTests = raw['auditIncludeTests'];
  if (auditIncludeTests !== undefined && typeof auditIncludeTests !== 'boolean') {
    throw new Error('auditIncludeTests must be a boolean.');
  }
  const paths = parsePathsConfig(raw['paths']), loc = parseLocConfig(raw['loc']), worktree = parseWorktreeConfig(raw['worktree']);
  const verifyCommands = parseObjList<VerifyCommandConfig>(raw['verifyCommands'], 'verifyCommands', (item, idx) => {
    const name = parseNonEmptyStr(item['name'], `verifyCommands[${idx}].name`);
    const command = parseNonEmptyStr(item['command'], `verifyCommands[${idx}].command`);
    const skipWhenOnly = parseStringList(item['skipWhenOnly'], 'verifyCommands.skipWhenOnly');
    const whenChanged = parseStringList(item['whenChanged'], `verifyCommands[${idx}].whenChanged`);
    const tier = item['tier'];
    if (tier !== undefined && tier !== 'fast' && tier !== 'full') {
      throw new Error(`verifyCommands[${idx}].tier must be fast or full.`);
    }
    const rawLockGroup = item['lockGroup'];
    const lockGroup = rawLockGroup !== undefined
      ? assertSafeSlug(parseNonEmptyStr(rawLockGroup, `verifyCommands[${idx}].lockGroup`), `verifyCommands[${idx}].lockGroup`)
      : undefined;
    const rawLockScope = item['lockScope'];
    if (rawLockScope !== undefined && rawLockScope !== 'repo' && rawLockScope !== 'worktree') {
      throw new Error(`verifyCommands[${idx}].lockScope must be repo or worktree.`);
    }
    const lockConcurrency = item['lockConcurrency'] !== undefined
      ? parseIntSetting(item['lockConcurrency'], 1, 1, `verifyCommands[${idx}].lockConcurrency`)
      : undefined;
    const rawParallelGroup = item['parallelGroup'];
    const parallelGroup = rawParallelGroup !== undefined
      ? assertSafeSlug(parseNonEmptyStr(rawParallelGroup, `verifyCommands[${idx}].parallelGroup`), `verifyCommands[${idx}].parallelGroup`)
      : undefined;
    const warnMs = item['warnMs'] !== undefined ? parseIntSetting(item['warnMs'], 0, 1, `verifyCommands[${idx}].warnMs`) : undefined;
    const errorMs = item['errorMs'] !== undefined ? parseIntSetting(item['errorMs'], 0, 1, `verifyCommands[${idx}].errorMs`) : undefined;
    if (warnMs !== undefined && errorMs !== undefined && warnMs > errorMs) {
      throw new Error(`verifyCommands[${idx}].warnMs (${warnMs}) must be <= errorMs (${errorMs}).`);
    }
    return {
      name, command,
      ...(skipWhenOnly?.length ? { skipWhenOnly } : {}),
      ...(whenChanged ? { whenChanged } : {}),
      ...(tier !== undefined ? { tier } : {}),
      ...(lockGroup !== undefined ? { lockGroup } : {}),
      ...(rawLockScope !== undefined ? { lockScope: rawLockScope } : {}),
      ...(lockConcurrency !== undefined ? { lockConcurrency } : {}),
      ...(parallelGroup !== undefined ? { parallelGroup } : {}),
      ...(warnMs !== undefined ? { warnMs } : {}),
      ...(errorMs !== undefined ? { errorMs } : {}),
    };
  });
  let verifyLockLimits: Record<string, number> | undefined;
  if (raw['verifyLockLimits'] !== undefined) {
    if (!isPlainObject(raw['verifyLockLimits'])) {
      throw new Error('verifyLockLimits must be an object mapping lockGroup names to positive integers.');
    }
    const parsedLimits: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw['verifyLockLimits'])) {
      const safeKey = assertSafeSlug(k, `verifyLockLimits.${k}`);
      parsedLimits[safeKey] = parseIntSetting(v, 1, 1, `verifyLockLimits.${safeKey}`);
    }
    if (Object.keys(parsedLimits).length > 0) verifyLockLimits = parsedLimits;
  }
  const run = parseForgeConfig(raw['run'], evaluators);
  const reviewProfiles = parseReviewProfilesConfig(raw['reviewProfiles']);
  const healthScan = parseDebtScanConfig(raw['healthScan']);
  const environment = raw['environment'] === undefined ? undefined : parseEnvironment(raw['environment']);
  const auditExcludeGlobs = parseStringList(raw['auditExcludeGlobs'], 'auditExcludeGlobs'), cost = parseCostConfig(raw['cost']), models = parseModelsConfig(raw['models']), dashboard = parseDashboardConfig(raw['dashboard']), e2e = parseE2eConfig(raw['e2e']), reviewConsensus = parseBlindConsensusConfig(raw['reviewConsensus']), context = parseContextPackConfig(raw['context']), writeGuard = parseWriteGuardConfig(raw['writeGuard']), rules = parseOntologyConfig(raw['rules']), subsystems = parseSubsystemsConfig(raw['subsystems']), evalCache = parseEvalCacheConfig(raw['evalCache']), autoMerge = parseAutoAcceptConfig(raw['autoMerge']), specLint = parseSpecLintConfig(raw['specLint']), semanticContracts = parseSemanticContractConfig(raw['semanticContracts']), testQuality = parseTestHygieneConfig(raw['testQuality']), inspector = parseInspectorConfig(raw['inspector']);

  return {
    schemaVersion: 'crucible-config-v1', maxProductionLines: parseIntSetting(raw['maxProductionLines'], DEFAULT_CONFIG.maxProductionLines, 0, 'maxProductionLines'),
    ...(maxTaskNetLines !== undefined ? { maxTaskNetLines } : {}),
    defaultReviewMode: (rawMode as BlindMode | undefined) ?? DEFAULT_CONFIG.defaultReviewMode, maxBundleBytes: parseIntSetting(raw['maxBundleBytes'], DEFAULT_CONFIG.maxBundleBytes, 0, 'maxBundleBytes'),
    evaluatorTimeoutMs: parseIntSetting(raw['evaluatorTimeoutMs'], DEFAULT_CONFIG.evaluatorTimeoutMs, 1, 'evaluatorTimeoutMs'), minBlockingSeverity: minSeverity as SeverityLevel,
    ...(allowDisjointRebaseReviewReuse !== undefined ? { allowDisjointRebaseReviewReuse } : {}),
    ...(allowDisjointRebaseFastVerify !== undefined ? { allowDisjointRebaseFastVerify } : {}),
    ...(rawIntegrationMode !== undefined ? { integrationMode: rawIntegrationMode } : {}),
    ...(deferredIntegrationReview !== undefined ? { deferredIntegrationReview } : {}),
    ...(run ? { run } : {}),
    ...(healthScan ? { healthScan } : {}),
    worker: {
      provider: workerProvider as ProviderKind,
      model: typeof rawWorker?.['model'] === 'string' && rawWorker['model'].trim() ? rawWorker['model'].trim() : DEFAULT_CONFIG.worker.model,
      effort: typeof rawWorker?.['effort'] === 'string' && rawWorker['effort'].trim() ? rawWorker['effort'].trim() : DEFAULT_CONFIG.worker.effort,
      ...(workerTimeoutMs !== undefined ? { timeoutMs: workerTimeoutMs } : {}),
      ...(adaptiveTimeout ? { adaptiveTimeout } : {}),
    },
    autoDomainWorkers: raw['autoDomainWorkers'] !== false,
    ...(environment ? { environment } : {}),
    evaluators, ...(reviewProfiles ? { reviewProfiles } : {}), ...(paths ? { paths } : {}), ...(loc ? { loc } : {}), ...(verifyCommands ? { verifyCommands } : {}), ...(verifyLockLimits ? { verifyLockLimits } : {}), ...(worktree ? { worktree } : {}), ...(auditExcludeGlobs ? { auditExcludeGlobs } : {}), ...(auditIncludeTests !== undefined ? { auditIncludeTests } : {}), ...(cost ? { cost } : {}), ...(models ? { models } : {}), ...(dashboard ? { dashboard } : {}), ...(e2e ? { e2e } : {}), ...(reviewConsensus ? { reviewConsensus } : {}), ...(context ? { context } : {}), ...(writeGuard ? { writeGuard } : {}), ...(rules ? { rules } : {}), ...(subsystems ? { subsystems } : {}), ...(evalCache ? { evalCache } : {}), ...(autoMerge ? { autoMerge } : {}), ...(specLint ? { specLint } : {}), ...(semanticContracts ? { semanticContracts } : {}), ...(testQuality ? { testQuality } : {}), ...(inspector ? { inspector } : {}),
  };
}

/** Loads `crucible.config.json` from `repoRoot`, falling back cleanly to DEFAULT_CONFIG when absent. */
export function loadConfig(repoRoot: string, env: NodeJS.ProcessEnv = process.env): CrucibleConfig {
  const applyEnvTimeout = (cfg: CrucibleConfig): CrucibleConfig => {
    const rawEnvTimeout = env['CRUCIBLE_TIMEOUT_MS']?.trim();
    if (!rawEnvTimeout) return cfg;
    if (!/^[1-9]\d*$/.test(rawEnvTimeout)) throw new Error(`CRUCIBLE_TIMEOUT_MS must be a positive integer (got "${rawEnvTimeout}").`);
    return { ...cfg, evaluatorTimeoutMs: Number(rawEnvTimeout) };
  };
  const configPath = path.join(normalizeWinPath(repoRoot), CONFIG_FILE_NAME);
  if (!fs.existsSync(configPath)) return applyEnvTimeout(structuredClone(DEFAULT_CONFIG));
  const raw: unknown = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  return applyEnvTimeout(parseConfig(raw));
}
