import {
  DEFAULT_ADAPTIVE_TIMEOUT_CONFIG,
  isPlainObject,
  normalizeWinPath,
  resolveRoleModel,
  resolveSurgeonAdaptiveTimeoutConfig,
  type ResolvedSurgeonAdaptiveTimeoutConfig,
} from '../../config.js';
import { extractSemanticHandoff, type ExtractSemanticHandoffParams, type SemanticHandoffSummary } from './forge-handoff.js';
import { invokeAgyRunner } from '../runners/agy-runner.js';
import { invokeClaudeRunner } from '../runners/claude-runner.js';
import { invokeCodexRunner } from '../runners/codex-runner.js';
import { runChildProcess, type ProviderRunnerFn, type RunnerRegistry } from '../runners/process-runner.js';
import type {
  CrucibleConfig,
  ProviderKind,
  SoftTimeoutContext,
  SoftTimeoutDecision,
  SurgeonAdaptiveTimeoutConfig,
  TokenUsage,
} from '../../types.js';

export type DeterministicProbeVerdict = 'EXTEND' | 'STOP' | 'GRAY';
export type TimeoutProbeStage = 'deterministic' | 'gray-zone-llm' | 'gray-zone-disabled';

export interface TimeoutProbeSnapshot {
  elapsedMs: number;
  softTimeoutMs: number;
  hardTimeoutMs?: number;
  extensionCount: number;
  maxExtensions: number;
  silenceMs: number;
  silenceThresholdMs: number;
  dirtyFileCount: number;
  prevDirtyFileCount: number;
  diffStatLines: number;
  prevDiffStatLines: number;
  completedStepCount: number;
  prevCompletedStepCount: number;
  inProgressStepCount: number;
  isTestOrBuildRunning: boolean;
  recentTools: readonly string[];
  diffStatSummary?: string;
  dirtyFilesSample?: readonly string[];
  steps?: readonly string[];
  stdoutLength?: number;
  stderrLength?: number;
  lastActivity?: string;
}

export interface TimeoutProbeOutcome {
  stage: TimeoutProbeStage;
  deterministicVerdict: DeterministicProbeVerdict;
  decision: SoftTimeoutDecision;
  reason: string;
  snapshot: TimeoutProbeSnapshot;
  llmModel?: string;
  llmProvider?: ProviderKind;
  llmUsage?: TokenUsage;
  llmFallback?: boolean;
}

export const GRAY_ZONE_PROBE_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    decision: { type: 'string', enum: ['EXTEND', 'STOP'] },
    reason: { type: 'string' },
  },
  required: ['decision', 'reason'],
};

const DEFAULT_RUNNERS: RunnerRegistry = {
  agy: invokeAgyRunner,
  codex: invokeCodexRunner,
  claude: invokeClaudeRunner,
};

const GIT_PROBE_TIMEOUT_MS = 10_000;
const CONSECUTIVE_IDENTICAL_ERROR_THRESHOLD = 3;
const ERROR_TOOL_ENTRY_RE = /\(error\)|\[error\]|^(?:error|failed|tool_error)\b|:\s*(?:error|failed)\b|\b(?:error|failed)\s*[:(]/i;
const COMMAND_EXEC_TOOL_RE = /^(?:run_command|command_status|command_execution|bash|shell|exec(?:_command)?|terminal|powershell|cmd)$/i;
const TEST_OR_BUILD_CMD_RE = /\b(?:vitest|jest|mocha|pytest|cargo\s+test|go\s+test|dotnet\s+test|npm\s+(?:test|run\s+(?:test|build|typecheck|lint|verify))|pnpm\s+(?:test|build|typecheck)|yarn\s+(?:test|build|typecheck)|tsc\b|typecheck|verify|eslint|build)\b/i;

/** Parses `git diff --shortstat` output into total changed lines (insertions + deletions). */
export function parseGitShortstatLines(shortstat: string): number {
  if (!shortstat || !shortstat.trim()) return 0;
  const insMatch = /(\d+)\s+insertion(?:s)?\(\+\)/i.exec(shortstat);
  const delMatch = /(\d+)\s+deletion(?:s)?\(-\)/i.exec(shortstat);
  const ins = insMatch ? Number(insMatch[1]) : 0;
  const del = delMatch ? Number(delMatch[1]) : 0;
  return (Number.isFinite(ins) ? ins : 0) + (Number.isFinite(del) ? del : 0);
}

/** Counts completed and in-progress step lines extracted by `extractSemanticHandoff`. */
export function countSemanticSteps(steps?: readonly string[]): { completedStepCount: number; inProgressStepCount: number } {
  if (!steps || steps.length === 0) return { completedStepCount: 0, inProgressStepCount: 0 };
  let completedStepCount = 0;
  let inProgressStepCount = 0;
  for (const line of steps) {
    const match = /^\s*-\s*\[([^\]]+)\]/.exec(line);
    if (!match) continue;
    const status = match[1]!.trim().toLowerCase();
    if (status === 'done' || status === 'completed' || status === 'complete' || status === 'x') {
      completedStepCount += 1;
    } else if (status === 'in_progress' || status === 'in-progress' || status === 'running' || status === 'active') {
      inProgressStepCount += 1;
    }
  }
  return { completedStepCount, inProgressStepCount };
}

/** Returns true only when an active command execution tool is running a test, build, typecheck, lint, or verify command. */
export function isTestOrBuildToolCall(toolName: string, detail?: string): boolean {
  if (!COMMAND_EXEC_TOOL_RE.test(toolName.trim())) return false;
  if (!detail || !detail.trim()) return false;
  return TEST_OR_BUILD_CMD_RE.test(detail);
}

export function hasConsecutiveIdenticalErrors(recentTools: readonly string[], threshold = CONSECUTIVE_IDENTICAL_ERROR_THRESHOLD): boolean {
  if (recentTools.length < threshold) return false;
  let streak = 0;
  let prevErrorEntry = '';
  for (const raw of recentTools) {
    const entry = raw.trim();
    if (!entry || !ERROR_TOOL_ENTRY_RE.test(entry)) {
      streak = 0;
      prevErrorEntry = '';
      continue;
    }
    if (entry === prevErrorEntry) {
      streak += 1;
      if (streak >= threshold) return true;
    } else {
      streak = 1;
      prevErrorEntry = entry;
    }
  }
  return false;
}

function explainDeterministicProbe(snapshot: TimeoutProbeSnapshot): { verdict: DeterministicProbeVerdict; reason: string } {
  if (snapshot.maxExtensions > 0 && snapshot.extensionCount >= snapshot.maxExtensions) {
    return {
      verdict: 'STOP',
      reason: `extension limit reached (${snapshot.extensionCount}/${snapshot.maxExtensions})`,
    };
  }
  if (snapshot.silenceMs >= snapshot.silenceThresholdMs) {
    return {
      verdict: 'STOP',
      reason: `surgeon silent for ${snapshot.silenceMs}ms (>= ${snapshot.silenceThresholdMs}ms threshold)`,
    };
  }
  if (
    snapshot.dirtyFileCount === 0 &&
    snapshot.completedStepCount <= snapshot.prevCompletedStepCount &&
    snapshot.inProgressStepCount === 0 &&
    !snapshot.isTestOrBuildRunning
  ) {
    return {
      verdict: 'STOP',
      reason: 'zero dirty files with no completed/in-progress step progress and no test/build running',
    };
  }
  if (hasConsecutiveIdenticalErrors(snapshot.recentTools)) {
    return {
      verdict: 'STOP',
      reason: `detected >= ${CONSECUTIVE_IDENTICAL_ERROR_THRESHOLD} consecutive identical error tool entries`,
    };
  }

  const extendReasons: string[] = [];
  if (snapshot.dirtyFileCount > snapshot.prevDirtyFileCount) {
    extendReasons.push(`dirty files ${snapshot.prevDirtyFileCount}->${snapshot.dirtyFileCount}`);
  }
  if (snapshot.diffStatLines > snapshot.prevDiffStatLines) {
    extendReasons.push(`diff lines ${snapshot.prevDiffStatLines}->${snapshot.diffStatLines}`);
  }
  if (snapshot.completedStepCount > snapshot.prevCompletedStepCount) {
    extendReasons.push(`completed steps ${snapshot.prevCompletedStepCount}->${snapshot.completedStepCount}`);
  }
  if (snapshot.isTestOrBuildRunning) {
    extendReasons.push('test/build command active');
  }
  if (extendReasons.length > 0) {
    return {
      verdict: 'EXTEND',
      reason: `progress observed (${extendReasons.join(', ')})`,
    };
  }

  return {
    verdict: 'GRAY',
    reason: 'no new diff/step delta yet while tool activity remains recent',
  };
}

/** Stage 1 deterministic external progress probe (zero LLM cost). */
export function evaluateDeterministicProbe(snapshot: TimeoutProbeSnapshot): DeterministicProbeVerdict {
  return explainDeterministicProbe(snapshot).verdict;
}

function buildGrayZonePrompt(snapshot: TimeoutProbeSnapshot): string {
  const recentTail = snapshot.recentTools.slice(-8);
  const stepsTail = (snapshot.steps ?? []).slice(-10);
  return [
    'You are Crucible\'s read-only Adaptive Timeout Probe evaluating whether an active Forge Surgeon turn should be EXTENDED or STOPPED.',
    'Respond with JSON matching the schema: { "decision": "EXTEND" | "STOP", "reason": "<short explanation>" }.',
    'Choose EXTEND only if recent activity shows constructive investigation/editing/verification momentum. Choose STOP if the Surgeon appears stuck, looping, or stalled.',
    '',
    '## Probe Snapshot',
    `- Elapsed: ${snapshot.elapsedMs}ms (soft=${snapshot.softTimeoutMs}ms, extensions=${snapshot.extensionCount}/${snapshot.maxExtensions > 0 ? snapshot.maxExtensions : 'unlimited'})`,
    `- Silence since last tool event: ${snapshot.silenceMs}ms (threshold=${snapshot.silenceThresholdMs}ms)`,
    `- Dirty files: ${snapshot.dirtyFileCount} (previous=${snapshot.prevDirtyFileCount})`,
    `- Diff stat lines: ${snapshot.diffStatLines} (previous=${snapshot.prevDiffStatLines})`,
    `- Steps: completed=${snapshot.completedStepCount} (previous=${snapshot.prevCompletedStepCount}), inProgress=${snapshot.inProgressStepCount}`,
    `- Test/build active: ${snapshot.isTestOrBuildRunning}`,
    ...(snapshot.lastActivity ? [`- Last activity: ${snapshot.lastActivity}`] : []),
    ...(snapshot.diffStatSummary ? [`- Git shortstat: ${snapshot.diffStatSummary}`] : []),
    ...(snapshot.dirtyFilesSample?.length ? [`- Dirty sample: ${snapshot.dirtyFilesSample.slice(0, 10).join(', ')}`] : []),
    '',
    '## Recent Tool Activity',
    ...(recentTail.length > 0 ? recentTail.map((t) => `- ${t}`) : ['- (none)']),
    ...(stepsTail.length > 0 ? ['', '## Handoff Steps', ...stepsTail] : []),
  ].join('\n');
}

export interface EvaluateGrayZoneParams {
  config: CrucibleConfig;
  snapshot: TimeoutProbeSnapshot;
  llmTimeoutMs?: number;
  runnerFn?: ProviderRunnerFn;
  runners?: Partial<RunnerRegistry>;
  env?: NodeJS.ProcessEnv;
}

export interface GrayZoneLlmResult {
  decision: 'EXTEND' | 'STOP';
  reason: string;
  provider?: ProviderKind;
  model?: string;
  usage?: TokenUsage;
  fallback?: boolean;
}

/** Stage 2 lightweight read-only LLM probe for gray-zone cases only; fails safe to `'STOP'` on any error or timeout. */
export async function evaluateGrayZoneWithLlm(params: EvaluateGrayZoneParams): Promise<GrayZoneLlmResult> {
  const roleModel = resolveRoleModel(params.config, 'quick');
  const timeoutMs =
    typeof params.llmTimeoutMs === 'number' && Number.isInteger(params.llmTimeoutMs) && params.llmTimeoutMs >= 1
      ? params.llmTimeoutMs
      : (params.config.worker.adaptiveTimeout?.llmTimeoutMs ?? DEFAULT_ADAPTIVE_TIMEOUT_CONFIG.llmTimeoutMs);
  const runner: ProviderRunnerFn =
    params.runnerFn ?? params.runners?.[roleModel.provider] ?? DEFAULT_RUNNERS[roleModel.provider];
  const prompt = buildGrayZonePrompt(params.snapshot);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const runnerPromise = Promise.resolve().then(() =>
    runner({
      model: roleModel.model,
      effort: roleModel.effort,
      prompt,
      jsonSchema: GRAY_ZONE_PROBE_JSON_SCHEMA,
      timeoutMs,
      ...(params.env ? { env: params.env } : {}),
    }),
  );
  // Prevent late runner rejections after timeout race from surfacing as unhandledRejection.
  runnerPromise.catch(() => {});

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`gray-zone probe LLM timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref();
  });

  try {
    const res = await Promise.race([runnerPromise, timeoutPromise]);
    const parsed = res?.parsedJson;
    if (!isPlainObject(parsed)) {
      return {
        decision: 'STOP',
        reason: 'gray-zone LLM returned non-object JSON; failing safe to STOP',
        provider: roleModel.provider,
        model: res?.observedModel ?? roleModel.model,
        ...(res?.usage ? { usage: res.usage } : {}),
        fallback: true,
      };
    }
    const rawDecision = parsed['decision'];
    const rawReason = typeof parsed['reason'] === 'string' ? parsed['reason'].trim() : '';
    if ((rawDecision !== 'EXTEND' && rawDecision !== 'STOP') || !rawReason) {
      return {
        decision: 'STOP',
        reason: 'gray-zone LLM returned invalid decision payload; failing safe to STOP',
        provider: roleModel.provider,
        model: res.observedModel ?? roleModel.model,
        ...(res.usage ? { usage: res.usage } : {}),
        fallback: true,
      };
    }
    return {
      decision: rawDecision,
      reason: rawReason,
      provider: roleModel.provider,
      model: res.observedModel ?? roleModel.model,
      ...(res.usage ? { usage: res.usage } : {}),
      fallback: false,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      decision: 'STOP',
      reason: `gray-zone LLM error (${msg}); failing safe to STOP`,
      provider: roleModel.provider,
      model: roleModel.model,
      fallback: true,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface GitProgressSnapshot {
  dirtyFileCount: number;
  dirtyFilesSample: string[];
  diffStatLines: number;
  diffStatSummary: string;
}

async function defaultCollectGitProgress(worktreePath: string): Promise<GitProgressSnapshot> {
  const cwd = normalizeWinPath(worktreePath);
  let dirtyFiles: string[] = [];
  try {
    const statusRes = await runChildProcess({
      command: 'git',
      args: ['-c', 'core.quotepath=false', 'status', '--porcelain', '--untracked-files=all'],
      cwd,
      timeoutMs: GIT_PROBE_TIMEOUT_MS,
    });
    if (statusRes.exitCode === 0) {
      dirtyFiles = statusRes.stdout
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .map((line) => line.slice(3).trim().replace(/\\/g, '/'))
        .filter(Boolean);
    }
  } catch {
    /* fail-safe git status collection */
  }

  let diffStatSummary = '';
  let diffStatLines = 0;
  try {
    let diffRes = await runChildProcess({
      command: 'git',
      args: ['diff', 'HEAD', '--shortstat'],
      cwd,
      timeoutMs: GIT_PROBE_TIMEOUT_MS,
    });
    if (diffRes.exitCode !== 0) {
      diffRes = await runChildProcess({
        command: 'git',
        args: ['diff', '--shortstat'],
        cwd,
        timeoutMs: GIT_PROBE_TIMEOUT_MS,
      });
    }
    if (diffRes.exitCode === 0) {
      diffStatSummary = diffRes.stdout.trim();
      diffStatLines = parseGitShortstatLines(diffStatSummary);
    }
  } catch {
    /* fail-safe git diff shortstat collection */
  }

  return {
    dirtyFileCount: dirtyFiles.length,
    dirtyFilesSample: dirtyFiles.slice(0, 15),
    diffStatLines,
    diffStatSummary,
  };
}

export interface CreateAdaptiveTimeoutProbeParams {
  worktreePath: string;
  config: CrucibleConfig;
  provider: ProviderKind;
  adaptiveConfig?: SurgeonAdaptiveTimeoutConfig;
  getLastToolActivityAt: () => number;
  getRecentTools: () => readonly string[];
  getIsTestOrBuildRunning?: () => boolean;
  getConversationId?: () => string | null | undefined;
  getLastActivity?: () => string | undefined;
  onDecision?: (outcome: TimeoutProbeOutcome) => void | Promise<void>;
  runners?: Partial<RunnerRegistry>;
  llmRunnerFn?: ProviderRunnerFn;
  collectGitProgress?: (worktreePath: string) => Promise<GitProgressSnapshot>;
  extractSemanticHandoffFn?: (params: ExtractSemanticHandoffParams) => SemanticHandoffSummary;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

/** Creates an `onSoftTimeout` probe callback combining Stage 1 deterministic checks and Stage 2 gray-zone LLM fallback. */
export function createAdaptiveTimeoutProbe(
  params: CreateAdaptiveTimeoutProbeParams,
): (ctx: SoftTimeoutContext) => Promise<SoftTimeoutDecision> {
  const adaptive: ResolvedSurgeonAdaptiveTimeoutConfig = resolveSurgeonAdaptiveTimeoutConfig(
    params.adaptiveConfig ?? params.config.worker.adaptiveTimeout,
  );
  const collectGit = params.collectGitProgress ?? defaultCollectGitProgress;
  const extractHandoff = params.extractSemanticHandoffFn ?? extractSemanticHandoff;
  const nowFn = params.now ?? Date.now;

  let prevDirtyFileCount = 0;
  let prevDiffStatLines = 0;
  let prevCompletedStepCount = 0;

  return async (ctx: SoftTimeoutContext): Promise<SoftTimeoutDecision> => {
    const now = nowFn();
    const lastToolAt = params.getLastToolActivityAt();
    const silenceMs = Math.max(0, now - lastToolAt);

    let gitProgress: GitProgressSnapshot = {
      dirtyFileCount: 0,
      dirtyFilesSample: [],
      diffStatLines: 0,
      diffStatSummary: '',
    };
    try {
      gitProgress = await collectGit(params.worktreePath);
    } catch {
      /* fail-safe */
    }

    let steps: string[] | undefined;
    let completedStepCount = 0;
    let inProgressStepCount = 0;
    try {
      const convId = params.getConversationId?.() ?? null;
      const semantic = extractHandoff({
        provider: params.provider,
        ...(convId ? { conversationId: convId } : {}),
        ...(params.env ? { env: params.env } : {}),
      });
      steps = semantic.steps;
      const counts = countSemanticSteps(steps);
      completedStepCount = counts.completedStepCount;
      inProgressStepCount = counts.inProgressStepCount;
    } catch {
      /* fail-safe semantic extraction */
    }

    const recentTools = [...params.getRecentTools()];
    const lastActivity = params.getLastActivity?.();
    const snapshot: TimeoutProbeSnapshot = {
      elapsedMs: ctx.elapsedMs,
      softTimeoutMs: ctx.softTimeoutMs,
      ...(ctx.hardTimeoutMs !== undefined ? { hardTimeoutMs: ctx.hardTimeoutMs } : {}),
      extensionCount: ctx.extensionCount,
      maxExtensions: adaptive.maxExtensions,
      silenceMs,
      silenceThresholdMs: adaptive.silenceThresholdMs,
      dirtyFileCount: gitProgress.dirtyFileCount,
      prevDirtyFileCount,
      diffStatLines: gitProgress.diffStatLines,
      prevDiffStatLines,
      completedStepCount,
      prevCompletedStepCount,
      inProgressStepCount,
      isTestOrBuildRunning: Boolean(params.getIsTestOrBuildRunning?.()),
      recentTools,
      ...(gitProgress.diffStatSummary ? { diffStatSummary: gitProgress.diffStatSummary } : {}),
      ...(gitProgress.dirtyFilesSample.length > 0 ? { dirtyFilesSample: gitProgress.dirtyFilesSample } : {}),
      ...(steps && steps.length > 0 ? { steps } : {}),
      stdoutLength: ctx.stdoutLength,
      stderrLength: ctx.stderrLength,
      ...(lastActivity ? { lastActivity } : {}),
    };

    prevDirtyFileCount = gitProgress.dirtyFileCount;
    prevDiffStatLines = gitProgress.diffStatLines;
    prevCompletedStepCount = completedStepCount;

    const { verdict, reason } = explainDeterministicProbe(snapshot);
    let outcome: TimeoutProbeOutcome;

    if (verdict === 'EXTEND') {
      outcome = {
        stage: 'deterministic',
        deterministicVerdict: verdict,
        decision: { action: 'extend', extendMs: adaptive.extensionMs, reason },
        reason,
        snapshot,
      };
    } else if (verdict === 'STOP') {
      outcome = {
        stage: 'deterministic',
        deterministicVerdict: verdict,
        decision: { action: 'stop', reason },
        reason,
        snapshot,
      };
    } else if (!adaptive.grayZoneLlm) {
      const disabledReason = `${reason}; grayZoneLlm disabled, stopping`;
      outcome = {
        stage: 'gray-zone-disabled',
        deterministicVerdict: verdict,
        decision: { action: 'stop', reason: disabledReason },
        reason: disabledReason,
        snapshot,
      };
    } else {
      const llmRes = await evaluateGrayZoneWithLlm({
        config: params.config,
        snapshot,
        llmTimeoutMs: adaptive.llmTimeoutMs,
        ...(params.llmRunnerFn ? { runnerFn: params.llmRunnerFn } : {}),
        ...(params.runners ? { runners: params.runners } : {}),
        ...(params.env ? { env: params.env } : {}),
      });
      outcome = {
        stage: 'gray-zone-llm',
        deterministicVerdict: verdict,
        decision:
          llmRes.decision === 'EXTEND'
            ? { action: 'extend', extendMs: adaptive.extensionMs, reason: llmRes.reason }
            : { action: 'stop', reason: llmRes.reason },
        reason: llmRes.reason,
        snapshot,
        ...(llmRes.provider ? { llmProvider: llmRes.provider } : {}),
        ...(llmRes.model ? { llmModel: llmRes.model } : {}),
        ...(llmRes.usage ? { llmUsage: llmRes.usage } : {}),
        ...(llmRes.fallback !== undefined ? { llmFallback: llmRes.fallback } : {}),
      };
    }

    if (params.onDecision) {
      try {
        await params.onDecision(outcome);
      } catch {
        /* fail-safe telemetry callback */
      }
    }

    return outcome.decision;
  };
}
