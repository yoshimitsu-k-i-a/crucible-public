import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { assertSafeSlug, getSpecRelPath, loadConfig, resolveProjectPaths, resolveSpecRelPath } from '../../config.js';
import { readTaskStatus } from '../../infrastructure/database/state-snapshot.js';
import type { runForgeTask } from '../forge/forge.js';
import { assertChatSessionTaskAccess, CHAT_SESSION_ENV_VAR } from '../worktree/worktree.js';
import { domainWorker, locate, policy, read, registry } from './domain-worker.js';
import { compareApi, declaration, generated } from './public-api.js';

const normalize = (s: string | null) => s?.replaceAll('\r\n','\n') ?? null;

export async function domains(root: string, action: string, base: string, tasks: string[], jobs: number,
  env: NodeJS.ProcessEnv, forge: typeof runForgeTask) {
  if (!['sync','check','plan','run'].includes(action)) throw Error('Expected domains sync|check|plan|run');
  if (!Number.isInteger(jobs) || jobs < 1 || jobs > 16) throw Error('Expected --jobs 1..16');
  if (action === 'run' && !tasks.length) throw Error('Specify --tasks slug1,slug2');
  if (['sync','run'].includes(action) && (env[CHAT_SESSION_ENV_VAR] || env.CRUCIBLE_CHAT_ID))
    throw Error('Use domains plan in chat workspaces');
  const current = (p: string) => normalize(read(root,p));
  const registration = current(policy);
  const config = loadConfig(root,env), project = resolveProjectPaths(root,config);
  if (registration === null && (!tasks.length || action === 'sync' || config.autoDomainWorkers === false))
    throw Error('Missing ' + policy + '. Automatic planning requires --tasks and enabled autoDomainWorkers.');
  const owners = registration === null ? [] : registry(registration);
  const updates = new Map<string,string>();
  for (const {generate} of owners) for (const {source,output} of generate) {
    const input = current(source);
    if (input === null) throw Error('Missing source: ' + source);
    const next = declaration(source,input), prev = current(output);
    if (prev === next) continue;
    if (prev !== null && !generated(prev)) throw Error('Refusing to overwrite ' + output);
    updates.set(output,next);
  }
  if (action === 'sync') {
    for (const [p,text] of updates) fs.writeFileSync(locate(root,p,true),text);
    return {ok:true, updated:[...updates.keys()]};
  }

  const git = (...args: string[]) => execFileSync('git',args,{cwd:root,windowsHide:true,encoding:'utf8',maxBuffer:32*1024*1024});
  const commit = (ref: string) => git('rev-parse','--verify','--end-of-options',ref+'^{commit}').trim();
  const head = commit('HEAD'), from = commit(base);
  function snapshot(sha: string) {
    const paths = new Set(git('ls-tree','-rz','--name-only',sha).split('\0'));
    return (p: string) => paths.has(p) ? normalize(git('show',sha+':'+p)) : null;
  }
  const previous = snapshot(from);
  const baseline = previous(policy);
  const old = baseline === null ? [] : registry(baseline);
  const paths = new Set([...old,...owners].flatMap(o => o.exports));
  const changes = [...paths].map(path => ({
    path, compatibility: compareApi(path,old.some(o => o.exports.includes(path)) ? previous(path) : null,
      owners.some(o => o.exports.includes(path)) ? current(path) : null)
  })).filter(c => c.compatibility !== 'unchanged');
  const changed = new Set(changes.map(c => c.path));
  const affected = owners.filter(o => {
    const prior = old.find(x => x.id === o.id);
    return !prior || JSON.stringify(prior) !== JSON.stringify(o)
      || o.imports.some(p => changed.has(p)) || o.exports.some(p => changed.has(p))
      || o.files.some(p => current(p) !== previous(p));
  }).map(o => o.id);
  const inputs = new Set([policy,...owners.flatMap(o => [...o.files,...o.exports])]);
  const candidates = [...new Set(tasks)].map(t => {
    const slug = assertSafeSlug(t);
    const path = getSpecRelPath(project,slug);
    if (resolveSpecRelPath(root,project,slug) !== path) throw Error('Use the WorkOrder queue for ' + slug);
    inputs.add(path);
    const spec = current(path);
    if (!spec) throw Error('Missing spec: '+path);
    const worker = domainWorker(root,spec,slug)!;
    const owner = worker.registration;
    if (registration === null) {
      for (const p of owner.files) inputs.add(p);
      if (!affected.includes(owner.id) && (spec !== previous(path) || owner.files.some(p => current(p) !== previous(p))))
        affected.push(owner.id);
    }
    return {slug,owner,domainPlan:{specPath:path,spec,registration,writable:worker.writable},writable:worker.writable,
      dependency:/^\s*-\s*\*\*Depends On:\*\*[ \t]*\S/im.test(spec)};
  });
  const impacted = candidates.filter(t => affected.includes(t.owner.id));
  const skipped = candidates.filter(t => !affected.includes(t.owner.id)).map(t => t.slug);
  const ready: string[] = [], deferred: {slug:string; reason:string}[] = [];
  const busy = new Set<string>();
  const reserved = new Set<string>();
  for (const {slug,owner,dependency,writable} of impacted) {
    const producer = impacted.find(t => t.writable.some(p => owner.imports.includes(p)));
    if (writable.some(p => reserved.has(p.toLowerCase()))) {
      deferred.push({slug,reason:'overlapping files'});
    } else if (dependency || producer || busy.has(owner.id)) {
      deferred.push({slug,reason:dependency ? 'explicit dependency' : producer ? 'await merge: '+producer.slug : 'same domain'});
    } else {
      busy.add(owner.id);
      for (const p of writable) reserved.add(p.toLowerCase());
      ready.push(slug);
    }
  }
  const compatible = !updates.size && !changes.some(c => ['breaking','review'].includes(c.compatibility));
  const assignments = candidates.map(({slug,owner,writable}) => ({slug,domain:owner.id,writable}));
  const report = {base:from,head,changes,stale:[...updates.keys()],affected,assignments,ready,skipped,deferred,compatible};
  if (action !== 'run' || !compatible) return {...report,ok:compatible};
  const committed = snapshot(head);
  for (const p of inputs) if (current(p) !== committed(p)) throw Error('Commit before dispatch: '+p);
  for (const slug of ready) {
    assertChatSessionTaskAccess({repoRoot:root,slug,command:'run',env});
    if (readTaskStatus(root,slug)) throw Error('Expected a fresh task: '+slug);
  }
  const pending = [...ready];
  const results: {slug:string;ok:boolean;detail:string}[] = [];
  await Promise.all(Array.from({length:Math.min(jobs,ready.length)},async () => {
    for (let slug = pending.shift(); slug; slug = pending.shift()) {
      try {
        if (commit('HEAD') !== head) throw Error('HEAD changed during dispatch');
        const {domainPlan} = impacted.find(t => t.slug === slug)!;
        const res = await forge({repoRoot:root,slug,domainPlan,baseRef:head,config,env,autoMerge:false});
        results.push({slug,ok:res.canMerge,detail:res.digest});
      } catch (e) { results.push({slug,ok:false,detail:String(e)}); }
    }
  }));
  return {...report,results,ok:!deferred.length && results.every(r => r.ok)};
}
