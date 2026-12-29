import { createRequire } from 'node:module';
import { join, relative, resolve } from 'node:path';
import * as fs from 'node:fs';
const {validateWorker} = createRequire(import.meta.url)('../vscode-extension/dist/orchestration/project-worker.js');
const [action,id,repo='.'] = process.argv.slice(2);
if (!['init','check'].includes(action) || !/^[a-z][a-z0-9-]{0,47}$/.test(id||'')) {
  throw Error('node scripts/project-worker.mjs init|check <id> [repository]');
}
let dir = fs.realpathSync.native(resolve(repo));
for (const part of ['.crucible','workers',id]) {
  dir = join(dir,part);
  if (action === 'init' && !fs.existsSync(dir)) fs.mkdirSync(dir);
  if (!fs.lstatSync(dir).isDirectory() || relative(dir,fs.realpathSync.native(dir))) throw Error('Invalid directory');
}
const file = join(dir,'worker.json');
if (action === 'init') fs.writeFileSync(file,JSON.stringify({
  id, description:'Replace this example before registration', inputs:['inputs/source.png'],
  output:'generated/output.glb', secret:'SERVICE_API_KEY', cost:0, unit:'credits',
  plan:{submit:'https://api.example.invalid/jobs',body:{image:'$input0'},jobField:'id',
    poll:'https://api.example.invalid/jobs/{id}',statusField:'status',success:'SUCCEEDED',failure:['FAILED'],
    artifactField:'output.url',downloadHosts:['assets.example.invalid'],timeoutSeconds:900}
},null,2)+'\n',{flag:'wx'});
const stat = fs.lstatSync(file);
if (!stat.isFile() || stat.nlink !== 1 || stat.size>65536) throw Error('Invalid worker file');
const {d,plan}=validateWorker(fs.readFileSync(file),id);
console.log(JSON.stringify({id,submit:plan.submit,inputs:d.inputs,output:d.output,estimate:[d.cost,d.unit],networkUsed:false}));
