import { capacityHtml, capacityScript } from './maintenance-capacity.js';
import { simulationHtml, triggerConfig, type VerificationPlan } from '../quality/verification-triggers.js';
import { escapeHtml } from '../shared/markdown.js';

const labels = {
  EDITING: 'Editing', CHECKING: 'Verifying and reviewing', ASSISTING: 'AI working', READY: 'Awaiting approval to apply',
  APPLYING: 'Checking changes', APPLIED: 'Applied', DISCARDED: 'Discarded', RELEASED: 'Access ended · worktree retained',
};

export interface MaintenanceSession {
  id: string;
  purpose: string;
  paths: string[];
  base: string;
  status: keyof typeof labels;
  createdAt: string;
  updatedAt: string;
  candidate?: string;
  failedDigest?: string;
  log: string[];
}

export interface MaintenanceState {
  base: string;
  session?: MaintenanceSession;
  history?: MaintenanceSession[];
  directory?: string;
  diff?: string;
  digest?: string;
  files?: string[];
  additional?: { steps: { name: string; command: string }[]; token: string };
  plan?: VerificationPlan;
  capacity?: { revision: number };
}

export const actions = {
  repurpose: 'Change goal', compare: 'Compare with original main', extend: 'Add permitted files', start: 'Start new session', assist: 'Ask AI', check: 'Review diff and verify', merge: 'Review changes for main',
  editTrigger: 'Edit verification triggers', simulate: 'Preview verification targets',
  recover: 'Recover interrupted session', discard: 'Confirm discard', refresh: 'Refresh',
};
export type MaintenanceAction = keyof typeof actions;

function details(s: MaintenanceSession) {
  return [s.id, s.updatedAt, 'Original main: ' + s.base, ...(s.candidate ? ['Verification target: ' + s.candidate] : []),
    'Permitted files ' + s.paths.length, ...s.paths, '', ...s.log].join('\n');
}

export function maintenanceHtml(root: string, view: MaintenanceState, enabled: MaintenanceAction[], nonce: string, error: string,
  verification = false, checks?: VerificationPlan['checks']) {
  const s = view.session;
  const h = escapeHtml;
  const button = (key: MaintenanceAction) => enabled.includes(key) ? '<button id="' + key + '">' + actions[key] + '</button>' : '';
  const buttons = enabled.filter(key => !['start','repurpose','extend','assist','discard'].includes(key)).map(button).join('');
  const last = s?.failedDigest && s.failedDigest !== view.digest ? '' : s?.log.at(-1) ?? '';
  const failure = error || last.match(/^\S+ 未完了 ([\s\S]+)/)?.[1] || '';
  const summary = failure.split('\n')[0]!.split(/[✔✖]/)[0]!.slice(0, 160);
  const cause = failure.split('\n').find(l => /^\s*\w*Error\b/.test(l));
  const paths = '<label>Target files<textarea id="paths" rows="4" required placeholder="docs/ontology/app.md&#10;scripts/check.mjs"></textarea></label><small>Enter up to 32 relative paths, separated by commas or newlines.</small>';
  const purposeForm = s && enabled.includes('repurpose') ? '<details><summary>Change maintenance goal</summary>' +
    '<label>New goal<textarea id="purpose" rows="4" required maxlength="2000">' + h(s.purpose) + '</textarea></label>' +
    '<p>Changes and permissions are retained. Both versions of the goal are recorded. Verification must run again after the change.</p>' + button('repurpose') + '</details>' : '';
  const scope = enabled.includes('extend') ? '<details id="expand"><summary>+ Add permitted files</summary>' + paths +
    '<label>Reason for adding files<textarea id="reason" rows="2" required maxlength="500" placeholder="Example: Fix the test configuration reference found during verification"></textarea></label>' +
    '<p>Changes and history are retained. Verification must run again after files are added.</p>' + button('extend') + '</details>' : '';
  const start = enabled.includes('start') ? '<section><h2>New maintenance session</h2><label>Goal<textarea id="purpose" required rows="2" maxlength="2000" placeholder="Which settings do you want to change, and why?">' +
    (verification ? 'Configure verification triggers' : '') + '</textarea></label>' + (verification ? '<p>Target: crucible.config.json</p>' : paths) +
    '<p>A dedicated worktree will be created after confirmation. Regular chat permissions are unchanged.</p>' + button('start') + '</section>' : '';
  const diff = view.diff && view.diff.split(/(?=^diff --git )/m).map((chunk, index) => {
    const lines = chunk.split('\n');
    const hunk = lines.findIndex(line => line.startsWith('@@'));
    const count = (prefix: string) => hunk < 0 ? 0 : lines.slice(hunk).filter(line => line.startsWith(prefix)).length;
    const name = lines[0]?.startsWith('diff --git ') ? lines[0].split(' b/').at(-1)! : view.files?.[index] ?? 'Diff';
    return '<details class="patch"><summary>' + h(name) + ' <small>+' + count('+') + ' −' + count('-') +
      '</small></summary><pre aria-label="Diff">' + lines.map(line => {
      const kind = line.startsWith('diff --git') || line.startsWith('@@') ? 'file' :
        line.startsWith('+') ? 'add' : line.startsWith('-') ? 'remove' : '';
      return '<div class="' + kind + '">' + (h(line) || ' ') + '</div>';
    }).join('') + '</pre></details>';
  }).join('');
  const history = view.history?.filter(row => row.id !== s?.id).map(row =>
    '<details><summary>' + h([labels[row.status], row.updatedAt, row.purpose].join(' ')) +
    '</summary><pre>' + h(details(row)) + '</pre></details>').join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<style nonce="${nonce}">
body{max-width:1080px;margin:auto;padding:20px;line-height:1.55;overflow-wrap:anywhere;font:var(--vscode-font-size,14px)/1.55 var(--vscode-font-family,sans-serif)}
h1{font-size:1.45em;display:flex;align-items:center;flex-wrap:wrap;gap:12px}h2{font-size:1.12em;margin-top:1.6em}
.status{font-size:.72em;font-weight:500;color:var(--vscode-badge-foreground,#fff);background:var(--vscode-badge-background,#395e83);border-radius:4px;padding:2px 8px}
small{color:var(--vscode-descriptionForeground,#58616c)}
pre{font:var(--vscode-editor-font-size,13px)/1.6 var(--vscode-editor-font-family,monospace);white-space:pre-wrap;padding:12px;background:var(--vscode-textCodeBlock-background,#f1f4f8);tab-size:4}
.add{background:var(--vscode-diffEditor-insertedTextBackground,#d4f4dd)}.remove{background:var(--vscode-diffEditor-removedTextBackground,#ffe0dd)}
.file{color:var(--vscode-textLink-foreground,#245398)}.warning{border-left:3px solid var(--vscode-editorWarning-foreground,#b26809);padding:8px 14px;white-space:pre-wrap}
nav{position:sticky;bottom:0;padding:12px 0;display:flex;gap:8px;flex-wrap:wrap;background:var(--vscode-editor-background,#fff);border-top:1px solid var(--vscode-panel-border,#dee1e6)}
button{background:var(--vscode-button-background,#1767a4);color:var(--vscode-button-foreground,#fff);border:1px solid transparent;border-radius:3px;cursor:pointer;padding:6px 12px}
button:hover{background:var(--vscode-button-hoverBackground,#175789)}button:focus-visible{outline:1px solid var(--vscode-focusBorder,#1767a4)}
nav button:not(:first-child),#refresh,#discard{background:var(--vscode-button-secondaryBackground,#e7ebf2);color:var(--vscode-button-secondaryForeground,#1a324d)}
button:disabled{opacity:.65;cursor:wait}summary{cursor:pointer;padding:6px 0}
table{border-collapse:collapse;table-layout:fixed;width:100%}td,th{text-align:left;vertical-align:top;padding:8px;border-bottom:1px solid var(--vscode-panel-border,#dee1e6)}
td strong{color:var(--vscode-editorWarning-foreground,#b26809)}
@media(max-width:680px){
  table,tbody,tr,td,th{display:block}thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
  tr{margin:14px 0}th{background:var(--vscode-textCodeBlock-background,#f1f4f8)}
  td::before{display:block;font-weight:600;margin-bottom:4px;content:"Original main"}
  td:last-child::before{content:"Current candidate"}
}
*{box-sizing:border-box}
body{padding:16px 22px 48px}
h1,h2,p{margin:8px 0 12px}h2{font-size:1em}
section,details,.warning{background:var(--vscode-sideBar-background,#f6f7fa);border:1px solid var(--vscode-panel-border,#ddd);border-radius:6px;padding:12px 16px;margin:10px 0}
summary{font-weight:600;padding:2px}textarea{font-weight:400}small{font-weight:400}
nav{top:0;bottom:auto;z-index:1;margin:12px 0;border-bottom:1px solid var(--vscode-panel-border,#ddd)}
label{display:block;font-weight:600;margin:12px 0 6px}
textarea{display:block;resize:vertical;width:100%;margin-top:6px;padding:10px;font:inherit;font-weight:400;border:1px solid var(--vscode-input-border,#888);border-radius:4px;background:var(--vscode-input-background,#fff);color:var(--vscode-input-foreground,#222)}
.capacity{margin:12px 0;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.capacity progress{width:100%;height:8px;accent-color:var(--vscode-progressBar-background,#1773bf)}
#parts>div{display:flex;justify-content:space-between;gap:12px;padding:3px 0}
#parts>div span:last-child{white-space:nowrap}
#advice:not(:empty){border-left:3px solid var(--vscode-editorWarning-foreground,#b26809);padding:6px 10px;margin:6px 0}
#assist:disabled{cursor:not-allowed}
.target{display:flex;gap:6px;flex-wrap:wrap}.target input{flex:1;min-width:130px}
.target input,.target select{font:inherit;padding:6px;color:var(--vscode-input-foreground);background:var(--vscode-input-background);border:1px solid var(--vscode-input-border,#888)}
textarea:focus,summary:focus-visible{outline:1px solid var(--vscode-focusBorder,#1767a4)}
.warning{border-left:4px solid var(--vscode-errorForeground,#c42b22);white-space:normal}
.warning details,.patch{background:transparent;border:0;border-top:1px solid var(--vscode-panel-border,#ddd);border-radius:0;padding:10px 0 0}
pre{overflow:auto;max-height:42vh;margin:8px 0}
.patch pre{white-space:pre;max-height:55vh}.patch pre div{min-width:max-content}
#discard{color:var(--vscode-errorForeground,#c42b22)}
.grid{display:grid;grid-template-columns:minmax(0,3fr) minmax(0,2fr);gap:14px}
.grid>*{min-width:0}
@media(max-width:760px){.grid{display:block}body{padding:10px}nav{position:static}section,details{padding:10px}}
</style></head><body>
<h1>Maintenance session <span class="status">${s ? labels[s.status] : 'Not started'}</span></h1>
<small>${h(root)} main @ ${h(view.base.slice(0,10))}</small>
${s ? '<h2>' + h(s.purpose) + '</h2>' : ''}
<nav>${buttons}<span role="status"></span></nav>
${failure ? '<section class="warning" role="alert"><strong>' + h(summary) + '</strong>' +
  (cause ? '<p>' + h(cause.slice(0,300)) + '</p>' : '') +
  '<details><summary>Show logs</summary><pre>' + h(failure) + '</pre></details></section>' : ''}
${start}
${verification && s && !s.paths.includes(triggerConfig) ? '<p>Open a maintenance session and add crucible.config.json.</p>' : ''}
${checks ? simulationHtml(checks) : ''}
${s ? (view.base !== s.base && s.status !== 'APPLYING' ? '<p class="warning">Main has changed. Save the diff and start again from the latest main.</p>' : '') +
  (enabled.includes('recover') ? '<p>Refresh while work is running. Only recover after an interruption.</p>' : '') +
  '<div class="grid"><div>' +
  (view.digest ? '<section><h2>Changed files: ' + view.files!.length + '</h2>' + (diff || 'No changes.') + '</section>' : '') +
  (enabled.includes('assist') ? '<section><h2>Files for this AI request</h2><small>Leave blank for the entire file. Separate function names or line ranges with commas. Verification and independent review cover all changes.</small>' +
    s.paths.map((path, i) => '<label for="part' + i + '">' + h(path) + '</label><div class="target"><select id="role' + i + '" aria-label="' + h(path) + ' role"><option value="edit">Edit</option><option value="read">Read only</option><option value="skip">Skip this time</option></select>' +
      '<input id="part' + i + '" maxlength="512" placeholder="' + (path.endsWith('.md') ? 'section:Heading or 10-30' : path.endsWith('.json') ? '/subsystems/id=flora/globs or 10-30' : 'Function name or 10-30') + '"></div>').join('') +
    '<label>AI request<textarea id="instruction" required rows="4" maxlength="4000" placeholder="Describe what to investigate or change"></textarea></label>' + capacityHtml + button('assist') + '</section>' : '') +
  '</div><div>' + purposeForm + scope + '<details open><summary>Permitted files: ' + s.paths.length + ' / 32</summary><pre>' + h(s.paths.join('\n')) + '</pre></details>' +
  '<details><summary>Session and dedicated worktree</summary><pre>' + h([s.id,view.directory,s.base,s.candidate,view.digest].filter(Boolean).join('\n')) + '</pre></details></div></div>' +
  '<h2>Activity log</h2>' + [...s.log].reverse().map((entry,i) => '<details' + (!i && /^\S+ (AI |開始時の main で)/.test(entry) ? ' open' : '') +
  '><summary>' + h(entry.split('\n')[0]!.slice(0,84)) + '</summary><pre>' + h(entry) + '</pre></details>').join('') +
  (enabled.includes('discard') ? '<details><summary>End maintenance</summary><p>Discarding deletes the dedicated worktree and generated artifacts.</p>' + button('discard') + '</details>' : '') : ''}
${history ? '<h2>Recent history</h2>' + history : ''}
<script nonce="${nonce}">
const host=acquireVsCodeApi(), buttons=document.querySelectorAll('button'), fields=document.querySelectorAll('textarea,.target input,.target select');
const digest='${view.digest?.replace(/[^a-f0-9]/g, '') ?? ''}';
const key='${s?.id.replace(/[^a-z0-9_]/gi, '') ?? 'new'}-${s?.paths.length ?? 0}-${verification}', saved=host.getState();
const expand=document.getElementById('expand');
const session=key.split('-')[0];
function save(){
 const values={};for(const f of fields)values[f.id]=f.value;
 host.setState({key,session,digest,values,original:document.getElementById("purpose")?.defaultValue,open:expand?.open});
}
if(saved?.key===key&&expand)expand.open=!!saved.open;
if(expand)expand.ontoggle=save;
for(const f of fields){
 if(((saved?.key===key&&(f.id!=='purpose'||saved.original===f.defaultValue))||(saved?.session===session&&f.id==='instruction'))&&typeof saved.values?.[f.id]==='string')f.value=saved.values[f.id];
 if(saved?.session===session && f.id.startsWith('role') && saved.values?.role0){
   f.value=saved.values[f.id]||'skip';
 }
 f.oninput=save;
}
const targets=[...document.querySelectorAll('.target')];
for(const row of targets){
 const role=row.querySelector('select'), part=row.querySelector('input');
 if(saved?.session===session && saved.values?.[part.id]){
   part.value=saved.values[part.id];
   if(saved.digest!==digest && /(^|,)\\s*[0-9]/.test(part.value))role.value='skip';
 }
 const update=()=>{part.disabled=role.value==='skip';};
 update();role.onchange=()=>{update();save();};
}
const panelToken='${nonce}';
${capacityScript}
for(const b of buttons)b.onclick=()=>{
 const data={};
 if(b.id==='assist'){
   if(revision===undefined||assist.disabled)return;
   data.selection=selection();data.revision=revision;
 }
 for(const id of ({repurpose:['purpose'],start:['purpose','paths'],extend:['paths','reason'],assist:['instruction']}[b.id]||[])){
   const f=document.getElementById(id);if(!f)continue;
   if(!f.reportValidity())return;
   data[id]=f.value;
 }
 sending=true;save();
 for(const item of buttons)item.disabled=true;
 document.querySelector('[role=status]').textContent=b.id==='check'?'Approving and running full verification and independent review…':b.id==='assist'?'Processing AI request…':'Working…';
 host.postMessage({nonce:'${nonce}',action:b.id,...data});
}</script>
</body></html>`;
}
