import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ChatAttachment } from './chat-store.js';
import { SAFE_MODEL_ID_RE } from './model-routing.js';
import { resolveWorkspacePaths } from '../shared/project-paths.js';

export interface DeltaStepMeta {
  stepIndex?: number | undefined;
  stepId?: string | undefined;
}

export type AgyStreamEvent =
  | { kind: 'init'; conversationId: string | null; model: string | null }
  | {
      kind: 'tool';
      stepIndex: number;
      state: 'running' | 'done' | 'error';
      toolName: string;
      detail: string;
      output: string;
      durationSec?: number | undefined;
      targetPath?: string | undefined;
      subagentConversationId?: string | undefined;
      parentConversationId?: string | undefined;
      conversationId?: string | undefined;
    }
  | {
      kind: 'delta';
      text: string;
      stepIndex?: number | undefined;
      stepId?: string | undefined;
      usage?: { contextTokens: number; durationSec?: number | undefined; thinkingTokens?: number | undefined } | undefined;
    }
  | { kind: 'step_done'; stepIndex?: number | undefined; stepId?: string | undefined }
  | { kind: 'usage'; contextTokens: number; durationSec?: number | undefined; thinkingTokens?: number | undefined }
  | {
      kind: 'result';
      conversationId: string | null;
      response: string;
      isError: boolean;
      error?: string | undefined;
      durationSec?: number | undefined;
      usage?: { inputTokens: number; cachedInputTokens: number; outputTokens: number; contextTokens: number } | undefined;
    };

export type ParsedSlashCommand =
  | { kind: 'help' }
  | { kind: 'compact' }
  | { kind: 'model'; model?: string | undefined }
  | {
      kind: 'cli';
      command: 'overview' | 'cost' | 'diagnose' | 'stats' | 'verify' | 'run' | 'review' | 'merge' | 'abort' | 'cancel' | 'revert' | 'knowledge';
      cliArgs: string[];
      slug?: string | undefined;
      providerBadge?: 'cli' | undefined;
    }
  | { kind: 'unknown'; command: string }
  | { kind: 'error'; error: string };

export interface AgyJsonProgressEvent {
  kind: 'init' | 'thinking' | 'tool' | 'delta' | 'step_done' | 'usage';
  label?: string | undefined;
  conversationId?: string | null | undefined;
}

export interface StartAgyJsonTurnParams {
  repoRoot: string;
  model: string;
  prompt: string;
  jsonSchema: Record<string, unknown>;
  agyPath?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  executablePath?: string | undefined;
  spawnImpl?: typeof spawn | undefined;
  onInit?: ((evt: Extract<AgyStreamEvent, { kind: 'init' }>) => void) | undefined;
  onActivity?: ((evt: Extract<AgyStreamEvent, { kind: 'tool' }>) => void) | undefined;
  onProgress?: ((evt: AgyJsonProgressEvent) => void) | undefined;
  onDone?: ((res: { parsedJson: unknown; conversationId: string | null; rawText: string }) => void) | undefined;
  onError?: ((message: string, details?: { exitCode?: number | null | undefined; stderr?: string | undefined }) => void) | undefined;
  onCancel?: (() => void) | undefined;
}

export interface RunHandle {
  cancel(): void;
}

export interface StartAgyTurnParams {
  noServer?: boolean;
  /** Wait for conversation persistence before starting a new process on this ID. */
  resumeRequestPrefix?: string;
  repoRoot: string;
  cwdOverride?: string | undefined;
  skipPermissions?: boolean | undefined;
  permissionAllowRules?: readonly string[] | undefined;
  model: string;
  prompt: string;
  conversationId?: string | undefined;
  chatSessionId?: string | undefined;
  agyPath?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  executablePath?: string | undefined;
  spawnImpl?: typeof spawn | undefined;
  onInit?: ((evt: Extract<AgyStreamEvent, { kind: 'init' }>) => void) | undefined;
  onActivity?: ((evt: Extract<AgyStreamEvent, { kind: 'tool' }>) => void) | undefined;
  onDelta?: ((text: string, meta?: DeltaStepMeta) => void) | undefined;
  onStepDone?: (() => void) | undefined;
  onUsage?: ((evt: Extract<AgyStreamEvent, { kind: 'usage' }>) => void) | undefined;
  onDone?: ((evt: Extract<AgyStreamEvent, { kind: 'result' }>) => void) | undefined;
  onError?: ((message: string, details?: { exitCode?: number | null | undefined; stderr?: string | undefined }) => void) | undefined;
  onCancel?: (() => void) | undefined;
}

export interface SlashCommandResultMeta {
  attachments?: ChatAttachment[] | undefined;
  suggestedCommands?: SuggestedSlashCommand[] | undefined;
  autoAccepted?: boolean | undefined;
}

export interface StartSlashCommandParams {
  repoRoot: string;
  parsed: ParsedSlashCommand;
  chatSessionId?: string | undefined;
  attachments?: readonly ChatAttachment[] | undefined;
  cliPath?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  spawnImpl?: typeof spawn | undefined;
  onActivity?: ((note: string) => void) | undefined;
  onDone?: ((markdown: string, meta?: SlashCommandResultMeta) => void) | undefined;
  onError?: ((message: string, details?: { exitCode?: number | null | undefined; stderr?: string | undefined; markdown?: string | undefined; attachments?: ChatAttachment[] | undefined; suggestedCommands?: SuggestedSlashCommand[] | undefined }) => void) | undefined;
  onCancel?: (() => void) | undefined;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const nonNeg = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const safeConvId = (v: unknown): string | undefined => {
  const s = strOrNull(v);
  return s && /^[A-Za-z0-9._-]+$/.test(s) && !s.includes('..') ? s : undefined;
};
const trunc = (s: string, max = 48): string => { const pts = Array.from(s.replace(/\s+/g, ' ').trim()); return pts.length <= max ? pts.join('') : `${pts.slice(0, max - 1).join('')}…`; };

function extractDurationSec(obj: Record<string, unknown>): number | undefined {
  if (typeof obj['duration_sec'] === 'number' && Number.isFinite(obj['duration_sec'])) return obj['duration_sec'];
  if (typeof obj['durationSec'] === 'number' && Number.isFinite(obj['durationSec'])) return obj['durationSec'];
  if (typeof obj['duration_ms'] === 'number' && Number.isFinite(obj['duration_ms'])) return obj['duration_ms'] / 1000;
  if (typeof obj['durationMs'] === 'number' && Number.isFinite(obj['durationMs'])) return obj['durationMs'] / 1000;
  return undefined;
}

/**
 * Resolves the Node.js runtime executable for spawning CLI scripts without
 * launching a GUI Electron host binary (e.g. `Code.exe`) on Windows when `node.exe` is on PATH.
 */
export function resolveNodeRuntimeExecutable(
  env: NodeJS.ProcessEnv,
  execPath = process.execPath,
  platform: NodeJS.Platform = process.platform,
): { command: string; useElectronAsNode: boolean } {
  if (platform === 'win32' && path.win32.basename(execPath).toLowerCase() !== 'node.exe') {
    const pathVal = env['PATH'] ?? env['Path'] ?? '';
    for (const rawDir of pathVal.split(';')) {
      const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
      if (!dir) continue;
      const candidate = path.join(dir, 'node.exe');
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return { command: candidate, useElectronAsNode: false };
        }
      } catch { /* ignore invalid or inaccessible PATH entries */ }
    }
  }
  return { command: execPath, useElectronAsNode: true };
}

export function resolveCliPath(cliPath?: string): string | undefined {
  const explicit = cliPath?.trim();
  if (explicit) return explicit;
  const root = path.resolve(__dirname, '../../cli');
  return fs.existsSync(path.join(root, 'package.json')) ? path.join(root, 'dist', 'cli.js') : undefined;
}

export function resolveNodeCliArgs(
  args: string[],
  cliPath?: string,
  env: NodeJS.ProcessEnv = process.env,
  execPath = process.execPath,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
  const baseEnv: NodeJS.ProcessEnv = { ...env };
  const runtime = resolveNodeRuntimeExecutable(baseEnv, execPath, platform);
  const runtimeEnv: NodeJS.ProcessEnv = runtime.useElectronAsNode
    ? { ...baseEnv, ELECTRON_RUN_AS_NODE: '1' }
    : { ...baseEnv };
  if (!runtime.useElectronAsNode) {
    delete runtimeEnv['ELECTRON_RUN_AS_NODE'];
  }

  const explicit = resolveCliPath(cliPath);
  if (explicit) return { command: runtime.command, args: [explicit, ...args], env: runtimeEnv };
  const pathVal = baseEnv['PATH'] ?? baseEnv['Path'] ?? '';
  const pathSep = platform === 'win32' ? ';' : path.delimiter;
  const binNames = platform === 'win32' ? ['crucible.cmd', 'crucible'] : ['crucible'];
  for (const rawDir of pathVal.split(pathSep)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    for (const bin of binNames) {
      const binPath = path.join(dir, bin);
      if (!fs.existsSync(binPath)) continue;
      const candidates = [path.join(dir, 'node_modules', 'crucible', 'dist', 'cli.js'), path.resolve(dir, '..', 'lib', 'node_modules', 'crucible', 'dist', 'cli.js')];
      try { const real = fs.realpathSync(binPath); if (real.endsWith('.js') || real.endsWith('.mjs')) candidates.push(real); } catch { /* ignore */ }
      const hit = candidates.find((c) => fs.existsSync(c));
      if (hit) return { command: runtime.command, args: [hit, ...args], env: runtimeEnv };
    }
  }
  return { command: 'crucible', args: [...args], env: baseEnv };
}

export const WIN_CMD_META_RE = /[\r\n\0&|<>^%]/;

/** Wraps Windows `crucible` / `.cmd` / `.bat` invocations in `cmd.exe /d /c` and rejects shell metacharacters. */
export function resolveWindowsSafeSpawn(
  command: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): { cmd: string; cmdArgs: string[]; wrappedCmd: boolean } {
  const useCmd = platform === 'win32' && (command === 'crucible' || /\.(?:cmd|bat)$/i.test(command));
  if (!useCmd) return { cmd: command, cmdArgs: [...args], wrappedCmd: false };
  if (args.some((a) => WIN_CMD_META_RE.test(a))) {
    throw new Error('Set `crucible.cliPath` or select a direct executable to pass special characters safely.');
  }
  const comSpec = env?.['ComSpec'] || process.env['ComSpec'] || 'cmd.exe';
  return { cmd: comSpec, cmdArgs: ['/d', '/c', command, ...args], wrappedCmd: true };
}

export function resolveAgyBinary(explicitPath?: string, env: NodeJS.ProcessEnv = process.env, homeDir = os.homedir()): string | null {
  const explicit = explicitPath?.trim();
  if (explicit) return explicit;
  const envPath = env['CRUCIBLE_AGY_PATH']?.trim();
  if (envPath) return envPath;
  const isWin = process.platform === 'win32';
  const rawPath = env['PATH'] ?? env['Path'] ?? '';
  const names = isWin ? ['agy.exe', 'agy.cmd', 'agy'] : ['agy'];
  for (const rawDir of rawPath.split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
  }
  const known = path.join(homeDir, '.gemini', 'bin', isWin ? 'agy.exe' : 'agy');
  return fs.existsSync(known) && fs.statSync(known).isFile() ? known : null;
}

const AGY_ORCHESTRATOR_EFFORT_LABELS: Record<string, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
};

const CHAT_ORCHESTRATOR_PATTERNS: ReadonlyArray<{
  re: RegExp;
  cliModel: string;
  plannerPrefix: string;
}> = [
  { re: /^gemini-pro-orchestrator-neon-(low|medium|high|xhigh)$/, cliModel: 'gemini-pro-orchestrator-neon', plannerPrefix: 'Gemini 4 Neon' },
  { re: /^gemini-pro-orchestrator-carbon-(low|medium|high)$/, cliModel: 'gemini-pro-orchestrator', plannerPrefix: 'Gemini 4 Carbon' },
  { re: /^orchestrator-claude-opus-5-5-(low|medium|high)$/, cliModel: 'gemini-pro-orchestrator', plannerPrefix: 'Claude Opus 5.5' },
];

/** Maps Crucible Orchestrator effort-suffixed IDs to base `agy` `--model` slugs and inline `--settings` planner JSON. */
export function resolveChatAgyModelArgs(model: string): { cliModel: string; settingsJson?: string } {
  const raw = model.trim();
  const lower = raw.toLowerCase();
  for (const entry of CHAT_ORCHESTRATOR_PATTERNS) {
    const match = entry.re.exec(lower);
    if (!match) continue;
    const effort = match[1];
    const effortLabel = effort ? AGY_ORCHESTRATOR_EFFORT_LABELS[effort] : undefined;
    if (effortLabel) {
      return {
        cliModel: entry.cliModel,
        settingsJson: JSON.stringify({ orchestrator: { planner: `${entry.plannerPrefix} (${effortLabel})` } }),
      };
    }
  }
  return { cliModel: raw };
}

export function buildChatAgyArgs(
  model: string,
  conversationId?: string,
  opts?: { skipPermissions?: boolean | undefined; permissionAllowRules?: readonly string[] | undefined },
): string[] {
  const { cliModel, settingsJson } = resolveChatAgyModelArgs(model);
  const allowRules = Array.from(
    new Set((opts?.permissionAllowRules ?? []).map((r) => r.trim()).filter(Boolean)),
  );
  let mergedSettingsJson = settingsJson;
  if (allowRules.length > 0) {
    const baseObj: Record<string, unknown> = settingsJson
      ? (JSON.parse(settingsJson) as Record<string, unknown>)
      : {};
    const existingPermissions = isObj(baseObj['permissions']) ? baseObj['permissions'] : {};
    const existingAllow = Array.isArray(existingPermissions['allow'])
      ? existingPermissions['allow'].filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : [];
    mergedSettingsJson = JSON.stringify({
      ...baseObj,
      permissions: {
        ...existingPermissions,
        allow: Array.from(new Set([...existingAllow, ...allowRules])),
      },
    });
  }
  return [
    ...(opts?.skipPermissions === true ? ['--dangerously-skip-permissions'] : []),
    '--disable-slash-commands',
    ...(conversationId ? ['--conversation', conversationId] : []),
    ...(mergedSettingsJson ? ['--settings', mergedSettingsJson] : []),
    '--model',
    cliModel,
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--print=',
  ];
}

export function buildAgyJsonArgs(model: string, schemaFilePath: string): string[] {
  const { cliModel, settingsJson } = resolveChatAgyModelArgs(model);
  return [
    '--disable-slash-commands',
    ...(settingsJson ? ['--settings', settingsJson] : []),
    '--model',
    cliModel,
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--print=',
    '--json-schema',
    schemaFilePath,
  ];
}

const FILE_MUTATION_TOOLS = new Set([
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'delete_file',
  'create_file',
]);
const MUTATION_PATH_ARG_KEYS = ['Path', 'TargetFile', 'AbsolutePath', 'filePath', 'path', 'file_path'] as const;

function extractToolArgsObject(step: Record<string, unknown>): Record<string, unknown> {
  const toolInfo = isObj(step['tool_info']) ? step['tool_info'] : undefined;
  let toolInfoParams: Record<string, unknown> | undefined;
  if (toolInfo) {
    if (isObj(toolInfo['parameters'])) toolInfoParams = toolInfo['parameters'];
    else if (typeof toolInfo['parameters'] === 'string') {
      try { const p: unknown = JSON.parse(toolInfo['parameters']); if (isObj(p)) toolInfoParams = p; } catch { /* ignore */ }
    }
  }
  return isObj(step['tool_args']) ? step['tool_args']
    : isObj(step['args']) ? step['args']
    : isObj(step['tool_input']) ? step['tool_input']
    : isObj(step['input']) ? step['input']
    : isObj(step['arguments']) ? step['arguments']
    : toolInfoParams ? toolInfoParams
    : isObj(toolInfo?.['args']) ? toolInfo['args']
    : isObj(toolInfo?.['arguments']) ? toolInfo['arguments']
    : isObj(step['tool_call']) && isObj(step['tool_call']['args']) ? step['tool_call']['args']
    : step;
}

function extractMutatingToolTargetPath(toolName: string, args: Record<string, unknown>): string | undefined {
  if (!FILE_MUTATION_TOOLS.has(toolName.trim().toLowerCase())) return undefined;
  for (const key of MUTATION_PATH_ARG_KEYS) {
    const val = strOrNull(args[key]);
    if (val) return val;
  }
  return undefined;
}

function summarizeToolArgs(step: Record<string, unknown>, args = extractToolArgsObject(step)): string {
  const summary = strOrNull(args['toolSummary']);
  if (summary) return trunc(summary, 48);
  const role = strOrNull(args['Role'] ?? args['role']);
  if (role) return trunc(role, 48);
  const cmd = strOrNull(args['CommandLine'] ?? args['commandLine'] ?? args['command']);
  if (cmd) return trunc(cmd, 48);
  for (const key of ['Path', 'TargetFile', 'AbsolutePath', 'DirectoryPath', 'SearchPath', 'filePath', 'path', 'file_path', 'dir'] as const) {
    const val = strOrNull(args[key]);
    if (val) return path.basename(val);
  }
  for (const key of ['Query', 'query', 'Pattern', 'pattern', 'url', 'Url', 'Description', 'description', 'TypeName', 'typeName'] as const) {
    const val = strOrNull(args[key]);
    if (val) return trunc(val, 48);
  }
  return '';
}

function extractSubagentConversationId(
  step: Record<string, unknown>,
  toolInfo: Record<string, unknown> | undefined,
  output: string,
): string | undefined {
  const direct = strOrNull(
    step['subagent_conversation_id'] ??
    step['child_conversation_id'] ??
    toolInfo?.['conversationId'] ??
    toolInfo?.['conversation_id'] ??
    (isObj(toolInfo?.['result']) ? (toolInfo['result']['conversationId'] ?? toolInfo['result']['conversation_id']) : undefined) ??
    (isObj(step['result']) ? (step['result']['conversationId'] ?? step['result']['conversation_id']) : undefined),
  );
  if (direct && /^[A-Za-z0-9._-]+$/.test(direct) && !direct.includes('..')) return direct;
  const textSources = [output, typeof step['content'] === 'string' ? step['content'] : ''];
  for (const text of textSources) {
    if (!text) continue;
    const m = /Created the following subagent:\s*(\{[\s\S]*?\})/.exec(text);
    if (!m) continue;
    try {
      const parsed: unknown = JSON.parse(m[1]!);
      if (isObj(parsed)) {
        const cid = strOrNull(parsed['conversationId'] ?? parsed['conversation_id']);
        if (cid && /^[A-Za-z0-9._-]+$/.test(cid) && !cid.includes('..')) return cid;
      }
    } catch { /* ignore malformed JSON */ }
  }
  return undefined;
}

export function parseAgyStreamLine(line: string): AgyStreamEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let evt: unknown;
  try { evt = JSON.parse(trimmed); } catch { return null; }
  if (!isObj(evt)) return null;

  if (evt['event'] === 'init') {
    const init = isObj(evt['init']) ? evt['init'] : evt;
    return { kind: 'init', conversationId: strOrNull(init['conversation_id'] ?? evt['conversation_id']), model: strOrNull(init['model'] ?? init['model_name']) };
  }

  if (evt['event'] === 'step_update' && isObj(evt['step_update'])) {
    const step = evt['step_update'];
    const stType = step['step_type'];
    if (stType === 'agent_response') {
      const stepIndex = typeof step['step_index'] === 'number' && Number.isFinite(step['step_index']) ? step['step_index'] : undefined;
      const stepId = stepIndex === undefined ? (strOrNull(step['step_id'] ?? step['stepId']) ?? undefined) : undefined;
      let stepUsage: { contextTokens: number; durationSec?: number | undefined; thinkingTokens?: number | undefined } | undefined;
      if (isObj(step['usage'])) {
        const u = step['usage'];
        const contextTokens = nonNeg(u['input_tokens'] ?? u['inputTokens']) + nonNeg(u['cache_read_tokens'] ?? u['cached_input_tokens'] ?? u['cachedInputTokens']);
        const durationSec = extractDurationSec(step);
        const thinkingTokens = typeof u['thinking_tokens'] === 'number' ? u['thinking_tokens'] : typeof u['thinkingTokens'] === 'number' ? u['thinkingTokens'] : undefined;
        stepUsage = {
          contextTokens,
          ...(durationSec !== undefined ? { durationSec } : {}),
          ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
        };
      }
      if (typeof step['text_delta'] === 'string' && step['text_delta'].length > 0) {
        return {
          kind: 'delta',
          text: step['text_delta'],
          ...(stepIndex !== undefined ? { stepIndex } : {}),
          ...(stepId ? { stepId } : {}),
          ...(stepUsage ? { usage: stepUsage } : {}),
        };
      }
      const stateRaw = String(step['state'] ?? '').toUpperCase();
      if (stateRaw === 'DONE' || stateRaw === 'COMPLETED') {
        if (stepUsage) {
          return { kind: 'usage', ...stepUsage };
        }
        return {
          kind: 'step_done',
          ...(stepIndex !== undefined ? { stepIndex } : {}),
          ...(stepId ? { stepId } : {}),
        };
      }
      if (stepUsage) {
        return { kind: 'usage', ...stepUsage };
      }
      return null;
    }
    const isSubagentStep = typeof stType === 'string' && /subagent/i.test(stType);
    const toolInfo = isObj(step['tool_info']) ? step['tool_info'] : undefined;
    const toolCall = isObj(step['tool_call']) ? step['tool_call'] : undefined;
    if (stType === 'tool' || isSubagentStep || toolInfo || toolCall || typeof step['tool_name'] === 'string') {
      const stateRaw = String(step['state'] ?? '').toUpperCase();
      const isErrored = stateRaw === 'ERROR' || stateRaw === 'FAILED' || step['is_error'] === true || toolInfo?.['is_error'] === true;
      const state: 'running' | 'done' | 'error' = isErrored
        ? 'error'
        : stateRaw === 'DONE' || stateRaw === 'COMPLETED'
          ? 'done'
          : 'running';
      const toolName = strOrNull(
        step['tool_name'] ?? step['name'] ?? toolInfo?.['name'] ?? toolInfo?.['tool_name'] ??
        (isObj(step['tool']) ? step['tool']['name'] : undefined) ?? toolCall?.['name'],
      ) ?? (isSubagentStep ? 'invoke_subagent' : 'tool');
      const rawOutput = step['output'] ?? step['tool_output'] ?? step['result'] ?? toolInfo?.['output'] ?? toolInfo?.['result'];
      const output = typeof rawOutput === 'string' ? rawOutput : isObj(rawOutput) ? JSON.stringify(rawOutput) : '';
      const coordinatorRead = /^mcp_crucible-coord_crucible-coord_coord_(?:get_state|inspect)$/.test(toolName);
      const denied = coordinatorRead && isErrored && /permission check failed|denied permission|permission denied/i.test(
        JSON.stringify(step['error_details'] ?? toolInfo?.['error_details'] ?? ''),
      );
      const durationSec = extractDurationSec(step);
      const argsObj = extractToolArgsObject(step);
      const targetPath = extractMutatingToolTargetPath(toolName, argsObj);
      const subagentConversationId = extractSubagentConversationId(step, toolInfo, output);
      const parentConversationId = safeConvId(step['parent_conversation_id'] ?? step['parentConversationId']);
      const conversationId = safeConvId(step['conversation_id'] ?? step['conversationId']);
      return {
        kind: 'tool',
        stepIndex: typeof step['step_index'] === 'number' ? step['step_index'] : 0,
        state,
        toolName,
        detail: denied ? '権限が拒否されました' : coordinatorRead && state === 'done' && !output ? '結果未確認' : summarizeToolArgs(step, argsObj),
        output,
        ...(durationSec !== undefined ? { durationSec } : {}),
        ...(targetPath ? { targetPath } : {}),
        ...(subagentConversationId ? { subagentConversationId } : {}),
        ...(parentConversationId ? { parentConversationId } : {}),
        ...(conversationId ? { conversationId } : {}),
      };
    }
    return null;
  }

  if (evt['event'] === 'result') {
    const res = isObj(evt['result']) ? evt['result'] : evt;
    const conversationId = strOrNull(res['conversation_id'] ?? evt['conversation_id']);
    const response = typeof res['response'] === 'string' ? res['response'] : '';
    const isError = Boolean(res['is_error'] ?? res['error']);
    const error = typeof res['error'] === 'string' ? res['error'] : res['error'] !== undefined ? JSON.stringify(res['error']) : isError && response ? response : undefined;
    const durationSec = extractDurationSec(res) ?? extractDurationSec(evt);
    const u = isObj(res['usage']) ? res['usage'] : isObj(evt['usage']) ? evt['usage'] : undefined;
    const usage = u ? (() => {
      const inputTokens = nonNeg(u['input_tokens'] ?? u['inputTokens']);
      const cachedInputTokens = nonNeg(u['cache_read_tokens'] ?? u['cached_input_tokens'] ?? u['cachedInputTokens']);
      const outputTokens = nonNeg(u['output_tokens'] ?? u['outputTokens']);
      return { inputTokens, cachedInputTokens, outputTokens, contextTokens: inputTokens + cachedInputTokens };
    })() : undefined;
    return { kind: 'result', conversationId, response, isError, ...(error ? { error } : {}), ...(durationSec !== undefined ? { durationSec } : {}), ...(usage ? { usage } : {}) };
  }
  return null;
}

function countTrailingNewlines(s: string): number {
  let count = 0;
  let i = s.length - 1;
  while (i >= 0) {
    if (s[i] === '\n') {
      count += 1;
      i -= 1;
      if (i >= 0 && s[i] === '\r') i -= 1;
    } else if (s[i] === '\r') {
      count += 1;
      i -= 1;
    } else {
      break;
    }
  }
  return count;
}

function countLeadingNewlines(s: string): number {
  let count = 0;
  let i = 0;
  while (i < s.length) {
    if (s[i] === '\r') {
      count += 1;
      i += 1;
      if (i < s.length && s[i] === '\n') i += 1;
    } else if (s[i] === '\n') {
      count += 1;
      i += 1;
    } else {
      break;
    }
  }
  return count;
}

/** Joins distinct agent response steps with paragraph separation while keeping intra-step text exact. */
export function joinResponseSteps(steps: readonly string[]): string {
  let out = '';
  for (const step of steps) {
    if (!step) continue;
    if (!out) {
      out = step;
      continue;
    }
    if (!out.trim() || !step.trim()) {
      out += step;
      continue;
    }
    const trail = Math.min(2, countTrailingNewlines(out));
    const lead = Math.min(2, countLeadingNewlines(step));
    const needed = Math.max(0, 2 - (trail + lead));
    out += '\n'.repeat(needed) + step;
  }
  return out;
}

/** Accumulates streamed agent response chunks by step identity and reconciles authoritative final results. */
export class ResponseStreamAssembler {
  private steps: string[] = [];
  private currentStepKey: string | undefined;
  private boundaryPending = false;

  appendDelta(text: string, meta?: DeltaStepMeta): void {
    if (!text) return;
    const nextKey = meta?.stepIndex !== undefined ? `idx:${meta.stepIndex}` : meta?.stepId ? `id:${meta.stepId}` : undefined;
    if (this.steps.length === 0) {
      this.steps.push(text);
      this.currentStepKey = nextKey;
      this.boundaryPending = false;
      return;
    }
    const explicitChanged = nextKey !== undefined && this.currentStepKey !== undefined && nextKey !== this.currentStepKey;
    const implicitChanged = this.boundaryPending && (nextKey === undefined || this.currentStepKey === undefined || nextKey !== this.currentStepKey);
    if (explicitChanged || implicitChanged) {
      this.steps.push(text);
    } else {
      this.steps[this.steps.length - 1] += text;
    }
    if (nextKey !== undefined) this.currentStepKey = nextKey;
    else if (explicitChanged || implicitChanged) this.currentStepKey = undefined;
    this.boundaryPending = false;
  }

  markBoundary(): void {
    const last = this.steps[this.steps.length - 1];
    if (last && last.trim().length > 0) this.boundaryPending = true;
  }

  getText(): string {
    return joinResponseSteps(this.steps);
  }

  reconcileFinal(finalResponse: string): string {
    const nonEmpty = this.steps.filter((s) => s.length > 0);
    if (!finalResponse.trim()) return joinResponseSteps(nonEmpty);
    const meaningfulSteps = nonEmpty.filter((s) => s.trim().length > 0);
    if (meaningfulSteps.length < 2) return finalResponse;

    const norm = (s: string): string => s.replace(/\r\n?/g, '\n');
    const finalNorm = norm(finalResponse);
    const stepNorms = meaningfulSteps.map(norm);
    const matchedSteps: string[] = [];
    let pos = 0;

    for (let idx = 0; idx < stepNorms.length; idx += 1) {
      const seg = stepNorms[idx]!;
      const segTrimEnd = seg.replace(/[ \t\n]+$/, '');
      const segTrimLead = seg.replace(/^[ \t\n]+/, '');
      const segTrim = seg.trim();
      if (idx === 0) {
        if (finalNorm.startsWith(seg, 0)) {
          matchedSteps.push(meaningfulSteps[0]!);
          pos = seg.length;
          continue;
        }
        if (segTrimEnd && finalNorm.startsWith(segTrimEnd, 0)) {
          matchedSteps.push(segTrimEnd);
          pos = segTrimEnd.length;
          continue;
        }
        let lead = 0;
        while (lead < finalNorm.length && (finalNorm[lead] === ' ' || finalNorm[lead] === '\t' || finalNorm[lead] === '\n')) {
          lead += 1;
        }
        if (segTrimLead && finalNorm.startsWith(segTrimLead, lead)) {
          matchedSteps.push(segTrimLead);
          pos = lead + segTrimLead.length;
          continue;
        }
        if (segTrim && finalNorm.startsWith(segTrim, lead)) {
          matchedSteps.push(segTrim);
          pos = lead + segTrim.length;
          continue;
        }
        break;
      }

      let sepEnd = pos;
      while (sepEnd < finalNorm.length && (finalNorm[sepEnd] === ' ' || finalNorm[sepEnd] === '\t' || finalNorm[sepEnd] === '\n')) {
        sepEnd += 1;
      }
      let matched = false;
      for (let p = pos; p <= sepEnd; p += 1) {
        if (finalNorm.startsWith(seg, p)) {
          matchedSteps.push(meaningfulSteps[idx]!);
          pos = p + seg.length;
          matched = true;
          break;
        }
      }
      if (!matched && segTrimEnd) {
        for (let p = pos; p <= sepEnd; p += 1) {
          if (finalNorm.startsWith(segTrimEnd, p)) {
            matchedSteps.push(segTrimEnd);
            pos = p + segTrimEnd.length;
            matched = true;
            break;
          }
        }
      }
      if (!matched && segTrimLead && finalNorm.startsWith(segTrimLead, sepEnd)) {
        matchedSteps.push(segTrimLead);
        pos = sepEnd + segTrimLead.length;
        matched = true;
      }
      if (!matched && segTrim && finalNorm.startsWith(segTrim, sepEnd)) {
        matchedSteps.push(segTrim);
        pos = sepEnd + segTrim.length;
        matched = true;
      }
      if (!matched) break;
    }

    if (matchedSteps.length === meaningfulSteps.length) {
      const tail = finalNorm.slice(pos);
      if (!tail.trim() || /^[ \t\n]*(?:<!--\s*crucible-title\s*:(?:(?!-->)[^\r\n])*-->[ \t\n]*)+$/i.test(tail)) {
        if (tail) matchedSteps[matchedSteps.length - 1] += tail;
        return joinResponseSteps(matchedSteps);
      }
    }

    return finalResponse;
  }
}

/** Stop only the process tree owned by this conversation. Kill the tree before
 * the parent disappears, otherwise Windows loses the descendant relationship. */
function interruptConversation(child: ReturnType<typeof spawn>): void {
  const pid = child.pid;
  const fallback = () => {
    if (child.exitCode == null && child.signalCode == null) {
      try { child.kill('SIGKILL'); } catch { /* already exited */ }
    }
  };
  if (!pid || child.exitCode != null || child.signalCode != null) { fallback(); return; }
  try {
    if (process.platform !== 'win32') {
      process.kill(-pid, 'SIGKILL');
      return;
    }
    const taskkill = path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'taskkill.exe');
    const killer = spawn(taskkill, ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true, shell: false, stdio: 'ignore', timeout: 3000,
    });
    killer.once('error', fallback);
    killer.once('close', code => { if (code !== 0) fallback(); });
  } catch { fallback(); }
}

export function startAgyTurn(params: StartAgyTurnParams): RunHandle {
  const baseEnv = params.env ?? process.env;
  const trimmedChatSessionId = params.chatSessionId?.trim();
  const env: NodeJS.ProcessEnv = trimmedChatSessionId
    ? { ...baseEnv, CRUCIBLE_CHAT_SESSION_ID: trimmedChatSessionId }
    : baseEnv;
  const exe = params.executablePath ?? resolveAgyBinary(params.agyPath, env);
  if (!exe) {
    params.onError?.('Antigravity (agy) CLI not found. Check `crucible.agyPath` or PATH.');
    return { cancel: () => {} };
  }
  let spawnSpec: { cmd: string; cmdArgs: string[]; wrappedCmd: boolean };
  try {
    spawnSpec = resolveWindowsSafeSpawn(
      exe,
      [...(params.noServer ? ['--no-server'] : []), ...buildChatAgyArgs(params.model, params.conversationId, {
        skipPermissions: params.skipPermissions,
        permissionAllowRules: params.permissionAllowRules,
      })],
      env,
    );
  } catch (err: unknown) {
    params.onError?.(err instanceof Error ? err.message : String(err));
    return { cancel: () => {} };
  }
  const child = (params.spawnImpl ?? spawn)(
    spawnSpec.cmd,
    spawnSpec.cmdArgs,
    {
      cwd: params.cwdOverride ?? params.repoRoot,
      detached: process.platform !== 'win32',
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    },
  );

  let lineBuf = '', stderr = '', settled = false, cancelled = false, childExited = false, initConvId: string | null = params.conversationId ?? null;
  let lastStepContextTokens: number | undefined;
  const assembler = new ResponseStreamAssembler();
  let lastResult: Extract<AgyStreamEvent, { kind: 'result' }> | undefined;
  let postResultKillTimer: ReturnType<typeof setTimeout> | undefined;

  const clearTimers = (): void => {
    clearTimeout(postResultKillTimer);
    postResultKillTimer = undefined;
  };

  const processLine = (raw: string): void => {
    if (settled || cancelled) return;
    const evt = parseAgyStreamLine(raw);
    if (!evt) return;
    if (evt.kind === 'init') { initConvId = evt.conversationId ?? initConvId; params.onInit?.(evt); }
    else if (evt.kind === 'tool') { assembler.markBoundary(); params.onActivity?.(evt); }
    else if (evt.kind === 'delta') {
      const meta: DeltaStepMeta | undefined = evt.stepIndex !== undefined
        ? { stepIndex: evt.stepIndex }
        : evt.stepId ? { stepId: evt.stepId } : undefined;
      assembler.appendDelta(evt.text, meta);
      params.onDelta?.(evt.text, meta);
      if (evt.usage) {
        lastStepContextTokens = evt.usage.contextTokens;
        assembler.markBoundary();
        params.onUsage?.({ kind: 'usage', ...evt.usage });
      }
    } else if (evt.kind === 'step_done') {
      assembler.markBoundary();
      params.onStepDone?.();
    } else if (evt.kind === 'usage') {
      lastStepContextTokens = evt.contextTokens;
      assembler.markBoundary();
      params.onUsage?.(evt);
    } else if (evt.kind === 'result') {
      lastResult = evt;
      // agy result.usage is conversation-wide cumulative across all turns/steps;
      // only use it as a fallback when no per-step usage event was emitted.
      if (lastStepContextTokens === undefined && evt.usage) {
        params.onUsage?.({ kind: 'usage', contextTokens: evt.usage.contextTokens, ...(evt.durationSec !== undefined ? { durationSec: evt.durationSec } : {}) });
      }
      if (!evt.isError && !settled && !cancelled) {
        if (!childExited) {
          postResultKillTimer = setTimeout(() => {
            postResultKillTimer = undefined;
            try { child.kill(); } catch { /* ignore */ }
          }, 10_000);
          postResultKillTimer.unref?.();
        }
        if (params.resumeRequestPrefix && evt.response.trimStart().startsWith(params.resumeRequestPrefix)) return;
        settled = true;
        const normalizedUsage = evt.usage
          ? { ...evt.usage, contextTokens: lastStepContextTokens ?? evt.usage.contextTokens }
          : undefined;
        params.onDone?.({
          ...evt,
          ...(normalizedUsage ? { usage: normalizedUsage } : {}),
          conversationId: evt.conversationId ?? initConvId,
          response: assembler.reconcileFinal(evt.response),
        });
      }
    }
  };

  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    lineBuf += chunk;
    const parts = lineBuf.split(/\r?\n/);
    lineBuf = parts.pop() ?? '';
    for (const part of parts) processLine(part);
  });
  child.stderr?.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-16_384); });
  child.on('exit', () => {
    childExited = true;
    clearTimeout(postResultKillTimer);
    postResultKillTimer = undefined;
  });
  child.on('error', (err: NodeJS.ErrnoException) => {
    if (settled) return;
    settled = true;
    clearTimers();
    params.onError?.(`agy launch failed: ${err.message}`, { exitCode: null, stderr });
  });
  child.on('close', (code) => {
    childExited = true;
    clearTimers();
    if (lineBuf.trim()) { processLine(lineBuf); lineBuf = ''; }
    if (settled) return;
    settled = true;
    if (cancelled) { params.onCancel?.(); return; }
    if (lastResult?.isError) { params.onError?.(lastResult.error || stderr.trim() || 'agy error', { exitCode: code, stderr }); return; }
    if (code !== 0 && !lastResult) { params.onError?.(`agy exited with code ${String(code)}${stderr.trim() ? `: ${stderr.trim()}` : ''}`, { exitCode: code, stderr }); return; }
    params.onDone?.(
      lastResult
        ? { ...lastResult, conversationId: lastResult.conversationId ?? initConvId, response: assembler.reconcileFinal(lastResult.response) }
        : { kind: 'result', conversationId: initConvId, response: assembler.getText(), isError: false },
    );
  });
  child.stdin?.on('error', () => {});
  child.stdin?.end(`${JSON.stringify({ event: 'user', message: { role: 'user', content: params.prompt } })}\n`, 'utf8');

  return {
    cancel() {
      if (settled || cancelled) return;
      cancelled = true;
      settled = true;
      clearTimers();
      if (!childExited) interruptConversation(child);
      params.onCancel?.();
    },
  };
}

/** Extracts a JSON value from plain JSON, fenced markdown blocks, or surrounding prose. */
export function extractJsonFromText(rawText: string): unknown {
  const trimmed = rawText.trim();
  if (!trimmed) throw new Error('Empty JSON output.');
  try {
    return JSON.parse(trimmed);
  } catch { /* fall through */ }

  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  for (const match of trimmed.matchAll(fenceRe)) {
    const inner = (match[1] ?? '').trim();
    if (!inner) continue;
    try {
      return JSON.parse(inner);
    } catch { /* continue */ }
  }

  for (let start = 0; start < trimmed.length; start += 1) {
    const open = trimmed[start];
    if (open !== '{' && open !== '[') continue;
    const close = open === '{' ? '}' : ']';
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < trimmed.length; i += 1) {
      const ch = trimmed[i]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === open) depth += 1;
      else if (ch === close) {
        depth -= 1;
        if (depth === 0) {
          const candidate = trimmed.slice(start, i + 1);
          try {
            return JSON.parse(candidate);
          } catch {
            break;
          }
        }
      }
    }
  }
  throw new Error('Could not parse structured JSON from agy response.');
}

/** Runs a read-only structured-JSON `agy` turn with `--json-schema` and cleans up its temp schema dir. */
export function startAgyJsonTurn(params: StartAgyJsonTurnParams): RunHandle {
  const env = params.env ?? process.env;
  const exe = params.executablePath ?? resolveAgyBinary(params.agyPath, env);
  if (!exe) {
    params.onError?.('Antigravity (agy) CLI not found. Check `crucible.agyPath` or PATH.');
    return { cancel: () => {} };
  }

  const schemaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-vibe-schema-'));
  const schemaFilePath = path.join(schemaDir, 'schema.json');
  fs.writeFileSync(schemaFilePath, JSON.stringify(params.jsonSchema), 'utf8');

  let cleaned = false;
  const cleanupTempDir = (): void => {
    if (cleaned) return;
    cleaned = true;
    try {
      fs.rmSync(schemaDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch { /* ignore */ }
  };

  let child: ReturnType<typeof spawn>;
  try {
    const spawnSpec = resolveWindowsSafeSpawn(exe, buildAgyJsonArgs(params.model, schemaFilePath), env);
    child = (params.spawnImpl ?? spawn)(spawnSpec.cmd, spawnSpec.cmdArgs, {
      cwd: params.repoRoot,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    });
  } catch (err: unknown) {
    cleanupTempDir();
    params.onError?.(`agy launch failed: ${err instanceof Error ? err.message : String(err)}`, { exitCode: null });
    return { cancel: () => {} };
  }

  let lineBuf = '', stderr = '', settled = false, cancelled = false;
  let conversationId: string | null = null;
  let deltaText = '';
  let resultResponse: string | undefined;
  let structuredOutput: unknown;
  let resultError: string | undefined;
  let resultIsError = false;
  let hasResult = false;
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

  const processLine = (raw: string): void => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    let evt: unknown;
    try { evt = JSON.parse(trimmed); } catch { return; }
    if (!isObj(evt)) return;
    const topConv = strOrNull(evt['conversation_id']);
    if (topConv) conversationId = topConv;

    if (evt['event'] === 'init') {
      const init = isObj(evt['init']) ? evt['init'] : evt;
      conversationId = strOrNull(init['conversation_id']) ?? conversationId;
      params.onInit?.({
        kind: 'init',
        conversationId,
        model: strOrNull(init['model'] ?? init['model_name']),
      });
      params.onProgress?.({ kind: 'init', conversationId });
    } else if (evt['event'] === 'step_update' && isObj(evt['step_update'])) {
      const step = evt['step_update'];
      conversationId = strOrNull(step['conversation_id']) ?? conversationId;
      const parsed = parseAgyStreamLine(raw);
      if (parsed?.kind === 'tool') {
        params.onActivity?.(parsed);
        params.onProgress?.({
          kind: 'tool',
          label: parsed.detail ? `${parsed.toolName} (${parsed.detail})` : parsed.toolName,
          conversationId,
        });
      } else if (step['step_type'] === 'agent_response' && typeof step['text_delta'] === 'string' && step['text_delta'].length > 0) {
        deltaText += step['text_delta'];
        params.onProgress?.({ kind: 'delta', conversationId });
      } else if (parsed?.kind === 'usage' || parsed?.kind === 'step_done') {
        params.onProgress?.({ kind: parsed.kind, conversationId });
      } else {
        params.onProgress?.({ kind: 'thinking', conversationId });
      }
    } else if (evt['event'] === 'result') {
      hasResult = true;
      const res = isObj(evt['result']) ? evt['result'] : evt;
      conversationId = strOrNull(res['conversation_id']) ?? conversationId;
      if (res['is_error'] || res['error']) {
        resultIsError = true;
        resultError = typeof res['error'] === 'string'
          ? res['error']
          : typeof res['response'] === 'string' && res['response'].trim()
            ? res['response']
            : JSON.stringify(res['error'] ?? res);
      }
      if (res['structured_output'] !== undefined && res['structured_output'] !== null) {
        structuredOutput = res['structured_output'];
      }
      if (typeof res['response'] === 'string') {
        resultResponse = res['response'];
      }
    }
  };

  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    lineBuf += chunk;
    const parts = lineBuf.split(/\r?\n/);
    lineBuf = parts.pop() ?? '';
    for (const part of parts) processLine(part);
  });
  child.stderr?.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-16_384); });
  child.on('error', (err: NodeJS.ErrnoException) => {
    cleanupTempDir();
    if (settled) return;
    settled = true;
    clearTimeout(forceKillTimer);
    params.onError?.(`agy launch failed: ${err.message}`, { exitCode: null, stderr });
  });
  child.on('close', (code) => {
    clearTimeout(forceKillTimer);
    if (lineBuf.trim()) { processLine(lineBuf); lineBuf = ''; }
    cleanupTempDir();
    if (settled) return;
    settled = true;
    if (cancelled) { params.onCancel?.(); return; }
    if (resultIsError) {
      params.onError?.(resultError || stderr.trim() || 'agy error', { exitCode: code, stderr });
      return;
    }
    if (code !== 0 && !hasResult) {
      params.onError?.(`agy exited with code ${String(code)}${stderr.trim() ? `: ${stderr.trim()}` : ''}`, { exitCode: code, stderr });
      return;
    }
    const rawText = resultResponse !== undefined && resultResponse.trim() ? resultResponse : deltaText;
    try {
      const parsedJson = structuredOutput !== undefined ? structuredOutput : extractJsonFromText(rawText);
      params.onDone?.({ parsedJson, conversationId, rawText });
    } catch (err: unknown) {
      params.onError?.(err instanceof Error ? err.message : String(err), { exitCode: code, stderr });
    }
  });
  child.stdin?.on('error', () => {});
  child.stdin?.end(`${JSON.stringify({ event: 'user', message: { role: 'user', content: params.prompt } })}\n`, 'utf8');

  return {
    cancel() {
      if (settled || cancelled) return;
      cancelled = true;
      try { child.kill(); } catch { /* ignore */ }
      cleanupTempDir();
      forceKillTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, 1000);
    },
  };
}

function tokenizeArgs(raw: string): string[] {
  const tokens: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (const m of raw.matchAll(re)) tokens.push(m[1] ?? m[2] ?? m[3] ?? '');
  return tokens;
}

/** Resolves the live progress status label shown while executing a parsed slash command. */
export function resolveSlashStatusLabel(slash: ParsedSlashCommand): string {
  if (slash.kind !== 'cli') return 'Processing command...';
  if (slash.command === 'stats') return 'Collecting run statistics and execution flow...';
  return `Running CLI: /${slash.command}`;
}

export function parseSlashCommand(input: string): ParsedSlashCommand | null {
  const trimmed = input.trim();
  if (!trimmed.startsWith('/')) return null;
  const tokens = tokenizeArgs(trimmed);
  const cmd = (tokens[0] ?? '').slice(1).toLowerCase();
  const rest = tokens.slice(1);
  if (cmd === 'help') return { kind: 'help' };
  if (cmd === 'compact') {
    if (rest.length > 0) return { kind: 'error', error: 'Usage: `/compact`' };
    return { kind: 'compact' };
  }
  if (cmd === 'model') {
    if (rest.length === 0) return { kind: 'model' };
    if (rest.length > 1) return { kind: 'error', error: 'Usage: `/model [<model-id>|auto|reset]`' };
    const arg = rest[0]!.trim();
    if (!arg) return { kind: 'model' };
    if (arg.toLowerCase() === 'auto' || arg.toLowerCase() === 'reset') return { kind: 'model', model: 'auto' };
    if (!SAFE_MODEL_ID_RE.test(arg) || arg.includes('..')) {
      return { kind: 'error', error: `Invalid model ID: "${arg}" (use letters, digits, periods, underscores or hyphens)` };
    }
    return { kind: 'model', model: arg };
  }
  if (cmd === 'overview') return { kind: 'cli', command: 'overview', cliArgs: ['overview'] };
  if (cmd === 'diagnose') {
    const cliArgs = rest.includes('--json') || rest.includes('--md') ? ['diagnose', ...rest] : ['diagnose', '--md', ...rest];
    return { kind: 'cli', command: 'diagnose', cliArgs };
  }
  if (cmd === 'stats') {
    let slug: string | undefined;
    for (let i = 0; i < rest.length; i += 1) {
      const tok = rest[i]!;
      if (tok.includes('..')) return { kind: 'error', error: 'Invalid argument (`..` is not allowed).' };
      if (tok === '--slug' && rest[i + 1]) {
        slug = rest[i + 1]!.trim();
        i += 1;
      } else if (tok === '--chat-id' || tok === '--since' || tok === '--limit') {
        i += 1;
      } else if (!tok.startsWith('--') && !slug) {
        slug = tok.trim();
      }
    }
    return { kind: 'cli', command: 'stats', cliArgs: ['stats', ...rest], ...(slug ? { slug } : {}) };
  }
  if (cmd === 'cost') {
    const keepRaw = rest[0] === 'sync' || rest[0] === 'import' || rest.includes('--json') || rest.includes('--write');
    return { kind: 'cli', command: 'cost', cliArgs: keepRaw ? ['cost', ...rest] : ['cost', '--write', ...rest] };
  }
  if (cmd === 'verify') { const slug = rest[0] && !rest[0].startsWith('--') ? rest[0] : undefined; return { kind: 'cli', command: 'verify', cliArgs: ['verify', ...rest], ...(slug ? { slug } : {}) }; }
  if (cmd === 'run' || cmd === 'review' || cmd === 'merge') {
    const slug = rest[0];
    if (!slug || slug.startsWith('--')) return { kind: 'error', error: `/${cmd} requires <slug>.` };
    return { kind: 'cli', command: cmd, cliArgs: [cmd, ...rest], slug };
  }
  if (cmd === 'cancel') {
    const slug = rest[0];
    if (!slug || slug.startsWith('--')) return { kind: 'error', error: '/cancel requires <slug> and a reason. Example: `/cancel my-task revisit the design`' };
    const rIdx = rest.indexOf('--reason');
    const reason = rIdx >= 0 ? rest.slice(rIdx + 1).join(' ').trim() : rest.slice(1).join(' ').trim();
    if (!reason) return { kind: 'error', error: '/cancel requires a reason. Example: `/cancel my-task revisit the design`' };
    return { kind: 'cli', command: 'cancel', cliArgs: ['cancel', slug, '--reason', reason], slug };
  }
  if (cmd === 'abort') {
    const slug = rest[0];
    if (!slug || slug.startsWith('--')) return { kind: 'error', error: '/abort requires <slug>. Example: `/abort my-task pause`' };
    const rIdx = rest.indexOf('--reason');
    const reason = rIdx >= 0 ? rest.slice(rIdx + 1).join(' ').trim() : rest.slice(1).join(' ').trim();
    return {
      kind: 'cli',
      command: 'abort',
      cliArgs: ['abort', slug, ...(reason ? ['--reason', reason] : [])],
      slug,
    };
  }
  if (cmd === 'revert') {
    const slug = rest[0];
    if (!slug || slug.startsWith('--')) return { kind: 'error', error: '/revert requires <slug> and a reason. Example: `/revert my-task fix the rendering issue`' };
    let noSaveKnowledge = false;
    let noBuild = false;
    let commit: string | undefined;
    const reasonParts: string[] = [];
    const rem = rest.slice(1);
    for (let i = 0; i < rem.length; i += 1) {
      const tok = rem[i]!;
      const eqIdx = tok.indexOf('=');
      const flag = eqIdx > 0 ? tok.slice(0, eqIdx) : tok;
      if (flag === '--no-save-knowledge') {
        if (eqIdx > 0) return { kind: 'error', error: '--no-save-knowledge does not accept a value.' };
        if (noSaveKnowledge) return { kind: 'error', error: '--no-save-knowledge may only be specified once.' };
        noSaveKnowledge = true;
        continue;
      }
      if (flag === '--no-build') {
        if (eqIdx > 0) return { kind: 'error', error: '--no-build does not accept a value.' };
        if (noBuild) return { kind: 'error', error: '--no-build may only be specified once.' };
        noBuild = true;
        continue;
      }
      if (flag === '--commit') {
        if (commit !== undefined) return { kind: 'error', error: '--commit may only be specified once.' };
        const val = eqIdx > 0 ? tok.slice(eqIdx + 1) : rem[i + 1];
        if (!val || val.startsWith('--')) return { kind: 'error', error: '--commit requires a value.' };
        if (eqIdx < 0) i += 1;
        if (!/^[0-9a-f]{7,64}$/i.test(val)) {
          return { kind: 'error', error: `Invalid --commit SHA: "${val}" (use 7 to 64 hexadecimal characters)` };
        }
        commit = val.toLowerCase();
        continue;
      }
      if (flag === '--reason') {
        const val = eqIdx > 0 ? tok.slice(eqIdx + 1) : rem[i + 1];
        if (val === undefined || val.startsWith('--') || !val.trim()) return { kind: 'error', error: '--reason requires a value.' };
        if (eqIdx < 0) i += 1;
        reasonParts.push(val);
        continue;
      }
      if (flag.startsWith('--')) {
        return { kind: 'error', error: `/revert unknown flag: "${flag}"` };
      }
      reasonParts.push(tok);
    }
    const reason = reasonParts.join(' ').trim();
    if (!reason) return { kind: 'error', error: '/revert requires a reason. Example: `/revert my-task fix the rendering issue`' };
    return {
      kind: 'cli',
      command: 'revert',
      cliArgs: [
        'revert',
        slug,
        '--reason',
        reason,
        ...(commit ? ['--commit', commit] : []),
        ...(noSaveKnowledge ? ['--no-save-knowledge'] : []),
        ...(noBuild ? ['--no-build'] : []),
      ],
      slug,
    };
  }
  if (cmd === 'knowledge') {
    const subRaw = rest[0];
    if (!subRaw) return { kind: 'cli', command: 'knowledge', cliArgs: ['knowledge', 'list'] };
    const sub = subRaw.toLowerCase();
    const usageErr = 'Usage: `/knowledge [list|search <query>|check [--strict]|refresh <id>|add <id> ...]`';
    if (sub === 'list' || sub === 'ls') return { kind: 'cli', command: 'knowledge', cliArgs: ['knowledge', 'list', ...rest.slice(1)] };
    if (sub === 'search' || sub === 'find') return { kind: 'cli', command: 'knowledge', cliArgs: ['knowledge', 'search', ...rest.slice(1)] };
    if (sub === 'check' || sub === 'audit') return { kind: 'cli', command: 'knowledge', cliArgs: ['knowledge', 'check', ...rest.slice(1)] };
    if (sub === 'refresh') {
      const id = rest[1];
      if (!id || id.startsWith('-')) return { kind: 'error', error: usageErr };
      return { kind: 'cli', command: 'knowledge', cliArgs: ['knowledge', 'refresh', ...rest.slice(1)] };
    }
    if (sub === 'add' || sub === 'new' || sub === 'upsert') {
      const id = rest[1];
      if (!id || id.startsWith('-')) return { kind: 'error', error: usageErr };
      return { kind: 'cli', command: 'knowledge', cliArgs: ['knowledge', 'add', ...rest.slice(1)] };
    }
    return { kind: 'error', error: usageErr };
  }
  return { kind: 'unknown', command: `/${cmd}` };
}

export interface SuggestedSlashCommand {
  command: string;
  label: string;
  destructive?: boolean | undefined;
}

const SUGGESTED_ALLOWED_CLI_COMMANDS = new Set([
  'run',
  'merge',
  'review',
  'verify',
  'abort',
  'cancel',
  'revert',
  'overview',
  'stats',
  'diagnose',
  'cost',
]);
const SUGGESTED_ALLOWED_FENCE_LANGS = new Set(['', 'bash', 'sh', 'text', 'console']);
const SUGGESTED_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SUGGESTED_PLACEHOLDER_RE = /<[^>]*>|\[[^\]]*\]|\{[^}]*\}|\.\.\.|…/;
const SUGGESTED_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SUGGESTED_SAFE_ARG_RE = /^[A-Za-z0-9._:/=,@+-]+$/;
const SUGGESTED_STANDALONE_LINE_RE = /^\s*(?:(?:[-*+]|\d+[.)])\s+)?(\/\S.*)$/;

function normalizeSuggestedCommandText(raw: string): string {
  const trimmed = raw.trim();
  let collapsed = '';
  let quote: '"' | "'" | null = null;
  let pendingSpace = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (quote !== null) {
      collapsed += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (pendingSpace && collapsed.length > 0) collapsed += ' ';
      pendingSpace = false;
      quote = ch;
      collapsed += ch;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      pendingSpace = true;
      continue;
    }
    if (pendingSpace && collapsed.length > 0) collapsed += ' ';
    pendingSpace = false;
    collapsed += ch;
  }
  const firstSpace = collapsed.indexOf(' ');
  if (firstSpace < 0) return collapsed.toLowerCase();
  const head = collapsed.slice(0, firstSpace).toLowerCase();
  const tail = collapsed.slice(firstSpace + 1);
  return `${head} ${tail}`;
}

/** Validates and normalizes a candidate slash command for one-click execution. */
export function validateSuggestedSlashCommand(rawCandidate: string): SuggestedSlashCommand | null {
  if (typeof rawCandidate !== 'string') return null;
  const trimmed = rawCandidate.trim();
  if (!trimmed || SUGGESTED_CONTROL_CHAR_RE.test(trimmed) || !trimmed.startsWith('/')) return null;
  if (SUGGESTED_PLACEHOLDER_RE.test(trimmed)) return null;

  const normalized = normalizeSuggestedCommandText(trimmed);
  const parsed = parseSlashCommand(normalized);
  if (!parsed || parsed.kind === 'error' || parsed.kind === 'unknown') return null;

  const tokens = tokenizeArgs(normalized);
  if (parsed.kind === 'cli') {
    if (!SUGGESTED_ALLOWED_CLI_COMMANDS.has(parsed.command)) return null;
    if (parsed.command === 'overview' && tokens.length !== 1) return null;
    if (parsed.command === 'diagnose'
      && tokens.slice(1).some((t) => t !== '--json' && t !== '--md')) return null;
    if (parsed.slug !== undefined && (!SUGGESTED_SLUG_RE.test(parsed.slug) || parsed.slug.includes('..'))) {
      return null;
    }
    if (parsed.command !== 'abort' && parsed.command !== 'cancel' && parsed.command !== 'revert') {
      for (const tok of tokens.slice(1)) {
        if (!SUGGESTED_SAFE_ARG_RE.test(tok) || tok.includes('..')) return null;
      }
    }
  } else if (parsed.kind !== 'compact') {
    return null;
  }

  const destructive =
    parsed.kind === 'cli'
    && (parsed.command === 'cancel' || parsed.command === 'revert');
  return {
    command: normalized,
    label: `▶ ${trunc(normalized, 64)}`,
    ...(destructive ? { destructive: true } : {}),
  };
}

function extractInlineCodeSpans(line: string): string[] {
  const spans: string[] = [];
  let i = 0;
  while (i < line.length) {
    if (line[i] !== '`') {
      i += 1;
      continue;
    }
    let j = i;
    while (j < line.length && line[j] === '`') j += 1;
    const tickLen = j - i;
    let k = j;
    let matched = false;
    while (k < line.length) {
      if (line[k] !== '`') {
        k += 1;
        continue;
      }
      let m = k;
      while (m < line.length && line[m] === '`') m += 1;
      if (m - k === tickLen) {
        spans.push(line.slice(j, k));
        i = m;
        matched = true;
        break;
      }
      k = m;
    }
    if (!matched) i = j;
  }
  return spans;
}

/** Extracts deduplicated, allowlisted runnable slash commands from assistant markdown. */
export function extractSuggestedSlashCommands(markdown: string, maxItems = 4): SuggestedSlashCommand[] {
  if (typeof markdown !== 'string' || !markdown || maxItems <= 0) return [];
  const out: SuggestedSlashCommand[] = [];
  const seen = new Set<string>();
  const pushCandidate = (raw: string | undefined): void => {
    if (!raw || out.length >= maxItems) return;
    const validated = validateSuggestedSlashCommand(raw);
    if (!validated || seen.has(validated.command)) return;
    seen.add(validated.command);
    out.push(validated);
  };

  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  let fenceAllowed = false;

  for (const rawLine of markdown.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    const fenceMatch = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const rest = fenceMatch[2] ?? '';
      if (fenceChar === null) {
        if (marker[0] === '`' && rest.includes('`')) {
          // Inline code on a line starting with 3+ backticks, not an opening fence.
        } else {
          fenceChar = marker[0] as '`' | '~';
          fenceLen = marker.length;
          const lang = (rest.trim().split(/\s+/)[0] ?? '').toLowerCase();
          fenceAllowed = SUGGESTED_ALLOWED_FENCE_LANGS.has(lang);
          continue;
        }
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && !rest.trim()) {
        fenceChar = null;
        fenceLen = 0;
        fenceAllowed = false;
        continue;
      }
    }

    if (fenceChar !== null) {
      if (fenceAllowed) {
        const lineMatch = SUGGESTED_STANDALONE_LINE_RE.exec(rawLine);
        if (lineMatch) pushCandidate(lineMatch[1]);
      }
      if (out.length >= maxItems) break;
      continue;
    }

    for (const span of extractInlineCodeSpans(rawLine)) {
      if (span.trim().startsWith('/')) pushCandidate(span);
      if (out.length >= maxItems) break;
    }
    if (out.length >= maxItems) break;

    const lineMatch = SUGGESTED_STANDALONE_LINE_RE.exec(rawLine);
    if (lineMatch) pushCandidate(lineMatch[1]);
    if (out.length >= maxItems) break;
  }

  return out;
}

export const SLASH_HELP_MARKDOWN = [
  '### Crucible slash commands',
  'The PdM handles questions and task requests. Tasks submitted via `/queue submit` are queued after PdM review. Use Respond at the top of the chat for pending decisions.',
  '- `/help` — Show this command list',
  '- `/web query` — Search with Antigravity (crucible.webSearchModel). Put the query on the first line and your question on subsequent lines.',
  '- `/github query` — Search public repositories or enter a GitHub repository URL to fetch the README.',
  '- `/compact` — Compact context and switch backend sessions',
  '- `/model [<id>|auto|reset]` — View or change the session model (`auto` restores defaults)',
  '- `/overview` — Show the current `overview.md`',
  '- `/cost` — Run `crucible cost --write` and show the cost and ROI report',
  '- `/cost sync [--since-hours <n>]` — Detect and sync workspace transcripts to update the cost ledger',
  '- `/knowledge [list|search <query>|check [--strict]|refresh <id>|add <id> ...]` — Find and manage knowledge cards (`docs/knowledge/*.md`)',
  '- `/diagnose [--json|--md]` — Check CLI, LOC and authentication (default `--md`)',
  '- `/stats [<slug>] [--chat-id <id>] [--since <iso>] [--limit <n>] [--json]` — Show execution flow (Mermaid), time and tokens per task',
  '- `/verify [<slug>] [--tier fast|full]` — Verify the workspace or a specific worktree',
  '- `/run <slug> [--complexity simple|standard|complex] [--model <id>] [flags]` — Run an implementation worker in a worktree (`--review` / `--quick` / `--auto-merge` / `--no-auto-merge` / `--verbose` / `--quiet`)',
  '- `/review <slug> [flags]` — Run an independent review (`--quick` for a quick single-model check, `--zero-context` for an artifact-only review)',
  '- `/merge <slug> [--allow-simplify] [--reuse-review]` — Merge a verified worktree',
  '- `/cancel <slug> <reason...>` — Discard the task and record a retrospective',
  '- `/revert <slug> <reason...> [--commit <sha>] [--no-save-knowledge] [--no-build]` — Revert a merged task and retract its lessons',
].join('\n');

export const MAX_FORGE_VISUAL_ATTACHMENTS = 8;
const FORGE_SAFE_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const E2E_CLOCK_SKEW_MS = 2000;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export interface CollectedForgeVisualEvidence {
  attachments: ChatAttachment[];
  totalVisualCount: number;
  overflowCount: number;
  passed?: boolean | undefined;
  cacheHit?: boolean | undefined;
  reportRelPath?: string | undefined;
}

export interface FormattedForgeSlashResult {
  isForgeDigest: boolean;
  markdown: string;
  attachments: ChatAttachment[];
  suggestedCommands: SuggestedSlashCommand[];
  autoAccepted: boolean;
  autoAcceptStatus?: 'accepted' | 'skipped' | 'failed' | undefined;
  canAccept: boolean;
  failureSummary?: string | undefined;
}

function safeRealpath(targetPath: string): string | null {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return null;
  }
}

function isStrictlyInsideRealDir(realBaseDir: string, realTargetPath: string): boolean {
  const normBase = process.platform === 'win32' ? realBaseDir.toLowerCase() : realBaseDir;
  const normTarget = process.platform === 'win32' ? realTargetPath.toLowerCase() : realTargetPath;
  const rel = path.relative(normBase, normTarget);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function resolveContainedRegularFile(realBaseDir: string, candidateAbs: string): string | null {
  try {
    const lst = fs.lstatSync(candidateAbs);
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    const realFile = fs.realpathSync(candidateAbs);
    return isStrictlyInsideRealDir(realBaseDir, realFile) ? realFile : null;
  } catch {
    return null;
  }
}

function resolveContainedDirectory(realBaseDir: string, candidateAbs: string): string | null {
  try {
    const lst = fs.lstatSync(candidateAbs);
    if (lst.isSymbolicLink() || !lst.isDirectory()) return null;
    const realDir = fs.realpathSync(candidateAbs);
    return isStrictlyInsideRealDir(realBaseDir, realDir) ? realDir : null;
  } catch {
    return null;
  }
}

function isSafeRelativeEvidenceSubpath(subRel: string): boolean {
  if (!subRel || CONTROL_CHAR_RE.test(subRel)) return false;
  const parts = subRel.split('/');
  return parts.every((seg) => Boolean(seg) && seg !== '.' && seg !== '..');
}

/** Collects fresh, containment-verified Layer-2 E2E visual attachments for a completed `/forge` run. */
export function collectForgeVisualEvidence(params: {
  repoRoot: string;
  slug: string;
  startedAtMs: number;
  maxAttachments?: number | undefined;
}): CollectedForgeVisualEvidence {
  const empty: CollectedForgeVisualEvidence = { attachments: [], totalVisualCount: 0, overflowCount: 0 };
  if (!FORGE_SAFE_SLUG_RE.test(params.slug)) return empty;
  const realRepoRoot = safeRealpath(params.repoRoot);
  if (!realRepoRoot) return empty;

  const resultJsonRel = `.crucible-runtime/e2e/${params.slug}-result.json`;
  const resultJsonReal = resolveContainedRegularFile(realRepoRoot, path.join(realRepoRoot, resultJsonRel));
  if (!resultJsonReal) return empty;

  let record: Record<string, unknown>;
  try {
    const parsed = JSON.parse(fs.readFileSync(resultJsonReal, 'utf8')) as unknown;
    if (!isObj(parsed)) return empty;
    record = parsed;
  } catch {
    return empty;
  }

  if (record['schemaVersion'] !== 'crucible-e2e-result-v1' || record['slug'] !== params.slug) return empty;
  const rawTs = record['timestamp'];
  if (typeof rawTs !== 'string' || !rawTs.trim()) return empty;
  const tsMs = Date.parse(rawTs);
  if (!Number.isFinite(tsMs) || tsMs < params.startedAtMs - E2E_CLOCK_SKEW_MS) return empty;

  const candidateReportRel = `.crucible-runtime/e2e/${params.slug}-report.md`;
  const reportRelPath = resolveContainedRegularFile(realRepoRoot, path.join(realRepoRoot, candidateReportRel))
    ? candidateReportRel
    : undefined;
  const passed = typeof record['passed'] === 'boolean' ? record['passed'] : undefined;
  const cacheHit = typeof record['cacheHit'] === 'boolean' ? record['cacheHit'] : undefined;

  const evidencePrefix = `.crucible-runtime/e2e/${params.slug}/evidence/`;
  const realEvidenceDir = resolveContainedDirectory(realRepoRoot, path.join(realRepoRoot, `.crucible-runtime/e2e/${params.slug}/evidence`));
  const collected: ChatAttachment[] = [];

  if (realEvidenceDir && Array.isArray(record['evidenceFiles'])) {
    const seenPaths = new Set<string>();
    const seenRealFiles = new Set<string>();
    for (const rawEntry of record['evidenceFiles']) {
      if (!isObj(rawEntry)) continue;
      const kind = rawEntry['kind'];
      if (kind !== 'image' && kind !== 'video') continue;

      const rawArchived = typeof rawEntry['archivedPath'] === 'string' ? rawEntry['archivedPath'].trim() : '';
      const rawRel = typeof rawEntry['relPath'] === 'string' ? rawEntry['relPath'].trim() : '';
      const rawCandidate = rawArchived || (rawRel ? `${evidencePrefix}${rawRel.replace(/^[\\/]+/, '')}` : '');
      if (!rawCandidate || CONTROL_CHAR_RE.test(rawCandidate)) continue;

      const normCandidate = rawCandidate.replace(/\\/g, '/');
      if (normCandidate.startsWith('/') || /^[A-Za-z]:/.test(normCandidate)) continue;
      if (!normCandidate.startsWith(evidencePrefix)) continue;

      const subRel = normCandidate.slice(evidencePrefix.length);
      if (!isSafeRelativeEvidenceSubpath(subRel)) continue;

      const absCandidate = path.join(realRepoRoot, ...normCandidate.split('/'));
      const realFile = resolveContainedRegularFile(realEvidenceDir, absCandidate);
      if (!realFile) continue;

      const realKey = process.platform === 'win32' ? realFile.toLowerCase() : realFile;
      if (seenPaths.has(normCandidate) || seenRealFiles.has(realKey)) continue;
      seenPaths.add(normCandidate);
      seenRealFiles.add(realKey);

      const cleanRelLabel = rawRel.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
      const label = cleanRelLabel && !CONTROL_CHAR_RE.test(cleanRelLabel) && isSafeRelativeEvidenceSubpath(cleanRelLabel)
        ? cleanRelLabel
        : path.posix.basename(normCandidate);

      collected.push({
        path: normCandidate,
        label,
        isImage: kind === 'image',
        ...(kind === 'video' ? { isVideo: true } : {}),
      });
    }
  }

  const maxCap = params.maxAttachments !== undefined && Number.isFinite(params.maxAttachments)
    ? Math.max(0, Math.floor(params.maxAttachments))
    : MAX_FORGE_VISUAL_ATTACHMENTS;
  const attachments = collected.slice(0, maxCap);
  const totalVisualCount = collected.length;
  const overflowCount = Math.max(0, totalVisualCount - attachments.length);

  return {
    attachments,
    totalVisualCount,
    overflowCount,
    ...(passed !== undefined ? { passed } : {}),
    ...(cacheHit !== undefined ? { cacheHit } : {}),
    ...(reportRelPath ? { reportRelPath } : {}),
  };
}

/** Formats `/forge` CLI output into structured clickable Markdown with visual evidence metadata and post-forge actions. */
export function formatForgeSlashResult(params: {
  repoRoot: string;
  slug: string;
  stdout: string;
  exitCode: number;
  startedAtMs: number;
}): FormattedForgeSlashResult {
  const evidence = collectForgeVisualEvidence({
    repoRoot: params.repoRoot,
    slug: params.slug,
    startedAtMs: params.startedAtMs,
  });
  const trimmedStdout = params.stdout.trim();
  const nonEmptyLines = trimmedStdout
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);
  const isForgeDigest = nonEmptyLines.length > 0 && /^(?:Run|Forge):\s+\S+/.test(nonEmptyLines[0]!.trim());

  if (!isForgeDigest) {
    return {
      isForgeDigest: false,
      markdown: trimmedStdout ? `\`\`\`text\n${trimmedStdout}\n\`\`\`` : '`crucible run` completed.',
      attachments: evidence.attachments,
      suggestedCommands: [],
      autoAccepted: false,
      canAccept: false,
    };
  }

  const findLine = (re: RegExp): string | undefined => nonEmptyLines.map((l) => l.trim()).find((l) => re.test(l));
  const verifyLine = findLine(/^Verify:\s+/i);
  const e2eLine = findLine(/^E2E:\s+/i);
  const verdictLine = findLine(/^Verdict:\s+/i);
  const blindLine = findLine(/^Blind:\s+/i);
  const autoAcceptLine = findLine(/^AutoAccept:\s+/i);

  const trialRan = Boolean(verdictLine);
  const canAcceptMatch = /\b(?:canMerge|canAccept)=(true|false)\b/i.exec(verdictLine ?? blindLine ?? '');
  const verifyPassed = verifyLine ? /^Verify:\s+PASS\b/i.test(verifyLine) : params.exitCode === 0;
  const canAccept = canAcceptMatch ? canAcceptMatch[1]!.toLowerCase() === 'true' : (params.exitCode === 0 && verifyPassed);

  let autoAcceptStatus: FormattedForgeSlashResult['autoAcceptStatus'];
  if (autoAcceptLine) {
    if (/^AutoAccept:\s+ACCEPTED\b/i.test(autoAcceptLine)) autoAcceptStatus = 'accepted';
    else if (/^AutoAccept:\s+SKIPPED\b/i.test(autoAcceptLine)) autoAcceptStatus = 'skipped';
    else if (/^AutoAccept:\s+FAILED\b/i.test(autoAcceptLine)) autoAcceptStatus = 'failed';
  }
  const autoAccepted = autoAcceptStatus === 'accepted';

  let heading: string;
  if (autoAccepted) {
    heading = `### ✅ Run complete · merged automatically: \`${params.slug}\``;
  } else if (autoAcceptStatus === 'failed') {
    heading = `### ⚠️ Run complete (automatic merge failed · worktree retained): \`${params.slug}\``;
  } else if (params.exitCode !== 0 || !canAccept) {
    heading = `### ❌ Verification failed: \`${params.slug}\``;
  } else {
    heading = `### ✅ Run complete: \`${params.slug}\``;
  }

  const mdLines: string[] = [heading, ''];
  const standaloneAcceptLine = `/merge ${params.slug}`;
  for (const rawLine of nonEmptyLines) {
    const trimmed = rawLine.trim();
    if (trimmed === standaloneAcceptLine) continue;
    if (rawLine.startsWith('  ')) {
      mdLines.push(`  - ${trimmed}`);
    } else if (trimmed.startsWith('- ')) {
      mdLines.push(trimmed);
    } else {
      mdLines.push(`- ${trimmed}`);
    }
  }

  const reportLinks: string[] = [];
  if (evidence.reportRelPath) {
    reportLinks.push(`- 📄 E2E report: [E2E report (${params.slug})](${evidence.reportRelPath})`);
  }
  const { trialsDir } = resolveWorkspacePaths(params.repoRoot);
  const normTrialsDir = trialsDir.replace(/\\/g, '/').replace(/\/+$/, '');
  const runtimeTrialRelPath = `.crucible-runtime/trials/${params.slug}.md`;
  const legacyTrialRelPath = `${normTrialsDir}/${params.slug}.md`;
  const realRepoRoot = safeRealpath(params.repoRoot);
  const runtimeTrialReal = realRepoRoot ? resolveContainedRegularFile(realRepoRoot, path.join(realRepoRoot, runtimeTrialRelPath)) : null;
  const legacyTrialReal = !runtimeTrialReal && realRepoRoot ? resolveContainedRegularFile(realRepoRoot, path.join(realRepoRoot, legacyTrialRelPath)) : null;
  const trialRelPath = runtimeTrialReal ? runtimeTrialRelPath : legacyTrialRelPath;
  const trialReal = runtimeTrialReal ?? legacyTrialReal;
  if (trialReal) {
    let includeTrial = trialRan;
    if (!includeTrial) {
      try {
        includeTrial = fs.statSync(trialReal).mtimeMs >= params.startedAtMs - E2E_CLOCK_SKEW_MS;
      } catch { /* ignore */ }
    }
    if (includeTrial) {
      reportLinks.push(`- 🔍 Blind Trial report: [Blind Trial report (${params.slug})](${trialRelPath})`);
    }
  }
  if (reportLinks.length > 0) {
    mdLines.push('', ...reportLinks);
  }

  if (evidence.totalVisualCount > 0) {
    const imgCount = evidence.attachments.filter((a) => a.isImage).length;
    const vidCount = evidence.attachments.filter((a) => a.isVideo).length;
    const parts: string[] = [];
    if (imgCount > 0) parts.push(`🖼 Images ${imgCount}`);
    if (vidCount > 0) parts.push(`🎬 Videos ${vidCount}`);
    const summaryText = parts.length > 0 ? parts.join(' / ') : `${evidence.totalVisualCount}`;
    let overflowText = '';
    if (evidence.overflowCount > 0) {
      overflowText = evidence.reportRelPath
        ? ` (+${evidence.overflowCount} more in [E2E report (${params.slug})](${evidence.reportRelPath}))`
        : ` (+${evidence.overflowCount} more)`;
    }
    mdLines.push('', `- 📎 E2E visual evidence: ${summaryText}${overflowText}`);
  }

  if (autoAccepted) {
    mdLines.push('', `If needed, run \`/revert ${params.slug} <reason>\` to revert the code and retract its lessons.`);
  }

  const rawSuggested = autoAccepted
    ? []
    : autoAcceptStatus === 'failed'
      ? [`/merge ${params.slug}`]
      : params.exitCode === 0 && canAccept
        ? (trialRan ? [`/merge ${params.slug}`] : [`/merge ${params.slug}`, `/review ${params.slug}`])
        : [];
  const suggestedCommands = rawSuggested
    .map((cmd) => validateSuggestedSlashCommand(cmd))
    .filter((cmd): cmd is SuggestedSlashCommand => cmd !== null);

  let failureSummary: string | undefined;
  if (params.exitCode !== 0) {
    const e2eFail = e2eLine && /^E2E:\s+FAIL\b/i.test(e2eLine) ? e2eLine : undefined;
    const blockingDetail = nonEmptyLines
      .map((l) => l.trim())
      .find((l) => /^\[(?:verify\/|[^\]]+\/L[45]\])/.test(l));
    const verifyFail = verifyLine && /^Verify:\s+FAIL\b/i.test(verifyLine) ? verifyLine : undefined;
    failureSummary = e2eFail ?? blockingDetail ?? verifyFail ?? verdictLine;
  }

  return {
    isForgeDigest: true,
    markdown: mdLines.join('\n'),
    attachments: evidence.attachments,
    suggestedCommands,
    autoAccepted,
    ...(autoAcceptStatus ? { autoAcceptStatus } : {}),
    canAccept,
    ...(failureSummary ? { failureSummary } : {}),
  };
}

function formatRevertPathLink(rawPath: string): string {
  const p = rawPath.trim().replace(/\\/g, '/');
  if (!p || CONTROL_CHAR_RE.test(p) || p.includes(']') || p.includes(')')) return `\`${rawPath.trim()}\``;
  return `[${p}](${p})`;
}

/** Formats `/revert` CLI stdout into structured clickable Markdown, returning `null` if stdout is not a revert report. */
export function formatRevertSlashOutput(slug: string, stdout: string): string | null {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith('Reverted ')) return null;
  const lines = trimmed.replace(/\r\n?/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean);
  const out: string[] = [`### ↩️ Revert complete: \`${slug}\``, ''];
  for (const line of lines) {
    if (line.startsWith('Reverted ')) {
      out.push(`- ${line}`);
    } else if (line.startsWith('Post-mortem saved to ')) {
      out.push(`- 📝 Retrospective: ${formatRevertPathLink(line.slice('Post-mortem saved to '.length))}`);
    } else if (line.startsWith('Knowledge card saved to ')) {
      out.push(`- 📚 Knowledge card: ${formatRevertPathLink(line.slice('Knowledge card saved to '.length))}`);
    } else if (line.startsWith('Deprecated knowledge card ')) {
      out.push(`- 🗂️ Deprecated card: ${formatRevertPathLink(line.slice('Deprecated knowledge card '.length))}`);
    } else {
      out.push(`- ${line}`);
    }
  }
  return out.join('\n');
}

export function startSlashCommand(params: StartSlashCommandParams): RunHandle {
  const { parsed } = params;
  if (parsed.kind === 'help') { params.onDone?.(SLASH_HELP_MARKDOWN); return { cancel: () => {} }; }
  if (parsed.kind === 'compact') { params.onDone?.('`/compact` must be run from Consultation Chat.'); return { cancel: () => {} }; }
  if (parsed.kind === 'model') { params.onDone?.(parsed.model ? `Model setting: ${parsed.model}` : 'Run `/model` in chat to see the current model.'); return { cancel: () => {} }; }
  if (parsed.kind === 'unknown') { params.onError?.(`Unknown command: ${parsed.command}\n\n${SLASH_HELP_MARKDOWN}`); return { cancel: () => {} }; }
  if (parsed.kind === 'error') { params.onError?.(parsed.error); return { cancel: () => {} }; }

  const baseArgs = [...parsed.cliArgs];
  const fullArgs = baseArgs.includes('--repo') ? baseArgs : [...baseArgs, '--repo', params.repoRoot];
  const baseEnv = params.env ?? process.env;
  const trimmedChatSessionId = params.chatSessionId?.trim();
  const resolvedEnv: NodeJS.ProcessEnv = trimmedChatSessionId
    ? { ...baseEnv, CRUCIBLE_CHAT_SESSION_ID: trimmedChatSessionId }
    : baseEnv;
  const resolved = resolveNodeCliArgs(fullArgs, params.cliPath, resolvedEnv);
  let cmd: string;
  let cmdArgs: string[];
  try {
    const spawnSpec = resolveWindowsSafeSpawn(resolved.command, resolved.args, resolved.env);
    cmd = spawnSpec.cmd;
    cmdArgs = spawnSpec.cmdArgs;
  } catch (err: unknown) {
    params.onError?.(err instanceof Error ? err.message : String(err));
    return { cancel: () => {} };
  }

  const startedAtMs = Date.now();
  const spawnEnv = parsed.command === 'run' && !resolved.env['CRUCIBLE_PROGRESS']?.trim()
    ? { ...resolved.env, CRUCIBLE_PROGRESS: 'verbose' }
    : resolved.env;
  const child = (params.spawnImpl ?? spawn)(cmd, cmdArgs, { cwd: params.repoRoot, env: spawnEnv, stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true });
  let stdout = '', stderr = '', stdoutBuf = '', stderrBuf = '', settled = false, cancelled = false, lastNote = '';
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
  const pollTimer = parsed.slug ? setInterval(() => {
    try {
      const stFile = path.join(params.repoRoot, '.crucible-runtime', 'status', `${parsed.slug}.json`);
      if (!fs.existsSync(stFile)) return;
      const st = JSON.parse(fs.readFileSync(stFile, 'utf8')) as { phase?: string; note?: string };
      const msg = [st.phase, st.note].filter(Boolean).join(': ');
      if (msg && msg !== lastNote) { lastNote = msg; params.onActivity?.(msg); }
    } catch { /* ignore */ }
  }, 1500) : undefined;

  const pushLine = (line: string): void => {
    const trimmed = line.trim();
    if (trimmed) params.onActivity?.(trunc(trimmed, 80));
  };
  const drainLines = (buf: string, chunk: string): string => {
    const parts = (buf + chunk).split(/\r?\n/);
    const rem = parts.pop() ?? '';
    for (const part of parts) pushLine(part);
    return rem;
  };
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (c: string) => {
    stdout += c;
    stdoutBuf = drainLines(stdoutBuf, c);
  });
  child.stderr?.on('data', (c: string) => {
    stderr = (stderr + c).slice(-16_384);
    stderrBuf = drainLines(stderrBuf, c);
  });
  child.on('error', (err: NodeJS.ErrnoException) => {
    clearInterval(pollTimer); clearTimeout(forceKillTimer);
    if (settled) return;
    settled = true;
    params.onError?.(`CLI launch failed: ${err.message}`, { exitCode: null, stderr });
  });
  child.on('close', (code) => {
    clearInterval(pollTimer); clearTimeout(forceKillTimer);
    if (stdoutBuf.trim()) pushLine(stdoutBuf);
    if (stderrBuf.trim()) pushLine(stderrBuf);
    stdoutBuf = ''; stderrBuf = '';
    if (settled) return;
    settled = true;
    if (cancelled) { params.onCancel?.(); return; }
    if (parsed.command === 'run' && parsed.slug) {
      const formatted = formatForgeSlashResult({
        repoRoot: params.repoRoot,
        slug: parsed.slug,
        stdout,
        exitCode: code ?? 1,
        startedAtMs,
      });
      if (code !== 0) {
        let errStderr = stderr.trim();
        if (errStderr) {
          const filtered = errStderr
            .split(/\r?\n/)
            .filter((line) => !/^\[forge(?:\s+\d+:\d{2})?\]/.test(line.trim()))
            .join('\n')
            .trim();
          errStderr = filtered || (stdout.trim() ? '' : errStderr);
        }
        if (formatted.isForgeDigest) {
          const errMsg = formatted.failureSummary || errStderr || `crucible run exited with code ${String(code)}`;
          params.onError?.(errMsg, {
            exitCode: code,
            stderr,
            markdown: formatted.markdown,
            ...(formatted.attachments.length > 0 ? { attachments: formatted.attachments } : {}),
            ...(formatted.suggestedCommands.length > 0 ? { suggestedCommands: formatted.suggestedCommands } : {}),
          });
        } else {
          const msg = [stdout.trim(), errStderr].filter(Boolean).join('\n') || `crucible ${parsed.command} exited with code ${String(code)}`;
          params.onError?.(msg, {
            exitCode: code,
            stderr,
            ...(formatted.attachments.length > 0 ? { attachments: formatted.attachments } : {}),
          });
        }
        return;
      }
      const meta: SlashCommandResultMeta = {
        ...(formatted.attachments.length > 0 ? { attachments: formatted.attachments } : {}),
        ...(formatted.suggestedCommands.length > 0 ? { suggestedCommands: formatted.suggestedCommands } : {}),
        ...(formatted.autoAccepted ? { autoAccepted: true } : {}),
      };
      if (formatted.isForgeDigest) {
        params.onDone?.(formatted.markdown, meta);
      } else {
        const fallbackMd = stdout.trim() ? `\`\`\`text\n${stdout.trim()}\n\`\`\`` : `\`crucible ${parsed.command}\` completed.`;
        params.onDone?.(fallbackMd, meta);
      }
      return;
    }
    if (code !== 0) {
      const errStderr = stderr.trim();
      const msg = [stdout.trim(), errStderr].filter(Boolean).join('\n') || `crucible ${parsed.command} exited with code ${String(code)}`;
      params.onError?.(msg, { exitCode: code, stderr });
      return;
    }
    if (parsed.command === 'abort' && parsed.slug) {
      const text = stdout.trim();
      params.onDone?.(text ? `⏹ **Aborted \`${parsed.slug}\`**\n\n\`\`\`text\n${text}\n\`\`\`` : `⏹ Task \`${parsed.slug}\` aborted.`);
      return;
    }
    if (parsed.command === 'revert' && parsed.slug) {
      const revertMd = formatRevertSlashOutput(parsed.slug, stdout);
      if (revertMd) { params.onDone?.(revertMd); return; }
    }
    if (parsed.command === 'review' && parsed.slug) {
      const { trialsDir } = resolveWorkspacePaths(params.repoRoot);
      const runtimeTrialMd = path.join(params.repoRoot, '.crucible-runtime', 'trials', `${parsed.slug}.md`);
      const legacyTrialMd = path.join(params.repoRoot, trialsDir, `${parsed.slug}.md`);
      const trialMd = fs.existsSync(runtimeTrialMd) ? runtimeTrialMd : legacyTrialMd;
      if (fs.existsSync(trialMd)) { params.onDone?.(fs.readFileSync(trialMd, 'utf8')); return; }
    }
    if (parsed.command === 'cost' && parsed.cliArgs[1] !== 'sync' && parsed.cliArgs[1] !== 'import' && !parsed.cliArgs.includes('--json')) {
      const { costReportRel } = resolveWorkspacePaths(params.repoRoot);
      const costMd = path.join(params.repoRoot, costReportRel);
      if (fs.existsSync(costMd)) { params.onDone?.(fs.readFileSync(costMd, 'utf8')); return; }
    }
    if (parsed.command === 'overview') { params.onDone?.(stdout.trim() || 'overview.md is empty.'); return; }
    const hasJson = parsed.cliArgs.includes('--json');
    if (!hasJson && ((parsed.command === 'diagnose' && parsed.cliArgs.includes('--md')) || parsed.command === 'stats')) {
      params.onDone?.(stdout.trim() || `\`crucible ${parsed.command}\` completed.`); return;
    }
    params.onDone?.(stdout.trim() ? `\`\`\`text\n${stdout.trim()}\n\`\`\`` : `\`crucible ${parsed.command}\` completed.`);
  });

  return {
    cancel() {
      if (settled || cancelled) return;
      cancelled = true;
      clearInterval(pollTimer);
      try { child.kill(); } catch { /* ignore */ }
      forceKillTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, 1000);
    },
  };
}
