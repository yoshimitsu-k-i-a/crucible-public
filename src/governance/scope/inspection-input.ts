import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { resolvePhysicalScopeForDomains } from '../ontology/ontology-catalog.js';
import { globToRegExp, isTier3ProtectedPath, SAFE_SLUG_PATTERN, loadConfig, resolveProjectPaths } from '../../config.js';
import { inspectionHash, read } from '../../execution/workers/domain-worker.js';
import { snapshotLimit } from '../../execution/workers/domain-pages.js';
import { promptBudget } from '../../execution/workers/domain-selection.js';
import { deriveChatWorktreeSlug } from '../../execution/worktree/chat-worktree-id.js';
import { getBranchName, getWorktreePath } from '../../execution/worktree/worktree-paths.js';
import { withStateDb, type InspectionInput, type WorkOrderRecord } from '../../infrastructure/database/state-db.js';

interface Candidate { task: string; inputs: string[]; edits: string[]; hashes?: string[] }
const paths = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 100 &&
  new Set(v).size === v.length && v.every(p => typeof p === 'string' && p.length > 0 && p.length < 512);

export function inspectionCandidate(report: string, question: string): Candidate | undefined {
  const blocks = [...report.matchAll(/^```crucible-input\s*\n([\s\S]*?)^```\s*$/gm)];
  if (blocks.length !== 1) return;
  try {
    const { task, inputs, edits } = JSON.parse(blocks[0]![1]!);
    if (typeof task === 'string' && SAFE_SLUG_PATTERN.test(task) && mentions(question, task) &&
        paths(inputs) && inputs.length && paths(edits)) return { task, inputs, edits };
  } catch { /* A malformed suggestion never grants access. */ }
}

function mentions(text: string, task: string) {
  return text.split(/[^a-zA-Z0-9_-]+/).includes(task);
}

// Legacy reports: only a single named target table with exact link text and byte counts.
function legacy(report: string, task: string): Candidate | undefined {
  if (report.includes('```crucible-input') || !mentions(report, task)) return;
  const tables = report.split(/\r?\n(?!\|)/).filter(t => /\|\s*(?:ファイルパス|File path)\s*\|.*(?:Bytes|バイト)/i.test(t));
  if (tables.length !== 1) return;
  const rows = tables[0]!.split(/\r?\n/).filter(s => s.includes(']('));
  const inputs: string[] = [];
  for (const row of rows) {
    const hit = /^\|[^|]*\|\s*\[([^\]]+)\]\(\1\)\s*\|\s*[\d,]+\s*\|/.exec(row);
    if (!hit) return;
    inputs.push(hit[1]!);
  }
  if (inputs.length && paths(inputs)) return { task, inputs, edits: [] };
}

export function captureInput(cwd: string, report: string, question: string, root: string, sessionId?: string) {
  const candidate = inspectionCandidate(report, question);
  if (!candidate) return;
  try {
    if (!sessionId) return;
    const order = withStateDb(root, db => db.getWorkOrder(candidate.task), { readonly: true });
    if (!order || order.sessionId !== sessionId) return;
    return { ...candidate, revision: order.revision, baselineHash: order.baselineHash,
      hashes: measure(cwd, candidate.inputs).files.map(f => f.hash) };
  } catch { return; }
}

function measure(cwd: string, files: string[]) {
  if (!files.length || !paths(files) || files.some(p => /(^|\/)\.|[:*?\\]/.test(p) || !p.includes('/') ||
      isTier3ProtectedPath(p) || /(?:^|\/)(?:credentials|secrets?|id_rsa)(?:\.|$)/i.test(p))) throw Error('Unsafe inspection input.');
  const tracked = new Set(execFileSync('git', ['--literal-pathspecs','ls-files','-z','--', ...files],
    { cwd, windowsHide: true, encoding: 'utf8' }).split('\0'));
  let bytes = 0, encoded = 0;
  const entries = files.map(path => {
    if (!tracked.has(path)) throw Error('Untracked inspection input: ' + path);
    const content = read(cwd, path, snapshotLimit - bytes, snapshotLimit);
    if (content === null) throw Error('Missing inspection input: ' + path);
    bytes += Buffer.byteLength(content);
    encoded += Buffer.byteLength(JSON.stringify({ path, content })) + Buffer.byteLength(JSON.stringify(path)) + 2;
    return { path, hash: inspectionHash(content) };
  });
  return { files: entries, bytes, encoded };
}

export function resolveInspectionInput(root: string, wo: WorkOrderRecord, id: string) {
  if (!wo.sessionId || !/^insp_[a-zA-Z0-9_-]{1,100}$/.test(id)) throw Error('Invalid inspection binding.');
  const raw = read(root, '.crucible-runtime/inspections/' + id + '.json', 4 * promptBudget);
  const doc = JSON.parse(raw ?? 'null');
  const slug = deriveChatWorktreeSlug(wo.sessionId);
  if (!doc || doc.inspectionId !== id || doc.sessionId !== wo.sessionId ||
      doc.targetScope !== 'session_worktree' || doc.worktreeId !== slug ||
      doc.unexpectedWorkspaceMutations?.length || !mentions(doc.question, wo.id))
    throw Error('Inspection does not belong to this task and chat.');
  const cwd = getWorktreePath(root, slug);
  if (realpathSync.native(cwd) !== resolve(realpathSync.native(root), '.crucible-runtime', 'worktrees', slug))
    throw Error('Unsafe inspection worktree.');
  const git = (...args: string[]) => execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8' }).trim();
  if (git('branch','--show-current') !== getBranchName(slug) ||
      realpathSync.native(git('rev-parse','--show-toplevel')) !== realpathSync.native(cwd))
    throw Error('Inspection worktree changed.');
  const structured = inspectionCandidate(doc.humanReportMarkdown, doc.question);
  if (!structured && doc.humanReportMarkdown.includes('```crucible-input'))
    throw Error('入力候補のJSONを確認してください。task、inputs、edits を含むブロックが1つ必要です。');
  const candidate = structured ?? legacy(doc.humanReportMarkdown, wo.id);
  if (!candidate || candidate.task !== wo.id) throw Error('対象表を特定できません。入力候補を再調査してください。');
  const config = loadConfig(root);
  const domain = { repoRoot: root, domainIds: wo.domainIds, ...(config.rules ? { config: config.rules } : {}),
    ...(config.paths?.tests ? { testsDir: config.paths.tests } : {}),
    ...(config.subsystems ? { subsystems: config.subsystems } : {}) };
  const scope = resolvePhysicalScopeForDomains(domain);
  if (scope.unknownDomains.length || scope.emptyScopeDomains.length) throw Error('Invalid inspection domain.');
  resolvePhysicalScopeForDomains({ ...domain, preserveGlobs: wo.fileScopeGrants ?? wo.physicalScopeGlobs });
  const project = resolveProjectPaths(root, config);
  // Exact, human-reviewed data references only. Never infer peer source access from a directory name.
  for (const p of candidate.inputs) {
    if (isTier3ProtectedPath(p, project) || (!scope.allowedGlobs.some(g => globToRegExp(g).test(p)) &&
        !/^(?:documents|docs)\/[\p{L}\p{N}_./ -]+\.json$/u.test(p))) throw Error('Outside domain read boundary: ' + p);
  }
  const { files, bytes, encoded } = measure(cwd, candidate.inputs);
  const changes = git('--literal-pathspecs','status','--porcelain','--untracked-files=no','--',...candidate.inputs);
  if (changes) throw Error('入力候補に未コミットの変更があります。確定後に再確認してください。');
  const allowed = (p: string) => wo.physicalScopeGlobs.some(g => globToRegExp(g).test(p));
  const missing = candidate.edits.filter(p => !allowed(p));
  const entries = files.map(f => ({ ...f, writable: allowed(f.path) &&
    (!candidate.edits.length || candidate.edits.includes(f.path)) }));
  const proposedEdits = structured && !candidate.edits.length ? entries.filter(f => f.writable).map(f => f.path) : undefined;
  if (proposedEdits && !proposedEdits.length) throw Error('入力候補に編集可能なファイルがありません。書き込み範囲を確認してください。');
  const omitted = candidate.edits.filter(p => allowed(p) && !candidate.inputs.includes(p));
  if (omitted.length) throw Error('Missing edit targets in input: ' + omitted.join(', '));
  const previous = doc.inputCandidate?.hashes;
  if (doc.inputCandidate && (doc.inputCandidate.revision !== wo.revision ||
      doc.inputCandidate.baselineHash !== wo.baselineHash ||
      JSON.stringify(candidate.inputs) !== JSON.stringify(doc.inputCandidate.inputs) ||
      JSON.stringify(candidate.edits) !== JSON.stringify(doc.inputCandidate.edits)))
    throw Error('調査時のWorkOrderと一致しません。対象を再調査してください。');
  const changed = entries.filter((f, i) => previous && previous[i] !== f.hash).map(f => f.path);
  const plan: InspectionInput = { inspectionId: id, revision: wo.revision + 1, files: entries, instruction: '' };
  return { plan, bytes, encoded, missing, changed, proposedEdits, legacy: !previous, reportHash: inspectionHash(raw!), cwd,
    chatHead: git('rev-parse','HEAD') };
}
