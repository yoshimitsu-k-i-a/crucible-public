import { getDefaultEvaluators, isPlainObject } from '../../config.js';
import { computeSpanUsage, finishExecutionSpanSafe, startExecutionSpanSafe } from '../../observability/telemetry/execution-telemetry.js';
import { sanitizeTextForOrchestrator } from '../../governance/protocol/payload-filter.js';
import { invokeAgyReadOnlyJson } from '../../execution/runners/agy-runner.js';
import { invokeCodexReadOnlyJson } from '../../execution/runners/codex-runner.js';
import { VisualEvaluationUnavailableError, withTempDir } from '../../execution/runners/process-runner.js';
export { VisualEvaluationUnavailableError } from '../../execution/runners/process-runner.js';
import {
  resolveOwnedSessionAttachments,
  stageVisualAttachmentsInDir,
  type LogicalAttachmentRef,
} from '../../intelligence/context/session-attachments.js';
import type {
  CrucibleConfig,
  ModelSpecConfig,
  ProviderKind,
  RunnerSuccess,
  StagedVisualAttachment,
} from '../../types.js';
import * as path from 'node:path';

export function isImageCapableProvider(provider: ProviderKind): boolean {
  return provider === 'agy' || provider === 'codex';
}

export function resolveInspectorModelSpec(config: CrucibleConfig): ModelSpecConfig {
  if (config.models?.inspector) return config.models.inspector;
  if (config.e2e?.evaluator) return config.e2e.evaluator;
  if (config.models?.quick) return config.models.quick;
  if (config.models?.chat) return config.models.chat;
  const firstDefault = getDefaultEvaluators(config.evaluators)[0];
  if (firstDefault) {
    return {
      provider: firstDefault.provider,
      model: firstDefault.model,
      effort: firstDefault.effort,
      timeoutMs: config.evaluatorTimeoutMs,
    };
  }
  return config.worker;
}

export const VISUAL_INSPECT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    summary: { type: 'string' },
    images: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          attachmentId: { type: 'string' },
          visualTraits: { type: 'array', items: { type: 'string' } },
          uiElements: { type: 'array', items: { type: 'string' } },
          summary: { type: 'string' },
        },
        required: ['attachmentId', 'visualTraits', 'uiElements', 'summary'],
      },
    },
    differences: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          fromAttachmentId: { type: 'string' },
          toAttachmentId: { type: 'string' },
          summary: { type: 'string' },
          details: { type: 'array', items: { type: 'string' } },
        },
        required: ['fromAttachmentId', 'toAttachmentId', 'summary', 'details'],
      },
    },
  },
  required: ['summary', 'images', 'differences'],
};

export interface VisualImageDescription {
  attachmentId: string;
  visualTraits: string[];
  uiElements: string[];
  summary: string;
}

export interface VisualDifferenceSummary {
  fromAttachmentId: string;
  toAttachmentId: string;
  summary: string;
  details: string[];
}

export interface VisualInspectionResult {
  status: 'ok' | 'unavailable';
  available: boolean;
  reason?: string;
  inspectedAttachments: LogicalAttachmentRef[];
  summary: string;
  images: VisualImageDescription[];
  differences: VisualDifferenceSummary[];
}

export interface VisualInspectorRunnerRequest {
  provider: ProviderKind;
  model: string;
  effort: string;
  stagingDir: string;
  prompt: string;
  jsonSchema: Record<string, unknown>;
  stagedAttachments: readonly StagedVisualAttachment[];
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
}

export interface VisualInspectorDeps {
  inspectorRunner?: (req: VisualInspectorRunnerRequest) => Promise<RunnerSuccess>;
  agyReadOnly?: typeof invokeAgyReadOnlyJson;
  codexReadOnly?: typeof invokeCodexReadOnlyJson;
  supportsImages?: boolean;
  withTempDirImpl?: typeof withTempDir;
}

const FILE_URI_PATH_RE = /file:\/\/\/?[^\s)'"`,;]+/gi;
const UNC_PATH_RE = /\\\\[^\s\\)'"`,;]+\\[^\s)'"`,;]+/g;
const WIN_DRIVE_PATH_RE = /[A-Za-z]:[\\/][^\s)'"`,;]+/g;
const POSIX_ABS_PATH_RE = /(?:^|(?<=[\s`("':=]))\/(?:Users|home|tmp|var|opt|etc|mnt|Volumes|private|root|workspace|app)\/[^\s)'"`,;]+/gi;
const REPO_REL_PATH_RE = /(?:^|(?<=[\s`("':=]))(?:\.{1,2}[\\/])?(?:\.crucible-runtime|src|tests|scripts|vscode-extension|docs|specs|media|assets|evidence|evidences|attachments)[\\/][^\s)'"`,;]+/gi;
const FILE_WITH_EXT_RE = /(?<![A-Za-z0-9_/-])(?!att_[a-f0-9]+)[A-Za-z0-9_.-]+\.(?:png|jpe?g|webp|gif|bmp|avif|svgz?|ts|tsx|js|jsx|mjs|cjs|json|md|css|scss|html?|ya?ml|toml|sql|py|cs)\b/gi;
const BACKTICK_CALL_RE = /`[A-Za-z_][A-Za-z0-9_.$]*\([^`]*\)`/g;
const IMPORT_LINE_RE = /^\s*(?:import|export)\s+[^;\n]+(?:;|$)/gm;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Strips physical/staging/temp paths (POSIX, Windows `/` and `\`, UNC, `file://`),
 * file names with extensions, code fences, stack traces, and internal code/symbol syntax
 * from R's verbalization output while preserving `att_*` IDs and MIME types.
 */
export function sanitizeVisualSummaryForOrchestrator(
  text: string,
  redactPaths: readonly string[] = [],
): string {
  let out = String(text ?? '');

  // Redact explicit paths (both / and \ forms and basenames of non-att staged names).
  const expanded = new Set<string>();
  for (const p of redactPaths) {
    const trimmed = p.trim();
    if (!trimmed) continue;
    expanded.add(trimmed);
    expanded.add(trimmed.replace(/\\/g, '/'));
    expanded.add(trimmed.replace(/\//g, '\\'));
    const base = path.posix.basename(trimmed.replace(/\\/g, '/'));
    if (base && base.includes('.') && !/^att_[a-f0-9]+/i.test(base)) {
      expanded.add(base);
    }
  }
  const sorted = [...expanded].sort((a, b) => b.length - a.length);
  for (const target of sorted) {
    out = out.replace(new RegExp(escapeRegExp(target), 'gi'), '[path-omitted]');
  }

  out = sanitizeTextForOrchestrator(out);
  out = out.replace(IMPORT_LINE_RE, '[symbol-omitted]');
  out = out.replace(BACKTICK_CALL_RE, '[symbol-omitted]');
  out = out.replace(FILE_URI_PATH_RE, '[path-omitted]');
  out = out.replace(UNC_PATH_RE, '[path-omitted]');
  out = out.replace(WIN_DRIVE_PATH_RE, '[path-omitted]');
  out = out.replace(POSIX_ABS_PATH_RE, '[path-omitted]');
  out = out.replace(REPO_REL_PATH_RE, '[path-omitted]');
  out = out.replace(FILE_WITH_EXT_RE, '[file-omitted]');
  out = out.replace(/(?:\[path-omitted\]\s*){2,}/g, '[path-omitted] ');
  return out.replace(/[ \t]{2,}/g, ' ').trim();
}

function buildVisualInspectPrompt(params: {
  provider: ProviderKind;
  staged: readonly StagedVisualAttachment[];
  question?: string;
  compare: boolean;
}): string {
  const lines: string[] = [
    'You are the read-only, implementation-blind Visual Inspector (R) for Crucible.',
    'Inspect ONLY the staged raster images listed below and return a strictly JSON visual verbalization.',
    'Strict Blindness Rules:',
    '- NEVER output file paths, directory names, temporary paths, filenames, file extensions, source code, internal symbol names, or function signatures.',
    '- Refer to images EXCLUSIVELY by their logical `attachmentId` (e.g. `att_...`).',
    '- Describe observable visual traits (layout, hierarchy, spacing, color/contrast, typography, alignment, states, artifacts/clipping) and visible UI elements.',
  ];
  if (params.compare || params.staged.length > 1) {
    lines.push('- Compare the images in order and document concrete visual differences between referenced images in `differences`.');
  } else {
    lines.push('- Set `differences` to `[]` when only one image is inspected.');
  }
  if (params.provider === 'codex') {
    lines.push(`Codex \`-i\` attachment order: ${params.staged.map((s) => `#${s.order} = ${s.attachmentId} (${s.mediaType})`).join(', ')}.`);
  } else {
    lines.push('Inspect EVERY staged image file in the current directory before answering:');
    for (const s of params.staged) {
      lines.push(`- ${s.attachmentId} (${s.mediaType}, order #${s.order}): ${s.stagedRelPath}`);
    }
  }
  if (params.question?.trim()) {
    lines.push('', '## Visual Inspection Focus', params.question.trim());
  }
  return lines.join('\n');
}

function normalizeStringArray(raw: unknown, redactPaths: readonly string[]): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((v): v is string => typeof v === 'string')
    .map((v) => sanitizeVisualSummaryForOrchestrator(v, redactPaths))
    .filter(Boolean);
}

function parseAndSanitizeInspectionOutput(
  raw: unknown,
  allowedIds: ReadonlySet<string>,
  redactPaths: readonly string[],
): { summary: string; images: VisualImageDescription[]; differences: VisualDifferenceSummary[] } {
  if (!isPlainObject(raw)) {
    throw new Error('Visual inspector output must be a JSON object.');
  }
  const summary = sanitizeVisualSummaryForOrchestrator(
    typeof raw['summary'] === 'string' ? raw['summary'] : '',
    redactPaths,
  );
  if (!summary) {
    throw new Error('Visual inspector output requires a non-empty summary.');
  }

  const rawImages = Array.isArray(raw['images']) ? raw['images'] : [];
  const images: VisualImageDescription[] = [];
  for (const item of rawImages) {
    if (!isPlainObject(item)) continue;
    const attachmentId = typeof item['attachmentId'] === 'string' ? item['attachmentId'].trim() : '';
    if (!allowedIds.has(attachmentId)) continue;
    images.push({
      attachmentId,
      visualTraits: normalizeStringArray(item['visualTraits'], redactPaths),
      uiElements: normalizeStringArray(item['uiElements'], redactPaths),
      summary: sanitizeVisualSummaryForOrchestrator(
        typeof item['summary'] === 'string' ? item['summary'] : '',
        redactPaths,
      ),
    });
  }

  const rawDiffs = Array.isArray(raw['differences']) ? raw['differences'] : [];
  const differences: VisualDifferenceSummary[] = [];
  for (const item of rawDiffs) {
    if (!isPlainObject(item)) continue;
    const fromId = typeof item['fromAttachmentId'] === 'string' ? item['fromAttachmentId'].trim() : '';
    const toId = typeof item['toAttachmentId'] === 'string' ? item['toAttachmentId'].trim() : '';
    if (!allowedIds.has(fromId) || !allowedIds.has(toId)) continue;
    differences.push({
      fromAttachmentId: fromId,
      toAttachmentId: toId,
      summary: sanitizeVisualSummaryForOrchestrator(
        typeof item['summary'] === 'string' ? item['summary'] : '',
        redactPaths,
      ),
      details: normalizeStringArray(item['details'], redactPaths),
    });
  }

  return { summary, images, differences };
}

function isImageUnsupportedError(err: unknown): boolean {
  if (err instanceof VisualEvaluationUnavailableError) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /(?:cannot process images|does not support images|unsupported.*image|no vision|image input.*unavailable|prompt-only mode)/i.test(msg);
}

/**
 * Verifies session ownership, stages verified raster images into an isolated temp directory,
 * runs the read-only Inspector (R), and returns a sanitized implementation-blind verbal summary.
 */
export async function inspectSessionAttachments(
  repoRoot: string,
  params: {
    sessionId: string;
    attachmentIds: readonly string[];
    question?: string;
    compare?: boolean;
    config: CrucibleConfig;
    env?: NodeJS.ProcessEnv;
  },
  deps: VisualInspectorDeps = {},
): Promise<VisualInspectionResult> {
  // Always enforce strict session ownership & integrity BEFORE running or reporting capability.
  const owned = resolveOwnedSessionAttachments(repoRoot, {
    sessionId: params.sessionId,
    attachmentIds: params.attachmentIds,
  });
  const inspectedAttachments: LogicalAttachmentRef[] = owned.map((a) => ({
    attachmentId: a.id,
    mediaType: a.mediaType,
    order: a.orderIndex,
    sizeBytes: a.sizeBytes,
  }));

  const modelSpec = resolveInspectorModelSpec(params.config);
  const env = params.env ?? process.env;
  if (deps.supportsImages === false || !isImageCapableProvider(modelSpec.provider)) {
    const reason = `Visual inspection unavailable: backend provider "${modelSpec.provider}" cannot process image inputs.`;
    return {
      status: 'unavailable',
      available: false,
      reason,
      inspectedAttachments,
      summary: reason,
      images: [],
      differences: [],
    };
  }

  const runWithTemp = deps.withTempDirImpl ?? withTempDir;
  const redactBase = [
    repoRoot,
    ...owned.flatMap((a) => [a.physicalPath, a.absPath]),
  ];

  const inspectStart = Date.now();
  const detailLabel = `visual:${owned.map((a) => a.id).join(',')}`.slice(0, 120);
  const inspectSpanId = startExecutionSpanSafe(repoRoot, {
    workOrderId: 'repo-main',
    chatSessionId: params.sessionId,
    actor: 'R',
    stage: 'coord_inspect',
    model: modelSpec.model,
    detailSummary: detailLabel,
  });

  try {
    const { result, observedModel, usage } = await runWithTemp('crucible-coord-inspect-', async (stagingDir) => {
      const staged = stageVisualAttachmentsInDir(stagingDir, '', owned);
      const redactPaths = [
        ...redactBase,
        stagingDir,
        ...staged.flatMap((s) => [s.stagedPath, s.stagedRelPath]),
      ];
      const prompt = buildVisualInspectPrompt({
        provider: modelSpec.provider,
        staged,
        ...(params.question ? { question: params.question } : {}),
        compare: params.compare === true || staged.length > 1,
      });
      const timeoutMs = modelSpec.timeoutMs ?? params.config.evaluatorTimeoutMs;

      let runnerRes: RunnerSuccess;
      if (deps.inspectorRunner) {
        runnerRes = await deps.inspectorRunner({
          provider: modelSpec.provider,
          model: modelSpec.model,
          effort: modelSpec.effort,
          stagingDir,
          prompt,
          jsonSchema: VISUAL_INSPECT_JSON_SCHEMA,
          stagedAttachments: staged,
          timeoutMs,
          env,
        });
      } else if (modelSpec.provider === 'codex') {
        const codexFn = deps.codexReadOnly ?? invokeCodexReadOnlyJson;
        runnerRes = await codexFn({
          cwd: stagingDir,
          model: modelSpec.model,
          effort: modelSpec.effort,
          prompt,
          jsonSchema: VISUAL_INSPECT_JSON_SCHEMA,
          images: staged.map((s) => s.stagedPath),
          timeoutMs,
          env,
        });
      } else {
        const agyFn = deps.agyReadOnly ?? invokeAgyReadOnlyJson;
        runnerRes = await agyFn({
          cwd: stagingDir,
          model: modelSpec.model,
          effort: modelSpec.effort,
          prompt,
          jsonSchema: VISUAL_INSPECT_JSON_SCHEMA,
          allowCommands: false,
          timeoutMs,
          env,
        });
      }

      const allowedIds = new Set(owned.map((a) => a.id));
      const parsed = parseAndSanitizeInspectionOutput(runnerRes.parsedJson, allowedIds, redactPaths);
      return {
        result: {
          status: 'ok' as const,
          available: true,
          inspectedAttachments,
          summary: parsed.summary,
          images: parsed.images,
          differences: parsed.differences,
        },
        observedModel: runnerRes.observedModel,
        usage: runnerRes.usage,
      };
    });

    const finalModel = observedModel?.trim() || modelSpec.model;
    const spanMetrics = computeSpanUsage(finalModel, usage, params.config);
    finishExecutionSpanSafe(repoRoot, inspectSpanId, {
      status: 'PASSED',
      durationMs: Math.max(0, Date.now() - inspectStart),
      inputTokens: spanMetrics.inputTokens,
      cachedTokens: spanMetrics.cachedTokens,
      outputTokens: spanMetrics.outputTokens,
      costJpy: spanMetrics.costJpy,
      model: finalModel,
      detailSummary: detailLabel,
    });
    return result;
  } catch (err: unknown) {
    if (isImageUnsupportedError(err)) {
      const reason = sanitizeVisualSummaryForOrchestrator(
        err instanceof Error ? err.message : String(err),
        redactBase,
      ) || `Visual inspection unavailable: backend provider "${modelSpec.provider}" cannot process image inputs.`;
      finishExecutionSpanSafe(repoRoot, inspectSpanId, {
        status: 'FAILED',
        durationMs: Math.max(0, Date.now() - inspectStart),
        model: modelSpec.model,
        detailSummary: reason.slice(0, 140),
      });
      return {
        status: 'unavailable',
        available: false,
        reason,
        inspectedAttachments,
        summary: reason,
        images: [],
        differences: [],
      };
    }
    finishExecutionSpanSafe(repoRoot, inspectSpanId, {
      status: 'FAILED',
      durationMs: Math.max(0, Date.now() - inspectStart),
      model: modelSpec.model,
      detailSummary: sanitizeVisualSummaryForOrchestrator(
        err instanceof Error ? err.message : String(err),
        redactBase,
      ).slice(0, 140),
    });
    throw err;
  }
}
