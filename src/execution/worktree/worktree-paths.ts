import * as fs from 'node:fs';
import * as path from 'node:path';
import { assertSafeSlug, normalizeWinPath } from '../../config.js';

export const getWorktreePath = (repoRoot: string, slug: string): string => path.join(normalizeWinPath(repoRoot), '.crucible-runtime', 'worktrees', assertSafeSlug(slug));
export const getBranchName = (slug: string): string => `crucible/${assertSafeSlug(slug)}`;

/** Verifies that `candidatePath` is a regular non-symlink file strictly inside `rootDir`. */
export function assertSafeContainedSpecPath(rootDir: string, candidatePath: string): 'ok' | 'missing' {
  const normRoot = normalizeWinPath(rootDir), normCandidate = normalizeWinPath(candidatePath);
  const rel = path.relative(normRoot, normCandidate);
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Refusing to read unsafe symlink specification: ${candidatePath}`);
  }
  const segs = rel.split(path.sep);
  let cur = normRoot;
  for (let i = 0; i < segs.length; i += 1) {
    cur = path.join(cur, segs[i]!);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
      throw err;
    }
    if (st.isSymbolicLink() || (i === segs.length - 1 && !st.isFile())) {
      throw new Error(`Refusing to read unsafe symlink specification: ${candidatePath}`);
    }
  }
  const cmp = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
  const realRootCmp = cmp(normalizeWinPath(fs.realpathSync(normRoot)));
  const realCandCmp = cmp(normalizeWinPath(fs.realpathSync(normCandidate)));
  const rootWithSep = realRootCmp.endsWith(path.sep) ? realRootCmp : `${realRootCmp}${path.sep}`;
  if (realCandCmp === realRootCmp || !realCandCmp.startsWith(rootWithSep)) {
    throw new Error(`Refusing to read unsafe symlink specification: ${candidatePath}`);
  }
  return 'ok';
}
