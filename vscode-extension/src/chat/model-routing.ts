import * as fs from 'node:fs';
import * as path from 'node:path';

export type TaskComplexity = 'simple' | 'standard' | 'complex';
export type ModelEffortLevel = 'low' | 'medium' | 'high' | 'xhigh';

export interface ConsultationModelVariant {
  id: string;
  effort: ModelEffortLevel;
  effortLabel: 'Low' | 'Med' | 'High' | 'XHigh';
  label: string;
}

export interface ConsultationModelPreset {
  id: string;
  label: string;
  hint: string;
  badge?: string | undefined;
  familyLabel?: string | undefined;
  badgeTone?: 'info' | 'notice' | undefined;
  deprecatedOn?: string | undefined;
  variants?: readonly ConsultationModelVariant[] | undefined;
}

export interface WorkspaceModelSpec {
  provider?: string | undefined;
  model: string;
  effort?: string | undefined;
}

export interface WorkspaceModelConfig {
  triage?: WorkspaceModelSpec | undefined;
  consultation?: WorkspaceModelSpec | undefined;
  surgeonProfiles?: Partial<Record<TaskComplexity, WorkspaceModelSpec>> | undefined;
  surgeonModel?: string | undefined;
}

export const SAFE_MODEL_ID_RE = /^[A-Za-z0-9._-]+$/;
export const DEFAULT_CONSULTATION_MODEL = 'gemini-4-neon-low';
export const DEFAULT_CONSULTATION_COMPLEX_MODEL = 'gemini-4-neon-xhigh';
export const DEFAULT_TRIAGE_MODEL = DEFAULT_CONSULTATION_MODEL;

const EFFORT_LABELS: Record<ModelEffortLevel, ConsultationModelVariant['effortLabel']> = {
  low: 'Low',
  medium: 'Med',
  high: 'High',
  xhigh: 'XHigh',
};

function makeEffortVariants(
  prefix: string,
  familyLabel: string,
  efforts: readonly ModelEffortLevel[],
): readonly ConsultationModelVariant[] {
  return efforts.map((effort) => ({
    id: `${prefix}-${effort}`,
    effort,
    effortLabel: EFFORT_LABELS[effort],
    label: `${familyLabel} (${EFFORT_LABELS[effort]})`,
  }));
}

export const CONSULTATION_MODEL_PRESETS: readonly ConsultationModelPreset[] = [
  { id: 'auto', label: 'Auto (use settings)', hint: 'Default model from VS Code settings or crucible.config.json' },
  {
    id: 'gemini-pro-orchestrator-neon-xhigh',
    label: 'Orchestrator (Neon) (XHigh)',
    familyLabel: 'Orchestrator (Neon)',
    hint: 'Complex designs and investigations',
    badge: 'New',
    variants: makeEffortVariants('gemini-pro-orchestrator-neon', 'Orchestrator (Neon)', ['low', 'medium', 'high', 'xhigh']),
  },
  {
    id: 'gemini-pro-orchestrator-carbon-high',
    label: 'Orchestrator (Carbon) (High)',
    familyLabel: 'Orchestrator (Carbon)',
    hint: 'Difficult problems and large-scale design',
    badge: 'New',
    variants: makeEffortVariants('gemini-pro-orchestrator-carbon', 'Orchestrator (Carbon)', ['low', 'medium', 'high']),
  },
  {
    id: 'orchestrator-claude-opus-5-5-high',
    label: 'Orchestrator (Claude Opus 5.5) (High)',
    familyLabel: 'Orchestrator (Claude Opus 5.5)',
    hint: 'Deep reasoning and design reviews',
    badge: 'New',
    variants: makeEffortVariants('orchestrator-claude-opus-5-5', 'Orchestrator (Claude Opus 5.5)', ['low', 'medium', 'high']),
  },
  {
    id: 'gemini-4-neon-medium',
    label: 'Gemini 4 Neon (Med)',
    familyLabel: 'Gemini 4 Neon',
    hint: 'Balanced for moderate to difficult tasks',
    badge: 'New',
    variants: makeEffortVariants('gemini-4-neon', 'Gemini 4 Neon', ['low', 'medium', 'high', 'xhigh']),
  },
  {
    id: 'gemini-4-carbon-medium',
    label: 'Gemini 4 Carbon (Med)',
    familyLabel: 'Gemini 4 Carbon',
    hint: 'Detailed design and analysis',
    badge: 'New',
    variants: makeEffortVariants('gemini-4-carbon', 'Gemini 4 Carbon', ['low', 'medium', 'high']),
  },
  {
    id: 'gemini-helium-high',
    label: 'Gemini Helium (High)',
    familyLabel: 'Gemini Helium',
    hint: 'Low-cost option for simple questions',
    badge: 'New',
    variants: makeEffortVariants('gemini-helium', 'Gemini Helium', ['low', 'medium', 'high', 'xhigh']),
  },
  {
    id: 'claude-opus-5-5-high',
    label: 'Claude Opus 5.5 (High)',
    familyLabel: 'Claude Opus 5.5',
    hint: 'Deep reasoning and design reviews',
    badge: 'New',
    variants: makeEffortVariants('claude-opus-5-5', 'Claude Opus 5.5', ['low', 'medium', 'high']),
  },
  {
    id: 'claude-sonnet-5-5-medium',
    label: 'Claude Sonnet 5.5 (Med)',
    familyLabel: 'Claude Sonnet 5.5',
    hint: 'Balanced for code and writing',
    badge: 'New',
    variants: makeEffortVariants('claude-sonnet-5-5', 'Claude Sonnet 5.5', ['low', 'medium', 'high']),
  },
];

const isObj = (val: unknown): val is Record<string, unknown> => typeof val === 'object' && val !== null && !Array.isArray(val);
const trimNonEmpty = (val: unknown): string | undefined => (typeof val === 'string' && val.trim() ? val.trim() : undefined);

function parseModelSpec(raw: unknown): WorkspaceModelSpec | undefined {
  if (!isObj(raw)) return undefined;
  const model = trimNonEmpty(raw['model']);
  if (!model || !SAFE_MODEL_ID_RE.test(model) || model.includes('..')) return undefined;
  const provider = trimNonEmpty(raw['provider']);
  const effort = trimNonEmpty(raw['effort']);
  return { model, ...(provider ? { provider } : {}), ...(effort ? { effort } : {}) };
}

const LEGACY_MODEL_LABELS: Record<string, string> = {
  'gemini-pro-orchestrator-neon': 'Orchestrator (Neon)',
  'gemini-pro-orchestrator': 'Orchestrator (Carbon)',
};

/** Returns human-readable preset or variant label for a model ID, falling back to legacy labels or the raw ID. */
export function getModelDisplayLabel(modelId: string): string {
  for (const p of CONSULTATION_MODEL_PRESETS) {
    if (p.id === modelId) return p.label;
    const variant = p.variants?.find((v) => v.id === modelId);
    if (variant) return variant.label;
  }
  return LEGACY_MODEL_LABELS[modelId] ?? modelId;
}

/** Reads `models` and `worker.model` from `crucible.config.json` safely without throwing on missing or corrupt files. */
export function readWorkspaceModelConfig(repoRoot: string): WorkspaceModelConfig | null {
  try {
    if (!repoRoot) return null;
    const cfgPath = path.join(repoRoot, 'crucible.config.json');
    if (!fs.existsSync(cfgPath)) return null;
    const raw: unknown = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    if (!isObj(raw)) return null;
    const modelsRaw = isObj(raw['models']) ? raw['models'] : undefined;
    const surgeonRaw = isObj(raw['worker']) ? raw['worker'] : undefined;
    const surgeonModel = trimNonEmpty(surgeonRaw?.['model']);
    const validSurgeonModel = surgeonModel && SAFE_MODEL_ID_RE.test(surgeonModel) && !surgeonModel.includes('..') ? surgeonModel : undefined;
    if (!modelsRaw && !validSurgeonModel) return null;

    const triage = parseModelSpec(modelsRaw?.['quick']);
    const consultation = parseModelSpec(modelsRaw?.['chat']);
    let surgeonProfiles: Partial<Record<TaskComplexity, WorkspaceModelSpec>> | undefined;
    if (modelsRaw && isObj(modelsRaw['workerProfiles'])) {
      const profiles: Partial<Record<TaskComplexity, WorkspaceModelSpec>> = {};
      for (const tier of ['simple', 'standard', 'complex'] as const) {
        const spec = parseModelSpec(modelsRaw['workerProfiles'][tier]);
        if (spec) profiles[tier] = spec;
      }
      if (Object.keys(profiles).length > 0) surgeonProfiles = profiles;
    }
    return {
      ...(triage ? { triage } : {}),
      ...(consultation ? { consultation } : {}),
      ...(surgeonProfiles ? { surgeonProfiles } : {}),
      ...(validSurgeonModel ? { surgeonModel: validSurgeonModel } : {}),
    };
  } catch {
    return null;
  }
}

/** Resolves effective Consultation Chat model with precedence: session override > setting > crucible.config.json > default. */
export function resolveConsultationModel(params: {
  repoRoot: string;
  sessionModel?: string | undefined;
  settingModel?: string | undefined;
}): { model: string; source: 'session' | 'setting' | 'config' | 'default'; displayLabel: string } {
  const sessionModel = trimNonEmpty(params.sessionModel);
  if (sessionModel && sessionModel.toLowerCase() !== 'auto') {
    return { model: sessionModel, source: 'session', displayLabel: getModelDisplayLabel(sessionModel) };
  }
  const settingModel = trimNonEmpty(params.settingModel);
  if (settingModel && settingModel.toLowerCase() !== 'auto') {
    return { model: settingModel, source: 'setting', displayLabel: getModelDisplayLabel(settingModel) };
  }
  const cfgModel = readWorkspaceModelConfig(params.repoRoot)?.consultation?.model;
  if (cfgModel) {
    return { model: cfgModel, source: 'config', displayLabel: getModelDisplayLabel(cfgModel) };
  }
  return { model: DEFAULT_CONSULTATION_MODEL, source: 'default', displayLabel: getModelDisplayLabel(DEFAULT_CONSULTATION_MODEL) };
}

/** Resolves Chief Surgeon model for a complexity tier from `crucible.config.json` or recommended defaults. */
export function resolveComplexityModel(repoRoot: string, complexity: TaskComplexity): string {
  const cfg = readWorkspaceModelConfig(repoRoot);
  const configured = cfg?.surgeonProfiles?.[complexity]?.model;
  if (configured) return configured;
  return cfg?.surgeonModel ?? DEFAULT_CONSULTATION_MODEL;
}

/** Resolves triage/intake model with precedence: setting override > crucible.config.json > default. */
export function resolveTriageModel(repoRoot: string, settingOverride?: string): string {
  const override = trimNonEmpty(settingOverride);
  if (override && override.toLowerCase() !== 'auto') return override;
  return readWorkspaceModelConfig(repoRoot)?.triage?.model ?? DEFAULT_TRIAGE_MODEL;
}

export type ConsultationTurnTier = 'standard' | 'complex';

export interface ConsultationTurnAttachmentHint {
  path: string;
  isImage?: boolean | undefined;
  isVideo?: boolean | undefined;
}

export interface ConsultationTurnClassificationInput {
  userText: string;
  attachments?: readonly ConsultationTurnAttachmentHint[] | undefined;
  preflightSection?: string | undefined;
}

export interface ConsultationTurnClassification {
  tier: ConsultationTurnTier;
  score: number;
  reasons: string[];
}

export interface ResolvedConsultationTurnModel {
  model: string;
  baseModel: string;
  source: 'session' | 'setting' | 'config' | 'default';
  displayLabel: string;
  baseDisplayLabel: string;
  tier: ConsultationTurnTier;
  escalated: boolean;
  reasons: string[];
}

const ARCH_DESIGN_RE =
  /(?:アーキテクチャ|設計(?:方針|案|レビュー|見直し)|トレードオフ|リファクタ(?:リング)?(?:方針|計画)?|ロードマップ|フェーズ設計|マイグレーション|(?:仕様(?:書)?|スペック|\bspec\b)\s*(?:を|の)?\s*(?:作成|設計|分割|見直|起票|書いて|作って|ドラフト)|specs\/[a-z0-9._-]+\.md\s*(?:を|の)?\s*(?:作成|書いて|更新|分割)|\b(?:architect(?:ure|ural)?|design\s+(?:review|doc|plan|trade-?offs?)|trade-?offs?|refactor(?:ing)?\s+plan|migration\s+plan|roadmap|system\s+design|(?:author|draft|split)\s+(?:a\s+|the\s+)?spec)\b)/i;
const ROOT_CAUSE_DEBUG_RE =
  /(?:根本原因|原因(?:調査|究明|分析)|デッドロック|競合状態|レースコンディション|メモリリーク|セキュリティ(?:監査|脆弱性|レビュー)|回帰(?:調査|分析)|なぜ(?:落ち|失敗|壊れ|動か)|フレーキー|\b(?:root\s*cause|post-?mortem|deadlock|race\s+condition|memory\s+leak|security\s+(?:audit|review|vuln(?:erability)?)|regression\s+(?:analysis|investigation)|stack\s*trace|debug\s+why|flaky)\b)/i;
const PROBLEM_SOLVING_RE =
  /(?:本質的(?:な|に)|対策(?:を|案|方針|方法|し|考|検討|は)|再発防止|改善(?:を|案|方針|方法|したい|して|する|策|点)|(?:不具合|バグ|障害)(?:の|を|が|対策|原因|修正|調査|直)|(?:うまく|正しく)(?:いか|動か|機能し)ない|(?:仕組み|構造|責務(?:境界|分離)?|運用|プロンプト(?:設計)?)(?:を|の)?(?:見直|整理|設計|改善|検討|変え|再構築|考え)|(?:なぜ|どうして)(?:毎回|いつも|こうなる|起き|発生|ズレ|ずれる|効かない|出ない)|どう(?:対策|改善|解決|直すべき|設計すべき)|\b(?:structural\s+(?:fix|solution|change|improvement)|systemic\s+(?:fix|issue|problem)|prevent\s+recurrence|fundamental(?:ly)?\s+(?:fix|solve|improve|rethink)|how\s+(?:should\s+we|can\s+we|to)\s+(?:fix|improve|prevent|redesign|restructure)|rethink\s+(?:the\s+)?(?:design|mechanism|architecture|approach|workflow)|(?:doesn'?t|does\s+not|won'?t)\s+work\s+properly)\b)/i;
const CODE_OR_LOG_RE =
  /\bat\s+\S+\s+\([^)]+:\d+:\d+\)|\b(?:TypeError|ReferenceError|SyntaxError|AssertionError|UnhandledPromiseRejection)\b|\bFAIL\s+\S+\.test\./;
const BULLET_LINE_RE = /^\s*(?:・\s*|(?:[-*•]|\d+[.)])\s+)\S/;
const FAILING_TRIAL_RE = /\[\s*failing-trial\s*\]/i;

// Keep symptom reports such as 機能しない and requests adjacent to a prohibition.
const EXCLUDED_JA = /(?:禁止(?!事項)|不要|対象外|行わ(?:ない|ず|なくて)|(?:実施|変更|リファクタリング|設計|調査|分析)(?:は|を)?(?:しない|せず)|しないで)/;
const EXCLUDED_EN = /\b(?:do not|don't|avoid|without|must not|no)\s+(?:unrelated\s+)?(?:refactor|architectur|design|migration|rewrit|chang|edit|modify|touch|draft)/i;
function requestedWork(text: string): string {
  return text.split(/(?:[\r\n。！？；;、]|[.!?]\s+|\bbut\b|ただし|一方で|(?<=せず|行わず|しないで))/i)
    .filter(clause => !EXCLUDED_JA.test(clause) && !EXCLUDED_EN.test(clause))
    .join('\n');
}

/** Classifies a Consultation Chat turn into `standard` or `complex` using deterministic zero-LLM heuristics. */
export function classifyConsultationTurnComplexity(input: ConsultationTurnClassificationInput): ConsultationTurnClassification {
  const trimmed = (input.userText ?? '').trim();
  const attachments = input.attachments ?? [];
  const reasons: string[] = [];
  let score = 0;

  const work = requestedWork(trimmed);
  if (ARCH_DESIGN_RE.test(work)) {
    score += 2;
    reasons.push('architecture-design');
  }
  if (ROOT_CAUSE_DEBUG_RE.test(work)) {
    score += 2;
    reasons.push('root-cause-debug');
  }
  if (PROBLEM_SOLVING_RE.test(work)) {
    score += 2;
    reasons.push('problem-solving-improvement');
  }
  const distinctPaths = new Set<string>();
  const pathMatches = work.matchAll(
    /(?:^|[\s`('"\[])((?:src|vscode-extension|tests|scripts|docs|specs)\/[A-Za-z0-9._/-]+\.[A-Za-z0-9]+|crucible\.config\.json|package\.json|tsconfig(?:\.[A-Za-z0-9_-]+)?\.json)(?=$|[\s`)'"\],.:;])/g,
  );
  for (const m of pathMatches) {
    if (m[1]) distinctPaths.add(m[1]);
  }
  if (distinctPaths.size >= 3) {
    score += 2;
    reasons.push('multi-file-scope');
  }
  const hasMultiAttachments = attachments.length >= 2 || attachments.some((a) => a.isVideo === true);
  if (hasMultiAttachments) {
    score += 2;
    reasons.push('multi-attachments');
  }
  // Length and list formatting are correlated. Together they are one weak signal.
  const lines = trimmed.split(/\r?\n/);
  const nonEmptyLineCount = lines.filter((l) => l.trim().length > 0).length;
  if (trimmed.length >= 180 || nonEmptyLineCount >= 5) {
    score += 1;
    reasons.push(trimmed.length >= 400 ? 'long-prompt' : 'medium-prompt');
  } else if (lines.filter((l) => BULLET_LINE_RE.test(l)).length >= 3) {
    score += 1;
    reasons.push('multi-bullet-request');
  }
  if (trimmed.includes('```') || CODE_OR_LOG_RE.test(trimmed)) {
    score += 1;
    reasons.push('code-or-log-block');
  }
  if (!hasMultiAttachments && attachments.length === 1) {
    score += 1;
    reasons.push('single-attachment');
  }
  if (FAILING_TRIAL_RE.test(input.preflightSection ?? '')) {
    score += 1;
    reasons.push('preflight-failing-trial');
  }

  return { tier: score >= 2 ? 'complex' : 'standard', score, reasons };
}

/** Promotes a known `low` or `medium` preset variant ID to its family's highest-effort variant ID, or returns `null`. */
export function resolveEscalatedConsultationModel(baseModel: string): string | null {
  const lower = baseModel.trim().toLowerCase();
  if (!lower) return null;
  for (const preset of CONSULTATION_MODEL_PRESETS) {
    const variants = preset.variants;
    if (!variants || variants.length === 0) continue;
    const matched = variants.find((v) => v.id.toLowerCase() === lower);
    if (!matched) continue;
    if (matched.effort !== 'low' && matched.effort !== 'medium') return null;
    const top = variants[variants.length - 1];
    if (!top || top.id === matched.id) return null;
    return top.id;
  }
  return null;
}

/** Resolves the effective Consultation Chat model for a single turn, escalating eligible `auto` turns when complex. */
export function resolveConsultationTurnModel(params: {
  repoRoot: string;
  sessionModel?: string | undefined;
  settingModel?: string | undefined;
  autoEscalate?: boolean | undefined;
  userText: string;
  attachments?: readonly ConsultationTurnAttachmentHint[] | undefined;
  preflightSection?: string | undefined;
}): ResolvedConsultationTurnModel {
  const base = resolveConsultationModel({
    repoRoot: params.repoRoot,
    sessionModel: params.sessionModel,
    settingModel: params.settingModel,
  });
  const classification = classifyConsultationTurnComplexity({
    userText: params.userText,
    attachments: params.attachments,
    preflightSection: params.preflightSection,
  });
  const eligible =
    params.autoEscalate === true &&
    (base.source === 'config' || base.source === 'default') &&
    classification.tier === 'complex';
  const target = eligible ? resolveEscalatedConsultationModel(base.model) : null;
  if (target) {
    return {
      model: target,
      baseModel: base.model,
      source: base.source,
      displayLabel: getModelDisplayLabel(target),
      baseDisplayLabel: base.displayLabel,
      tier: 'complex',
      escalated: true,
      reasons: classification.reasons,
    };
  }
  return {
    model: base.model,
    baseModel: base.model,
    source: base.source,
    displayLabel: base.displayLabel,
    baseDisplayLabel: base.displayLabel,
    tier: classification.tier,
    escalated: false,
    reasons: classification.reasons,
  };
}
