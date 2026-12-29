import { createHash, randomBytes } from 'node:crypto';
import { pickSimulationFiles, pickTrigger, triggerConfig, type VerificationPlan } from '../quality/verification-triggers.js';
import type { ExtensionContext, VscodeApi } from '../shared/vscode-api.js';
import { maintenanceHtml, type MaintenanceAction, type MaintenanceState } from './maintenance-html.js';
import { mergeMaintenance } from './maintenance-merge.js';

type Run = (args: string[], key?: string) => Promise<string>;
const idPattern = /^ms_[a-f0-9]{32}$/;
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const digestPattern = /^[a-f0-9]{64}$/;
const nonce = () => randomBytes(16).toString('hex');
const clean = (s: string) => s.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ');
const changed = 'The maintenance session or approval target changed. Refresh to review the current state.';
const diagnosis = 'Run crucible maintenance diagnose in the repository root to locate the worktree.';
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export async function openMaintenanceSession(api: VscodeApi, secrets: ExtensionContext['secrets'], root: string,
  valid: () => boolean, run: Run, options: { merge?: typeof mergeMaintenance; verification?: boolean } = {}) {
  const { merge = mergeMaintenance, verification = false } = options;
  const win = api.window;
  let simulation: { id: string; digest: string; checks: VerificationPlan['checks'] } | undefined;
  const workspace = createHash('sha256').update(process.platform === 'win32' ? root.toLowerCase() : root).digest('hex');
  const secretId = (id: string) => 'crucible.maintenance.' + workspace + '.' + id;
  const cleanup = 'The entire dedicated worktree will be deleted, including ignored files and build output. Save any files you need elsewhere first.';
  let closed = false;
  const trusted = () => api.workspace.isTrusted === true && valid();
  const check = () => {
    if (closed || !trusted()) throw Error('Reopen the maintenance session in the original trusted workspace.');
  };
  check();
  if (!secrets || !win.createWebviewPanel) throw Error('Maintenance sessions require VS Code secret storage and a panel.');
  const call = async (action: string, input: Record<string, unknown>, key?: string): Promise<MaintenanceState> => {
    // Reconcile a claimed operation even if the user closed the panel during Git.
    if (!(action === 'finish' && trusted())) check();
    const payload = Buffer.from(JSON.stringify(input)).toString('base64url');
    if (payload.length > 6000) throw Error('CLI payload exceeds the limit by ' + (payload.length - 6000) +
      ' characters (6,000 Base64URL characters maximum). Shorten the request or excerpts.');
    return JSON.parse(await run(['maintenance', action, '--input', payload], key));
  };
  const confirm = async (title: string, detail: string[], choice: string) => {
    check();
    const result = await win.showWarningMessage(title, { modal: true, detail: [root, ...detail].map(clean).join('\n') }, choice);
    check();
    return result === choice;
  };
  type Form = { revision?: number; selection?: unknown; purpose?: unknown; paths?: unknown; reason?: unknown; instruction?: unknown };
  const field = (value: unknown) => typeof value === 'string' ? value.trim() : '';
  const line = (value: unknown) => field(value).replace(/\r?\n/g, ' ');
  const parsePaths = (value: unknown, existing: string[]) => {
    const paths = field(value).split(/[,\r\n]+/).map(p => p.trim().replaceAll('\\', '/')).filter(Boolean);
    const all = [...existing, ...paths];
    if (!paths.length || all.length > 32 || paths.some(p => /[*?\x00-\x1f:\p{Bidi_Control}]/u.test(p) ||
        p.split('/').some(s => !s || s === '.' || s === '..')) ||
        new Set(all.map(p => p.toLowerCase())).size !== all.length) throw Error('Enter 1–32 unique relative paths.');
    return paths;
  };
  const start = async (base: string, form: Form) => {
    const purpose = line(form.purpose);
    if (!purpose) throw Error('Enter a goal.');
    const paths = verification ? [triggerConfig] : parsePaths(form.paths, []);
    if (!await confirm('Start maintenance in a dedicated worktree?',
      ['main @ ' + base, purpose, 'Files allowed for editing', ...paths,
        'AI requests and reviews send permitted files and baseline rules to configured models. Do not include secrets.'], 'Start maintenance')) return;
    const id = 'ms_' + nonce();
    const key = randomBytes(32).toString('hex');
    await secrets.store(secretId(id), key);
    try {
      const started = await call('start', { id, base, purpose, paths }, key);
      if (started.session?.id !== id || started.session.base !== base) throw Error(changed);
    } catch (cause) {
      const latest = await call('status', {}).catch(() => undefined);
      if (latest && latest.session?.id !== id) await secrets.delete(secretId(id));
      throw cause;
    }
  };

  const act = async (action: MaintenanceAction, view: MaintenanceState, form: Form) => {
    check();
    if (action === 'refresh') return;
    if (action === 'start') return start(view.base, form);
    const { session, digest, files } = view;
    if (!session) throw Error(changed);
    const { id, base, candidate } = session;
    const key = await secrets.get(secretId(id));
    if (!key || !digestPattern.test(key)) throw Error('The original approval key is missing. Resume in the VS Code environment where the session started.\n' +
      diagnosis + '\nIf you cannot resume, end access while keeping the work files.\ncrucible maintenance release ' + id);
    check();
    const header = [session.purpose, id, 'main @ ' + base];
    const release = async (result: MaintenanceState, status: 'APPLIED' | 'DISCARDED') => {
      if (result.session?.id !== id || result.session.status !== status) throw Error(changed);
      await secrets.delete(secretId(id));
      if (result.session.log.at(-1)?.includes('Locate worktree')) {
        void win.showWarningMessage('Maintenance access ended. Check the remaining dedicated worktree. ' + view.directory);
      }
    };
    if (action === 'assist') {
      const instruction = field(form.instruction);
      if (instruction && digest) {
        const { selection } = form;
        await call(selection === undefined ? 'assist' : 'assist-selected', { id, digest, message: instruction, selection, revision: form.revision }, key);
      }
      return;
    }
    if (action === 'recover') {
      if (await confirm('Recheck the interrupted maintenance session?', [...header,
        'Compare main with the session state. Changes will not be applied again.'], 'Attempt recovery')) {
        const recovered = await call('recover', { id }, key);
        if (recovered.session?.status === 'APPLIED') await release(recovered, 'APPLIED');
      }
      return;
    }
    if (!digest || !files) throw Error(changed);
    if (action === 'compare') {
      const step = session.log.at(-1)?.match(/^\S+ 未完了 検証失敗 (\S+)/)?.[1];
      if (step && await confirm('Rerun the failed checks separately on the original main revision?',
        [...header, step, 'The original commands run in a temporary worktree. Their results do not count toward candidate approval.'], 'Run comparison')) {
        await call('compare', { id, digest, step }, key);
      }
      return;
    }
    if (action === 'repurpose') {
      const purpose = line(form.purpose);
      if (!purpose || purpose === session.purpose) throw Error('Enter the new goal.');
      if (await confirm('Change the maintenance goal and revoke previous approval?',
        [id, 'Before: ' + session.purpose, 'After: ' + purpose, 'Independent review will use the new goal. The diff and permitted files are retained.'], 'Change goal')) {
        await call('repurpose', { id, digest, purpose }, key);
      }
      return;
    }
    if (action === 'extend') {
      const paths = parsePaths(form.paths, session.paths);
      const reason = line(form.reason);
      if (!reason || reason.length > 500) throw Error('Explain the addition in at most 500 characters.');
      if (await confirm('Allow additional files for maintenance?', [...header,
        'Reason: ' + reason, 'Files to add', ...paths,
        'Permitted: ' + session.paths.length + ' → ' + (session.paths.length + paths.length),
        'These files will also be available to AI editing and review. Existing verification and review results will be invalidated.'], 'Approve additions')) {
        await call('extend', { id, digest, paths, reason }, key);
      }
      return;
    }
    if (action === 'editTrigger' || action === 'simulate') {
      if (base !== view.base || !session.paths.includes(triggerConfig)) throw Error(changed);
      const sample = action === 'simulate' ? await pickSimulationFiles(win) : [];
      if (!sample) return;
      const result = await call('verification-plan', { id, digest, files: sample }, key);
      check();
      if (result.session?.id !== id || result.base !== base || result.digest !== digest || !result.plan) throw Error(changed);
      if (action === 'simulate') {
        simulation = { id, digest, checks: result.plan.checks };
        return;
      }
      const choice = await pickTrigger(win, result.plan.triggers, check);
      if (!choice) return;
      const { edit, previous } = choice;
      const details = [...header, triggerConfig, edit.name + ' · ' + edit.field, 'Before ' + JSON.stringify(previous),
        'After ' + JSON.stringify(edit.paths), 'Previous verification and review must run again.'];
      if (edit.field === 'whenChanged' && !edit.paths.length) details.push('This will run regardless of which files change.');
      if (edit.field === 'skipWhenOnly' && edit.paths.length &&
          !result.plan.triggers.some(t => t.name === edit.name && t.field === 'whenChanged' && t.paths.length)) {
        details.push('Set whenChanged on this command before exclusions can take effect.');
      }
      if (await confirm('Change verification triggers in the maintenance worktree?', details, 'Apply to candidate')) {
        await call('edit-trigger', { id, digest, edit }, key);
      }
      return;
    }
    const target = [...header, 'Diff ' + digest, ...files];
    if (action === 'discard') {
      if (!await confirm('Discard this maintenance session?', [...target, cleanup], 'Discard changes')) return;
      await release(await call('discard', { id, digest }, key), 'DISCARDED');
      return;
    }
    if (action === 'check') {
      const additional = view.additional;
      if (additional && !await confirm('Allow new or modified verification commands to run?',
        [...header, ...additional.steps.flatMap(step => ['Check: ' + step.name, step.command]),
          'Commands run with your user privileges. Cancel to prevent verification.'], 'Allow additional checks')) return;
      if (await confirm('Run full verification and independent review on the displayed diff?', [...target,
        'Verification commands from the original main revision run with your user privileges. This includes edited scripts.',
        additional ? 'Then run ' + additional.steps.length + ' additional approved checks.' : 'No additional checks.'], 'Start verification and review')) {
        await call('check', { id, digest, ...(additional ? { additionalApproval: additional.token } : {}) }, key);
      }
      return;
    }
    if (action !== 'merge' || session.status !== 'READY' || !candidate || !oid.test(candidate)) throw Error(changed);
    if (!await confirm('Apply verified and reviewed changes to local main?',
      [...target, 'Commit to approve ' + candidate, 'Git post-merge hooks will run if configured.',
        'Crucible will not push changes or sync other chats.', cleanup], 'Apply this commit')) return;
    const pid = process.pid;
    const claimed = await call('claim', { id, digest, candidate, pid }, key);
    let applied = false;
    try {
      if (claimed.session?.id !== id || claimed.session.status !== 'APPLYING' || claimed.session.base !== base ||
          claimed.base !== base || claimed.session.candidate !== candidate || claimed.digest !== digest ||
          !claimed.files || claimed.files.length !== files.length || files.some(p => !claimed.files!.includes(p))) throw Error(changed);
      await merge(root, base, candidate, files, () => !closed && trusted());
      applied = true;
    } finally {
      try {
        const result = await call('finish', { id, pid }, key);
        if (applied && result.session?.status !== 'APPLIED') throw Error(changed);
        if (result.session?.status === 'APPLIED') await release(result, 'APPLIED');
      } catch (error) {
        throw Error((applied ? 'Changes were applied to main, but ' : '') + 'the result could not be recorded. Refresh and recover the interrupted session. ' + message(error));
      }
    }
    void win.showInformationMessage('Maintenance changes applied to main. ' + candidate);
  };

  check();
  const panel = win.createWebviewPanel('crucible.maintenanceSession', verification ? 'Crucible Verification Triggers' : 'Crucible Maintenance Session', api.ViewColumn?.Active ?? 1,
    { enableScripts: true, localResourceRoots: [], enableFindWidget: true, retainContextWhenHidden: true });
  panel.onDidDispose(() => { closed = true; });
  let current: { view: MaintenanceState; token: string; enabled: MaintenanceAction[] } | undefined;
  const render = async (error = '') => {
    const enabled: MaintenanceAction[] = ['refresh'];
    let view: MaintenanceState = { base: '' };
    try {
      view = await call('status', {});
      check();
      if (!oid.test(view.base)) throw Error(changed);
      const s = view.session;
      if (!s) enabled.unshift('start');
      else if (!idPattern.test(s.id) || !oid.test(s.base)) throw Error(changed);
      else if (s.status === 'EDITING' || s.status === 'READY') {
        const preview = await call('preview', { id: s.id });
        if (preview.session?.id !== s.id || preview.session.base !== s.base || preview.base !== view.base ||
            !['EDITING', 'READY'].includes(preview.session.status) || !digestPattern.test(preview.digest ?? '') ||
            typeof preview.diff !== 'string' || !preview.files || preview.files.some(f => !s.paths.includes(f))) throw Error(changed);
        view = { ...view, ...preview };
        if (s.base === view.base) {
          enabled.unshift('assist');
          if (preview.session.status === 'EDITING' && (!preview.session.failedDigest || preview.session.failedDigest === preview.digest) && /^\S+ 未完了 検証失敗 \S+/.test(preview.session.log.at(-1) ?? '')) enabled.push('compare');
          if (!verification) enabled.push('repurpose');
          if (!verification && preview.session.paths.length < 32) enabled.push('extend');
          if (s.paths.includes(triggerConfig)) enabled.unshift('editTrigger', 'simulate');
        }
        enabled.push('discard');
        if (s.base === view.base && preview.files.length && preview.diff) {
          enabled.unshift('check');
          if (preview.session.status === 'READY' && oid.test(preview.session.candidate ?? '')) enabled.unshift('merge');
        }
      } else if (['APPLYING', 'CHECKING', 'ASSISTING'].includes(s.status)) enabled.push('recover');
    } catch (cause) {
      error = [error, message(cause), diagnosis].filter(Boolean).join('\n');
    }
    if (closed) return;
    if (!trusted()) { panel.dispose(); return; }
    current = { view, token: nonce(), enabled };
    if (!enabled.includes('simulate') || simulation?.id !== view.session?.id || simulation?.digest !== view.digest) simulation = undefined;
    panel.webview.html = maintenanceHtml(root, view, enabled, current.token, error, verification, simulation?.checks);
  };
  // Draft queries never consume the action nonce. Run one CLI at a time and
  // coalesce pending keystrokes, dropping results from replaced panels/drafts.
  type Draft = Form & { sequence: number; nonce: string };
  let queued: Draft | undefined;
  let planning = false;
  const plan = async (draft: Draft) => {
    queued = draft;
    if (planning) return;
    planning = true;
    try {
      while (queued && current && !closed) {
        const active = current;
        const item = queued;
        queued = undefined;
        const { session, digest } = active.view;
        if (!session || !digest || item.nonce !== active.token) continue;
        const reply = { nonce: active.token, sequence: item.sequence, action: 'capacity' };
        let result: object;
        try {
          check();
          const key = await secrets.get(secretId(session.id));
          if (!key) throw Error('The original approval key is missing. Resume in the VS Code environment where the session started.');
          const args = { id: session.id, digest, message: field(item.instruction), selection: item.selection };
          const { capacity } = await call('context-plan', args, key);
          if (!capacity || !Number.isSafeInteger(capacity.revision)) throw Error('Requires a CLI that can estimate input size.');
          const length = Buffer.from(JSON.stringify({ ...args, revision: capacity.revision })).toString('base64url').length;
          if (length > 6000) throw Error('CLI payload exceeds the limit. Shorten your request or excerpts.');
          result = { ...reply, capacity };
        } catch (cause) { result = { ...reply, error: message(cause) }; }
        if (!queued && !closed && current === active && trusted()) await panel.webview.postMessage(result);
      }
    } finally { planning = false; }
  };
  panel.webview.onDidReceiveMessage(async event => {
    const draft = event as Draft & { action?: string } | null;
    if (draft?.action === 'context-plan') {
      if (current?.enabled.includes('assist') && draft.nonce === current.token && Number.isSafeInteger(draft.sequence)) {
        await plan(draft);
      }
      return;
    }
    const request = event as Form & { nonce?: string; action?: MaintenanceAction } | null;
    if (!current || closed || !request?.action || request.nonce !== current.token || !current.enabled.includes(request.action)) return;
    const { view } = current;
    current = undefined;
    let error = '';
    try { await act(request.action, view, request); }
    catch (cause) { error = message(cause); }
    if (!closed) await render(error);
  });
  await render();
  return panel;
}
