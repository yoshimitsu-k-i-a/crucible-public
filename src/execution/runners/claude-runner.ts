import * as fs from 'node:fs';
import * as path from 'node:path';
import type { spawn } from 'node:child_process';
import { isPlainObject, nonNeg, normalizeWinPath, posUsd } from '../../config.js';
import type { ModelUsageBucket, RunnerRequest, RunnerSuccess, SurgeonProgressEvent, SurgeonRequest, SurgeonResult, TokenUsage } from '../../types.js';
import { SURGEON_JSON_SCHEMA } from './agy-runner.js';
import { extractJsonValue, ProcessRunError, requireProviderBinary, runChildProcess, VisualEvaluationUnavailableError, withTempDir } from './process-runner.js';

export interface ClaudeRunnerDeps { executablePath?: string; spawnImpl?: typeof spawn; }
export interface ParsedClaudeStreamOutput {
  structuredOutput?: unknown;
  resultText: string;
  observedModel: string | null;
  sessionId: string | null;
  observedFiles: string[];
  isError: boolean;
  errorMessage: string | null;
  hasCompleteResult: boolean;
  usage?: TokenUsage;
}

export const CLAUDE_SURGEON_SETTINGS: Readonly<Record<string, unknown>> = {
  permissions: { blockWritesOutsideWorkingDirectories: true },
};

const CLAUDE_WRITE_TOOL_NAMES = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const dirKey = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
const trimStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

function assertExistingNonSymlinkDir(dirPath: string, label: string): string {
  if (typeof dirPath !== 'string' || !dirPath.trim()) {
    throw new Error(`${label} must be a non-symlink directory: ${dirPath}`);
  }
  const normalized = normalizeWinPath(dirPath);
  let st: fs.Stats;
  try { st = fs.lstatSync(normalized); } catch {
    throw new Error(`${label} must be a non-symlink directory: ${dirPath}`);
  }
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw new Error(`${label} must be a non-symlink directory: ${dirPath}`);
  }
  return normalized;
}

function validateClaudeResumeSessionId(raw?: string): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('-') || /[\r\n\0]/.test(trimmed)) {
    throw new Error(`Invalid Claude resume session ID: "${raw}".`);
  }
  return trimmed;
}

function buildClaudeEffortArgs(effort: string): string[] {
  const trimmed = effort.trim();
  if (!trimmed || trimmed.toLowerCase() === 'default') return [];
  return ['--effort', trimmed];
}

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

function normalizeObservedFilePath(rawVal: string, baseDir?: string): string {
  const val = rawVal.trim();
  const isAbs = path.isAbsolute(val) || /^[a-zA-Z]:[\\/]/.test(val) || val.startsWith('/') || val.startsWith('\\');
  if (baseDir && isAbs) {
    const rel = path.relative(baseDir, val);
    const relPosix = rel.replace(/\\/g, '/');
    if (relPosix && !relPosix.startsWith('..') && !path.isAbsolute(rel) && !path.posix.isAbsolute(relPosix) && !/^[a-zA-Z]:/.test(relPosix)) {
      return relPosix;
    }
  }
  return val.replace(/\\/g, '/').replace(/^\.\//, '');
}

function extractClaudeUsage(record: Record<string, unknown>): TokenUsage | undefined {
  const buckets: ModelUsageBucket[] = [];
  if (isPlainObject(record['modelUsage'])) {
    for (const [model, raw] of Object.entries(record['modelUsage'])) {
      if (!isPlainObject(raw)) continue;
      const inputTokens = nonNeg(raw['input_tokens'] ?? raw['inputTokens']);
      const cachedInputTokens = nonNeg(raw['cache_read_input_tokens'] ?? raw['cacheReadInputTokens']);
      const cacheCreationTokens = nonNeg(raw['cache_creation_input_tokens'] ?? raw['cacheCreationInputTokens']);
      const outputTokens = nonNeg(raw['output_tokens'] ?? raw['outputTokens']);
      const reportedCostUsd = posUsd(raw['costUSD'] ?? raw['cost_usd'] ?? raw['reportedCostUsd']);
      if (inputTokens + cachedInputTokens + cacheCreationTokens + outputTokens > 0 || reportedCostUsd !== undefined) {
        buckets.push({ model, inputTokens, cachedInputTokens, ...(cacheCreationTokens > 0 ? { cacheCreationTokens } : {}), outputTokens, ...(reportedCostUsd !== undefined ? { reportedCostUsd } : {}) });
      }
    }
  }
  const u = isPlainObject(record['usage']) ? record['usage'] : undefined;
  const uIn = u ? nonNeg(u['input_tokens'] ?? u['inputTokens']) : 0;
  const uCacheRead = u ? nonNeg(u['cache_read_input_tokens'] ?? u['cacheReadInputTokens']) : 0;
  const uCacheWrite = u ? nonNeg(u['cache_creation_input_tokens'] ?? u['cacheCreationInputTokens']) : 0;
  const uOut = u ? nonNeg(u['output_tokens'] ?? u['outputTokens']) : 0;
  const bucketTokens = buckets.reduce((s, b) => s + b.inputTokens + b.cachedInputTokens + (b.cacheCreationTokens ?? 0) + b.outputTokens, 0);
  const inputTokens = bucketTokens > 0 ? buckets.reduce((s, b) => s + b.inputTokens, 0) : uIn;
  const cachedInputTokens = bucketTokens > 0 ? buckets.reduce((s, b) => s + b.cachedInputTokens, 0) : uCacheRead;
  const cacheCreationTokens = bucketTokens > 0 ? buckets.reduce((s, b) => s + (b.cacheCreationTokens ?? 0), 0) : uCacheWrite;
  const outputTokens = bucketTokens > 0 ? buckets.reduce((s, b) => s + b.outputTokens, 0) : uOut;
  const bucketUsd = buckets.some((b) => b.reportedCostUsd !== undefined) ? buckets.reduce((s, b) => s + (b.reportedCostUsd ?? 0), 0) : undefined;
  const reportedCostUsd = posUsd(record['total_cost_usd'] ?? record['reportedCostUsd']) ?? bucketUsd;
  if (inputTokens + cachedInputTokens + cacheCreationTokens + outputTokens <= 0 && reportedCostUsd === undefined) return undefined;
  return { inputTokens, cachedInputTokens, ...(cacheCreationTokens > 0 ? { cacheCreationTokens } : {}), outputTokens, ...(reportedCostUsd !== undefined ? { reportedCostUsd } : {}), ...(buckets.length > 0 ? { modelBreakdown: buckets } : {}) };
}

/**
 * Builds isolated headless arguments for Claude Code CLI.
 * Intentionally avoids `--bare` so local OAuth (`~/.claude/.credentials.json`) remains usable,
 * while disabling customizations, MCP, tools, session persistence, and slash commands.
 */
export function buildClaudeArgs(params: { model: string; effort: string; jsonSchema: Record<string, unknown> }): string[] {
  return [
    '-p', '--safe-mode', '--strict-mcp-config', '--no-session-persistence', '--disable-slash-commands',
    '--tools', '', '--permission-prompts', 'none', '--model', params.model, '--effort', params.effort,
    '--output-format', 'json', '--json-schema', JSON.stringify(params.jsonSchema),
  ];
}

/** Builds Claude Code CLI arguments for Worktree Surgeon execution with OAuth, stream-json, and settings isolation. */
export function buildClaudeSurgeonArgs(params: {
  model: string; effort: string; settingsFilePath: string; jsonSchema?: Record<string, unknown>; resumeSessionId?: string;
}): string[] {
  const resumeId = validateClaudeResumeSessionId(params.resumeSessionId);
  return [
    '-p', '--safe-mode', '--strict-mcp-config', '--disable-slash-commands',
    '--dangerously-skip-permissions', '--tools', 'default',
    '--settings', params.settingsFilePath,
    '--model', params.model,
    ...buildClaudeEffortArgs(params.effort),
    '--output-format', 'stream-json', '--verbose',
    '--json-schema', JSON.stringify(params.jsonSchema ?? SURGEON_JSON_SCHEMA),
    ...(resumeId ? ['--resume', resumeId] : []),
  ];
}

function extractClaudeToolDetail(input: Record<string, unknown>, baseDir?: string): string | undefined {
  const cmd = trimStr(input['command']);
  if (cmd) return collapseLine(cmd, 80);
  for (const key of ['file_path', 'notebook_path', 'path'] as const) {
    const val = trimStr(input[key]);
    if (val) return formatPathDetail(val, baseDir);
  }
  for (const key of ['pattern', 'query', 'glob', 'description'] as const) {
    const val = trimStr(input[key]);
    if (val) return collapseLine(val, 80);
  }
  return undefined;
}

function extractToolResultErrorText(block: Record<string, unknown>): string | undefined {
  const content = block['content'];
  if (typeof content === 'string') {
    const trimmed = content.trim();
    return trimmed ? collapseLine(trimmed, 80) : undefined;
  }
  if (Array.isArray(content)) {
    const text = content
      .filter((c): c is Record<string, unknown> => isPlainObject(c) && typeof c['text'] === 'string')
      .map((c) => String(c['text']).trim())
      .filter(Boolean)
      .join(' ');
    return text ? collapseLine(text, 80) : undefined;
  }
  return undefined;
}

/** Parses one `claude --output-format stream-json --verbose` NDJSON line into a lightweight progress event. */
export function parseClaudeStreamProgressLine(line: string, baseDir?: string): SurgeonProgressEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let rec: unknown;
  try { rec = JSON.parse(trimmed); } catch { return null; }
  if (!isPlainObject(rec)) return null;

  const type = rec['type'];
  if ((type === 'system' && rec['subtype'] === 'init') || type === 'init') {
    const sessionId = trimStr(rec['session_id']);
    const model = trimStr(rec['model']);
    if (!sessionId && !model) return null;
    return {
      kind: 'init',
      ...(sessionId ? { conversationId: sessionId } : {}),
      ...(model ? { model } : {}),
    };
  }

  if (type === 'assistant' && isPlainObject(rec['message']) && Array.isArray(rec['message']['content'])) {
    for (const block of rec['message']['content']) {
      if (!isPlainObject(block) || block['type'] !== 'tool_use') continue;
      const toolName = trimStr(block['name']);
      if (!toolName || toolName === 'StructuredOutput') continue;
      const input = isPlainObject(block['input']) ? block['input'] : {};
      const detail = extractClaudeToolDetail(input, baseDir);
      return {
        kind: 'tool',
        toolName,
        state: 'running',
        ...(detail ? { detail } : {}),
      };
    }
    return null;
  }

  if (type === 'user' && isPlainObject(rec['message']) && Array.isArray(rec['message']['content'])) {
    for (const block of rec['message']['content']) {
      if (!isPlainObject(block) || block['type'] !== 'tool_result' || block['is_error'] !== true) continue;
      const detail = extractToolResultErrorText(block);
      return {
        kind: 'tool',
        toolName: 'tool_result',
        state: 'error',
        ...(detail ? { detail } : {}),
      };
    }
    return null;
  }

  if (type === 'result') {
    const sessionId = trimStr(rec['session_id']);
    return {
      kind: 'result',
      ...(sessionId ? { conversationId: sessionId } : {}),
      isError: Boolean(rec['is_error']),
    };
  }

  return null;
}

function aggregateClaudeMessageUsage(snapshots: ReadonlyMap<string, Record<string, unknown>>): TokenUsage | undefined {
  if (snapshots.size === 0) return undefined;
  let inputTokens = 0, cachedInputTokens = 0, cacheCreationTokens = 0, outputTokens = 0;
  for (const u of snapshots.values()) {
    inputTokens += nonNeg(u['input_tokens'] ?? u['inputTokens']);
    cachedInputTokens += nonNeg(u['cache_read_input_tokens'] ?? u['cacheReadInputTokens']);
    cacheCreationTokens += nonNeg(u['cache_creation_input_tokens'] ?? u['cacheCreationInputTokens']);
    outputTokens += nonNeg(u['output_tokens'] ?? u['outputTokens']);
  }
  if (inputTokens + cachedInputTokens + cacheCreationTokens + outputTokens <= 0) return undefined;
  return { inputTokens, cachedInputTokens, ...(cacheCreationTokens > 0 ? { cacheCreationTokens } : {}), outputTokens };
}

/** Parses `claude --output-format stream-json --verbose` NDJSON stdout into structured output, files, model, session, and usage. */
export function parseClaudeStreamJson(rawStdout: string, baseDir?: string): ParsedClaudeStreamOutput {
  let sessionId: string | null = null;
  let initModel: string | null = null;
  let assistantModel: string | null = null;
  let resultModel: string | null = null;
  let resultModelUsageKey: string | null = null;
  let structuredOutput: unknown;
  let structuredToolFallback: unknown;
  let resultText = '';
  let lastAssistantText = '';
  let isError = false;
  let errorMessage: string | null = null;
  let hasCompleteResult = false;
  let resultUsage: TokenUsage | undefined;
  const assistantUsageByMsgId = new Map<string, Record<string, unknown>>();
  let syntheticMsgIdx = 0;
  const observedFiles: string[] = [];
  const seenFiles = new Set<string>();

  const processRecord = (rec: Record<string, unknown>): void => {
    const sid = trimStr(rec['session_id']);
    if (sid) sessionId = sid;

    const type = rec['type'];
    if ((type === 'system' && rec['subtype'] === 'init') || type === 'init') {
      const m = trimStr(rec['model']);
      if (m) initModel = m;
      return;
    }

    if (type === 'assistant' && isPlainObject(rec['message'])) {
      const msg = rec['message'];
      const m = trimStr(msg['model']);
      if (m) assistantModel = m;
      if (isPlainObject(msg['usage'])) {
        const msgId = trimStr(msg['id']) ?? `__anon_${syntheticMsgIdx++}`;
        assistantUsageByMsgId.set(msgId, msg['usage']);
      }
      if (Array.isArray(msg['content'])) {
        const textParts: string[] = [];
        for (const block of msg['content']) {
          if (!isPlainObject(block)) continue;
          if (block['type'] === 'text' && typeof block['text'] === 'string' && block['text'].trim()) {
            textParts.push(block['text']);
          } else if (block['type'] === 'tool_use') {
            const toolName = trimStr(block['name']);
            const input = isPlainObject(block['input']) ? block['input'] : undefined;
            if (toolName === 'StructuredOutput' && input) {
              structuredToolFallback = input;
            } else if (toolName && CLAUDE_WRITE_TOOL_NAMES.has(toolName) && input) {
              const rawPath = trimStr(input['file_path'] ?? input['notebook_path'] ?? input['path']);
              if (rawPath) {
                const normPath = normalizeObservedFilePath(rawPath, baseDir);
                if (normPath && !seenFiles.has(normPath)) {
                  seenFiles.add(normPath);
                  observedFiles.push(normPath);
                }
              }
            }
          }
        }
        if (textParts.length > 0) lastAssistantText = textParts.join('\n');
      }
      return;
    }

    if (type === 'result') {
      hasCompleteResult = true;
      isError = Boolean(rec['is_error']);
      const muKeys = isPlainObject(rec['modelUsage']) ? Object.keys(rec['modelUsage']) : [];
      const firstMuKey = muKeys[0]?.trim();
      if (firstMuKey) resultModelUsageKey = firstMuKey;
      const rm = trimStr(rec['model']);
      if (rm) resultModel = rm;
      resultUsage = extractClaudeUsage(rec) ?? resultUsage;
      if (isError) {
        const errParts = [
          typeof rec['result'] === 'string' ? rec['result'].trim() : '',
          Array.isArray(rec['errors']) ? rec['errors'].map((e) => (typeof e === 'string' ? e.trim() : '')).filter(Boolean).join('; ') : '',
        ].filter(Boolean);
        errorMessage = errParts.join(' | ') || 'Claude returned is_error=true';
      } else {
        if (rec['structured_output'] !== undefined && rec['structured_output'] !== null) {
          structuredOutput = rec['structured_output'];
        }
        if (typeof rec['result'] === 'string' && rec['result'].trim()) {
          resultText = rec['result'];
        }
      }
    }
  };

  for (const rawLine of rawStdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let parsedLine: unknown;
    try { parsedLine = JSON.parse(trimmed); } catch { continue; }
    if (Array.isArray(parsedLine)) {
      for (const item of parsedLine) {
        if (isPlainObject(item)) processRecord(item);
      }
    } else if (isPlainObject(parsedLine)) {
      processRecord(parsedLine);
    }
  }

  const finalStructured = structuredOutput !== undefined
    ? structuredOutput
    : !isError && structuredToolFallback !== undefined
      ? structuredToolFallback
      : undefined;
  const finalResultText = resultText || (!isError ? lastAssistantText : '');
  const observedModel = resultModelUsageKey ?? resultModel ?? assistantModel ?? initModel;
  const usage = resultUsage ?? aggregateClaudeMessageUsage(assistantUsageByMsgId);

  return {
    ...(finalStructured !== undefined ? { structuredOutput: finalStructured } : {}),
    resultText: finalResultText,
    observedModel,
    sessionId,
    observedFiles,
    isError,
    errorMessage,
    hasCompleteResult,
    ...(usage ? { usage } : {}),
  };
}

export function parseClaudeJsonOutput(rawStdout: string, rawStderr: string, exitCode: number | null): RunnerSuccess {
  const trimmed = rawStdout.trim();
  if (!trimmed) throw new ProcessRunError(`claude exited with code ${String(exitCode)}: ${rawStderr.trim() || 'empty output'}`, { exitCode, stdout: rawStdout, stderr: rawStderr });

  let envelope: unknown;
  try { envelope = JSON.parse(trimmed); } catch {
    if (exitCode !== 0) throw new ProcessRunError(`claude exited with code ${String(exitCode)}: ${(rawStderr || trimmed).trim()}`, { exitCode, stdout: rawStdout, stderr: rawStderr });
    return { parsedJson: extractJsonValue(trimmed), observedModel: null };
  }

  const record = Array.isArray(envelope)
    ? ([...envelope].reverse().find((e) => isPlainObject(e) && e['type'] === 'result') as Record<string, unknown> | undefined)
    : isPlainObject(envelope) ? envelope : undefined;
  if (!record) throw new ProcessRunError('claude returned unexpected JSON envelope.', { exitCode, stdout: rawStdout, stderr: rawStderr });

  if (Boolean(record['is_error']) || (exitCode !== 0 && record['structured_output'] === undefined)) {
    const errText = [typeof record['result'] === 'string' ? record['result'] : '', Array.isArray(record['errors']) ? record['errors'].join('; ') : '', rawStderr].filter(Boolean).join(' | ');
    throw new ProcessRunError(`claude failed (code ${String(exitCode)}): ${errText || trimmed}`, { exitCode, stdout: rawStdout, stderr: rawStderr });
  }

  const modelKeys = isPlainObject(record['modelUsage']) ? Object.keys(record['modelUsage']) : [];
  const observedModel = modelKeys[0] ?? (typeof record['model'] === 'string' && record['model'].trim() ? record['model'].trim() : null);
  const usage = extractClaudeUsage(record);
  const parsedJson = record['structured_output'] !== undefined && record['structured_output'] !== null
    ? record['structured_output']
    : typeof record['result'] === 'string' && record['result'].trim()
      ? extractJsonValue(record['result'])
      : record;
  return { parsedJson, observedModel, ...(usage ? { usage } : {}) };
}

/** Runs Claude Code CLI in an isolated empty directory with tools and repo context stripped. */
export async function invokeClaudeRunner(req: RunnerRequest, deps: ClaudeRunnerDeps = {}): Promise<RunnerSuccess> {
  if (req.visualAttachments?.length) {
    throw new VisualEvaluationUnavailableError(
      'Visual evaluation unavailable: provider "claude" runs in `--tools ""` prompt-only mode and cannot process image inputs.',
    );
  }
  const env = req.env ?? process.env;
  const exe = requireProviderBinary('claude', deps.executablePath, env);
  return withTempDir('crucible-claude-', async (emptyCwd) => {
    const result = await runChildProcess({
      command: exe, args: buildClaudeArgs({ model: req.model, effort: req.effort, jsonSchema: req.jsonSchema }),
      cwd: emptyCwd, env, stdinText: req.prompt, timeoutMs: req.timeoutMs, ...(deps.spawnImpl ? { spawnImpl: deps.spawnImpl } : {}),
    });
    const success = parseClaudeJsonOutput(result.stdout, result.stderr, result.exitCode);
    return { parsedJson: success.parsedJson, observedModel: success.observedModel ?? `${req.model}/${req.effort}`, ...(success.usage ? { usage: success.usage } : {}) };
  });
}

function attachClaudeErrorMeta(
  err: ProcessRunError,
  rawStdout: string,
  baseDir: string,
  fallbackModel: string,
  resumeSessionId?: string,
): ProcessRunError {
  try {
    const partial = parseClaudeStreamJson(rawStdout, baseDir);
    err.conversationId = partial.sessionId ?? resumeSessionId ?? null;
    err.observedModel = partial.observedModel ?? fallbackModel;
    if (partial.usage) err.usage = partial.usage;
  } catch {
    err.conversationId = resumeSessionId ?? null;
    err.observedModel = fallbackModel;
  }
  return err;
}

function forwardClaudeStreamProgress(line: string, baseDir: string, onProgress?: (event: SurgeonProgressEvent) => void): void {
  if (!onProgress) return;
  const evt = parseClaudeStreamProgressLine(line, baseDir);
  if (!evt) return;
  try { onProgress(evt); } catch { /* ignore listener errors */ }
}

/** Runs Claude Code CLI as a headless Worktree Chief Surgeon confined to the worktree via temporary `--settings`. */
export async function invokeClaudeSurgeon(req: SurgeonRequest, deps: ClaudeRunnerDeps = {}): Promise<SurgeonResult> {
  const wt = assertExistingNonSymlinkDir(req.worktreePath, 'Surgeon worktree');
  const resumeSessionId = validateClaudeResumeSessionId(req.resumeConversationId);
  const env = req.env ?? process.env;
  const exe = requireProviderBinary('claude', deps.executablePath, env);
  const fallbackModel = `${req.model}/${req.effort}`;

  return withTempDir('crucible-claude-surgeon-', async (settingsDir) => {
    const settingsFilePath = path.join(settingsDir, 'settings.json');
    fs.writeFileSync(settingsFilePath, JSON.stringify(CLAUDE_SURGEON_SETTINGS), 'utf8');
    const args = buildClaudeSurgeonArgs({
      model: req.model,
      effort: req.effort,
      settingsFilePath,
      ...(resumeSessionId ? { resumeSessionId } : {}),
    });

    const result = await runChildProcess({
      command: exe,
      args,
      cwd: wt,
      env,
      stdinText: req.prompt,
      timeoutMs: req.timeoutMs,
      ...(req.hardTimeoutMs !== undefined ? { hardTimeoutMs: req.hardTimeoutMs } : {}),
      ...(req.onSoftTimeout ? { onSoftTimeout: req.onSoftTimeout } : {}),
      ...(deps.spawnImpl ? { spawnImpl: deps.spawnImpl } : {}),
      ...(req.onProgress ? { onStdoutLine: (line: string) => forwardClaudeStreamProgress(line, wt, req.onProgress) } : {}),
    }).catch((err: unknown) => {
      throw err instanceof ProcessRunError ? attachClaudeErrorMeta(err, err.stdout, wt, fallbackModel, resumeSessionId) : err;
    });

    const parsed = parseClaudeStreamJson(result.stdout, wt);
    if (parsed.isError) {
      const detail = [parsed.errorMessage, result.stderr.trim()].filter(Boolean).join(' | ');
      throw attachClaudeErrorMeta(new ProcessRunError(`claude failed (code ${String(result.exitCode)}): ${detail}`, result), result.stdout, wt, fallbackModel, resumeSessionId);
    }
    if (!parsed.hasCompleteResult || (result.exitCode !== 0 && parsed.structuredOutput === undefined)) {
      const detail = (result.stderr || parsed.resultText || result.stdout).trim();
      throw attachClaudeErrorMeta(
        new ProcessRunError(`claude exited with code ${String(result.exitCode)}${detail ? `: ${detail}` : ''}`, result),
        result.stdout, wt, fallbackModel, resumeSessionId,
      );
    }

    let parsedJson: unknown;
    try {
      parsedJson = parsed.structuredOutput !== undefined
        ? parsed.structuredOutput
        : extractJsonValue(parsed.resultText || result.stdout);
      if (!isPlainObject(parsedJson)) throw new Error('Surgeon output must be a JSON object.');
    } catch (err: unknown) {
      throw attachClaudeErrorMeta(
        new ProcessRunError(`${err instanceof Error ? err.message : String(err)} ${result.stderr}`.trim(), result),
        result.stdout, wt, fallbackModel, resumeSessionId,
      );
    }

    const summary = typeof parsedJson['summary'] === 'string' ? parsedJson['summary'].trim() : '';
    if (!summary) {
      throw attachClaudeErrorMeta(new ProcessRunError('Surgeon output requires a non-empty summary.', result), result.stdout, wt, fallbackModel, resumeSessionId);
    }
    const rawFilesTouched = Array.isArray(parsedJson['filesTouched'])
      ? parsedJson['filesTouched'].filter((f): f is string => typeof f === 'string').map((f) => f.trim()).filter(Boolean)
      : [];
    const filesTouched = rawFilesTouched.length > 0 ? rawFilesTouched : parsed.observedFiles;
    return {
      summary,
      filesTouched,
      conversationId: parsed.sessionId ?? resumeSessionId ?? null,
      observedModel: parsed.observedModel ?? fallbackModel,
      ...(parsed.usage ? { usage: parsed.usage } : {}),
    };
  });
}
