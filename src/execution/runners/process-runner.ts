import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ProviderKind, RunnerRequest, RunnerSuccess, SoftTimeoutContext, SoftTimeoutDecision, TokenUsage } from '../../types.js';
import { resolveProviderBinary } from './binary-resolver.js';

const MAX_STDOUT_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;

export interface ChildProcessRequest {
  command: string; args: string[]; cwd: string; env?: NodeJS.ProcessEnv; stdinText?: string;
  timeoutMs: number; hardTimeoutMs?: number;
  onSoftTimeout?: (ctx: SoftTimeoutContext) => SoftTimeoutDecision | Promise<SoftTimeoutDecision>;
  signal?: AbortSignal;
  windowsVerbatimArguments?: boolean; spawnImpl?: typeof spawn; onStdoutLine?: (line: string) => void;
}
export interface ChildProcessResult { exitCode: number | null; stdout: string; stderr: string; }

export class ProcessRunError extends Error {
  readonly isSpawnEnoent: boolean;
  readonly isTimeout: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  conversationId?: string | null;
  observedModel?: string | null;
  usage?: TokenUsage;
  constructor(message: string, details: { isSpawnEnoent?: boolean; isTimeout?: boolean; stdout?: string; stderr?: string; exitCode?: number | null } = {}) {
    super(message);
    this.name = 'ProcessRunError';
    this.isSpawnEnoent = details.isSpawnEnoent ?? false;
    this.isTimeout = details.isTimeout ?? false;
    this.stdout = details.stdout ?? '';
    this.stderr = details.stderr ?? '';
    this.exitCode = details.exitCode ?? null;
  }
}

export class VisualEvaluationUnavailableError extends Error {
  readonly code = 'VISUAL_EVALUATION_UNAVAILABLE' as const;
  constructor(message: string) {
    super(message);
    this.name = 'VisualEvaluationUnavailableError';
  }
}

export const AUDIT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object', additionalProperties: false,
  properties: {
    recommendation: { type: 'string', enum: ['APPROVE', 'FIX', 'SIMPLIFY', 'CANCEL'] },
    conceptualIntegrityScore: { type: 'number' }, summary: { type: 'string' }, discardRationale: { type: 'string' },
    findings: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        properties: {
          id: { type: 'string' }, severity: { type: 'number' },
          category: { type: 'string', enum: ['correctness', 'spec-mismatch', 'conceptual-integrity', 'over-engineering', 'security', 'edge-case'] },
          filePath: { type: 'string' }, summary: { type: 'string' }, action: { type: 'string' },
        },
        required: ['id', 'severity', 'category', 'filePath', 'summary', 'action'],
      },
    },
    productAlerts: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        properties: {
          id: { type: 'string' },
          category: {
            type: 'string',
            enum: [
              'requirement-contradiction',
              'cross-domain-regression',
              'product-invariant-gap',
              'contract-gap',
              'non-convergence',
              'integrity-anomaly',
            ],
          },
          affectedWorkOrders: { type: 'array', items: { type: 'string' } },
          affectedDomains: { type: 'array', items: { type: 'string' } },
          productImpactSummary: { type: 'string' },
          contractGap: { type: 'string' },
          options: { type: 'array', items: { type: 'string' } },
        },
        required: ['id', 'category', 'affectedWorkOrders', 'affectedDomains', 'productImpactSummary', 'contractGap', 'options'],
      },
    },
  },
  required: ['recommendation', 'conceptualIntegrityScore', 'summary', 'discardRationale', 'findings', 'productAlerts'],
};

export const BLACKBOX_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object', additionalProperties: false,
  properties: { targetedRisks: { type: 'array', items: { type: 'string' } }, testFileContent: { type: 'string' } },
  required: ['targetedRisks', 'testFileContent'],
};

export const CONSENSUS_ROUND_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    summary: { type: 'string' },
    votes: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          issueId: { type: 'string' },
          decision: { type: 'string', enum: ['UPHOLD_BLOCKING', 'DOWNGRADE_ADVISORY', 'REJECT_FALSE_POSITIVE'] },
          rationale: { type: 'string' },
        },
        required: ['issueId', 'decision', 'rationale'],
      },
    },
  },
  required: ['summary', 'votes'],
};

/** Executes a callback with an isolated temporary directory that is always removed afterward. */
export async function withTempDir<T>(
  prefix: string,
  fn: (dir: string) => Promise<T>,
  opts?: { rmSyncImpl?: typeof fs.rmSync; maxRetries?: number; retryDelay?: number },
): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    try {
      (opts?.rmSyncImpl ?? fs.rmSync)(dir, {
        recursive: true,
        force: true,
        maxRetries: opts?.maxRetries ?? 5,
        retryDelay: opts?.retryDelay ?? 100,
      });
    } catch {
      /* best-effort cleanup */
    }
  }
}

export function requireProviderBinary(provider: ProviderKind, explicitPath?: string, env: NodeJS.ProcessEnv = process.env, homeDir = os.homedir()): string {
  const exe = explicitPath ?? resolveProviderBinary(provider, env, homeDir).executablePath;
  if (!exe) throw new ProcessRunError(`${provider} CLI binary not found.`, { isSpawnEnoent: true });
  return exe;
}

const WIN_CMD_META_RE = /[\r\n\0&|<>^%]/;

/** Wraps Windows `.cmd`/`.bat` shims in `cmd.exe /d /c` while rejecting shell metacharacters. */
export function resolveWindowsCmdShimSpawn(
  command: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[]; wrappedCmd: boolean } {
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(command)) {
    if (args.some((a) => WIN_CMD_META_RE.test(a))) {
      throw new ProcessRunError(
        `Refusing to pass cmd.exe metacharacters through Windows batch shim "${command}"; configure a direct executable or .js entry point.`,
      );
    }
    const comSpec = env?.['ComSpec'] || process.env['ComSpec'] || 'cmd.exe';
    return { command: comSpec, args: ['/d', '/c', command, ...args], wrappedCmd: true };
  }
  return { command, args: [...args], wrappedCmd: false };
}

/** Executes a subprocess without a shell, enforcing timeout and bounded stdout/stderr buffers. */
export function runChildProcess(req: ChildProcessRequest): Promise<ChildProcessResult> {
  return new Promise((resolve, reject) => {
    if (req.signal?.aborted) {
      reject(new ProcessRunError(`Process aborted before spawn: ${req.command}`));
      return;
    }
    let resolvedSpawn: { command: string; args: string[]; wrappedCmd: boolean };
    try {
      resolvedSpawn = resolveWindowsCmdShimSpawn(req.command, req.args, req.env);
    } catch (err: unknown) {
      reject(err);
      return;
    }
    const child = (req.spawnImpl ?? spawn)(resolvedSpawn.command, resolvedSpawn.args, {
      cwd: req.cwd, env: req.env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true,
      ...(req.windowsVerbatimArguments !== undefined ? { windowsVerbatimArguments: req.windowsVerbatimArguments } : {}),
    });
    const startedAt = Date.now();
    let lastOutputAt = startedAt;
    let stdout = '', stderr = '', lineBuf = '', settled = false, failure: Error | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let hardTimer: ReturnType<typeof setTimeout> | undefined;
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
    let unrefTimer: ReturnType<typeof setTimeout> | undefined;
    let extensionCount = 0;
    let probeInFlight = false;
    const onAbort = (): void => {
      stopWithError(new ProcessRunError(`Process aborted: ${req.command}`, { stdout, stderr }));
    };
    const clearAllTimers = (): void => {
      clearTimeout(timeoutTimer);
      clearTimeout(hardTimer);
      clearTimeout(forceKillTimer);
      clearTimeout(unrefTimer);
      req.signal?.removeEventListener('abort', onAbort);
    };
    const finish = (err?: Error): void => {
      if (settled) return;
      settled = true;
      clearAllTimers();
      if (err) reject(err); else resolve({ exitCode: child.exitCode, stdout, stderr });
    };
    const terminateProcessTree = (): void => {
      if (process.platform === 'win32' && !req.spawnImpl && typeof child.pid === 'number' && child.pid > 0) {
        try {
          const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
          });
          killer.on('error', () => { /* ignore taskkill spawn failure */ });
          killer.unref?.();
        } catch { /* fallback to child.kill() */ }
      }
      try { child.kill(); } catch { /* exited */ }
    };
    const stopWithError = (err: Error): void => {
      if (failure || settled) return;
      failure = err;
      clearTimeout(timeoutTimer);
      clearTimeout(hardTimer);
      req.signal?.removeEventListener('abort', onAbort);
      terminateProcessTree();
      forceKillTimer = setTimeout(() => {
        if (settled) return;
        try { child.kill('SIGKILL'); } catch { /* unref fallback */ }
        unrefTimer = setTimeout(() => { child.stdin?.destroy(); child.stdout?.destroy(); child.stderr?.destroy(); child.unref?.(); finish(err); }, 1000);
      }, 1000);
    };
    if (req.signal) {
      if (req.signal.aborted) {
        onAbort();
      } else {
        req.signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    const onSoftTimeout = req.onSoftTimeout;
    const hardTimeoutMs =
      typeof req.hardTimeoutMs === 'number' && Number.isFinite(req.hardTimeoutMs) && req.hardTimeoutMs > 0
        ? req.hardTimeoutMs
        : undefined;
    if (hardTimeoutMs !== undefined) {
      hardTimer = setTimeout(
        () => stopWithError(new ProcessRunError(`Process exceeded hard timeout after ${hardTimeoutMs}ms: ${req.command}`, { isTimeout: true, stdout, stderr })),
        hardTimeoutMs,
      );
    }
    const resetInactivityTimer = (): void => {
      if (onSoftTimeout || settled || failure || !(req.timeoutMs > 0)) return;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      timeoutTimer = setTimeout(
        () => stopWithError(new ProcessRunError(`Process timed out after ${req.timeoutMs}ms: ${req.command}`, { isTimeout: true, stdout, stderr })),
        req.timeoutMs,
      );
    };
    if (!onSoftTimeout) {
      resetInactivityTimer();
    } else {
      const handleSoftTimeout = async (): Promise<void> => {
        if (settled || failure || probeInFlight) return;
        probeInFlight = true;
        let decision: SoftTimeoutDecision;
        try {
          decision = await onSoftTimeout({
            elapsedMs: Date.now() - startedAt,
            softTimeoutMs: req.timeoutMs,
            ...(hardTimeoutMs !== undefined ? { hardTimeoutMs } : {}),
            extensionCount,
            stdoutLength: stdout.length,
            stderrLength: stderr.length,
            ...(typeof child.pid === 'number' && child.pid > 0 ? { pid: child.pid } : {}),
            lastOutputAgeMs: Math.max(0, Date.now() - lastOutputAt),
          });
        } catch (err: unknown) {
          probeInFlight = false;
          if (settled || failure) return;
          const detail = err instanceof Error ? err.message : String(err);
          stopWithError(new ProcessRunError(`Process soft timeout probe failed for ${req.command}: ${detail}`, { isTimeout: true, stdout, stderr }));
          return;
        }
        probeInFlight = false;
        if (settled || failure) return;
        if (
          decision &&
          typeof decision === 'object' &&
          decision.action === 'extend' &&
          typeof decision.extendMs === 'number' &&
          Number.isFinite(decision.extendMs) &&
          decision.extendMs > 0
        ) {
          const remainingHardMs = hardTimeoutMs !== undefined ? hardTimeoutMs - (Date.now() - startedAt) : undefined;
          if (remainingHardMs !== undefined && remainingHardMs <= 0) {
            stopWithError(new ProcessRunError(`Process exceeded hard timeout after ${hardTimeoutMs}ms: ${req.command}`, { isTimeout: true, stdout, stderr }));
            return;
          }
          const nextDelayMs = remainingHardMs !== undefined ? Math.min(decision.extendMs, remainingHardMs) : decision.extendMs;
          extensionCount += 1;
          scheduleSoftTimer(nextDelayMs);
          return;
        }
        const reason = decision && typeof decision === 'object' && 'reason' in decision && typeof decision.reason === 'string' && decision.reason
          ? ` (${decision.reason})`
          : '';
        stopWithError(new ProcessRunError(`Process timed out after ${Date.now() - startedAt}ms: ${req.command}${reason}`, { isTimeout: true, stdout, stderr }));
      };
      const scheduleSoftTimer = (delayMs: number): void => {
        clearTimeout(timeoutTimer);
        timeoutTimer = setTimeout(() => { void handleSoftTimeout(); }, delayMs);
      };
      scheduleSoftTimer(req.timeoutMs);
    }
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      lastOutputAt = Date.now();
      resetInactivityTimer();
      if (stdout.length + chunk.length > MAX_STDOUT_BYTES) { stopWithError(new ProcessRunError(`Stdout exceeded ${MAX_STDOUT_BYTES} bytes.`, { stdout, stderr })); return; }
      stdout += chunk;
      if (req.onStdoutLine) {
        lineBuf += chunk;
        const parts = lineBuf.split(/\r?\n/);
        lineBuf = parts.pop() ?? '';
        for (const p of parts) { try { req.onStdoutLine(p); } catch { /* ignore listener errors */ } }
      }
    });
    child.stderr?.on('data', (chunk: string) => { lastOutputAt = Date.now(); resetInactivityTimer(); stderr = (stderr + chunk).slice(-MAX_STDERR_BYTES); });
    child.on('error', (err: NodeJS.ErrnoException) => finish(new ProcessRunError(`Failed to spawn ${req.command}: ${err.message}`, { isSpawnEnoent: err.code === 'ENOENT', stdout, stderr })));
    child.on('close', (code) => {
      if (req.onStdoutLine && lineBuf) { try { req.onStdoutLine(lineBuf); } catch { /* ignore */ } lineBuf = ''; }
      if (failure) { finish(failure); return; }
      settled = true; clearAllTimers(); resolve({ exitCode: code, stdout, stderr });
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(req.stdinText, 'utf8');
  });
}

/** Extracts a JSON value from plain JSON, fenced Markdown JSON, or surrounding prose. */
export function extractJsonValue(rawText: string): unknown {
  const trimmed = rawText.trim();
  if (!trimmed) throw new Error('Model returned empty output instead of JSON.');
  try { return JSON.parse(trimmed); } catch { /* continue */ }
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced?.[1]) { try { return JSON.parse(fenced[1].trim()); } catch { /* continue */ } }
  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first >= 0 && last > first) return JSON.parse(trimmed.slice(first, last + 1));
  throw new Error(`Could not parse JSON from model output: ${trimmed.slice(0, 240)}`);
}

export type ProviderRunnerFn = (req: RunnerRequest) => Promise<RunnerSuccess>;
export type RunnerRegistry = Record<ProviderKind, ProviderRunnerFn>;
