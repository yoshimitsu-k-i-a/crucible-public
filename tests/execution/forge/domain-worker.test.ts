import { loadConfig } from '../../../src/config.js';
import { domains } from '../../../src/execution/workers/domain-contracts.js';
import { compareApi, declaration } from '../../../src/execution/workers/public-api.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { domainWorker } from '../../../src/execution/workers/domain-worker.js';
import { runForgeTask } from '../../../src/execution/forge/forge.js';
import { acceptWorktree, readTrialRecord, runGit } from '../../../src/execution/worktree/worktree.js';
import type { RunnerRequest, RunnerSuccess } from '../../../src/types.js';
import * as agy from '../../../src/execution/runners/agy-runner.js';
import { cleanupTempDirs, createForgeTempRepoFactory } from '../../helpers/git-repo-fixture.js';

const dirs: string[] = [];
const factory = createForgeTempRepoFactory();
afterEach(() => { vi.restoreAllMocks(); cleanupTempDirs(dirs); });
afterAll(() => factory.dispose());
const owners = [
  { id: 'core', files: ['src/calc.ts','src/extra.ts'], exports: ['src/api.ts'], imports: [] },
  { id: 'ui', files: ['src/view.ts'], exports: [], imports: ['src/api.ts'] },
];
function spec(id = 'core', file = 'src/calc.ts') {
  return '# Square\n- **Domains:** ' + id + '\n## Purpose\nCompute square\n## Target Scope\n- ' + file +
    '\n## Acceptance Criteria\n- square(4) returns 16\n';
}
function setup(root = fs.mkdtempSync(path.join(os.tmpdir(),'domain-test-'))) {
  if (!dirs.includes(root)) dirs.push(root);
  fs.mkdirSync(path.join(root,'.crucible'),{recursive:true});
  fs.mkdirSync(path.join(root,'src'),{recursive:true});
  fs.writeFileSync(path.join(root,'.crucible/domain-workers.json'), JSON.stringify(owners));
  fs.writeFileSync(path.join(root,'src/api.ts'),'PUBLIC_API');
  fs.writeFileSync(path.join(root,'src/view.ts'),'UI_SECRET');
  return root;
}
const req = (root: string) => ({worktreePath:root, prompt:'RAW_FOREIGN_DATA', resumeConversationId:'old', model:'test',effort:'low',timeoutMs:1000});
const edit = {path:'src/calc.ts',content:'export function square(n: number) { return n * n; }\n'};
const result = (edits = [edit]) => ({observedModel:'test',toolCallCount:0,parsedJson:{memory:'CORE_SECRET',edits}});

it.each(['APPROVE', 'FIX', 'failed-test', 'skipped', 'BLOCKED', 'empty'])('requires verified evidence and a fresh audit for no edits (%s)', async decision => {
  const { repo, config } = await factory.createTempGitRepo(dirs);
  fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'specs/square.md'), spec());
  fs.writeFileSync(path.join(repo, edit.path), edit.content);
  await runGit(repo, ['add', 'specs', edit.path]);
  await runGit(repo, ['commit', '-m', 'existing implementation']);
  config.verifyCommands = [{ name: 'test', whenChanged: [decision === 'skipped' ? 'other/**' : 'src/**'],
    command: decision === 'failed-test' ? 'node -e "process.exit(1)"' : 'node test-runner.mjs' }];
  const rationale = 'The existing multiplication already computes the square for every signed input.';
  const worker = vi.spyOn(agy, 'invokeAgyRunner').mockResolvedValue({ observedModel: 'test',
    parsedJson: { memory: 'PRIVATE', edits: [], outcome: decision === 'BLOCKED' ? decision : 'NO_CHANGE_NEEDED',
      rationale: decision === 'empty' ? '  ' : rationale } });
  const reviewer = vi.fn(async (r: RunnerRequest) => ({ observedModel: r.model, parsedJson: {
    recommendation: decision, conceptualIntegrityScore: 9, summary: 'Checked', findings: [], discardRationale: '',
  } }));
  const run = runForgeTask({ repoRoot: repo, slug: 'square', config, provider: 'agy', runBlind: false,
    runners: { agy: reviewer, codex: reviewer, claude: reviewer } });
  if (decision === 'BLOCKED' || decision === 'empty') {
    await expect(run).rejects.toThrow(decision === 'BLOCKED' ? /blocked/i : /rationale/);
    expect(reviewer).not.toHaveBeenCalled();
    return;
  }
  const task = await run;
  expect(worker).toHaveBeenCalledOnce();
  expect(task.verification.steps.some(s => s.step === 'test' && !s.skipped)).toBe(decision !== 'skipped');
  expect(task.canMerge).toBe(decision === 'APPROVE');
  if (decision === 'failed-test' || decision === 'skipped') {
    expect(task.verification.passed).toBe(false);
    expect(reviewer).not.toHaveBeenCalled();
    return;
  }
  expect(task.trial?.noChange).toEqual({ rationale, files: [edit.path] });
  expect(readTrialRecord(repo, 'square', config)?.noChange).toEqual(task.trial?.noChange);
  const prompt = reviewer.mock.calls[0]![0].prompt;
  expect(prompt).toContain(rationale);
  expect(prompt).toContain('return n * n');
  expect(prompt).not.toContain('PRIVATE');
  expect(await runGit(task.worktreePath, ['diff', '--name-only', 'main...HEAD'])).toBe('');
  if (decision === 'APPROVE') {
    const before = await runGit(repo, ['rev-parse', 'HEAD']);
    await acceptWorktree({ repoRoot: repo, slug: 'square' });
    expect(await runGit(repo, ['rev-parse', 'HEAD'])).toBe(before);
    expect(fs.existsSync(task.worktreePath)).toBe(false);
  }
}, 30000);

it.each([['agy', 60000], ['codex', 110000]] as const)('reads and replaces large UTF-8 files without truncating either side (%s)', async (provider, count) => {
  const root = setup();
  const input = '//' + '字'.repeat(count) + '\n';
  fs.writeFileSync(path.join(root, edit.path), input);
  const content = input + edit.content;
  const worker = domainWorker(root, spec(), 'large', async request => {
    expect(request.prompt).toContain(JSON.stringify(input));
    return result([{ ...edit, content }]);
  }, true, undefined, provider)!;
  await worker.turn(req(root), 'run');
  expect(fs.readFileSync(path.join(root, edit.path), 'utf8')).toBe(content);
});

it('generates a public declaration larger than 256 KiB', () => {
  const source = "export type State = '" + 'a'.repeat(270000) + "';";
  expect(declaration('src/state.ts', source)).toContain(source);
});

it.each(['a'.repeat(530000), '"'.repeat(270000)])('rejects oversized combined or escaped input before inference %#', async text => {
  const root = setup();
  for (const file of owners[0]!.files) fs.writeFileSync(path.join(root, file), text);
  const run = vi.fn(async () => result());
  await expect(domainWorker(root, spec(), 'large', run)!.turn(req(root), 'run')).rejects.toThrow('packet too large');
  expect(run).not.toHaveBeenCalled();
});

const broad = spec('core', 'src/**') + '\n## Forbidden Paths\n- src/foreign.ts\n';
const choose = (...files: string[]) => ({ observedModel: 'test', parsedJson: { files } });
const packet = (request: RunnerRequest) => JSON.parse(request.prompt.split('\n').at(-1)!);

it.each([false, true])('omits globbed assets before packet selection (overflow=%s)', async overflow => {
  const repo = await oversized(overflow ? 'x'.repeat(550000) : '');
  for (const name of ['mesh.glb', 'snow.PNG']) fs.writeFileSync(path.join(repo, 'src', name), Buffer.from([0, 255]));
  fs.writeFileSync(path.join(repo, 'src/snow.PNG.import'), 'sidecar');
  await runGit(repo, ['add', 'src/mesh.glb', 'src/snow.PNG', 'src/snow.PNG.import']);
  const run = vi.fn(async (r: RunnerRequest) => {
    const data = packet(r);
    const paths = (data.candidates ?? data.owned).map((f: { path: string }) => f.path);
    expect(paths).not.toContain('src/mesh.glb');
    expect(paths).not.toContain('src/snow.PNG');
    if (data.candidates || !overflow) expect(paths).toContain('src/snow.PNG.import');
    if (data.candidates) return choose(edit.path);
    expect(data.writable).not.toContain('src/mesh.glb');
    return result();
  });
  await domainWorker(repo, broad, 'terrain', run)!.turn(req(repo), 'run');
  expect(run).toHaveBeenCalledTimes(overflow ? 2 : 1);
  expect(fs.readFileSync(path.join(repo, edit.path), 'utf8')).toBe(edit.content);
});

it('requires explicit assets and detects changes to omitted binary bytes', async () => {
  const repo = await oversized('');
  const file = path.join(repo, 'src/mesh.glb');
  fs.writeFileSync(file, Buffer.from([0, 13, 10]));
  await runGit(repo, ['add', 'src/mesh.glb']);
  const run = vi.fn(async () => {
    fs.writeFileSync(file, Buffer.from([0, 10]));
    return result();
  });
  const required = broad.replace('- src/**', '- src/**\n- src/mesh.glb');
  await expect(domainWorker(repo, required, 'terrain', run)!.turn(req(repo), 'run')).rejects.toThrow('expected UTF-8 text: src/mesh.glb');
  expect(run).not.toHaveBeenCalled();
  await expect(domainWorker(repo, broad, 'terrain', run)!.turn(req(repo), 'run')).rejects.toThrow('stale inputs');
  expect(fs.readFileSync(path.join(repo, edit.path), 'utf8')).toBe('ACTIVE');
});

async function oversized(fill = 'a'.repeat(110000)) {
  const { repo } = await factory.createTempGitRepo(dirs);
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  for (const file of ['calc', 'old', 'other', 'foreign']) {
    fs.writeFileSync(path.join(repo, 'src', file + '.ts'), file === 'calc' ? 'ACTIVE' : 'UNRELATED' + fill);
  }
  await runGit(repo, ['add', 'src']);
  fs.writeFileSync(path.join(repo, 'src/untracked.ts'), 'untracked');
  return repo;
}

it.each(['a'.repeat(110000), '"'.repeat(55000)])('selects whole files within the automatic glob on raw or serialized overflow %#', async fill => {
  const repo = await oversized(fill);
  const required = 'src/new.ts';
  const task = broad.replace('- src/**', '- src/**\n- ' + required);
  const usage = { inputTokens: 7, cachedInputTokens: 2, outputTokens: 3 };
  const run = vi.fn(async (request: RunnerRequest) => {
    expect(request).not.toHaveProperty('resumeConversationId');
    expect(request.prompt).not.toMatch(/RAW_FOREIGN_DATA|UNRELATED|untracked/);
    expect(Buffer.byteLength(request.prompt)).toBeLessThanOrEqual(190000);
    const data = packet(request);
    if (data.candidates) {
      expect(data.required).toEqual([required]);
      expect(data.candidates.map((f: { path: string }) => f.path)).toEqual([edit.path, 'src/old.ts', 'src/other.ts', 'src/seed.ts']);
      expect(request.prompt).not.toMatch(/ACTIVE|CORE_SECRET/);
      return { ...choose(edit.path), usage };
    }
    expect(data.writable).toEqual([edit.path, required]);
    expect(data.owned).toEqual([{ path: edit.path, content: 'ACTIVE' }, { path: required, content: null }]);
    return { ...result(), usage };
  });
  const worker = domainWorker(repo, task, 'active', run)!;
  expect(worker.writable).toContain('src/other.ts');
  const turn = await worker.turn(req(repo), 'run');
  expect(run).toHaveBeenCalledTimes(2);
  expect(turn.usage).toMatchObject({ inputTokens: 14, cachedInputTokens: 4, outputTokens: 6 });
  expect(fs.readFileSync(path.join(repo, edit.path), 'utf8')).toBe(edit.content);
  worker.verified(repo);
  const probe = async (selected: string) => {
    let memory;
    await domainWorker(repo, task, 'next', async r => {
      const data = packet(r);
      if (data.candidates) return choose(selected);
      memory = data.privateContext;
      return result([]);
    })!.turn(req(repo), 'run');
    return memory;
  };
  expect(await probe(edit.path)).toBe('CORE_SECRET');
  expect(await probe('src/old.ts')).toBe('');
  fs.appendFileSync(path.join(repo, 'src/other.ts'), '// changed');
  expect(await probe(edit.path)).toBe('');
});

it('rejects unsafe selections and edits before writing, including changes between requests', async () => {
  const repo = await oversized();
  const run = vi.fn(async (_request: RunnerRequest): Promise<RunnerSuccess> => result());
  const invoke = () => domainWorker(repo, broad, 'active', run)!.turn(req(repo), 'run');
  for (const selection of [choose('src/foreign.ts'), choose(edit.path, edit.path), choose(),
    { ...choose(edit.path), toolCallCount: 1 }, choose('src/old.ts', 'src/other.ts')]) {
    run.mockResolvedValueOnce(selection);
    await expect(invoke()).rejects.toThrow(/selection|no suitable|tool call|packet too large/);
  }
  const usage = { inputTokens: 5, cachedInputTokens: 0, outputTokens: 1 };
  run.mockResolvedValueOnce({ ...choose(edit.path), usage })
    .mockResolvedValueOnce({ ...result([edit, { ...edit, path: 'src/old.ts' }]), usage });
  await expect(invoke()).rejects.toMatchObject({
    message: expect.stringContaining('out-of-scope'), usage: { inputTokens: 10, outputTokens: 2 },
  });
  run.mockImplementationOnce(async () => {
    fs.appendFileSync(path.join(repo, 'src/old.ts'), '// stale');
    return choose(edit.path);
  });
  await expect(invoke()).rejects.toThrow('stale');
  expect(fs.readFileSync(path.join(repo, edit.path), 'utf8')).toBe('ACTIVE');
});

it('stops before implementation on a missing target, launch hold or expired shared timeout', async () => {
  const repo = await oversized();
  const task = broad.replace('- src/**', '- src/**\n- src/new.ts');
  const run = vi.fn(async (): Promise<RunnerSuccess> => choose(edit.path));
  const worker = domainWorker(repo, task, 'active', run)!;
  run.mockResolvedValueOnce(choose());
  await expect(worker.turn(req(repo), 'run')).rejects.toThrow('no suitable files');
  await expect(worker.turn(req(repo), 'run', [], () => { throw Error('on hold'); })).rejects.toThrow('on hold');
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
  run.mockImplementationOnce(async () => { clock.mockReturnValue(3000); return choose(edit.path); });
  await expect(worker.turn(req(repo), 'run')).rejects.toMatchObject({ isTimeout: true });
  expect(run).toHaveBeenCalledTimes(3);
});

it('does not send oversized individual candidates and checks their contents when reusing memory', async () => {
  const repo = await oversized('a'.repeat(530000));
  const file = path.join(repo, 'src/old.ts');
  const text = 'a'.repeat(65535) + '\r\n' + 'b'.repeat(1000000);
  fs.writeFileSync(file, text);
  const memories: string[] = [];
  const probe = async () => {
    const worker = domainWorker(repo, broad, 'active', async r => {
      expect(r.prompt).not.toContain('src/old.ts');
      const data = packet(r);
      if (data.candidates) return choose(edit.path);
      memories.push(data.privateContext);
      return result([]);
    })!;
    await worker.turn(req(repo), 'run');
    worker.verified(repo);
  };
  await probe();
  fs.writeFileSync(file, text.replace('\r\n', '\n'));
  await probe();
  fs.writeFileSync(file, text.replace('a', 'c'));
  await probe();
  expect(memories).toEqual(['', 'CORE_SECRET', '']);
});

it('reads indexed windows, retries truncated output, stages edits and preserves all other bytes', async () => {
  const root = setup(), file = path.join(root, edit.path);
  const content = 'float snow_layer() { return 0.; }\r\n' + '// 岩雪境界\r\n'.repeat(18000) + 'float cliff() { return 1.; }';
  fs.writeFileSync(file, content);
  let n = 0, last = 0;
  const run = async (r: RunnerRequest) => {
    expect(Buffer.byteLength(r.prompt)).toBeLessThanOrEqual(190000);
    expect(fs.readFileSync(file, 'utf8')).toBe(content);
    const data = packet(r), page = data.pages[0];
    const reply = { receipt: data.receipt, read: [] as number[], edits: [] as unknown[], memory: 'first pending', rationale: '', action: 'READ' };
    if (++n === 1) {
      expect(data.index[0][4]).toContain('snow_layer');
      last = data.index.filter((v: number[]) => v[1] === 0).at(-1)[0];
      reply.read = [0];
    } else {
      if (n === 2) throw Error('Unexpected end of JSON input');
      const first = n === 3 ? 1 : 18002;
      reply.action = n === 3 ? 'STAGE' : 'CHANGED';
      if (n === 3) reply.read = [last];
      else expect(data.staged).toHaveLength(1);
      reply.edits = [{ id: page.id, hash: page.hash, first, last: first, replacement: n === 3 ? 'A\r\n' : 'B' }];
    }
    return { observedModel: 'test', parsedJson: reply };
  };
  await domainWorker(root, spec(), 'snow', run)!.turn({ ...req(root), timeoutMs: 10000 }, 'run');
  expect(n).toBe(4);
  expect(fs.readFileSync(file, 'utf8')).toBe('A\r\n' + '// 岩雪境界\r\n'.repeat(18000) + 'B');
});

it.each(['read-only','stale','overlap','unseen','wrong hash','missing receipt','false no-change'])('rejects %s page edits without writing', async kind => {
  const root = setup(), file = path.join(root, edit.path);
  const content = 'float a;\n'.repeat(30000);
  fs.writeFileSync(file, content);
  const run = async (r: RunnerRequest) => {
    const data = packet(r), page = data.pages[0];
    const reply = { receipt: kind === 'missing receipt' ? '' : data.receipt, read: [] as number[], edits: [] as unknown[], memory: '', rationale: 'evidence', action: 'READ' };
    if (!page) reply.read = [kind === 'read-only' ? data.index.at(-1)[0] : 0];
    else {
      if (kind === 'stale') fs.writeFileSync(path.join(root, 'src/api.ts'), 'revised');
      reply.action = kind === 'false no-change' ? 'NO_CHANGE_NEEDED' : 'CHANGED';
      const patch = { id: kind === 'unseen' ? 1 : page.id, hash: kind === 'wrong hash' ? '-' : page.hash, first: 1, last: 1, replacement: 'bad' };
      if (reply.action === 'CHANGED') reply.edits = kind === 'overlap' ? [patch, patch] : [patch];
    }
    return { observedModel: 'test', parsedJson: reply };
  };
  await expect(domainWorker(root, spec(), 'snow', run)!.turn({ ...req(root), timeoutMs: 10000 }, 'run')).rejects.toThrow(/read-only|stale inputs|stale page hash|overlapping|missing packet receipt|incomplete no-change/);
  expect(fs.readFileSync(file, 'utf8')).toBe(content);
});

it('recovers from truncated full-file output and refreshes the same range on a mistyped hash', async () => {
  const root = setup(), file = path.join(root, edit.path);
  fs.writeFileSync(file, 'before\nkeep');
  let calls = 0;
  const run = async (r: RunnerRequest) => {
    if (++calls === 1) throw Error('Could not parse JSON from model output');
    const data = packet(r), page = data.pages[0];
    expect(fs.readFileSync(file, 'utf8')).toBe('before\nkeep');
    return { observedModel: 'test', parsedJson: { receipt: data.receipt, memory: '', rationale: '',
      action: page ? 'CHANGED' : 'READ', read: page ? [] : [0],
      edits: page ? [{ id: 0, hash: calls === 3 ? 'typo' : page.hash, first: 1, last: 1, replacement: 'after\n' }] : [] } };
  };
  await domainWorker(root, spec(), 'small', run)!.turn(req(root), 'run');
  expect(calls).toBe(4);
  expect(fs.readFileSync(file, 'utf8')).toBe('after\nkeep');
});

it('rejects a required shader over the Antigravity byte budget before dispatch but preserves other transports', async () => {
  const repo = await oversized('');
  fs.writeFileSync(path.join(repo, edit.path), '岩'.repeat(94000));
  const run = vi.fn(async (_r: RunnerRequest) => result());
  await expect(domainWorker(repo, spec(), 'terrain', run)!.turn(req(repo), 'run')).rejects.toThrow(/calc.ts.*282000.*190000/);
  expect(run).not.toHaveBeenCalled();
  await domainWorker(repo, spec(), 'terrain', run, true, undefined, 'codex')!.turn(req(repo), 'run');
  expect(run).toHaveBeenCalledOnce();
});

it('never narrows explicit targets or enlarges a grant to handle an overflow', async () => {
  const repo = await oversized();
  const grant = (files: string[]) => '- **WorkOrder Revision:** `v1`\n- **Explicit files only:** ' + JSON.stringify(files) + '\n' + broad;
  const required = ['src/old.ts', 'src/other.ts'];
  const run = vi.fn(async (_request: RunnerRequest) => result());
  for (const task of [grant(required), broad.replace('- src/**', '- src/**\n- ' + required.join('\n- '))]) {
    await expect(domainWorker(repo, task, 'large', run)!.turn(req(repo), 'run')).rejects.toThrow(/packet too large.*190000/);
  }
  expect(run).not.toHaveBeenCalled();
  await domainWorker(repo, grant([edit.path]), 'small', run)!.turn(req(repo), 'run');
  expect(run).toHaveBeenCalledOnce();
  expect(packet(run.mock.calls[0]![0]).writable).toEqual([edit.path]);
});

it.each([true,false])('reuses verified context across Forge worktrees (automatic=%s)', async automatic => {
  const {repo,config}=await factory.createTempGitRepo(dirs);
  if (!automatic) setup(repo);
  const taskSpec = automatic ? spec().replace('- **Domains:** core\n','') : spec();
  fs.mkdirSync(path.join(repo,'specs'),{recursive:true});
  fs.writeFileSync(path.join(repo,'specs/square.md'),taskSpec);
  await runGit(repo,['add','specs',...automatic ? [] : ['src','.crucible/domain-workers.json']]);
  await runGit(repo,['commit','-m','register owners']);
  const runner=vi.spyOn(agy,'invokeAgyRunner').mockResolvedValue(result());
  const unrestricted=vi.fn(async () => {throw Error('unrestricted');});
  const task=await runForgeTask({repoRoot:repo,slug:'square',config,provider:'agy',...automatic ? {} : {surgeonFn:unrestricted},scoutFn:unrestricted});
  expect(task.verification.passed).toBe(true);
  expect(unrestricted).not.toHaveBeenCalled();
  expect(runner).toHaveBeenCalledOnce();
  expect(fs.readFileSync(path.join(task.worktreePath,edit.path),'utf8')).toBe(edit.content);
  expect(fs.existsSync(path.join(repo,edit.path))).toBe(false);
  await runGit(repo,['merge','--ff-only',await runGit(task.worktreePath,['rev-parse','HEAD'])]);
  fs.writeFileSync(path.join(repo,'specs/again.md'),taskSpec);
  runner.mockResolvedValue(result([{...edit,content:edit.content+'// still square\n'}]));
  const again=await runForgeTask({repoRoot:repo,slug:'again',config,provider:'agy',...automatic ? {} : {surgeonFn:unrestricted}});
  if (automatic) {
    expect(fs.existsSync(path.join(repo,'.crucible/domain-workers.json'))).toBe(false);
    const entries=fs.readdirSync(path.join(repo,'.crucible-runtime/domain-workers'),{recursive:true});
    expect(entries.filter(p=>p.toString().endsWith('registration.json'))).toHaveLength(1);
  }
  expect(again.verification.passed).toBe(true);
  expect(again.worktreePath).not.toBe(task.worktreePath);
  expect(runner.mock.calls[1]?.[0].prompt).toContain('CORE_SECRET');
  expect(runner.mock.calls[1]?.[0].prompt).not.toContain('UI_SECRET');
},30000);

it('transfers only verified private context across tasks and exposes only API to peers',async()=>{
  const root=setup();
  const run=vi.fn(async (_: {prompt:string})=>result());
  const first=domainWorker(root,spec(),'one',run)!;
  await first.turn(req(root),'run');
  const probe=async(id='core')=>{
    const worker=domainWorker(root,id==='core'?spec():spec('ui','src/view.ts'),'two',async r=>{
      expect(r).not.toHaveProperty('resumeConversationId');
      expect(r.prompt).not.toContain('RAW_FOREIGN_DATA');
      if(id==='ui'){
        expect(r.prompt).toContain('PUBLIC_API');
        expect(r.prompt).not.toMatch(/CORE_SECRET|return n \* n/);
      } else expect(r.prompt).not.toContain('UI_SECRET');
      return {...result([]),observedModel:r.prompt};
    })!;
    return (await worker.turn(req(root),'run')).observedModel;
  };
  expect(await probe()).not.toContain('CORE_SECRET');
  first.verified(root);
  expect(await probe()).toContain('CORE_SECRET');
  await probe('ui');
  fs.writeFileSync(path.join(root,edit.path),'external change');
  expect(await probe()).not.toContain('CORE_SECRET');
});

it.each(['src/view.ts','src/extra.ts','../escape.ts','src/api.ts',edit.path])('rejects entire batch for %s',async p=>{
  const root=setup();
  const worker=domainWorker(root,spec(),'one',async()=>result([edit,{...edit,path:p}]))!;
  await expect(worker.turn(req(root),'run')).rejects.toThrow('out-of-scope');
  expect(fs.existsSync(path.join(root,edit.path))).toBe(false);
});

it('rejects nonpublic imports, ambiguous tasks and hard-linked input',async()=>{
  const root=setup();
  expect(()=>domainWorker(root,spec('core, ui'),'test')).toThrow();
  fs.linkSync(path.join(root,'src/view.ts'),path.join(root,edit.path));
  await expect(domainWorker(root,spec(),'test')!.turn(req(root),'run')).rejects.toThrow('unsafe file');
  fs.writeFileSync(path.join(root,'.crucible/domain-workers.json'),JSON.stringify([owners[0],{...owners[1],imports:[edit.path]}]));
  expect(()=>domainWorker(root,spec(),'test')).toThrow('undeclared');
});

it('exchanges published interfaces without sharing the implementation or a session',async()=>{
  const root=setup();
  const api={path:'src/api.ts',content:'export declare function square(n:number):number;'};
  await domainWorker(root,spec('core',api.path),'publish',async()=>result([api]))!.turn(req(root),'run');
  const ui=domainWorker(root,spec('ui','src/view.ts'),'consume',async r=>{
    expect(r.prompt).toContain(api.content);
    expect(r.prompt).not.toContain('CORE_SECRET');
    return result([{path:'src/view.ts',content:'square(4);'}]);
  })!;
  await ui.turn(req(root),'run');
  expect(fs.readFileSync(path.join(root,'src/view.ts'),'utf8')).toBe('square(4);');
});

it('rejects stale responses and unexpected tool use without writing',async()=>{
  const root=setup();
  const worker=domainWorker(root,spec(),'one',async()=>{
    fs.writeFileSync(path.join(root,'src/api.ts'),'changed');
    return result();
  })!;
  await expect(worker.turn(req(root),'run')).rejects.toThrow('stale');
  const tools=domainWorker(root,spec(),'one',async()=>({...result(),toolCallCount:1}))!;
  await expect(tools.turn(req(root),'run')).rejects.toThrow('tool call');
  expect(fs.existsSync(path.join(root,edit.path))).toBe(false);
});

it('intersects explicit WorkOrder grants with broad scopes before applying edits',async()=>{
  const root=setup();
  const task='- **WorkOrder Revision:** `v1`\n- **Explicit files only:** ["src/extra.ts"]\n'+spec('core','src/**');
  const worker=domainWorker(root,task,'task',async()=>result())!;
  await expect(worker.turn(req(root),'run')).rejects.toThrow('out-of-scope');
  expect(fs.existsSync(path.join(root,edit.path))).toBe(false);
});

it('does not follow a linked directory even for an owned path',async()=>{
  const root=setup();
  const other=setup();
  fs.renameSync(path.join(root,'src'),path.join(root,'original'));
  fs.symlinkSync(path.join(other,'src'),path.join(root,'src'),'junction');
  const worker=domainWorker(root,spec(),'task',async()=>result())!;
  await expect(worker.turn(req(root),'run')).rejects.toThrow('unsafe file');
  expect(fs.existsSync(path.join(other,edit.path))).toBe(false);
});

const mapping = {source:'src/calc.ts',output:'src/public.d.ts'};
const publicOwners = [
  { ...owners[0], exports:[mapping.output], generate:[mapping] },
  ...['ui','mobile','other'].map(id => ({id,files:['src/'+id+'.ts'],exports:[],imports:id==='other'?[]:[mapping.output]})),
];
const source = 'export function square(n:number):number { return n*n; }\n';
function register(repo:string) {
  fs.writeFileSync(path.join(repo,'.crucible/domain-workers.json'),JSON.stringify(publicOwners));
}
it('generates declarations inside scope only and protects handwritten files',async()=>{
  const root=setup();
  register(root);
  const run=async()=>result([{path:mapping.source,content:source}]);
  await expect(domainWorker(root,spec(),'task',run)!.turn(req(root),'run')).rejects.toThrow('outside task scope');
  const worker=domainWorker(root,spec('core',mapping.source+'\n- '+mapping.output),'task',run)!;
  await worker.turn(req(root),'run');
  const output=path.join(root,mapping.output);
  expect(fs.readFileSync(output,'utf8')).toContain('declare function square(n: number): number;');
  fs.writeFileSync(output,'handwritten');
  await expect(worker.turn(req(root),'run')).rejects.toThrow('overwrite');
});
it('distinguishes removals, signature edits and non-TS changes',()=>{
  const a='export type T = number;';
  expect(compareApi('x.d.ts',a,'export type U = number;')).toBe('breaking');
  expect(compareApi('x.d.ts',a,'export type T = string;')).toBe('review');
  expect(compareApi('x.md','v1','v2')).toBe('review');
});
it('filters consumers, defers dependent work and runs independent consumers concurrently',async()=>{
  const {repo}=await factory.createTempGitRepo(dirs);
  register(setup(repo));
  const write=(p:string,text:string)=>fs.writeFileSync(path.join(repo,p),text);
  const commit=async()=>{
    await runGit(repo,['add','.crucible/domain-workers.json','src','specs']);
    await runGit(repo,['commit','-m','snapshot']);
  };
  fs.mkdirSync(path.join(repo,'specs'),{recursive:true});
  for(const id of ['ui','mobile','other']) {
    write('src/'+id+'.ts','export {};');
    write('specs/'+id+'.md',spec(id,'src/'+id+'.ts'));
  }
  write('specs/core.md',spec('core',mapping.source+'\n- '+mapping.output));
  let active=0,peak=0;
  const forge=vi.fn(async()=>{
    peak=Math.max(peak,++active);
    await new Promise(resolve=>setTimeout(resolve,10));
    active--;
    return {canMerge:true,digest:'ok'};
  });
  const call=(action:string,tasks:string[]=[],base='HEAD')=>domains(repo,action,base,tasks,2,{},forge as unknown as typeof runForgeTask);
  write(mapping.source,source);
  await call('sync');
  await commit();
  write(mapping.source,source.replace('n*n','n+n'));
  expect(await call('plan')).toMatchObject({affected:['core'],stale:[]});
  write(mapping.source,source+'export type Extra = number;');
  expect(await call('check')).toMatchObject({ok:false,stale:[mapping.output]});
  await call('sync');
  expect(await call('plan',['core','ui'])).toMatchObject({ready:['core'],deferred:[{slug:'ui'}]});
  await expect(call('run',['ui'])).rejects.toThrow('Commit before dispatch');
  await commit();
  expect(await call('run',['ui','mobile','other'],'HEAD^')).toMatchObject({
    ok:true,ready:['ui','mobile'],skipped:['other'],changes:[{compatibility:'additive'}]
  });
  expect(peak).toBe(2);
  write(mapping.source,source);
  await call('sync');
  expect(await call('run',['ui'])).toMatchObject({ok:false,changes:[{compatibility:'breaking'}]});
  expect(forge).toHaveBeenCalledTimes(2);
},30000);

it.each([true,false])('dispatches two fresh CLI tasks into separate Forge worktrees without auto-merge (automatic=%s)',async automatic=>{
  const {runCli}=await import('../../../src/cli.js');
  const {repo}=await factory.createTempGitRepo(dirs);
  if (!automatic) setup(repo);
  fs.mkdirSync(path.join(repo,'specs'),{recursive:true});
  fs.writeFileSync(path.join(repo,'specs/math.md'),spec());
  fs.writeFileSync(path.join(repo,'specs/view.md'),spec('ui','src/view.ts'));
  await runGit(repo,['add','specs',...(automatic ? [] : ['.crucible/domain-workers.json','src'])]);
  await runGit(repo,['commit','-m','register domains']);
  const head=await runGit(repo,['rev-parse','HEAD']);
  const runner=vi.spyOn(agy,'invokeAgyRunner').mockImplementation(async r=>
    result(r.prompt.includes('"domain":"core"')?[edit]:[{path:'src/view.ts',content:'export const ui = true;'}]));
  let log='';
  const code=await runCli(['domains','run','--tasks','math,view'],{cwd:repo,env:{...process.env},
    writeOut:s=>{log+=s;},writeErr:s=>{log+=s;}});
  expect(code,log).toBe(0);
  expect(runner).toHaveBeenCalledTimes(2);
  expect(await runGit(repo,['rev-parse','HEAD'])).toBe(head);
  expect((await runGit(repo,['worktree','list','--porcelain'])).match(/^worktree /gm)).toHaveLength(3);
},30000);

it('defaults legacy configs to automatic, preserving explicit registrations even when disabled',()=>{
  const root=setup();
  const file=path.join(root,'crucible.config.json');
  fs.writeFileSync(file,JSON.stringify({worker:{provider:'agy'}}));
  expect(loadConfig(root).autoDomainWorkers).toBe(true);
  fs.writeFileSync(file,JSON.stringify({autoDomainWorkers:false}));
  expect(loadConfig(root).autoDomainWorkers).toBe(false);
  expect(domainWorker(root,spec().replace('- **Domains:** core',''),'task',undefined,false)?.id).toBe('core');
  fs.writeFileSync(file,JSON.stringify({autoDomainWorkers:'false'}));
  expect(()=>loadConfig(root)).toThrow('autoDomainWorkers');
});
it('automatically plans only independent scopes, without a registration file',async()=>{
  const {repo}=await factory.createTempGitRepo(dirs);
  fs.mkdirSync(path.join(repo,'specs'),{recursive:true});
  for(const id of ['one','two','three']) {
    fs.writeFileSync(path.join(repo,'specs/'+id+'.md'),spec(id,id==='three'?'src/view.ts':'src/calc.ts'));
  }
  expect(await domains(repo,'plan','HEAD',['one','two','three'],2,{},runForgeTask)).toMatchObject({
    ready:['one','three'],deferred:[{slug:'two',reason:'overlapping files'}],
  });
  expect(domainWorker(repo,spec(),'off',undefined,false)).toBeNull();
  expect(()=>domainWorker(repo,'# Missing scope','invalid')).toThrow('Target Scope');
});
