import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { normalizeWinPath, SAFE_SLUG_PATTERN } from '../../config.js';

const GIT_TIMEOUT_MS = 60_000;

export function parseRegisteredWorktreeSlugs(
  porcelainOutput: string,
  repoRoot: string | readonly string[],
  platform: NodeJS.Platform = process.platform,
): string[] {
  const roots = Array.isArray(repoRoot) ? repoRoot : [repoRoot];
  const cmp = (p: string): string => (platform === 'win32' ? p.toLowerCase() : p);
  const prefixes = roots
    .map((r) => `${r.replace(/\\/g, '/').replace(/\/+$/, '')}/.crucible-runtime/worktrees/`)
    .filter((p) => p.length > '/.crucible-runtime/worktrees/'.length)
    .map((p) => cmp(p));
  if (prefixes.length === 0) return [];

  const slugs = new Set<string>();
  for (const rawLine of porcelainOutput.split(/\r?\n/)) {
    if (!rawLine.startsWith('worktree ')) continue;
    const wtNorm = rawLine.slice('worktree '.length).trim().replace(/\\/g, '/').replace(/\/+$/, '');
    const wtCmp = cmp(wtNorm);
    for (const prefix of prefixes) {
      if (!wtCmp.startsWith(prefix)) continue;
      const slug = wtNorm.slice(prefix.length);
      if (slug && !slug.includes('/') && SAFE_SLUG_PATTERN.test(slug)) slugs.add(slug);
      break;
    }
  }
  return [...slugs].sort();
}

export function listRegisteredWorktreeSlugs(repoRoot: string): string[] {
  const root = normalizeWinPath(repoRoot);
  let stdout = '';
  try {
    stdout = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
      timeout: GIT_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return [];
  }
  const roots = [root];
  for (const resolveFn of [fs.realpathSync.native, fs.realpathSync]) {
    try {
      const real = normalizeWinPath(resolveFn(root));
      if (!roots.includes(real)) roots.push(real);
    } catch { /* ignore */ }
  }
  return parseRegisteredWorktreeSlugs(stdout, roots);
}
