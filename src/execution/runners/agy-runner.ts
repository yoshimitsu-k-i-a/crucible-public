import * as fs from 'node:fs';
import * as path from 'node:path';
import type { spawn } from 'node:child_process';
import { isPlainObject, nonNeg, normalizeWinPath, posUsd } from '../../config.js';
import type { RunnerRequest, RunnerSuccess, SoftTimeoutContext, SoftTimeoutDecision, TokenUsage } from '../../types.js';
import { getMaxAgyTranscriptStepIndex, readAgyTranscriptUsage, resolveAgyBrainDirs } from '../../observability/cost/usage-cost.js';
import { extractJsonValue, ProcessRunError, requireProviderBinary, runChildProcess, VisualEvaluationUnavailableError, withTempDir } from './process-runner.js';

export interface AgyRunnerDeps { executablePath?: string; spawnImpl?: typeof spawn; }
export interface AgyProgressEvent {
  kind: 'init' | 'tool' | 'result';
  stepIndex?: number;
  toolName?: string;
  state?: 'running' | 'done' | 'error';
  detail?: string;
  conversationId?: string;
  model?: string;
  isError?: boolean;
}
export interface AgySurgeonRequest {
  worktreePath: string; model: string; effort: string; prompt: string;
  mode?: 'accept-edits' | 'auto' | 'plan';
  resumeConversationId?: string; timeoutMs: number; hardTimeoutMs?: number;
  onSoftTimeout?: (ctx: SoftTimeoutContext) => SoftTimeoutDecision | Promise<SoftTimeoutDecision>;
  env?: NodeJS.ProcessEnv;
  onProgress?: (event: AgyProgressEvent) => void;
}
export interface AgySurgeonResult { summary: string; filesTouched: string[]; conversationId: string | null; usage?: TokenUsage; }
export interface AgyReadOnlyJsonRequest {
  cwd: string; model: string; effort: string; prompt: string;
  mode?: 'accept-edits' | 'auto' | 'plan';
  allowCommands?: boolean;
  allowMcpTools?: readonly string[];
  jsonSchema: Record<string, unknown>; timeoutMs: number; hardTimeoutMs?: number;
  onSoftTimeout?: (ctx: SoftTimeoutContext) => SoftTimeoutDecision | Promise<SoftTimeoutDecision>;
  onProgress?: (event: AgyProgressEvent) => void;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}
export interface ParsedAgyOutput {
  extractedText: string; structuredOutput?: unknown; observedModel: string | null;
  conversationId: string | null; errorMessage: string | null; hasCompleteResult: boolean; usage?: TokenUsage;
  toolCallCount: number;
}

export const ZERO_CONTEXT_EVAL_DENY_TOOLS = [
  'search_web',
  'run_command',
  'write_file',
  'edit_file',
  'invoke_subagent',
  'run_workflow',
  'swarm',
  'schedule',
  'search_marketplace',
  'call_mcp_tool',
  'ask_question',
] as const;

export const READ_ONLY_INSPECT_ALLOW_RULES = ['command(*)'] as const;

export const READ_ONLY_INSPECT_DENY_RULES = [
  'write_file',
  'write_file(*)',
  'edit_file',
  'edit_file(*)',
  'invoke_subagent',
  'run_workflow',
  'swarm',
  'schedule',
  'search_marketplace',
  'call_mcp_tool',
  'ask_question',
  'search_web',
  'command(rm *)',
  'command(del *)',
  'command(rmdir *)',
  'command(Remove-Item *)',
  'command(Set-Content *)',
  'command(Add-Content *)',
  'command(Out-File *)',
  'command(git commit *)',
  'command(git push *)',
  'command(git reset *)',
  'command(git checkout *)',
  'command(git clean *)',
  'command(git rebase *)',
  'command(git merge *)',
  'command(git apply *)',
] as const;

export const READ_ONLY_STAGED_DENY_RULES = [
  ...ZERO_CONTEXT_EVAL_DENY_TOOLS,
  'command(*)',
  'write_file(*)',
  'edit_file(*)',
] as const;

function extractRelevantStderrSummary(stderr: string, maxChars = 220): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (lines.length === 0) return '';
  const preferred = lines.find((l) => /headless mode cannot prompt|auto-denied|permission|error/i.test(l));
  const picked = preferred ?? lines[lines.length - 1]!;
  return picked.length <= maxChars ? picked : `${picked.slice(0, Math.max(0, maxChars - 1))}…`;
}

function isPathContainedInDir(parentDir: string, candidatePath: string): boolean {
  const normCmp = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
  const resolvedParent = normCmp(path.resolve(parentDir));
  const resolvedCandidate = normCmp(path.resolve(parentDir, candidatePath));
  const prefix = resolvedParent.endsWith(path.sep) ? resolvedParent : `${resolvedParent}${path.sep}`;
  return resolvedCandidate === resolvedParent || resolvedCandidate.startsWith(prefix);
}

/** Deterministic `PreToolUse` evaluator for zero-context Q runs (blocks search_web/shell/external tools). */
export function evaluateZeroContextPreToolUse(
  rawStdin: string,
  opts: { allowReadFileDir?: string } = {},
): { decision: 'allow' | 'deny'; reason?: string } {
  const trimmed = rawStdin.trim();
  if (!trimmed) return { decision: 'deny', reason: 'Empty PreToolUse payload (fail-closed).' };
  let payload: unknown;
  try { payload = JSON.parse(trimmed); } catch { return { decision: 'deny', reason: 'Malformed PreToolUse JSON payload (fail-closed).' }; }
  if (!isPlainObject(payload)) return { decision: 'deny', reason: 'Invalid PreToolUse payload shape (fail-closed).' };
  const toolCall = payload['toolCall'];
  if (!isPlainObject(toolCall) || typeof toolCall['name'] !== 'string' || !toolCall['name'].trim()) {
    return { decision: 'deny', reason: 'Missing toolCall.name in PreToolUse payload (fail-closed).' };
  }
  const toolName = toolCall['name'].trim();
  if (toolName === 'finish') return { decision: 'allow' };
  if (toolName === 'read_file' && opts.allowReadFileDir) {
    const args = isPlainObject(toolCall['args']) ? toolCall['args'] : undefined;
    const rawTarget = args ? (args['Path'] ?? args['path'] ?? args['AbsolutePath'] ?? args['filePath']) : undefined;
    if (typeof rawTarget === 'string' && rawTarget.trim() && isPathContainedInDir(opts.allowReadFileDir, rawTarget.trim())) {
      return { decision: 'allow' };
    }
    return { decision: 'deny', reason: 'Zero-context evaluator may only read staged visual reference files inside its staging directory.' };
  }
  return { decision: 'deny', reason: `Tool "${toolName}" is blocked for zero-context evaluation. Evaluate strictly from the provided prompt.` };
}

function buildZeroContextGuardScript(allowReadFileDir?: string): string {
  const allowedDirLiteral = allowReadFileDir ? JSON.stringify(path.resolve(allowReadFileDir)) : 'null';
  return [
    "'use strict';",
    "const path = require('node:path');",
    `const ALLOW_DIR = ${allowedDirLiteral};`,
    "const norm = (p) => process.platform === 'win32' ? p.toLowerCase() : p;",
    "const contained = (base, target) => {",
    "  const b = norm(path.resolve(base));",
    "  const t = norm(path.resolve(base, target));",
    "  return t === b || t.startsWith(b.endsWith(path.sep) ? b : b + path.sep);",
    "};",
    "let raw = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', (c) => { raw += c; });",
    "process.stdin.on('end', () => {",
    "  let out = { decision: 'deny', reason: 'Blocked by zero-context evaluator guard.' };",
    "  try {",
    "    const p = JSON.parse(raw.trim());",
    "    const tc = p && typeof p === 'object' ? p.toolCall : null;",
    "    const name = tc && typeof tc.name === 'string' ? tc.name.trim() : '';",
    "    if (name === 'finish') {",
    "      out = { decision: 'allow' };",
    "    } else if (name === 'read_file' && ALLOW_DIR) {",
    "      const a = tc && typeof tc.args === 'object' && tc.args ? tc.args : {};",
    "      const tgt = a.Path || a.path || a.AbsolutePath || a.filePath;",
    "      if (typeof tgt === 'string' && tgt.trim() && contained(ALLOW_DIR, tgt.trim())) out = { decision: 'allow' };",
    "      else out = { decision: 'deny', reason: 'Zero-context evaluator may only read staged visual reference files.' };",
    "    } else if (name) {",
    "      out = { decision: 'deny', reason: 'Tool \"' + name + '\" is blocked for zero-context evaluation.' };",
    "    }",
    "  } catch {}",
    "  process.stdout.write(JSON.stringify(out) + '\\n');",
    "});",
    '',
  ].join('\n');
}

export const SURGEON_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object', additionalProperties: false,
  properties: { summary: { type: 'string' }, filesTouched: { type: 'array', items: { type: 'string' } } },
  required: ['summary', 'filesTouched'],
};

function extractInlineUsage(obj: Record<string, unknown>): TokenUsage | undefined {
  const src = isPlainObject(obj['usage']) ? obj['usage'] : obj;
  const inputTokens = nonNeg(src['input_tokens'] ?? src['inputTokens']);
  const cachedInputTokens = nonNeg(src['cache_read_tokens'] ?? src['cached_input_tokens'] ?? src['cachedInputTokens']);
  const cacheCreationTokens = nonNeg(src['cache_creation_tokens'] ?? src['cacheCreationTokens']);
  const outputTokens = nonNeg(src['output_tokens'] ?? src['outputTokens']);
  const reportedCostUsd = posUsd(src['total_cost_usd'] ?? src['cost_usd'] ?? src['reportedCostUsd'] ?? obj['total_cost_usd'] ?? obj['cost_usd']);
  if (inputTokens + cachedInputTokens + cacheCreationTokens + outputTokens <= 0 && reportedCostUsd === undefined) return undefined;
  return { inputTokens, cachedInputTokens, ...(cacheCreationTokens > 0 ? { cacheCreationTokens } : {}), outputTokens, ...(reportedCostUsd !== undefined ? { reportedCostUsd } : {}) };
}

export interface AgyModelInvocation {
  cliModel: string;
  omitEffort: boolean;
  orchestratorPlanner?: string;
}

const ORCHESTRATOR_EFFORT_LABELS: Record<string, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
};
const GENERIC_ORCHESTRATOR_SLUGS = new Set(['gemini-pro-orchestrator', 'gemini-pro-orchestrator-neon']);

export function resolveAgyModelInvocation(model: string, effort?: string): AgyModelInvocation {
  const raw = model.trim();
  const lower = raw.toLowerCase();
  const normEffort = effort?.trim().toLowerCase() ?? '';
  const effortLabel = ORCHESTRATOR_EFFORT_LABELS[normEffort];

  const neonMatch = /^gemini-pro-orchestrator-neon-(low|medium|high|xhigh)$/.exec(lower);
  if (neonMatch) {
    return {
      cliModel: 'gemini-pro-orchestrator-neon',
      omitEffort: true,
      orchestratorPlanner: `Gemini 4 Neon (${ORCHESTRATOR_EFFORT_LABELS[neonMatch[1]!]})`,
    };
  }
  const carbonMatch = /^gemini-pro-orchestrator-carbon-(low|medium|high)$/.exec(lower);
  if (carbonMatch) {
    return {
      cliModel: 'gemini-pro-orchestrator',
      omitEffort: true,
      orchestratorPlanner: `Gemini 4 Carbon (${ORCHESTRATOR_EFFORT_LABELS[carbonMatch[1]!]})`,
    };
  }
  const opusMatch = /^orchestrator-claude-opus-5-5-(low|medium|high)$/.exec(lower);
  if (opusMatch) {
    return {
      cliModel: 'gemini-pro-orchestrator',
      omitEffort: true,
      orchestratorPlanner: `Claude Opus 5.5 (${ORCHESTRATOR_EFFORT_LABELS[opusMatch[1]!]})`,
    };
  }

  if (lower === 'gemini-pro-orchestrator-neon' && effortLabel) {
    return {
      cliModel: 'gemini-pro-orchestrator-neon',
      omitEffort: true,
      orchestratorPlanner: `Gemini 4 Neon (${effortLabel})`,
    };
  }
  if (lower === 'gemini-pro-orchestrator' && (normEffort === 'low' || normEffort === 'medium' || normEffort === 'high')) {
    return {
      cliModel: 'gemini-pro-orchestrator',
      omitEffort: true,
      orchestratorPlanner: `Gemini 4 Carbon (${ORCHESTRATOR_EFFORT_LABELS[normEffort]})`,
    };
  }
  if (lower.includes('orchestrator')) {
    return { cliModel: raw, omitEffort: true };
  }
  const directSuffixMatch = /-(low|medium|high|xhigh)$/.exec(lower);
  if (directSuffixMatch) {
    const suffix = directSuffixMatch[1]!;
    return { cliModel: raw, omitEffort: !normEffort || normEffort === 'default' || normEffort !== suffix };
  }
  return { cliModel: raw, omitEffort: !normEffort || normEffort === 'default' };
}

function resolveObservedModel(requestedModel: string, streamObservedModel: string | null, usage?: TokenUsage): string {
  const stream = streamObservedModel?.trim() || null;
  const req = requestedModel.trim();
  const isGeneric = (m: string): boolean => GENERIC_ORCHESTRATOR_SLUGS.has(m.toLowerCase());
  if (!stream || isGeneric(stream)) {
    const breakdownPlanner = usage?.modelBreakdown
      ?.map((b) => b.model.trim())
      .find((m) => m && m.toLowerCase() !== 'unknown' && !isGeneric(m) && !/hydrogen|helium/i.test(m));
    if (breakdownPlanner) return breakdownPlanner;
    if (req && !isGeneric(req)) return req;
  }
  return stream ?? req;
}

export function buildAgyArgs(params: { model: string; effort: string; schemaFilePath: string; settingsFilePath?: string; allowEdits?: boolean; mode?: 'accept-edits' | 'auto' | 'plan'; resumeConversationId?: string }): string[] {
  const inv = resolveAgyModelInvocation(params.model, params.effort);
  return [
    ...(params.allowEdits ? ['--dangerously-skip-permissions'] : []),
    ...(params.mode ? ['--mode', params.mode] : []),
    '--disable-slash-commands',
    ...(params.settingsFilePath ? ['--settings', params.settingsFilePath] : []),
    ...(params.resumeConversationId ? ['--conversation', params.resumeConversationId] : []),
    '--model', inv.cliModel, ...(inv.omitEffort ? [] : ['--effort', params.effort]),
    '--input-format', 'stream-json', '--output-format', 'stream-json', '--print=', '--json-schema', params.schemaFilePath,
  ];
}

export function parseAgyStreamJson(rawStdout: string, onStep?: (step: Record<string, unknown>) => void): ParsedAgyOutput {
  let observedModel: string | null = null, conversationId: string | null = null, deltaText = '', resultResponse: string | undefined;
  let structuredOutput: unknown, errorMessage: string | null = null, hasCompleteResult = false, parsedAny = false;
  let stepUsage: TokenUsage | undefined, resultUsage: TokenUsage | undefined;
  const seenToolStepIndices = new Set<number>();
  let unnamedToolCalls = 0;
  const captureConv = (obj: Record<string, unknown>): void => { if (typeof obj['conversation_id'] === 'string' && obj['conversation_id'].trim()) conversationId = obj['conversation_id'].trim(); };

  for (const line of rawStdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
    let evt: unknown;
    try { evt = JSON.parse(line); } catch { continue; }
    if (!isPlainObject(evt)) continue;
    captureConv(evt);
    if (evt['event'] === 'init' && isPlainObject(evt['init'])) {
      parsedAny = true; captureConv(evt['init']);
      const model = evt['init']['model'] ?? evt['init']['model_name'];
      if (typeof model === 'string' && model.trim()) observedModel = model.trim();
    } else if (evt['event'] === 'step_update' && isPlainObject(evt['step_update'])) {
      parsedAny = true; const step = evt['step_update']; captureConv(step);
      onStep?.(step);
      if (typeof step['text_delta'] === 'string') deltaText += step['text_delta'];
      const stType = step['step_type'];
      const isToolStep = stType === 'tool' || (typeof stType === 'string' && /subagent/i.test(stType)) || isPlainObject(step['tool_info']) || isPlainObject(step['tool_call']) || typeof step['tool_name'] === 'string';
      if (isToolStep) {
        const sIdx = step['step_index'];
        if (typeof sIdx === 'number' && Number.isFinite(sIdx)) seenToolStepIndices.add(sIdx);
        else unnamedToolCalls += 1;
      }
      stepUsage = extractInlineUsage(step) ?? stepUsage;
    } else if (evt['event'] === 'result' && isPlainObject(evt['result'])) {
      parsedAny = true; const res = evt['result']; captureConv(res);
      if (typeof res['model'] === 'string' && res['model'].trim()) observedModel = res['model'].trim();
      if (res['is_error'] || res['error']) errorMessage = typeof res['error'] === 'string' ? res['error'] : typeof res['response'] === 'string' && res['response'].trim() ? res['response'] : JSON.stringify(res['error'] ?? res);
      else hasCompleteResult = true;
      if (res['structured_output'] !== undefined && res['structured_output'] !== null) structuredOutput = res['structured_output'];
      else if (typeof res['response'] === 'string' && res['response'].trim()) resultResponse = res['response'];
      resultUsage = extractInlineUsage(res) ?? extractInlineUsage(evt) ?? resultUsage;
    }
  }
  let usage: TokenUsage | undefined;
  if (stepUsage || resultUsage) {
    const rTok = resultUsage ? resultUsage.inputTokens + resultUsage.cachedInputTokens + (resultUsage.cacheCreationTokens ?? 0) + resultUsage.outputTokens : 0;
    const tokSrc = rTok > 0 ? resultUsage! : (stepUsage ?? resultUsage!);
    const reportedCostUsd = resultUsage?.reportedCostUsd ?? stepUsage?.reportedCostUsd;
    usage = {
      inputTokens: tokSrc.inputTokens, cachedInputTokens: tokSrc.cachedInputTokens,
      ...(tokSrc.cacheCreationTokens ? { cacheCreationTokens: tokSrc.cacheCreationTokens } : {}),
      outputTokens: tokSrc.outputTokens, ...(reportedCostUsd !== undefined ? { reportedCostUsd } : {}),
    };
  }
  return {
    extractedText: resultResponse ?? (deltaText || (parsedAny ? '' : rawStdout)),
    structuredOutput,
    observedModel,
    conversationId,
    errorMessage,
    hasCompleteResult,
    toolCallCount: seenToolStepIndices.size + unnamedToolCalls,
    ...(usage ? { usage } : {}),
  };
}

const trimStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const PATH_DETAIL_KEYS = ['Path', 'TargetFile', 'AbsolutePath', 'DirectoryPath', 'SearchPath', 'filePath', 'path', 'file_path', 'dir'] as const;
const QUERY_DETAIL_KEYS = ['Query', 'query', 'Pattern', 'pattern', 'Description', 'description', 'TypeName', 'typeName'] as const;

function collapseLine(text: string, maxLen = 80): string {
  const pts = Array.from(text.replace(/\s+/g, ' ').trim());
  return pts.length <= maxLen ? pts.join('') : `${pts.slice(0, maxLen - 1).join('')}…`;
}

function formatPathDetail(rawVal: string, baseDir?: string): string {
  const val = rawVal.trim();
  const isAbs = path.isAbsolute(val) || /^[a-zA-Z]:[\\/]/.test(val) || val.startsWith('/') || val.startsWith('\\');
  if (baseDir && isAbs) {
    const rel = path.relative(baseDir, val);
    const relPosix = rel.replace(/\\/g, '/');
    if (relPosix && !relPosix.startsWith('..') && !path.isAbsolute(rel) && !path.posix.isAbsolute(relPosix) && !/^[a-zA-Z]:/.test(relPosix)) {
      return collapseLine(relPosix, 80);
    }
  }
  if (!isAbs) {
    const normRel = val.replace(/\\/g, '/').replace(/^\.\//, '');
    if (normRel && !normRel.startsWith('..')) return collapseLine(normRel, 80);
  }
  const base = path.posix.basename(val.replace(/\\/g, '/').replace(/\/+$/, ''));
  return collapseLine(base || val, 80);
}

function extractToolArgs(
  step: Record<string, unknown>,
  toolInfo: Record<string, unknown> | undefined,
  toolCall: Record<string, unknown> | undefined,
): Record<string, unknown> {
  let toolInfoParams: Record<string, unknown> | undefined;
  if (toolInfo) {
    if (isPlainObject(toolInfo['parameters'])) toolInfoParams = toolInfo['parameters'];
    else if (typeof toolInfo['parameters'] === 'string') {
      try { const parsed: unknown = JSON.parse(toolInfo['parameters']); if (isPlainObject(parsed)) toolInfoParams = parsed; } catch { /* ignore */ }
    }
  }
  return isPlainObject(step['tool_args']) ? step['tool_args']
    : isPlainObject(step['args']) ? step['args']
    : isPlainObject(step['tool_input']) ? step['tool_input']
    : isPlainObject(step['input']) ? step['input']
    : isPlainObject(step['arguments']) ? step['arguments']
    : toolInfoParams ? toolInfoParams
    : isPlainObject(toolInfo?.['args']) ? toolInfo['args']
    : isPlainObject(toolInfo?.['arguments']) ? toolInfo['arguments']
    : isPlainObject(toolCall?.['args']) ? toolCall['args']
    : step;
}

function extractToolDetail(args: Record<string, unknown>, baseDir?: string): string | undefined {
  const summary = trimStr(args['toolSummary']);
  if (summary) return collapseLine(summary, 80);
  const role = trimStr(args['Role'] ?? args['role']);
  if (role) return collapseLine(role, 80);
  const cmd = trimStr(args['CommandLine'] ?? args['commandLine'] ?? args['command']);
  if (cmd) return collapseLine(cmd, 80);
  for (const key of PATH_DETAIL_KEYS) {
    const val = trimStr(args[key]);
    if (val) return formatPathDetail(val, baseDir);
  }
  for (const key of QUERY_DETAIL_KEYS) {
    const val = trimStr(args[key]);
    if (val) return collapseLine(val, 80);
  }
  return undefined;
}

/** Parses one `agy --output-format stream-json` NDJSON line into a lightweight, token-safe progress event. */
export function parseAgyProgressLine(line: string, baseDir?: string): AgyProgressEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let evt: unknown;
  try { evt = JSON.parse(trimmed); } catch { return null; }
  if (!isPlainObject(evt)) return null;

  if (evt['event'] === 'init') {
    const init = isPlainObject(evt['init']) ? evt['init'] : evt;
    const conversationId = trimStr(init['conversation_id'] ?? evt['conversation_id']);
    const model = trimStr(init['model'] ?? init['model_name']);
    return {
      kind: 'init',
      ...(conversationId ? { conversationId } : {}),
      ...(model ? { model } : {}),
    };
  }

  if (evt['event'] === 'step_update' && isPlainObject(evt['step_update'])) {
    const step = evt['step_update'];
    const stType = step['step_type'];
    if (stType === 'agent_response') return null;
    const isSubagentStep = typeof stType === 'string' && /subagent/i.test(stType);
    const toolInfo = isPlainObject(step['tool_info']) ? step['tool_info'] : undefined;
    const toolCall = isPlainObject(step['tool_call']) ? step['tool_call'] : undefined;
    if (!(stType === 'tool' || isSubagentStep || toolInfo || toolCall || typeof step['tool_name'] === 'string')) return null;

    const stateRaw = String(step['state'] ?? '').toUpperCase();
    const state: 'running' | 'done' | 'error' = stateRaw === 'ERROR' || stateRaw === 'FAILED' || step['is_error'] === true || toolInfo?.['is_error'] === true
      ? 'error'
      : stateRaw === 'DONE' || stateRaw === 'COMPLETED'
        ? 'done'
        : 'running';
    const toolObj = isPlainObject(step['tool']) ? step['tool'] : undefined;
    const toolName = trimStr(step['tool_name'] ?? step['name'] ?? toolInfo?.['name'] ?? toolInfo?.['tool_name'] ?? toolObj?.['name'] ?? toolCall?.['name'])
      ?? (isSubagentStep ? 'invoke_subagent' : 'tool');
    const stepIndex = typeof step['step_index'] === 'number' && Number.isFinite(step['step_index']) ? step['step_index'] : undefined;
    const detail = extractToolDetail(extractToolArgs(step, toolInfo, toolCall), baseDir);
    return {
      kind: 'tool',
      ...(stepIndex !== undefined ? { stepIndex } : {}),
      toolName,
      state,
      ...(detail ? { detail } : {}),
    };
  }

  if (evt['event'] === 'result') {
    const res = isPlainObject(evt['result']) ? evt['result'] : evt;
    const conversationId = trimStr(res['conversation_id'] ?? evt['conversation_id']);
    const model = trimStr(res['model'] ?? res['model_name'] ?? evt['model']);
    return {
      kind: 'result',
      isError: Boolean(res['is_error'] ?? res['error']),
      ...(conversationId ? { conversationId } : {}),
      ...(model ? { model } : {}),
    };
  }

  return null;
}

const agyServerStartCache = new Map<string, Promise<boolean>>();

/** Best-effort helper to start `agy server` once per process when `CRUCIBLE_AGY_SERVER=on`. */
export async function ensureAgyServerRunning(exe: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const mode = env['CRUCIBLE_AGY_SERVER']?.trim().toLowerCase() ?? 'off';
  if (mode !== 'on') return false;
  const cached = agyServerStartCache.get(exe);
  if (cached) return cached;
  const task = (async (): Promise<boolean> => {
    try {
      const res = await runChildProcess({
        command: exe,
        args: ['server', 'start'],
        cwd: process.cwd(),
        env,
        timeoutMs: 5000,
      });
      return res.exitCode === 0;
    } catch {
      return false;
    }
  })();
  agyServerStartCache.set(exe, task);
  return task;
}

// Agy receives file names, not inline image bytes. A tool summary or a call to finish cannot prove a read.
function trackImageReads(cwd: string, images: NonNullable<RunnerRequest['visualAttachments']>) {
  const key = (file: string) => {
    const absolute = path.resolve(cwd, file);
    return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
  };
  const pending = new Map<number, string>();
  const seen = new Set<string>();
  const onStep = (step: Record<string, unknown>) => {
    const info = isPlainObject(step['tool_info']) ? step['tool_info'] : undefined;
    const call = isPlainObject(step['tool_call']) ? step['tool_call'] : undefined;
    const name = step['tool_name'] ?? info?.['name'] ?? info?.['tool_name'] ?? call?.['name'] ?? step['name'];
    const id = typeof step['step_index'] === 'number' ? step['step_index'] : undefined;
    const prior = id === undefined ? undefined : pending.get(id);
    if (id !== undefined) pending.delete(id);
    if (name !== 'read_file' && !(name == null && prior && step['step_type'] === 'tool')) return;
    const state = String(step['state']).toUpperCase();
    if (step['is_error'] || info?.['is_error'] || step['error'] || info?.['error'] || state === 'ERROR' || state === 'FAILED') return;
    const args = extractToolArgs(step, info, call);
    const file = trimStr(args['Path'] ?? args['path'] ?? args['AbsolutePath'] ?? args['filePath']) ?? prior;
    if (!file) return;
    if (state === 'DONE' || state === 'COMPLETED') seen.add(key(file));
    else if (id !== undefined) pending.set(id, file);
  };
  const assertComplete = () => {
    const missing = images.filter(image => !seen.has(key(image.stagedPath)));
    if (missing.length) throw new VisualEvaluationUnavailableError(
      'Agy did not confirm completed read_file calls for staged image(s) ' + missing.map(image => '#' + image.order).join(', ') + '.',
    );
  };
  return { onStep, assertComplete };
}

async function executeAgyProcess(params: {
  cwd: string; model: string; effort: string; prompt: string; jsonSchema: Record<string, unknown>;
  timeoutMs: number; hardTimeoutMs?: number;
  onSoftTimeout?: (ctx: SoftTimeoutContext) => SoftTimeoutDecision | Promise<SoftTimeoutDecision>;
  signal?: AbortSignal;
  allowEdits?: boolean; mode?: 'accept-edits' | 'auto' | 'plan'; resumeConversationId?: string; env: NodeJS.ProcessEnv; deps: AgyRunnerDeps;
  allowTools?: readonly string[];
  denyTools?: readonly string[];
  zeroContextGuard?: { allowReadFileDir?: string };
  requiredImageReads?: RunnerRequest['visualAttachments'];
  onProgress?: (event: AgyProgressEvent) => void;
}): Promise<{ parsedJson: unknown; parsed: ParsedAgyOutput; observedModel: string; usage?: TokenUsage }> {
  const exe = requireProviderBinary('agy', params.deps.executablePath, params.env), brainDirs = resolveAgyBrainDirs(params.env);
  if (!params.deps.spawnImpl && params.env['CRUCIBLE_AGY_SERVER']?.trim().toLowerCase() === 'on') {
    await ensureAgyServerRunning(exe, params.env);
  }
  const inv = resolveAgyModelInvocation(params.model, params.effort);
  const prevMaxStep = params.resumeConversationId ? getMaxAgyTranscriptStepIndex(params.resumeConversationId, brainDirs) : -1;
  const resolveUsage = (parsed: ParsedAgyOutput): TokenUsage | undefined => {
    const minStepIndex = params.resumeConversationId && parsed.conversationId === params.resumeConversationId ? prevMaxStep : -1;
    const streamModel = parsed.observedModel?.trim() || null;
    const defaultModel = streamModel && !GENERIC_ORCHESTRATOR_SLUGS.has(streamModel.toLowerCase()) ? streamModel : params.model;
    let transcriptUsage: TokenUsage | null = null;
    if (parsed.conversationId) try { transcriptUsage = readAgyTranscriptUsage(parsed.conversationId, { brainDirs, minStepIndex, defaultModel }); } catch { /* ignore */ }
    return transcriptUsage ?? (parsed.usage ? { ...parsed.usage, ...(parsed.conversationId ? { conversationId: parsed.conversationId } : {}) } : undefined);
  };
  const attachErrMeta = (err: ProcessRunError, parsed = parseAgyStreamJson(err.stdout)): ProcessRunError => {
    const usage = resolveUsage(parsed);
    err.conversationId = parsed.conversationId; err.observedModel = resolveObservedModel(params.model, parsed.observedModel, usage); if (usage) err.usage = usage;
    return err;
  };
  return withTempDir('crucible-agy-schema-', async (schemaDir) => {
    const schemaFilePath = path.join(schemaDir, 'schema.json');
    fs.writeFileSync(schemaFilePath, JSON.stringify(params.jsonSchema), 'utf8');
    let settingsFilePath: string | undefined;
    const settingsObj: Record<string, unknown> = {};
    if (inv.orchestratorPlanner) {
      settingsObj['orchestrator'] = { planner: inv.orchestratorPlanner };
    }
    if ((params.allowTools && params.allowTools.length > 0) || (params.denyTools && params.denyTools.length > 0)) {
      settingsObj['permissions'] = {
        ...(params.allowTools && params.allowTools.length > 0 ? { allow: [...params.allowTools] } : {}),
        ...(params.denyTools && params.denyTools.length > 0 ? { deny: [...params.denyTools] } : {}),
      };
    }
    if (Object.keys(settingsObj).length > 0) {
      settingsFilePath = path.join(schemaDir, 'settings.json');
      fs.writeFileSync(settingsFilePath, JSON.stringify(settingsObj), 'utf8');
    }
    let guardAgentsDir: string | undefined;
    if (params.zeroContextGuard) {
      const guardScriptPath = path.join(schemaDir, 'eval-guard.cjs');
      fs.writeFileSync(guardScriptPath, buildZeroContextGuardScript(params.zeroContextGuard.allowReadFileDir), 'utf8');
      const agentsDir = path.join(params.cwd, '.agents');
      const hooksPath = path.join(agentsDir, 'hooks.json');
      const hadAgentsDir = fs.existsSync(agentsDir);
      if (!fs.existsSync(hooksPath)) {
        fs.mkdirSync(agentsDir, { recursive: true });
        if (!hadAgentsDir) guardAgentsDir = agentsDir;
        const hooksCfg = {
          'crucible-zero-context-guard': {
            enabled: true,
            PreToolUse: [
              {
                matcher: '*',
                hooks: [{ type: 'command', command: `"${process.execPath}" "${guardScriptPath}"`, timeout: 10 }],
              },
            ],
          },
        };
        fs.writeFileSync(hooksPath, `${JSON.stringify(hooksCfg, null, 2)}\n`, 'utf8');
      }
    }
    try {
      const result = await runChildProcess({
        command: exe, args: buildAgyArgs({ model: params.model, effort: params.effort, schemaFilePath, ...(settingsFilePath ? { settingsFilePath } : {}), ...(params.allowEdits ? { allowEdits: true } : {}), ...(params.mode ? { mode: params.mode } : {}), ...(params.resumeConversationId ? { resumeConversationId: params.resumeConversationId } : {}) }),
        cwd: params.cwd, env: params.env, timeoutMs: params.timeoutMs,
        ...(params.hardTimeoutMs !== undefined ? { hardTimeoutMs: params.hardTimeoutMs } : {}),
        ...(params.onSoftTimeout ? { onSoftTimeout: params.onSoftTimeout } : {}),
        ...(params.signal ? { signal: params.signal } : {}),
        stdinText: `${JSON.stringify({ event: 'user', message: { role: 'user', content: params.prompt } })}\n`, ...(params.deps.spawnImpl ? { spawnImpl: params.deps.spawnImpl } : {}),
        ...(params.onProgress ? {
          onStdoutLine: (line: string) => {
            const progressEvt = parseAgyProgressLine(line, params.cwd);
            if (!progressEvt) return;
            try { params.onProgress!(progressEvt); } catch { /* ignore listener errors */ }
          },
        } : {}),
      }).catch((err: unknown) => { throw err instanceof ProcessRunError ? attachErrMeta(err) : err; });
      const reads = params.requiredImageReads ? trackImageReads(params.cwd, params.requiredImageReads) : undefined;
      const parsed = parseAgyStreamJson(result.stdout, reads?.onStep);
      if (parsed.errorMessage) throw attachErrMeta(new ProcessRunError(`agy error: ${parsed.errorMessage} ${result.stderr}`.trim(), result), parsed);
      if (result.exitCode !== 0 && !parsed.hasCompleteResult) throw attachErrMeta(new ProcessRunError(`agy exited with code ${String(result.exitCode)}: ${(result.stderr || result.stdout).trim()}`, result), parsed);
      let parsedJson: unknown;
      try {
        parsedJson = parsed.structuredOutput !== undefined ? parsed.structuredOutput : extractJsonValue(parsed.extractedText);
      } catch (parseErr: unknown) {
        const baseMsg = parseErr instanceof Error ? parseErr.message : String(parseErr);
        const stderrSummary = extractRelevantStderrSummary(result.stderr, 220);
        const isHeadlessPermDenied = /headless mode cannot prompt for/i.test(result.stderr);
        const diagParts = [
          ...(stderrSummary ? [`stderr=${JSON.stringify(stderrSummary)}`] : []),
          `exitCode=${String(result.exitCode)}`,
          `completeResult=${String(parsed.hasCompleteResult)}`,
          `toolCalls=${parsed.toolCallCount}`,
          ...(parsed.conversationId ? [`conv=${parsed.conversationId}`] : []),
        ];
        const prefix = isHeadlessPermDenied ? 'Headless permission denied: ' : '';
        throw attachErrMeta(new ProcessRunError(`${prefix}${baseMsg} (${diagParts.join(', ')})`, result), parsed);
      }
      reads?.assertComplete();
      const usage = resolveUsage(parsed);
      const observedModel = resolveObservedModel(params.model, parsed.observedModel, usage);
      return { parsedJson, parsed, observedModel, ...(usage ? { usage } : {}) };
    } finally {
      if (guardAgentsDir) {
        try { fs.rmSync(guardAgentsDir, { recursive: true, force: true }); } catch { /* ignore cleanup errors */ }
      }
    }
  });
}

/** Runs Antigravity (`agy`) in an isolated empty directory (or validated read-only staging dir when visual attachments are supplied). */
export async function invokeAgyRunner(req: RunnerRequest, deps: AgyRunnerDeps = {}): Promise<RunnerSuccess> {
  const env = req.env ?? process.env;
  const strict = Array.isArray(req.jsonSchema['required']) && req.jsonSchema['required'].includes('visualComparisons');
  if (strict && !req.visualAttachments?.length) {
    throw new VisualEvaluationUnavailableError('Agy visual comparison requires staged images.');
  }
  if (req.visualAttachments?.length) {
    if (!req.stagingDir) {
      throw new VisualEvaluationUnavailableError('Visual evaluation unavailable: agy runner received visualAttachments without a validated stagingDir.');
    }
    const cwd = assertExistingNonSymlinkDir(req.stagingDir, 'Agy visual staging');
    const { parsedJson, parsed, observedModel, usage } = await executeAgyProcess({
      cwd, model: req.model, effort: req.effort, prompt: req.prompt, jsonSchema: req.jsonSchema, timeoutMs: req.timeoutMs, allowEdits: false,
      denyTools: ZERO_CONTEXT_EVAL_DENY_TOOLS,
      zeroContextGuard: { allowReadFileDir: cwd },
      ...(strict ? { requiredImageReads: req.visualAttachments } : {}),
      env, deps,
      ...(req.resumeConversationId ? { resumeConversationId: req.resumeConversationId } : {}),
    });
    return {
      parsedJson,
      observedModel,
      toolCallCount: parsed.toolCallCount,
      ...(usage ? { usage } : {}),
      ...(parsed.conversationId ? { conversationId: parsed.conversationId } : {}),
    };
  }
  return withTempDir('crucible-agy-cwd-', async (emptyCwd) => {
    const { parsedJson, parsed, observedModel, usage } = await executeAgyProcess({
      cwd: emptyCwd, model: req.model, effort: req.effort, prompt: req.prompt, jsonSchema: req.jsonSchema, timeoutMs: req.timeoutMs,
      denyTools: [...ZERO_CONTEXT_EVAL_DENY_TOOLS, 'read_file'],
      zeroContextGuard: {},
      env, deps,
      ...(req.resumeConversationId ? { resumeConversationId: req.resumeConversationId } : {}),
    });
    return {
      parsedJson,
      observedModel,
      toolCallCount: parsed.toolCallCount,
      ...(usage ? { usage } : {}),
      ...(parsed.conversationId ? { conversationId: parsed.conversationId } : {}),
    };
  });
}

/** Runs a headless Chief Surgeon (`agy`) inside a Worktree directory to implement a spec end-to-end. */
export async function invokeAgySurgeon(req: AgySurgeonRequest, deps: AgyRunnerDeps = {}): Promise<AgySurgeonResult> {
  const wt = normalizeWinPath(req.worktreePath), st = fs.lstatSync(wt);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`Surgeon worktree must be a non-symlink directory: ${req.worktreePath}`);
  const { parsedJson, parsed, usage } = await executeAgyProcess({
    cwd: wt, model: req.model, effort: req.effort, prompt: req.prompt, jsonSchema: SURGEON_JSON_SCHEMA, timeoutMs: req.timeoutMs,
    ...(req.hardTimeoutMs !== undefined ? { hardTimeoutMs: req.hardTimeoutMs } : {}),
    ...(req.onSoftTimeout ? { onSoftTimeout: req.onSoftTimeout } : {}),
    ...(req.mode ? { mode: req.mode } : {}),
    allowEdits: true, ...(req.resumeConversationId ? { resumeConversationId: req.resumeConversationId } : {}), env: req.env ?? process.env, deps,
    ...(req.onProgress ? { onProgress: req.onProgress } : {}),
  });
  if (!isPlainObject(parsedJson)) throw new Error('Surgeon output must be a JSON object.');
  const summary = typeof parsedJson['summary'] === 'string' ? parsedJson['summary'].trim() : '';
  if (!summary) throw new Error('Surgeon output requires a non-empty summary.');
  const filesTouched = Array.isArray(parsedJson['filesTouched']) ? parsedJson['filesTouched'].filter((f): f is string => typeof f === 'string') : [];
  return { summary, filesTouched, conversationId: parsed.conversationId, ...(usage ? { usage } : {}) };
}

function assertExistingNonSymlinkDir(rawCwd: string, label: string): string {
  if (typeof rawCwd !== 'string' || !rawCwd.trim()) {
    throw new Error(`${label} cwd must be a non-empty directory path.`);
  }
  const cwd = normalizeWinPath(rawCwd);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(cwd);
  } catch {
    throw new Error(`${label} cwd does not exist: ${rawCwd}`);
  }
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw new Error(`${label} cwd must be an existing non-symlink directory: ${rawCwd}`);
  }
  return cwd;
}

/** Builds read-only Inspector tool permissions, optionally opening only explicitly allowlisted MCP tools. */
export function buildReadOnlyInspectPermissions(
  allowMcpTools?: readonly string[],
): { allowTools: string[]; denyTools: string[] } {
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of allowMcpTools ?? []) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed) continue;
    const wrapped = /^mcp\((.+)\)$/.exec(trimmed);
    const inner = wrapped ? wrapped[1]!.trim() : trimmed;
    const slashIdx = inner.indexOf('/');
    if (slashIdx <= 0 || slashIdx !== inner.lastIndexOf('/')) continue;
    const serverId = inner.slice(0, slashIdx).trim();
    const toolName = inner.slice(slashIdx + 1).trim();
    if (!serverId || serverId === '*' || !toolName) continue;
    if (!/^[A-Za-z0-9_.-]+$/.test(serverId) || !/^(?:\*|[A-Za-z0-9_.-]+)$/.test(toolName)) continue;
    const rule = `mcp(${serverId}/${toolName})`;
    if (!seen.has(rule)) {
      seen.add(rule);
      normalized.push(rule);
    }
  }
  if (normalized.length === 0) {
    return {
      allowTools: [...READ_ONLY_INSPECT_ALLOW_RULES],
      denyTools: [...READ_ONLY_INSPECT_DENY_RULES],
    };
  }
  return {
    allowTools: [...READ_ONLY_INSPECT_ALLOW_RULES, ...normalized],
    denyTools: READ_ONLY_INSPECT_DENY_RULES.filter((rule) => rule !== 'call_mcp_tool'),
  };
}

/** Runs a strictly read-only Antigravity (`agy`) evaluator with structured JSON output inside a validated non-symlink directory. */
export async function invokeAgyReadOnlyJson(req: AgyReadOnlyJsonRequest, deps: AgyRunnerDeps = {}): Promise<RunnerSuccess> {
  const cwd = assertExistingNonSymlinkDir(req.cwd, 'Read-only agy');
  const allowCommands = req.allowCommands !== false;
  const inspectPerms = allowCommands ? buildReadOnlyInspectPermissions(req.allowMcpTools) : undefined;
  const { parsedJson, observedModel, usage } = await executeAgyProcess({
    cwd, model: req.model, effort: req.effort, prompt: req.prompt, jsonSchema: req.jsonSchema,
    timeoutMs: req.timeoutMs, allowEdits: false,
    ...(req.hardTimeoutMs !== undefined ? { hardTimeoutMs: req.hardTimeoutMs } : {}),
    ...(req.onSoftTimeout ? { onSoftTimeout: req.onSoftTimeout } : {}),
    ...(req.onProgress ? { onProgress: req.onProgress } : {}),
    ...(req.signal ? { signal: req.signal } : {}),
    ...(req.mode ? { mode: req.mode } : {}),
    ...(inspectPerms ? { allowTools: inspectPerms.allowTools, denyTools: inspectPerms.denyTools } : { denyTools: READ_ONLY_STAGED_DENY_RULES }),
    env: req.env ?? process.env, deps,
  });
  return { parsedJson, observedModel, ...(usage ? { usage } : {}) };
}
