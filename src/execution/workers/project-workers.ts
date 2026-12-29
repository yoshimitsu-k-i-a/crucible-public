import * as fs from 'node:fs';
import { join, resolve, relative } from 'node:path';
import { createHash } from 'node:crypto';

const key = /^[a-z][a-z0-9-]{0,47}$/;
function dir(root: string, parts: string[], create = false) {
  let p = fs.realpathSync.native(resolve(root));
  for (const name of parts) {
    p = join(p, name);
    if (create && !fs.existsSync(p)) fs.mkdirSync(p);
    if (!fs.lstatSync(p).isDirectory() || relative(p, fs.realpathSync.native(p))) throw Error('Unsafe project worker directory');
  }
  return p;
}
function read(file: string) {
  const s = fs.lstatSync(file);
  if (!s.isFile() || s.nlink !== 1 || s.size > 65536) throw Error('Invalid worker file');
  return fs.readFileSync(file);
}
export function projectWorkers(root: string, session: string, request?: string) {
  if (!/^s-[a-z0-9-]+$/.test(session)) {
    if (request !== undefined) throw Error('Bound chat required');
    return [];
  }
  const registry = ['.crucible','workers'];
  let ids: string[] = [];
  try { ids = fs.readdirSync(dir(root, registry)).filter(id => key.test(id)).slice(0,64); } catch { /* no registry */ }
  if (request !== undefined && !ids.includes(request)) throw Error('Worker not registered');
  return ids.filter(id => request === undefined || request === id).flatMap(id => {
    try {
      const raw = read(join(dir(root, [...registry,id]), 'worker.json'));
      const definition = JSON.parse(raw.toString());
      if (definition.id !== id || typeof definition.description !== 'string' ||
          !Number.isFinite(definition.cost) || definition.cost < 0 || typeof definition.unit !== 'string' ||
          !Array.isArray(definition.inputs) || !definition.plan?.submit) throw Error('Invalid definition');
      const digest = createHash('sha256').update(raw).digest('hex');
      const location = ['.crucible-runtime','project-workers',session];
      let status = 'AVAILABLE';
      if (request !== undefined || fs.existsSync(join(root,...location,id+'.json'))) {
        const file = join(dir(root,location,request !== undefined), id+'.json');
        if (request !== undefined && !fs.existsSync(file)) {
          fs.writeFileSync(file, JSON.stringify({ digest, status:'PENDING' }), { flag:'wx' });
        }
        let row = JSON.parse(read(file).toString());
        if (request !== undefined && (row.status === 'REJECTED' || row.digest !== digest && row.status === 'PENDING')) {
          const tmp = file+'.'+process.pid;
          const next = { digest, status:'PENDING' };
          fs.writeFileSync(tmp,JSON.stringify(next),{flag:'wx'});
          fs.renameSync(tmp,file);
          row = next;
        }
        status = row.digest !== digest ? 'CHANGED' : String(row.status);
      }
      return [{ id, description:definition.description.slice(0,240), cost:definition.cost,
        unit:definition.unit.slice(0,32), inputCount:definition.inputs.length, status }];
    } catch {
      if (request !== undefined) throw Error('Invalid project worker definition or request');
      return [];
    }
  });
}
