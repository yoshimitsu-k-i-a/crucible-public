import { commitWorkerOutput } from './worker-output.js';
import * as fs from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { executePlan, validatePlan } from './project-broker.js';
import type { VscodeApi } from '../shared/vscode-api.js';

const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const invalid = () => Error('Check the project worker definition, paths and inputs.');
const png = Buffer.from('89504e470d0a1a0a','hex');
function directory(root: string, path: string, create = false) {
  let current = fs.realpathSync.native(resolve(root));
  for (const part of path.split('/')) {
    if (!/^[a-z0-9_.-]+$/i.test(part) || /[.]$/.test(part) || /^(?:con|nul|aux|prn|lpt\d|com\d)(?:\.|$)/i.test(part)) throw invalid();
    current = join(current,part);
    if (create && !fs.existsSync(current)) fs.mkdirSync(current);
    if (!fs.existsSync(current)) throw Error('A required project worker folder is missing.'+path);
    if (!fs.lstatSync(current).isDirectory() || relative(current,fs.realpathSync.native(current))) throw invalid();
  }
  return current;
}
function read(file: string, limit = 65536) {
  const s = fs.lstatSync(file);
  if (!s.isFile() || s.nlink !== 1 || s.size > limit) throw invalid();
  return fs.readFileSync(file);
}
function asset(path: string) {
  if (!/^(?:[a-z0-9_-]+\/)+[a-z0-9_-][a-z0-9_.-]*\.(?:png|glb)$/i.test(path)) throw invalid();
  const parts = path.split('/');
  if (parts.some(p => /^(con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(p))) throw invalid();
  const name = parts.pop()!;
  return { parts, name };
}
function target(root: string, path: string, create = false) {
  const { parts,name } = asset(path);
  return join(directory(root, parts.join('/'),create),name);
}
function running(pid: unknown) {
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid,0); return true; } catch { return false; }
}
function request(root: string, sessionId: string, id: string) {
  if (!/^s-[a-z0-9-]+$/.test(sessionId) || !/^[a-z][a-z0-9-]{0,47}$/.test(id)) throw invalid();
  const file = join(directory(root,'.crucible-runtime/project-workers/'+sessionId), id+'.json');
  const state = JSON.parse(read(file).toString());
  const raw = read(join(directory(root,'.crucible/workers/'+id),'worker.json'));
  const { d,plan } = validateWorker(raw,id);
  return toRequest(file,state,raw,d,plan,sessionId,id);
}
export function validateWorker(raw:Buffer,id:string) {
  const d = JSON.parse(raw.toString());
  if (raw.length > 65536 || !/^[a-z][a-z0-9-]{0,47}$/.test(id) ||
      typeof d.secret !== 'string' || typeof d.unit !== 'string' || d.description?.length > 240 ||
      /[\u202a-\u202e\u2066-\u2069]/.test(JSON.stringify(d))) throw invalid();

  if (d.id !== id || !Array.isArray(d.inputs) || !d.inputs.length || d.inputs.length > 8 ||
      !d.inputs.every((p: unknown) => typeof p === 'string' && p.endsWith('.png')) ||
      typeof d.output !== 'string' || !d.output.endsWith('.glb') && !d.output.endsWith('.png') ||
      !Number.isFinite(d.cost) || d.cost < 0 || !/^[a-zA-Z]{1,16}$/.test(d.unit) ||
      typeof d.description !== 'string' || !/^[A-Z][A-Z0-9_]{1,63}$/.test(d.secret)) throw invalid();
  const plan = validatePlan(d.plan);
  const refs:string[] = [];
  JSON.stringify(plan.body,(_,v:unknown)=>{
    if (typeof v === 'string' && v.startsWith('$input')) refs.push(v);
    return v;
  });
  if (refs.length !== d.inputs.length || !d.inputs.every((_:string,i:number)=>refs.includes('$input'+i)) ||
      new Set(d.inputs).size !== d.inputs.length || d.inputs.includes(d.output)) throw invalid();
  for (const path of [...d.inputs,d.output]) asset(path);
  return {d,plan};
}
function toRequest(file:string,state:{digest:string;status:string;pid?:number;job?:string;detail?:string;fingerprint?:string},raw:Buffer,d:ReturnType<typeof validateWorker>['d'],
  plan:ReturnType<typeof validatePlan>,sessionId:string,id:string) {
  if (state.digest !== hash(raw)) throw Error('Registration changed. Refresh the request.');
  if (state.status === 'RUNNING' && !running(state.pid)) {
    state.status = state.job ? 'RESUMABLE' : 'UNKNOWN';
    state.detail = state.job ? 'Download can resume' : 'Confirm submission status with the service';
  }
  const row = { id, sessionId, description: String(d.description).slice(0,240), status: String(state.status),
    detail: String(state.detail || new URL(plan.submit).hostname), cost: Number(d.cost), unit: String(d.unit),
    inputs: d.inputs as string[], output: d.output as string };
  return { file, state, plan, row, secret: String(d.secret) };
}
export function workerRows(root: string, sessionId: string) {
  if (!/^s-[a-z0-9-]+$/.test(sessionId)) return [];
  try {
    const dir = directory(root,'.crucible-runtime/project-workers/'+sessionId);
    return fs.readdirSync(dir).filter(n => n.endsWith('.json')).slice(0,64).flatMap(n => {
      try {
        const { row } = request(root,sessionId,n.slice(0,-5));
        return [row];
      } catch { return []; }
    });
  } catch { return []; }
}

export async function reviewProjectWorker(vscode: VscodeApi, root: string, sid: string, id: string,
  valid: () => boolean, refresh: () => void, execute = executePlan, recover = false) {
  function check() {
    if (!valid() || vscode.workspace.isTrusted !== true) throw Error('Review this in the original chat in a trusted workspace.');
  }
  check();
  const { file, state, row, plan, secret } = request(root,sid,id);
  if (recover && (row.status !== 'UNKNOWN' || state.job != null)) throw invalid();
  const resume = recover || row.status === 'RESUMABLE';
  if (!resume && row.status !== 'PENDING') throw invalid();
  const tree = () => directory(root,'.crucible-runtime/worktrees/chat-'+sid);
  const snapshot = () => {
    const worktree = tree();
    let budget = 32 << 20;
    const inputs = row.inputs.map(path => {
      const file = target(worktree,path);
      if (!fs.existsSync(file)) throw Error('Prepare the input images first.'+path);
      const data = read(file,budget);
      if (!data.subarray(0,8).equals(png)) throw invalid();
      budget -= data.length;
      return data;
    });
    return { inputs, fingerprint: hash(JSON.stringify([state.digest,inputs.map(hash)])) };
  };
  const { inputs, fingerprint } = snapshot();
  if (resume && state.fingerprint !== fingerprint) throw invalid();
  let jobId = state.job;
  if (recover) {
    const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
    const validateInput = (value:string) => uuid.test(value) || (/^JOB:[A-Za-z0-9_-]{1,256}$/.test(value) &&
      !/^JOB:(?:msy_|sk[-_]|gh[pousr]_|github_pat_|AIza|AKIA|Bearer)/i.test(value))
      ? undefined : 'Enter a UUID or JOB: followed by the job ID. Never enter an API key.';
    const value = await vscode.window.showInputBox({
      prompt: new URL(plan.submit).origin+' — Enter the existing job ID from the service (no API keys, no resubmission)',
      placeHolder:'UUID or JOB:job-1', validateInput
    });
    check();
    if (!value) return;
    if (validateInput(value)) throw invalid();
    jobId = value.replace(/^JOB:/, "");
  }
  if (resume && (typeof jobId !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(jobId))) throw invalid();
  const detail = [tree(), 'After download, Crucible checks SHA-256, commits only the new artifact to the dedicated chat branch and resumes verification.', 'Send to '+plan.submit, 'Download from '+plan.downloadHosts.join(', '),
    resume ? 'Download existing job only (no resubmission). Job ID '+jobId : 'One new submission. The price is an estimate from the configuration. The provider does not guarantee a spending limit.',
    'Estimate '+row.cost+' '+row.unit, 'Save to '+row.output,
    ...row.inputs.map((p,i)=>p+'  SHA256 '+hash(inputs[i]!)), JSON.stringify(plan,null,2)].join('\n');
  if (detail.length > 9000) throw invalid();
  const approve = resume ? 'Resume download' : 'Approve registration and submit once';
  const choice = await vscode.window.showWarningMessage('Project worker '+id+' · '+sid,
    { modal:true, detail }, approve, 'Open input images', ...(resume ? [] : ['Reject']));
  check();
  if (choice === 'Open input images') {
    for (const path of row.inputs) await vscode.commands.executeCommand('vscode.open',vscode.Uri.file(target(tree(),path)),{preview:false});
    return;
  }
  if (choice !== approve && (resume || choice !== 'Reject')) return;
  const token = choice === approve ? await vscode.window.showInputBox({password:true,
    prompt:new URL(plan.submit).origin+' Project-specific '+secret+' (one use only, never saved)'}) : '';
  if (choice === approve && !token) return;
  check();
  if (snapshot().fingerprint !== fingerprint || JSON.stringify(request(root,sid,id).state) !== JSON.stringify(state))
    throw Error('Approval details changed. Review them again.');
  if (choice !== approve) {
    const tmp = file+'.'+randomUUID();
    fs.writeFileSync(tmp,JSON.stringify({...state,status:'REJECTED',detail:'Rejected'}),{flag:'wx'});
    fs.renameSync(tmp,file);
    refresh();
    return;
  }
  const output = target(tree(),row.output,true);
  if (fs.existsSync(output)) throw Error('Output already exists. No files were overwritten.');
  const claim = file+'.'+fingerprint+(resume ? '.resume' : '.submit');
  if (resume && fs.existsSync(claim) && !running(JSON.parse(read(claim).toString()).pid)) fs.unlinkSync(claim);
  fs.writeFileSync(claim,JSON.stringify({ at:new Date().toISOString(),fingerprint,choice,pid:process.pid }),{flag:'wx'});
  function update(status:string, detail:string) {
    const tmp = file+'.'+randomUUID();
    Object.assign(state,{status,detail,fingerprint,pid:process.pid,updatedAt:new Date().toISOString()});
    fs.writeFileSync(tmp,JSON.stringify(state),{flag:'wx'});
    fs.renameSync(tmp,file);
    refresh();
  }
  try {

    update('RUNNING',resume?'Resuming download':'Submitting');
    const bytes = await execute(plan,inputs,token!,job => {
      state.job = job;
      update('RUNNING','External job '+job);
    },resume ? jobId : undefined);
    if (!bytes.subarray(0,row.output.endsWith('.png')?8:4).equals(row.output.endsWith('.png')?png:Buffer.from('glTF'))) throw invalid();
    if (target(tree(),row.output) !== output || snapshot().fingerprint !== fingerprint ||
        request(root,sid,id).state.job !== state.job || !vscode.workspace.isTrusted) throw invalid();
    const tmp = output+'.'+randomUUID();
    fs.writeFileSync(tmp,bytes,{flag:'wx'});
    try { fs.linkSync(tmp,output); } finally { fs.unlinkSync(tmp); }
    if (recover && jobId) state.job = jobId;
    const digest = hash(bytes);
    const receipt = row.output+' SHA256 '+digest;
    update('RUNNING','Saved, committing '+receipt);
    try {
      const commit = await commitWorkerOutput(root,tree(),sid,row.output,digest,bytes,() => {
        const current = request(root,sid,id).state;
        if (!vscode.workspace.isTrusted || target(tree(),row.output) !== output ||
            snapshot().fingerprint !== fingerprint || JSON.stringify(current) !== JSON.stringify(state) ||
            hash(read(output,bytes.length)) !== digest) throw invalid();
      });
      update('SUCCEEDED','Committed '+commit+' '+receipt);
    } catch {
      const message = 'Downloaded. Do not resubmit. Check the automatic commit in the dedicated worktree.'+receipt;
      update('FAILED',message);
      throw Error(message);
    }
    return row.output;
  } catch (error) {
    if (state.status === 'FAILED') throw error;
    update(state.job?'RESUMABLE':'UNKNOWN',recover?'Could not download the existing job. Check the ID, API key and expiration. No resubmission was made.':state.job?'Download incomplete · '+state.job:'Submission status unknown. Do not resubmit. Check with the service.');
    throw Error('Project worker did not finish. Crucible will not resubmit automatically.');
  } finally {
    if (resume) fs.unlinkSync(claim);
  }
}
