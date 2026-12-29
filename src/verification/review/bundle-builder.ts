import * as fs from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';
import { parseSpecForPlan } from '../../intelligence/indexing/code-index-spec.js';
import { assertSafeRelPath, DEFAULT_PROJECT_PATHS, globToRegExp, normalizeWinPath, resolveProjectPaths, type ResolvedProjectPaths } from '../../config.js';
import { extractTestFileAstInventory, parseSpecTestRefactoringDirectives } from './oracle-integrity.js';
import { formatAuditDiffScopeRules, formatAuditOntologyCriteriaSection, formatAuditOntologyVerdictRules } from '../../governance/ontology/ontology-eval-criteria.js';
import { getStateDbPath, withStateDb } from '../../infrastructure/database/state-db.js';
import type { AuditModelOutput, SeverityLevel } from '../../types.js';
import { assertSafeContainedSpecPath } from '../../execution/worktree/worktree-paths.js';
import { runGit, runGitRaw } from '../../execution/worktree/git-client.js';

function readRecentDiscardSummaries(repoRoot: string, discardsDirRel: string, limit = 3): Array<{ label: string; content: string; sortKey: string }> {
  const root = normalizeWinPath(repoRoot);
  const items: Array<{ label: string; content: string; sortKey: string }> = [];
  const seen = new Set<string>();
  if (fs.existsSync(getStateDbPath(root))) {
    try {
      const rows = withStateDb(root, (db) => db.listDiscardRecords({ limit }), { readonly: true });
      for (const row of rows) {
        const label = row.reportPath ? path.posix.basename(row.reportPath.replace(/\\/g, '/')) : `${row.slug}.md`;
        seen.add(`${row.slug}\0${row.createdAt.slice(0, 16)}`);
        items.push({ label, content: row.reportMd, sortKey: row.createdAt });
      }
    } catch { /* ignore */ }
  }
  const discardsDir = path.join(root, discardsDirRel);
  if (fs.existsSync(discardsDir)) {
    for (const f of fs.readdirSync(discardsDir).filter((name) => name.endsWith('.md')).sort().slice(-limit)) {
      const raw = fs.readFileSync(path.join(discardsDir, f), 'utf8');
      const slug = f.replace(/^\d{8}-\d{4}-/, '').replace(/\.md$/, '');
      const ts = /\*\*Date \(UTC\):\*\*\s*(\S+)/.exec(raw)?.[1]?.trim() ?? '';
      if (ts && seen.has(`${slug}\0${ts.slice(0, 16)}`)) continue;
      items.push({ label: f, content: raw, sortKey: ts || f });
    }
  }
  return items.sort((a, b) => a.sortKey.localeCompare(b.sortKey)).slice(-limit);
}

export { globToRegExp };

export const MIN_CHUNK_DIFF_BYTES = 8_000;
export const MAX_AUDIT_CHUNKS = 16;

export interface AuditBundleResult {
  prompt: string;
  truncated: boolean;
  diffTruncated: boolean;
  requiredDiffTruncated: boolean;
  omittedFiles: string[];
  testRefactorScopeAware?: boolean;
  astSummaryIncluded?: boolean;
}

export interface AuditChunkSpec {
  index: number;
  total: number;
  files: string[];
  prompt: string;
  diffBytes: number;
}

export interface ChunkedAuditBundleResult {
  chunked: boolean;
  reason?: string;
  chunks: AuditChunkSpec[];
  diffContextLines: number;
  allFilesStat: string;
  allCoveredFiles: string[];
  requiredDiffTruncated: boolean;
  testRefactorScopeAware?: boolean;
  synthesisBaseSections: string[];
}

const TS_JS_AST_EXT_RE = /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/i;

function formatMatcherHistogram(hist: Record<string, number>): string {
  const entries = Object.entries(hist).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return entries.length > 0 ? entries.map(([k, v]) => `${k}=${v}`).join(', ') : '(none)';
}

function renderFileAstSummary(params: {
  relPath: string;
  beforeText?: string;
  afterText?: string;
  maxBlocks: number;
}): string {
  const beforeInv = params.beforeText !== undefined ? extractTestFileAstInventory(params.beforeText, params.relPath) : null;
  const afterInv = params.afterText !== undefined ? extractTestFileAstInventory(params.afterText, params.relPath) : null;
  const primary = afterInv ?? beforeInv!;
  const stats = beforeInv && afterInv
    ? `lines=${beforeInv.totalLines} -> ${afterInv.totalLines}, blocks=${beforeInv.blocks.length} -> ${afterInv.blocks.length}, assertions=${beforeInv.totalAssertions} -> ${afterInv.totalAssertions}`
    : afterInv
      ? `added, lines=${afterInv.totalLines}, blocks=${afterInv.blocks.length}, assertions=${afterInv.totalAssertions}`
      : `deleted, lines=${beforeInv!.totalLines}, blocks=${beforeInv!.blocks.length}, assertions=${beforeInv!.totalAssertions}`;
  const lines: string[] = [
    `### AST Summary: ${params.relPath} (${stats}, skipped=${primary.skippedTests.length}, only=${primary.onlyTests.length}, todo=${primary.todoTests.length})`,
    `Matchers: ${formatMatcherHistogram(primary.matcherHistogram)}`,
  ];
  if (beforeInv && afterInv) {
    const bHist = formatMatcherHistogram(beforeInv.matcherHistogram);
    const aHist = formatMatcherHistogram(afterInv.matcherHistogram);
    if (bHist !== aHist) lines.push(`Matchers (before): ${bHist}`);
  }
  if (params.maxBlocks > 0 && primary.blocks.length > 0) {
    const shown = primary.blocks.slice(0, params.maxBlocks);
    for (const b of shown) {
      const indent = '  '.repeat(Math.min(b.depth, 4));
      const flags = [b.isSkipped ? 'skip' : '', b.isOnly ? 'only' : '', b.isTodo ? 'todo' : ''].filter(Boolean);
      const flagSuffix = flags.length > 0 ? ` [${flags.join(',')}]` : '';
      lines.push(`${indent}- L${b.startLine}-L${b.endLine} ${b.kind} "${b.title}" (assertions=${b.assertions})${flagSuffix}`);
    }
    if (primary.blocks.length > shown.length) {
      lines.push(`- ... (+${primary.blocks.length - shown.length} more block(s))`);
    }
  } else if (primary.blocks.length > 0) {
    lines.push(`- (${primary.blocks.length} block(s) omitted to fit summary budget)`);
  }
  return lines.join('\n');
}

const isNonProdOrTest = (relPath: string, paths: Pick<ResolvedProjectPaths, 'specsDir' | 'docsDir' | 'testsDir'> = DEFAULT_PROJECT_PATHS): boolean => {
  const norm = relPath.replace(/\\/g, '/');
  return norm.startsWith(`${paths.testsDir}/`) || norm.startsWith(`${paths.docsDir}/`) || norm.startsWith(`${paths.specsDir}/`) ||
    norm.startsWith('tests/') || norm.startsWith('docs/') || norm.startsWith('specs/') || /\.(test|spec|d)\.ts$/.test(norm);
};
const hasExportModifier = (node: ts.Node): boolean => Boolean((ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
function appendWithinBudget(sections: string[], addition: string, maxBytes: number): boolean {
  if (maxBytes <= 0) {
    sections.push(addition);
    return true;
  }
  if (Buffer.byteLength(sections.join('\n\n'), 'utf8') + Buffer.byteLength(addition, 'utf8') + 2 > maxBytes) return false;
  sections.push(addition);
  return true;
}

/** Returns true when a repo-relative path is a test file (under testsDir/tests/test/__tests__ or `.test.` / `.spec.` suffix). */
export function isTestFilePath(
  relPath: string,
  paths: Pick<ResolvedProjectPaths, 'testsDir'> = DEFAULT_PROJECT_PATHS,
): boolean {
  const normRaw = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const norm = normRaw.toLowerCase();
  const testsDir = paths.testsDir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
  const baseRaw = path.posix.basename(normRaw);
  const base = baseRaw.toLowerCase();
  return (
    (testsDir.length > 0 && norm.startsWith(`${testsDir}/`)) ||
    norm.startsWith('tests/') ||
    norm.startsWith('test/') ||
    norm.startsWith('__tests__/') ||
    norm.includes('/__tests__/') ||
    norm.includes('/tests/') ||
    norm.includes('/test/') ||
    /(?:^|\/)[^/]*test-suites?\//i.test(norm) ||
    /\.(?:test|spec)\.[^./]+$/.test(base) ||
    /^test_[^/]+\.[^./]+$/i.test(base) ||
    /_tests?\.[^./]+$/i.test(base) ||
    /Tests?\.[A-Za-z0-9]+$/.test(baseRaw)
  );
}

/** Prioritizes production code (0) -> tests (1) -> manifests (2) -> docs/lockfiles/json (3) in audit bundles. */
export function fileAuditPriority(relPath: string, paths: Pick<ResolvedProjectPaths, 'specsDir' | 'docsDir' | 'testsDir'> = DEFAULT_PROJECT_PATHS): number {
  const lower = relPath.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
  const base = path.posix.basename(lower);
  if (lower.startsWith(`${paths.docsDir.toLowerCase()}/`) || lower.startsWith(`${paths.specsDir.toLowerCase()}/`) || lower.startsWith('docs/') || lower.startsWith('documentation/') || lower.endsWith('.md') || base === 'package-lock.json' || base === 'pnpm-lock.yaml' || base === 'yarn.lock') return 3;
  if (base === 'package.json' || /^tsconfig(?:\.[^/]+)?\.json$/.test(base) || base === 'crucible.config.json' || lower.endsWith('.csproj') || lower.endsWith('.sln') || lower.endsWith('.slnx') || base === 'project.godot') return 2;
  if (lower.endsWith('.json')) return 3;
  if (lower.startsWith(`${paths.testsDir.toLowerCase()}/`) || lower.startsWith('tests/') || lower.startsWith('test/') || /\.(?:test|spec)\.[^./]+$/.test(base)) return 1;
  return 0;
}

function extractDiffChunkPrimaryPath(chunk: string): string {
  const lines = chunk.split(/\r?\n/);
  for (let i = 1; i < lines.length && !lines[i]!.startsWith('@@ '); i += 1) {
    if (lines[i]!.startsWith('+++ b/')) return lines[i]!.slice(6);
  }
  const paths = parseDiffChunkPaths(chunk);
  return paths[paths.length - 1] ?? '';
}

function parseDiffChunkPaths(chunk: string): string[] {
  const lines = chunk.split(/\r?\n/), first = lines[0] ?? '';
  if (!first.startsWith('diff --git ')) return [];
  const paths: string[] = [];
  for (let i = 1; i < lines.length && !lines[i]!.startsWith('@@ '); i += 1) {
    const l = lines[i]!;
    if (l.startsWith('+++ b/') || l.startsWith('--- a/')) paths.push(l.slice(6));
    else if (l.startsWith('rename to ')) paths.push(l.slice(10));
    else if (l.startsWith('rename from ')) paths.push(l.slice(12));
  }
  if (paths.length > 0) return paths;
  const rest = first.slice('diff --git '.length), quoted = /^"a\/((?:\\.|[^"])*)" "b\/((?:\\.|[^"])*)"$/.exec(rest);
  if (quoted) return [quoted[1]!, quoted[2]!];
  const mid = Math.floor(rest.length / 2);
  if (rest.startsWith('a/') && rest[mid] === ' ' && rest.slice(mid + 1).startsWith('b/') && rest.slice(2, mid) === rest.slice(mid + 3)) return [rest.slice(2, mid)];
  const m = /^a\/(\S+) b\/(\S+)$/.exec(rest);
  return m ? (m[1] === m[2] ? [m[2]!] : [m[1]!, m[2]!]) : [];
}

/** Detects binary files by scanning up to the first 8192 bytes for NUL bytes. */
export function isBinaryFile(absPath: string): boolean {
  const fd = fs.openSync(absPath, 'r');
  try { const buf = Buffer.alloc(8192); return buf.subarray(0, fs.readSync(fd, buf, 0, 8192, 0)).includes(0); } finally { fs.closeSync(fd); }
}

/** Inspects whether Vitest black-box tests can run on changed TS/JS production files and returns any degradation reason. */
export async function inspectVitestBlackboxSupport(
  worktreePath: string,
  baseCommitSha: string,
  projectPaths?: Pick<ResolvedProjectPaths, 'specsDir' | 'docsDir' | 'testsDir'>,
): Promise<{ supported: boolean; reason?: string }> {
  const paths = projectPaths ?? resolveProjectPaths(worktreePath);
  const changed = await listChangedFiles(worktreePath, baseCommitSha);
  if (!changed.some((rel) => !isNonProdOrTest(rel, paths) && (rel.endsWith('.ts') || rel.endsWith('.js')))) {
    return { supported: false, reason: 'No changed TypeScript/JavaScript production modules.' };
  }
  const root = normalizeWinPath(worktreePath);
  if (fs.existsSync(path.join(root, 'node_modules', 'vitest', 'vitest.mjs'))) return { supported: true };
  const pkgPath = path.join(root, 'package.json');
  if (!fs.existsSync(pkgPath)) return { supported: false, reason: 'Vitest not installed and package.json is absent.' };
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as Record<string, unknown>;
    const hasKey = (v: unknown): boolean => typeof v === 'object' && v !== null && Object.prototype.hasOwnProperty.call(v, 'vitest');
    const hasScript = typeof pkg['scripts'] === 'object' && pkg['scripts'] !== null && Object.values(pkg['scripts'] as Record<string, unknown>).some((v) => typeof v === 'string' && /\bvitest\b/.test(v));
    return hasKey(pkg['dependencies']) || hasKey(pkg['devDependencies']) || hasScript
      ? { supported: true }
      : { supported: false, reason: 'Vitest is not configured or installed.' };
  } catch {
    return { supported: false, reason: 'Failed to parse package.json while checking Vitest support.' };
  }
}

/** Returns true iff changed files include a TS/JS production module and Vitest is configured/installed. */
export async function canRunVitestBlackbox(worktreePath: string, baseCommitSha: string, projectPaths?: Pick<ResolvedProjectPaths, 'specsDir' | 'docsDir' | 'testsDir'>): Promise<boolean> {
  return (await inspectVitestBlackboxSupport(worktreePath, baseCommitSha, projectPaths)).supported;
}

/** Strips implementation bodies and private members using the TypeScript AST. */
export function extractPublicApiSignatures(sourceText: string, fileName: string): string {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.ES2023, true);
  const printer = ts.createPrinter({ removeComments: false });
  const snippets: string[] = [];

  for (const stmt of sf.statements) {
    if ((ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt) || ts.isEnumDeclaration(stmt)) && hasExportModifier(stmt)) {
      snippets.push(printer.printNode(ts.EmitHint.Unspecified, stmt, sf));
    } else if (ts.isFunctionDeclaration(stmt) && hasExportModifier(stmt) && stmt.name) {
      const sig = ts.factory.createFunctionDeclaration(stmt.modifiers, stmt.asteriskToken, stmt.name, stmt.typeParameters, stmt.parameters, stmt.type, undefined);
      snippets.push(`${printer.printNode(ts.EmitHint.Unspecified, sig, sf).trimEnd()};`);
    } else if (ts.isClassDeclaration(stmt) && hasExportModifier(stmt) && stmt.name) {
      const members: ts.ClassElement[] = [];
      for (const m of stmt.members) {
        const mods = ts.canHaveModifiers(m) ? ts.getModifiers(m) : undefined;
        if (mods?.some((mod) => mod.kind === ts.SyntaxKind.PrivateKeyword || mod.kind === ts.SyntaxKind.ProtectedKeyword)) continue;
        if (ts.isMethodDeclaration(m)) members.push(ts.factory.createMethodDeclaration(m.modifiers, m.asteriskToken, m.name, m.questionToken, m.typeParameters, m.parameters, m.type, undefined));
        else if (ts.isConstructorDeclaration(m)) members.push(ts.factory.createConstructorDeclaration(m.modifiers, m.parameters, undefined));
        else if (ts.isPropertyDeclaration(m)) members.push(ts.factory.createPropertyDeclaration(m.modifiers, m.name, m.questionToken ?? m.exclamationToken, m.type, undefined));
      }
      snippets.push(printer.printNode(ts.EmitHint.Unspecified, ts.factory.createClassDeclaration(stmt.modifiers, stmt.name, stmt.typeParameters, stmt.heritageClauses, members), sf));
    } else if (ts.isVariableStatement(stmt) && hasExportModifier(stmt)) {
      const decls = stmt.declarationList.declarations.map((d) => `${d.name.getText(sf)}: ${d.type ? d.type.getText(sf) : 'unknown'}`);
      snippets.push(`export declare const ${decls.join(', ')};`);
    } else if (ts.isExportDeclaration(stmt)) {
      snippets.push(printer.printNode(ts.EmitHint.Unspecified, stmt, sf));
    }
  }
  return snippets.join('\n\n').trim();
}

export async function listChangedFiles(worktreePath: string, baseCommitSha: string): Promise<string[]> {
  const raw = await runGit(worktreePath, ['diff', '--name-only', '--diff-filter=ACMR', '-M70%', `${baseCommitSha}..HEAD`]);
  return raw.split(/\r?\n/).map((line) => line.trim().replace(/\\/g, '/')).filter(Boolean);
}

export function readSpecContent(worktreePath: string, specRelPath: string): string {
  const root = normalizeWinPath(worktreePath);
  const full = path.resolve(root, specRelPath);
  if (assertSafeContainedSpecPath(root, full) === 'missing') {
    throw new Error(`Specification missing in candidate tree: ${specRelPath}`);
  }
  return fs.readFileSync(full, 'utf8').trim();
}

function readPackageSummary(worktreePath: string): string {
  const pkgPath = path.join(normalizeWinPath(worktreePath), 'package.json');
  if (!fs.existsSync(pkgPath)) return '(no package.json)';
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as Record<string, unknown>;
  return JSON.stringify({ name: pkg['name'], type: pkg['type'], dependencies: pkg['dependencies'] ?? {}, devDependencies: pkg['devDependencies'] ?? {} }, null, 2);
}

/** Builds a strict Black-Box prompt containing ONLY specs and AST public signatures (no implementation or tests). */
export async function buildBlackboxPrompt(params: { worktreePath: string; baseCommitSha: string; specRelPath: string; specContentOverride?: string; maxBundleBytes: number; testsDir?: string; projectPaths?: ResolvedProjectPaths }): Promise<string> {
  const basePaths = params.projectPaths ?? resolveProjectPaths(params.worktreePath);
  const testsDir = (params.testsDir ?? basePaths.testsDir).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') || 'tests';
  const paths = { ...basePaths, testsDir }, importPrefix = '../'.repeat(testsDir.split('/').filter(Boolean).length);
  const specContent = params.specContentOverride !== undefined
    ? params.specContentOverride.trim()
    : readSpecContent(params.worktreePath, params.specRelPath);
  const changed = await listChangedFiles(params.worktreePath, params.baseCommitSha);
  const prodTargets = changed.filter((rel) => !isNonProdOrTest(rel, paths) && (rel.endsWith('.ts') || rel.endsWith('.js')));

  const sections: string[] = [
    [
      'You are an independent black-box adversarial test author with ZERO knowledge of internal implementation.',
      `Your Vitest suite runs at \`${testsDir}/__crucible_blind__.test.ts\` (\`import { describe, it, expect } from "vitest";\`).`,
      'Write concise adversarial tests targeting boundary cases, spec mismatches, error handling, and security gaps using ONLY the public APIs below.',
      'Do NOT call search_web, run_command, or any external tools. Keep the suite focused and concise (target <= 15 high-value test cases / <= 180 lines) targeting real specification violations, boundary defects, and security issues; avoid repetitive combinatorial permutations or extreme synthetic stress loops beyond specification requirements.',
      'If no changed TypeScript public API files exist, return a passing trivial test.',
    ].join('\n'),
    `## Specification (${params.specRelPath})\n\n${specContent}`,
    `## Package Manifest\n\`\`\`json\n${readPackageSummary(params.worktreePath)}\n\`\`\``,
  ];

  const omitted: string[] = [];
  for (const rel of prodTargets) {
    const abs = path.join(normalizeWinPath(params.worktreePath), rel);
    if (!fs.existsSync(abs)) continue;
    const sigs = rel.endsWith('.ts') ? extractPublicApiSignatures(fs.readFileSync(abs, 'utf8'), rel) : '(JavaScript module)';
    const block = `### Module: ${rel}\nImport path from \`${testsDir}/\`: \`${importPrefix}${rel.replace(/\.ts$/, '.js')}\`\n\`\`\`ts\n${sigs || '// (no exported symbols)'}\n\`\`\``;
    if (!appendWithinBudget(sections, block, params.maxBundleBytes)) omitted.push(rel);
  }
  if (omitted.length > 0) sections.push(`## Omitted Modules (byte budget reached)\n${omitted.map((f) => `- ${f}`).join('\n')}`);
  return sections.join('\n\n');
}

interface AuditBundleParams {
  repoRoot: string;
  worktreePath: string;
  baseCommitSha: string;
  specRelPath: string;
  specContentOverride?: string;
  maxBundleBytes: number;
  auditExcludeGlobs?: string[];
  includeTests?: boolean;
  projectPaths?: ResolvedProjectPaths;
  ontologyPromptBlock?: string;
  evaluationBaselineMarkdown?: string;
  minBlockingSeverity?: SeverityLevel;
  zeroContext?: boolean;
}

interface PreparedAuditContext {
  paths: ResolvedProjectPaths;
  specContent: string;
  isExcluded: (rel: string) => boolean;
  changed: string[];
  loadDiffChunksForContext: (ctx: number) => Promise<string[]>;
  allRawDiffChunks: string[];
  nonDocCandidatePaths: string[];
  authorizedActions: ReturnType<typeof parseSpecTestRefactoringDirectives>;
  testRefactorScopeAware: boolean;
  allChangedTargeted: boolean;
  shouldExcludeTest: (rel: string) => boolean;
  omittedTestCount: number;
  filterAndSortDiffChunks: (rawChunks: readonly string[]) => { chunks: string[]; text: string };
  isZeroContext: boolean;
  ontologyBlock: string;
  minBlockingSeverity: SeverityLevel;
  evalBaselineBlock: string;
  systemInstructions: string[];
  sections: string[];
}

async function prepareAuditContext(params: AuditBundleParams): Promise<PreparedAuditContext> {
  const paths = params.projectPaths ?? resolveProjectPaths(params.repoRoot);
  const specContent = params.specContentOverride !== undefined
    ? params.specContentOverride.trim()
    : readSpecContent(params.worktreePath, params.specRelPath);
  const excludeRes = (params.auditExcludeGlobs ?? []).map(globToRegExp);
  const isExcluded = (rel: string): boolean => { const n = rel.replace(/\\/g, '/'); return excludeRes.some((re) => re.test(n)); };
  const changed = await listChangedFiles(params.worktreePath, params.baseCommitSha);
  const loadDiffChunksForContext = async (ctx: number): Promise<string[]> => {
    const raw = await runGit(params.worktreePath, ['diff', '-M70%', `-U${ctx}`, `${params.baseCommitSha}..HEAD`, '--', '.', `:(exclude)${paths.trialsDir}`, `:(exclude)${paths.usageLedgerRel}`, `:(exclude)${paths.costReportRel}`]);
    return raw.split(/(?=^diff --git )/m).filter((chunk) => chunk.startsWith('diff --git '));
  };
  const allRawDiffChunks = await loadDiffChunksForContext(6);

  const isIgnoredMeta = (rel: string): boolean =>
    rel === params.specRelPath ||
    rel.startsWith(`${paths.trialsDir}/`) ||
    rel === paths.usageLedgerRel ||
    rel === paths.costReportRel ||
    isExcluded(rel);
  const candidatePathSet = new Set<string>();
  for (const r of changed) {
    const n = r.replace(/\\/g, '/').replace(/^\.\//, '');
    if (n && n !== '/dev/null' && !isIgnoredMeta(n)) candidatePathSet.add(n);
  }
  for (const chunk of allRawDiffChunks) {
    for (const p of parseDiffChunkPaths(chunk)) {
      const n = p.replace(/\\/g, '/').replace(/^\.\//, '');
      if (n && n !== '/dev/null' && !isIgnoredMeta(n)) candidatePathSet.add(n);
    }
  }
  const candidatePaths = [...candidatePathSet].sort((a, b) => fileAuditPriority(a, paths) - fileAuditPriority(b, paths) || a.localeCompare(b));

  const authorizedActions = parseSpecTestRefactoringDirectives(specContent);
  const authMatchers = authorizedActions.map((a) => ({
    targetLower: a.target.toLowerCase(),
    regex: a.isGlob ? new RegExp(globToRegExp(a.target).source, 'i') : null,
  }));
  const parsedSpec = parseSpecForPlan(specContent, params.specRelPath);
  const allowedFileSet = new Set(parsedSpec.allowedFiles.map((f) => f.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()));
  const allowedRegexes = parsedSpec.allowedGlobs.map((g) => new RegExp(globToRegExp(g).source, 'i'));
  const normTestKey = (rel: string): string => rel.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  const matchesAuthorizedAction = (rel: string): boolean => {
    const n = normTestKey(rel);
    const lower = n.toLowerCase();
    return authMatchers.some((m) => (m.regex ? m.regex.test(n) : m.targetLower === lower));
  };
  const isTargetedTestFile = (rel: string): boolean => {
    const n = normTestKey(rel);
    const lower = n.toLowerCase();
    return matchesAuthorizedAction(n) || allowedFileSet.has(lower) || allowedRegexes.some((re) => re.test(n));
  };
  const specsPrefix = `${paths.specsDir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase()}/`;
  const isSpecOrDocFile = (rel: string): boolean => {
    const norm = normTestKey(rel).toLowerCase();
    return (specsPrefix.length > 1 && norm.startsWith(specsPrefix)) || norm.endsWith('.md');
  };
  const nonDocCandidatePaths = candidatePaths.filter((rel) => !isSpecOrDocFile(rel));
  const allNonSpecAreTests = nonDocCandidatePaths.length > 0 && nonDocCandidatePaths.every((rel) => isTestFilePath(rel, paths));
  const testRefactorScopeAware = allNonSpecAreTests && nonDocCandidatePaths.some(isTargetedTestFile);
  const allChangedTargeted = testRefactorScopeAware && nonDocCandidatePaths.every(isTargetedTestFile);
  const shouldExcludeTest = (rel: string): boolean => {
    if (params.includeTests === true) return false;
    if (testRefactorScopeAware) return isTestFilePath(rel, paths) && !isTargetedTestFile(rel);
    return isTestFilePath(rel, paths);
  };

  const omittedTestCount = new Set(
    candidatePaths.filter((rel) => shouldExcludeTest(rel)),
  ).size;
  const filterAndSortDiffChunks = (rawChunks: readonly string[]): { chunks: string[]; text: string } => {
    const chunks = rawChunks.filter((chunk) => {
      const chunkPaths = parseDiffChunkPaths(chunk).filter((p) => p !== '/dev/null');
      if (chunkPaths.length === 0) return true;
      return !chunkPaths.every((p) => isExcluded(p) || shouldExcludeTest(p));
    });
    chunks.sort((a, b) => {
      const pa = extractDiffChunkPrimaryPath(a), pb = extractDiffChunkPrimaryPath(b);
      return fileAuditPriority(pa, paths) - fileAuditPriority(pb, paths) || pa.localeCompare(pb);
    });
    return { chunks, text: chunks.map((c) => (c.endsWith('\n') ? c : `${c}\n`)).join('') };
  };

  const isZeroContext = params.zeroContext === true;
  const ontologyBlock = isZeroContext ? '' : (params.ontologyPromptBlock?.trim() || '');
  const minBlockingSeverity = params.minBlockingSeverity ?? 4;
  const maxOmitted = Math.max(0, minBlockingSeverity - 1);
  const systemInstructions = isZeroContext
    ? [
        'You are an independent zero-context free-form software quality reviewer.',
        'Inspect ONLY the delivered artifact and stated task purpose below with fresh eyes—evaluate real-world correctness, usability, conceptual integrity, maintainability, edge cases, and security freely without relying on prior ontology/process history.',
        'Do NOT call search_web, run_command, or any external/repository tools; evaluate strictly from the specification, diff, and files provided in this prompt (read only explicitly staged visual reference files if listed below).',
        `Score findings 1..5 (ONLY Levels ${minBlockingSeverity}..5 block acceptance):`,
        '  5 (Fatal): reachable data loss, security flaw, broken core contract, or severe rot warranting CANCEL.',
        '  4 (Major): concrete reproducible bug, explicit spec/AC violation, or race/corruption.',
        '  3 (Moderate, non-blocking): edge-case hardening or partial test/refactor that preserves spec behavior.',
        '  2 (Minor, non-blocking): cleanup or defensive polish.',
        '  1 (Trivial, non-blocking): naming, style, or speculative nitpicks.',
        formatAuditDiffScopeRules(minBlockingSeverity),
        maxOmitted > 0
          ? `OMIT all findings scored below ${minBlockingSeverity} (Levels 1..${maxOmitted}) from \`findings\`. If no findings remain, return \`findings: []\` and \`recommendation: "APPROVE"\`.`
          : 'Return `findings: []` and `recommendation: "APPROVE"` when no blocking finding exists.',
        `Recommend FIX, SIMPLIFY, or CANCEL ONLY with a severity >= ${minBlockingSeverity} finding.`,
        'discardRationale: "" unless CANCEL. Rate conceptualIntegrityScore 1..10.',
      ]
    : [
        'You are an independent Clean-Room Software Architecture & Correctness Auditor.',
        'Do NOT call search_web, run_command, or any external/repository tools; evaluate strictly from the specification, diff, and files provided in this prompt (read only explicitly staged visual reference files if listed below).',
        'Evaluate strictly against the Specification Acceptance Criteria, bound Workspace Ontology [blocking] rules, and active Coordinator rulings. Any finding explicitly marked `[WAIVED: ...]` in Active Product Rulings MUST NOT be re-raised as a blocking finding. Do NOT invent ad-hoc style critiques, personal preferences, or speculative hardening outside those explicit criteria.',
        `Score findings 1..5 (ONLY Levels ${minBlockingSeverity}..5 block acceptance):`,
        '  5 (Fatal): reachable data loss, security flaw, broken core contract, or severe rot warranting CANCEL.',
        '  4 (Major): concrete reproducible bug, explicit spec/AC violation, or race/corruption.',
        '  3 (Moderate, non-blocking): edge-case hardening or partial test/refactor that preserves spec behavior.',
        '  2 (Minor, non-blocking): cleanup or defensive polish.',
        '  1 (Trivial, non-blocking): naming, style, or speculative nitpicks.',
        formatAuditDiffScopeRules(minBlockingSeverity),
        maxOmitted > 0
          ? `OMIT all findings scored below ${minBlockingSeverity} (Levels 1..${maxOmitted}) from \`findings\`. If no findings remain, return \`findings: []\` and \`recommendation: "APPROVE"\`.`
          : 'Return `findings: []` and `recommendation: "APPROVE"` when no blocking finding exists.',
        `Recommend FIX, SIMPLIFY, or CANCEL ONLY with a severity >= ${minBlockingSeverity} finding.`,
        'discardRationale: "" unless CANCEL. Rate conceptualIntegrityScore 1..10.',
      ];
  if (ontologyBlock) {
    systemInstructions.push(formatAuditOntologyVerdictRules(minBlockingSeverity));
  }
  const evalBaselineBlock = isZeroContext ? '' : (params.evaluationBaselineMarkdown?.trim() || '');
  if (evalBaselineBlock) {
    systemInstructions.push(
      '2-Axis Evaluation Protocol:',
      '- Axis 1 (`findings`): Scope-local requirement conformance and L4-L5 code defects for the implementer (A). Never ask A to change another domain or override requirements.',
      '- Axis 2 (`productAlerts`): Product-level contradictions across related WorkOrders, domain public-contract gaps, product-invariant violations, or integrity anomalies that require Orchestrator (O) ruling. NEVER include raw file paths, line numbers, code snippets, or stack traces inside `productAlerts` fields.',
    );
  }
  const sections: string[] = [
    systemInstructions.join('\n'),
  ];
  if (ontologyBlock) {
    sections.push(formatAuditOntologyCriteriaSection(ontologyBlock, minBlockingSeverity));
  }
  sections.push(`## Specification (${params.specRelPath})\n\n${specContent}`);
  if (evalBaselineBlock) {
    sections.push(evalBaselineBlock);
  }
  if (testRefactorScopeAware) {
    sections.push('Note: This task modifies targeted test file(s) only; targeted test diff(s) are included in the Clean-Room Audit bundle for direct evaluation against the specification.');
  }
  if (omittedTestCount > 0) {
    sections.push(`Note: ${omittedTestCount} changed test file(s) omitted by default to prevent confirmation bias; evaluate production code directly against the specification.`);
  }

  return {
    paths,
    specContent,
    isExcluded,
    changed,
    loadDiffChunksForContext,
    allRawDiffChunks,
    nonDocCandidatePaths,
    authorizedActions,
    testRefactorScopeAware,
    allChangedTargeted,
    shouldExcludeTest,
    omittedTestCount,
    filterAndSortDiffChunks,
    isZeroContext,
    ontologyBlock,
    minBlockingSeverity,
    evalBaselineBlock,
    systemInstructions,
    sections,
  };
}

/** Builds a prioritized Clean-Room Audit bundle from `git diff -M70% -U6` and changed source files, reporting truncation. */
export async function buildAuditBundle(params: AuditBundleParams): Promise<AuditBundleResult> {
  const ctx = await prepareAuditContext(params);
  const {
    paths,
    isExcluded,
    changed,
    loadDiffChunksForContext,
    allRawDiffChunks,
    nonDocCandidatePaths,
    authorizedActions,
    testRefactorScopeAware,
    allChangedTargeted,
    shouldExcludeTest,
    filterAndSortDiffChunks,
    isZeroContext,
    sections,
  } = ctx;
  let diffContextLines = 6;
  let { chunks: diffChunks, text: diffText } = filterAndSortDiffChunks(allRawDiffChunks);
  const unlimited = params.maxBundleBytes <= 0;



  const addedRaw = await runGit(params.worktreePath, ['diff', '--name-only', '--diff-filter=A', '-M70%', `${params.baseCommitSha}..HEAD`]);
  const addedSet = new Set(addedRaw.split(/\r?\n/).map((l) => l.trim().replace(/\\/g, '/')).filter(Boolean));
  const diffBudget = unlimited ? Number.POSITIVE_INFINITY : Math.floor(params.maxBundleBytes * 0.65);
  let diffBuf = Buffer.from(diffText, 'utf8');
  let diffOverBudget = unlimited ? false : diffBuf.byteLength > diffBudget;
  let fullDiffSection = `## Candidate Diff (git diff -M70% -U${diffContextLines})\n\`\`\`diff\n${diffText}\n\`\`\``;
  let wouldFitFullDiff = unlimited
    ? true
    : Buffer.byteLength(sections.join('\n\n'), 'utf8') + Buffer.byteLength(fullDiffSection, 'utf8') + 2 <= params.maxBundleBytes;

  if (!unlimited && !wouldFitFullDiff && diffChunks.length > 0) {
    const headerBytes = Buffer.byteLength(sections.join('\n\n'), 'utf8');
    for (const ctx of [2, 1, 0]) {
      const candidateRaw = await loadDiffChunksForContext(ctx);
      const candidate = filterAndSortDiffChunks(candidateRaw);
      const candidateSection = `## Candidate Diff (git diff -M70% -U${ctx})\n\`\`\`diff\n${candidate.text}\n\`\`\``;
      if (headerBytes + Buffer.byteLength(candidateSection, 'utf8') + 2 <= params.maxBundleBytes) {
        diffContextLines = ctx;
        diffChunks = candidate.chunks;
        diffText = candidate.text;
        diffBuf = Buffer.from(diffText, 'utf8');
        diffOverBudget = diffBuf.byteLength > diffBudget;
        fullDiffSection = candidateSection;
        wouldFitFullDiff = true;
        break;
      }
    }
  }

  if (testRefactorScopeAware && !wouldFitFullDiff) {
    const includedTargets = nonDocCandidatePaths.filter((rel) => !shouldExcludeTest(rel));
    const untargetedExcluded = nonDocCandidatePaths.filter((rel) => shouldExcludeTest(rel));
    const summaryInputs: Array<{ relPath: string; beforeText?: string; afterText?: string }> = [];
    let allTargetedSummarized = includedTargets.length > 0;
    for (const rel of includedTargets) {
      if (!TS_JS_AST_EXT_RE.test(rel)) {
        allTargetedSummarized = false;
        continue;
      }
      try {
        const safeRel = assertSafeRelPath(rel);
        const abs = path.join(normalizeWinPath(params.worktreePath), safeRel);
        let afterText: string | undefined;
        if (fs.existsSync(abs)) {
          const st = fs.statSync(abs);
          if (st.isDirectory() || isBinaryFile(abs)) {
            allTargetedSummarized = false;
            continue;
          }
          afterText = fs.readFileSync(abs, 'utf8');
        }
        const beforeText = await runGitRaw(params.worktreePath, ['show', `${params.baseCommitSha}:${safeRel}`]).catch(() => undefined);
        if (beforeText === undefined && afterText === undefined) {
          allTargetedSummarized = false;
          continue;
        }
        summaryInputs.push({
          relPath: safeRel,
          ...(beforeText !== undefined ? { beforeText } : {}),
          ...(afterText !== undefined ? { afterText } : {}),
        });
      } catch {
        allTargetedSummarized = false;
      }
    }

    const intents = [...new Set(authorizedActions.map((a) => `(${a.intent})`))].join(', ') || 'test-only target scope';
    const omittedList = [...new Set([...includedTargets, ...untargetedExcluded])];
    const omissionNotice = [
      '## Scope-Aware Test Refactoring Omission Notice',
      `Raw unified diff (${diffBuf.byteLength} bytes) exceeded the audit bundle budget (${diffBudget} bytes diff cap / ${params.maxBundleBytes} bytes total) for authorized test-refactoring spec (${intents}).`,
      `Full raw diff was truncated; targeted test files covered by AST structural summaries below: ${summaryInputs.length}/${includedTargets.length} file(s).`,
      ...(untargetedExcluded.length > 0 ? [`Excluded untargeted test file(s): ${untargetedExcluded.join(', ')}.`] : []),
      'Truncated raw diff content is explicitly noted above and never silently concealed.',
    ].join('\n');

    const baseBytes = Buffer.byteLength(sections.join('\n\n'), 'utf8');
    const noticeBytes = Buffer.byteLength(omissionNotice, 'utf8') + 2;
    let summarySection = '## AST Structural Summaries (Targeted Test Files)\n\n(no AST-summarizable targeted test files)';
    if (summaryInputs.length > 0) {
      for (const maxBlocks of [40, 12, 0]) {
        const candidate = `## AST Structural Summaries (Targeted Test Files)\n\n${summaryInputs.map((s) => renderFileAstSummary({ ...s, maxBlocks })).join('\n\n')}`;
        summarySection = candidate;
        if (baseBytes + noticeBytes + Buffer.byteLength(candidate, 'utf8') + 2 <= params.maxBundleBytes) break;
      }
    }
    const reservedBytes = noticeBytes + Buffer.byteLength(summarySection, 'utf8') + 2;
    const diffWrapperOverhead = Buffer.byteLength('## Candidate Diff (git diff -M70% -U6)\n```diff\n\n... [truncated]\n```', 'utf8') + 2;
    const availForDiffPrefix = Math.min(diffBudget, params.maxBundleBytes - baseBytes - reservedBytes - diffWrapperOverhead);
    if (diffText.length > 0 && availForDiffPrefix >= 128) {
      const boundedPrefix = `${diffBuf.subarray(0, availForDiffPrefix).toString('utf8').replace(/\uFFFD+$/, '')}\n... [truncated]`;
      appendWithinBudget(sections, `## Candidate Diff (git diff -M70% -U6)\n\`\`\`diff\n${boundedPrefix}\n\`\`\``, params.maxBundleBytes - reservedBytes);
    }

    const noticeAppended = appendWithinBudget(sections, omissionNotice, params.maxBundleBytes);
    const summaryAppended = appendWithinBudget(sections, summarySection, params.maxBundleBytes);

    const recentDiscards = readRecentDiscardSummaries(params.repoRoot, paths.discardsDir, 3);
    if (recentDiscards.length > 0) {
      const notes = recentDiscards.map((d) => `### ${d.label}\n${d.content.slice(0, 1200)}`).join('\n\n');
      appendWithinBudget(sections, `## Prior Discard Lessons\n\n${notes}`, params.maxBundleBytes);
    }

    const astSummaryIncluded = allTargetedSummarized && allChangedTargeted && includedTargets.length > 0 && noticeAppended && summaryAppended;
    return {
      prompt: sections.join('\n\n'),
      truncated: true,
      diffTruncated: true,
      requiredDiffTruncated: true,
      omittedFiles: omittedList,
      testRefactorScopeAware: true,
      astSummaryIncluded,
    };
  }

  const sortedChanged = [...changed].sort((a, b) => fileAuditPriority(a, paths) - fileAuditPriority(b, paths) || a.localeCompare(b));
  const eligibleChanged: Array<{ rel: string; abs: string; st: fs.Stats }> = [];
  for (const rel of sortedChanged) {
    if (rel === params.specRelPath || rel.startsWith(`${paths.trialsDir}/`) || rel === paths.usageLedgerRel || rel === paths.costReportRel || isExcluded(rel) || shouldExcludeTest(rel)) continue;
    const abs = path.join(normalizeWinPath(params.worktreePath), rel);
    if (!fs.existsSync(abs)) continue;
    const st = fs.statSync(abs);
    if (st.isDirectory()) continue;
    eligibleChanged.push({ rel, abs, st });
  }
  const overflowSectionBytes = (files: readonly string[]): number =>
    files.length > 0 ? Buffer.byteLength(`## Overflow Files\n${files.map((f) => `- ${f}`).join('\n')}`, 'utf8') + 2 : 0;

  const baseBytes = Buffer.byteLength(sections.join('\n\n'), 'utf8');
  const diffWrapperOverhead = Buffer.byteLength('## Candidate Diff (git diff -M70% -U6)\n```diff\n\n... [truncated]\n```', 'utf8') + 2;
  const overflowReserve = overflowSectionBytes(eligibleChanged.map((e) => e.rel));
  const remainingForDiff = params.maxBundleBytes - baseBytes - diffWrapperOverhead - overflowReserve;
  const shouldTruncateDiff = !wouldFitFullDiff && diffOverBudget;
  const effectiveDiffBudget = shouldTruncateDiff && remainingForDiff > 0
    ? Math.min(remainingForDiff, Math.max(diffBudget, remainingForDiff))
    : diffBudget;

  const boundedDiff = !shouldTruncateDiff ? diffText : `${diffBuf.subarray(0, effectiveDiffBudget).toString('utf8').replace(/\uFFFD+$/, '')}\n... [truncated]`;
  const diffAppended = appendWithinBudget(sections, `## Candidate Diff (git diff -M70% -U${diffContextLines})\n\`\`\`diff\n${boundedDiff}\n\`\`\``, params.maxBundleBytes);
  const diffTruncated = shouldTruncateDiff || (diffText.length > 0 && !diffAppended);
  const diffComplete = diffAppended && !shouldTruncateDiff;
  const coveredDiffPaths = diffComplete
    ? new Set(diffChunks.flatMap(parseDiffChunkPaths).map((p) => p.replace(/\\/g, '/')))
    : new Set<string>();

  const perFileCap = unlimited ? Number.POSITIVE_INFINITY : Math.min(24_000, Math.floor(params.maxBundleBytes * 0.25));
  const omitted: string[] = [];
  let requiredFileOmitted = false;
  for (let i = 0; i < eligibleChanged.length; i += 1) {
    const { rel, abs, st } = eligibleChanged[i]!;
    const fileMaxBytes = !unlimited && shouldTruncateDiff && diffAppended
      ? params.maxBundleBytes - overflowSectionBytes([...omitted, ...eligibleChanged.slice(i + 1).map((e) => e.rel)])
      : params.maxBundleBytes;
    const binary = isBinaryFile(abs);
    if (binary) {
      if (!appendWithinBudget(sections, `### Changed File: ${rel}\n(binary file omitted, ${st.size} bytes)`, fileMaxBytes)) {
        omitted.push(rel);
        if (!diffComplete || !coveredDiffPaths.has(rel)) requiredFileOmitted = true;
      }
      continue;
    }
    if (diffComplete && addedSet.has(rel)) continue;
    const body = fs.readFileSync(abs, 'utf8');
    const block = !unlimited && diffComplete && !addedSet.has(rel) && Buffer.byteLength(body, 'utf8') > perFileCap
      ? `### Changed File: ${rel}\n(full body omitted; complete -U${diffContextLines} diff included above, ${st.size} bytes)`
      : `### Changed File: ${rel}\n\`\`\`\n${body}\n\`\`\``;
    if (!appendWithinBudget(sections, block, fileMaxBytes)) {
      omitted.push(rel);
      if (!diffComplete || !coveredDiffPaths.has(rel)) requiredFileOmitted = true;
    }
  }
  if (omitted.length > 0) appendWithinBudget(sections, `## Overflow Files\n${omitted.map((f) => `- ${f}`).join('\n')}`, params.maxBundleBytes);

  let optionalTrimmed = false;
  if (!isZeroContext) {
    const recentDiscards = readRecentDiscardSummaries(params.repoRoot, paths.discardsDir, 3);
    if (recentDiscards.length > 0) {
      const notes = recentDiscards.map((d) => `### ${d.label}\n${unlimited ? d.content : d.content.slice(0, 1200)}`).join('\n\n');
      if (!appendWithinBudget(sections, `## Prior Discard Lessons\n\n${notes}`, params.maxBundleBytes)) optionalTrimmed = true;
    }
  }

  const requiredDiffTruncated = diffTruncated || requiredFileOmitted;
  return { prompt: sections.join('\n\n'), truncated: requiredDiffTruncated || omitted.length > 0 || optionalTrimmed, diffTruncated, requiredDiffTruncated, omittedFiles: omitted, testRefactorScopeAware, astSummaryIncluded: false };
}

function domainGroupKey(relPath: string): string {
  const norm = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = norm.split('/').filter(Boolean);
  if (parts.length <= 1) return '(root)';
  if (parts[0]!.toLowerCase() === 'forge' && parts.length >= 3) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0]!;
}

function countDiffAddedRemoved(chunk: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of chunk.split(/\r?\n/)) {
    if (line.startsWith('+') && !line.startsWith('+++ ')) added += 1;
    else if (line.startsWith('-') && !line.startsWith('--- ')) removed += 1;
  }
  return { added, removed };
}

function buildCompactAllFilesStat(chunks: readonly string[], maxBytes = 8_000): string {
  if (chunks.length === 0) return '(no eligible file diffs)';
  const lines: string[] = [];
  let used = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    const rel = extractDiffChunkPrimaryPath(chunks[i]!) || '(unknown)';
    const { added, removed } = countDiffAddedRemoved(chunks[i]!);
    const line = `- ${rel} (+${added}/-${removed})`;
    const reserve = i + 1 < chunks.length ? 48 : 0;
    const cost = Buffer.byteLength(line, 'utf8') + 1;
    if (used + cost + reserve > maxBytes && lines.length > 0) {
      lines.push(`- ... (+${chunks.length - i} more file(s))`);
      break;
    }
    lines.push(line);
    used += cost;
  }
  return lines.join('\n');
}

function normalizeChunkText(text: string): string {
  return text.endsWith('\n') ? text : `${text}\n`;
}

function splitSingleFileChunkToBudget(fileChunk: string, filePath: string, budgetBytes: number): string[] {
  const norm = normalizeChunkText(fileChunk);
  if (Buffer.byteLength(norm, 'utf8') <= budgetBytes) return [norm];

  const hunkSplitIdx = norm.search(/^@@ /m);
  if (hunkSplitIdx === -1) {
    // Header-only oversized chunk (very rare): split by lines.
    const lines = norm.split('\n');
    const out: string[] = [];
    let cur = '';
    for (const line of lines) {
      const piece = `${line}\n`;
      if (cur && Buffer.byteLength(cur, 'utf8') + Buffer.byteLength(piece, 'utf8') > budgetBytes) {
        out.push(cur);
        cur = '';
      }
      cur += piece;
    }
    if (cur) out.push(cur);
    return out;
  }

  const fileHeader = norm.slice(0, hunkSplitIdx);
  const hunks = norm.slice(hunkSplitIdx).split(/(?=^@@ )/m).filter((h) => h.length > 0);
  const rawSegments: string[] = [];

  let current = '';
  for (const hunk of hunks) {
    const candidate = `${current}${hunk}`;
    const headerReserve = Buffer.byteLength(fileHeader, 'utf8') + 96;
    if (current && headerReserve + Buffer.byteLength(candidate, 'utf8') > budgetBytes) {
      rawSegments.push(`${fileHeader}${current}`);
      current = '';
    }
    if (headerReserve + Buffer.byteLength(hunk, 'utf8') <= budgetBytes) {
      current += hunk;
      continue;
    }
    if (current) {
      rawSegments.push(`${fileHeader}${current}`);
      current = '';
    }
    // Single hunk exceeds budget: split cleanly on newline boundaries.
    const nlIdx = hunk.indexOf('\n');
    const hunkHeader = nlIdx === -1 ? hunk : hunk.slice(0, nlIdx + 1);
    const bodyLines = (nlIdx === -1 ? '' : hunk.slice(nlIdx + 1)).split('\n');
    const segPrefix = `${fileHeader}${hunkHeader}`;
    const segPrefixBytes = Buffer.byteLength(segPrefix, 'utf8') + 96;
    let bodyBuf = '';
    for (let li = 0; li < bodyLines.length; li += 1) {
      const line = bodyLines[li]!;
      const isTrailingEmpty = li === bodyLines.length - 1 && line === '';
      if (isTrailingEmpty) continue;
      const lineWithNl = `${line}\n`;
      if (bodyBuf && segPrefixBytes + Buffer.byteLength(bodyBuf, 'utf8') + Buffer.byteLength(lineWithNl, 'utf8') > budgetBytes) {
        rawSegments.push(`${segPrefix}${bodyBuf}`);
        bodyBuf = '';
      }
      bodyBuf += lineWithNl;
    }
    if (bodyBuf) rawSegments.push(`${segPrefix}${bodyBuf}`);
  }
  if (current) rawSegments.push(`${fileHeader}${current}`);

  const total = rawSegments.length;
  return rawSegments.map((seg, idx) => {
    const marker = `# [part ${idx + 1}/${total} of ${filePath}, split to fit budget]\n`;
    const firstNl = seg.indexOf('\n');
    if (firstNl === -1) return `${marker}${seg}`;
    return `${seg.slice(0, firstNl + 1)}${marker}${seg.slice(firstNl + 1)}`;
  });
}

function packDiffSegmentsIntoChunks(
  entries: readonly { rel: string; text: string }[],
  perChunkDiffBudget: number,
): Array<{ files: string[]; text: string; diffBytes: number }> {
  const chunks: Array<{ files: string[]; text: string; diffBytes: number }> = [];
  let curFiles: string[] = [];
  let curText = '';
  let curBytes = 0;

  for (const entry of entries) {
    const entryBytes = Buffer.byteLength(entry.text, 'utf8');
    if (curText && curBytes + entryBytes > perChunkDiffBudget) {
      chunks.push({ files: [...new Set(curFiles)], text: curText, diffBytes: curBytes });
      curFiles = [];
      curText = '';
      curBytes = 0;
    }
    curFiles.push(entry.rel);
    curText += entry.text;
    curBytes += entryBytes;
  }
  if (curText) {
    chunks.push({ files: [...new Set(curFiles)], text: curText, diffBytes: curBytes });
  }
  return chunks;
}

/**
 * Losslessly partitions large multi-file or single-hunk diffs across all languages into
 * non-truncated Clean-Room Audit chunks strictly bounded by `maxBundleBytes`.
 */
export async function buildChunkedAuditBundles(
  params: AuditBundleParams & { maxChunks?: number; minChunkDiffBytes?: number },
): Promise<ChunkedAuditBundleResult> {
  const ctx = await prepareAuditContext(params);
  const maxChunks = Math.max(2, Math.trunc(params.maxChunks ?? MAX_AUDIT_CHUNKS));
  const minChunkDiffBytes = Math.max(1_024, Math.trunc(params.minChunkDiffBytes ?? MIN_CHUNK_DIFF_BYTES));
  const initialFiltered = ctx.filterAndSortDiffChunks(ctx.allRawDiffChunks);
  const allFilesStat = buildCompactAllFilesStat(initialFiltered.chunks);
  const baseSections = [
    ...ctx.sections,
    `## Full Change Overview (${initialFiltered.chunks.length} eligible file(s))\n${allFilesStat}`,
  ];

  if (params.maxBundleBytes <= 0) {
    return {
      chunked: false,
      reason: 'Chunked audit requires a positive maxBundleBytes ceiling.',
      chunks: [],
      diffContextLines: 0,
      allFilesStat,
      allCoveredFiles: [],
      requiredDiffTruncated: true,
      testRefactorScopeAware: ctx.testRefactorScopeAware,
      synthesisBaseSections: baseSections,
    };
  }

  const baseBytes = Buffer.byteLength(baseSections.join('\n\n'), 'utf8');
  const perChunkDiffBudget = params.maxBundleBytes - baseBytes - 1_200;
  if (perChunkDiffBudget < minChunkDiffBytes) {
    return {
      chunked: false,
      reason: `Per-chunk diff budget (${Math.max(0, perChunkDiffBudget)} bytes) is below minimum threshold (${minChunkDiffBytes} bytes).`,
      chunks: [],
      diffContextLines: 0,
      allFilesStat,
      allCoveredFiles: [],
      requiredDiffTruncated: true,
      testRefactorScopeAware: ctx.testRefactorScopeAware,
      synthesisBaseSections: baseSections,
    };
  }

  let chosenCtx = 0;
  let chosenPacked: Array<{ files: string[]; text: string; diffBytes: number }> | null = null;
  for (const diffCtx of [2, 1, 0]) {
    const raw = await ctx.loadDiffChunksForContext(diffCtx);
    const filtered = ctx.filterAndSortDiffChunks(raw);
    if (filtered.chunks.length === 0) continue;
    const grouped = [...filtered.chunks].sort((a, b) => {
      const pa = extractDiffChunkPrimaryPath(a);
      const pb = extractDiffChunkPrimaryPath(b);
      const ga = domainGroupKey(pa);
      const gb = domainGroupKey(pb);
      if (ga !== gb) return ga.localeCompare(gb);
      const prio = fileAuditPriority(pa, ctx.paths) - fileAuditPriority(pb, ctx.paths);
      if (prio !== 0) return prio;
      return pa.localeCompare(pb);
    });

    const segments: Array<{ rel: string; text: string }> = [];
    for (const chunk of grouped) {
      const rel = extractDiffChunkPrimaryPath(chunk) || '(unknown)';
      for (const seg of splitSingleFileChunkToBudget(chunk, rel, perChunkDiffBudget)) {
        segments.push({ rel, text: seg });
      }
    }
    const packed = packDiffSegmentsIntoChunks(segments, perChunkDiffBudget);
    if (packed.length >= 1 && packed.length <= maxChunks) {
      chosenCtx = diffCtx;
      chosenPacked = packed;
      break;
    }
  }

  if (!chosenPacked || chosenPacked.length === 0) {
    return {
      chunked: false,
      reason: `Diff cannot fit within maxChunks=${maxChunks} even at -U0 without truncation.`,
      chunks: [],
      diffContextLines: 0,
      allFilesStat,
      allCoveredFiles: [],
      requiredDiffTruncated: true,
      testRefactorScopeAware: ctx.testRefactorScopeAware,
      synthesisBaseSections: baseSections,
    };
  }

  const total = chosenPacked.length;
  const allCoveredFiles: string[] = [];
  const seenFiles = new Set<string>();
  const chunks: AuditChunkSpec[] = [];
  for (let i = 0; i < total; i += 1) {
    const entry = chosenPacked[i]!;
    for (const f of entry.files) {
      if (!seenFiles.has(f)) {
        seenFiles.add(f);
        allCoveredFiles.push(f);
      }
    }
    const fileListText = entry.files.length <= 20
      ? entry.files.map((f) => `- ${f}`).join('\n')
      : [...entry.files.slice(0, 20).map((f) => `- ${f}`), `- ... (+${entry.files.length - 20} more file(s))`].join('\n');
    const scopeBanner = [
      `## Chunked Audit Scope (Chunk ${i + 1}/${total})`,
      'This large change set is partitioned losslessly across multiple non-truncated chunks.',
      'Audit the exact diff below thoroughly; sibling files listed in `Full Change Overview` are audited in sibling chunks and reconciled in a final cross-chunk synthesis pass.',
      'Do NOT penalize or fail this chunk merely because sibling files appear in `Full Change Overview` outside this chunk.',
      'Files in this chunk:',
      fileListText,
    ].join('\n');
    const diffSection = `## Candidate Diff (Chunk ${i + 1}/${total}, git diff -M70% -U${chosenCtx})\n\`\`\`diff\n${entry.text}\n\`\`\``;
    const prompt = [...baseSections, scopeBanner, diffSection].join('\n\n');
    if (Buffer.byteLength(prompt, 'utf8') > params.maxBundleBytes) {
      return {
        chunked: false,
        reason: `Chunk ${i + 1}/${total} exceeded maxBundleBytes (${params.maxBundleBytes}).`,
        chunks: [],
        diffContextLines: chosenCtx,
        allFilesStat,
        allCoveredFiles: [],
        requiredDiffTruncated: true,
        testRefactorScopeAware: ctx.testRefactorScopeAware,
        synthesisBaseSections: baseSections,
      };
    }
    chunks.push({
      index: i + 1,
      total,
      files: entry.files,
      prompt,
      diffBytes: entry.diffBytes,
    });
  }

  return {
    chunked: true,
    chunks,
    diffContextLines: chosenCtx,
    allFilesStat,
    allCoveredFiles,
    requiredDiffTruncated: false,
    testRefactorScopeAware: ctx.testRefactorScopeAware,
    synthesisBaseSections: baseSections,
  };
}

/** Builds a bounded cross-chunk synthesis prompt reconciling findings from all Map audit chunks, flagging truncation explicitly. */
export function buildChunkedAuditSynthesisPromptChecked(params: {
  baseSections: readonly string[];
  chunkReports: readonly { index: number; total: number; files: readonly string[]; audit: AuditModelOutput }[];
  maxBundleBytes: number;
  minBlockingSeverity?: SeverityLevel;
  zeroContext?: boolean;
}): { prompt: string; truncated: boolean } {
  const minBlockingSeverity = params.minBlockingSeverity ?? 4;
  const maxOmitted = Math.max(0, minBlockingSeverity - 1);
  const synthesisInstructions = [
    params.zeroContext
      ? 'You are performing the final cross-chunk synthesis pass of an independent zero-context software quality review.'
      : 'You are performing the final cross-chunk synthesis pass of an independent Clean-Room Software Architecture & Correctness Audit.',
    'Every changed file diff was fully audited in the non-truncated chunks summarized below.',
    'Your job is to verify cross-chunk contract consistency, contradictory changes across chunks, missing cross-file updates, and overall conceptual integrity.',
    'Do NOT drop, downgrade, or contradict concrete blocking findings reported by individual chunks; add any cross-chunk defects you identify.',
    'Do NOT call search_web, run_command, or any external/repository tools; evaluate strictly from the specification, overview, and chunk reports below.',
    `Score findings 1..5 (ONLY Levels ${minBlockingSeverity}..5 block acceptance).`,
    maxOmitted > 0
      ? `OMIT all findings scored below ${minBlockingSeverity} (Levels 1..${maxOmitted}) from \`findings\`. If no blocking findings exist across any chunk or cross-chunk checks, return \`findings: []\` and \`recommendation: "APPROVE"\`.`
      : 'Return `findings: []` and `recommendation: "APPROVE"` when no blocking finding exists.',
    `Recommend FIX, SIMPLIFY, or CANCEL ONLY with a severity >= ${minBlockingSeverity} finding. discardRationale: "" unless CANCEL. Rate conceptualIntegrityScore 1..10.`,
  ].join('\n');

  const prefixSections = params.baseSections.length > 0
    ? [synthesisInstructions, ...params.baseSections.slice(1)]
    : [synthesisInstructions];
  const overviewSection = params.baseSections.slice(1).find((s) => s.startsWith('## Full Change Overview'));

  const renderReports = (maxSummaryChars: number, maxFilesListed: number, maxFindingChars: number): string => {
    const maxAlertChars = Math.max(120, Math.min(260, maxFindingChars));
    const blocks: string[] = [`## Chunk Audit Reports (${params.chunkReports.length} chunks)`];
    for (const r of params.chunkReports) {
      const filesPreview = r.files.length <= maxFilesListed
        ? r.files.join(', ')
        : `${r.files.slice(0, maxFilesListed).join(', ')} (+${r.files.length - maxFilesListed} more)`;
      const summary = r.audit.summary.length <= maxSummaryChars
        ? r.audit.summary
        : `${r.audit.summary.slice(0, Math.max(0, maxSummaryChars - 1))}…`;
      const lines = [
        `### Chunk ${r.index}/${r.total} — ${r.audit.recommendation} (${r.audit.conceptualIntegrityScore}/10)`,
        `- Files: ${filesPreview || '(none)'}`,
        `- Summary: ${summary}`,
      ];
      if (r.audit.findings.length > 0) {
        lines.push('- Findings:');
        for (const f of r.audit.findings) {
          lines.push(`  - [L${f.severity}] (${f.category}) ${f.filePath}: ${f.summary.replace(/\s+/g, ' ').slice(0, maxFindingChars)}`);
        }
      }
      if (r.audit.productAlerts && r.audit.productAlerts.length > 0) {
        lines.push('- Product Alerts:');
        for (const pa of r.audit.productAlerts) {
          lines.push(`  - (${pa.category}) ${pa.productImpactSummary.replace(/\s+/g, ' ').slice(0, maxAlertChars)}`);
        }
      }
      blocks.push(lines.join('\n'));
    }
    return blocks.join('\n\n');
  };

  for (const [maxSummary, maxFiles, maxFinding] of [[800, 12, 400], [400, 6, 300], [200, 3, 240], [120, 1, 180], [80, 1, 140]] as const) {
    const prompt = [...prefixSections, renderReports(maxSummary, maxFiles, maxFinding)].join('\n\n');
    if (params.maxBundleBytes <= 0 || Buffer.byteLength(prompt, 'utf8') <= params.maxBundleBytes) {
      return { prompt, truncated: false };
    }
  }
  const tightReports = renderReports(80, 1, 140);
  if (overviewSection) {
    const compactWithOverview = [synthesisInstructions, overviewSection, tightReports].join('\n\n');
    if (Buffer.byteLength(compactWithOverview, 'utf8') <= params.maxBundleBytes) {
      return { prompt: compactWithOverview, truncated: false };
    }
  }
  const compactMinimal = [synthesisInstructions, tightReports].join('\n\n');
  if (Buffer.byteLength(compactMinimal, 'utf8') <= params.maxBundleBytes) {
    return { prompt: compactMinimal, truncated: false };
  }
  const sliced = Buffer.from(compactMinimal, 'utf8').subarray(0, params.maxBundleBytes).toString('utf8').replace(/\uFFFD+$/, '');
  return { prompt: sliced, truncated: true };
}

/** Builds a bounded cross-chunk synthesis prompt reconciling findings from all Map audit chunks. */
export function buildChunkedAuditSynthesisPrompt(params: {
  baseSections: readonly string[];
  chunkReports: readonly { index: number; total: number; files: readonly string[]; audit: AuditModelOutput }[];
  maxBundleBytes: number;
  minBlockingSeverity?: SeverityLevel;
  zeroContext?: boolean;
}): string {
  return buildChunkedAuditSynthesisPromptChecked(params).prompt;
}
