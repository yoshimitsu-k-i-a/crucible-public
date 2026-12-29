import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveNodeCliArgs, resolveWindowsSafeSpawn } from './chat-runner.js';
import type { ChatMessage } from './chat-store.js';

export interface ChatHandoffContextPayload {
  rollingSummaryMd: string;
  ragSectionMd: string;
  hitCount: number;
}

function hasStateDb(repoRoot: string): boolean {
  return fs.existsSync(path.join(repoRoot, '.crucible-runtime', 'crucible.db'));
}

function buildSpawnCommand(resolved: { command: string; args: string[]; env?: NodeJS.ProcessEnv }): { cmd: string; cmdArgs: string[] } {
  const { cmd, cmdArgs } = resolveWindowsSafeSpawn(resolved.command, resolved.args, resolved.env);
  return { cmd, cmdArgs };
}

/** Syncs chat turns into SQLite rolling summary + FTS5 RAG index when the state DB exists (fail-open, zero lock race). */
export function syncChatMemoryAsync(params: {
  repoRoot: string;
  sessionId: string;
  messages: readonly ChatMessage[];
  cliPath?: string | undefined;
}): void {
  if (!hasStateDb(params.repoRoot)) return;
  try {
    const resolved = resolveNodeCliArgs(
      ['proto', 'memory-sync', '--session', params.sessionId, '--repo', params.repoRoot, '--json'],
      params.cliPath,
    );
    const { cmd, cmdArgs } = buildSpawnCommand(resolved);
    const payload = JSON.stringify({
      messages: params.messages.map((m) => ({
        id: m.id,
        role: m.role,
        markdown: m.markdown,
        createdAt: m.createdAt,
      })),
    });
    execFileSync(cmd, cmdArgs, {
      cwd: os.tmpdir(),
      env: resolved.env,
      input: payload,
      encoding: 'utf8',
      stdio: ['pipe', 'ignore', 'ignore'],
      windowsHide: true,
      timeout: 2_500,
    });
  } catch { /* best-effort fail-open */ }
}

/** Fetches rolling session summary + query-relevant earlier dialogue RAG snippets for post-rotation handoff. */
export function fetchChatHandoffContextSync(params: {
  repoRoot: string;
  sessionId: string;
  query: string;
  excludeMessageIds: readonly string[];
  coordinatorMode: boolean;
  cliPath?: string | undefined;
}): ChatHandoffContextPayload | undefined {
  if (!hasStateDb(params.repoRoot)) return undefined;
  try {
    const resolved = resolveNodeCliArgs(
      ['proto', 'memory-context', '--session', params.sessionId, '--repo', params.repoRoot, '--json'],
      params.cliPath,
    );
    const { cmd, cmdArgs } = buildSpawnCommand(resolved);
    const input = JSON.stringify({
      query: params.query,
      excludeMessageIds: params.excludeMessageIds,
      coordinatorMode: params.coordinatorMode,
    });
    const raw = execFileSync(cmd, cmdArgs, {
      cwd: os.tmpdir(),
      env: resolved.env,
      input,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: 2_500,
    });
    const parsed = JSON.parse(raw) as Partial<ChatHandoffContextPayload> | null;
    if (!parsed || typeof parsed !== 'object') return undefined;
    return {
      rollingSummaryMd: typeof parsed.rollingSummaryMd === 'string' ? parsed.rollingSummaryMd : '',
      ragSectionMd: typeof parsed.ragSectionMd === 'string' ? parsed.ragSectionMd : '',
      hitCount: typeof parsed.hitCount === 'number' && Number.isFinite(parsed.hitCount) ? parsed.hitCount : 0,
    };
  } catch {
    return undefined;
  }
}

/** Best-effort deletion of persisted chat memory for a deleted session when the state DB exists. */
export function deleteChatMemoryAsync(params: {
  repoRoot: string;
  sessionId: string;
  cliPath?: string | undefined;
}): void {
  if (!hasStateDb(params.repoRoot)) return;
  try {
    const resolved = resolveNodeCliArgs(
      ['proto', 'memory-delete', '--session', params.sessionId, '--repo', params.repoRoot, '--json'],
      params.cliPath,
    );
    const { cmd, cmdArgs } = buildSpawnCommand(resolved);
    execFileSync(cmd, cmdArgs, {
      cwd: os.tmpdir(),
      env: resolved.env,
      stdio: 'ignore',
      windowsHide: true,
      timeout: 2_000,
    });
  } catch { /* best-effort fail-open */ }
}
