import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { spawn } from 'node:child_process';
import { isPlainObject, nonNeg, normalizeWinPath } from '../../config.js';
import type { RunnerRequest, RunnerSuccess, SoftTimeoutContext, SoftTimeoutDecision, SurgeonProgressEvent, SurgeonRequest, SurgeonResult, TokenUsage } from '../../types.js';
import { SURGEON_JSON_SCHEMA } from './agy-runner.js';
import { extractJsonValue, ProcessRunError, requireProviderBinary, runChildProcess, VisualEvaluationUnavailableError, withTempDir } from './process-runner.js';

export interface CodexRunnerDeps { executablePath?: string; homeDir?: string; spawnImpl?: typeof spawn; }

export const CODEX_ISOLATION_ARGS: readonly string[] = [
  '--ignore-user-config', '--ignore-rules', '-c', 'project_doc_max_bytes=0',
  '-c', 'skills.bundled.enabled=false', '-c', 'skills.include_instructions=false',
  '-c', 'features.memories=false', '-c', 'memories.use_memories=false', '-c', 'memories.generate_memories=false',
  '-c', 'features.apps=false', '-c', 'features.plugins=false', '-c', 'features.remote_plugin=false',
  '-c', 'features.hooks=false', '-c', 'features.skip_host_skill_discovery=true',
  '-c', 'features.shell_tool=false', '-c', 'features.unified_exec=false',
  '-c', 'agents.enabled=false', '-c', 'features.multi_agent=false',
  '-c', 'features.code_mode_host=false', '-c', 'features.view_image=false',
  '-c', 'features.computer_use=false', '-c', 'features.browser_use=false', '-c', 'features.browser_use_external=false',
  '-c', 'mcp_servers={}', '-c', 'plugins={}', '-c', 'web_search="disabled"', '-c', 'approval_policy="never"',
];

export const CODEX_INVESTIGATION_ARGS: readonly string[] = [
  '--ignore-user-config', '--ignore-rules', '-c', 'project_doc_max_bytes=0',
  '-c', 'skills.bundled.enabled=false', '-c', 'skills.include_instructions=false',
  '-c', 'features.memories=false', '-c', 'memories.use_memories=false', '-c', 'memories.generate_memories=false',
  '-c', 'features.apps=false', '-c', 'features.plugins=false', '-c', 'features.remote_plugin=false',
  '-c', 'features.hooks=false', '-c', 'features.skip_host_skill_discovery=true',
  '-c', 'agents.enabled=false', '-c', 'features.multi_agent=false',
  '-c', 'features.browser_use=false', '-c', 'features.computer_use=false',
  '-c', 'mcp_servers={}', '-c', 'plugins={}', '-c', 'web_search="disabled"', '-c', 'approval_policy="never"',
];

export function buildCodexArgs(params: { model: string; effort: string; schemaFilePath: string; emptyCwd: string }): string[] {
  return [
    'exec', ...CODEX_ISOLATION_ARGS, '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', '--json', '--color', 'never',
    '--model', params.model, '-c', `model_reasoning_effort="${params.effort}"`, '--output-schema', params.schemaFilePath, '-C', params.emptyCwd, '-',
  ];
}

export interface CodexReadOnlyJsonParams {
  cwd: string;
  model: string;
  effort: string;
  prompt: string;
  jsonSchema: Record<string, unknown>;
  images?: string[];
  timeoutMs: number;
  hardTimeoutMs?: number;
  onSoftTimeout?: (ctx: SoftTimeoutContext) => SoftTimeoutDecision | Promise<SoftTimeoutDecision>;
  onProgress?: (event: { kind: 'init' | 'tool' | 'result'; toolName?: string; state?: 'running' | 'done' | 'error'; detail?: string }) => void;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

export function buildCodexReadOnlyJsonArgs(params: {
  model: string; effort: string; schemaFilePath: string; cwd: string; images?: string[];
}): string[] {
  const hasImages = (params.images?.length ?? 0) > 0;
  const isolationArgs = hasImages
    ? CODEX_ISOLATION_ARGS.map((arg) => (arg === 'features.view_image=false' ? 'features.view_image=true' : arg))
    : CODEX_ISOLATION_ARGS;
  return [
    'exec', ...isolationArgs, '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', '--json', '--color', 'never',
    '--model', params.model, '-c', `model_reasoning_effort="${params.effort}"`, '--output-schema', params.schemaFilePath,
    ...(params.images ?? []).flatMap((img) => ['-i', img]), '-C', params.cwd, '-',
  ];
}

export function resolveCodexAuthSeedPath(env: NodeJS.ProcessEnv = process.env, homeDir = os.homedir()): string | null {
  const explicit = env['CRUCIBLE_CODEX_AUTH_HOME']?.trim();
  const candidates = [
    ...(explicit ? [path.join(explicit, 'auth.json')] : []),
    path.join(homeDir, '.crucible', 'codex-auth', 'auth.json'), path.join(homeDir, '.sidp', 'codex-auth', 'auth.json'),
    path.join(env['CODEX_HOME']?.trim() || path.join(homeDir, '.codex'), 'auth.json'),
  ];
  return candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile()) ?? null;
}

function seedCodexAuth(sandboxRoot: string, env: NodeJS.ProcessEnv, homeDir: string): { tempAuthPath: string; seedBytes: Buffer | null } {
  const seedAuth = resolveCodexAuthSeedPath(env, homeDir), tempAuthPath = path.join(sandboxRoot, 'auth.json');
  const existingBytes = fs.existsSync(tempAuthPath) ? fs.readFileSync(tempAuthPath) : null;
  if (seedAuth) {
    const seedBytes = fs.readFileSync(seedAuth);
    if (!existingBytes || !existingBytes.equals(seedBytes)) fs.writeFileSync(tempAuthPath, seedBytes, { mode: 0o600 });
    return { tempAuthPath, seedBytes };
  }
  return { tempAuthPath, seedBytes: existingBytes };
}

function isSameOrSubpath(candidate: string, base: string): boolean {
  const norm = (p: string): string => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const rel = path.relative(norm(base), norm(candidate));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

async function withCodexHome<T>(persistentHome: string | undefined, homeDir: string, fn: (sandboxRoot: string) => Promise<T>, tempPrefix = 'crucible-codex-investigate-'): Promise<T> {
  if (!persistentHome) return withTempDir(tempPrefix, fn);
  const resolved = path.resolve(persistentHome);
  const roots = homeDir === os.homedir() ? [homeDir] : [homeDir, os.homedir()];
  if (roots.flatMap((h) => [path.join(h, '.codex'), path.join(h, '.sidp', 'codex-auth')]).some((dir) => isSameOrSubpath(resolved, dir))) {
    throw new Error(`Unsafe persistent codexHomeDir targets protected auth directory: ${resolved}`);
  }
  fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
  return fn(resolved);
}

function persistRefreshedCodexAuth(tempAuthPath: string, previousBytes: Buffer | null, env: NodeJS.ProcessEnv, homeDir: string): void {
  if (!fs.existsSync(tempAuthPath)) return;
  const refreshed = fs.readFileSync(tempAuthPath);
  if (previousBytes && refreshed.equals(previousBytes)) return;
  const cacheDir = env['CRUCIBLE_CODEX_AUTH_HOME']?.trim() || path.join(homeDir, '.crucible', 'codex-auth');
  fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  const tmp = path.join(cacheDir, `auth.${randomUUID()}.tmp`);
  fs.writeFileSync(tmp, refreshed, { mode: 0o600 });
  fs.renameSync(tmp, path.join(cacheDir, 'auth.json'));
}

function accumulateCodexUsage(u: unknown, acc: { inputTokens: number; cachedInputTokens: number; outputTokens: number }): void {
  if (!isPlainObject(u)) return;
  const cached = nonNeg(u['cached_input_tokens']);
  acc.cachedInputTokens += cached;
  acc.inputTokens += Math.max(0, nonNeg(u['input_tokens']) - cached);
  acc.outputTokens += nonNeg(u['output_tokens']);
}

const finalizeCodexUsage = (acc: { inputTokens: number; cachedInputTokens: number; outputTokens: number }): TokenUsage | undefined =>
  acc.inputTokens + acc.cachedInputTokens + acc.outputTokens > 0 ? { ...acc } : undefined;

function summarizeCodexCommand(item: Record<string, unknown>): string {
  const raw = Array.isArray(item['command']) ? item['command'].map(String).join(' ') : String(item['command'] ?? item['cmd'] ?? '');
  const unwrapped = raw.replace(/^["']?(?:[^"'\s]*[/\\])?powershell(?:\.exe)?["']?(?:\s+-[A-Za-z-]+)*\s+-Command\s+/i, '').trim();
  const collapsed = (unwrapped || raw).replace(/\s+/g, ' ').replace(/^["']|["']$/g, '').trim() || 'command';
  const pts = Array.from(collapsed);
  return pts.length <= 100 ? collapsed : `${pts.slice(0, 99).join('')}…`;
}

export function parseCodexJsonl(rawStdout: string): { rawOutput: string; usage?: TokenUsage } {
  let rawOutput = '', started = false, completed = false, threadId: string | undefined;
  const acc = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  for (const line of rawStdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
    const rec = JSON.parse(line) as Record<string, unknown>, type = rec['type'];
    if (type === 'thread.started' && typeof rec['thread_id'] === 'string') threadId = rec['thread_id'];
    else if (type === 'turn.started') { if (!threadId || started) throw new Error('Unexpected Codex turn.started.'); started = true; }
    else if (type === 'error' || type === 'turn.failed') throw new Error(`Codex turn failed: ${typeof rec['message'] === 'string' ? rec['message'] : JSON.stringify(rec['error'] ?? rec)}`);
    else if (typeof type === 'string' && type.startsWith('item.')) {
      const item = rec['item'] as Record<string, unknown> | undefined;
      if (!item || typeof item !== 'object') throw new Error('Invalid Codex item.');
      const itemType = String(item['type'] ?? '');
      if (itemType === 'error') { if (!started && typeof item['message'] === 'string') continue; throw new Error(`Codex item error: ${String(item['message'] ?? '')}`); }
      if (['command_execution', 'file_change', 'mcp_tool_call', 'web_search'].includes(itemType)) throw new Error(`Disallowed tool execution in blind Codex runner: ${itemType}`);
      if (type === 'item.completed' && itemType === 'agent_message' && item['phase'] !== 'commentary' && typeof item['text'] === 'string') rawOutput = item['text'];
    } else if (type === 'turn.completed') { completed = true; accumulateCodexUsage(rec['usage'], acc); }
  }
  if (!completed || !rawOutput.trim()) throw new Error('Codex did not complete with a final response.');
  const usage = finalizeCodexUsage(acc);
  return { rawOutput, ...(usage ? { usage } : {}) };
}

/** Runs Codex CLI in an ephemeral read-only sandbox with isolated CODEX_HOME (or staged visual attachments when supplied). */
export async function invokeCodexRunner(req: RunnerRequest, deps: CodexRunnerDeps = {}): Promise<RunnerSuccess> {
  if (req.visualAttachments?.length) {
    if (!req.stagingDir) {
      throw new VisualEvaluationUnavailableError('Visual evaluation unavailable: codex runner received visualAttachments without a validated stagingDir.');
    }
    return invokeCodexReadOnlyJson(
      {
        cwd: req.stagingDir,
        model: req.model,
        effort: req.effort,
        prompt: req.prompt,
        jsonSchema: req.jsonSchema,
        images: req.visualAttachments.map((v) => v.stagedPath),
        timeoutMs: req.timeoutMs,
        ...(req.env ? { env: req.env } : {}),
      },
      deps,
    );
  }
  const env = req.env ?? process.env, homeDir = deps.homeDir ?? os.homedir(), exe = requireProviderBinary('codex', deps.executablePath, env, homeDir);
  return withTempDir('crucible-codex-', async (sandboxRoot) => {
    const emptyCwd = path.join(sandboxRoot, 'workspace'), schemaFilePath = path.join(sandboxRoot, 'schema.json');
    fs.mkdirSync(emptyCwd);
    fs.writeFileSync(schemaFilePath, JSON.stringify(req.jsonSchema), 'utf8');
    const { tempAuthPath, seedBytes } = seedCodexAuth(sandboxRoot, env, homeDir);
    const isJsEntry = /\.(?:[cm]?js)$/i.test(exe);
    const codexArgs = buildCodexArgs({ model: req.model, effort: req.effort, schemaFilePath, emptyCwd });
    const result = await runChildProcess({
      command: isJsEntry ? process.execPath : exe,
      args: [...(isJsEntry ? [exe] : []), ...codexArgs],
      cwd: emptyCwd,
      env: { ...env, CODEX_HOME: sandboxRoot }, timeoutMs: req.timeoutMs, ...(deps.spawnImpl ? { spawnImpl: deps.spawnImpl } : {}),
      stdinText: `You are an isolated Crucible blind inference worker. Use only the supplied context. Do not use tools, MCP calls, inspect files, browse, or delegate. Return only the requested JSON response.\n\n${req.prompt}`,
    });
    persistRefreshedCodexAuth(tempAuthPath, seedBytes, env, homeDir);
    if (result.exitCode !== 0 && !result.stdout.trim()) throw new ProcessRunError(`codex exited with code ${String(result.exitCode)}: ${result.stderr.trim()}`, result);
    try {
      const { rawOutput, usage } = parseCodexJsonl(result.stdout);
      return { parsedJson: extractJsonValue(rawOutput), observedModel: `${req.model}/${req.effort}`, ...(usage ? { usage } : {}) };
    } catch (err: unknown) { throw new ProcessRunError(`${err instanceof Error ? err.message : String(err)} ${result.stderr}`.trim(), result); }
  });
}

function assertValidCodexImagePath(cwd: string, realCwd: string, img: string): void {
  const trimmed = img.trim();
  if (!trimmed) throw new Error('Codex image path must be non-empty.');
  const candidate = path.isAbsolute(trimmed) ? trimmed : path.resolve(cwd, trimmed);
  let st: fs.Stats;
  try { st = fs.lstatSync(candidate); } catch {
    throw new Error(`Codex image path does not exist: ${img}`);
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Codex image path must be a non-symlink regular file: ${img}`);
  }
  const realImg = fs.realpathSync(candidate);
  const norm = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
  const rel = path.relative(norm(realCwd), norm(realImg));
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Codex image path escapes cwd: ${img}`);
  }
}

/** Runs Codex CLI in an ephemeral read-only sandbox inside `params.cwd` with optional staged image attachments and isolated CODEX_HOME. */
export async function invokeCodexReadOnlyJson(
  params: CodexReadOnlyJsonParams,
  deps: CodexRunnerDeps = {},
): Promise<RunnerSuccess> {
  if (!fs.existsSync(params.cwd) || !fs.statSync(params.cwd).isDirectory()) {
    throw new Error(`Codex read-only cwd does not exist: ${params.cwd}`);
  }
  const realCwd = fs.realpathSync(params.cwd);
  const images = params.images ?? [];
  for (const img of images) assertValidCodexImagePath(params.cwd, realCwd, img);

  const env = params.env ?? process.env, homeDir = deps.homeDir ?? os.homedir(), exe = requireProviderBinary('codex', deps.executablePath, env, homeDir);
  return withTempDir('crucible-codex-ro-', async (sandboxRoot) => {
    const schemaFilePath = path.join(sandboxRoot, 'schema.json');
    fs.writeFileSync(schemaFilePath, JSON.stringify(params.jsonSchema), 'utf8');
    const { tempAuthPath, seedBytes } = seedCodexAuth(sandboxRoot, env, homeDir);
    const isJsEntry = /\.(?:[cm]?js)$/i.test(exe);
    const codexArgs = buildCodexReadOnlyJsonArgs({
      model: params.model, effort: params.effort, schemaFilePath, cwd: params.cwd,
      ...(images.length > 0 ? { images } : {}),
    });
    const result = await runChildProcess({
      command: isJsEntry ? process.execPath : exe,
      args: [...(isJsEntry ? [exe] : []), ...codexArgs],
      cwd: params.cwd, env: { ...env, CODEX_HOME: sandboxRoot }, timeoutMs: params.timeoutMs,
      ...(params.hardTimeoutMs !== undefined ? { hardTimeoutMs: params.hardTimeoutMs } : {}),
      ...(params.onSoftTimeout ? { onSoftTimeout: params.onSoftTimeout } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
      ...(params.onProgress ? {
        onStdoutLine: (line: string) => {
          const evt = parseCodexSurgeonProgressLine(line, params.cwd);
          if (!evt) return;
          try {
            if (evt.kind === 'init') {
              params.onProgress!({ kind: 'init' });
            } else if (evt.kind === 'result') {
              params.onProgress!({ kind: 'result', ...(evt.state ? { state: evt.state === 'error' ? 'error' : 'done' } : {}) });
            } else {
              params.onProgress!({
                kind: 'tool',
                ...(evt.toolName ? { toolName: evt.toolName } : {}),
                ...(evt.state ? { state: evt.state === 'error' ? 'error' : evt.state === 'running' ? 'running' : 'done' } : {}),
                ...(evt.detail ? { detail: evt.detail } : {}),
              });
            }
          } catch { /* ignore listener errors */ }
        },
      } : {}),
      ...(deps.spawnImpl ? { spawnImpl: deps.spawnImpl } : {}),
      stdinText: params.prompt,
    });
    persistRefreshedCodexAuth(tempAuthPath, seedBytes, env, homeDir);
    if (result.exitCode !== 0 && !result.stdout.trim()) {
      throw new ProcessRunError(`codex exited with code ${String(result.exitCode)}: ${result.stderr.trim()}`, result);
    }
    try {
      const { rawOutput, usage } = parseCodexJsonl(result.stdout);
      return { parsedJson: extractJsonValue(rawOutput), observedModel: `${params.model}/${params.effort}`, ...(usage ? { usage } : {}) };
    } catch (err: unknown) {
      throw new ProcessRunError(`${err instanceof Error ? err.message : String(err)} ${result.stderr}`.trim(), result);
    }
  });
}

function normalizeCodexTouchedPath(rawPath: string, worktreePath?: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  if (worktreePath) {
    const base = normalizeWinPath(worktreePath);
    const resolved = path.isAbsolute(trimmed) ? normalizeWinPath(trimmed) : normalizeWinPath(path.resolve(base, trimmed));
    const norm = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
    const relCheck = path.relative(norm(base), norm(resolved));
    if (relCheck && relCheck !== '..' && !relCheck.startsWith(`..${path.sep}`) && !relCheck.startsWith('../') && !path.isAbsolute(relCheck)) {
      const rel = path.relative(base, resolved);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel.replace(/\\/g, '/');
      return relCheck.replace(/\\/g, '/');
    }
  }
  return trimmed.replace(/\\/g, '/');
}

function extractCodexFileChangePaths(item: Record<string, unknown>, worktreePath?: string): string[] {
  const out = new Set<string>();
  const add = (raw: unknown): void => {
    if (typeof raw !== 'string') return;
    const norm = normalizeCodexTouchedPath(raw, worktreePath);
    if (norm) out.add(norm);
  };
  if (Array.isArray(item['changes'])) {
    for (const entry of item['changes']) {
      if (isPlainObject(entry)) add(entry['path']);
    }
  }
  add(item['path']);
  return [...out];
}

function extractPartialCodexMeta(rawStdout: string): { threadId?: string; usage?: TokenUsage } {
  let threadId: string | undefined;
  const acc = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  for (const line of rawStdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
    let rec: unknown;
    try { rec = JSON.parse(line); } catch { continue; }
    if (!isPlainObject(rec)) continue;
    if (rec['type'] === 'thread.started' && typeof rec['thread_id'] === 'string' && rec['thread_id'].trim()) {
      threadId = rec['thread_id'].trim();
    } else if (rec['type'] === 'turn.completed') {
      accumulateCodexUsage(rec['usage'], acc);
    }
  }
  const usage = finalizeCodexUsage(acc);
  return { ...(threadId ? { threadId } : {}), ...(usage ? { usage } : {}) };
}

function buildCodexReasoningArgs(effort: string): string[] {
  const trimmed = effort.trim();
  return trimmed && trimmed.toLowerCase() !== 'default' ? ['-c', `model_reasoning_effort="${trimmed}"`] : [];
}

/** Builds CLI arguments for a new Codex Worktree Surgeon invocation (`workspace-write` + `--output-schema`). */
export function buildCodexSurgeonArgs(params: {
  model: string; effort: string; schemaFilePath: string; worktreePath: string; images?: string[]; ephemeral?: boolean; platform?: NodeJS.Platform;
}): string[] {
  return [
    'exec', ...CODEX_INVESTIGATION_ARGS,
    ...((params.platform ?? process.platform) === 'win32' ? ['-c', 'windows.sandbox="unelevated"'] : []),
    ...(params.ephemeral === true ? ['--ephemeral'] : []),
    '--skip-git-repo-check', '--sandbox', 'workspace-write', '--json', '--color', 'never',
    '--model', params.model, ...buildCodexReasoningArgs(params.effort),
    ...(params.images ?? []).flatMap((img) => ['-i', img]),
    '--output-schema', params.schemaFilePath, '-C', params.worktreePath, '-',
  ];
}

/** Builds CLI arguments for resuming an existing Codex Worktree Surgeon thread (`exec resume`). */
export function buildCodexSurgeonResumeArgs(params: {
  threadId: string; model: string; effort: string; schemaFilePath: string; images?: string[]; platform?: NodeJS.Platform;
}): string[] {
  const threadId = params.threadId.trim();
  if (!threadId || threadId.startsWith('-')) throw new Error(`Invalid Codex surgeon resume threadId: "${params.threadId}".`);
  return [
    'exec', 'resume', ...CODEX_INVESTIGATION_ARGS,
    '-c', 'sandbox_mode="workspace-write"',
    ...((params.platform ?? process.platform) === 'win32' ? ['-c', 'windows.sandbox="unelevated"'] : []),
    '--skip-git-repo-check', '--json',
    '--model', params.model, ...buildCodexReasoningArgs(params.effort),
    ...(params.images ?? []).flatMap((img) => ['-i', img]),
    '--output-schema', params.schemaFilePath, threadId, '-',
  ];
}

/** Parses Codex NDJSON output from a Worktree Surgeon run, allowing shell and file_change events. */
export function parseCodexSurgeonJsonl(rawStdout: string, worktreePath?: string): {
  rawOutput: string; observedFiles: string[]; threadId?: string; usage?: TokenUsage;
} {
  let finalMsg = '', latestMsg = '', started = false, completed = false;
  let threadId: string | undefined;
  const observedFiles = new Set<string>();
  const acc = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  for (const line of rawStdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
    let rec: unknown;
    try { rec = JSON.parse(line); } catch { continue; }
    if (!isPlainObject(rec)) continue;
    const type = rec['type'];
    if (type === 'thread.started' && typeof rec['thread_id'] === 'string' && rec['thread_id'].trim()) {
      threadId = rec['thread_id'].trim();
    } else if (type === 'turn.started') {
      started = true;
    } else if (type === 'error' || type === 'turn.failed') {
      throw new Error(`Codex surgeon failed: ${typeof rec['message'] === 'string' ? rec['message'] : JSON.stringify(rec['error'] ?? rec)}`);
    } else if (typeof type === 'string' && type.startsWith('item.')) {
      const item = rec['item'];
      if (!isPlainObject(item)) throw new Error('Invalid Codex item.');
      const itemType = String(item['type'] ?? '');
      if (itemType === 'error') {
        if (!started && typeof item['message'] === 'string') continue;
        throw new Error(`Codex item error: ${String(item['message'] ?? '')}`);
      }
      if (type === 'item.completed' && itemType === 'file_change') {
        for (const f of extractCodexFileChangePaths(item, worktreePath)) observedFiles.add(f);
      } else if (type === 'item.completed' && itemType === 'agent_message' && typeof item['text'] === 'string' && item['text'].trim()) {
        latestMsg = item['text'];
        if (item['phase'] !== 'commentary') finalMsg = item['text'];
      }
    } else if (type === 'turn.completed') {
      completed = true;
      accumulateCodexUsage(rec['usage'], acc);
    }
  }
  const rawOutput = (finalMsg || latestMsg).trim();
  if (!completed || !rawOutput) throw new Error('Codex surgeon did not complete with a final response.');
  const usage = finalizeCodexUsage(acc);
  return { rawOutput, observedFiles: [...observedFiles], ...(threadId ? { threadId } : {}), ...(usage ? { usage } : {}) };
}

/** Parses one Codex NDJSON line into a provider-agnostic `SurgeonProgressEvent`. */
export function parseCodexSurgeonProgressLine(line: string, worktreePath?: string): SurgeonProgressEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let rec: unknown;
  try { rec = JSON.parse(trimmed); } catch { return null; }
  if (!isPlainObject(rec)) return null;
  const type = rec['type'];
  if (type === 'thread.started') {
    const threadId = typeof rec['thread_id'] === 'string' ? rec['thread_id'].trim() : '';
    return threadId ? { kind: 'init', conversationId: threadId } : null;
  }
  if ((type === 'item.started' || type === 'item.completed') && isPlainObject(rec['item'])) {
    const item = rec['item'], itemType = String(item['type'] ?? '');
    if (itemType === 'command_execution') {
      const detail = summarizeCodexCommand(item);
      if (type === 'item.started') return { kind: 'tool', toolName: 'command_execution', state: 'running', detail };
      const code = typeof item['exit_code'] === 'number' ? item['exit_code'] : 0;
      return { kind: 'tool', toolName: 'command_execution', state: code === 0 ? 'done' : 'error', detail };
    }
    if (itemType === 'file_change') {
      const paths = extractCodexFileChangePaths(item, worktreePath);
      const detail = paths.length > 0
        ? (paths.length <= 3 ? paths.join(', ') : `${paths.slice(0, 3).join(', ')} (+${paths.length - 3})`)
        : undefined;
      return { kind: 'tool', toolName: 'file_change', state: type === 'item.started' ? 'running' : 'done', ...(detail ? { detail } : {}) };
    }
    if (type === 'item.completed' && itemType === 'agent_message' && item['phase'] === 'commentary' && typeof item['text'] === 'string' && item['text'].trim()) {
      const pts = Array.from(item['text'].replace(/\s+/g, ' ').trim());
      const detail = pts.length <= 120 ? pts.join('') : `${pts.slice(0, 119).join('')}…`;
      return { kind: 'tool', toolName: 'commentary', state: 'done', detail };
    }
    return null;
  }
  if (type === 'turn.completed') return { kind: 'result', isError: false };
  if (type === 'turn.failed') return { kind: 'result', isError: true };
  return null;
}

/** Runs Codex CLI as a headless Worktree Chief Surgeon with structured JSON output and optional thread persistence. */
export async function invokeCodexSurgeon(req: SurgeonRequest, deps: CodexRunnerDeps = {}): Promise<SurgeonResult> {
  const wt = normalizeWinPath(req.worktreePath);
  let st: fs.Stats;
  try { st = fs.lstatSync(wt); } catch { throw new Error(`Surgeon worktree must be a non-symlink directory: ${req.worktreePath}`); }
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw new Error(`Surgeon worktree must be a non-symlink directory: ${req.worktreePath}`);
  }
  const env = req.env ?? process.env, homeDir = deps.homeDir ?? os.homedir();
  const exe = requireProviderBinary('codex', deps.executablePath, env, homeDir);
  const persistentHome = req.codexHomeDir?.trim() || undefined;
  const resumeThreadId = req.resumeConversationId?.trim() || undefined;
  const realWt = fs.realpathSync(wt);
  const images = (req.visualAttachments ?? []).map((v) => v.stagedPath);
  for (const img of images) assertValidCodexImagePath(wt, realWt, img);
  const observedModel = `${req.model}/${req.effort}`;
  const isJsEntry = /\.(?:[cm]?js)$/i.test(exe);

  const attachErrMeta = (err: ProcessRunError): ProcessRunError => {
    const partial = extractPartialCodexMeta(err.stdout);
    err.conversationId = partial.threadId ?? resumeThreadId ?? null;
    err.observedModel = observedModel;
    if (partial.usage) err.usage = partial.usage;
    return err;
  };

  return withCodexHome(persistentHome, homeDir, async (sandboxRoot) =>
    withTempDir('crucible-codex-surgeon-schema-', async (schemaDir) => {
      const schemaFilePath = path.join(schemaDir, 'schema.json');
      fs.writeFileSync(schemaFilePath, JSON.stringify(SURGEON_JSON_SCHEMA), 'utf8');
      const { tempAuthPath, seedBytes } = seedCodexAuth(sandboxRoot, env, homeDir);
      const surgeonArgs = resumeThreadId
        ? buildCodexSurgeonResumeArgs({ threadId: resumeThreadId, model: req.model, effort: req.effort, schemaFilePath, ...(images.length > 0 ? { images } : {}) })
        : buildCodexSurgeonArgs({ model: req.model, effort: req.effort, schemaFilePath, worktreePath: wt, ...(images.length > 0 ? { images } : {}), ephemeral: !persistentHome });

      let result;
      try {
        result = await runChildProcess({
          command: isJsEntry ? process.execPath : exe,
          args: [...(isJsEntry ? [exe] : []), ...surgeonArgs],
          cwd: wt,
          env: { ...env, CODEX_HOME: sandboxRoot },
          timeoutMs: req.timeoutMs,
          ...(req.hardTimeoutMs !== undefined ? { hardTimeoutMs: req.hardTimeoutMs } : {}),
          ...(req.onSoftTimeout ? { onSoftTimeout: req.onSoftTimeout } : {}),
          ...(deps.spawnImpl ? { spawnImpl: deps.spawnImpl } : {}),
          stdinText: req.prompt,
          ...(req.onProgress ? {
            onStdoutLine: (line: string) => {
              const progressEvt = parseCodexSurgeonProgressLine(line, wt);
              if (!progressEvt) return;
              try { req.onProgress!(progressEvt); } catch { /* ignore listener errors */ }
            },
          } : {}),
        });
      } catch (err: unknown) {
        throw err instanceof ProcessRunError ? attachErrMeta(err) : err;
      } finally {
        try { persistRefreshedCodexAuth(tempAuthPath, seedBytes, env, homeDir); } catch { /* fail-safe auth refresh */ }
      }

      if (result.exitCode !== 0 && !result.stdout.trim()) {
        throw attachErrMeta(new ProcessRunError(`codex exited with code ${String(result.exitCode)}: ${result.stderr.trim()}`, result));
      }
      try {
        const { rawOutput, observedFiles, threadId: parsedThreadId, usage } = parseCodexSurgeonJsonl(result.stdout, wt);
        const parsedJson = extractJsonValue(rawOutput);
        if (!isPlainObject(parsedJson)) throw new Error('Surgeon output must be a JSON object.');
        const summary = typeof parsedJson['summary'] === 'string' ? parsedJson['summary'].trim() : '';
        if (!summary) throw new Error('Surgeon output requires a non-empty summary.');
        const rawFilesTouched = Array.isArray(parsedJson['filesTouched'])
          ? parsedJson['filesTouched'].filter((f): f is string => typeof f === 'string').map((f) => f.trim()).filter(Boolean)
          : [];
        const filesTouched = rawFilesTouched.length > 0 ? rawFilesTouched : observedFiles;
        return {
          summary,
          filesTouched,
          conversationId: parsedThreadId ?? resumeThreadId ?? null,
          observedModel,
          ...(usage ? { usage } : {}),
        };
      } catch (err: unknown) {
        throw attachErrMeta(new ProcessRunError(`${err instanceof Error ? err.message : String(err)} ${result.stderr}`.trim(), result));
      }
    }), 'crucible-codex-surgeon-');
}
