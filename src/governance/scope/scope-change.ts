import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deriveChatWorktreeSlug } from '../../execution/worktree/chat-worktree-id.js';
import { qualityBase } from '../ontology/quality-change.js';
import { materializeScopePlan } from './scope-plan.js';
import { resumeScopeTasks, scopeTaskFingerprint, validateScopeTasks } from './scope-retry.js';
import { assertSafeSessionId } from '../../intelligence/context/session-attachments.js';
import { getStateDbPath, withStateDb, type ProtocolMessageRecord } from '../../infrastructure/database/state-db.js';
import { getBranchName, getWorktreePath } from '../../execution/worktree/worktree-paths.js';
import { withRepoLock } from '../../execution/worktree/worktree-locks.js';

export interface ScopeIntent { domain: string; subscope: string; slugs: string[]; reason: string }
interface Request extends ScopeIntent {
  paths: string[]; inspectionId: string; fingerprint: string; chatHead: string;
}
const kind = 'scope_change';
const owner = (sid: string) => 'scope:' + assertSafeSessionId(sid);
const stale = '対象または作業状態が変わりました。再調査して申請してください。';
const safeId = (s: unknown): s is string => typeof s === 'string' && /^[a-z0-9][a-z0-9-]{0,160}$/.test(s);

export function scopeIntent(root: string, sid: string, args: Record<string, unknown>): ScopeIntent {
  const { domain, subscope = '', slugs, request } = args;
  if (!safeId(domain) || (subscope !== '' && !safeId(subscope)) || !Array.isArray(slugs) ||
      !slugs.length || slugs.length > 20 || !slugs.every(safeId) || typeof request !== 'string' ||
      !request.trim() || request.length > 4000) throw Error('Specify domain, affected blocked task slugs and request.');
  validateScopeTasks(root, assertSafeSessionId(sid), slugs, domain, subscope);
  return { domain, subscope, slugs, reason: request.trim() };
}

export function scopeGuide(intent: ScopeIntent) {
  return 'Write scope proposal for ' + JSON.stringify(intent) +
    '. Return edits as an array of exact existing tracked repository-relative file names needed for these tasks. ' +
    'No globs, directories, configuration edits or unrelated files. Omit read-only dependencies. ' +
    'Explain shared tools, regressions, ownership and verification in the human report only.';
}

export function validateScopeFiles(root: string, intent: ScopeIntent, files: unknown) {
  if (!Array.isArray(files) || !files.length || files.length > 64 ||
      !files.every(f => typeof f === 'string' && f.length <= 300)) throw Error('Expected 1–64 tracked files.');
  return materializeScopePlan(root, intent.domain, intent.subscope, files);
}

function git(cwd: string, args: string[], index?: string, input?: string) {
  return execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8', input,
    env: index ? { ...process.env, GIT_INDEX_FILE: index } : process.env,
    stdio: ['pipe','pipe','pipe'] }).trim();
}

function checkout(root: string, sid: string) {
  const slug = deriveChatWorktreeSlug(sid);
  const chat = getWorktreePath(root, slug);
  if (git(chat, ['branch','--show-current']) !== getBranchName(slug) ||
      realpathSync.native(git(chat, ['rev-parse','--show-toplevel'])) !== realpathSync.native(chat) ||
      realpathSync.native(git(chat, ['rev-parse','--path-format=absolute','--git-common-dir'])) !==
      realpathSync.native(git(root, ['rev-parse','--path-format=absolute','--git-common-dir']))) throw Error(stale);
  return chat;
}

function planFor(root: string, sid: string, id: string, head: string, data: Request) {
  const chat = checkout(root, sid);
  if (qualityBase(root) !== head || git(chat, ['rev-parse','HEAD']) !== data.chatHead ||
      scopeTaskFingerprint(root, sid, data.slugs, data.domain) !== data.fingerprint) throw Error(stale);
  for (const cwd of [root, chat]) {
    if (git(cwd, ['status','--porcelain','-uno'])) throw Error('main またはチャットに未コミットの変更があります。');
    for (const ref of ['MERGE_HEAD','CHERRY_PICK_HEAD','REVERT_HEAD','rebase-merge','rebase-apply']) {
      if (existsSync(git(cwd, ['rev-parse','--path-format=absolute','--git-path',ref]))) throw Error(stale);
    }
  }
  validateScopeTasks(root, sid, data.slugs, data.domain, data.subscope);
  const edit = validateScopeFiles(root, data, data.paths);
  const other = validateScopeFiles(chat, data, data.paths);
  const lf = (text: string) => text.replace(/\r\n/g, '\n');
  if (edit.path !== other.path || lf(edit.before) !== lf(other.before) || lf(edit.after) !== lf(other.after)) throw Error('main とチャットの境界が異なります。同期してください。');
  const plan = { id, sid, head, ...data, ...edit };
  return { ...plan, digest: createHash('sha256').update(JSON.stringify(plan)).digest('hex') };
}

function rows(root: string, sid: string) {
  const workOrderId = owner(sid);
  if (!existsSync(getStateDbPath(root))) return [];
  return withStateDb(root, db => db.listProtocolMessages({ kind, workOrderId }), { readonly: true });
}
export function logicalScopeChanges(root: string, sid: string) {
  return rows(root, sid).map(({ id, status, updatedAt }) => ({ id, status, updatedAt }));
}

export function proposeScopeChange(root: string, sid: string, head: string, intent: ScopeIntent,
  files: unknown, inspectionId: string) {
  validateScopeFiles(root, intent, files);
  const data: Request = { ...intent, paths: files as string[], inspectionId,
    fingerprint: scopeTaskFingerprint(root, sid, intent.slugs, intent.domain),
    chatHead: git(checkout(root, sid), ['rev-parse','HEAD']) };
  const id = 'sc_' + randomUUID();
  const { digest } = planFor(root, sid, id, head, data);
  const now = new Date().toISOString();
  const workOrderId = owner(sid);
  withStateDb(root, db => db.runInTransaction(() => {
    for (const old of db.listProtocolMessages({ kind, workOrderId, status: 'PENDING' })) {
      const prior: Request = JSON.parse(old.payloadJson);
      if (prior.slugs.some(s => intent.slugs.includes(s))) db.upsertProtocolMessage({ ...old, status: 'SUPERSEDED', updatedAt: now });
    }
    db.upsertProtocolMessage({ id, kind, workOrderId, revision: 1, baselineHash: digest, headSha: head,
      status: 'PENDING', payloadJson: JSON.stringify(data), createdAt: now, updatedAt: now });
  }));
  return id;
}

// Build both single-file commits before advancing either branch. Never stage user files.
function prepare(cwd: string, parent: string, plan: ReturnType<typeof planFor>) {
  const dir = mkdtempSync(join(tmpdir(), 'crucible-scope-'));
  try {
    const index = join(dir, 'index');
    git(cwd, ['read-tree', parent], index);
    const mode = git(cwd, ['ls-tree',parent,'--',plan.path]).split(' ')[0]!;
    const blob = git(cwd, ['hash-object','-w','--path='+plan.path,'--stdin'], index, plan.after);
    git(cwd, ['update-index','--cacheinfo',mode,blob,plan.path], index);
    const tree = git(cwd, ['write-tree'], index);
    return git(cwd, ['commit-tree',tree,'-p',parent,'-m','Expand '+plan.domain+' write scope ('+plan.id+')'], index);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function update(root: string, row: ProtocolMessageRecord, status: string, receipt = {}) {
  withStateDb(root, db => db.runInTransaction(() => {
    if (db.getProtocolMessage(row.id)?.status !== row.status) throw Error(stale);
    db.upsertProtocolMessage({ ...row, status, updatedAt: new Date().toISOString(),
      payloadJson: JSON.stringify({ ...JSON.parse(row.payloadJson), ...receipt }) });
  }));
  return { status };
}

export async function scopeChangeAction(root: string, sid: string, action: string, id = '', digest = '') {
  if (action === 'list') return rows(root, sid).filter(r => r.status === 'PENDING').map(r => ({
    id: r.id, ...JSON.parse(r.payloadJson) as Request,
  }));
  return withRepoLock(root, async () => {
    const row = rows(root, sid).find(r => r.id === id && r.status === 'PENDING');
    if (!row || !row.headSha) throw Error(stale);
    if (action === 'reject') return update(root, row, 'REJECTED');
    const data: Request = JSON.parse(row.payloadJson);
    const plan = planFor(root, sid, id, row.headSha, data);
    if (plan.digest !== row.baselineHash) throw Error(stale);
    if (action === 'preview') return plan;
    if (action !== 'apply' || digest !== plan.digest) throw Error(stale);
    const chat = checkout(root, sid);
    const commit = prepare(root, plan.head, plan);
    const chatCommit = prepare(chat, plan.chatHead, plan);
    if (planFor(root, sid, id, row.headSha, data).digest !== digest) throw Error(stale);
    update(root, row, 'APPLYING', { commit, chatCommit });
    const claimed = { ...row, status: 'APPLYING' };
    try {
      for (const [cwd, sha] of [[root, commit], [chat, chatCommit]] as const) {
        git(cwd, ['merge','--ff-only',sha]);
        if (git(cwd, ['rev-parse','HEAD']) !== sha) throw Error(stale);
      }
      resumeScopeTasks(root, sid, data.slugs, data.domain, data.paths, data.fingerprint, data.subscope, plan.id);
      return update(root, claimed, 'APPLIED', { commit, chatCommit });
    } catch (e) {
      update(root, claimed, 'NEEDS_REVIEW', { commit, chatCommit });
      throw Error('反映処理を中断しました。main とチャットの履歴を確認してください。' + String(e));
    }
  });
}
