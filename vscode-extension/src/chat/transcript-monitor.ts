import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

export type ObservedActivityState = 'running' | 'done' | 'error' | 'interrupted' | 'unknown';

export interface ObservedToolCallInfo {
  id: string;
  toolName: string;
  detail: string;
  stepIndex: number;
  state: ObservedActivityState;
}

export interface SubagentTranscriptInfo {
  conversationId: string;
  role?: string | undefined;
  typeName?: string | undefined;
  logAbsoluteUri?: string | undefined;
  launchStepIndex: number;
  active: boolean;
  outcome?: 'done' | 'error' | 'interrupted' | 'unknown' | undefined;
  latestStepIndex?: number | undefined;
  latestAction?: string | undefined;
  updatedAtMs?: number | undefined;
  operations?: ObservedToolCallInfo[] | undefined;
  backgroundTasks?: BackgroundTaskTranscriptInfo[] | undefined;
  subagents?: SubagentTranscriptInfo[] | undefined;
}

export interface BackgroundTaskTranscriptInfo {
  taskId: string;
  toolName: string;
  detail: string;
  stepIndex: number;
  logUri?: string | undefined;
  active: boolean;
  outcome?: 'done' | 'error' | 'interrupted' | 'unknown' | undefined;
  updatedAtMs: number;
}

export interface MonitorHeartbeat {
  kind: 'subagent' | 'background_task';
  text: string;
  updatedAtMs: number;
}

export interface TranscriptMonitorSnapshot {
  subagents: SubagentTranscriptInfo[];
  backgroundTasks: BackgroundTaskTranscriptInfo[];
  statusLabel: string | null;
  heartbeat: MonitorHeartbeat | null;
  observedWritePaths?: string[] | undefined;
}

export interface CachedTranscriptRead {
  mtimeMs: number;
  size: number;
  maxBytes?: number | undefined;
  rows: Record<string, unknown>[];
}

export interface InspectTranscriptParams {
  conversationId: string;
  baselineStepIndex?: number | undefined;
  brainDirs?: readonly string[] | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  cache?: Map<string, CachedTranscriptRead> | undefined;
  logAbsoluteUri?: string | undefined;
  depth?: number | undefined;
  visited?: Set<string> | undefined;
}

const SAFE_CONV_ID_RE = /^[A-Za-z0-9._-]+$/;
const STEP_TAIL_MAX_BYTES = 64 * 1024;
const PARENT_TAIL_MAX_BYTES = 512 * 1024;
const CHILD_TAIL_MAX_BYTES = 256 * 1024;
const MAX_INSPECT_DEPTH = 2;

const PATH_ARG_KEYS = ['Path', 'TargetFile', 'AbsolutePath', 'DirectoryPath', 'SearchPath', 'filePath', 'path', 'file_path', 'dir'] as const;
const MUTATION_PATH_ARG_KEYS = ['Path', 'TargetFile', 'AbsolutePath', 'filePath', 'path', 'file_path'] as const;
const FILE_MUTATION_TOOLS = new Set([
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'delete_file',
  'create_file',
]);
const FALLBACK_ARG_KEYS = ['Query', 'query', 'Pattern', 'pattern', 'url', 'Url', 'Description', 'description', 'TypeName', 'typeName'] as const;
const CONTROL_TOOLS = new Set(['invoke_subagent', 'send_message', 'manage_subagents', 'manage_task']);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function trunc(s: string, max = 40): string {
  const pts = Array.from(s.replace(/\s+/g, ' ').trim());
  return pts.length <= max ? pts.join('') : `${pts.slice(0, Math.max(1, max - 1)).join('')}…`;
}

function isSafeConvId(id: string): boolean {
  return Boolean(id) && !id.includes('..') && SAFE_CONV_ID_RE.test(id);
}

function dedupeDirs(raw: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(trimmed);
    }
  }
  return out;
}

export function resolveAgyBrainDirs(
  env: NodeJS.ProcessEnv = process.env,
  explicitBrainDirs?: readonly string[],
  homeDir = os.homedir(),
): string[] {
  if (explicitBrainDirs) {
    const cleaned = dedupeDirs(explicitBrainDirs);
    if (cleaned.length > 0) return cleaned;
  }
  const envVal = env['CRUCIBLE_AGY_BRAIN_DIR']?.trim();
  if (envVal) {
    const cleaned = dedupeDirs(envVal.split(path.delimiter));
    if (cleaned.length > 0) return cleaned;
  }
  return [
    path.join(homeDir, '.gemini', 'antigravity-cli', 'brain'),
    path.join(homeDir, '.gemini', 'antigravity', 'brain'),
  ];
}

export function findTranscriptPath(
  conversationId: string,
  brainDirs?: readonly string[],
  logAbsoluteUri?: string,
): string | null {
  const safeId = conversationId.trim();
  if (!isSafeConvId(safeId)) return null;
  const dirs = brainDirs !== undefined ? dedupeDirs(brainDirs) : resolveAgyBrainDirs();
  for (const dir of dirs) {
    const candidate = path.join(dir, safeId, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch {
      /* ignore inaccessible entry */
    }
  }
  const uri = logAbsoluteUri?.trim();
  if (uri && /^file:\/\//i.test(uri)) {
    try {
      const resolved = fileURLToPath(uri);
      if (path.basename(resolved) === 'transcript.jsonl' && fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
        return resolved;
      }
    } catch {
      /* ignore invalid file:// URI */
    }
  }
  return null;
}

function readTranscriptTail(
  filePath: string,
  maxBytes: number,
  cache?: Map<string, CachedTranscriptRead>,
): { rows: Record<string, unknown>[]; mtimeMs: number } | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    if (stat.size <= 0) return { rows: [], mtimeMs: stat.mtimeMs };
    const cached = cache?.get(filePath);
    if (
      cached &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.size === stat.size &&
      (cached.maxBytes ?? maxBytes) >= maxBytes
    ) {
      return { rows: cached.rows, mtimeMs: stat.mtimeMs };
    }
    const readSize = Math.min(stat.size, maxBytes);
    const offset = stat.size - readSize;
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
    const rows: Record<string, unknown>[] = [];
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isObj(parsed)) rows.push(parsed);
      } catch {
        /* ignore malformed or partially written JSONL lines */
      }
    }
    cache?.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, maxBytes, rows });
    return { rows, mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  }
}

export function getMaxTranscriptStepIndex(conversationId: string, brainDirs?: readonly string[]): number {
  const filePath = findTranscriptPath(conversationId, brainDirs);
  if (!filePath) return -1;
  const read = readTranscriptTail(filePath, STEP_TAIL_MAX_BYTES);
  if (!read) return -1;
  let max = -1;
  for (const row of read.rows) {
    const idx = row['step_index'];
    if (typeof idx === 'number' && Number.isFinite(idx) && idx > max) max = idx;
  }
  return max;
}

export function unwrapTranscriptArg(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  let cur = val.trim();
  if (!cur) return null;
  if (cur.startsWith('"') && cur.endsWith('"') && cur.length >= 2) {
    try {
      const parsed: unknown = JSON.parse(cur);
      if (typeof parsed === 'string') cur = parsed.trim();
    } catch {
      /* keep original string if not valid JSON string */
    }
  }
  return cur ? cur : null;
}

function unwrapStringArrayArg(val: unknown): string[] {
  if (Array.isArray(val)) {
    return val.map(unwrapTranscriptArg).filter((s): s is string => s !== null);
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return [];
    try {
      let parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === 'string') {
        const inner = parsed.trim();
        if (inner.startsWith('[')) {
          try { parsed = JSON.parse(inner); } catch { /* keep inner */ }
        }
      }
      if (Array.isArray(parsed)) return parsed.map(unwrapTranscriptArg).filter((s): s is string => s !== null);
      if (typeof parsed === 'string' && parsed.trim()) return [parsed.trim()];
    } catch {
      return [];
    }
  }
  return [];
}

function parseTranscriptToolArgsObj(args: unknown): Record<string, unknown> | undefined {
  if (isObj(args)) return args;
  if (typeof args === 'string') {
    try {
      const parsed: unknown = JSON.parse(args);
      if (isObj(parsed)) return parsed;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function extractTranscriptWritePath(toolName: string, args: unknown): string | null {
  if (!FILE_MUTATION_TOOLS.has(toolName.trim().toLowerCase())) return null;
  const obj = parseTranscriptToolArgsObj(args);
  if (!obj) return null;
  for (const key of MUTATION_PATH_ARG_KEYS) {
    const val = unwrapTranscriptArg(obj[key]);
    if (val) return val;
  }
  return null;
}

export function summarizeTranscriptToolCall(_toolName: string, args: unknown): string {
  const obj = parseTranscriptToolArgsObj(args);
  if (!obj) return '';

  const summary = unwrapTranscriptArg(obj['toolSummary']);
  if (summary) return trunc(summary, 40);

  const role = unwrapTranscriptArg(obj['Role'] ?? obj['role']);
  if (role) return trunc(role, 40);

  const cmd = unwrapTranscriptArg(obj['CommandLine'] ?? obj['commandLine'] ?? obj['command']);
  if (cmd) return trunc(cmd, 40);

  for (const key of PATH_ARG_KEYS) {
    const val = unwrapTranscriptArg(obj[key]);
    if (val) {
      const base = path.posix.basename(val.replace(/\\/g, '/')) || val;
      return trunc(base, 40);
    }
  }

  for (const key of FALLBACK_ARG_KEYS) {
    const val = unwrapTranscriptArg(obj[key]);
    if (val) return trunc(val, 40);
  }

  return '';
}

function parseRowTimeMs(row: Record<string, unknown>, fallbackMs: number): number {
  const raw = row['created_at'];
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw.trim());
    if (Number.isFinite(ms)) return ms;
  }
  return fallbackMs;
}

function getLogFileMtimeMs(logUri?: string): number | undefined {
  if (!logUri || !/^file:\/\//i.test(logUri)) return undefined;
  try {
    const resolved = fileURLToPath(logUri);
    if (!resolved.toLowerCase().endsWith('.log')) return undefined;
    const st = fs.statSync(resolved);
    return st.isFile() ? st.mtimeMs : undefined;
  } catch {
    return undefined;
  }
}

interface ObservedCallRecord {
  id: string;
  toolName: string;
  detail: string;
  stepIndex: number;
  rowPos: number;
  rowStatus: string;
  errored: boolean;
  adoptedByTaskId?: string | undefined;
}

interface PendingSubagentLaunch {
  role?: string | undefined;
  typeName?: string | undefined;
  launchStepIndex: number;
  launchedAtMs: number;
}

interface RecentToolCall {
  name: string;
  args: unknown;
  stepIndex: number;
  obs?: ObservedCallRecord | undefined;
}

interface InternalInspectResult {
  snapshot: TranscriptMonitorSnapshot;
  operations: ObservedToolCallInfo[];
  latestStepIndex: number | undefined;
  latestRowAction: string | undefined;
  latestUpdatedAtMs: number;
}

function reconcileInactiveSubagentTree(sub: SubagentTranscriptInfo, fallback: 'interrupted' | 'unknown'): void {
  if (sub.operations) {
    sub.operations = sub.operations.map((op) => (op.state === 'running' ? { ...op, state: fallback } : op));
  }
  if (sub.backgroundTasks) {
    sub.backgroundTasks = sub.backgroundTasks.map((t) =>
      t.active ? { ...t, active: false, outcome: fallback } : t,
    );
  }
  if (sub.subagents) {
    for (const nested of sub.subagents) {
      if (nested.active) {
        nested.active = false;
        nested.outcome = fallback;
      }
      reconcileInactiveSubagentTree(nested, nested.outcome === 'interrupted' ? 'interrupted' : fallback);
    }
  }
}

function pickPrimarySubagent(activeSubs: readonly SubagentTranscriptInfo[]): SubagentTranscriptInfo | undefined {
  let best: SubagentTranscriptInfo | undefined;
  for (const sub of activeSubs) {
    if (!best) { best = sub; continue; }
    const subTs = sub.updatedAtMs ?? 0;
    const bestTs = best.updatedAtMs ?? 0;
    if (subTs > bestTs || (subTs === bestTs && sub.launchStepIndex >= best.launchStepIndex)) {
      best = sub;
    }
  }
  return best;
}

function pickPrimaryBackgroundTask(activeTasks: readonly BackgroundTaskTranscriptInfo[]): BackgroundTaskTranscriptInfo | undefined {
  let best: BackgroundTaskTranscriptInfo | undefined;
  for (const task of activeTasks) {
    if (!best) { best = task; continue; }
    if (task.updatedAtMs > best.updatedAtMs || (task.updatedAtMs === best.updatedAtMs && task.stepIndex >= best.stepIndex)) {
      best = task;
    }
  }
  return best;
}

function inspectTranscriptInternal(params: InspectTranscriptParams): InternalInspectResult | null {
  const convId = params.conversationId.trim();
  const depth = params.depth ?? 0;
  if (!isSafeConvId(convId) || depth > MAX_INSPECT_DEPTH) return null;

  const visited = params.visited ?? new Set<string>();
  if (visited.has(convId)) return null;
  const nextVisited = new Set(visited);
  nextVisited.add(convId);

  const brainDirs = params.brainDirs !== undefined ? dedupeDirs(params.brainDirs) : resolveAgyBrainDirs(params.env);
  const filePath = findTranscriptPath(convId, brainDirs, params.logAbsoluteUri);
  if (!filePath) return null;

  const maxBytes = depth === 0 ? PARENT_TAIL_MAX_BYTES : CHILD_TAIL_MAX_BYTES;
  const read = readTranscriptTail(filePath, maxBytes, params.cache);
  if (!read || read.rows.length === 0) return null;

  const baseline = params.baselineStepIndex ?? -1;
  const afterBaseline = read.rows.filter((row) => {
    const idx = row['step_index'];
    if (typeof idx === 'number' && Number.isFinite(idx)) return idx > baseline;
    return baseline < 0;
  });
  if (afterBaseline.length === 0) return null;

  let lastUserIdx = -1;
  for (let i = afterBaseline.length - 1; i >= 0; i -= 1) {
    if (afterBaseline[i]?.['type'] === 'USER_INPUT') {
      lastUserIdx = i;
      break;
    }
  }
  const turnRows = lastUserIdx >= 0 ? afterBaseline.slice(lastUserIdx) : afterBaseline;

  const subagentMap = new Map<string, SubagentTranscriptInfo>();
  const pendingSubagents: PendingSubagentLaunch[] = [];
  const taskMap = new Map<string, BackgroundTaskTranscriptInfo>();
  const observedCalls: ObservedCallRecord[] = [];
  const observedWritePaths: string[] = [];
  const seenWritePaths = new Set<string>();
  const recordWritePath = (rawPath: string | null | undefined): void => {
    if (rawPath && !seenWritePaths.has(rawPath)) {
      seenWritePaths.add(rawPath);
      observedWritePaths.push(rawPath);
    }
  };
  let recentToolCalls: RecentToolCall[] = [];
  let latestStepIndex: number | undefined;
  let latestRowAction: string | undefined;
  let maxRowTs = 0;

  for (let i = 0; i < turnRows.length; i += 1) {
    const row = turnRows[i]!;
    const rawIdx = row['step_index'];
    const stepIdx = typeof rawIdx === 'number' && Number.isFinite(rawIdx) ? rawIdx : i;
    if (typeof rawIdx === 'number' && Number.isFinite(rawIdx)) {
      latestStepIndex = latestStepIndex === undefined ? rawIdx : Math.max(latestStepIndex, rawIdx);
    }
    const rowTs = parseRowTimeMs(row, read.mtimeMs);
    if (rowTs > maxRowTs) maxRowTs = rowTs;
    const rowType = row['type'];

    if (rowType === 'PLANNER_RESPONSE') {
      const rowStatus = typeof row['status'] === 'string' ? row['status'].trim().toUpperCase() : '';
      const toolCalls = Array.isArray(row['tool_calls']) ? row['tool_calls'] : [];
      const nonControlCalls: RecentToolCall[] = [];
      let lastNonEmptyTool: RecentToolCall | undefined;

      for (let callIdx = 0; callIdx < toolCalls.length; callIdx += 1) {
        const tc = toolCalls[callIdx];
        if (!isObj(tc)) continue;
        const name = typeof tc['name'] === 'string' ? tc['name'].trim() : '';
        if (!name) continue;
        const args = tc['args'];
        const argsObj = isObj(args) ? args : {};
        recordWritePath(extractTranscriptWritePath(name, args));
        lastNonEmptyTool = { name, args, stepIndex: stepIdx };
        if (!CONTROL_TOOLS.has(name)) {
          const obs: ObservedCallRecord = {
            id: `${stepIdx}:${callIdx}:${name}`,
            toolName: name,
            detail: summarizeTranscriptToolCall(name, args),
            stepIndex: stepIdx,
            rowPos: i,
            rowStatus,
            errored: false,
          };
          observedCalls.push(obs);
          nonControlCalls.push({ name, args, stepIndex: stepIdx, obs });
        }

        if (name === 'invoke_subagent') {
          const role = unwrapTranscriptArg(argsObj['Role'] ?? argsObj['role']) ?? undefined;
          const typeName = unwrapTranscriptArg(argsObj['TypeName'] ?? argsObj['typeName']) ?? undefined;
          const rawInlineId = tc['conversationId'] ?? tc['conversation_id'] ??
            (isObj(tc['result']) ? (tc['result']['conversationId'] ?? tc['result']['conversation_id']) : undefined);
          const inlineId = typeof rawInlineId === 'string' && isSafeConvId(rawInlineId.trim()) ? rawInlineId.trim() : undefined;
          if (inlineId) {
            const existing = subagentMap.get(inlineId);
            if (existing) {
              existing.active = true;
              delete existing.outcome;
              existing.launchStepIndex = stepIdx;
              existing.updatedAtMs = Math.max(existing.updatedAtMs ?? 0, rowTs);
              if (role) existing.role = role;
              if (typeName) existing.typeName = typeName;
            } else {
              subagentMap.set(inlineId, {
                conversationId: inlineId,
                ...(role ? { role } : {}),
                ...(typeName ? { typeName } : {}),
                launchStepIndex: stepIdx,
                active: true,
                updatedAtMs: rowTs,
              });
            }
          } else {
            pendingSubagents.push({
              ...(role ? { role } : {}),
              ...(typeName ? { typeName } : {}),
              launchStepIndex: stepIdx,
              launchedAtMs: rowTs,
            });
          }
        } else if (name === 'send_message') {
          const recipient = unwrapTranscriptArg(argsObj['Recipient'] ?? argsObj['recipient']);
          if (recipient) {
            const target = subagentMap.get(recipient);
            if (target) {
              target.active = true;
              delete target.outcome;
              target.updatedAtMs = Math.max(target.updatedAtMs ?? 0, rowTs);
            }
          }
        } else if (name === 'manage_subagents') {
          const action = unwrapTranscriptArg(argsObj['Action'] ?? argsObj['action'])?.toLowerCase();
          if (action === 'kill_all') {
            for (const sub of subagentMap.values()) {
              sub.active = false;
              sub.outcome = 'interrupted';
              sub.updatedAtMs = Math.max(sub.updatedAtMs ?? 0, rowTs);
            }
          } else if (action === 'kill') {
            const ids = unwrapStringArrayArg(argsObj['ConversationIds'] ?? argsObj['conversationIds']);
            for (const id of ids) {
              const target = subagentMap.get(id);
              if (target) {
                target.active = false;
                target.outcome = 'interrupted';
                target.updatedAtMs = Math.max(target.updatedAtMs ?? 0, rowTs);
              }
            }
          }
        } else if (name === 'manage_task') {
          const action = unwrapTranscriptArg(argsObj['Action'] ?? argsObj['action'])?.toLowerCase();
          if (action === 'kill') {
            const taskId = unwrapTranscriptArg(argsObj['TaskId'] ?? argsObj['taskId']);
            if (taskId) {
              const target = taskMap.get(taskId);
              if (target) {
                target.active = false;
                target.outcome = 'interrupted';
                target.updatedAtMs = Math.max(target.updatedAtMs, rowTs);
              }
            }
          }
        }
      }

      if (nonControlCalls.length > 0) recentToolCalls = nonControlCalls;
      if (lastNonEmptyTool) {
        const detail = summarizeTranscriptToolCall(lastNonEmptyTool.name, lastNonEmptyTool.args);
        latestRowAction = detail ? `${lastNonEmptyTool.name} (${detail})` : lastNonEmptyTool.name;
      } else {
        latestRowAction = 'Thinking or responding';
      }
    } else if (rowType === 'GENERIC' && typeof row['content'] === 'string') {
      const content = row['content'];
      const genericStatus = typeof row['status'] === 'string' ? row['status'].trim().toUpperCase() : '';
      if (genericStatus === 'ERROR' && recentToolCalls.length === 1 && recentToolCalls[0]?.obs?.rowPos === i - 1) {
        recentToolCalls[0].obs.errored = true;
      }
      for (const m of content.matchAll(/Created the following subagent:\s*(\{[\s\S]*?\})/g)) {
        try {
          const parsed: unknown = JSON.parse(m[1]!);
          if (!isObj(parsed)) continue;
          const rawChildId = parsed['conversationId'] ?? parsed['conversation_id'];
          const childId = typeof rawChildId === 'string' ? rawChildId.trim() : '';
          if (!isSafeConvId(childId)) continue;
          const logUri = typeof parsed['logAbsoluteUri'] === 'string' && parsed['logAbsoluteUri'].trim()
            ? parsed['logAbsoluteUri'].trim()
            : undefined;
          const existing = subagentMap.get(childId);
          if (existing) {
            existing.active = true;
            delete existing.outcome;
            if (logUri) existing.logAbsoluteUri = logUri;
            existing.updatedAtMs = Math.max(existing.updatedAtMs ?? 0, rowTs);
          } else {
            const launch = pendingSubagents.shift();
            subagentMap.set(childId, {
              conversationId: childId,
              ...(launch?.role ? { role: launch.role } : {}),
              ...(launch?.typeName ? { typeName: launch.typeName } : {}),
              ...(logUri ? { logAbsoluteUri: logUri } : {}),
              launchStepIndex: launch?.launchStepIndex ?? stepIdx,
              active: true,
              updatedAtMs: rowTs,
            });
          }
        } catch {
          /* ignore malformed subagent creation JSON */
        }
      }

      const taskMatch = /Tool is running as a background task with task id:\s*([^\s]+)/.exec(content);
      if (taskMatch) {
        const taskId = taskMatch[1]!.trim();
        if (taskId) {
          const desc = /Task Description:\s*([^\r\n]+)/.exec(content)?.[1]?.trim() ?? '';
          const logUri = /Task logs are available at:\s*(file:\/\/[^\s]+)/i.exec(content)?.[1]?.trim();
          const bgIdx = recentToolCalls.findIndex((tc) =>
            tc.name === 'run_command' || (isObj(tc.args) && 'WaitMsBeforeAsync' in tc.args));
          const matchedTc = bgIdx >= 0 ? recentToolCalls.splice(bgIdx, 1)[0] : recentToolCalls.shift();
          if (matchedTc?.obs) matchedTc.obs.adoptedByTaskId = taskId;
          const toolName = matchedTc?.name ?? 'run_command';
          const detail = desc || (matchedTc ? summarizeTranscriptToolCall(matchedTc.name, matchedTc.args) : '');
          taskMap.set(taskId, {
            taskId,
            toolName,
            detail,
            stepIndex: stepIdx,
            ...(logUri ? { logUri } : {}),
            active: true,
            updatedAtMs: rowTs,
          });
        }
      }
    } else if (rowType === 'SYSTEM_MESSAGE' && typeof row['content'] === 'string') {
      const content = row['content'];
      for (const m of content.matchAll(/\bsender=([^\s\]]+)/g)) {
        const sender = m[1]!;
        const sub = subagentMap.get(sender);
        if (sub) {
          sub.active = false;
          sub.outcome = 'done';
          sub.updatedAtMs = Math.max(sub.updatedAtMs ?? 0, rowTs);
        }
        const task = taskMap.get(sender);
        if (task) {
          task.active = false;
          task.outcome = 'done';
          task.updatedAtMs = Math.max(task.updatedAtMs, rowTs);
        }
      }
      for (const m of content.matchAll(/Task id "([^"]+)" finished([^\r\n]*)/g)) {
        const task = taskMap.get(m[1]!);
        if (task) {
          task.active = false;
          const exitMatch = /exit\s+code\s+(-?\d+)/i.exec(m[2] ?? '');
          task.outcome = exitMatch && Number(exitMatch[1]) !== 0 ? 'error' : 'done';
          task.updatedAtMs = Math.max(task.updatedAtMs, rowTs);
        }
      }
    }
  }

  let latestUpdatedAtMs = maxRowTs > 0 ? maxRowTs : read.mtimeMs;
  const backgroundTasks = [...taskMap.values()];
  for (const task of backgroundTasks) {
    if (!task.active) continue;
    const logMtime = getLogFileMtimeMs(task.logUri);
    if (logMtime !== undefined && logMtime > task.updatedAtMs) task.updatedAtMs = logMtime;
    if (task.updatedAtMs > latestUpdatedAtMs) latestUpdatedAtMs = task.updatedAtMs;
  }

  const operations: ObservedToolCallInfo[] = depth > 0
    ? observedCalls
        .filter((c) => !c.adoptedByTaskId)
        .slice(-25)
        .map((c) => {
          const state: ObservedActivityState =
            c.rowStatus === 'ERROR' || c.rowStatus === 'FAILED' || c.errored
              ? 'error'
              : c.rowStatus === 'DONE' || c.rowStatus === 'COMPLETED' || c.rowPos < turnRows.length - 1
                ? 'done'
                : 'running';
          return {
            id: c.id,
            toolName: c.toolName,
            detail: c.detail,
            stepIndex: c.stepIndex,
            state,
          };
        })
    : [];

  const subagents = [...subagentMap.values()];
  for (const sub of subagents) {
    if (depth < MAX_INSPECT_DEPTH) {
      const childRes = inspectTranscriptInternal({
        conversationId: sub.conversationId,
        baselineStepIndex: -1,
        brainDirs,
        ...(params.env ? { env: params.env } : {}),
        ...(params.cache ? { cache: params.cache } : {}),
        ...(sub.logAbsoluteUri ? { logAbsoluteUri: sub.logAbsoluteUri } : {}),
        depth: depth + 1,
        visited: nextVisited,
      });
      if (!childRes) {
        if (sub.active) sub.latestAction = 'Starting';
      } else {
        if (sub.active) {
          if (childRes.latestStepIndex !== undefined) sub.latestStepIndex = childRes.latestStepIndex;
          sub.updatedAtMs = Math.max(sub.updatedAtMs ?? 0, childRes.latestUpdatedAtMs);
          const childActiveTask = pickPrimaryBackgroundTask(childRes.snapshot.backgroundTasks.filter((t) => t.active));
          const childActiveSub = pickPrimarySubagent(childRes.snapshot.subagents.filter((s) => s.active));
          if (childActiveTask) {
            const detailPart = childActiveTask.detail ? ` (${trunc(childActiveTask.detail, 40)})` : '';
            sub.latestAction = `⏳ ${childActiveTask.toolName}${detailPart}`;
          } else if (childActiveSub) {
            const prefix = childActiveSub.role ? `${trunc(childActiveSub.role, 24)}: ` : '';
            sub.latestAction = `↳ ${prefix}${childActiveSub.latestAction ?? 'Starting'}`;
          } else {
            sub.latestAction = childRes.latestRowAction ?? 'Thinking or responding';
          }
        }
        if (childRes.operations.length > 0) sub.operations = childRes.operations;
        if (childRes.snapshot.backgroundTasks.length > 0) sub.backgroundTasks = childRes.snapshot.backgroundTasks;
        if (childRes.snapshot.subagents.length > 0) sub.subagents = childRes.snapshot.subagents;
        for (const wp of childRes.snapshot.observedWritePaths ?? []) recordWritePath(wp);
        if (!sub.active) {
          reconcileInactiveSubagentTree(sub, sub.outcome === 'interrupted' ? 'interrupted' : 'unknown');
        }
      }
    }
    if (sub.active && (sub.updatedAtMs ?? 0) > latestUpdatedAtMs) latestUpdatedAtMs = sub.updatedAtMs!;
  }

  const activeSubs = subagents.filter((s) => s.active);
  const activeTasks = backgroundTasks.filter((t) => t.active);
  let statusLabel: string | null = null;
  let heartbeat: MonitorHeartbeat | null = null;

  if (activeSubs.length > 0) {
    const primary = pickPrimarySubagent(activeSubs)!;
    if (activeSubs.length > 1) {
      statusLabel = `Subagent running (${activeSubs.length})...`;
    } else if (primary.role) {
      statusLabel = `Subagent running: ${trunc(primary.role, 32)}`;
    } else {
      statusLabel = 'Subagent running...';
    }
    const text = primary.latestStepIndex !== undefined
      ? `Subagent [step ${primary.latestStepIndex}]: ${primary.latestAction || 'Thinking or responding'}`
      : 'Subagent: Starting';
    heartbeat = { kind: 'subagent', text, updatedAtMs: primary.updatedAtMs ?? read.mtimeMs };
  } else if (activeTasks.length > 0) {
    const primaryTask = pickPrimaryBackgroundTask(activeTasks)!;
    statusLabel = primaryTask.detail
      ? `Background job running: ${trunc(primaryTask.detail, 28)}`
      : 'Background job running...';
    const detailPart = primaryTask.detail ? ` (${trunc(primaryTask.detail, 40)})` : '';
    heartbeat = {
      kind: 'background_task',
      text: `Task [step ${primaryTask.stepIndex}]: ⏳ ${primaryTask.toolName}${detailPart}`,
      updatedAtMs: primaryTask.updatedAtMs,
    };
  }

  return {
    snapshot: {
      subagents,
      backgroundTasks,
      statusLabel,
      heartbeat,
      ...(observedWritePaths.length > 0 ? { observedWritePaths } : {}),
    },
    operations,
    latestStepIndex,
    latestRowAction,
    latestUpdatedAtMs,
  };
}

export function inspectConversationTranscript(params: InspectTranscriptParams): TranscriptMonitorSnapshot | null {
  return inspectTranscriptInternal(params)?.snapshot ?? null;
}
