import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveNodeCliArgs, resolveWindowsSafeSpawn } from '../chat/chat-runner.js';

export type ChatWorktreeAction = 'init' | 'status' | 'sync' | 'merge' | 'discard' | 'batch-promote' | 'batch-discard';

export interface ChatWorktreeActiveBatchSummaryView {
  batchId: string;
  status: string;
  stagedCount: number;
  totalCount: number;
  failureReason?: string | undefined;
}

export interface ChatWorktreeStatusView {
  exists: boolean;
  slug: string;
  branchName: string;
  worktreePath: string;
  baseRef: string;
  dirtyCount: number;
  dirtyFiles: string[];
  aheadCount: number;
  behindMainCount: number;
  hasChanges: boolean;
  conflictFiles: string[];
  activeBatch?: ChatWorktreeActiveBatchSummaryView | undefined;
}

export interface ChatWorktreeInitView {
  created: boolean;
  slug: string;
  branchName: string;
  worktreePath: string;
  baseRef: string;
  status: ChatWorktreeStatusView;
}

export interface ChatWorktreeSyncView {
  ok: boolean;
  synced: boolean;
  alreadyUpToDate: boolean;
  conflicted: boolean;
  conflictFiles: string[];
  stashPreserved?: boolean | undefined;
  error?: string | undefined;
  status: ChatWorktreeStatusView;
}

export interface ChatWorktreeMergeView {
  ok: boolean;
  merged: boolean;
  noChanges: boolean;
  phase?: 'rebase-conflict' | 'rebase-failed' | 'verify-failed' | 'precondition-failed' | undefined;
  slug: string;
  branchName: string;
  mergedCommitSha?: string | undefined;
  conflictFiles?: string[] | undefined;
  failedSteps?: Array<{ step: string; detail: string }> | undefined;
  error?: string | undefined;
  cleanupWarning?: string | undefined;
}

export interface ChatWorktreeDiscardView {
  ok: true;
  slug: string;
  branchName: string;
  removedWorktree: boolean;
  removedBranch: boolean;
  cleanupWarning?: string | undefined;
}

export interface RunChatWorktreeCliParams {
  action: ChatWorktreeAction;
  repoRoot: string;
  sessionId: string;
  cliPath?: string | undefined;
  message?: string | undefined;
  timeoutMs?: number | undefined;
}

export type ChatWorktreeCliFn = <T = unknown>(params: RunChatWorktreeCliParams) => Promise<T | null>;

/** Runs `crucible chat-wt <action> <sessionId> --repo <root> --json` without a shell. */
export async function runChatWorktreeCli<T = unknown>(params: RunChatWorktreeCliParams): Promise<T | null> {
  if (!fs.existsSync(path.join(params.repoRoot, '.git'))) {
    if (params.action === 'init' || params.action === 'status') return null;
    throw new Error(`Not a Git repository: ${params.repoRoot}`);
  }
  const cliArgs = ['chat-wt', params.action, params.sessionId, '--repo', params.repoRoot, '--json'];
  if (params.message?.trim()) cliArgs.push('--message', params.message.trim());
  const resolved = resolveNodeCliArgs(cliArgs, params.cliPath);
  const { cmd, cmdArgs } = resolveWindowsSafeSpawn(resolved.command, resolved.args, resolved.env);

  return new Promise<T>((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (err?: Error, value?: T): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (err) reject(err);
      else resolve(value as T);
    };
    const child = spawn(cmd, cmdArgs, {
      cwd: params.repoRoot,
      env: resolved.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    });
    const timer = params.timeoutMs && params.timeoutMs > 0
      ? setTimeout(() => {
          try { child.kill(); } catch { /* ignore */ }
          finish(new Error(`crucible chat-wt ${params.action} timed out after ${params.timeoutMs}ms`));
        }, params.timeoutMs)
      : undefined;
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr?.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-8192); });
    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      if (code !== 0) {
        const trimmedStdout = stdout.trim();
        if (trimmedStdout) {
          try {
            const parsed = JSON.parse(trimmedStdout) as unknown;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof (parsed as Record<string, unknown>)['outcome'] === 'string') {
              finish(undefined, parsed as T);
              return;
            }
          } catch { /* fall through to error rejection */ }
        }
        finish(new Error((stderr || stdout || `crucible chat-wt ${params.action} exited with code ${String(code)}`).trim()));
        return;
      }
      try {
        finish(undefined, JSON.parse(stdout.trim()) as T);
      } catch (err: unknown) {
        finish(new Error(`Invalid JSON from crucible chat-wt ${params.action}: ${err instanceof Error ? err.message : String(err)}`));
      }
    });
  });
}
