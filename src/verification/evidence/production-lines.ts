import * as fs from 'node:fs';
import * as path from 'node:path';
import { normalizeWinPath, resolveProductionRoots } from '../../config.js';
import type { LocConfig, PathsConfig } from '../../types.js';

export const DEFAULT_EXTENSIONS = ['.ts', '.js', '.mjs'];
export const DEFAULT_EXCLUDE_DIRS = ['node_modules', 'dist'];
export const DEFAULT_EXCLUDE_SUFFIXES = ['.test.ts', '.spec.ts', '.d.ts'];

/** Counts lines across production source files under configured roots (skipping symlinks/exclusions). */
export function countProductionLines(targetDir: string, loc?: LocConfig, paths?: Pick<PathsConfig, 'src'>): { files: number; lines: number } {
  const base = normalizeWinPath(targetDir), exts = new Set((loc?.extensions ?? DEFAULT_EXTENSIONS).map((e) => e.toLowerCase()));
  const skipDirs = new Set([...(loc?.excludeDirs ?? DEFAULT_EXCLUDE_DIRS), '.git', '.crucible-runtime'].map((d) => d.toLowerCase()));
  const excludeSuffixes = (loc?.excludeSuffixes ?? DEFAULT_EXCLUDE_SUFFIXES).map((s) => s.toLowerCase()), seen = new Set<string>();
  let files = 0, lines = 0;
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || skipDirs.has(entry.name.toLowerCase())) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.isFile()) continue;
      const lower = entry.name.toLowerCase();
      if (!exts.has(path.extname(lower)) || excludeSuffixes.some((s) => lower.endsWith(s))) continue;
      const key = process.platform === 'win32' ? path.resolve(full).toLowerCase() : path.resolve(full);
      if (seen.has(key)) continue;
      seen.add(key); files += 1;
      const content = fs.readFileSync(full, 'utf8').replace(/\r?\n$/, '');
      if (content.length > 0) lines += content.split(/\r?\n/).length;
    }
  };
  for (const relRoot of resolveProductionRoots(base, loc, paths)) {
    try { const rootAbs = path.join(base, relRoot), st = fs.lstatSync(rootAbs); if (!st.isSymbolicLink() && st.isDirectory()) walk(rootAbs); } catch { /* absent */ }
  }
  return { files, lines };
}

/** Returns true iff `relPath` matches configured production LOC roots/extensions/exclusions. */
export function isProductionFileRel(relPath: string, loc?: LocConfig, defaultRoots: readonly string[] = ['src']): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  const segs = norm.split('/').filter(Boolean);
  if (segs.length === 0) return false;
  const cmp = (s: string): string => (process.platform === 'win32' ? s.toLowerCase() : s);
  const normCmp = cmp(norm);
  const underRoot = (loc?.roots?.length ? loc.roots : defaultRoots).some((r) => {
    const rn = cmp(r.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, ''));
    return !rn || rn === '.' || normCmp.startsWith(`${rn}/`);
  });
  if (!underRoot) return false;
  const skipDirs = new Set([...(loc?.excludeDirs ?? DEFAULT_EXCLUDE_DIRS), '.git', '.crucible-runtime'].map((d) => d.toLowerCase()));
  if (segs.slice(0, -1).some((d) => skipDirs.has(d.toLowerCase()))) return false;
  const exts = new Set((loc?.extensions ?? DEFAULT_EXTENSIONS).map((e) => e.toLowerCase()));
  const excludeSuffixes = (loc?.excludeSuffixes ?? DEFAULT_EXCLUDE_SUFFIXES).map((s) => s.toLowerCase());
  const lowerName = segs[segs.length - 1]!.toLowerCase();
  return exts.has(path.posix.extname(lowerName)) && !excludeSuffixes.some((s) => lowerName.endsWith(s));
}
