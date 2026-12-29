import { execFileSync } from 'node:child_process';
function git(cwd:string,...args:string[]) { return execFileSync('git',args,{cwd,windowsHide:true,encoding:'utf8'}).trim(); }
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { projectWorkers } from '../../../src/execution/workers/project-workers.js';
import { handleMcpJsonRpcRequest } from '../../../src/orchestration/dispatch/orchestrator-mcp.js';
import { workerRows, reviewProjectWorker } from '../../../vscode-extension/src/orchestration/project-worker.js';
import { executePlan } from '../../../vscode-extension/src/orchestration/project-broker.js';
import type { VscodeApi } from '../../../vscode-extension/src/shared/vscode-api.js';

const id = 'meshy', sid = 's-a', manifest = '.crucible/workers/meshy/worker.json';
const raw = fs.readFileSync('tests/execution/workers/fixtures/meshy.json');
const d = JSON.parse(raw.toString());
let root: string, tree: string;
const png = Buffer.from('89504e470d0a1a0a','hex');
function write(file:string,data:Buffer) {
  fs.mkdirSync(dirname(file),{recursive:true});
  fs.writeFileSync(file,data);
}
beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(),'project-worker-'));
  tree = join(root,'.crucible-runtime/worktrees/chat-'+sid);
  git(root,'init','-q');
  git(root,'config','user.name','Fixture');
  git(root,'config','user.email','test@example.org');
  git(root,'commit','-qm','init','--allow-empty');
  git(root,'worktree','add','-qb','crucible/chat-'+sid,tree);
  write(join(root,manifest),raw);
  for (const input of d.inputs) write(join(tree,input),png);
});
afterEach(()=>fs.rmSync(root,{recursive:true,force:true}));
function fixture() {
  const dialog = vi.fn(async (_title:string,_opts:unknown,first:string)=>first);
  const input = vi.fn(async ()=>'mock-secret');
  const api = {workspace:{isTrusted:true},window:{showWarningMessage:dialog,showInputBox:input}} as unknown as VscodeApi;
  const transport = vi.fn<typeof fetch>();
  const run = (recover = false) => reviewProjectWorker(api,root,sid,id,()=>true,()=>{},
    (p,i,s,cb,resume)=>executePlan(p,i,s,cb,resume,transport),recover);
  return {dialog,input,transport,run};
}
it('discovers a project definition, binds an MCP request, resumes without paying twice and delivers to the originating chat',async()=>{
  expect(projectWorkers(root,sid)).toMatchObject([{status:'AVAILABLE'}]);
  const msg = {jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'coord_request_project_worker',arguments:{id}}};
  handleMcpJsonRpcRequest(root,msg,{env:{}});
  expect(workerRows(root,sid)).toEqual([]);
  handleMcpJsonRpcRequest(root,msg,{sessionId:sid});
  expect(workerRows(root,sid)).toMatchObject([{status:'PENDING'}]);
  expect(workerRows(root,'s-b')).toEqual([]);
  const f = fixture();
  f.transport.mockResolvedValueOnce(Response.json({id:'job-1'})).mockRejectedValueOnce(Error('timeout'))
    .mockResolvedValueOnce(Response.json({status:'SUCCEEDED',output:{model_urls:{glb:'https://assets.meshy.ai/out.glb'}}}))
    .mockResolvedValueOnce(new Response('glTFmock'));
  await expect(f.run()).rejects.toThrow();
  expect(projectWorkers(root,sid,id)).toMatchObject([{status:'RESUMABLE'}]);
  write(join(tree,'other'),png);
  git(tree,'add','other');
  expect(await f.run()).toBe(d.output);
  expect(git(tree,'show','HEAD:'+d.output)).toBe('glTFmock');
  expect(git(tree,'diff','--cached','--name-only')).toBe('other');
  expect(git(tree,'status','--porcelain','--',d.output)).toBe('');
  expect(fs.readFileSync(join(tree,d.output),'utf8')).toBe('glTFmock');
  expect(projectWorkers(root,sid,id)).toMatchObject([{status:'SUCCEEDED'}]);
  await expect(f.run()).rejects.toThrow();
  expect(f.transport.mock.calls.map(c=>c[1]?.method)).toEqual(['POST','GET','GET','GET']);
  expect(JSON.stringify(workerRows(root,sid))).not.toContain('mock-secret');
});
it('blocks a changed input, changed definition, untrusted workspace and rejection before sending',async()=>{
  projectWorkers(root,sid,id);
  const f = fixture();
  f.input.mockImplementationOnce(async()=>{write(join(tree,d.inputs[0]),Buffer.concat([png,png]));return 'key';});
  await expect(f.run()).rejects.toThrow(/Approval details changed/);
  f.dialog.mockResolvedValueOnce('Reject');
  await f.run();
  expect(workerRows(root,sid)[0]?.status).toBe('REJECTED');
  projectWorkers(root,sid,id);
  await expect(reviewProjectWorker({workspace:{isTrusted:false}} as VscodeApi,root,sid,id,()=>true,()=>{})).rejects.toThrow();
  write(join(root,manifest),Buffer.concat([raw,Buffer.from(' ')]));
  await expect(f.run()).rejects.toThrow();
  expect(f.transport).not.toHaveBeenCalled();
});
it('never resubmits an unknown outcome',async()=>{
  projectWorkers(root,sid,id);
  const f = fixture();
  f.transport.mockRejectedValue(Error('timeout'));
  await expect(f.run()).rejects.toThrow();
  expect(projectWorkers(root,sid,id)).toMatchObject([{status:'UNKNOWN'}]);
  await expect(f.run()).rejects.toThrow();
  expect(f.transport).toHaveBeenCalledOnce();
});

it('requires explicit recovery and approval for a known ID, then only polls and downloads',async()=>{
  projectWorkers(root,sid,id);
  const f = fixture();
  await expect(f.run(true)).rejects.toThrow();
  expect(f.dialog).not.toHaveBeenCalled();
  f.transport.mockRejectedValueOnce(Error('lost response'));
  await expect(f.run()).rejects.toThrow();
  f.transport.mockClear();
  f.dialog.mockClear();
  for (const value of ['mock-secret','JOB:msy_secret','JOB:../id','JOB:']) {
    f.input.mockResolvedValueOnce(value);
    await expect(f.run(true)).rejects.toThrow();
  }
  expect(f.dialog).not.toHaveBeenCalled();
  f.input.mockResolvedValueOnce('JOB:job-2');
  f.dialog.mockResolvedValueOnce('');
  await f.run(true);
  expect(f.transport).not.toHaveBeenCalled();
  expect(workerRows(root,sid)[0]?.status).toBe('UNKNOWN');
  const uuid = '12345678-aaaa-bbbb-cccc-0123456789ab';
  f.input.mockResolvedValueOnce(uuid);
  f.transport.mockRejectedValueOnce(Error('invalid ID'));
  await expect(f.run(true)).rejects.toThrow();
  expect(workerRows(root,sid)[0]?.status).toBe('UNKNOWN');
  expect(String(f.transport.mock.calls[0]?.[0])).toContain(uuid);
  expect(f.transport.mock.calls[0]?.[1]?.method).toBe('GET');
  f.transport.mockClear();
  f.input.mockResolvedValueOnce('JOB:job-2');
  f.transport.mockResolvedValueOnce(Response.json({status:'SUCCEEDED',output:{model_urls:{glb:'https://assets.meshy.ai/out.glb'}}}))
    .mockResolvedValueOnce(new Response('glTFmock'));
  let lfs = false;
  try { git(tree,'lfs','version'); lfs = true; } catch { /* Git LFS is optional */ }
  if (lfs) {
    git(tree,'lfs','install','--local','--skip-repo');
    fs.writeFileSync(join(tree,'.gitattributes'),'*.glb filter=lfs -text\n');
  }
  expect(await f.run(true)).toBe(d.output);
  if (lfs) expect(git(tree,'show','HEAD:'+d.output)).toContain('oid sha256:');
  expect(git(tree,'status','--porcelain','--',d.output)).toBe('');
  expect(f.dialog.mock.calls.at(-1)?.[1]).toMatchObject({modal:true,detail:expect.stringContaining('job-2')});
  expect(String(f.transport.mock.calls[0]?.[0])).toContain('job-2');
  expect(f.transport.mock.calls.map(c=>c[1]?.method)).toEqual(['GET','GET']);
});

it('preserves a downloaded asset without retrying when the chat branch changed',async()=>{
  projectWorkers(root,sid,id);
  const f = fixture();
  git(tree,'switch','-c','other');
  f.transport.mockResolvedValueOnce(Response.json({id:'job-1'}))
    .mockResolvedValueOnce(Response.json({status:'SUCCEEDED',output:{model_urls:{glb:'https://assets.meshy.ai/out.glb'}}}))
    .mockResolvedValueOnce(new Response('glTFmock'));
  await expect(f.run()).rejects.toThrow(/automatic commit/);
  expect(fs.readFileSync(join(tree,d.output),'utf8')).toBe('glTFmock');
  expect(git(tree,'rev-parse','HEAD')).toBe(git(root,'rev-parse','HEAD'));
  await expect(f.run()).rejects.toThrow();
  expect(f.transport).toHaveBeenCalledTimes(3);
});
