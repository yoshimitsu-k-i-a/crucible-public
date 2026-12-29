import { spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const SCAN_ROOTS = ['src', 'vscode-extension/src', 'scripts', 'tests'];
const SKIP_DIR_NAMES = new Set(['node_modules', 'dist', '.git', '.crucible-runtime']);
const SOURCE_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs']);
const EXT_TRY_ORDER = ['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs'];
const BLIND_TEST_RE = /^tests\/__crucible_blind_.*__\.test\.ts$/i;
const TEST_FILE_RE = /^tests\/.*\.test\.ts$/;
const VALID_TEST_LAYERS = new Set(['all', 'unit', 'integration']);
const INT_SUFFIX_RE = /\.int\.test\.ts$/i;
const LAYER_DIRECTIVE_RE = /\/\/\s*@crucible-layer\s+(unit|integration)\b/i;
const INTEGRATION_IO_RE =
  /createCachedGitRepoFactory|createForgeTempRepoFactory|createBlindSampleRepoFactory|createUsageCostTempRepoFactory|\brunGit(?:Raw)?\b|git init|dist\/cli\.js|package-vsix\.mjs|\b(?:spawnSync|execFileSync|execSync)\b/;

/**
 * Classifies a test file into `'unit'` (pure in-memory) or `'integration'` (real Git, subprocess, VSIX, or E2E I/O).
 * @param {string} repoRoot
 * @param {string} testRelPath
 * @returns {'unit' | 'integration'}
 */
export function classifyTestLayer(repoRoot, testRelPath) {
  const norm = normalizeRepoRel(testRelPath);
  if (INT_SUFFIX_RE.test(norm)) return 'integration';
  const abs = path.join(path.resolve(repoRoot), norm);
  let content = '';
  try {
    content = fs.readFileSync(abs, 'utf8');
  } catch {
    return 'unit';
  }
  const directive = LAYER_DIRECTIVE_RE.exec(content);
  if (directive?.[1]) return directive[1].toLowerCase() === 'integration' ? 'integration' : 'unit';
  return INTEGRATION_IO_RE.test(content) ? 'integration' : 'unit';
}

const HOTSPOT_FILES = new Set([
  'src/types.ts',
  'src/config.ts',
  'src/infrastructure/database/state-db.ts',
  'src/infrastructure/database/state-snapshot.ts',
  'src/execution/worktree/worktree.ts',
  'src/verification/evidence/verifier.ts',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'tsconfig.test.json',
  'vscode-extension/tsconfig.json',
  'vscode-extension/package.json',
  'vitest.config.ts',
  'crucible.config.json',
  'scripts/run-tests.mjs',
]);

// File reads are not module imports. Scope only audited fixtures with a live reader;
// an unknown file or a stale reader registration must still trigger the full suite.
const FIXTURE_READERS = new Map([
  ['tests/execution/workers/fixtures/meshy.json', 'tests/execution/workers/project-worker.test.ts'],
]);

function isRegularFixture(root, file) {
  try {
    const physical = path.join(fs.realpathSync(root), file);
    return fs.lstatSync(physical).isFile() && fs.realpathSync(physical) === physical;
  } catch {
    return false;
  }
}

const HUB_BARRIER_FILES = new Set(['src/cli.ts']);

const DOC_ONLY_EXACT_FILES = new Set([
  'README.md',
  'CLAUDE.md',
  'CRUCIBLE.md',
  'LICENSE',
  '.gitignore',
  '.gitattributes',
  'AGENTS.md',
]);

const CORE_CLI_DIST_TESTS = new Set([
  'tests/execution/forge/forge-and-state.test.ts',
  'tests/execution/runners/task-model-routing.test.ts',
  'tests/observability/cost/usage-cost-roi.test.ts',
]);

function normalizeRepoRel(filePath) {
  return String(filePath)
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '');
}

function normalizeChangedList(files) {
  const out = new Set();
  for (const raw of files) {
    const norm = normalizeRepoRel(raw);
    if (norm) out.add(norm);
  }
  return [...out].sort();
}

function isGovernancePath(relPath) {
  if (relPath === 'overview.md' || relPath === 'docs/usage.jsonl' || relPath === 'docs/cost-report.md') return true;
  return (
    relPath.startsWith('specs/') ||
    relPath.startsWith('.crucible-runtime/') ||
    relPath.startsWith('docs/trials/') ||
    relPath.startsWith('docs/discards/')
  );
}

function isDocOnlySafeSkip(relPath) {
  if (DOC_ONLY_EXACT_FILES.has(relPath)) return true;
  if (relPath.startsWith('.agents/')) return true;
  return relPath.startsWith('docs/') && relPath.toLowerCase().endsWith('.md');
}

function getExplicitTestEdges(relPath) {
  if (relPath === 'src/cli.ts') return ['tests/observability/cost/usage-cost-roi.test.ts'];
  if (relPath === 'CRUCIBLE.md') return ['tests/infrastructure/database/state-db.test.ts'];
  if (relPath === '.agents/skills/crucible/SKILL.md') return ['tests/execution/forge/forge-and-state.test.ts'];
  if (relPath === 'scripts/package-vsix.mjs') return ['tests/ui/shared/vscode-extension.test.ts'];
  if (relPath === 'tests/helpers/vscode-test-harness.ts') return ['tests/ui/shared/vscode-extension.test.ts'];
  if (relPath.startsWith('vscode-extension/media/')) return ['tests/ui/shared/vscode-extension.test.ts'];
  return [];
}

function resolveRelativeSpecifier(fromFileRel, specifier, allFilesSet) {
  const cleanSpec = specifier.split(/[?#]/, 1)[0] ?? '';
  if (!cleanSpec.startsWith('./') && !cleanSpec.startsWith('../') && cleanSpec !== '.' && cleanSpec !== '..') {
    return undefined;
  }
  const fromDir = path.posix.dirname(fromFileRel);
  const joined = path.posix.normalize(fromDir === '.' ? cleanSpec : path.posix.join(fromDir, cleanSpec));
  if (FIXTURE_READERS.has(joined)) return joined;
  if (!joined || joined === '..' || joined.startsWith('../')) return undefined;

  const candidates = [];
  if (joined.endsWith('.js')) {
    const stem = joined.slice(0, -3);
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.mjs`, `${stem}.js`);
  } else if (joined.endsWith('.jsx')) {
    const stem = joined.slice(0, -4);
    candidates.push(`${stem}.tsx`, `${stem}.ts`, `${stem}.jsx`, `${stem}.js`);
  } else if (joined.endsWith('.mjs')) {
    const stem = joined.slice(0, -4);
    candidates.push(`${stem}.mts`, `${stem}.ts`, `${stem}.mjs`);
  } else if (joined.endsWith('.cjs')) {
    const stem = joined.slice(0, -4);
    candidates.push(`${stem}.cts`, `${stem}.ts`, `${stem}.cjs`);
  } else if (SOURCE_EXTS.has(path.posix.extname(joined).toLowerCase())) {
    candidates.push(joined);
  } else {
    for (const ext of EXT_TRY_ORDER) candidates.push(`${joined}${ext}`);
    for (const ext of EXT_TRY_ORDER) candidates.push(`${joined}/index${ext}`);
  }

  for (const cand of candidates) {
    if (allFilesSet.has(cand)) return cand;
  }
  return undefined;
}

function isTypeOnlyImportDeclaration(node) {
  const clause = node.importClause;
  if (!clause) return false;
  if (clause.isTypeOnly) return true;
  if (clause.name) return false;
  const bindings = clause.namedBindings;
  return Boolean(
    bindings &&
    ts.isNamedImports(bindings) &&
    bindings.elements.length > 0 &&
    bindings.elements.every((el) => el.isTypeOnly),
  );
}

function isTypeOnlyExportDeclaration(node) {
  if (node.isTypeOnly) return true;
  const clause = node.exportClause;
  return Boolean(
    clause &&
    ts.isNamedExports(clause) &&
    clause.elements.length > 0 &&
    clause.elements.every((el) => el.isTypeOnly),
  );
}

function extractRuntimeModuleSpecifiers(fileRel, content) {
  const sourceFile = ts.createSourceFile(fileRel, content, ts.ScriptTarget.Latest, false);
  const specifiers = [];
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) {
      if (!isTypeOnlyImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
        specifiers.push(node.moduleSpecifier.text);
      }
      return;
    }
    if (ts.isExportDeclaration(node)) {
      if (!isTypeOnlyExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
        specifiers.push(node.moduleSpecifier.text);
      }
      return;
    }
    if (ts.isImportEqualsDeclaration(node)) {
      if (
        !node.isTypeOnly &&
        ts.isExternalModuleReference(node.moduleReference) &&
        ts.isStringLiteralLike(node.moduleReference.expression)
      ) {
        specifiers.push(node.moduleReference.expression.text);
      }
      return;
    }
    if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const firstArg = node.arguments[0];
      if (ts.isStringLiteralLike(firstArg)) {
        const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
        const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
        const fn = ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression;
        if (ts.isIdentifier(fn) && (fn.text === 'readFileSync' || fn.text === 'readFile') &&
            FIXTURE_READERS.has(firstArg.text)) {
          specifiers.push(firstArg.text);
        }
        if (isDynamicImport || isRequire) {
          specifiers.push(firstArg.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
  return specifiers;
}

/**
 * Scans `src/`, `vscode-extension/src/`, `scripts/`, and `tests/` to build a reverse import graph.
 * @param {string} repoRoot
 */
export function buildReverseImportGraph(repoRoot) {
  const root = path.resolve(repoRoot);
  const discovered = [];

  const walk = (absDir, relPrefix) => {
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SKIP_DIR_NAMES.has(entry.name)) continue;
        walk(path.join(absDir, entry.name), `${relPrefix}/${entry.name}`);
        continue;
      }
      if (!entry.isFile()) continue;
      const lower = entry.name.toLowerCase();
      if (lower.endsWith('.d.ts') || lower.endsWith('.d.mts') || lower.endsWith('.d.cts')) continue;
      const ext = path.posix.extname(lower);
      if (!SOURCE_EXTS.has(ext)) continue;
      const rel = `${relPrefix}/${entry.name}`;
      if (BLIND_TEST_RE.test(rel)) continue;
      discovered.push(rel);
    }
  };

  for (const scanRoot of SCAN_ROOTS) {
    const absRoot = path.join(root, scanRoot);
    try {
      const st = fs.lstatSync(absRoot);
      if (!st.isSymbolicLink() && st.isDirectory()) walk(absRoot, scanRoot);
    } catch {
      /* optional scan root */
    }
  }

  const allFiles = [...new Set(discovered)].sort();
  const allFilesSet = new Set(allFiles);
  const allTests = allFiles.filter((f) => TEST_FILE_RE.test(f));
  const reverseSets = new Map();

  for (const fileRel of allFiles) {
    let content = '';
    try {
      content = fs.readFileSync(path.join(root, fileRel), 'utf8');
    } catch {
      continue;
    }
    for (const specifier of extractRuntimeModuleSpecifiers(fileRel, content)) {
      const targetRel = FIXTURE_READERS.has(specifier) ? specifier : resolveRelativeSpecifier(fileRel, specifier, allFilesSet);
      if (!targetRel || targetRel === fileRel) continue;
      let set = reverseSets.get(targetRel);
      if (!set) {
        set = new Set();
        reverseSets.set(targetRel, set);
      }
      set.add(fileRel);
    }
  }

  const reverseDeps = {};
  for (const key of [...reverseSets.keys()].sort()) {
    reverseDeps[key] = [...reverseSets.get(key)].sort();
  }
  return { allFiles, allTests, reverseDeps };
}

function parseChangedFromEnv(env) {
  const raw = env?.CRUCIBLE_CHANGED_FILES;
  if (raw === undefined || raw === '') return { ok: false, reason: 'full (no changed file scope)', files: [] };
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) {
      return { ok: false, reason: 'full (invalid CRUCIBLE_CHANGED_FILES)', files: [] };
    }
    return { ok: true, reason: '', files: normalizeChangedList(parsed) };
  } catch {
    return { ok: false, reason: 'full (invalid CRUCIBLE_CHANGED_FILES)', files: [] };
  }
}

/**
 * Resolves affected Vitest files for a changed-file scope with conservative full-suite fallbacks.
 * @param {{ repoRoot: string; changedFiles?: readonly string[]; forceFull?: boolean; overflow?: boolean; layer?: 'all' | 'unit' | 'integration'; env?: NodeJS.ProcessEnv }} params
 */
export function resolveTestSelection({ repoRoot, changedFiles, forceFull = false, overflow = false, layer = 'all', env = process.env }) {
  if (!VALID_TEST_LAYERS.has(layer)) {
    throw new Error(`Invalid test layer "${String(layer)}": expected "all", "unit", or "integration".`);
  }
  const { allTests, reverseDeps } = buildReverseImportGraph(repoRoot);
  const root = path.resolve(repoRoot);
  const impacts = [];
  const layerTests = layer === 'all' ? allTests : allTests.filter(t => classifyTestLayer(root, t) === layer);
  const inLayer = new Set(layerTests);
  const applyLayerFilter = (selection) => {
    if (layer === 'all') return { ...selection, layer, impacts };
    const filtered = selection.selectedTests.filter(t => inLayer.has(t));
    if (filtered.length === 0) {
      return {
        mode: 'skipped',
        reason: `skipped (no ${layer} tests matched)`,
        selectedTests: [],
        totalTests: layerTests.length,
        changedFiles: selection.changedFiles,
        matchedHotspots: selection.matchedHotspots,
        impacts,
        layer,
      };
    }
    const isFullLayer = selection.mode === 'full' || filtered.length >= layerTests.length;
    return {
      mode: isFullLayer ? 'full' : 'scoped',
      reason: isFullLayer
        ? `full:${layer} (${selection.reason.replace(/^full\s*\((.*)\)$/, '$1')})`
        : `scoped:${layer} (${filtered.length}/${layerTests.length} files)`,
      selectedTests: filtered,
      totalTests: layerTests.length,
      changedFiles: selection.changedFiles,
      matchedHotspots: selection.matchedHotspots,
      impacts,
      layer,
    };
  };
  const allTestsSet = new Set(allTests);

  const parsedEnvChanged = changedFiles === undefined ? parseChangedFromEnv(env) : null;
  const normalizedChanged = changedFiles !== undefined
    ? normalizeChangedList(changedFiles)
    : (parsedEnvChanged?.files ?? []);

  const fullFor = (file, reason) => impacts.push({ file, reason, testCount: layerTests.length });
  const makeFull = (reason, matchedHotspots = []) => applyLayerFilter({
    mode: 'full',
    reason,
    selectedTests: allTests,
    totalTests: allTests.length,
    changedFiles: normalizedChanged,
    matchedHotspots,
  });

  if (forceFull === true || env?.CRUCIBLE_TEST_FULL === '1') {
    return makeFull('full (forced)');
  }
  if (env?.CRUCIBLE_VERIFY_FULL_SCOPE === '1') {
    return makeFull('full (CRUCIBLE_VERIFY_FULL_SCOPE=1)');
  }
  if (overflow === true || env?.CRUCIBLE_CHANGED_FILES_OVERFLOW === '1') {
    return makeFull('full (changed files overflow)');
  }
  if (changedFiles === undefined && parsedEnvChanged && !parsedEnvChanged.ok) {
    return makeFull(parsedEnvChanged.reason);
  }

  const relevantChanged = normalizedChanged.filter((f) => !isGovernancePath(f));
  const matchedHotspots = relevantChanged.filter((f) => HOTSPOT_FILES.has(f));
  if (matchedHotspots.length > 0) {
    for (const file of matchedHotspots) fullFor(file, 'hotspot');
    return makeFull(`full (hotspot: ${matchedHotspots.join(', ')})`, matchedHotspots);
  }

  const selectedSet = new Set();

  for (const file of relevantChanged) {
    const docOnly = isDocOnlySafeSkip(file);
    if (!docOnly && !fs.existsSync(path.join(root, file))) {
      fullFor(file, 'deleted/missing');
      return makeFull(`full (deleted/missing file: ${file})`);
    }

    const reader = FIXTURE_READERS.get(file);
    if (reader && (!isRegularFixture(root, file) || !allTestsSet.has(reader) || !reverseDeps[file]?.includes(reader))) {
      fullFor(file, 'unverified fixture reader');
      return makeFull(`full (unverified fixture reader: ${file})`);
    }
    const perFileTests = new Set();
    const visited = new Set([file]);
    const reachedBarriers = new Set();
    const expandQueue = (initialNodes, applyBarrier) => {
      const queue = [...initialNodes];
      while (queue.length > 0) {
        const cur = queue.shift();
        if (applyBarrier && cur !== file && HUB_BARRIER_FILES.has(cur)) {
          reachedBarriers.add(cur);
          continue;
        }
        if (allTestsSet.has(cur)) perFileTests.add(cur);
        for (const edge of getExplicitTestEdges(cur)) {
          if (allTestsSet.has(edge)) perFileTests.add(edge);
        }
        const importers = reverseDeps[cur] ?? [];
        for (const imp of importers) {
          if (!visited.has(imp)) {
            visited.add(imp);
            queue.push(imp);
          }
        }
      }
    };
    expandQueue([file], true);
    if (perFileTests.size === 0 && reachedBarriers.size > 0) {
      expandQueue([...reachedBarriers], false);
    }

    if (!docOnly && perFileTests.size === 0) {
      fullFor(file, 'unmapped');
      return makeFull(`full (unmapped changed file: ${file})`);
    }
    let reason = 'dependency';
    if (reader) reason = 'fixture';
    else if (allTestsSet.has(file)) reason = 'test';
    else if (getExplicitTestEdges(file).length) reason = 'explicit';
    else if (!perFileTests.size) reason = 'documentation';
    impacts.push({ file, reason, testCount: [...perFileTests].filter(t => inLayer.has(t)).length });
    for (const t of perFileTests) selectedSet.add(t);
  }

  if (selectedSet.size === 0) {
    return applyLayerFilter({
      mode: 'skipped',
      reason: 'skipped (no affected tests)',
      selectedTests: [],
      totalTests: allTests.length,
      changedFiles: normalizedChanged,
      matchedHotspots: [],
    });
  }

  const selectedTests = [...selectedSet].sort();
  if (selectedTests.length >= allTests.length) {
    return makeFull('full (all tests affected)');
  }

  return applyLayerFilter({
    mode: 'scoped',
    reason: `scoped (${selectedTests.length}/${allTests.length} files)`,
    selectedTests,
    totalTests: allTests.length,
    changedFiles: normalizedChanged,
    matchedHotspots: [],
  });
}

function toRepoRelativePosix(filePath, repoRoot) {
  if (!filePath) return '';
  const absRoot = path.resolve(repoRoot);
  const absTarget = path.isAbsolute(filePath) ? path.resolve(filePath) : path.resolve(absRoot, filePath);
  const rootPosix = absRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  const targetPosix = absTarget.replace(/\\/g, '/');
  if (process.platform === 'win32') {
    const prefix = `${rootPosix}/`;
    if (targetPosix.toLowerCase().startsWith(prefix.toLowerCase())) {
      return normalizeRepoRel(targetPosix.slice(prefix.length));
    }
  }
  return normalizeRepoRel(path.relative(absRoot, absTarget));
}

const ALLOWED_VITEST_OUTCOME_STATUSES = new Set(['passed', 'failed', 'skipped', 'pending', 'todo']);

function normalizeVitestOutcomeStatus(raw) {
  if (raw === 'disabled') return 'skipped';
  if (typeof raw === 'string' && ALLOWED_VITEST_OUTCOME_STATUSES.has(raw)) return raw;
  return 'pending';
}

/**
 * Resolves the git candidate binding (`headCommit` + `dirtyDigest`) for a repository root.
 * Never throws; returns `null` outside a git repository or when `HEAD` cannot be resolved.
 * @param {string} repoRoot
 * @param {typeof spawnSync} [spawnSyncImpl]
 * @returns {{ headCommit: string; dirtyDigest: string } | null}
 */
export function resolveCandidateBinding(repoRoot, spawnSyncImpl = spawnSync) {
  try {
    const root = path.resolve(repoRoot);
    const git = (args, maxBuffer = 64 * 1024 * 1024) =>
      spawnSyncImpl('git', ['-c', 'core.quotepath=false', ...args], {
        cwd: root,
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer,
      });

    const headRes = git(['rev-parse', 'HEAD'], 1024 * 1024);
    if (headRes.error || headRes.status !== 0) return null;
    const headCommit = String(headRes.stdout ?? '').trim();
    if (!headCommit) return null;

    const hash = crypto.createHash('sha256');
    const diffRes = git(['diff', '--no-renames', '--binary', 'HEAD', '--', '.', ':(exclude).crucible-runtime']);
    if (!diffRes.error && diffRes.status === 0) {
      hash.update('diff:\0', 'utf8');
      hash.update(String(diffRes.stdout ?? ''), 'utf8');
    } else {
      hash.update('diff:unavailable\0', 'utf8');
    }

    hash.update('\0untracked:\0', 'utf8');
    const lsRes = git(['ls-files', '--others', '--exclude-standard', '-z'], 8 * 1024 * 1024);
    if (!lsRes.error && lsRes.status === 0 && lsRes.stdout) {
      const untracked = String(lsRes.stdout)
        .split('\0')
        .map((s) => s.trim().replace(/\\/g, '/'))
        .filter((s) => Boolean(s) && !s.startsWith('.crucible-runtime/'))
        .sort();
      for (const rel of untracked) {
        const abs = path.resolve(root, ...rel.split('/'));
        const relCheck = path.relative(root, abs);
        if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) continue;
        try {
          const st = fs.lstatSync(abs);
          if (st.isSymbolicLink() || !st.isFile()) continue;
          hash.update(`${rel}\0`, 'utf8');
          hash.update(fs.readFileSync(abs));
          hash.update('\0', 'utf8');
        } catch {
          /* skip unreadable untracked file */
        }
      }
    }

    return { headCommit, dirtyDigest: hash.digest('hex') };
  } catch {
    return null;
  }
}

/**
 * Builds a normalized `crucible-test-profile-v1` timing report and candidate-bound named outcomes from Vitest's JSON output.
 * @param {{ report: any; repoRoot: string; selection: any; wallDurationMs: number; recordedAt?: string; candidate?: { headCommit?: string; dirtyDigest?: string } | null }} params
 */
export function buildTestProfileFromVitestJson({ report, repoRoot, selection, wallDurationMs, recordedAt, candidate }) {
  const safeReport = report && typeof report === 'object' && !Array.isArray(report) ? report : {};
  const rawResults = Array.isArray(safeReport.testResults) ? safeReport.testResults : [];
  const headCommit = typeof candidate?.headCommit === 'string' && candidate.headCommit.trim()
    ? candidate.headCommit.trim()
    : undefined;
  const dirtyDigest = typeof candidate?.dirtyDigest === 'string' && candidate.dirtyDigest.trim()
    ? candidate.dirtyDigest.trim()
    : undefined;

  const fileEntries = [];
  for (const suite of rawResults) {
    if (!suite || typeof suite !== 'object') continue;
    const file = toRepoRelativePosix(suite.name ?? '', repoRoot);
    const hasStartEnd = typeof suite.startTime === 'number' && Number.isFinite(suite.startTime)
      && typeof suite.endTime === 'number' && Number.isFinite(suite.endTime);
    const rawDuration = hasStartEnd
      ? suite.endTime - suite.startTime
      : (typeof suite.duration === 'number' && Number.isFinite(suite.duration) ? suite.duration : 0);
    const durationMs = Math.max(0, Math.round(rawDuration));
    const assertions = Array.isArray(suite.assertionResults) ? suite.assertionResults : [];
    let passed = 0;
    let failed = 0;
    let skipped = 0;
    let pending = 0;
    let todo = 0;
    let slowestTest;
    const outcomes = [];

    for (const assertion of assertions) {
      if (!assertion || typeof assertion !== 'object') continue;
      const status = normalizeVitestOutcomeStatus(assertion.status);
      if (status === 'passed') passed += 1;
      else if (status === 'failed') failed += 1;
      else if (status === 'skipped') skipped += 1;
      else if (status === 'todo') todo += 1;
      else pending += 1;

      const dur = typeof assertion.duration === 'number' && Number.isFinite(assertion.duration)
        ? Math.max(0, Math.round(assertion.duration))
        : 0;
      const name = (typeof assertion.fullName === 'string' && assertion.fullName.trim())
        || (typeof assertion.title === 'string' && assertion.title.trim())
        || 'unknown';
      const ancestorSuite = Array.isArray(assertion.ancestorTitles)
        ? assertion.ancestorTitles.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim()).join(' > ')
        : '';

      if (typeof assertion.duration === 'number' && Number.isFinite(assertion.duration)) {
        if (!slowestTest || dur > slowestTest.durationMs) {
          slowestTest = { name, durationMs: dur };
        }
      }

      outcomes.push({
        file,
        ...(ancestorSuite ? { suite: ancestorSuite } : {}),
        name,
        status,
        durationMs: dur,
        ...(headCommit ? { headCommit } : {}),
        ...(dirtyDigest ? { dirtyDigest } : {}),
      });
    }

    const tests = outcomes.length;
    const suiteStatus = typeof suite.status === 'string' && suite.status ? suite.status : (failed > 0 ? 'failed' : 'passed');
    fileEntries.push({
      summary: {
        file,
        durationMs,
        tests,
        passed,
        failed,
        skipped,
        pending,
        todo,
        status: suiteStatus,
        ...(slowestTest ? { slowestTest } : {}),
      },
      outcomes,
    });
  }

  fileEntries.sort((a, b) => (b.summary.durationMs - a.summary.durationMs) || a.summary.file.localeCompare(b.summary.file));
  const files = fileEntries.map((e) => e.summary);
  const testOutcomes = fileEntries.flatMap((e) => e.outcomes);
  const totalFileDurationMs = files.reduce((sum, f) => sum + f.durationMs, 0);
  const numPassedTests = typeof safeReport.numPassedTests === 'number' && Number.isFinite(safeReport.numPassedTests)
    ? safeReport.numPassedTests
    : files.reduce((sum, f) => sum + f.passed, 0);
  const numFailedTests = typeof safeReport.numFailedTests === 'number' && Number.isFinite(safeReport.numFailedTests)
    ? safeReport.numFailedTests
    : files.reduce((sum, f) => sum + f.failed, 0);
  const numSkippedTests = files.reduce((sum, f) => sum + f.skipped, 0);
  const numPendingTests = files.reduce((sum, f) => sum + f.pending, 0);
  const numTodoTests = files.reduce((sum, f) => sum + f.todo, 0);

  const selectedFileCount = selection.mode === 'scoped'
    ? selection.selectedTests.length
    : selection.mode === 'full'
      ? selection.totalTests
      : 0;

  return {
    schemaVersion: 'crucible-test-profile-v1',
    recordedAt: recordedAt ?? new Date().toISOString(),
    ...(headCommit ? { headCommit } : {}),
    ...(dirtyDigest ? { dirtyDigest } : {}),
    mode: selection.mode,
    reason: selection.reason,
    layer: selection.layer ?? 'all',
    impacts: selection.impacts ?? [],
    selectedTests: selection.selectedTests,
    matchedHotspots: selection.matchedHotspots,
    changedFilesCount: Array.isArray(selection.changedFiles) ? selection.changedFiles.length : 0,
    selectedFileCount,
    totalFileCount: selection.totalTests,
    wallDurationMs: Math.max(0, Math.round(Number.isFinite(wallDurationMs) ? wallDurationMs : 0)),
    totalFileDurationMs,
    numPassedTests,
    numFailedTests,
    numSkippedTests,
    numPendingTests,
    numTodoTests,
    topSlowFiles: files.slice(0, 10),
    files,
    testOutcomes,
  };
}

/**
 * Safely parses a Vitest JSON reporter output file and persists the test profile atomically.
 * Never throws; returns `{ ok: false, reason, profile: null }` on missing/malformed reporter output.
 * @param {{ jsonPath: string; profilePath: string; repoRoot: string; selection: any; wallDurationMs: number; candidate?: { headCommit?: string; dirtyDigest?: string } | null }} params
 */
export function persistTestProfileFromJsonFile({ jsonPath, profilePath, repoRoot, selection, wallDurationMs, candidate }) {
  try {
    if (!fs.existsSync(jsonPath)) {
      return { ok: false, reason: 'missing-reporter-json', profile: null };
    }
    const raw = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, reason: 'malformed-reporter-json', profile: null };
    }
    const profile = buildTestProfileFromVitestJson({ report: raw, repoRoot, selection, wallDurationMs, candidate });
    writeTestProfileAtomic(profilePath, profile);
    return { ok: true, profile };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : 'persist-failed', profile: null };
  }
}

/**
 * Auto-detects changed and untracked repository files via git (excluding `.crucible-runtime/`).
 * Returns `null` outside a git repository or on git failure.
 * @param {string} repoRoot
 * @param {typeof spawnSync} [spawnSyncImpl]
 * @returns {string[] | null}
 */
export function detectGitChangedFiles(repoRoot, spawnSyncImpl = spawnSync) {
  try {
    const root = path.resolve(repoRoot);
    const git = (args) =>
      spawnSyncImpl('git', ['-c', 'core.quotepath=false', ...args], {
        cwd: root,
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
      });

    const insideRes = git(['rev-parse', '--is-inside-work-tree']);
    if (insideRes.error || insideRes.status !== 0 || String(insideRes.stdout ?? '').trim() !== 'true') {
      return null;
    }

    const collected = [];
    const collectLines = (stdout) => {
      for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
        const norm = normalizeRepoRel(rawLine);
        if (!norm || norm.includes('\0') || norm === '..' || norm.startsWith('../')) continue;
        if (norm === '.crucible-runtime' || norm.startsWith('.crucible-runtime/')) continue;
        collected.push(norm);
      }
    };

    const headDiffRes = git(['diff', '--name-only', 'HEAD']);
    if (headDiffRes.error || headDiffRes.status !== 0) return null;
    collectLines(headDiffRes.stdout);

    const mergeBaseRes = git(['merge-base', 'main', 'HEAD']);
    if (!mergeBaseRes.error && mergeBaseRes.status === 0) {
      const mergeBase = String(mergeBaseRes.stdout ?? '').trim();
      if (mergeBase) {
        const branchDiffRes = git(['diff', '--name-only', mergeBase, 'HEAD']);
        if (branchDiffRes.error || branchDiffRes.status !== 0) return null;
        collectLines(branchDiffRes.stdout);
      }
    }

    const untrackedRes = git(['ls-files', '--others', '--exclude-standard']);
    if (untrackedRes.error || untrackedRes.status !== 0) return null;
    collectLines(untrackedRes.stdout);

    return normalizeChangedList(collected);
  } catch {
    return null;
  }
}

function extractDurationEntries(raw) {
  const map = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return map;
  const source = raw.durations && typeof raw.durations === 'object' && !Array.isArray(raw.durations)
    ? raw.durations
    : (raw.schemaVersion === undefined ? raw : null);
  if (!source) return map;
  for (const [rawKey, rawVal] of Object.entries(source)) {
    const key = normalizeRepoRel(rawKey);
    if (!key || typeof rawVal !== 'number' || !Number.isFinite(rawVal) || rawVal < 0) continue;
    map[key] = Math.round(rawVal);
  }
  return map;
}

/**
 * Merges observed per-file durations from a test profile into a persistent duration cache atomically.
 * Existing entries not present in `profile.files` are preserved.
 * @param {string} cachePath
 * @param {{ recordedAt?: string; files?: Array<{ file?: string; durationMs?: number }> }} profile
 */
export function updateTestDurationCache(cachePath, profile) {
  let merged = {};
  try {
    if (fs.existsSync(cachePath)) {
      const existing = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      merged = extractDurationEntries(existing);
    }
  } catch {
    merged = {};
  }

  const files = Array.isArray(profile?.files) ? profile.files : [];
  for (const entry of files) {
    if (!entry || typeof entry !== 'object') continue;
    const key = normalizeRepoRel(entry.file ?? '');
    const dur = entry.durationMs;
    if (!key || typeof dur !== 'number' || !Number.isFinite(dur) || dur < 0) continue;
    merged[key] = Math.round(dur);
  }

  const durations = {};
  for (const key of Object.keys(merged).sort()) {
    durations[key] = merged[key];
  }

  const payload = {
    schemaVersion: 'crucible-test-durations-v1',
    updatedAt: typeof profile?.recordedAt === 'string' && profile.recordedAt
      ? profile.recordedAt
      : new Date().toISOString(),
    durations,
  };
  writeTestProfileAtomic(cachePath, payload);
  return payload;
}

/** Atomically writes a test profile JSON file via same-directory temp file + rename. */
export function writeTestProfileAtomic(profilePath, profile) {
  const dir = path.dirname(profilePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(profilePath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(profile, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, profilePath);
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore cleanup error */ }
    throw err;
  }
}

function formatDurationSeconds(ms) {
  return `${(ms / 1000).toFixed(2)}s`;
}

/** Formats a concise human-readable Top-N slowest-files profile table. */
export function formatProfileTable(profile, limit = 15) {
  const files = Array.isArray(profile?.files) ? profile.files.slice(0, Math.max(0, limit)) : [];
  const header = `Test Profile (${profile.mode}: ${profile.selectedFileCount}/${profile.totalFileCount} files, wall ${formatDurationSeconds(profile.wallDurationMs)}, sum ${formatDurationSeconds(profile.totalFileDurationMs)})`;
  if (files.length === 0) return `${header}\n(no test files executed)`;

  const totalMs = profile.totalFileDurationMs > 0 ? profile.totalFileDurationMs : 0;
  const rows = files.map((entry, idx) => {
    const share = totalMs > 0 ? `${((entry.durationMs / totalMs) * 100).toFixed(1)}%` : '0.0%';
    const slowSuffix = entry.slowestTest
      ? ` | slowest: ${entry.slowestTest.name} (${entry.slowestTest.durationMs}ms)`
      : '';
    return `${String(idx + 1).padStart(2, ' ')}. ${formatDurationSeconds(entry.durationMs).padStart(7, ' ')} (${share.padStart(5, ' ')}) [${String(entry.tests).padStart(3, ' ')} tests] ${entry.file}${slowSuffix}`;
  });
  return [header, ...rows].join('\n');
}

function resolveNodeModuleBin(repoRoot, segments) {
  const localBin = path.join(repoRoot, 'node_modules', ...segments);
  if (fs.existsSync(localBin)) return localBin;
  const scriptParent = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const fallbackBin = path.join(scriptParent, 'node_modules', ...segments);
  return fs.existsSync(fallbackBin) ? fallbackBin : undefined;
}

/**
 * Compiles missing `dist/cli.js` or `vscode-extension/dist/extension.js` in fresh worktrees when selected tests depend on them.
 * @param {{ repoRoot: string; selection: { mode: string; selectedTests: string[] } }} params
 */
export function ensureBuiltArtifactsIfNeeded({ repoRoot, selection }) {
  if (selection.mode === 'skipped') return 0;
  const root = path.resolve(repoRoot);
  const tscBin = resolveNodeModuleBin(root, ['typescript', 'bin', 'tsc']);
  if (!tscBin) return 0;

  const needsCoreBuild = !fs.existsSync(path.join(root, 'dist', 'cli.js'))
    && fs.existsSync(path.join(root, 'tsconfig.json'))
    && (selection.mode === 'full' || selection.selectedTests.some((t) => CORE_CLI_DIST_TESTS.has(t)));
  if (needsCoreBuild) {
    console.log('[test-scope] dist/cli.js missing; building tsconfig.json...');
    const res = spawnSync(process.execPath, [tscBin, '-p', 'tsconfig.json'], {
      cwd: root,
      stdio: 'inherit',
      windowsHide: true,
    });
    if (res.status !== 0) return res.status ?? 1;
  }

  const needsVscodeBuild = !fs.existsSync(path.join(root, 'vscode-extension', 'dist', 'extension.js'))
    && fs.existsSync(path.join(root, 'vscode-extension', 'tsconfig.json'))
    && (selection.mode === 'full' || selection.selectedTests.some((t) => /^tests\/(?:vscode|chat)-.*\.test\.ts$/.test(t)));
  if (needsVscodeBuild) {
    console.log('[test-scope] vscode-extension/dist/extension.js missing; building vscode-extension/tsconfig.json...');
    const res = spawnSync(process.execPath, [tscBin, '-p', 'vscode-extension/tsconfig.json'], {
      cwd: root,
      stdio: 'inherit',
      windowsHide: true,
    });
    if (res.status !== 0) return res.status ?? 1;
  }

  return 0;
}

function parseCliArgs(argv) {
  let forceFull = false;
  let showProfile = false;
  let dryRun = false;
  let jsonOutput = false;
  let layer = 'all';
  let profileOut;
  let hasChangedFlag = false;
  const changedFiles = [];
  const extraVitestArgs = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--full') {
      forceFull = true;
    } else if (arg === '--layer') {
      const next = argv[i + 1];
      if (!next || !VALID_TEST_LAYERS.has(next)) {
        throw new Error(`--layer requires one of: all, unit, integration (got "${next ?? ''}").`);
      }
      layer = next;
      i += 1;
    } else if (arg.startsWith('--layer=')) {
      const val = arg.slice('--layer='.length);
      if (!VALID_TEST_LAYERS.has(val)) {
        throw new Error(`--layer requires one of: all, unit, integration (got "${val}").`);
      }
      layer = val;
    } else if (arg === '--profile') {
      showProfile = true;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--json') {
      jsonOutput = true;
    } else if (arg === '--profile-out') {
      const next = argv[i + 1];
      if (!next) throw new Error('--profile-out requires a file path.');
      profileOut = next;
      i += 1;
    } else if (arg.startsWith('--profile-out=')) {
      const val = arg.slice('--profile-out='.length);
      if (!val) throw new Error('--profile-out requires a file path.');
      profileOut = val;
    } else if (arg === '--changed') {
      const next = argv[i + 1];
      if (!next) throw new Error('--changed requires one or more comma-separated paths.');
      hasChangedFlag = true;
      for (const part of next.split(',')) {
        if (part.trim()) changedFiles.push(part.trim());
      }
      i += 1;
    } else if (arg.startsWith('--changed=')) {
      hasChangedFlag = true;
      for (const part of arg.slice('--changed='.length).split(',')) {
        if (part.trim()) changedFiles.push(part.trim());
      }
    } else {
      extraVitestArgs.push(arg);
    }
  }

  return { forceFull, showProfile, dryRun, jsonOutput, layer, profileOut, hasChangedFlag, changedFiles, extraVitestArgs };
}

const SCOPED_CHILD_STRIP_ENV_VARS = [
  'CRUCIBLE_VERIFY_FULL_SCOPE',
  'CRUCIBLE_TEST_FULL',
  'CRUCIBLE_CHANGED_FILES',
  'CRUCIBLE_CHANGED_FILES_OVERFLOW',
];

function parseTestRunnerDepth(env) {
  const raw = env?.CRUCIBLE_TEST_RUNNER_DEPTH;
  if (typeof raw !== 'string') return 0;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return 0;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

/**
 * Clones `env` for a child Vitest process, stripping parent test-scoping overrides
 * and incrementing `CRUCIBLE_TEST_RUNNER_DEPTH`.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {NodeJS.ProcessEnv}
 */
export function buildVitestChildEnv(env = process.env) {
  const childEnv = { ...env };
  for (const key of SCOPED_CHILD_STRIP_ENV_VARS) {
    delete childEnv[key];
  }
  childEnv.CRUCIBLE_TEST_RUNNER_DEPTH = String(parseTestRunnerDepth(env) + 1);
  return childEnv;
}

/**
 * CLI entrypoint for scoped Vitest execution and per-file timing profiling.
 * @param {string[]} [argv]
 * @param {{ repoRoot?: string; env?: NodeJS.ProcessEnv }} [opts]
 */
export async function runCli(argv = process.argv.slice(2), opts = {}) {
  const parsed = parseCliArgs(argv);
  const repoRoot = path.resolve(opts.repoRoot ?? process.cwd());
  const env = opts.env ?? process.env;
  const profilePath = parsed.profileOut
    ? path.resolve(repoRoot, parsed.profileOut)
    : path.join(repoRoot, '.crucible-runtime', 'test-profile.json');

  // Keep the latest profile for existing dashboard readers, and retain each verification layer independently.
  const saveLayer = (profile) => {
    if (parsed.profileOut || parsed.layer === 'all') return;
    const file = path.join(repoRoot, '.crucible-runtime', `test-profile.${parsed.layer}.json`);
    try { writeTestProfileAtomic(file, profile); }
    catch (err) { console.warn(`[test-profile] Cannot save ${file}: ${err.message}`); }
  };
  const hasEnvScopeOverride =
    Boolean(env?.CRUCIBLE_CHANGED_FILES) ||
    env?.CRUCIBLE_TEST_FULL === '1' ||
    env?.CRUCIBLE_VERIFY_FULL_SCOPE === '1' ||
    env?.CRUCIBLE_CHANGED_FILES_OVERFLOW === '1';
  let effectiveChangedFiles = parsed.hasChangedFlag ? parsed.changedFiles : undefined;
  if (!parsed.forceFull && !parsed.hasChangedFlag && !hasEnvScopeOverride) {
    const detected = detectGitChangedFiles(repoRoot);
    if (detected && detected.length > 0) {
      effectiveChangedFiles = detected;
    }
  }

  const selection = resolveTestSelection({
    repoRoot,
    ...(effectiveChangedFiles !== undefined ? { changedFiles: effectiveChangedFiles } : {}),
    forceFull: parsed.forceFull,
    layer: parsed.layer,
    env,
  });

  if ((parsed.dryRun || parsed.showProfile) && !parsed.jsonOutput) {
    for (const { file, reason, testCount } of selection.impacts) {
      console.log(`[test-impact] ${file} (${reason}, ${testCount} files)`);
    }
  }
  if (parsed.dryRun) {
    if (parsed.jsonOutput) {
      console.log(JSON.stringify(selection, null, 2));
    } else {
      console.log(`[test-scope] ${selection.mode} ${selection.selectedTests.length}/${selection.totalTests} test files (${selection.reason})`);
      for (const file of selection.selectedTests) console.log(`  - ${file}`);
    }
    return 0;
  }

  if (selection.mode === 'skipped') {
    console.log(`[test-scope] skipped 0/${selection.totalTests} test files (${selection.reason})`);
    const candidate = resolveCandidateBinding(repoRoot);
    const skippedProfile = buildTestProfileFromVitestJson({
      report: { testResults: [], numPassedTests: 0, numFailedTests: 0 },
      repoRoot,
      selection,
      wallDurationMs: 0,
      candidate,
    });
    try { writeTestProfileAtomic(profilePath, skippedProfile); } catch { /* best-effort */ }
    saveLayer(skippedProfile);
    if (parsed.showProfile) console.log(formatProfileTable(skippedProfile, 15));
    return 0;
  }

  const currentDepth = parseTestRunnerDepth(env);
  if (currentDepth >= 1 && selection.mode === 'full') {
    console.error(`[test-scope] Refusing nested full test suite execution (CRUCIBLE_TEST_RUNNER_DEPTH=${currentDepth}).`);
    return 1;
  }
  if (currentDepth >= 2) {
    console.error(`[test-scope] Refusing deeply nested test runner execution (CRUCIBLE_TEST_RUNNER_DEPTH=${currentDepth}).`);
    return 1;
  }

  const selectedCount = selection.mode === 'full' ? selection.totalTests : selection.selectedTests.length;
  console.log(`[test-scope] ${selection.mode} ${selectedCount}/${selection.totalTests} test files (${selection.reason})`);

  const buildCode = ensureBuiltArtifactsIfNeeded({ repoRoot, selection });
  if (buildCode !== 0) return buildCode;

  const vitestBin = resolveNodeModuleBin(repoRoot, ['vitest', 'vitest.mjs']);
  if (!vitestBin) {
    console.error('[test-scope] Unable to locate vitest/vitest.mjs in node_modules.');
    return 1;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-test-profile-'));
  const tmpJson = path.join(tmpDir, 'report.json');
  const passExplicitFiles = selection.mode === 'scoped' || parsed.layer !== 'all';
  const vitestArgs = [
    'run',
    ...(passExplicitFiles ? selection.selectedTests : []),
    '--reporter=default',
    '--reporter=json',
    `--outputFile.json=${tmpJson}`,
    ...parsed.extraVitestArgs,
  ];

  let exitCode = 1;
  let profile;
  const candidate = resolveCandidateBinding(repoRoot);
  const startedAt = Date.now();
  try {
    const proc = spawnSync(process.execPath, [vitestBin, ...vitestArgs], {
      cwd: repoRoot,
      stdio: 'inherit',
      windowsHide: true,
      env: buildVitestChildEnv(env),
    });
    const wallDurationMs = Date.now() - startedAt;
    exitCode = proc.status ?? 1;
    const persisted = persistTestProfileFromJsonFile({
      jsonPath: tmpJson,
      profilePath,
      repoRoot,
      selection,
      wallDurationMs,
      candidate,
    });
    if (persisted.ok) {
      profile = persisted.profile;
      saveLayer(profile);
      const durationsPath = path.join(repoRoot, '.crucible-runtime', 'test-durations.json');
      try { updateTestDurationCache(durationsPath, persisted.profile); } catch { /* best-effort */ }
    }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  if (profile) {
    if (parsed.showProfile) {
      console.log('');
      console.log(formatProfileTable(profile, 15));
      console.log(`Profile saved: ${profilePath}`);
    } else if (exitCode === 0) {
      const top3 = profile.files.slice(0, 3)
        .map((f) => `${path.posix.basename(f.file)}(${formatDurationSeconds(f.durationMs)})`)
        .join(', ');
      console.log(`[test-profile] wall ${formatDurationSeconds(profile.wallDurationMs)}${top3 ? ` | top3: ${top3}` : ''}`);
    }
  }

  return exitCode;
}

const isMain = Boolean(
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase(),
);
if (isMain) {
  const code = await runCli(process.argv.slice(2));
  process.exit(code);
}
