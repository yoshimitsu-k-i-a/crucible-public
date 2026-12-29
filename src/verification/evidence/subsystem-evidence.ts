import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { URL } from 'node:url';
import { parseSpecForPlan } from '../../intelligence/indexing/code-index-spec.js';
import {
  assertSafeRelPath, assertSafeSlug, DEFAULT_CONFIG, globToRegExp, isGovernanceRelPath,
  isPlainObject, loadConfig, normalizeWinPath, resolveProjectPaths, resolveSpecRelPath, SAFE_SLUG_PATTERN,
  type ResolvedProjectPaths,
} from '../../config.js';
import { classifyE2eEvidenceKind, getE2eEvidenceDirRelPath, readE2eResultRecord } from './e2e-runner.js';
import { auditOntologyCatalog, doesPathOrGlobMatchGlob, loadOntologyCatalog, resolveOntologyConfig } from '../../governance/ontology/ontology-catalog.js';
import type {
  CrucibleConfig, E2eStoredResultRecord, OntologyAuditResult, OntologyDocument,
  SubsystemBoardEntry, SubsystemCodeChangeInfo, SubsystemEvidenceMediaItem,
  SubsystemEvidenceRecord, SubsystemFreshness, SubsystemHealth,
  SubsystemOntologyDomainSummary, SubsystemsBoardSnapshot, SubsystemSource, SubsystemVerdict,
  VerifyEvidenceReceipt,
} from '../../types.js';

export const SUBSYSTEM_VISUAL_MEDIA_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.mp4', '.webm', '.mov']);
const MAX_COMMITS_DEFAULT = 300;
const MAX_EVIDENCE_DEFAULT = 10;
const MAX_WORKSPACE_EVIDENCE_FILES = 24;
const COMMIT_MARKER = '__CRUCIBLE_COMMIT__';
const HEALTH_ORDER: Record<SubsystemHealth, number> = { failing: 0, stale: 1, missing: 2, healthy: 3 };

export class SubsystemMediaError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'SubsystemMediaError';
  }
}

export interface ResolvedSubsystemDefinition {
  id: string;
  label: string;
  source: SubsystemSource;
  globs: string[];
  evidenceGlobs: string[];
  verifyCommand?: string;
  ontologyDomains: OntologyDocument[];
}

interface ParsedGitCommit {
  sha: string;
  shortSha: string;
  timestamp: string;
  timestampMs: number;
  subject: string;
  files: string[];
}

interface WorkspaceEvidenceCandidate {
  relPath: string;
  bytes: number;
  mtimeMs: number;
}

const cmpPath = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
const normRel = (p: string): string => p.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
const compileGlob = (glob: string): RegExp => {
  const re = globToRegExp(glob);
  return process.platform === 'win32' ? new RegExp(re.source, 'i') : re;
};
const safeLoadCfg = (root: string): CrucibleConfig => { try { return loadConfig(root); } catch { return DEFAULT_CONFIG; } };
const dedupe = (items: readonly string[]): string[] => [...new Set(items.filter(Boolean))];
const targetsRuntime = (globs: readonly string[]): boolean =>
  globs.some((g) => {
    const l = normRel(g).toLowerCase();
    return l === '.crucible-runtime' || l.startsWith('.crucible-runtime/');
  });

function safeLoadOntDocs(root: string, cfg: CrucibleConfig): OntologyDocument[] {
  try { return loadOntologyCatalog({ repoRoot: root, ...(cfg.rules ? { config: cfg.rules } : {}) }); }
  catch { return []; }
}

function toDomainSummary(doc: OntologyDocument): SubsystemOntologyDomainSummary {
  return {
    id: doc.id, title: doc.title, status: doc.status, filePath: doc.filePath,
    conceptCount: doc.concepts.length, invariantCount: doc.invariants.length,
    blockingInvariantCount: doc.invariants.filter((i) => i.blocking).length,
    checkCount: doc.checks.length, metricCount: doc.metricTargets.length, playbookCount: doc.playbook.length,
  };
}

/** Resolves subsystem definitions from config, active ontology domains, and cost.artifacts. */
export function resolveSubsystemDefinitions(
  repoRoot: string,
  config?: CrucibleConfig,
  ontologyDocs?: readonly OntologyDocument[],
): ResolvedSubsystemDefinition[] {
  const root = normalizeWinPath(repoRoot);
  const cfg = config ?? safeLoadCfg(root);
  const activeDocs = (ontologyDocs ?? safeLoadOntDocs(root, cfg)).filter((d) => d.status === 'active');
  const activeById = new Map(activeDocs.map((d) => [d.id, d]));

  if (cfg.subsystems?.length) {
    const boundIds = new Set<string>();
    const defs: ResolvedSubsystemDefinition[] = cfg.subsystems.map((sub) => {
      const bound: OntologyDocument[] = [];
      const seenBound = new Set<string>();
      const pushDoc = (doc: OntologyDocument): void => {
        if (seenBound.has(doc.id)) return;
        seenBound.add(doc.id);
        boundIds.add(doc.id);
        bound.push(doc);
      };
      for (const domId of sub.ontologyDomains ?? []) {
        const doc = activeById.get(domId);
        if (doc) pushDoc(doc);
      }
      for (const doc of activeDocs) {
        if (doc.appliesTo.some((a) => sub.globs.some((g) => doesPathOrGlobMatchGlob(g, a) || doesPathOrGlobMatchGlob(a, g)))) {
          pushDoc(doc);
        }
      }
      return {
        id: sub.id,
        label: sub.label ?? sub.id,
        source: 'config',
        globs: dedupe(sub.globs.map(normRel)),
        evidenceGlobs: dedupe((sub.evidenceGlobs ?? []).map(normRel)),
        ...(sub.verifyCommand !== undefined ? { verifyCommand: sub.verifyCommand } : {}),
        ontologyDomains: bound,
      };
    });
    for (const doc of activeDocs) {
      if (doc.appliesTo.length === 0 || boundIds.has(doc.id)) continue;
      defs.push({
        id: doc.id, label: doc.title, source: 'ontology', globs: dedupe(doc.appliesTo.map(normRel)),
        evidenceGlobs: [], ontologyDomains: [doc],
      });
    }
    return defs;
  }

  const merged = new Map<string, { id: string; label: string; source: SubsystemSource; globs: string[] }>();
  for (const doc of activeDocs) {
    if (doc.appliesTo.length === 0) continue;
    merged.set(doc.id, { id: doc.id, label: doc.title, source: 'ontology', globs: dedupe(doc.appliesTo.map(normRel)) });
  }
  for (const art of cfg.cost?.artifacts ?? []) {
    const existing = merged.get(art.id);
    if (existing) {
      existing.globs = dedupe([...existing.globs, ...art.globs.map(normRel)]);
    } else {
      merged.set(art.id, { id: art.id, label: art.label ?? art.id, source: 'cost-artifact', globs: dedupe(art.globs.map(normRel)) });
    }
  }
  return [...merged.values()].map((entry) => {
    const bound = activeDocs.filter((doc) =>
      doc.id === entry.id || doc.appliesTo.some((a) => entry.globs.some((g) => doesPathOrGlobMatchGlob(g, a) || doesPathOrGlobMatchGlob(a, g))),
    );
    return {
      ...entry,
      evidenceGlobs: [],
      ontologyDomains: bound,
    };
  });
}

function runGitBuf(root: string, args: string[], maxBuffer = 8 * 1024 * 1024): Buffer | null {
  try {
    return execFileSync('git', ['-C', root, '-c', 'core.quotepath=false', ...args], {
      encoding: 'buffer', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, maxBuffer,
    });
  } catch { return null; }
}

function inspectGitState(root: string, maxCommits: number): {
  headSha: string | null; trackedFiles: string[] | null; dirtyPaths: string[]; commits: ParsedGitCommit[];
} {
  if (!fs.existsSync(path.join(root, '.git'))) {
    return { headSha: null, trackedFiles: null, dirtyPaths: [], commits: [] };
  }
  const headBuf = runGitBuf(root, ['rev-parse', 'HEAD']);
  const headSha = headBuf ? headBuf.toString('utf8').trim() || null : null;

  const lsBuf = runGitBuf(root, ['ls-files', '-z']);
  const trackedFiles = lsBuf
    ? lsBuf.toString('utf8').split('\0').map(normRel).filter(Boolean)
    : null;

  const dirtyPaths: string[] = [];
  const statusBuf = runGitBuf(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (statusBuf) {
    const tokens = statusBuf.toString('utf8').split('\0');
    for (let i = 0; i < tokens.length; i += 1) {
      const entry = tokens[i]!;
      if (entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      const fp = normRel(entry.slice(3));
      if (fp) dirtyPaths.push(fp);
      if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
        const orig = tokens[i + 1];
        if (orig) dirtyPaths.push(normRel(orig));
        i += 1;
      }
    }
  }

  const commits: ParsedGitCommit[] = [];
  if (headSha && maxCommits > 0) {
    const logBuf = runGitBuf(root, ['log', '-n', String(maxCommits), '--no-renames', '--name-only', `--format=${COMMIT_MARKER}%x1f%H%x1f%cI%x1f%s`], 16 * 1024 * 1024);
    if (logBuf) {
      let current: ParsedGitCommit | null = null;
      for (const rawLine of logBuf.toString('utf8').split(/\r?\n/)) {
        if (rawLine.startsWith(`${COMMIT_MARKER}\x1f`)) {
          const [, sha = '', ts = '', ...subjParts] = rawLine.split('\x1f');
          const subject = subjParts.join('\x1f');
          const ms = Date.parse(ts);
          current = { sha: sha.trim(), shortSha: sha.trim().slice(0, 7), timestamp: ts.trim(), timestampMs: Number.isFinite(ms) ? ms : 0, subject, files: [] };
          commits.push(current);
        } else if (current) {
          const fp = normRel(rawLine);
          if (fp) current.files.push(fp);
        }
      }
    }
  }
  return { headSha, trackedFiles, dirtyPaths: dedupe(dirtyPaths).sort(), commits };
}

function isMediaFileAvailableUnder(rootAbs: string, relPathRaw: string): boolean {
  let safeRel: string;
  try { safeRel = assertSafeRelPath(relPathRaw, 'media path'); } catch { return false; }
  if (!SUBSYSTEM_VISUAL_MEDIA_EXTS.has(path.posix.extname(safeRel.toLowerCase()))) return false;
  const target = path.resolve(rootAbs, ...safeRel.split('/'));
  if (!cmpPath(target).startsWith(cmpPath(path.resolve(rootAbs)) + path.sep)) return false;
  try {
    if (fs.lstatSync(rootAbs).isSymbolicLink() || !fs.lstatSync(rootAbs).isDirectory()) return false;
    if (fs.lstatSync(target).isSymbolicLink()) return false;
    const rootReal = fs.realpathSync(rootAbs), targetReal = fs.realpathSync(target);
    return cmpPath(targetReal).startsWith(cmpPath(rootReal) + path.sep) && fs.statSync(targetReal).isFile();
  } catch { return false; }
}

function readTrialCommitSha(root: string, trialsDir: string, slug: string): string | null {
  try {
    const abs = path.join(root, trialsDir, `${assertSafeSlug(slug)}.json`);
    if (!fs.existsSync(abs)) return null;
    const parsed: unknown = JSON.parse(fs.readFileSync(abs, 'utf8'));
    if (!isPlainObject(parsed)) return null;
    const merged = typeof parsed['mergedCommitSha'] === 'string' ? parsed['mergedCommitSha'].trim() : '';
    if (merged) return merged;
    const cand = typeof parsed['candidateCommitSha'] === 'string' ? parsed['candidateCommitSha'].trim() : '';
    return cand || null;
  } catch { return null; }
}

function scanWorkspaceEvidenceFiles(root: string, includeRuntime: boolean): WorkspaceEvidenceCandidate[] {
  const out: WorkspaceEvidenceCandidate[] = [];
  const walk = (absDir: string, relDir: string): void => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const lower = ent.name.toLowerCase();
      if (ent.isDirectory()) {
        if (lower === '.git' || lower === 'node_modules') continue;
        if (lower === '.crucible-runtime' && !relDir && !includeRuntime) continue;
        walk(path.join(absDir, ent.name), relDir ? `${relDir}/${ent.name}` : ent.name);
      } else if (ent.isFile()) {
        const relPath = relDir ? `${relDir}/${ent.name}` : ent.name;
        try {
          const st = fs.lstatSync(path.join(absDir, ent.name));
          if (!st.isSymbolicLink() && st.isFile()) out.push({ relPath, bytes: st.size, mtimeMs: st.mtimeMs });
        } catch { /* skip unreadable */ }
      }
    }
  };
  walk(root, '');
  return out.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
}

function loadAllE2eResults(root: string): E2eStoredResultRecord[] {
  const dir = path.join(root, '.crucible-runtime', 'e2e');
  let entries: fs.Dirent[];
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return [];
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch { return []; }
  const out: E2eStoredResultRecord[] = [];
  for (const ent of entries) {
    if (ent.isSymbolicLink() || !ent.isFile() || !ent.name.endsWith('-result.json')) continue;
    const slug = ent.name.slice(0, -'-result.json'.length);
    if (!SAFE_SLUG_PATTERN.test(slug)) continue;
    const rec = readE2eResultRecord(root, slug);
    if (rec) out.push(rec);
  }
  return out;
}

function parseVerifySteps(raw: unknown): VerifyEvidenceReceipt['steps'] | null {
  if (!Array.isArray(raw)) return null;
  const steps: VerifyEvidenceReceipt['steps'] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) return null;
    if (typeof item['step'] !== 'string' || !item['step'].trim()) return null;
    if (typeof item['passed'] !== 'boolean') return null;
    if (typeof item['durationMs'] !== 'number' || !Number.isFinite(item['durationMs']) || item['durationMs'] < 0) return null;
    if (item['skipped'] !== undefined && typeof item['skipped'] !== 'boolean') return null;
    steps.push({
      step: item['step'],
      passed: item['passed'],
      durationMs: item['durationMs'],
      ...(item['skipped'] === true ? { skipped: true } : {}),
    });
  }
  return steps;
}

function loadVerifyEvidenceReceipts(root: string): VerifyEvidenceReceipt[] {
  const dir = path.join(root, '.crucible-runtime', 'verify-evidence');
  let entries: fs.Dirent[];
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return [];
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: VerifyEvidenceReceipt[] = [];
  for (const ent of entries) {
    if (ent.isSymbolicLink() || !ent.isFile() || !ent.name.endsWith('.json')) continue;
    const fileSlug = ent.name.slice(0, -'.json'.length);
    if (!SAFE_SLUG_PATTERN.test(fileSlug)) continue;
    const abs = path.join(dir, ent.name);
    try {
      const fst = fs.lstatSync(abs);
      if (fst.isSymbolicLink() || !fst.isFile()) continue;
      const parsed: unknown = JSON.parse(fs.readFileSync(abs, 'utf8'));
      if (!isPlainObject(parsed)) continue;
      if (parsed['schemaVersion'] !== 'crucible-verify-evidence-v1') continue;
      if (parsed['slug'] !== fileSlug) continue;
      if (typeof parsed['timestamp'] !== 'string' || !Number.isFinite(Date.parse(parsed['timestamp']))) continue;
      if (typeof parsed['passed'] !== 'boolean') continue;
      const rawSha = parsed['commitSha'];
      if (rawSha !== null && typeof rawSha !== 'string') continue;
      const commitSha = typeof rawSha === 'string' ? (rawSha.trim() || null) : null;
      if (parsed['accepted'] !== undefined && typeof parsed['accepted'] !== 'boolean') continue;
      if (!Array.isArray(parsed['changedFiles']) || parsed['changedFiles'].some((f) => typeof f !== 'string')) continue;
      const steps = parseVerifySteps(parsed['steps']);
      if (!steps) continue;
      out.push({
        schemaVersion: 'crucible-verify-evidence-v1',
        slug: fileSlug,
        timestamp: parsed['timestamp'],
        commitSha,
        passed: parsed['passed'],
        ...(parsed['accepted'] === true ? { accepted: true } : {}),
        changedFiles: dedupe((parsed['changedFiles'] as string[]).map(normRel)),
        steps,
      });
    } catch {
      /* skip malformed verify receipt */
    }
  }
  return out;
}

function loadTrialFallbackVerifyReceipts(
  root: string,
  trialsDir: string,
  commitsBySha: ReadonlyMap<string, ParsedGitCommit>,
  paths: ResolvedProjectPaths,
): VerifyEvidenceReceipt[] {
  const dir = path.join(root, trialsDir);
  let entries: fs.Dirent[];
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return [];
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: VerifyEvidenceReceipt[] = [];
  for (const ent of entries) {
    if (ent.isSymbolicLink() || !ent.isFile() || !ent.name.endsWith('.json')) continue;
    const fileSlug = ent.name.slice(0, -'.json'.length);
    if (!SAFE_SLUG_PATTERN.test(fileSlug)) continue;
    const abs = path.join(dir, ent.name);
    try {
      const fst = fs.lstatSync(abs);
      if (fst.isSymbolicLink() || !fst.isFile()) continue;
      const parsed: unknown = JSON.parse(fs.readFileSync(abs, 'utf8'));
      if (!isPlainObject(parsed)) continue;
      if (parsed['deterministicPassed'] !== true) continue;
      const rawSlug = typeof parsed['slug'] === 'string' ? parsed['slug'].trim() : fileSlug;
      if (!SAFE_SLUG_PATTERN.test(rawSlug) || rawSlug !== fileSlug) continue;
      const mergedSha = typeof parsed['mergedCommitSha'] === 'string' ? parsed['mergedCommitSha'].trim() : '';
      const candSha = typeof parsed['candidateCommitSha'] === 'string' ? parsed['candidateCommitSha'].trim() : '';
      const commitSha = mergedSha || candSha;
      if (!commitSha) continue;
      const updatedAt = typeof parsed['updatedAt'] === 'string' && Number.isFinite(Date.parse(parsed['updatedAt'])) ? parsed['updatedAt'] : '';
      const createdAt = typeof parsed['createdAt'] === 'string' && Number.isFinite(Date.parse(parsed['createdAt'])) ? parsed['createdAt'] : '';
      const timestamp = updatedAt || createdAt || new Date(fst.mtimeMs).toISOString();
      const matchedCommit = commitsBySha.get(commitSha.toLowerCase());
      const changedFiles = matchedCommit
        ? dedupe(matchedCommit.files.filter((f) => !isGovernanceRelPath(f, paths)))
        : [];
      out.push({
        schemaVersion: 'crucible-verify-evidence-v1',
        slug: rawSlug,
        timestamp,
        commitSha,
        passed: true,
        ...(mergedSha ? { accepted: true } : {}),
        changedFiles,
        steps: [],
      });
    } catch {
      /* skip malformed trial */
    }
  }
  return out;
}

function isSubsystemCodeFile(relPath: string, codeRes: readonly RegExp[], evRes: readonly RegExp[], paths: ResolvedProjectPaths): boolean {
  const lower = relPath.toLowerCase();
  if (isGovernanceRelPath(relPath, paths) || lower.startsWith('.crucible-runtime/')) return false;
  if (evRes.some((re) => re.test(relPath))) return false;
  return codeRes.some((re) => re.test(relPath));
}

function computeDirtyStaleness(root: string, dirtyCodeFiles: string[], latestEvidence: SubsystemEvidenceRecord): boolean {
  if (dirtyCodeFiles.length === 0) return false;
  if (latestEvidence.source !== 'workspace') return true;
  const evMs = Date.parse(latestEvidence.timestamp);
  if (!Number.isFinite(evMs)) return true;
  for (const rel of dirtyCodeFiles) {
    try {
      const st = fs.lstatSync(path.join(root, rel));
      if (st.mtimeMs > evMs) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/** Builds the deterministic Subsystem Evidence Board snapshot for a repository. */
export function buildSubsystemsBoardSnapshot(
  repoRoot: string,
  opts?: { config?: CrucibleConfig; maxCommits?: number; maxEvidencePerSubsystem?: number },
): SubsystemsBoardSnapshot {
  const root = normalizeWinPath(repoRoot);
  const cfg = opts?.config ?? safeLoadCfg(root);
  const paths = resolveProjectPaths(root, cfg);
  const maxCommits = Math.max(0, Math.trunc(opts?.maxCommits ?? MAX_COMMITS_DEFAULT));
  const maxEvidence = Math.max(1, Math.trunc(opts?.maxEvidencePerSubsystem ?? MAX_EVIDENCE_DEFAULT));

  const git = inspectGitState(root, maxCommits);
  const ontCfg = resolveOntologyConfig(cfg.rules);
  let ontologyAudit: OntologyAuditResult;
  try {
    ontologyAudit = auditOntologyCatalog({
      repoRoot: root,
      ...(cfg.rules ? { config: cfg.rules } : {}),
      ...(cfg.e2e?.criteria ? { rubricConfig: cfg.e2e.criteria } : {}),
      paths: cfg,
      ...(git.trackedFiles !== null ? { repoFiles: git.trackedFiles } : {}),
    });
  } catch {
    ontologyAudit = {
      ontologyDir: ontCfg.dir, totalDomains: 0, activeDomains: 0, totalConcepts: 0, totalInvariants: 0,
      totalChecks: 0, totalMetrics: 0, totalPlaybookEntries: 0, errors: [], warnings: [], documents: [],
    };
  }

  const defs = resolveSubsystemDefinitions(root, cfg, ontologyAudit.documents);
  const compiled = defs.map((def) => ({
    def,
    codeRes: def.globs.map(compileGlob),
    evRes: def.evidenceGlobs.map(compileGlob),
    checkSet: new Set(def.ontologyDomains.flatMap((d) => d.checks.map((c) => c.id))),
    records: [] as SubsystemEvidenceRecord[],
  }));

  const specTargetCache = new Map<string, string[]>();
  const getSpecTargets = (slug?: string): string[] => {
    if (!slug) return [];
    const cached = specTargetCache.get(slug);
    if (cached) return cached;
    let targets: string[] = [];
    try {
      const abs = path.join(root, resolveSpecRelPath(root, paths, assertSafeSlug(slug)));
      if (fs.existsSync(abs)) {
        const parsed = parseSpecForPlan(fs.readFileSync(abs, 'utf8'), abs);
        targets = dedupe([...parsed.allowedFiles, ...parsed.allowedGlobs].map(normRel));
      }
    } catch { targets = []; }
    specTargetCache.set(slug, targets);
    return targets;
  };

  for (const e2e of loadAllE2eResults(root)) {
    const specTargets = getSpecTargets(e2e.slug);
    const evRoot = path.join(root, getE2eEvidenceDirRelPath(e2e.slug));
    const media: SubsystemEvidenceMediaItem[] = e2e.evidenceFiles
      .filter((f) => SUBSYSTEM_VISUAL_MEDIA_EXTS.has(path.posix.extname(f.relPath.toLowerCase())))
      .map((f) => ({
        relPath: f.relPath, kind: f.kind, bytes: f.bytes, source: 'e2e-result', timestamp: e2e.timestamp,
        available: isMediaFileAvailableUnder(evRoot, f.relPath), mediaPath: f.relPath, slug: e2e.slug,
      }));
    const checks = e2e.evalOutput?.checks ?? [];
    const e2eCheckIds = dedupe(checks.map((c) => c.id));
    const record: SubsystemEvidenceRecord = {
      id: `e2e:${e2e.slug}`, source: 'e2e-result', timestamp: e2e.timestamp,
      commitSha: readTrialCommitSha(root, paths.trialsDir, e2e.slug),
      verdict: e2e.passed ? 'pass' : 'fail',
      ...(e2e.evalOutput?.summary ? { summary: e2e.evalOutput.summary } : {}),
      slug: e2e.slug,
      checksPassed: checks.filter((c) => c.pass).length, checksTotal: checks.length,
      blockingFailures: Math.max(e2e.blockingFindings.length, checks.filter((c) => !c.pass && c.blocking).length),
      metricsPassed: 0, metricsTotal: 0, media,
    };
    for (const item of compiled) {
      const linked = specTargets.some((p) => item.def.globs.some((g) => doesPathOrGlobMatchGlob(p, g) || doesPathOrGlobMatchGlob(g, p)))
        || e2e.evidenceFiles.some((f) => item.evRes.some((re) => re.test(f.relPath)))
        || e2eCheckIds.some((cid) => item.checkSet.has(cid));
      if (linked) item.records.push(record);
    }
  }

  const commitsBySha = new Map<string, ParsedGitCommit>();
  for (const c of git.commits) {
    if (c.sha) commitsBySha.set(c.sha.toLowerCase(), c);
  }
  const verifyBySlug = new Map<string, VerifyEvidenceReceipt>();
  for (const receipt of loadVerifyEvidenceReceipts(root)) {
    verifyBySlug.set(receipt.slug, receipt);
  }
  for (const trialReceipt of loadTrialFallbackVerifyReceipts(root, paths.trialsDir, commitsBySha, paths)) {
    const existing = verifyBySlug.get(trialReceipt.slug);
    if (!existing) {
      verifyBySlug.set(trialReceipt.slug, trialReceipt);
      continue;
    }
    const exMs = Date.parse(existing.timestamp);
    const trMs = Date.parse(trialReceipt.timestamp);
    if (Number.isFinite(trMs) && (!Number.isFinite(exMs) || trMs > exMs)) {
      verifyBySlug.set(trialReceipt.slug, trialReceipt);
    }
  }
  for (const receipt of verifyBySlug.values()) {
    const specTargets = getSpecTargets(receipt.slug);
    const activeSteps = receipt.steps.filter((s) => s.skipped !== true);
    const checksTotal = activeSteps.length > 0 ? activeSteps.length : (receipt.passed ? 1 : 0);
    const checksPassed = activeSteps.length > 0 ? activeSteps.filter((s) => s.passed).length : (receipt.passed ? 1 : 0);
    const failedStepsCount = activeSteps.filter((s) => !s.passed).length;
    const nonGovVerifyFiles = receipt.changedFiles.filter((f) => {
      const lower = f.toLowerCase();
      return !isGovernanceRelPath(f, paths) && !lower.startsWith('.crucible-runtime/');
    });
    const record: SubsystemEvidenceRecord = {
      id: `verify:${receipt.slug}`,
      source: 'verify',
      timestamp: receipt.timestamp,
      commitSha: receipt.commitSha,
      verdict: receipt.passed ? 'pass' : 'fail',
      summary: `${receipt.accepted ? 'Accept verify' : 'Verify'}: ${receipt.slug} (${checksPassed}/${checksTotal} steps)`,
      slug: receipt.slug,
      checksPassed,
      checksTotal,
      blockingFailures: receipt.passed ? 0 : failedStepsCount,
      metricsPassed: 0,
      metricsTotal: 0,
      media: [],
    };
    for (const item of compiled) {
      const linked = nonGovVerifyFiles.some((f) => item.codeRes.some((re) => re.test(f)) || item.def.globs.some((g) => doesPathOrGlobMatchGlob(f, g)))
        || specTargets.some((p) => item.def.globs.some((g) => doesPathOrGlobMatchGlob(p, g) || doesPathOrGlobMatchGlob(g, p)));
      if (linked) item.records.push(record);
    }
  }

  const anyWorkspaceEv = compiled.some((c) => c.def.evidenceGlobs.length > 0);
  if (anyWorkspaceEv) {
    const allWsFiles = scanWorkspaceEvidenceFiles(root, compiled.some((c) => targetsRuntime(c.def.evidenceGlobs)));
    for (const item of compiled) {
      if (item.evRes.length === 0) continue;
      const allowRt = targetsRuntime(item.def.evidenceGlobs);
      const matched = allWsFiles
        .filter((f) => (allowRt || !f.relPath.toLowerCase().startsWith('.crucible-runtime/')) && item.evRes.some((re) => re.test(f.relPath)))
        .slice(0, MAX_WORKSPACE_EVIDENCE_FILES);
      if (matched.length === 0) continue;
      const maxMtime = matched.reduce((m, f) => (f.mtimeMs > m ? f.mtimeMs : m), 0);
      const ts = new Date(maxMtime).toISOString();
      const media: SubsystemEvidenceMediaItem[] = matched
        .filter((f) => SUBSYSTEM_VISUAL_MEDIA_EXTS.has(path.posix.extname(f.relPath.toLowerCase())))
        .map((f) => ({
          relPath: f.relPath, kind: classifyE2eEvidenceKind(f.relPath), bytes: f.bytes,
          source: 'workspace', timestamp: new Date(f.mtimeMs).toISOString(), available: true, mediaPath: f.relPath,
        }));
      item.records.push({
        id: 'workspace-evidence', source: 'workspace', timestamp: ts, commitSha: null, verdict: 'unknown',
        summary: `${matched.length} workspace evidence file(s) matched`,
        checksPassed: 0, checksTotal: 0, blockingFailures: 0, metricsPassed: 0, metricsTotal: 0, media,
      });
    }
  }

  const entries: SubsystemBoardEntry[] = compiled.map(({ def, codeRes, evRes, records }) => {
    const sortedRecords = [...records].sort((a, b) =>
      ((a.source === 'workspace' ? 1 : 0) - (b.source === 'workspace' ? 1 : 0))
      || (Date.parse(b.timestamp) - Date.parse(a.timestamp))
      || b.timestamp.localeCompare(a.timestamp)
      || a.id.localeCompare(b.id));
    const recentEvidence = sortedRecords.slice(0, maxEvidence);
    const latestEvidence = recentEvidence[0] ?? null;
    const latestVerdict: SubsystemVerdict = latestEvidence?.verdict ?? 'unknown';

    const fileCount = git.trackedFiles ? git.trackedFiles.filter((f) => isSubsystemCodeFile(f, codeRes, evRes, paths)).length : 0;
    const dirtyCodeFiles = git.dirtyPaths.filter((p) => isSubsystemCodeFile(p, codeRes, evRes, paths));

    let latestCodeChange: SubsystemCodeChangeInfo | null = null;
    for (const c of git.commits) {
      const hit = c.files.find((f) => isSubsystemCodeFile(f, codeRes, evRes, paths));
      if (hit) { latestCodeChange = { sha: c.sha, shortSha: c.shortSha, timestamp: c.timestamp, subject: c.subject, filePath: hit }; break; }
    }

    let commitsSinceEvidence = 0;
    if (latestEvidence) {
      const evSha = latestEvidence.commitSha?.trim().toLowerCase() ?? '';
      const matchIdx = evSha
        ? git.commits.findIndex((c) => {
            const lc = c.sha.toLowerCase();
            return lc === evSha || (evSha.length >= 7 && lc.startsWith(evSha));
          })
        : -1;
      const evMs = Date.parse(latestEvidence.timestamp);
      const scopeCommits = matchIdx >= 0
        ? git.commits.slice(0, matchIdx)
        : git.commits.filter((c) => (Number.isFinite(evMs) ? c.timestampMs > evMs : true));
      commitsSinceEvidence = scopeCommits.filter((c) => c.files.some((f) => isSubsystemCodeFile(f, codeRes, evRes, paths))).length;
    }

    let freshness: SubsystemFreshness;
    let freshnessReason: string;
    if (!latestEvidence) {
      freshness = 'missing';
      freshnessReason = 'No verification evidence recorded.';
    } else {
      const dirtyStale = computeDirtyStaleness(root, dirtyCodeFiles, latestEvidence);
      if (commitsSinceEvidence > 0 || dirtyStale) {
        freshness = 'stale';
        if (commitsSinceEvidence > 0 && dirtyStale) freshnessReason = `${commitsSinceEvidence} commit(s) and ${dirtyCodeFiles.length} dirty file(s) newer than latest evidence.`;
        else if (commitsSinceEvidence > 0) freshnessReason = `${commitsSinceEvidence} commit(s) touching subsystem files since latest evidence.`;
        else freshnessReason = `${dirtyCodeFiles.length} dirty subsystem file(s) since latest evidence.`;
      } else {
        freshness = 'fresh';
        freshnessReason = 'Latest evidence covers current subsystem code.';
      }
    }

    const health: SubsystemHealth = latestVerdict === 'fail' ? 'failing' : freshness === 'stale' ? 'stale' : freshness === 'missing' ? 'missing' : 'healthy';

    const mediaSeen = new Set<string>();
    const latestVisualMedia: SubsystemEvidenceMediaItem[] = [];
    for (const rec of recentEvidence) {
      for (const m of rec.media) {
        const key = `${m.source}\0${m.slug ?? ''}\0${m.relPath}`;
        if (mediaSeen.has(key)) continue;
        mediaSeen.add(key);
        latestVisualMedia.push(m);
      }
    }

    const ontologyDomains = def.ontologyDomains.map(toDomainSummary);
    return {
      id: def.id, label: def.label, source: def.source, globs: def.globs, evidenceGlobs: def.evidenceGlobs,
      ...(def.verifyCommand !== undefined ? { verifyCommand: def.verifyCommand } : {}),
      fileCount, dirtyCodeFiles, freshness, freshnessReason, latestVerdict, health, commitsSinceEvidence,
      latestCodeChange, latestEvidence, recentEvidence, latestVisualMedia, ontologyDomains,
      invariantCount: def.ontologyDomains.reduce((n, d) => n + d.invariants.length, 0),
      checkCount: def.ontologyDomains.reduce((n, d) => n + d.checks.length, 0),
      metricCount: def.ontologyDomains.reduce((n, d) => n + d.metricTargets.length, 0),
    };
  });

  const indexed = entries.map((entry, idx) => ({ entry, idx }));
  indexed.sort((a, b) => (HEALTH_ORDER[a.entry.health] - HEALTH_ORDER[b.entry.health]) || (a.idx - b.idx));
  const subsystems = indexed.map((x) => x.entry);

  return {
    generatedAt: new Date().toISOString(),
    headSha: git.headSha,
    headShortSha: git.headSha ? git.headSha.slice(0, 7) : 'unborn',
    totals: {
      totalSubsystems: subsystems.length,
      freshCount: subsystems.filter((s) => s.freshness === 'fresh').length,
      staleCount: subsystems.filter((s) => s.freshness === 'stale').length,
      missingCount: subsystems.filter((s) => s.freshness === 'missing').length,
      passingCount: subsystems.filter((s) => s.latestVerdict === 'pass').length,
      failingCount: subsystems.filter((s) => s.latestVerdict === 'fail').length,
      unknownVerdictCount: subsystems.filter((s) => s.latestVerdict === 'unknown').length,
      totalVisualEvidence: subsystems.reduce((n, s) => n + s.latestVisualMedia.filter((m) => m.available).length, 0),
      ontologyDomainsTotal: ontologyAudit.totalDomains,
      ontologyDomainsActive: ontologyAudit.activeDomains,
      ontologyErrors: ontologyAudit.errors.length,
      ontologyWarnings: ontologyAudit.warnings.length,
    },
    subsystems,
    ontologyAudit: {
      ontologyDir: ontologyAudit.ontologyDir,
      totalDomains: ontologyAudit.totalDomains,
      activeDomains: ontologyAudit.activeDomains,
      errorCount: ontologyAudit.errors.length,
      warningCount: ontologyAudit.warnings.length,
      issues: [...ontologyAudit.errors, ...ontologyAudit.warnings],
    },
  };
}

/** Computes a lightweight filesystem signature across config, ontology docs, and E2E results for SSE invalidation. */
export function computeSubsystemsBoardSignature(repoRoot: string, config?: CrucibleConfig): string {
  const root = normalizeWinPath(repoRoot);
  const cfg = config ?? safeLoadCfg(root);
  const paths = resolveProjectPaths(root, cfg);
  const ontDir = resolveOntologyConfig(cfg.rules).dir;
  const sigFile = (abs: string): string => {
    try { const st = fs.lstatSync(abs); return !st.isSymbolicLink() && st.isFile() ? `${st.mtimeMs}:${st.size}` : ''; }
    catch { return ''; }
  };
  const sigDir = (absDir: string, suffix: string): string => {
    try {
      const dst = fs.lstatSync(absDir);
      if (dst.isSymbolicLink() || !dst.isDirectory()) return '';
      return fs.readdirSync(absDir, { withFileTypes: true })
        .filter((e) => !e.isSymbolicLink() && e.isFile() && e.name.endsWith(suffix))
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((e) => `${e.name}:${sigFile(path.join(absDir, e.name))}`)
        .join(',');
    } catch { return ''; }
  };
  return [
    sigFile(path.join(root, 'crucible.config.json')),
    sigDir(path.join(root, ontDir), '.md'),
    sigDir(path.join(root, '.crucible-runtime', 'e2e'), '-result.json'),
    sigDir(path.join(root, '.crucible-runtime', 'verify-evidence'), '.json'),
    sigDir(path.join(root, paths.trialsDir), '.json'),
  ].join('|');
}

/** Validates and resolves a subsystem visual media file path for secure HTTP streaming. */
export function resolveSubsystemMediaFile(
  repoRoot: string,
  subsystemIdRaw: string,
  url: URL,
  config?: CrucibleConfig,
): { filePath: string; ext: string; size: number } {
  const root = normalizeWinPath(repoRoot);
  const cfg = config ?? safeLoadCfg(root);
  let subsystemId: string;
  try { subsystemId = assertSafeSlug(decodeURIComponent(subsystemIdRaw), 'subsystemId'); }
  catch (err: unknown) { throw new SubsystemMediaError(400, err instanceof Error ? err.message : 'Invalid subsystem ID.'); }

  const sub = resolveSubsystemDefinitions(root, cfg).find((d) => d.id === subsystemId);
  if (!sub) throw new SubsystemMediaError(404, `Subsystem not found: ${subsystemId}`);

  const source = url.searchParams.get('source');
  if (source !== 'e2e' && source !== 'workspace') {
    throw new SubsystemMediaError(400, 'source query parameter must be e2e or workspace.');
  }

  const rawPath = url.searchParams.get('path');
  if (rawPath === null || !rawPath.trim()) throw new SubsystemMediaError(400, 'path query parameter is required.');
  let relPath: string;
  try { relPath = assertSafeRelPath(rawPath, 'media path'); }
  catch (err: unknown) { throw new SubsystemMediaError(403, err instanceof Error ? err.message : 'Forbidden media path.'); }

  const ext = path.posix.extname(relPath.toLowerCase());
  if (!SUBSYSTEM_VISUAL_MEDIA_EXTS.has(ext)) {
    throw new SubsystemMediaError(403, `Unsupported media extension: ${ext || '(none)'}`);
  }

  let mediaRoot: string;
  if (source === 'e2e') {
    let slug: string;
    try {
      const rawSlug = url.searchParams.get('slug');
      if (!rawSlug) throw new SubsystemMediaError(400, 'slug query parameter is required.');
      slug = assertSafeSlug(rawSlug, 'slug');
    } catch (err: unknown) {
      if (err instanceof SubsystemMediaError) throw err;
      throw new SubsystemMediaError(400, err instanceof Error ? err.message : 'Invalid slug.');
    }
    mediaRoot = path.join(root, getE2eEvidenceDirRelPath(slug));
  } else {
    const lower = relPath.toLowerCase();
    if (lower === '.git' || lower.startsWith('.git/') || lower === 'node_modules' || lower.startsWith('node_modules/')) {
      throw new SubsystemMediaError(403, 'Forbidden workspace media path.');
    }
    if ((lower === '.crucible-runtime' || lower.startsWith('.crucible-runtime/')) && !targetsRuntime(sub.evidenceGlobs)) {
      throw new SubsystemMediaError(403, 'Workspace media path under .crucible-runtime is not targeted by evidenceGlobs.');
    }
    if (!sub.evidenceGlobs.some((g) => compileGlob(g).test(relPath))) {
      throw new SubsystemMediaError(403, 'Workspace media path does not match subsystem evidenceGlobs.');
    }
    mediaRoot = root;
  }

  const targetPath = path.resolve(mediaRoot, ...relPath.split('/'));
  if (!cmpPath(targetPath).startsWith(cmpPath(path.resolve(mediaRoot)) + path.sep)) {
    throw new SubsystemMediaError(403, 'Forbidden media path.');
  }

  try {
    const rootSt = fs.lstatSync(mediaRoot);
    if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) throw new SubsystemMediaError(403, 'Forbidden media root.');
    if (fs.lstatSync(targetPath).isSymbolicLink()) throw new SubsystemMediaError(403, 'Symlinked media is forbidden.');
    const rootReal = fs.realpathSync(mediaRoot), targetReal = fs.realpathSync(targetPath);
    if (!cmpPath(targetReal).startsWith(cmpPath(rootReal) + path.sep)) {
      throw new SubsystemMediaError(403, 'Forbidden media escape.');
    }
    const st = fs.statSync(targetReal);
    if (!st.isFile()) throw new SubsystemMediaError(404, 'Media file not found.');
    return { filePath: targetReal, ext, size: st.size };
  } catch (err: unknown) {
    if (err instanceof SubsystemMediaError) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new SubsystemMediaError(404, 'Media file not found.');
    throw new SubsystemMediaError(403, 'Forbidden media path.');
  }
}

/** Formats a Subsystem Evidence Board snapshot into a concise CLI summary. */
export function formatSubsystemsBoardCli(snapshot: SubsystemsBoardSnapshot, opts?: { staleOnly?: boolean }): string {
  const t = snapshot.totals;
  const rows = opts?.staleOnly ? snapshot.subsystems.filter((s) => s.freshness === 'stale') : snapshot.subsystems;
  const lines: string[] = [
    `Subsystem Evidence Board (HEAD ${snapshot.headShortSha}) — ${t.totalSubsystems} subsystems (fresh=${t.freshCount}, stale=${t.staleCount}, missing=${t.missingCount} | pass=${t.passingCount}, fail=${t.failingCount}, unknown=${t.unknownVerdictCount} | media=${t.totalVisualEvidence})`,
    `Ontology: ${t.ontologyDomainsActive}/${t.ontologyDomainsTotal} active (${t.ontologyErrors} error(s), ${t.ontologyWarnings} warning(s))`,
  ];
  if (rows.length === 0) {
    lines.push(opts?.staleOnly ? 'No stale subsystems.' : 'No subsystems configured or discovered.');
    return `${lines.join('\n')}\n`;
  }
  for (const s of rows) {
    const lag = s.commitsSinceEvidence > 0 ? `+${s.commitsSinceEvidence}c` : '0c';
    const dirty = s.dirtyCodeFiles.length > 0 ? `, ${s.dirtyCodeFiles.length} dirty` : '';
    const cmd = s.verifyCommand ? ` | verify: ${s.verifyCommand}` : '';
    lines.push(`- [${s.health}] ${s.id} (${s.source}) | ${s.freshness} (${lag}${dirty}) | verdict=${s.latestVerdict} | files=${s.fileCount} | media=${s.latestVisualMedia.filter((m) => m.available).length}${cmd}`);
  }
  return `${lines.join('\n')}\n`;
}
