import * as fs from 'node:fs';
import * as path from 'node:path';
import { isPlainObject } from '../../config.js';
import type { ProviderKind } from '../../types.js';
import { type ForgeExitReason, parseTranscriptText, resolveAgyBrainDirs } from '../../observability/cost/usage-cost.js';

export const DEFAULT_HANDOFF_MAX_CHARS = 8_000;
export const MAX_TRANSCRIPT_READ_BYTES = 16 * 1024 * 1024;

const PLAN_MAX_CHARS = 4_500;
const STEPS_MAX_CHARS = 1_000;
const RESPONSE_MAX_CHARS = 1_200;
const THINKING_TOTAL_MAX_CHARS = 1_800;
const ERROR_TOOLS_TOTAL_MAX_CHARS = 800;
const MAX_THINKING_BLOCKS = 3;
const MAX_ERROR_TOOLS = 5;
const SAFE_CONV_ID_RE = /^[A-Za-z0-9._-]+$/;
const CARRIED_OVER_TAG = '*(carried over from previous checkpoint)*';
const KNOWN_HANDOFF_HEADINGS = new Set([
  'progress steps',
  'latest findings',
  'recent thinking & errors',
  'diff summary',
  'recent tool activity',
]);

export type SemanticHandoffSource = 'transcript_full' | 'transcript' | 'stdout' | 'none';

export interface SemanticHandoffSummary {
  source: SemanticHandoffSource;
  sourcePath?: string;
  plan?: string;
  steps?: string[];
  latestResponse?: string;
  thinkingExcerpts?: string[];
  errorTools?: string[];
}

export interface ExtractSemanticHandoffParams {
  provider: ProviderKind;
  conversationId?: string | null;
  stdout?: string | null;
  env?: NodeJS.ProcessEnv;
  brainDirs?: readonly string[];
  maxTranscriptBytes?: number;
}

export interface FormatForgeHandoffParams {
  slug: string;
  timestamp: string;
  exitReason: ForgeExitReason;
  durationMs: number;
  resumeCount: number;
  headSha: string;
  dirtyFilesCount: number;
  diffStat?: string;
  recentTools?: readonly string[];
  semantic?: SemanticHandoffSummary | null;
  previousPlan?: string | null;
  maxChars?: number;
}

function truncateHead(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (!trimmed || maxChars <= 0) return '';
  if (trimmed.length <= maxChars) return trimmed;
  if (maxChars <= 20) return trimmed.slice(0, maxChars);
  return `${trimmed.slice(0, maxChars - 15).trimEnd()}\n...(truncated)`;
}

function truncateTail(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (!trimmed || maxChars <= 0) return '';
  if (trimmed.length <= maxChars) return trimmed;
  if (maxChars <= 20) return trimmed.slice(-maxChars);
  return `...(truncated)\n${trimmed.slice(-(maxChars - 15)).trimStart()}`;
}

function collapseOneLine(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  return collapsed.length <= maxChars ? collapsed : `${collapsed.slice(0, Math.max(1, maxChars - 1))}…`;
}

function unwrapTextArg(val: unknown): string | undefined {
  if (typeof val !== 'string') return undefined;
  let cur = val.trim();
  if (!cur) return undefined;
  if (cur.startsWith('"') && cur.endsWith('"') && cur.length >= 2) {
    try {
      const parsed: unknown = JSON.parse(cur);
      if (typeof parsed === 'string') cur = parsed.trim();
    } catch {
      /* keep raw string */
    }
  }
  return cur || undefined;
}

function parseArgsObject(raw: unknown): Record<string, unknown> | undefined {
  if (isPlainObject(raw)) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    try {
      let parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === 'string') {
        parsed = JSON.parse(parsed);
      }
      if (isPlainObject(parsed)) return parsed;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function parseArrayArg(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    try {
      let parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === 'string') {
        parsed = JSON.parse(parsed);
      }
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function formatBoundedSteps(items: unknown[]): string[] {
  const lines: string[] = [];
  let used = 0;
  for (const item of items) {
    if (!isPlainObject(item)) continue;
    const status = unwrapTextArg(item['status']) ?? 'pending';
    const title = unwrapTextArg(item['title'] ?? item['content'] ?? item['activeForm']);
    if (!title) continue;
    const line = `- [${collapseOneLine(status, 24)}] ${collapseOneLine(title, 180)}`;
    const nextLen = used + (lines.length > 0 ? 1 : 0) + line.length;
    if (nextLen > STEPS_MAX_CHARS) break;
    lines.push(line);
    used = nextLen;
  }
  return lines;
}

function boundThinkingExcerpts(blocks: readonly string[]): string[] {
  const recent = blocks.map((b) => b.trim()).filter(Boolean).slice(-MAX_THINKING_BLOCKS);
  if (recent.length === 0) return [];
  const perBudget = Math.max(120, Math.floor((THINKING_TOTAL_MAX_CHARS - (recent.length - 1) * 2) / recent.length));
  const out: string[] = [];
  let total = 0;
  for (const block of recent) {
    const remaining = THINKING_TOTAL_MAX_CHARS - total - (out.length > 0 ? 2 : 0);
    if (remaining <= 24) break;
    const snippet = truncateTail(block, Math.min(perBudget, remaining));
    if (!snippet) continue;
    out.push(snippet);
    total += snippet.length + (out.length > 1 ? 2 : 0);
  }
  return out;
}

function boundErrorTools(errors: readonly string[]): string[] {
  const recent = errors.map((e) => collapseOneLine(e, 220)).filter(Boolean).slice(-MAX_ERROR_TOOLS);
  const out: string[] = [];
  let used = 0;
  for (const item of recent) {
    const nextLen = used + (out.length > 0 ? 1 : 0) + item.length;
    if (nextLen > ERROR_TOOLS_TOTAL_MAX_CHARS) break;
    out.push(item);
    used = nextLen;
  }
  return out;
}

function readFileTailUtf8(filePath: string, maxBytes: number): string | null {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return null;
    if (st.size <= 0) return '';
    const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.trunc(maxBytes) : MAX_TRANSCRIPT_READ_BYTES;
    const readSize = Math.min(st.size, limit);
    const offset = st.size - readSize;
    const buf = Buffer.allocUnsafe(readSize);
    const fd = fs.openSync(filePath, 'r');
    let totalRead = 0;
    try {
      while (totalRead < readSize) {
        const bytesRead = fs.readSync(fd, buf, totalRead, readSize - totalRead, offset + totalRead);
        if (bytesRead <= 0) break;
        totalRead += bytesRead;
      }
    } finally {
      fs.closeSync(fd);
    }
    let text = buf.subarray(0, totalRead).toString('utf8');
    if (offset > 0) {
      const firstNl = text.indexOf('\n');
      text = firstNl >= 0 ? text.slice(firstNl + 1) : '';
    }
    return text;
  } catch {
    return null;
  }
}

function sanitizeConvId(raw?: string | null): string | null {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed || trimmed.includes('..') || !SAFE_CONV_ID_RE.test(trimmed)) return null;
  return trimmed;
}

function findAgyLogFile(
  conversationId: string,
  brainDirs: readonly string[],
): { filePath: string; source: 'transcript_full' | 'transcript' } | null {
  const candidates: Array<{ fileName: string; source: 'transcript_full' | 'transcript' }> = [
    { fileName: 'transcript_full.jsonl', source: 'transcript_full' },
    { fileName: 'transcript.jsonl', source: 'transcript' },
  ];
  for (const { fileName, source } of candidates) {
    for (const dir of brainDirs) {
      if (!dir?.trim()) continue;
      const p = path.join(dir, conversationId, '.system_generated', 'logs', fileName);
      try {
        if (fs.existsSync(p) && fs.statSync(p).isFile()) return { filePath: p, source };
      } catch {
        /* ignore inaccessible entries */
      }
    }
  }
  return null;
}

function summarizeToolError(toolName: string, args: Record<string, unknown> | undefined, errText?: string): string {
  const detail = args
    ? unwrapTextArg(args['toolSummary'] ?? args['CommandLine'] ?? args['commandLine'] ?? args['command'] ?? args['Path'] ?? args['TargetFile'] ?? args['filePath'] ?? args['path'] ?? args['Query'])
    : undefined;
  const errMsg = errText ? collapseOneLine(errText, 120) : undefined;
  const prefix = detail ? `${toolName}(${collapseOneLine(detail, 60)})` : toolName;
  return errMsg ? `${prefix}: ${errMsg}` : prefix;
}

function extractFromAgyText(raw: string, source: SemanticHandoffSource, sourcePath?: string): SemanticHandoffSummary {
  const rows = parseTranscriptText(raw);
  let plan: string | undefined;
  let steps: string[] | undefined;
  let latestResponse: string | undefined;
  let streamDeltaText = '';
  const thinkingBlocks: string[] = [];
  const errorTools: string[] = [];
  let lastToolName: string | undefined;

  const inspectToolCall = (name: string, args: Record<string, unknown> | undefined, isErrored: boolean, errText?: string): void => {
    lastToolName = name;
    if (name === 'exit_plan_mode' && args) {
      const p = unwrapTextArg(args['plan']);
      if (p) plan = truncateHead(p, PLAN_MAX_CHARS);
    } else if (name === 'update_steps' && args) {
      const formatted = formatBoundedSteps(parseArrayArg(args['steps']));
      if (formatted.length > 0) steps = formatted;
    }
    if (isErrored) {
      errorTools.push(summarizeToolError(name, args, errText));
    }
  };

  for (const { rec } of rows) {
    const recType = typeof rec['type'] === 'string' ? rec['type'] : '';
    const recEvent = typeof rec['event'] === 'string' ? rec['event'] : '';
    const recStatus = typeof rec['status'] === 'string' ? rec['status'].trim().toUpperCase() : '';
    const recIsErr = recStatus === 'ERROR' || recStatus === 'FAILED' || rec['is_error'] === true;

    // 1. Standard Antigravity transcript rows (PLANNER_RESPONSE / GENERIC / TOOL_RESULT)
    if (recType === 'PLANNER_RESPONSE' || Array.isArray(rec['tool_calls']) || typeof rec['thinking'] === 'string') {
      const thinking = unwrapTextArg(rec['thinking']);
      if (thinking) thinkingBlocks.push(thinking);
      const resp = unwrapTextArg(rec['content'] ?? rec['response']);
      if (resp && recType === 'PLANNER_RESPONSE') latestResponse = truncateHead(resp, RESPONSE_MAX_CHARS);

      if (Array.isArray(rec['tool_calls'])) {
        for (const tc of rec['tool_calls']) {
          if (!isPlainObject(tc)) continue;
          const name = unwrapTextArg(tc['name']) ?? 'tool';
          const args = parseArgsObject(tc['args'] ?? tc['arguments'] ?? tc['input']);
          const tcStatus = typeof tc['status'] === 'string' ? tc['status'].trim().toUpperCase() : '';
          const tcErr = unwrapTextArg(tc['error'] ?? tc['error_message']);
          const tcIsErr = recIsErr || tcStatus === 'ERROR' || tcStatus === 'FAILED' || tc['is_error'] === true || Boolean(tcErr);
          inspectToolCall(name, args, tcIsErr, tcErr);
        }
      }
      continue;
    }

    if ((recType === 'GENERIC' || recType === 'TOOL_RESULT') && recIsErr) {
      const toolName = unwrapTextArg(rec['tool_name'] ?? rec['name']) ?? lastToolName ?? 'tool_error';
      const errText = unwrapTextArg(rec['error'] ?? rec['content']);
      errorTools.push(summarizeToolError(toolName, undefined, errText));
      continue;
    }

    // 2. agy stream-json NDJSON stdout events (step_update / result)
    if (recEvent === 'step_update' && isPlainObject(rec['step_update'])) {
      const step = rec['step_update'];
      const stepType = unwrapTextArg(step['step_type']) ?? '';
      const toolInfo = isPlainObject(step['tool_info']) ? step['tool_info'] : undefined;
      const toolCall = isPlainObject(step['tool_call']) ? step['tool_call'] : undefined;
      const args = parseArgsObject(
        step['tool_args'] ?? step['args'] ?? step['tool_input'] ?? step['input'] ?? step['arguments'] ??
        toolInfo?.['parameters'] ?? toolInfo?.['args'] ?? toolCall?.['args'],
      );
      const toolName = unwrapTextArg(step['tool_name'] ?? step['name'] ?? toolInfo?.['name'] ?? toolCall?.['name']) ?? (stepType || undefined);
      const stateRaw = typeof step['state'] === 'string' ? step['state'].trim().toUpperCase() : '';
      const stepErr = stateRaw === 'ERROR' || stateRaw === 'FAILED' || step['is_error'] === true || toolInfo?.['is_error'] === true;

      if (typeof step['thinking'] === 'string' && step['thinking'].trim()) thinkingBlocks.push(step['thinking'].trim());
      if (typeof step['text_delta'] === 'string') streamDeltaText += step['text_delta'];
      else if (stepType === 'agent_response') {
        const txt = unwrapTextArg(step['text'] ?? step['content'] ?? step['response']);
        if (txt) latestResponse = truncateHead(txt, RESPONSE_MAX_CHARS);
      }
      if (toolName && stepType !== 'agent_response') {
        inspectToolCall(toolName, args, stepErr, unwrapTextArg(step['error'] ?? toolInfo?.['error']));
      }
    } else if (recEvent === 'result' && isPlainObject(rec['result'])) {
      const res = rec['result'];
      const txt = unwrapTextArg(res['response']);
      if (txt && !res['is_error']) latestResponse = truncateHead(txt, RESPONSE_MAX_CHARS);
      if (res['is_error'] || res['error']) {
        const errTxt = unwrapTextArg(res['error'] ?? res['response']);
        if (errTxt) errorTools.push(`result: ${collapseOneLine(errTxt, 140)}`);
      }
    }
  }

  if (!latestResponse && streamDeltaText.trim()) {
    latestResponse = truncateHead(streamDeltaText, RESPONSE_MAX_CHARS);
  }

  const boundedThinking = !plan ? boundThinkingExcerpts(thinkingBlocks) : [];
  const boundedErrors = !plan ? boundErrorTools(errorTools) : [];
  return {
    source,
    ...(sourcePath ? { sourcePath } : {}),
    ...(plan ? { plan } : {}),
    ...(steps ? { steps } : {}),
    ...(latestResponse ? { latestResponse } : {}),
    ...(boundedThinking.length > 0 ? { thinkingExcerpts: boundedThinking } : {}),
    ...(boundedErrors.length > 0 ? { errorTools: boundedErrors } : {}),
  };
}

function extractCodexCommandString(item: Record<string, unknown>): string {
  const raw = Array.isArray(item['command']) ? item['command'].map(String).join(' ') : String(item['command'] ?? item['cmd'] ?? '');
  return collapseOneLine(raw || 'command', 100);
}

function extractFromCodexStdout(rawStdout: string): SemanticHandoffSummary {
  let latestResponse: string | undefined;
  const reasoningBlocks: string[] = [];
  const errorTools: string[] = [];

  for (const { rec } of parseTranscriptText(rawStdout)) {
    const type = typeof rec['type'] === 'string' ? rec['type'] : '';
    if ((type === 'error' || type === 'turn.failed') && (typeof rec['message'] === 'string' || rec['error'])) {
      const msg = unwrapTextArg(rec['message']) ?? (isPlainObject(rec['error']) ? unwrapTextArg(rec['error']['message']) : undefined) ?? JSON.stringify(rec['error'] ?? rec);
      if (msg) errorTools.push(`turn: ${collapseOneLine(msg, 160)}`);
      continue;
    }

    const item = isPlainObject(rec['item']) ? rec['item'] : rec;
    const itemType = typeof item['type'] === 'string' ? item['type'] : '';
    if (itemType === 'agent_message' || itemType === 'commentary') {
      const txt = unwrapTextArg(item['text']);
      if (txt) latestResponse = truncateHead(txt, RESPONSE_MAX_CHARS);
    } else if (itemType === 'reasoning') {
      let txt = unwrapTextArg(item['text']);
      if (!txt && Array.isArray(item['summary'])) {
        txt = item['summary']
          .map((s) => (isPlainObject(s) ? unwrapTextArg(s['text']) : unwrapTextArg(s)))
          .filter((s): s is string => Boolean(s))
          .join('\n');
      }
      if (txt) reasoningBlocks.push(txt);
    } else if (itemType === 'command_execution') {
      const code = typeof item['exit_code'] === 'number' ? item['exit_code'] : undefined;
      const failed = (code !== undefined && code !== 0) || item['status'] === 'failed';
      if (failed) {
        const cmd = extractCodexCommandString(item);
        const out = unwrapTextArg(item['aggregated_output'] ?? item['stderr'] ?? item['output']);
        const codeTag = code !== undefined ? ` (exit ${code})` : '';
        errorTools.push(out ? `${cmd}${codeTag}: ${collapseOneLine(out, 110)}` : `${cmd}${codeTag}`);
      }
    } else if (itemType === 'error') {
      const msg = unwrapTextArg(item['message']);
      if (msg) errorTools.push(`error: ${collapseOneLine(msg, 150)}`);
    }
  }

  const boundedThinking = boundThinkingExcerpts(reasoningBlocks);
  const boundedErrors = boundErrorTools(errorTools);
  return {
    source: 'stdout',
    ...(latestResponse ? { latestResponse } : {}),
    ...(boundedThinking.length > 0 ? { thinkingExcerpts: boundedThinking } : {}),
    ...(boundedErrors.length > 0 ? { errorTools: boundedErrors } : {}),
  };
}

function extractClaudeTextContent(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .filter((c): c is Record<string, unknown> => isPlainObject(c) && typeof c['text'] === 'string')
      .map((c) => String(c['text']).trim())
      .filter(Boolean)
      .join(' ');
  }
  return '';
}

function extractFromClaudeStdout(rawStdout: string): SemanticHandoffSummary {
  let plan: string | undefined;
  let steps: string[] | undefined;
  let latestResponse: string | undefined;
  const thinkingBlocks: string[] = [];
  const errorTools: string[] = [];
  const toolNameById = new Map<string, string>();

  const processRecord = (rec: Record<string, unknown>): void => {
    const type = rec['type'];
    if (type === 'assistant' && isPlainObject(rec['message']) && Array.isArray(rec['message']['content'])) {
      const textParts: string[] = [];
      for (const block of rec['message']['content']) {
        if (!isPlainObject(block)) continue;
        const bType = block['type'];
        if (bType === 'text' && typeof block['text'] === 'string' && block['text'].trim()) {
          textParts.push(block['text'].trim());
        } else if (bType === 'thinking') {
          const t = unwrapTextArg(block['thinking'] ?? block['text']);
          if (t) thinkingBlocks.push(t);
        } else if (bType === 'tool_use') {
          const name = unwrapTextArg(block['name']);
          const id = unwrapTextArg(block['id']);
          if (id && name) toolNameById.set(id, name);
          const input = parseArgsObject(block['input']);
          if (name === 'ExitPlanMode' && input) {
            const p = unwrapTextArg(input['plan']);
            if (p) plan = truncateHead(p, PLAN_MAX_CHARS);
          } else if (name === 'TodoWrite' && input) {
            const formatted = formatBoundedSteps(parseArrayArg(input['todos']));
            if (formatted.length > 0) steps = formatted;
          }
        }
      }
      if (textParts.length > 0) latestResponse = truncateHead(textParts.join('\n'), RESPONSE_MAX_CHARS);
      return;
    }

    if (type === 'user' && isPlainObject(rec['message']) && Array.isArray(rec['message']['content'])) {
      for (const block of rec['message']['content']) {
        if (!isPlainObject(block) || block['type'] !== 'tool_result' || block['is_error'] !== true) continue;
        const toolUseId = unwrapTextArg(block['tool_use_id']);
        const toolName = (toolUseId ? toolNameById.get(toolUseId) : undefined) ?? 'tool_result';
        const snippet = extractClaudeTextContent(block['content']);
        errorTools.push(snippet ? `${toolName}: ${collapseOneLine(snippet, 150)}` : toolName);
      }
      return;
    }

    if (type === 'result') {
      if (rec['is_error']) {
        const errTxt = unwrapTextArg(rec['result']) ?? (Array.isArray(rec['errors']) ? rec['errors'].filter((e): e is string => typeof e === 'string').join('; ') : undefined);
        if (errTxt) errorTools.push(`result: ${collapseOneLine(errTxt, 150)}`);
      } else {
        const resTxt = unwrapTextArg(rec['result']);
        if (resTxt) latestResponse = truncateHead(resTxt, RESPONSE_MAX_CHARS);
      }
    }
  };

  for (const rawLine of rawStdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch { continue; }
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (isPlainObject(item)) processRecord(item);
      }
    } else if (isPlainObject(parsed)) {
      processRecord(parsed);
    }
  }

  const boundedThinking = !plan ? boundThinkingExcerpts(thinkingBlocks) : [];
  const boundedErrors = boundErrorTools(errorTools);
  return {
    source: 'stdout',
    ...(plan ? { plan } : {}),
    ...(steps ? { steps } : {}),
    ...(latestResponse ? { latestResponse } : {}),
    ...(boundedThinking.length > 0 ? { thinkingExcerpts: boundedThinking } : {}),
    ...(boundedErrors.length > 0 ? { errorTools: boundedErrors } : {}),
  };
}

/** Deterministically extracts structured planning, progress, and diagnostic context without LLM calls. */
export function extractSemanticHandoff(params: ExtractSemanticHandoffParams): SemanticHandoffSummary {
  try {
    const maxBytes = params.maxTranscriptBytes ?? MAX_TRANSCRIPT_READ_BYTES;
    const stdout = typeof params.stdout === 'string' ? params.stdout : '';

    if (params.provider === 'agy') {
      const safeId = sanitizeConvId(params.conversationId);
      if (safeId) {
        const dirs = params.brainDirs ?? resolveAgyBrainDirs(params.env);
        const found = findAgyLogFile(safeId, dirs);
        if (found) {
          const text = readFileTailUtf8(found.filePath, maxBytes);
          if (text !== null && text.trim().length > 0) {
            return extractFromAgyText(text, found.source, found.filePath);
          }
        }
      }
      if (stdout.trim()) return extractFromAgyText(stdout, 'stdout');
      return { source: 'none' };
    }

    if (params.provider === 'codex') {
      return stdout.trim() ? extractFromCodexStdout(stdout) : { source: 'none' };
    }

    if (params.provider === 'claude') {
      return stdout.trim() ? extractFromClaudeStdout(stdout) : { source: 'none' };
    }

    return { source: 'none' };
  } catch {
    return { source: 'none' };
  }
}

function updateCodeFence(line: string, fence: { char: '`' | '~'; len: number } | null): { char: '`' | '~'; len: number } | null {
  if (fence) {
    const close = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
    if (close && close[1]![0] === fence.char && close[1]!.length >= fence.len) return null;
    return fence;
  }
  const open = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (open) {
    const marker = open[1]!;
    const rest = open[2] ?? '';
    if (marker[0] !== '`' || !rest.includes('`')) {
      return { char: marker[0] as '`' | '~', len: marker.length };
    }
  }
  return null;
}

/** Extracts the `## Latest Plan` body from a prior handoff Markdown file for multi-timeout carry-over. */
export function extractPreviousHandoffPlan(existingHandoffMd: string): string | null {
  if (typeof existingHandoffMd !== 'string' || !existingHandoffMd.trim()) return null;
  const lines = existingHandoffMd.split(/\r?\n/);
  let fence: { char: '`' | '~'; len: number } | null = null;
  let planStart = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const wasInFence = fence !== null;
    fence = updateCodeFence(line, fence);
    if (wasInFence || fence) continue;
    if (/^##\s+Latest Plan\s*$/i.test(line.trim())) {
      planStart = i + 1;
      break;
    }
  }
  if (planStart < 0) return null;

  let hasKnownHeadingAfter = false;
  fence = null;
  for (let i = planStart; i < lines.length; i += 1) {
    const line = lines[i]!;
    const wasInFence = fence !== null;
    fence = updateCodeFence(line, fence);
    if (wasInFence || fence) continue;
    const hMatch = /^##\s+(.+?)\s*$/.exec(line.trim());
    if (hMatch && KNOWN_HANDOFF_HEADINGS.has(hMatch[1]!.toLowerCase())) {
      hasKnownHeadingAfter = true;
      break;
    }
  }

  const collected: string[] = [];
  fence = null;
  for (let i = planStart; i < lines.length; i += 1) {
    const line = lines[i]!;
    const wasInFence = fence !== null;
    fence = updateCodeFence(line, fence);
    if (!wasInFence && !fence) {
      const hMatch = /^##\s+(.+?)\s*$/.exec(line.trim());
      if (hMatch) {
        if (hasKnownHeadingAfter) {
          if (KNOWN_HANDOFF_HEADINGS.has(hMatch[1]!.toLowerCase())) break;
        } else {
          break;
        }
      }
    }
    collected.push(line);
  }

  while (collected.length > 0 && !collected[0]!.trim()) collected.shift();
  while (collected.length > 0 && !collected[collected.length - 1]!.trim()) collected.pop();
  if (collected.length > 0 && /^\*?\(carried over from previous checkpoint\)\*?$/i.test(collected[0]!.trim())) {
    collected.shift();
    while (collected.length > 0 && !collected[0]!.trim()) collected.shift();
  }

  const body = collected.join('\n').trim();
  if (!body || body === '- (none)') return null;
  return body;
}

/** Formats a bounded Markdown handoff note combining git state and extracted semantic context. */
export function formatForgeHandoffMarkdown(params: FormatForgeHandoffParams): string {
  const maxChars = params.maxChars ?? DEFAULT_HANDOFF_MAX_CHARS;
  const semantic = params.semantic ?? null;
  const currentPlan = semantic?.plan?.trim() || '';
  const carriedPlan = !currentPlan ? (params.previousPlan?.trim() || '') : '';
  const effectivePlan = currentPlan || carriedPlan;
  const diffStat = params.diffStat?.trim() || '';
  const recentTools = params.recentTools ?? [];

  const lines: string[] = [
    `# Forge Handoff: ${params.slug}`,
    '',
    `- **Timestamp:** ${params.timestamp}`,
    `- **Exit Reason:** ${params.exitReason}`,
    `- **Duration:** ${params.durationMs}ms`,
    `- **Resume Count:** ${params.resumeCount}`,
    `- **HEAD:** ${params.headSha}`,
    `- **Dirty Files:** ${params.dirtyFilesCount}`,
    `- **Semantic Source:** ${semantic?.source ?? 'none'}`,
    '',
  ];

  if (effectivePlan) {
    lines.push('## Latest Plan');
    if (currentPlan) {
      lines.push(currentPlan);
    } else {
      lines.push(CARRIED_OVER_TAG, '', truncateHead(carriedPlan, PLAN_MAX_CHARS));
    }
    lines.push('');
  }

  if (semantic?.steps?.length) {
    lines.push('## Progress Steps', ...semantic.steps, '');
  }

  const hasFindings = Boolean(semantic?.latestResponse) || (Boolean(effectivePlan) && Boolean(semantic?.errorTools?.length));
  if (hasFindings) {
    lines.push('## Latest Findings');
    if (semantic?.latestResponse) lines.push(semantic.latestResponse);
    if (effectivePlan && semantic?.errorTools?.length) {
      if (semantic.latestResponse) lines.push('');
      lines.push('### Recent Errors', ...semantic.errorTools.map((e) => `- ${e}`));
    }
    lines.push('');
  }

  if (!semantic?.plan && (semantic?.thinkingExcerpts?.length || semantic?.errorTools?.length)) {
    lines.push('## Recent Thinking & Errors');
    if (semantic.thinkingExcerpts?.length) {
      lines.push('### Recent Thinking');
      for (const excerpt of semantic.thinkingExcerpts) {
        lines.push(excerpt, '');
      }
    }
    if (semantic.errorTools?.length) {
      lines.push('### Error Tool Calls', ...semantic.errorTools.map((e) => `- ${e}`), '');
    }
  }

  lines.push(
    '## Diff Summary',
    ...(diffStat ? ['```', diffStat, '```'] : ['- (none)']),
    '',
    '## Recent Tool Activity',
    ...(recentTools.length > 0 ? recentTools.map((t) => `- ${t}`) : ['- (none)']),
    '',
  );

  const rendered = lines.join('\n');
  if (rendered.length <= maxChars) return rendered;
  return truncateHead(rendered, maxChars);
}
