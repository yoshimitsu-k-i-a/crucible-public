import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeWinPath } from '../../config.js';
import { runChildProcess } from '../runners/process-runner.js';

const GIT_TIMEOUT_MS = 60_000;

export class GitIdentityError extends Error {
  constructor(role: 'Author' | 'Committer') {
    super(`Git identity missing (${role}): Gitの氏名またはメールアドレスが未設定です。対象リポジトリで git config --local user.name "氏名" と git config --local user.email "メールアドレス" を設定し、環境変数の上書きも確認してから再試行してください。`);
  }
}

/** Resolve the identities Git will actually use, including environment and worktree overrides. */
export async function assertGitIdentity(cwd: string): Promise<void> {
  const identities = await Promise.all((['Author', 'Committer'] as const).map(async role => {
    const key = `GIT_${role.toUpperCase()}_IDENT`;
    const result = await runChildProcess({
      command: 'git', args: ['var', key], cwd: normalizeWinPath(cwd), timeoutMs: GIT_TIMEOUT_MS,
      env: { ...process.env, LC_ALL: 'C' },
    });
    return { role, key, result };
  }));
  for (const { role, key, result } of identities) {
    if (result.exitCode !== 0) {
      if (/identity unknown|unable to auto-detect email|empty ident name|name consists only of disallowed characters|no (?:name|email) was given/i.test(result.stderr)) {
        throw new GitIdentityError(role);
      }
      throw new Error(`git var ${key} failed: ${result.stderr.trim()}`);
    }
    // Git can accept "Name <>" even though the email is missing.
    const ident = /^([^<>]+)<([^<>]*)>/.exec(result.stdout);
    if (!ident?.[1]?.trim() || !ident[2]?.trim()) throw new GitIdentityError(role);
  }
}

export async function runGitRaw(cwd: string, args: string[]): Promise<string> {
  const res = await runChildProcess({ command: 'git', args, cwd: normalizeWinPath(cwd), timeoutMs: GIT_TIMEOUT_MS });
  if (res.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${(res.stderr || res.stdout).trim()}`);
  return res.stdout;
}
export async function runGit(cwd: string, args: string[]): Promise<string> { return (await runGitRaw(cwd, args)).trim(); }

export async function listConflictFiles(cwd: string): Promise<string[]> {
  const raw = await runGitRaw(cwd, ['diff', '--name-only', '--diff-filter=U', '-z']);
  return raw.split('\0').filter(Boolean);
}

/** Only an unmerged index from this rebase permits conflict recovery. */
export async function rebaseOnto(cwd: string, ref: string) {
  const failure = (detail: string, files: string[], unfinished: boolean) => {
    const conflict = files.length > 0 && !unfinished;
    return { detail, files, unfinished, label: conflict ? 'Rebase conflict' : 'Rebase failed',
      phase: conflict ? 'rebase-conflict' as const : 'rebase-failed' as const };
  };
  let dir: string;
  try {
    dir = await runGit(cwd, ['rev-parse', '--absolute-git-dir']);
  } catch (err) {
    return failure(String(err), [], false);
  }
  const active = () => ['rebase-merge', 'rebase-apply'].some(name => existsSync(join(dir, name)));
  if (active()) return failure('A rebase is already in progress. Check git status.', [], true);
  try {
    await runGit(cwd, ['rebase', ref]);
    return null;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    if (!active()) return failure(detail, [], false);
    const files = await listConflictFiles(cwd).catch(() => []);
    try {
      await runGit(cwd, ['rebase', '--abort']);
    } catch (abortError) {
      return failure(`${detail}\nRebase abort failed: ${String(abortError)}. Check git status.`, files, true);
    }
    return failure(detail, files, false);
  }
}

/** Lists all dirty/untracked paths using NUL-delimited Git porcelain output with expanded untracked files. */
export async function listDirtyPaths(cwd: string): Promise<string[]> {
  const tokens = (await runGitRaw(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])).split('\0');
  const paths: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i]!;
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const filePath = entry.slice(3).replace(/\\/g, '/');
    if (filePath) paths.push(filePath);
    if (status[0] === 'R' || status[0] === 'C' || status[1] === 'R' || status[1] === 'C') {
      const orig = tokens[i + 1];
      if (orig) paths.push(orig.replace(/\\/g, '/'));
      i += 1;
    }
  }
  return paths;
}

export async function assertWorktreeClean(worktreePath: string, slug: string): Promise<string> {
  const dirty = await listDirtyPaths(worktreePath);
  if (dirty.length > 0) throw new Error(`Worktree "${slug}" has uncommitted changes. Commit inside ${worktreePath} first:\n${dirty.join('\n')}`);
  return runGit(worktreePath, ['rev-parse', 'HEAD']);
}
