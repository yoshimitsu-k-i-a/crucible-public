import * as fs from 'node:fs';
import * as path from 'node:path';
import { assertSafeSlug, isPlainObject, normalizeWinPath } from '../../config.js';
import { computeSpanUsage, finishExecutionSpanSafe, startExecutionSpanSafe } from '../../observability/telemetry/execution-telemetry.js';
import { invokeAgyReadOnlyJson } from '../runners/agy-runner.js';
import { invokeCodexReadOnlyJson } from '../runners/codex-runner.js';
import { writeFileAtomic } from '../../infrastructure/database/state-snapshot.js';
import type { CrucibleConfig, ModelSpecConfig, RunnerSuccess, TokenUsage } from '../../types.js';
import { recordUsageEntry } from '../../observability/cost/usage-cost.js';

export const DEFAULT_SCOUT_TIMEOUT_MS = 180_000;
export const DEFAULT_SCOUT_MODEL: ModelSpecConfig = {
  provider: 'agy',
  model: 'gemini-4-neon-low',
  effort: 'low',
};
export const MAX_SCOUT_BRIEF_CHARS = 6_000;

export interface ScoutTargetFile {
  path: string;
  action: 'create' | 'edit' | 'read-only';
  reason: string;
  focus?: string;
}

export interface ScoutDiagnosticContext {
  reason: string;
  reviewFeedback?: string;
  verificationFailure?: string;
  attemptNumber?: number;
}

export interface ScoutBriefOutput {
  summary: string;
  targetFiles: ScoutTargetFile[];
  conventions: string[];
  implementationPlan: string[];
  testPlan: string[];
  risks: string[];
}

export interface ScoutRequest {
  cwd: string;
  model: string;
  effort: string;
  prompt: string;
  jsonSchema: Record<string, unknown>;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
}

export type ScoutFn = (req: ScoutRequest) => Promise<RunnerSuccess>;

const scoutSchema = (withFocus: boolean): Record<string, unknown> => ({
  type: 'object',
  additionalProperties: false,
  properties: {
    summary: {
      type: 'string',
      description: 'Concise 1-3 sentence summary of what needs to be built and how it fits the repo.',
    },
    targetFiles: {
      type: 'array',
      description: 'Minimal ordered list of files to create, edit, or reference.',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string' },
          action: { type: 'string', enum: ['create', 'edit', 'read-only'] },
          reason: { type: 'string' },
          ...(withFocus ? { focus: {
            type: 'string',
            description: 'Observed qualified symbol, inclusive N-M, test:N for a JS/TS test call, file for a whole file, or empty if unknown.',
          } } : {}),
        },
        required: ['path', 'action', 'reason', ...(withFocus ? ['focus'] : [])],
      },
    },
    conventions: {
      type: 'array',
      items: { type: 'string' },
      description: 'Relevant repository conventions, strict TS settings, or helper reuse notes.',
    },
    implementationPlan: {
      type: 'array',
      items: { type: 'string' },
      description: 'Ordered concrete implementation steps referencing exact target files/symbols.',
    },
    testPlan: {
      type: 'array',
      items: { type: 'string' },
      description: 'Focused unit/integration tests and fast verification command(s).',
    },
    risks: {
      type: 'array',
      items: { type: 'string' },
      description: 'Key edge cases, constraints, or pitfalls to avoid.',
    },
  },
  required: ['summary', 'targetFiles', 'conventions', 'implementationPlan', 'testPlan', 'risks'],
});

export const SCOUT_JSON_SCHEMA = scoutSchema(false);

/** Only the pack builder receives this projection. Never persist it as the WorkOrder. */
export function scoutContextSpec(spec: string, files: readonly ScoutTargetFile[]): string {
  if (/^## Context Focus\s*$/m.test(spec) || !files.some(f => f.action === 'edit')) return spec;
  const rows: string[] = [];
  for (const { path: p, action, focus } of files) {
    if (action === 'create' || (action === 'read-only' && !focus)) continue;
    if (!focus || !/^(?:[\w$.]+|\d+-\d+|test:\d+)$/.test(focus) ||
        !/^[\p{L}\p{N}_.@+ /-]+$/u.test(p) || p.split('/').some(s => !s || s === '.' || s === '..')) return spec;
    rows.push(`- \`${p}\`${focus === 'file' ? '' : ' | ' + focus}`);
  }
  return [spec, '', '## Context Focus', ...rows].join('\n');
}

export const getForgeScoutRelPath = (slug: string): string =>
  `.crucible-runtime/forge-logs/${assertSafeSlug(slug)}-scout.md`;

function strArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((v): v is string => typeof v === 'string')
    .map((v) => v.trim())
    .filter(Boolean);
}

export function parseScoutBriefOutput(raw: unknown): ScoutBriefOutput {
  if (!isPlainObject(raw)) throw new Error('Scout output must be a JSON object.');
  const summary = typeof raw['summary'] === 'string' ? raw['summary'].trim() : '';
  if (!summary) throw new Error('Scout output requires a non-empty summary.');
  const rawFiles = Array.isArray(raw['targetFiles']) ? raw['targetFiles'] : [];
  const targetFiles: ScoutTargetFile[] = [];
  for (const item of rawFiles) {
    if (!isPlainObject(item)) continue;
    const filePath = typeof item['path'] === 'string' ? item['path'].trim().replace(/\\/g, '/') : '';
    const actionRaw = typeof item['action'] === 'string' ? item['action'].trim() : 'read-only';
    const action: ScoutTargetFile['action'] =
      actionRaw === 'create' || actionRaw === 'edit' || actionRaw === 'read-only' ? actionRaw : 'read-only';
    const reason = typeof item['reason'] === 'string' ? item['reason'].trim() : '';
    if (!filePath) continue;
    const focus = typeof item['focus'] === 'string' ? item['focus'].trim() : '';
    targetFiles.push({ path: filePath, action, reason, ...(focus ? { focus } : {}) });
  }
  return {
    summary,
    targetFiles,
    conventions: strArray(raw['conventions']),
    implementationPlan: strArray(raw['implementationPlan']),
    testPlan: strArray(raw['testPlan']),
    risks: strArray(raw['risks']),
  };
}

export function formatScoutBriefMarkdown(
  brief: ScoutBriefOutput,
  maxChars = MAX_SCOUT_BRIEF_CHARS,
  opts?: { isDiagnostic?: boolean },
): string {
  const isDiagnostic = opts?.isDiagnostic === true;
  const lines: string[] = [
    isDiagnostic
      ? '## Diagnostic Investigation Brief (Scout — Zero-Bias Root-Cause Analysis)'
      : '## Investigation Brief (Scout)',
    isDiagnostic
      ? '> Read-only Scout independently diagnosed the repeated failure/review rejection from a fresh context. Follow this root-cause recovery plan instead of repeating earlier assumptions.'
      : '> Read-only Scout already explored this repository for you. Skip broad re-exploration and proceed straight to implementing the exact target files below.',
    '',
    '### Summary',
    brief.summary,
  ];
  if (brief.targetFiles.length > 0) {
    lines.push('', '### Target Files');
    for (const f of brief.targetFiles) {
      lines.push(`- [${f.action}] \`${f.path}\`${f.reason ? ` — ${f.reason}` : ''}`);
    }
  }
  if (brief.conventions.length > 0) {
    lines.push('', '### Conventions');
    for (const c of brief.conventions) lines.push(`- ${c}`);
  }
  if (brief.implementationPlan.length > 0) {
    lines.push('', '### Implementation Plan');
    brief.implementationPlan.forEach((step, idx) => lines.push(`${idx + 1}. ${step}`));
  }
  if (brief.testPlan.length > 0) {
    lines.push('', '### Test Plan');
    for (const t of brief.testPlan) lines.push(`- ${t}`);
  }
  if (brief.risks.length > 0) {
    lines.push('', '### Edge Cases & Risks');
    for (const r of brief.risks) lines.push(`- ${r}`);
  }
  const md = lines.join('\n');
  return md.length <= maxChars ? md : `${md.slice(0, Math.max(0, maxChars - 24)).trimEnd()}\n\n...(truncated)`;
}

export function resolveScoutModel(config: CrucibleConfig): ModelSpecConfig {
  const pick = config.models?.scout ?? config.models?.quick ?? DEFAULT_SCOUT_MODEL;
  return {
    provider: pick.provider,
    model: pick.model,
    effort: pick.effort,
    ...(pick.timeoutMs !== undefined ? { timeoutMs: pick.timeoutMs } : {}),
  };
}

export function buildScoutPrompt(params: {
  specRelPath: string;
  specContent: string;
  diagnosticContext?: ScoutDiagnosticContext;
}): string {
  const diag = params.diagnosticContext;
  if (!diag) {
    return [
      'You are Crucible\'s strictly READ-ONLY Scout investigator.',
      'Do NOT create, modify, or delete any files, and do NOT run tests or builds.',
      'Inspect ONLY the minimal repository files needed to produce a crisp, actionable implementation brief for the Worker.',
      'Prefer reusing existing conventions and helpers. Keep your response compact and strictly grounded in files you actually observed.',
      '',
      `## Specification (${params.specRelPath})`,
      params.specContent.trim(),
    ].join('\n');
  }
  const attemptNote = diag.attemptNumber !== undefined ? ` (attempt #${diag.attemptNumber})` : '';
  const failureSections: string[] = [];
  if (diag.reviewFeedback?.trim()) {
    failureSections.push('### Review Findings', diag.reviewFeedback.trim().slice(0, 4_000));
  }
  if (diag.verificationFailure?.trim()) {
    failureSections.push('### Verification Failure', diag.verificationFailure.trim().slice(0, 3_000));
  }
  return [
    'You are Crucible\'s strictly READ-ONLY Scout investigator performing a ZERO-BIAS ROOT-CAUSE DIAGNOSIS.',
    'Do NOT create, modify, or delete any files, and do NOT run tests or builds.',
    `This task has failed/been rejected repeatedly${attemptNote}: ${diag.reason}. Previous Surgeon assumptions may be flawed.`,
    'Inspect `git diff`, current worktree files, and surrounding callers/tests objectively to pinpoint the true root cause and produce a clean recovery plan in the required JSON schema (`summary`, `targetFiles`, `conventions`, `implementationPlan`, `testPlan`, `risks`).',
    'Prefer minimal, structural fixes that resolve the underlying cause without weakening tests or exceeding Target Scope.',
    '',
    ...(failureSections.length > 0 ? ['## Failure & Review Findings to Diagnose', ...failureSections, ''] : []),
    `## Specification (${params.specRelPath})`,
    params.specContent.trim(),
  ].join('\n');
}

export interface RunForgeScoutResult {
  brief: ScoutBriefOutput;
  markdown: string;
  briefRelPath: string;
  durationMs: number;
  allCreateOnly: boolean;
  observedModel: string;
  usage?: TokenUsage;
}

/** Executes a read-only Scout pass to separate investigation from Worker implementation edits. */
export async function runForgeScout(params: {
  repoRoot: string;
  worktreePath: string;
  slug: string;
  feature: string;
  specRelPath: string;
  specContent: string;
  config: CrucibleConfig;
  timeoutMs?: number;
  scoutFn?: ScoutFn;
  diagnosticContext?: ScoutDiagnosticContext;
  env?: NodeJS.ProcessEnv;
}): Promise<RunForgeScoutResult> {
  const root = normalizeWinPath(params.repoRoot);
  const wt = normalizeWinPath(params.worktreePath);
  const env = params.env ?? process.env;
  const modelSpec = resolveScoutModel(params.config);
  const timeoutMs = params.timeoutMs ?? modelSpec.timeoutMs ?? params.config.run?.scout?.timeoutMs ?? DEFAULT_SCOUT_TIMEOUT_MS;
  const defaultRunner: ScoutFn = async (req) => {
    if (modelSpec.provider === 'codex') {
      return invokeCodexReadOnlyJson({
        cwd: req.cwd,
        model: req.model,
        effort: req.effort,
        prompt: req.prompt,
        jsonSchema: req.jsonSchema,
        timeoutMs: req.timeoutMs,
        ...(req.env ? { env: req.env } : {}),
      });
    }
    if (modelSpec.provider === 'claude') {
      throw new Error(
        'Provider "claude" does not support read-only repository inspection; configure models.scout with provider "agy" or "codex".',
      );
    }
    return invokeAgyReadOnlyJson(req);
  };
  const runner: ScoutFn = params.scoutFn ?? defaultRunner;
  const withFocus = params.specRelPath === `.crucible-runtime/work-orders/${params.slug}.md` &&
    !/^## Context Focus\s*$/m.test(params.specContent);
  const prompt = buildScoutPrompt({
    specRelPath: params.specRelPath,
    specContent: params.specContent,
    ...(params.diagnosticContext ? { diagnosticContext: params.diagnosticContext } : {}),
  }) + (withFocus ? '\nFor each targetFiles entry, set focus from observed code. Use a qualified symbol, inclusive line range N-M, test:N at the opening line of an it/test call, or file for a whole file. Include relevant tests as read-only. Use an empty string for new files or uncertain selectors. Never guess.' : '');

  const spanId = startExecutionSpanSafe(root, {
    workOrderId: params.slug,
    actor: 'R',
    stage: 'scout',
    model: modelSpec.model,
    detailSummary: params.diagnosticContext
      ? `diagnostic-scout (${params.specRelPath})`
      : `scout (${params.specRelPath})`,
  });
  const t0 = Date.now();
  try {
    const res = await runner({
      cwd: wt,
      model: modelSpec.model,
      effort: modelSpec.effort,
      prompt,
      jsonSchema: withFocus ? scoutSchema(true) : SCOUT_JSON_SCHEMA,
      timeoutMs,
      env,
    });
    const durationMs = Math.max(0, Date.now() - t0);
    const brief = parseScoutBriefOutput(res.parsedJson);
    const markdown = formatScoutBriefMarkdown(brief, MAX_SCOUT_BRIEF_CHARS, {
      isDiagnostic: Boolean(params.diagnosticContext),
    });
    const briefRelPath = getForgeScoutRelPath(params.slug);
    try {
      writeFileAtomic(path.join(root, briefRelPath), `${markdown}\n`);
    } catch { /* fail-safe artifact persist */ }
    const observedModel = res.observedModel ?? modelSpec.model;
    const metrics = computeSpanUsage(observedModel, res.usage, params.config);
    finishExecutionSpanSafe(root, spanId, {
      status: 'PASSED',
      durationMs,
      inputTokens: metrics.inputTokens,
      cachedTokens: metrics.cachedTokens,
      outputTokens: metrics.outputTokens,
      costJpy: metrics.costJpy,
      model: observedModel,
      detailSummary: `files=${brief.targetFiles.length}`,
    });
    if (res.usage) {
      try {
        recordUsageEntry(root, {
          slug: params.slug,
          feature: params.feature,
          role: 'quick',
          provider: modelSpec.provider,
          model: observedModel,
          rework: false,
          usage: res.usage,
          durationMs,
          env,
        }, params.config);
      } catch { /* fail-safe usage record */ }
    }
    const allCreateOnly = brief.targetFiles.some((f) => f.action === 'create') && brief.targetFiles.every((f) => f.action === 'create' || f.action === 'read-only');
    return {
      brief,
      markdown,
      briefRelPath,
      durationMs,
      allCreateOnly,
      observedModel,
      ...(res.usage ? { usage: res.usage } : {}),
    };
  } catch (err: unknown) {
    const durationMs = Math.max(0, Date.now() - t0);
    const msg = err instanceof Error ? err.message : String(err);
    const errRec = err && typeof err === 'object' ? (err as { usage?: TokenUsage; observedModel?: unknown }) : undefined;
    const errObservedModel = typeof errRec?.observedModel === 'string' && errRec.observedModel.trim()
      ? errRec.observedModel.trim()
      : undefined;
    const failedModel = errObservedModel ?? modelSpec.model;
    const failMetrics = computeSpanUsage(failedModel, errRec?.usage, params.config);
    finishExecutionSpanSafe(root, spanId, {
      status: 'FAILED',
      durationMs,
      inputTokens: failMetrics.inputTokens,
      cachedTokens: failMetrics.cachedTokens,
      outputTokens: failMetrics.outputTokens,
      costJpy: failMetrics.costJpy,
      model: failedModel,
      detailSummary: msg.replace(/[\r\n]+/g, ' ').slice(0, 240),
    });
    throw err;
  }
}
