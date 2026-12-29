import * as fs from 'node:fs';
import * as path from 'node:path';

export const RUNTIME_OVERVIEW_REL_PATH = '.crucible-runtime/overview.md';
export const RUNTIME_COST_REPORT_REL_PATH = '.crucible-runtime/cost-report.md';
export const RUNTIME_STATE_DB_REL_PATH = '.crucible-runtime/crucible.db';

// Watch the directory so checkpoints can replace the WAL. Reads can create an
// empty WAL and touch SHM. A notification only invalidates the displayed data.
export function watchRuntimeDatabase(root: string, changed: () => void): fs.FSWatcher | undefined {
  const dir = path.dirname(path.join(root, RUNTIME_STATE_DB_REL_PATH));
  const db = path.basename(RUNTIME_STATE_DB_REL_PATH);
  try {
    if (!fs.lstatSync(dir).isDirectory()) return;
    const wal = path.join(dir, db + '-wal');
    let lastWrite = '';
    const onWalWrite = (stat: fs.Stats) => {
      const next = stat.size ? stat.size + ':' + stat.mtimeMs : '';
      if (next === lastWrite) return;
      lastWrite = next;
      if (next) changed();
    };
    const watcher = fs.watch(dir, { persistent: false }, (event, file) => {
      if (file === db) changed();
      if (file !== db + '-wal') return;
      if (event === 'rename') { lastWrite = ''; return; }
      if (process.platform !== 'win32') return changed();
      try { onWalWrite(fs.statSync(wal)); } catch { changed(); }
    });
    watcher.on('error', () => watcher.close());
    // Windows can delay directory notifications until a SQLite handle closes.
    // Node shares the stat watcher for this path. Only a changed, nonempty WAL
    // triggers CLI work, even if both the chat and cockpit are visible.
    if (process.platform === 'win32') {
      try {
        fs.watchFile(wal, { persistent: false, interval: 200 }, onWalWrite);
        watcher.once('close', () => fs.unwatchFile(wal, onWalWrite));
      } catch { /* Directory notifications and regular polling remain available. */ }
    }
    return watcher;
  } catch {
    return; // The next periodic request retries if the directory isn't ready.
  }
}

export interface ResolvedWorkspacePaths {
  specsDir: string;
  docsDir: string;
  srcDir: string;
  testsDir: string;
  trialsDir: string;
  discardsDir: string;
  usageLedgerRel: string;
  costReportRel: string;
  runtimeOverviewRel: string;
  runtimeCostReportRel: string;
  srcRoots: string[];
}

const isPlainObject = (val: unknown): val is Record<string, unknown> =>
  typeof val === 'object' && val !== null && !Array.isArray(val);

function isExistingFile(absPath: string): boolean {
  try {
    return fs.statSync(absPath).isFile();
  } catch {
    return false;
  }
}

function isExistingDir(absPath: string): boolean {
  try {
    return fs.statSync(absPath).isDirectory();
  } catch {
    return false;
  }
}

function parseSafeRelPath(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.includes('\0')) return undefined;
  const trimmed = raw.trim();
  const body = trimmed.replace(/[/\\]+$/, '');
  if (
    !body ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    /^[a-zA-Z]:/.test(trimmed) ||
    path.win32.isAbsolute(trimmed) ||
    path.posix.isAbsolute(trimmed)
  ) {
    return undefined;
  }
  const segs = body.split(/[/\\]/);
  if (
    segs.some(
      (s) =>
        !s ||
        s === '.' ||
        s === '..' ||
        s.toLowerCase() === '.git' ||
        s.toLowerCase() === '.crucible-runtime',
    )
  ) {
    return undefined;
  }
  return segs.join('/');
}

function detectDir(repoRoot: string, shortName: string, fullName: string): string {
  if (!repoRoot) return shortName;
  if (isExistingDir(path.join(repoRoot, shortName))) return shortName;
  if (isExistingDir(path.join(repoRoot, fullName))) return fullName;
  return shortName;
}

function readRawConfig(repoRoot: string): Record<string, unknown> | null {
  try {
    if (!repoRoot) return null;
    const cfgPath = path.join(repoRoot, 'crucible.config.json');
    if (!fs.existsSync(cfgPath)) return null;
    const parsed: unknown = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Resolves configurable workspace directories (`paths`, `loc.roots`, and short/full-name fallbacks) without throwing. */
export function resolveWorkspacePaths(repoRoot: string): ResolvedWorkspacePaths {
  const cfg = readRawConfig(repoRoot);
  const rawPaths = cfg && isPlainObject(cfg['paths']) ? cfg['paths'] : undefined;
  const rawLoc = cfg && isPlainObject(cfg['loc']) ? cfg['loc'] : undefined;

  const locRoots: string[] = [];
  if (Array.isArray(rawLoc?.['roots'])) {
    const seen = new Set<string>();
    for (const item of rawLoc['roots']) {
      const safe = parseSafeRelPath(item);
      if (safe && !seen.has(safe)) {
        seen.add(safe);
        locRoots.push(safe);
      }
    }
  }

  const specsDir = parseSafeRelPath(rawPaths?.['specs']) ?? detectDir(repoRoot, 'specs', 'specifications');
  const docsDir = parseSafeRelPath(rawPaths?.['docs']) ?? detectDir(repoRoot, 'docs', 'documentation');
  const srcDir = parseSafeRelPath(rawPaths?.['src']) ?? locRoots[0] ?? detectDir(repoRoot, 'src', 'source');
  const testsDir = parseSafeRelPath(rawPaths?.['tests']) ?? detectDir(repoRoot, 'tests', 'test');
  const srcRoots = locRoots.length > 0 ? locRoots : [srcDir];

  return {
    specsDir,
    docsDir,
    srcDir,
    testsDir,
    trialsDir: `${docsDir}/trials`,
    discardsDir: `${docsDir}/discards`,
    usageLedgerRel: `${docsDir}/usage.jsonl`,
    costReportRel: `${docsDir}/cost-report.md`,
    runtimeOverviewRel: RUNTIME_OVERVIEW_REL_PATH,
    runtimeCostReportRel: RUNTIME_COST_REPORT_REL_PATH,
    srcRoots,
  };
}

/** Resolves runtime `.crucible-runtime/overview.md` with fallback to legacy root `overview.md`. */
export function resolveOverviewFilePath(repoRoot: string): string {
  const runtimePath = path.join(repoRoot, '.crucible-runtime', 'overview.md');
  if (repoRoot && isExistingFile(runtimePath)) return runtimePath;
  const legacyPath = path.join(repoRoot, 'overview.md');
  if (repoRoot && isExistingFile(legacyPath)) return legacyPath;
  return runtimePath;
}

/** Resolves runtime `.crucible-runtime/cost-report.md` with fallback to legacy `<docsDir>/cost-report.md`. */
export function resolveCostReportFilePath(repoRoot: string): string {
  const runtimePath = path.join(repoRoot, '.crucible-runtime', 'cost-report.md');
  if (repoRoot && isExistingFile(runtimePath)) return runtimePath;
  if (repoRoot) {
    const legacyPath = path.join(repoRoot, resolveWorkspacePaths(repoRoot).costReportRel);
    if (isExistingFile(legacyPath)) return legacyPath;
  }
  return runtimePath;
}
