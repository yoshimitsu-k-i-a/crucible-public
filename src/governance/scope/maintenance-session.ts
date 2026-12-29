import { buildMaintenancePrompt, maintenanceCapacity } from './maintenance-context.js';
import { resolveSelection } from './maintenance-selection.js';
import { EditMismatch } from './maintenance-edit.js';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_FILE_NAME, isPlainObject, parseConfig } from '../../config.js';
import { withRepoLock } from '../../execution/worktree/worktree-locks.js';
import { writeFileAtomic } from '../../infrastructure/database/atomic-file.js';
import { getStateDbPath, withStateDb, type ProtocolMessageRecord, type StateDbHandle } from '../../infrastructure/database/state-db.js';
import { editVerificationTrigger, verificationPlan } from '../../verification/evidence/verification-plan.js';
import { checkReviewState } from '../ontology/quality-change.js';
import { resolveOntologyConfig } from '../ontology/ontology-catalog.js';
import { assistMaintenance, reviewMaintenance, type MaintenanceAiInput } from './maintenance-ai.js';
import { additionalChecks, compareMaintenanceStep, maintenanceConfig, verifyMaintenance } from './maintenance-check.js';
import {
  applyMaintenanceEdits, checkMain, checkedMaintenancePath, checkMaintenanceConfigEdit, commitMaintenanceTree, createMaintenanceTree, inspectMaintenanceTree, maintenanceBase,
  maintenanceDirectory, maintenanceGit, maintenanceHead, removeMaintenanceTree, type MaintenanceTarget,
} from './maintenance-git.js';

const kind = 'maintenance_session';
const active = 'maintenance:active';
const closed = 'maintenance:closed';
const stale = '保守対象または状態が変わりました。差分と main を再確認してください。';
const hash = (...args: unknown[]) => createHash('sha256').update(JSON.stringify(args)).digest('hex');
const now = () => new Date().toISOString();
const terminal = (s: Session) => ['APPLIED', 'DISCARDED', 'RELEASED'].includes(s.status);
const idle = (s: Session) => s.status === 'EDITING' || s.status === 'READY';
const detail = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 2000);

interface Session {
  id: string;
  purpose: string;
  paths: string[];
  initialPaths?: string[];
  base: string;
  status: 'EDITING' | 'ASSISTING' | 'CHECKING' | 'READY' | 'APPLYING' | 'APPLIED' | 'DISCARDED' | 'RELEASED';
  createdAt: string;
  updatedAt: string;
  log: string[];
  candidate?: string;
  checked?: string;
  failedDigest?: string;
  pid?: number;
}

type Input = Record<string, unknown>;
export interface MaintenanceResponse {
  base: string;
  session?: Session;
  history?: Session[];
  directory?: string;
  digest?: string;
  diff?: string;
  files?: string[];
  additional?: { steps: ReturnType<typeof additionalChecks>; token: string };
  plan?: ReturnType<typeof verificationPlan>;
  capacity?: ReturnType<typeof maintenanceCapacity> & { revision: number };
}
type Snapshot = ReturnType<typeof inspectMaintenanceTree> & { digest: string };
const defaults = { assist: assistMaintenance, review: reviewMaintenance, verify: verifyMaintenance };
export type MaintenanceServices = typeof defaults;

function decode(row: ProtocolMessageRecord): Session {
  const s = JSON.parse(row.payloadJson) as Session;
  if (s.id !== row.id || s.status !== row.status || s.base !== row.headSha ||
      row.kind !== kind || row.workOrderId !== (terminal(s) ? closed : active)) throw Error(stale);
  return s;
}

function current(db: StateDbHandle) {
  const rows = db.listProtocolMessages({ kind, workOrderId: active, limit: 2 });
  if (rows.length > 1) throw Error('保守セッションが重複しています。操作を停止しました。');
  return rows[0];
}

function authorize(root: string, s: Session, key: string) {
  if (!/^[a-f0-9]{64}$/.test(key)) throw Error('保守セッションは VS Code の専用コマンドから操作してください。');
  return hash(realpathSync.native(root), s.id, s.base, s.purpose, s.paths, key);
}

function persist(db: StateDbHandle, s: Session, revision: number, auth: string | null, note: string) {
  s.updatedAt = now();
  s.log.push(s.updatedAt + ' ' + note);
  db.upsertProtocolMessage({
    id: s.id, kind, status: s.status, workOrderId: terminal(s) ? closed : active, revision,
    baselineHash: terminal(s) ? null : auth, headSha: s.base, createdAt: s.createdAt,
    updatedAt: s.updatedAt, payloadJson: JSON.stringify(s),
  });
}

function snapshot(t: MaintenanceTarget, s: Session, transient = false): Snapshot {
  const p = inspectMaintenanceTree(t, transient);
  return { ...p, digest: hash(t.id, t.base, t.paths, s.purpose, p.tree, p.diff) };
}

function invalidate(s: Session) {
  delete s.checked;
  delete s.failedDigest;
  delete s.candidate;
  delete s.pid;
  s.status = 'EDITING';
}

function isRunning(pid: number | undefined) {
  if (!pid || !Number.isSafeInteger(pid) || pid < 1) throw Error(stale);
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

// No chat, config or SQLite dependencies: inventory only, never delete a workspace.
function diagnose(root: string) {
  const registered = maintenanceGit(root, ['worktree', 'list', '--porcelain', '-z']).split('\0')
    .filter(line => line.startsWith('worktree ')).map(line => line.slice(9).replace(/\\/g, '/'));
  return { root: realpathSync.native(root), worktrees: registered.filter(p => /\/\.crucible-runtime\/maintenance\/ms_[a-f0-9]{32}$/.test(p)) };
}

function checkRuntime(root: string) {
  const dir = lstatSync(join(root, '.crucible-runtime'), { throwIfNoEntry: false });
  if (dir && !dir.isDirectory()) throw Error('Unsafe runtime directory');
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const file = lstatSync(getStateDbPath(root) + suffix, { throwIfNoEntry: false });
    if (file && (!file.isFile() || file.nlink !== 1)) throw Error('Unsafe maintenance database');
  }
}

// Emergency stop for a lost SecretStorage entry or an unusable checkout.
// No capability is issued, no Git command is executed and no files are removed.
export async function releaseMaintenance(root: string, id: string, confirm: (prompt: string) => Promise<string>) {
  checkRuntime(root);
  if (!existsSync(getStateDbPath(root))) throw Error(stale);
  const row = withStateDb(root, current, { readonly: true });
  if (!row || row.id !== id || !/^ms_[0-9a-f]{32}$/.test(id)) throw Error(stale);
  const s = decode(row);
  if (!idle(s) && isRunning(s.pid)) throw Error('保守処理が実行中です。');
  const prompt = [realpathSync.native(root), s.purpose, id, '保守権限を終了します。作業ファイルを保持し、反映や削除は行いません。',
    '続行するには上記のセッション ID を再入力してください。 '].join('\n');
  if (await confirm(prompt) !== id) throw Error('保守権限の終了を取り消しました。');
  return withStateDb(root, db => db.runInTransaction(() => {
    const latest = current(db);
    if (!latest || latest.id !== id || latest.revision !== row.revision) throw Error(stale);
    delete s.pid;
    s.status = 'RELEASED';
    persist(db, s, row.revision + 1, null, '手動で保守権限を終了。保守用 Worktree は保持しています。');
    return { id, status: s.status };
  }));
}

export async function runMaintenance(root: string, action: string, encoded?: string, key = '', services?: Partial<MaintenanceServices>) {
  if (action === 'diagnose') return diagnose(root);
  if (encoded && (encoded.length > 6000 || !/^[a-zA-Z0-9_-]+$/.test(encoded))) throw Error('保守リクエストが長すぎるか不正です。');
  const input: unknown = encoded ? JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) : {};
  if (!isPlainObject(input)) throw Error('Invalid maintenance request');
  return maintenanceAction(root, action, input, key, { ...defaults, ...services });
}

async function maintenanceAction(root: string, action: string, input: Input, key: string, services: MaintenanceServices): Promise<MaintenanceResponse> {
  const base = maintenanceHead(root);
  checkRuntime(root);
  const transaction = <T>(fn: (db: StateDbHandle) => T) => withStateDb(root, db => db.runInTransaction(() => fn(db)));
  if (action === 'status') {
    if (!existsSync(getStateDbPath(root))) return { base, history: [] };
    const { session, history } = withStateDb(root, db => {
      const row = current(db);
      return {
        session: row && decode(row),
        history: db.listProtocolMessages({ kind, workOrderId: closed, limit: 10 })
          .map(r => { const s = decode(r); return { ...s, log: s.log.slice(-2) }; }),
      };
    }, { readonly: true });
    if (!session) return { base, history };
    return { base, history, session, directory: maintenanceDirectory({ ...session, root }) };
  }

  const id = input.id;
  if (typeof id !== 'string' || !/^ms_[0-9a-f]{32}$/.test(id)) throw Error('Invalid maintenance session');
  if (action === 'start') {
    const { purpose, paths } = input;
    if (input.base !== base || typeof purpose !== 'string' || !purpose.trim() || purpose.length > 2000 ||
        /[\x00-\x1f\p{Bidi_Control}]/u.test(purpose) || !Array.isArray(paths) || paths.some(p => typeof p !== 'string')) throw Error(stale);
    const s: Session = { id, base, paths, purpose: purpose.trim(), status: 'EDITING', createdAt: now(), updatedAt: now(), log: [] };
    const auth = authorize(root, s, key);
    const t = { root, id, base, paths };
    return withRepoLock(root, async () => {
      function available(db: StateDbHandle) {
        if (current(db) || db.getProtocolMessage(t.id)) throw Error('保守セッションが既にあります。状態を更新してください。');
        checkReviewState(db);
      }
      transaction(available);
      createMaintenanceTree(t);
      try {
        const directory = maintenanceDirectory(t);
        transaction(db => { available(db); persist(db, s, 1, auth, '保守開始 ' + base); });
        return { base, session: s, directory };
      } catch (error) {
        if (!inspectMaintenanceTree(t).files.length) removeMaintenanceTree(t);
        throw error;
      }
    });
  }

  const planning = action === 'context-plan';
  const row = planning ? withStateDb(root, current, { readonly: true }) : transaction(current);
  if (!row || row.id !== id) throw Error('有効な保守セッションがありません。');
  const s = decode(row);
  let auth = row.baselineHash;
  if (action !== 'preview' && authorize(root, s, key) !== auth) throw Error('保守セッションの権限が一致しません。');
  const t: MaintenanceTarget = { ...s, root };
  const directory = maintenanceDirectory(t);
  const response = (p?: Snapshot) => ({
    base, directory, session: s, ...(p ? { diff: p.diff, files: p.files, digest: p.digest } : {}),
  });
  // Claim each operation with a revision, releasing the SQLite lock before external work.
  let revision = row.revision;
  function save(note: string, requireIdle = false, updateFile?: () => void) {
    transaction(db => {
      const found = current(db);
      if (!found || found.id !== t.id || found.revision !== revision) throw Error(stale);
      if (requireIdle) checkReviewState(db);
      updateFile?.();
      persist(db, s, revision + 1, auth, note);
    });
    revision++;
  }
  function unchanged(p: Snapshot) {
    if (maintenanceBase(root) !== s.base || snapshot(t, s).digest !== p.digest) throw Error(stale);
  }
  function close(status: 'APPLIED' | 'DISCARDED', digest: string) {
    s.status = status;
    save(status === 'APPLIED' ? 'main に反映 ' + s.candidate : '破棄を承認 ' + digest);
    try {
      if (snapshot(t, s).digest !== digest) throw Error(stale);
      removeMaintenanceTree(t);
    } catch (error) {
      // A confirmed merge is final. Preserve any edits that appeared during promotion.
      const warning = '保守権限は終了しました。作業場所を確認してください ' + directory + ' ' + detail(error);
      transaction(db => persist(db, s, revision + 1, null, warning));
    }
    return response();
  }

  if (action === 'recover' && (s.status === 'CHECKING' || s.status === 'ASSISTING')) {
    if (isRunning(s.pid)) throw Error('保守処理が実行中です。');
    invalidate(s);
    save('中断から復旧。検証とレビューをやり直してください。');
    return response();
  }
  if ((action === 'finish' || action === 'recover') && s.status === 'APPLYING' && s.candidate && s.checked) {
    if (action === 'finish' ? input.pid !== s.pid : isRunning(s.pid)) throw Error('反映中の保守セッションです。');
    delete s.pid;
    if (base === s.candidate || maintenanceGit(root, ['merge-base', base, s.candidate]) === s.candidate) {
      return close('APPLIED', s.checked);
    }
    invalidate(s);
    save('反映を確認できません。承認を解除しました。');
    return response();
  }
  if (!idle(s)) throw Error('保守処理の完了後に状態を再確認してください。');
  const p = snapshot(t, s, planning);
  if (!planning && s.status === 'READY' && (s.checked !== p.digest || base !== s.base)) {
    invalidate(s);
    save('対象の変更を検出。検証とレビューは無効です。');
  }
  if (action === 'preview') {
    if (p.files.includes(CONFIG_FILE_NAME)) {
      try {
        const steps = additionalChecks(directory, maintenanceConfig(t));
        if (steps.length) return { ...response(p), additional: { steps, token: hash(p.digest, steps) } };
      } catch {
        // Preserve access to the diff and discard even when the config needs repair.
        // Check parses again and fails closed before running any command.
      }
    }
    return response(p);
  }
  if (input.digest !== p.digest) throw Error(stale);
  if (action === 'discard') return close('DISCARDED', p.digest);
  if (maintenanceBase(root) !== s.base) throw Error(stale);

  if (action === 'compare') {
    const step = s.log.at(-1)?.match(/^\S+ 未完了 検証失敗 (\S+)/)?.[1];
    if (s.status !== 'EDITING' || !step || step !== input.step) throw Error(stale);
    const config = maintenanceConfig(t);
    s.status = 'CHECKING';
    s.pid = process.pid;
    save('開始時の main で単独実行 ' + step, true);
    let report: string;
    try {
      report = await compareMaintenanceStep(t, config, step);
      unchanged(p);
    } catch (error) {
      invalidate(s);
      s.failedDigest = p.digest;
      save('未完了 ' + detail(error));
      throw error;
    }
    invalidate(s);
    save(report);
    return response(p);
  }

  if (action === 'repurpose') {
    const { purpose } = input;
    if (typeof purpose !== 'string' || !purpose.trim() || purpose.length > 2000 ||
        /[\x00-\x1f\p{Bidi_Control}]/u.test(purpose) || purpose.trim() === s.purpose) {
      throw Error('変更後の目的を 2000 字以内で入力してください。');
    }
    unchanged(p);
    const previous = s.purpose;
    s.purpose = purpose.trim();
    invalidate(s);
    auth = authorize(root, s, key);
    save('人間が保守目的を変更\n変更前　' + previous + '\n変更後　' + s.purpose + '\n再検証が必要です。', true);
    return response(snapshot(t, s));
  }

  if (action === 'extend') {
    const { paths, reason } = input;
    if (!Array.isArray(paths) || !paths.length || paths.some(path => typeof path !== 'string') ||
        typeof reason !== 'string' || !reason.trim() || reason.length > 500 || /[\x00-\x1f\p{Bidi_Control}]/u.test(reason)) {
      throw Error('追加ファイルと理由（500 字以内）を指定してください。');
    }
    // Keep the Git ownership marker immutable. Commit the expanded authority and audit entry together.
    s.initialPaths ??= [...s.paths];
    s.paths = [...s.paths, ...paths];
    const expanded = { ...s, root };
    maintenanceDirectory(expanded);
    checkMain(expanded);
    const next = snapshot(expanded, s);
    if (next.tree !== p.tree || next.diff !== p.diff) throw Error(stale);
    unchanged(p);
    invalidate(s);
    auth = authorize(root, s, key);
    save('人間が許可ファイルを追加  ' + paths.join('、') + '\n理由　' + reason.trim() +
      '\n検証・レビューは無効です。再検証してください。', true);
    return response(next);
  }

  if (action === 'verification-plan' || action === 'edit-trigger') {
    if (!s.paths.includes(CONFIG_FILE_NAME)) throw Error('検証条件の操作には ' + CONFIG_FILE_NAME + ' の保守承認が必要です。');
    const limit = 512 * 1024;
    const file = checkedMaintenancePath(directory, CONFIG_FILE_NAME);
    if (lstatSync(file).size > limit) throw Error('保守ファイルの上限は 512 KiB です。');
    const source = readFileSync(file, 'utf8');
    if (source.includes('\uFFFD')) throw Error('設定ファイルの文字コードを確認してください。');
    if (action === 'verification-plan') {
      if (!Array.isArray(input.files)) throw Error('試算するファイル名を配列で指定してください。');
      const plan = verificationPlan(maintenanceConfig(t), parseConfig(JSON.parse(source)), input.files);
      unchanged(p);
      return { ...response(p), plan };
    }
    const edited = editVerificationTrigger(source, input.edit);
    if (source === edited) return response(p);
    checkMaintenanceConfigEdit(t, p.tree, edited);
    unchanged(p);
    invalidate(s);
    // Serialize with other session operations and preserve any intervening manual edit.
    save('検証条件を変更 ' + JSON.stringify(input.edit), true, () => {
      if (readFileSync(checkedMaintenancePath(directory, CONFIG_FILE_NAME), 'utf8') !== source) throw Error(stale);
      writeFileAtomic(file, edited);
    });
    return response(snapshot(t, s));
  }
  if (action === 'claim') {
    if (s.status !== 'READY' || !s.candidate || s.candidate !== input.candidate || s.checked !== p.digest ||
        maintenanceGit(root, ['show', '-s', '--format=%P %T', s.candidate]) !== s.base + ' ' + p.tree) throw Error(stale);
    if (typeof input.pid !== 'number' || !Number.isSafeInteger(input.pid) || input.pid <= 0) throw Error(stale);
    s.pid = input.pid;
    s.status = 'APPLYING';
    save('人間が反映を承認 ' + s.candidate + ' ' + p.digest, true);
    return response(p);
  }
  const scoped = action === 'assist-selected';
  if (scoped || planning) action = 'assist';
  if (action === 'assist' && input.revision !== undefined && input.revision !== revision) throw Error(stale);
  if (action !== 'assist' && action !== 'check') throw Error('Unknown maintenance operation');
  const message = typeof input.message === 'string' ? input.message.trim() : '';
  if (action === 'assist' && ((!planning && !message) || message.length > 4000)) throw Error('保守依頼の内容を確認してください。');
  if (action === 'check' && !p.files.length) throw Error('検証する差分がありません。');
  const config = maintenanceConfig(t);
  const selection = action === 'assist' && (scoped || input.selection !== undefined)
    ? resolveSelection(directory, s.paths, input.selection) : undefined;
  const ai: MaintenanceAiInput = {
    ...(selection ? { selection } : {}),
    config, ontologyDir: resolveOntologyConfig(config.rules).dir, directory, paths: s.paths, purpose: s.purpose, diff: p.diff, changedPaths: p.files, history: [], message: '',
  };
  const request = { ...ai, history: s.log.slice(-8), message };
  if (planning) {
    return { base, capacity: { ...maintenanceCapacity(request), revision } };
  }
  // Reject oversized requests before claiming the operation or clearing a verified candidate.
  if (action === 'assist') buildMaintenancePrompt(request, false);
  invalidate(s);
  s.pid = process.pid;
  const extra = action === 'check' && p.files.includes(CONFIG_FILE_NAME) ? additionalChecks(directory, config) : [];
  if (extra.length && input.additionalApproval !== hash(p.digest, extra)) throw Error('追加検証の実行承認が必要です。最新の状態を取得してください。');
  const approval = extra.length ? '\n追加検証を承認 ' + JSON.stringify(extra) : '';
  s.status = action === 'assist' ? 'ASSISTING' : 'CHECKING';
  save(action === 'assist' ? '依頼 ' + message + (selection ? '\n対象（許可順） ' + JSON.stringify(input.selection) : '') : '人間が検証を承認 ' + p.digest + approval, true);
  try {
    if (action === 'assist') {
      let proposal = await services.assist(request);
      unchanged(p);
      try {
        applyMaintenanceEdits(t, proposal.edits, selection);
      } catch (error) {
        if (!(error instanceof EditMismatch)) throw error;
        unchanged(p);
        save('編集対象を再確認して再試行（1/1） ' + error.message, true);
        proposal = await services.assist({ ...request, retryReason: error.message +
          ' No writes occurred. Rebuild the complete batch with precise selectors or unique literal context.' });
        unchanged(p);
        applyMaintenanceEdits(t, proposal.edits, selection);
      }
      const { edits, summary } = proposal;
      const updated = snapshot(t, s);
      invalidate(s);
      save('AI ' + summary + '\n変更操作 ' + edits.length + ' 件 ' + updated.digest);
      return response(updated);
    }
    const evidence = await services.verify(t, directory, config, p.files, extra);
    unchanged(p);
    const review = await services.review({ ...ai, evidence });
    if (!review.approved) throw Error('独立レビュー差し戻し ' + review.summary);
    s.candidate = commitMaintenanceTree(t, p.tree);
    s.checked = p.digest;
    delete s.pid;
    s.status = 'READY';
    save(evidence + '\n独立レビュー承認 ' + review.summary + '\n' + s.candidate, true);
    return response(p);
  } catch (e) {
    invalidate(s);
    s.failedDigest = p.digest;
    save('未完了 ' + detail(e));
    throw e;
  }
}
