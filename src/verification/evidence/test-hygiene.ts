import * as fs from 'node:fs';
import * as path from 'node:path';
import { assertSafeRelPath, normalizeWinPath, resolveProductionRoots, resolveProjectPaths } from '../../config.js';
import { runChildProcess } from '../../execution/runners/process-runner.js';
import type {
  CrucibleConfig,
  LocConfig,
  PathsConfig,
  TestHygieneConfig,
  TestHygieneFileEntry,
  TestHygieneMirrorFinding,
  TestHygieneMirrorKind,
  TestHygieneMode,
  TestHygieneSnapshot,
  TestHygieneTaskDiffReport,
} from '../../types.js';

export interface ResolvedTestHygieneConfig {
  mode: TestHygieneMode;
  testRoots: string[];
  extensions: string[];
  excludeDirs: string[];
  maxTestToProdRatio: number;
  maxLinesPerTestFile: number;
  maxTaskNetTestLines: number;
  maxNewTestFilesPerTask: number;
  detectMirrorPatterns: boolean;
  maxMocksPerTestFile: number;
}

const DEFAULT_PROD_EXTENSIONS = ['.ts', '.js', '.mjs'];
const DEFAULT_PROD_EXCLUDE_DIRS = ['node_modules', 'dist'];
const DEFAULT_PROD_EXCLUDE_SUFFIXES = ['.test.ts', '.spec.ts', '.d.ts'];
const MAX_LARGEST_FILES = 5;
const MAX_MIRROR_FINDINGS = 20;
const MAX_EXCERPT_CHARS = 120;

export const DEFAULT_TEST_HYGIENE_CONFIG: Readonly<ResolvedTestHygieneConfig> = {
  mode: 'advisory',
  testRoots: [],
  extensions: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.gd', '.cs', '.py', '.go', '.rs', '.vue', '.svelte'],
  excludeDirs: ['node_modules', 'dist', '.git', '.crucible-runtime', '.godot', 'build', 'coverage', 'bin', 'obj'],
  maxTestToProdRatio: 0,
  maxLinesPerTestFile: 0,
  maxTaskNetTestLines: 0,
  maxNewTestFilesPerTask: 0,
  detectMirrorPatterns: true,
  maxMocksPerTestFile: 0,
};

const normalizeRel = (raw: string): string =>
  raw.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');

const trySafeRel = (raw: string): string | null => {
  const norm = normalizeRel(raw);
  if (!norm) return null;
  try {
    return assertSafeRelPath(norm);
  } catch {
    return null;
  }
};

const pathKey = (rel: string): string => (process.platform === 'win32' ? rel.toLowerCase() : rel);

const resolveTestsPathsHint = (
  base: string,
  resolved: ResolvedTestHygieneConfig,
  config?: Pick<CrucibleConfig, 'loc' | 'paths'>,
): Pick<PathsConfig, 'tests'> | undefined =>
  config?.paths?.tests
    ? { tests: config.paths.tests }
    : resolved.testRoots.length > 0
      ? undefined
      : { tests: resolveProjectPaths(base, config).testsDir };

const normalizeExt = (raw: string): string => {
  const lower = raw.trim().toLowerCase();
  return lower.startsWith('.') ? lower : `.${lower}`;
};

const countLinesText = (content: string): number => {
  const stripped = content.replace(/\r?\n$/, '');
  return stripped.length > 0 ? stripped.split(/\r?\n/).length : 0;
};

const trimExcerpt = (raw: string): string => {
  const trimmed = raw.trim();
  return trimmed.length > MAX_EXCERPT_CHARS ? `${trimmed.slice(0, MAX_EXCERPT_CHARS - 3)}...` : trimmed;
};

/** Merges optional `testHygiene` overrides with advisory polyglot defaults. */
export function resolveTestHygieneConfig(config?: TestHygieneConfig): ResolvedTestHygieneConfig {
  const extensions = config?.extensions?.length
    ? [...new Set(config.extensions.map(normalizeExt))]
    : [...DEFAULT_TEST_HYGIENE_CONFIG.extensions];
  const excludeDirs = [
    ...new Set([
      ...DEFAULT_TEST_HYGIENE_CONFIG.excludeDirs,
      ...(config?.excludeDirs ?? []).map((d) => d.trim()).filter(Boolean),
    ]),
  ];
  const testRoots = config?.testRoots?.length
    ? [...new Set(config.testRoots.map((r) => normalizeRel(r).replace(/\/+$/, '')).filter(Boolean))]
    : [];
  return {
    mode: config?.mode ?? DEFAULT_TEST_HYGIENE_CONFIG.mode,
    testRoots,
    extensions,
    excludeDirs,
    maxTestToProdRatio: config?.maxTestToProdRatio ?? DEFAULT_TEST_HYGIENE_CONFIG.maxTestToProdRatio,
    maxLinesPerTestFile: config?.maxLinesPerTestFile ?? DEFAULT_TEST_HYGIENE_CONFIG.maxLinesPerTestFile,
    maxTaskNetTestLines: config?.maxTaskNetTestLines ?? DEFAULT_TEST_HYGIENE_CONFIG.maxTaskNetTestLines,
    maxNewTestFilesPerTask: config?.maxNewTestFilesPerTask ?? DEFAULT_TEST_HYGIENE_CONFIG.maxNewTestFilesPerTask,
    detectMirrorPatterns: config?.detectMirrorPatterns ?? DEFAULT_TEST_HYGIENE_CONFIG.detectMirrorPatterns,
    maxMocksPerTestFile: config?.maxMocksPerTestFile ?? DEFAULT_TEST_HYGIENE_CONFIG.maxMocksPerTestFile,
  };
}

const TEST_NAME_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)__tests__\//i,
  /\.(?:test|spec)\.[^/.]+$/i,
  /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.gd$/i,
  /(?:^|\/)[^/]+(?:Tests?|[_.-]tests?)\.cs$/,
  /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/i,
  /(?:^|\/)[^/]+_test\.go$/i,
  /(?:^|\/)[^/]+_test\.rs$/i,
];

/** Classifies a repo-relative path as a test file using polyglot conventions and configured roots/exclusions. */
export function isTestFileRel(
  relPath: string,
  testHygiene?: TestHygieneConfig,
  paths?: Pick<PathsConfig, 'tests'>,
  loc?: Pick<LocConfig, 'excludeDirs'>,
): boolean {
  const norm = normalizeRel(relPath);
  const segs = norm.split('/').filter(Boolean);
  if (segs.length === 0) return false;

  const resolved = resolveTestHygieneConfig(testHygiene);
  const skipDirs = new Set([
    ...resolved.excludeDirs,
    ...(loc?.excludeDirs ?? []),
  ].map((d) => d.toLowerCase()));
  if (segs.slice(0, -1).some((dir) => skipDirs.has(dir.toLowerCase()))) return false;

  const fileName = segs[segs.length - 1]!;
  const lowerName = fileName.toLowerCase();
  if (lowerName.endsWith('.d.ts')) return false;

  const allowedExts = new Set(resolved.extensions);
  if (!allowedExts.has(path.posix.extname(lowerName))) return false;

  const roots = new Set<string>(resolved.testRoots);
  const configuredTestsDir = paths?.tests ? normalizeRel(paths.tests).replace(/\/+$/, '') : '';
  if (configuredTestsDir) roots.add(configuredTestsDir);
  if (roots.size === 0) roots.add('tests');

  const cmp = (s: string): string => (process.platform === 'win32' ? s.toLowerCase() : s);
  const normCmp = cmp(norm);
  for (const r of roots) {
    const rn = cmp(r);
    if (!rn || rn === '.' || normCmp.startsWith(`${rn}/`)) return true;
  }

  return TEST_NAME_PATTERNS.some((re) => re.test(norm));
}

const COMMENT_LINE_RE = /^\s*(?:\/\/|#|\/\*|\*\/|\*(?:\s|$))/;
const QUOTED_FIXTURE_LINE_RE = /^\s*['"`].*['"`]\s*,?\s*$/;
const FILE_READ_RE = /\b(?:readFileSync|fs\.readFile|promises\.readFile|FileAccess\.open|File\.ReadAllText|File\.ReadAllLines|os\.ReadFile|ioutil\.ReadFile|fs::read_to_string)\s*\(|(?<![.\w])open\s*\(/;
const TARGET_SOURCE_EXT_RE = /\.(?:css|scss|sass|less|glsl|frag|vert|wgsl|gdshader|gdshaderinc|tscn|tres|vue|svelte|html|htm|ts|tsx|js|jsx|mjs|cjs|gd|cs|py|go|rs)(?=['"`]|$)/i;
const SUBSTRING_ASSERT_RE = /\b(?:toContain|toMatch|toInclude|Assert\.Contains|Assert\.Matches|assert_string_contains|assert_str|assertIn|assertRegex|strings\.Contains)\b|\bassert\s+[^;\n]+\s+in\s+|assert!\s*\([^)]*\.contains\s*\(/;
const VAR_ASSIGN_RE = /(?:const|let|var|final)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=]+)?=\s*(?!JSON\.parse\b)|^\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?::=|=)\s*(?!JSON\.parse\b)/;
const WITH_AS_VAR_RE = /\bas\s+([A-Za-z_][A-Za-z0-9_]*)\s*:/;
const ASSERT_OPENER_RE = /\b(?:expect|Assert\.\w+|assert_string_contains|assert_str|assert_eq|assert_true|assertIn|assertRegex|assertEqual|strings\.Contains)\s*\(|\bassert\s+|assert!\s*\(/;
const TEST_BOUNDARY_RE = /^\s*(?:it|test|describe)\s*\(/;
const CSS_DECL_RE = /(?:--[a-z][a-z0-9-]*|\b(?:color|background(?:-color|-image|-size|-position)?|display|flex(?:-direction|-wrap|-grow|-shrink)?|align-items|justify-content|grid-template-(?:columns|rows)|padding(?:-(?:top|right|bottom|left))?|margin(?:-(?:top|right|bottom|left))?|border(?:-(?:radius|color|width|style|top|right|bottom|left))?|font-(?:size|weight|family|style)|line-height|letter-spacing|(?:min-|max-)?(?:width|height)|position|top|left|right|bottom|z-index|overflow(?:-[xy])?|opacity|gap|transform|transition|box-shadow|text-(?:align|decoration|transform)|white-space|cursor|pointer-events|user-select))\s*:\s*[^;\r\n'"`{}]+\s*;/gi;
const SHADER_RE = /\b(?:shader_type|render_mode)\s+\w+|\buniform\s+(?:float|int|bool|vec[234]|mat[234]|sampler2D|sampler3D|samplerCube)\b|\bvarying\s+(?:float|vec[234])\b|\bgl_(?:FragColor|Position|FragCoord)\b|\bvoid\s+(?:vertex|fragment|light)\s*\(\s*\)|@(?:fragment|vertex|compute)\b/;
const TSCN_BLOCK_RE = /\[(?:node|sub_resource|ext_resource)\s+[^\]]*=/;
const MOCK_CALL_RE = /\b(?:vi\.(?:mock|spyOn)|jest\.(?:mock|spyOn)|Substitute\.For|mock\.patch|monkeypatch\.setattr)\s*\(|\bnew\s+Mock\b|\bMock\s*\(|\bpreload\s*\([^)\r\n]*\)\s*\.new\s*\(/g;

/** Scans test file contents with lightweight zero-AST heuristics for implementation-mirror anti-patterns. */
export function scanTestMirrorPatterns(
  relPath: string,
  content: string,
  options?: { maxMocksPerTestFile?: number },
): TestHygieneMirrorFinding[] {
  const file = normalizeRel(relPath);
  const maxMocks = options?.maxMocksPerTestFile ?? DEFAULT_TEST_HYGIENE_CONFIG.maxMocksPerTestFile;
  const lines = content.split(/\r?\n/);
  const findings: TestHygieneMirrorFinding[] = [];
  const seen = new Set<string>();
  const pushFinding = (line: number, kind: TestHygieneMirrorKind, raw: string): void => {
    const key = `${line}:${kind}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({ file, line, kind, excerpt: trimExcerpt(raw) });
  };

  const taintedVars = new Set<string>();
  const taintedVarsReCache = new Map<string, RegExp>();
  const getVarRe = (name: string): RegExp => {
    let re = taintedVarsReCache.get(name);
    if (!re) {
      re = new RegExp(`\\b${name}\\b`);
      taintedVarsReCache.set(name, re);
    }
    return re;
  };

  let mockCount = 0;
  let firstMockLine = 0;
  let firstMockText = '';
  let spanEnd = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]!;
    if (COMMENT_LINE_RE.test(raw)) continue;

    // 1. Source-text-grep detection (inline and variable-assigned reads)
    if (FILE_READ_RE.test(raw) && !QUOTED_FIXTURE_LINE_RE.test(raw)) {
      const readLines: string[] = [raw];
      if (!/;\s*$/.test(raw.trim()) && !/\)\s*$/.test(raw.trim())) {
        const readWindowEnd = Math.min(lines.length, i + 4);
        for (let j = i + 1; j < readWindowEnd; j += 1) {
          const next = lines[j]!;
          if (!next.trim()) break;
          if (!COMMENT_LINE_RE.test(next) && !QUOTED_FIXTURE_LINE_RE.test(next)) readLines.push(next);
          if (/;\s*$/.test(next.trim()) || /\)\s*$/.test(next.trim())) break;
        }
      }
      const readWindow = readLines.join('\n');
      if (TARGET_SOURCE_EXT_RE.test(readWindow) && !/JSON\.parse\s*\(/.test(readWindow)) {
        if (SUBSTRING_ASSERT_RE.test(readWindow)) {
          pushFinding(i + 1, 'source-text-grep', raw);
        } else {
          const assignMatch = VAR_ASSIGN_RE.exec(raw);
          const varName = assignMatch?.[1] ?? assignMatch?.[2] ?? WITH_AS_VAR_RE.exec(raw)?.[1];
          if (varName) taintedVars.add(varName);
        }
      }
    } else if (taintedVars.size > 0) {
      if (SUBSTRING_ASSERT_RE.test(raw)) {
        for (const name of taintedVars) {
          if (getVarRe(name).test(raw)) {
            pushFinding(i + 1, 'source-text-grep', raw);
            break;
          }
        }
      } else {
        const assignMatch = VAR_ASSIGN_RE.exec(raw);
        const targetVar = assignMatch?.[1] ?? assignMatch?.[2];
        if (targetVar && !taintedVars.has(targetVar)) {
          const rhs = raw.slice(raw.indexOf('=') + 1);
          for (const name of taintedVars) {
            if (getVarRe(name).test(rhs)) {
              taintedVars.add(targetVar);
              break;
            }
          }
        }
      }
    }

    // 2. Verbatim CSS / shader / Godot scene markup mirror detection inside assertion spans
    if (i > spanEnd && ASSERT_OPENER_RE.test(raw)) {
      let end = i;
      if (!/\)\s*;?\s*$/.test(raw.trim())) {
        const limit = Math.min(lines.length - 1, i + 14);
        for (let j = i + 1; j <= limit; j += 1) {
          const nextLine = lines[j]!;
          if (!nextLine.trim() || TEST_BOUNDARY_RE.test(nextLine) || ASSERT_OPENER_RE.test(nextLine)) break;
          end = j;
          if (/\)\s*;?\s*$/.test(nextLine.trim())) break;
        }
      }
      spanEnd = end;
      const spanLines: Array<{ lineNo: number; text: string }> = [];
      for (let j = i; j <= end; j += 1) {
        if (!COMMENT_LINE_RE.test(lines[j]!)) spanLines.push({ lineNo: j + 1, text: lines[j]! });
      }
      const spanText = spanLines.map((s) => s.text).join('\n');
      const cssMatches = spanText.match(CSS_DECL_RE);
      if (cssMatches && cssMatches.length >= 2) {
        const hit = spanLines.find((s) => { CSS_DECL_RE.lastIndex = 0; return CSS_DECL_RE.test(s.text); }) ?? spanLines[0]!;
        CSS_DECL_RE.lastIndex = 0;
        pushFinding(hit.lineNo, 'verbatim-style-or-shader-mirror', hit.text);
      } else if (SHADER_RE.test(spanText)) {
        const hit = spanLines.find((s) => SHADER_RE.test(s.text)) ?? spanLines[0]!;
        pushFinding(hit.lineNo, 'verbatim-style-or-shader-mirror', hit.text);
      } else if (TSCN_BLOCK_RE.test(spanText)) {
        const hit = spanLines.find((s) => TSCN_BLOCK_RE.test(s.text)) ?? spanLines[0]!;
        pushFinding(hit.lineNo, 'verbatim-style-or-shader-mirror', hit.text);
      }
    }

    // 3. Excessive mocking count
    MOCK_CALL_RE.lastIndex = 0;
    const mockMatches = raw.match(MOCK_CALL_RE);
    if (mockMatches && mockMatches.length > 0) {
      if (firstMockLine === 0) {
        firstMockLine = i + 1;
        firstMockText = raw;
      }
      mockCount += mockMatches.length;
    }
  }

  if (maxMocks > 0 && mockCount >= maxMocks && firstMockLine > 0) {
    pushFinding(firstMockLine, 'excessive-mocking', `${mockCount} mock/stub calls (threshold=${maxMocks}): ${firstMockText}`);
  }

  return findings;
}

function countProductionStatsLocal(
  base: string,
  loc?: LocConfig,
  paths?: Pick<PathsConfig, 'src'>,
): { productionFiles: number; productionLines: number } {
  const exts = new Set((loc?.extensions ?? DEFAULT_PROD_EXTENSIONS).map((e) => e.toLowerCase()));
  const skipDirs = new Set([...(loc?.excludeDirs ?? DEFAULT_PROD_EXCLUDE_DIRS), '.git', '.crucible-runtime'].map((d) => d.toLowerCase()));
  const excludeSuffixes = (loc?.excludeSuffixes ?? DEFAULT_PROD_EXCLUDE_SUFFIXES).map((s) => s.toLowerCase());
  const seen = new Set<string>();
  let productionFiles = 0;
  let productionLines = 0;

  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || skipDirs.has(entry.name.toLowerCase())) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.isFile()) continue;
      const lower = entry.name.toLowerCase();
      if (!exts.has(path.extname(lower)) || excludeSuffixes.some((s) => lower.endsWith(s))) continue;
      const key = process.platform === 'win32' ? path.resolve(full).toLowerCase() : path.resolve(full);
      if (seen.has(key)) continue;
      seen.add(key);
      productionFiles += 1;
      try { productionLines += countLinesText(fs.readFileSync(full, 'utf8')); } catch { /* unreadable */ }
    }
  };

  for (const relRoot of resolveProductionRoots(base, loc, paths)) {
    try {
      const rootAbs = path.join(base, relRoot);
      const st = fs.lstatSync(rootAbs);
      if (!st.isSymbolicLink() && st.isDirectory()) walk(rootAbs);
    } catch { /* absent */ }
  }
  return { productionFiles, productionLines };
}

/** Collects polyglot repository-wide test hygiene telemetry without AST parsing or circular imports. */
export function collectTestHygieneSnapshot(
  repoRoot: string,
  config?: Pick<CrucibleConfig, 'loc' | 'paths' | 'testQuality'>,
  options?: { productionFiles?: number; productionLines?: number },
): TestHygieneSnapshot {
  const base = normalizeWinPath(repoRoot);
  const resolved = resolveTestHygieneConfig(config?.testQuality);
  const skipDirs = new Set([
    ...resolved.excludeDirs,
    ...(config?.loc?.excludeDirs ?? []),
  ].map((d) => d.toLowerCase()));

  const prodStats = options?.productionFiles !== undefined && options?.productionLines !== undefined
    ? { productionFiles: options.productionFiles, productionLines: options.productionLines }
    : countProductionStatsLocal(base, config?.loc, config?.paths);

  const testsPathsHint = resolveTestsPathsHint(base, resolved, config);

  const fileEntries: TestHygieneFileEntry[] = [];
  const allMirrorFindings: TestHygieneMirrorFinding[] = [];
  let testLines = 0;

  const walk = (absDir: string, relDir: string): void => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name.toLowerCase())) continue;
        walk(path.join(absDir, entry.name), relDir ? `${relDir}/${entry.name}` : entry.name);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (!isTestFileRel(rel, config?.testQuality, testsPathsHint, config?.loc)) continue;
      let content: string;
      try { content = fs.readFileSync(path.join(absDir, entry.name), 'utf8'); } catch { continue; }
      const lines = countLinesText(content);
      testLines += lines;
      fileEntries.push({ file: rel, lines });
      if (resolved.detectMirrorPatterns) {
        const found = scanTestMirrorPatterns(rel, content, { maxMocksPerTestFile: resolved.maxMocksPerTestFile });
        if (found.length > 0) allMirrorFindings.push(...found);
      }
    }
  };

  try {
    const st = fs.lstatSync(base);
    if (!st.isSymbolicLink() && st.isDirectory()) walk(base, '');
  } catch { /* missing root */ }

  const sortedByLines = [...fileEntries].sort((a, b) => (b.lines - a.lines) || a.file.localeCompare(b.file));
  const largestTestFiles = sortedByLines.slice(0, MAX_LARGEST_FILES);
  const oversizedTestFiles = resolved.maxLinesPerTestFile > 0
    ? sortedByLines.filter((f) => f.lines > resolved.maxLinesPerTestFile)
    : [];
  const rawRatio = prodStats.productionLines > 0 ? testLines / prodStats.productionLines : 0;
  const testToProdRatio = Number.isFinite(rawRatio) ? rawRatio : 0;
  const totalMirrorFindings = allMirrorFindings.length;
  const mirrorFindings = allMirrorFindings.slice(0, MAX_MIRROR_FINDINGS);

  const warnings: string[] = [];
  if (resolved.mode !== 'off') {
    if (resolved.maxTestToProdRatio > 0 && prodStats.productionLines > 0 && testToProdRatio > resolved.maxTestToProdRatio) {
      warnings.push(
        `Test-to-production LOC ratio ${testToProdRatio.toFixed(2)}x exceeds ${resolved.maxTestToProdRatio}x (${testLines}/${prodStats.productionLines} LOC).`,
      );
    }
    if (oversizedTestFiles.length > 0) {
      warnings.push(
        `${oversizedTestFiles.length} test file(s) exceed ${resolved.maxLinesPerTestFile} lines (largest: ${oversizedTestFiles[0]!.file} at ${oversizedTestFiles[0]!.lines} lines).`,
      );
    }
    if (totalMirrorFindings > 0) {
      warnings.push(`Detected ${totalMirrorFindings} potential implementation-mirror pattern(s) across test files.`);
    }
  }

  return {
    mode: resolved.mode,
    testFiles: fileEntries.length,
    testLines,
    productionFiles: prodStats.productionFiles,
    productionLines: prodStats.productionLines,
    testToProdRatio,
    oversizedTestFiles,
    largestTestFiles,
    mirrorFindings,
    totalMirrorFindings,
    warnings,
  };
}

interface NameStatusEntry {
  code: string;
  oldPath: string;
  newPath?: string;
}

const resolveNumstatRelPath = (rawPath: string): string | null => {
  const target = rawPath.includes(' => ')
    ? rawPath.replace(/\{[^}]*=>\s*([^}]*)\}/g, '$1').split(' => ').pop()!.trim()
    : rawPath;
  return trySafeRel(target.replace(/\/{2,}/g, '/'));
};

function parseNameStatusZ(stdout: string): NameStatusEntry[] {
  const entries: NameStatusEntry[] = [];
  const tokens = stdout.split('\0');
  for (let i = 0; i < tokens.length; ) {
    const status = tokens[i++];
    if (!status) continue;
    const code = status[0]!.toUpperCase();
    const first = tokens[i++];
    if (!first) break;
    if (code === 'R' || code === 'C') {
      const second = tokens[i++];
      if (second === undefined) break;
      entries.push({ code, oldPath: first, newPath: second });
    } else {
      entries.push({ code, oldPath: first });
    }
  }
  return entries;
}

const isExistingSymlink = (base: string, rel: string): boolean => {
  try {
    return fs.lstatSync(path.join(base, rel)).isSymbolicLink();
  } catch {
    return false;
  }
};

const isRegularFile = (base: string, rel: string): boolean => {
  try {
    const st = fs.lstatSync(path.join(base, rel));
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
};

const hasOtherTestFile = (
  base: string,
  skipDirs: Set<string>,
  newTestKeys: Set<string>,
  isTest: (rel: string) => boolean,
): boolean => {
  const walk = (absDir: string, relDir: string): boolean => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch { return false; }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name.toLowerCase())) continue;
        if (walk(path.join(absDir, entry.name), rel)) return true;
        continue;
      }
      if (!entry.isFile()) continue;
      if (isTest(rel) && !newTestKeys.has(pathKey(rel))) return true;
    }
    return false;
  };
  try {
    const st = fs.lstatSync(base);
    return !st.isSymbolicLink() && st.isDirectory() ? walk(base, '') : false;
  } catch {
    return false;
  }
};

/** Evaluates per-task test diff hygiene (net test LOC, new-file sprawl, and mirror patterns) relative to `baseRef`. */
export async function evaluateTaskTestHygiene(
  worktreePath: string,
  baseRef: string,
  changedFiles: readonly string[],
  config?: Pick<CrucibleConfig, 'loc' | 'paths' | 'testQuality'>,
): Promise<TestHygieneTaskDiffReport> {
  const base = normalizeWinPath(worktreePath);
  const resolved = resolveTestHygieneConfig(config?.testQuality);
  const emptyReport = (): TestHygieneTaskDiffReport => ({
    mode: resolved.mode,
    netAddedTestLines: 0,
    touchedTestFiles: [],
    newTestFiles: [],
    hasExistingTestSuite: false,
    mirrorFindings: [],
    totalMirrorFindings: 0,
    warnings: [],
  });
  if (resolved.mode === 'off') return emptyReport();

  const testsPathsHint = resolveTestsPathsHint(base, resolved, config);
  const isTest = (rel: string): boolean => isTestFileRel(rel, config?.testQuality, testsPathsHint, config?.loc);

  const touchedMap = new Map<string, string>();
  for (const raw of changedFiles) {
    const rel = trySafeRel(raw);
    if (!rel || !isTest(rel)) continue;
    const key = pathKey(rel);
    if (!touchedMap.has(key)) touchedMap.set(key, rel);
  }
  const touchedTestFiles = [...touchedMap.values()].sort();
  if (touchedTestFiles.length === 0) return emptyReport();

  const git = async (args: string[]): Promise<{ exitCode: number | null; stdout: string }> => {
    try {
      const res = await runChildProcess({ command: 'git', args: ['-c', 'core.quotepath=false', ...args], cwd: base, timeoutMs: 0 });
      return { exitCode: res.exitCode, stdout: res.stdout };
    } catch {
      return { exitCode: 1, stdout: '' };
    }
  };

  const [committedNumstat, dirtyNumstat, untrackedRes, committedStatus, dirtyStatus] = await Promise.all([
    git(['diff', '--numstat', `${baseRef}...HEAD`, '--']),
    git(['diff', '--numstat', 'HEAD', '--']),
    git(['ls-files', '--others', '--exclude-standard']),
    git(['diff', '--name-status', '-z', `${baseRef}...HEAD`, '--']),
    git(['diff', '--name-status', '-z', 'HEAD', '--']),
  ]);

  let net = 0;
  const accumulateNumstat = (stdout: string): void => {
    for (const row of stdout.split(/\r?\n/)) {
      if (!row.trim()) continue;
      const parts = row.split('\t');
      const added = parts.length >= 3 ? Number(parts[0]) : NaN;
      const deleted = parts.length >= 3 ? Number(parts[1]) : NaN;
      if (!Number.isFinite(added) || !Number.isFinite(deleted)) continue;
      const rel = resolveNumstatRelPath(parts.slice(2).join('\t').trim());
      if (!rel || !isTest(rel) || isExistingSymlink(base, rel)) continue;
      net += added - deleted;
    }
  };
  if (committedNumstat.exitCode === 0) accumulateNumstat(committedNumstat.stdout);
  if (dirtyNumstat.exitCode === 0) accumulateNumstat(dirtyNumstat.stdout);

  const untrackedFiles: string[] = [];
  if (untrackedRes.exitCode === 0) {
    for (const line of untrackedRes.stdout.split(/\r?\n/)) {
      const rel = trySafeRel(line);
      if (!rel || !isTest(rel)) continue;
      untrackedFiles.push(rel);
      if (!isRegularFile(base, rel)) continue;
      try { net += countLinesText(fs.readFileSync(path.join(base, rel), 'utf8')); } catch { /* unreadable */ }
    }
  }
  const netAddedTestLines = Math.max(0, net);

  const addedMap = new Map<string, string>();
  const committedDeletedKeys = new Set<string>();
  if (committedStatus.exitCode === 0) {
    for (const entry of parseNameStatusZ(committedStatus.stdout)) {
      const rel = trySafeRel(entry.oldPath);
      if (!rel) continue;
      if (entry.code === 'A') addedMap.set(pathKey(rel), rel);
      else if (entry.code === 'D') committedDeletedKeys.add(pathKey(rel));
    }
  }

  const dirtyDeletedKeys = new Set<string>();
  if (dirtyStatus.exitCode === 0) {
    for (const entry of parseNameStatusZ(dirtyStatus.stdout)) {
      const rel = trySafeRel(entry.oldPath);
      if (!rel) continue;
      const oldKey = pathKey(rel);
      if (entry.code === 'A') {
        if (!committedDeletedKeys.has(oldKey)) addedMap.set(oldKey, rel);
      } else if (entry.code === 'R' && entry.newPath) {
        if (addedMap.has(oldKey)) {
          addedMap.delete(oldKey);
          const newRel = trySafeRel(entry.newPath);
          if (newRel) addedMap.set(pathKey(newRel), newRel);
        }
      } else if (entry.code === 'D') {
        dirtyDeletedKeys.add(oldKey);
      }
    }
  }

  for (const rel of untrackedFiles) {
    const key = pathKey(rel);
    if (!committedDeletedKeys.has(key) && !addedMap.has(key)) addedMap.set(key, rel);
  }

  const newTestFiles = [...addedMap.entries()]
    .filter(([key, rel]) => isTest(rel) && !dirtyDeletedKeys.has(key) && isRegularFile(base, rel))
    .map(([, rel]) => rel)
    .sort();
  const newTestKeys = new Set(newTestFiles.map(pathKey));

  const skipDirs = new Set([
    ...resolved.excludeDirs,
    ...(config?.loc?.excludeDirs ?? []),
  ].map((d) => d.toLowerCase()));
  const hasExistingTestSuite = hasOtherTestFile(base, skipDirs, newTestKeys, isTest);

  const allMirrorFindings: TestHygieneMirrorFinding[] = [];
  if (resolved.detectMirrorPatterns) {
    const scanMap = new Map<string, string>();
    for (const rel of [...touchedTestFiles, ...newTestFiles]) {
      const key = pathKey(rel);
      if (!scanMap.has(key)) scanMap.set(key, rel);
    }
    for (const rel of [...scanMap.values()].sort()) {
      if (!isRegularFile(base, rel)) continue;
      let content: string;
      try { content = fs.readFileSync(path.join(base, rel), 'utf8'); } catch { continue; }
      const found = scanTestMirrorPatterns(rel, content, { maxMocksPerTestFile: resolved.maxMocksPerTestFile });
      if (found.length > 0) allMirrorFindings.push(...found);
    }
  }
  const totalMirrorFindings = allMirrorFindings.length;
  const mirrorFindings = allMirrorFindings.slice(0, MAX_MIRROR_FINDINGS);

  const warnings: string[] = [];
  if (resolved.maxTaskNetTestLines > 0 && netAddedTestLines > resolved.maxTaskNetTestLines) {
    warnings.push(
      `Net added test LOC (+${netAddedTestLines}) exceeds maxTaskNetTestLines (${resolved.maxTaskNetTestLines}); consolidate into parameterized/table-driven tests or move non-mechanical checks to Semantic Contracts.`,
    );
  }
  if (resolved.maxNewTestFilesPerTask > 0 && hasExistingTestSuite && newTestFiles.length > resolved.maxNewTestFilesPerTask) {
    warnings.push(
      `Added ${newTestFiles.length} new test file(s) (limit ${resolved.maxNewTestFilesPerTask}: ${newTestFiles.join(', ')}); prefer extending existing domain test files.`,
    );
  }
  if (totalMirrorFindings > 0) {
    warnings.push(
      `Detected ${totalMirrorFindings} potential implementation-mirror pattern(s) in touched test files; test observable behavior and invariants instead.`,
    );
  }

  return {
    mode: resolved.mode,
    netAddedTestLines,
    touchedTestFiles,
    newTestFiles,
    hasExistingTestSuite,
    mirrorFindings,
    totalMirrorFindings,
    warnings,
  };
}
