import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { escapeHtml } from '../shared/markdown.js';
import { prepareQualityChange, type QualityPlan } from './quality-change-git.js';
import type { VscodeApi } from '../shared/vscode-api.js';

type Entry = Pick<QualityPlan, 'id' | 'summary' | 'digest'> & { status: string; createdAt: string; commit?: string };
const label: Record<string, string> = { PENDING: 'Awaiting approval', APPLYING: 'In progress', APPLIED: 'Applied', REJECTED: 'Rejected' };

export function qualityChangeHtml(root: string, plan: QualityPlan, diff: string): string {
  const nonce = randomBytes(16).toString('hex');
  const rows = diff.split('\n').map(line => {
    const kind = line.startsWith('diff --git') || line.startsWith('@@') ? 'file' :
      line.startsWith('+') ? 'add' : line.startsWith('-') ? 'remove' : '';
    return '<div class="' + kind + '">' + (escapeHtml(line) || ' ') + '</div>';
  }).join('');
  const commands = plan.commands.length
    ? '<section><strong>Capture and review commands</strong><p>These commands run with your user privileges during future captures and reviews. Applying the configuration does not run them.</p><pre>' +
      escapeHtml(plan.commands.join('\n')) + '</pre></section>' : '';
  return `<!doctype html><html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<style nonce="${nonce}">
body{color:var(--vscode-foreground);background:var(--vscode-editor-background);font:var(--vscode-font-size) var(--vscode-font-family);margin:auto;padding:20px;max-width:1120px;overflow-wrap:anywhere}
h1{font-size:1.4em}h2{font-size:1.1em;margin-top:24px}p{line-height:1.65;white-space:pre-wrap}
small{color:var(--vscode-descriptionForeground)}section{border-left:3px solid var(--vscode-editorWarning-foreground);padding:10px 14px;margin:20px 0}
pre{font:var(--vscode-editor-font-size) var(--vscode-editor-font-family);white-space:pre-wrap;line-height:1.5;unicode-bidi:plaintext}
pre div{padding:0 8px}.file{background:var(--vscode-textCodeBlock-background);color:var(--vscode-textLink-foreground);padding:5px 8px}
.add{background:var(--vscode-diffEditor-insertedTextBackground)}.remove{background:var(--vscode-diffEditor-removedTextBackground)}
footer{display:flex;flex-wrap:wrap;gap:10px;position:sticky;bottom:0;background:var(--vscode-editor-background);border-top:1px solid var(--vscode-panel-border);padding:14px 0}
button{font:inherit;padding:7px 14px;border:0;border-radius:3px;cursor:pointer;color:var(--vscode-button-foreground);background:var(--vscode-button-background)}
button:hover{background:var(--vscode-button-hoverBackground)}#reject{background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground)}
</style></head><body><h1>Quality improvement request</h1><small>${escapeHtml(root)} · main @ ${escapeHtml(plan.head.slice(0, 9))} · ${escapeHtml(plan.sessionId)}</small>
<p>${escapeHtml(plan.summary)}</p>${commands}
${plan.warnings?.length ? '<section>' + escapeHtml(plan.warnings.join('\n')) + '</section>' : ''}
<h2>Files to change: ${plan.files.length} </h2>
<pre>${escapeHtml(plan.files.map(f => (f.before === null ? 'New: ' : 'Update: ') + f.path).join('\n'))}</pre>
<pre aria-label="Diff">${rows}</pre>
<p>Applying commits only this diff to local main. The original chat will sync if it has no changes of its own. Other chats and remotes are unaffected.</p>
<footer><button id="apply">Review for approval</button><button id="reject">Reject request</button><small>Closing this tab leaves the request pending.</small></footer>
<script nonce="${nonce}">const host=acquireVsCodeApi();for(const el of document.querySelectorAll('button'))el.onclick=()=>host.postMessage(el.id);</script></body></html>`;
}

export async function reviewQualityChange(vscode: VscodeApi, root: string, sessionId: string,
  run: (args: string[]) => Promise<string>, valid: () => boolean, requested?: unknown): Promise<void> {
  if (!valid() || !/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId)) throw Error('Open the original chat in a trusted workspace.');
  const win = vscode.window;
  const args = (action: string) => ['quality-change', action, '--session', sessionId];
  const entries = JSON.parse(await run(args('list'))) as Entry[];
  const ref = requested as { sessionId?: string; id?: string } | undefined;
  let entry: Entry | undefined;
  if (requested !== undefined) {
    if (ref?.sessionId !== sessionId || !ref.id || !(entry = entries.find(r => r.id === ref.id))) {
      throw Error('No matching request in this chat.');
    }
  } else {
    if (!entries.length) { void win.showInformationMessage('This chat has no quality improvement requests.'); return; }
    const items = entries.map(r => ({
      label: (label[r.status] ?? '') + ' · ' + r.summary.replace(/\s+/g, ' '),
      description: new Date(r.createdAt).toLocaleString() + ' · ' + r.id.slice(0, 11), entry: r,
    }));
    entry = (await win.showQuickPick(items, { title: 'Quality improvement requests in this chat' }))?.entry;
    if (!entry) return;
  }
  const { id, digest, status, commit } = entry;
  if (!valid() || !/^qc_[a-f0-9]{32}$/.test(id) || !/^[a-f0-9]{64}$/.test(digest)) throw Error('Could not verify the request target.');
  if (status !== 'PENDING') {
    void win.showInformationMessage('Quality improvement request: ' + label[status] + '.' + (commit ? ' ' + commit : ''));
    return;
  }
  const call = async (action: string, token?: string) => JSON.parse(await run([
    ...args(action), '--id', id, '--digest', digest, ...(token ? ['--claim', token] : []),
  ]));
  const confirm = async (message: string, detail: string, action: string) =>
    await win.showWarningMessage(message, { modal: true, detail }, action) === action;
  const reject = async (detail: string) => {
    if (await confirm('Reject this request?', detail, 'Reject') && valid()) {
      await call('reject');
      void win.showInformationMessage('Quality improvement request rejected.');
      return true;
    }
    return false;
  };
  if (!win.createWebviewPanel) throw Error('Could not display the diff.');
  let plan: QualityPlan;
  let preview: Awaited<ReturnType<typeof prepareQualityChange>>;
  let closed = false, busy = false;
  const stillOpen = () => !closed && valid();
  try {
    plan = await call('preview') as QualityPlan;
    if (plan.id !== id || plan.sessionId !== sessionId || plan.digest !== digest) throw Error('The request changed.');
    preview = await prepareQualityChange(root, plan, stillOpen);
  } catch (error) {
    if (!valid()) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    if (await win.showWarningMessage('Could not apply the quality improvement.', { modal: true, detail: reason }, 'Consider rejecting') === 'Consider rejecting') {
      await reject(entry.summary);
    }
    return;
  }
  const panel = win.createWebviewPanel('crucible.qualityChange', 'Quality improvement request', vscode.ViewColumn?.Active ?? 1,
    { enableScripts: true, localResourceRoots: [], enableFindWidget: true });
  panel.onDidDispose(() => { closed = true; if (!busy) void preview.dispose(); });
  panel.webview.onDidReceiveMessage(async action => {
    if (busy || closed || (action !== 'apply' && action !== 'reject')) return;
    busy = true;
    let token: string | undefined, sha: string | undefined;
    try {
      if (!stillOpen()) throw Error('Open the original chat and review the request again.');
      if (action === 'reject') {
        if (await reject(plan.summary)) panel.dispose();
        return;
      }
      if (plan.commands.length && !await confirm('Allow these commands for future captures and reviews?',
        'Commands run with your user privileges. Only allow commands you trust.\n\n' + plan.commands.join('\n'), 'Review commands and continue')) return;
      if (!stillOpen() || !await confirm('Approve this diff and commit it to local main?',
        [root, 'Chat ' + sessionId, 'main @ ' + plan.head.slice(0, 10), ...plan.files.map(f => f.path),
          'The original chat will sync if it has no changes of its own. Nothing will be pushed.'].join('\n'), 'Approve and apply') || !stillOpen()) return;
      const result = await call('claim');
      token = result.claim;
      if (!token || !/^[a-f0-9]{32}$/.test(token) || !isDeepStrictEqual(plan, result.plan) || !stillOpen()) {
        throw Error('The request or its target changed after approval.');
      }
      sha = await preview.apply();
      const receipt = await call('finish', token);
      if (receipt.commit !== sha) throw Error('Could not verify the commit record.');
      let synced = false;
      if (stillOpen()) {
        try {
          synced = JSON.parse(await run(['chat-wt', 'sync', sessionId, '--json', '--clean-only', '--expected-sha', plan.head, '--base', sha])).ok === true;
        } catch { /* leave independent work untouched */ }
      }
      void win.showInformationMessage('Quality improvement applied to main.' + sha.slice(0, 10) +
        (synced ? ' Original chat synced.' : ' Sync pending. Use Update from main in the original chat if needed.'));
      panel.dispose();
    } catch (error) {
      if (!sha && token && /^[a-f0-9]{32}$/.test(token)) await call('release', token).catch(() => undefined);
      void win.showErrorMessage((sha ? 'Changes are already on main.' + sha + ' ' : '') + (error instanceof Error ? error.message : String(error)));
      panel.dispose();
    } finally {
      busy = false;
      if (closed) await preview.dispose();
    }
  });
  panel.webview.html = qualityChangeHtml(root, plan, preview.diff);
}
