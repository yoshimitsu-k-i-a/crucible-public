import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { createCachedGitRepoFactory } from '../helpers/git-repo-fixture.js';
import { runCli } from '../../src/cli.js';
import type { MaintenanceResponse, MaintenanceServices } from '../../src/governance/scope/maintenance-session.js';
import type { MaintenanceAiInput } from '../../src/governance/scope/maintenance-ai.js';
import { withStateDb } from '../../src/infrastructure/database/state-db.js';
import { mergeMaintenance } from '../../vscode-extension/src/worktree/maintenance-merge.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const id = 'ms_' + 'a'.repeat(32), key = '2'.repeat(64), pid = process.pid;
const file = 'crucible.config.json';
const intent = { id, purpose: '検証対象パスを修正', paths: [file] };

function configSource(padding: number) {
  return JSON.stringify({
    ...(padding ? { padding: 'x'.repeat(padding) } : {}),
    worktree: { junctions: [{ link: 'shared', target: 'assets' }] },
    verifyCommands: [{ name: 'test', command: 'node check.cjs', whenChanged: ['before/**'], tier: 'full' }],
  });
}

// Share only the committed seed. Each session owns its index, worktrees, SQLite files and hooks.
const seed = createCachedGitRepoFactory({
  prefix: 'maintenance-session-', userName: 'Test', userEmail: 'test@example.invalid',
  populate(root) {
    // Keep the seed commit independent of user-level hooks, just like the per-session clones.
    execFileSync('git', ['config', 'core.hooksPath', join(root, '.git', 'hooks')], { cwd: root, windowsHide: true });
    writeFileSync(join(root, '.gitignore'), '.crucible-runtime/\nnode_modules/\nshared/\n');
    mkdirSync(join(root, 'node_modules'));
    mkdirSync(join(root, 'assets'));
    writeFileSync(join(root, 'assets', 'data.txt'), 'stable');
    writeFileSync(join(root, 'check.cjs'), [
      "if (require('fs').readFileSync('shared/data.txt','utf8') !== 'stable') process.exit(2);",
      "if (require('./crucible.config.json').verifyCommands[0].name === 'disabled') process.exit(1);",
    ].join('\n'));
    writeFileSync(join(root, file), configSource(0));
  },
});
afterAll(() => seed.dispose());

async function fixture(paths = intent.paths, padding = 0) {
  const root = await seed.cloneRepo({ linkNodeModules: false });
  roots.push(root);
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: root, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  git('config', 'core.hooksPath', join(root, '.git', 'hooks'));
  const source = configSource(padding);
  if (padding) {
    writeFileSync(join(root, file), source);
    git('commit', '-m', 'oversized fixture', '--', file);
  }
  const base = git('rev-parse', 'HEAD');
  const services = {
    verify: undefined as MaintenanceServices['verify'] | undefined,
    assist: vi.fn(async (_input: MaintenanceAiInput) => ({ summary: '修正案', edits: [{ path: file, find: 'before/**', text: 'after/**' }] })),
    review: vi.fn(async (_input: MaintenanceAiInput) => ({ approved: true, summary: '確認済み' })),
  };
  const call = async (action: string, data = {}, secret = key): Promise<MaintenanceResponse> => {
    let out = '';
    const payload = Buffer.from(JSON.stringify({ id, ...data })).toString('base64url');
    const env = { CRUCIBLE_MAINTENANCE_KEY: secret };
    const result = await runCli(['maintenance', action, '--input', payload], {
      cwd: root, env, writeOut: s => { out += s; },
      maintenanceServices: {
        assist: services.assist, review: services.review, ...(services.verify ? { verify: services.verify } : {}),
      },
    });
    expect(result).toBe(0);
    expect(env.CRUCIBLE_MAINTENANCE_KEY).toBeUndefined();
    return JSON.parse(out);
  };
  const start = await call('start', { ...intent, base, paths });
  if (!('directory' in start)) throw Error('missing directory');
  const directory = start.directory;
  function checkedPreview(p: MaintenanceResponse) {
    if (!('digest' in p) || !p.digest || !p.files) throw Error('missing preview');
    return { digest: p.digest, files: p.files, diff: p.diff };
  }
  const preview = async () => checkedPreview(await call('preview'));
  async function ready(current?: MaintenanceResponse) {
    const p = current ? checkedPreview(current) : await preview();
    const result = await call('check', p);
    if (!('session' in result) || !result.session?.candidate) throw Error('missing candidate');
    return { ...p, candidate: result.session.candidate, pid };
  }
  return { root, git, source, directory, base, call, services, preview, ready };
}

it('lists triggers and simulates separate and mixed changes without running commands or writing state', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'verification-plan-'));
  roots.push(cwd);
  const source = JSON.stringify({
    verifyCommands: [
      { name: 'build', command: 'node build.cjs', whenChanged: ['src/**'] },
      { name: 'unit', command: 'node test.cjs', tier: 'full', whenChanged: ['src/**'], skipWhenOnly: ['src/icons/**'] },
    ],
    inspector: { capturePresets: [{ id: 'thumb', command: 'node capture.cjs', review: {
      changedGlobs: ['src/icons/**'], views: [{ target: 'targets/icon.png', output: 'icon.png' }],
    } }] },
  });
  writeFileSync(join(cwd, file), source);
  async function run(...args: string[]) {
    let output = '';
    expect(await runCli(['verification-plan', ...args], { cwd, env: {}, writeOut: s => { output += s; } })).toBe(0);
    return output;
  }
  expect(JSON.parse(await run('--json'))).toMatchObject({ checks: [], triggers: expect.arrayContaining([
    { name: 'build', field: 'whenChanged', paths: ['src/**'] },
    { name: 'unit', field: 'skipWhenOnly', paths: ['src/icons/**'] },
    { name: 'thumb', field: 'changedGlobs', paths: ['src/icons/**'] },
  ]) });
  const icon = 'src/icons/sample.cs', docs = 'docs/notes.md', files = icon + ',' + docs;
  const selected = { fast: ['build'], full: ['build'], visual: ['thumb'] };
  const none = { fast: [], full: [], visual: [] };
  const mixed = { ...selected, full: ['build', 'unit'] };
  expect(JSON.parse(await run('--files', files, '--json')).checks).toMatchObject([
    { files: [icon], before: selected, after: selected },
    { files: [docs], before: none, after: none },
    { files: [icon, docs], before: mixed, after: mixed },
  ]);
  expect(await run('--files', files)).toContain('thumb');
  for (const args of [['--files'], ['--files', 'src/a,,src/b'], ['--files=../bad'], ['--edit']]) {
    await expect(runCli(['verification-plan', ...args], { cwd, env: {} })).rejects.toThrow();
  }
  expect(readdirSync(cwd)).toEqual([file]);
  expect(readFileSync(join(cwd, file), 'utf8')).toBe(source);
});

const edit = { name: 'test', field: 'whenChanged', paths: ['after/**'] };
it('binds trigger edits and simulation to the approved configuration, session and current preview', async () => {
  const { call, preview, directory, source } = await fixture(['check.cjs']);
  const { digest } = await preview();
  await expect(call('verification-plan', { digest, files: [] })).rejects.toThrow();
  await expect(call('edit-trigger', { digest, edit })).rejects.toThrow();
  expect(readFileSync(join(directory, file), 'utf8')).toBe(source);
});

it('rejects an oversized combined patch before changing the working copy', async () => {
  const { directory, source, preview, call } = await fixture(intent.paths, 260 * 1024);
  const { digest } = await preview();
  await expect(call('edit-trigger', { digest, edit })).rejects.toThrow(/512 KiB/);
  expect(readFileSync(join(directory, file), 'utf8')).toBe(source);
  expect((await preview()).digest).toBe(digest);
});

it('leaves a staged configuration and its preview intact when asked to edit a trigger', async () => {
  const { git, directory, source, preview, call } = await fixture();
  const manual = source.replace('before/**', 'manual/**');
  writeFileSync(join(directory, file), manual);
  git('-C', directory, 'add', '--', file);
  const staged = await preview();
  await expect(call('edit-trigger', { digest: staged.digest, edit })).rejects.toThrow(/ステージ/);
  expect(readFileSync(join(directory, file), 'utf8')).toBe(manual);
  expect(git('-C', directory, 'show', ':' + file)).toBe(manual);
  expect(await preview()).toEqual(staged);
});

it('compares trigger selection against main, never grants approval from simulation and invalidates old reviews', async () => {
  const { root, directory, git, base, source, preview, call, ready, services } = await fixture();
  const { digest } = await preview();
  const files = ['after/sample.cs'];
  await expect(call('verification-plan', { digest, files }, '3'.repeat(64))).rejects.toThrow();
  await expect(call('edit-trigger', { digest, edit }, '3'.repeat(64))).rejects.toThrow();
  await expect(call('edit-trigger', { digest, edit: { ...edit, field: 'command' } })).rejects.toThrow();
  const updated = await call('edit-trigger', { digest, edit });
  expect(updated).toMatchObject({ ...await preview(), files: [file], session: { status: 'EDITING' } });
  expect(updated.digest).not.toBe(digest);
  await expect(call('verification-plan', { digest, files })).rejects.toThrow();
  await expect(call('edit-trigger', { digest, edit: { ...edit, paths: ['other/**'] } })).rejects.toThrow();
  const result = await call('verification-plan', { digest: updated.digest, files });
  expect(result).toMatchObject({ session: { status: 'EDITING' }, plan: {
    checks: [{ files, before: { full: [] }, after: { full: ['test'] } }],
  } });
  expect(services.review).not.toHaveBeenCalled();
  await expect(call('claim', { digest: updated.digest, candidate: base, pid })).rejects.toThrow();
  services.verify = async () => 'pass';
  const reviewed = await ready(updated);
  expect(await call('edit-trigger', { digest: reviewed.digest, edit })).toMatchObject({
    digest: reviewed.digest, session: { status: 'READY', candidate: reviewed.candidate },
  });
  const revised = await call('edit-trigger', { digest: reviewed.digest, edit: { ...edit, paths: ['other/**'] } });
  expect(revised.session?.status).toBe('EDITING');
  expect(revised.session?.candidate).toBeUndefined();
  expect(revised.session?.checked).toBeUndefined();
  await expect(call('claim', { ...reviewed, digest: revised.digest })).rejects.toThrow();
  expect(JSON.parse(readFileSync(join(directory, file), 'utf8'))).toEqual(JSON.parse(source.replace('before/**', 'other/**')));
  expect(git('rev-parse', 'HEAD')).toBe(base);
  expect(readFileSync(join(root, file), 'utf8')).toBe(source);
});

it('isolates authority, runs the old checks even when unmatched, and recovers an interrupted human fast-forward', async () => {
  const { root, directory, base, source, git, call, services, ready, preview } = await fixture();
  await expect(call('start', { ...intent, base })).rejects.toThrow();
  await expect(call('assist', { message: 'test' }, '3'.repeat(64))).rejects.toThrow();
  expect(services.assist).not.toHaveBeenCalled();
  expect(JSON.stringify(await call('status'))).not.toContain(key);
  const initial = await preview();
  const assisted = await call('assist', { ...initial, message: '更新' });
  await expect(call('assist', { ...initial, message: '古い画面' })).rejects.toThrow();
  expect(readFileSync(join(root, file), 'utf8')).toBe(source);
  const p = await ready(assisted);
  expect(services.review.mock.calls[0]?.[0]).toMatchObject({ history: [], evidence: expect.stringContaining('test') });
  expect(git('rev-parse', 'HEAD')).toBe(base);
  await expect(call('claim', { ...p, candidate: base })).rejects.toThrow();
  await call('claim', { ...p, pid: 2147483647 });
  await expect(call('claim', p)).rejects.toThrow();
  await expect(call('finish', { pid })).rejects.toThrow();
  await mergeMaintenance(root, base, p.candidate, p.files, () => true);
  expect(await call('recover')).toMatchObject({ session: { status: 'APPLIED' } });
  expect(await call('status')).toMatchObject({ history: [{ status: 'APPLIED', candidate: p.candidate }] });
  expect(git('rev-parse', 'HEAD')).toBe(p.candidate);
  expect(readFileSync(join(root, file), 'utf8')).toContain('after/**');
  expect(existsSync(directory)).toBe(false);
  expect(existsSync(join(root, 'node_modules'))).toBe(true);
  await expect(call('assist', { message: '再利用' })).rejects.toThrow();
});

it('fails closed on review rejection, post-verification edits, and stale discard previews', async () => {
  const { git, base, services, call, directory, source, preview, ready } = await fixture();
  const target = join(directory, file);
  writeFileSync(target, source.replace('before/**', 'pending/**'));
  services.review.mockResolvedValueOnce({ approved: false, summary: '差し戻し' });
  await expect(call('check', await preview())).rejects.toThrow('差し戻し');
  expect(await call('status')).toMatchObject({ session: { status: 'EDITING' } });
  const candidate = await ready();
  writeFileSync(target, source.replace('before/**', 'changed/**'));
  await expect(call('claim', candidate)).rejects.toThrow();
  writeFileSync(target, source);
  await expect(call('discard', candidate)).rejects.toThrow();
  expect(await call('discard', await preview())).toMatchObject({ session: { status: 'DISCARDED' } });
  expect(git('rev-parse', 'HEAD')).toBe(base);
  expect(existsSync(directory)).toBe(false);
});

it('never promotes concurrent edits or a candidate which changed its own check to pass', async () => {
  const { call, directory, source, services, preview, git, base } = await fixture();
  await call('assist', { ...await preview(), message: '検証' });
  services.verify = async () => {
    await expect(call('recover')).rejects.toThrow();
    await expect(call('assist', { message: '競合' })).rejects.toThrow();
    writeFileSync(join(directory, file), source);
    return 'pass';
  };
  await expect(call('check', await preview())).rejects.toThrow();
  expect(services.review).not.toHaveBeenCalled();
  writeFileSync(join(directory, file), source.replace('"test"', '"disabled"').replace('node check.cjs', 'node -v'));
  services.verify = undefined;
  const changed = await call('preview');
  await expect(call('check', { digest: changed.digest, additionalApproval: changed.additional!.token })).rejects.toThrow('検証失敗');
  expect(services.review).not.toHaveBeenCalled();
  git('commit', '--allow-empty', '-m', 'advanced');
  await expect(call('check', await preview())).rejects.toThrow();
  expect(git('rev-parse', 'HEAD')).not.toBe(base);
  await call('discard', await preview());
});

it('keeps ordinary chat out, clears the CLI secret and diagnoses registered worktrees without SQLite or project config', async () => {
  const { call, root, directory, preview } = await fixture();
  const env = { CRUCIBLE_CHAT_SESSION_ID: 'ordinary', CRUCIBLE_MAINTENANCE_KEY: key };
  await expect(runCli(['maintenance', 'status'], { cwd: root, env })).rejects.toThrow();
  expect(env.CRUCIBLE_MAINTENANCE_KEY).toBeUndefined();
  withStateDb(root, db => {
    const r = db.getProtocolMessage(id)!;
    expect(r.payloadJson).not.toContain(key);
    db.upsertProtocolMessage({ ...r, status: 'ASSISTING', payloadJson: JSON.stringify({
      ...JSON.parse(r.payloadJson), status: 'ASSISTING', pid: 2147483647,
    }) });
  });
  expect(await call('recover')).toMatchObject({ session: { status: 'EDITING' } });
  writeFileSync(join(root, file), 'bad config');
  expect(await call('diagnose')).toMatchObject({ worktrees: [realpathSync.native(directory).replaceAll('\\', '/')] });
  await call('discard', await preview());
});

it('can revoke an unusable session without a key or a valid preview and leaves the work untouched', async () => {
  const { root, directory, call, preview, base, git } = await fixture();
  const outside = join(directory, 'extra.txt');
  writeFileSync(outside, 'keep');
  await expect(preview()).rejects.toThrow();
  const release = (reply: string) => runCli(['maintenance', 'release', id], {
    cwd: root, env: {}, writeOut: () => {}, confirmMaintenanceRelease: async () => reply,
  });
  await expect(release('no')).rejects.toThrow();
  expect(await release(id)).toBe(0);
  expect(await call('status')).toMatchObject({ history: [{ status: 'RELEASED' }] });
  expect(readFileSync(outside, 'utf8')).toBe('keep');
  expect(git('rev-parse', 'HEAD')).toBe(base);
  await expect(call('recover')).rejects.toThrow();
});

it('extends the existing checkout with renewed authority and revokes approval of the old scope', async () => {
  const { call, preview, ready, directory, source } = await fixture();
  writeFileSync(join(directory, file), source.replace('before/**', 'after/**'));
  const approved = await ready();
  const data = { digest: approved.digest, paths: ['check.cjs'], reason: 'テスト修正' };
  await expect(call('extend', data, 'a'.repeat(64))).rejects.toThrow();
  for (const paths of [[file], ['../outside'], ['*.ts'], Array.from({length:32}, (_,i)=>i+'.ts')]) {
    await expect(call('extend', { ...data, paths })).rejects.toThrow();
  }
  const result = await call('extend', data);
  expect(result).toMatchObject({ directory, diff: approved.diff, session: {
    paths: [file, 'check.cjs'], status: 'EDITING', log: expect.arrayContaining([expect.stringContaining(data.reason)]),
  } });
  expect(result.session?.candidate).toBeUndefined();
  expect((await preview()).digest).not.toEqual(approved.digest);
  await expect(call('claim', approved)).rejects.toThrow();
  writeFileSync(join(directory, 'check.cjs'), '// revised');
  expect((await preview()).files).toContain('check.cjs');
  await call('extend', { ...data, digest: (await preview()).digest, paths: ['tests/new.ts'] });
  await call('discard', await preview());
});

it('checks the failing step separately on the original base without approving the candidate', async () => {
  const { call, directory, preview, source } = await fixture();
  writeFileSync(join(directory, file), source.replace('"test"', '"disabled"'));
  const { digest, files, diff, additional } = await call('preview');
  const before = { digest, files, diff };
  await expect(call('check', { ...before, additionalApproval: additional!.token })).rejects.toThrow('検証失敗');
  await expect(call('compare', { ...before, step: 'other' })).rejects.toThrow();
  const result = await call('compare', { ...before, step: 'test' });
  expect(result.session?.log.at(-1)).toContain('開始時の main で合格');
  expect(result.session?.status).toBe('EDITING');
  expect(await preview()).toEqual(before);
});

it('retries a rejected batch once from the unchanged checkout and binds failures to that preview', async () => {
  const { call, services, preview, directory, source } = await fixture();
  const batch = { summary: '修正', edits: [
    { path: file, find: 'before/**', text: 'partial/**' },
    { path: file, find: 'missing', text: 'oops' },
  ] };
  const request = { ...await preview(), message: '修正' };
  services.assist.mockResolvedValueOnce(batch);
  const result = await call('assist', request);
  expect(services.assist).toHaveBeenCalledTimes(2);
  expect(services.assist.mock.calls[1]![0].retryReason).toContain(file);
  expect(result.session?.log.join('\n')).toContain('再試行');
  const updated = source.replace('before/**', 'after/**');
  expect(readFileSync(join(directory, file), 'utf8')).toBe(updated);
  services.assist.mockClear().mockResolvedValue({ summary: '再試行', edits: batch.edits.slice(1) });
  const again = { digest: result.digest, message: '再度' };
  await expect(call('assist', again)).rejects.toThrow('見つかりません');
  expect(services.assist).toHaveBeenCalledTimes(2);
  expect((await call('status')).session?.failedDigest).toBe(again.digest);
  expect(readFileSync(join(directory, file), 'utf8')).toBe(updated);
});

it('plans authenticated drafts without changing READY, recording drafts or invoking services', async () => {
  const { call, services, preview, directory, ready } = await fixture([file, 'large.txt']);
  const assisted = await call('assist', { ...await preview(), message: '変更' });
  const { digest } = await ready(assisted);
  const before = (await call('status')).session!;
  const data = { digest, message: '下書き', selection: [['edit', ''], null] };
  services.assist.mockClear();
  services.review.mockClear();
  await expect(call('context-plan', data, 'a'.repeat(64))).rejects.toThrow('権限');
  const result = await call('context-plan', data);
  expect(result.capacity?.reviewMinimum).toBeGreaterThan(0);
  expect(JSON.stringify(result)).not.toContain('下書き');
  expect(result.session).toBeUndefined();
  await expect(call('assist-selected', { ...data, revision: -1 })).rejects.toThrow();
  expect((await call('status')).session).toEqual(before);
  writeFileSync(join(directory, 'large.txt'), '魚'.repeat(100000));
  await expect(call('context-plan', data)).rejects.toThrow();
  expect((await call('status')).session).toEqual(before);
  const oversized = { ...data, digest: (await preview()).digest, selection: [null, ['edit', '']] };
  const plan = (await call('context-plan', oversized)).capacity!;
  expect(plan.requiredBytes).toBeGreaterThan(plan.limit);
  const snapshot = await call('status');
  await expect(call('assist-selected', oversized)).rejects.toThrow('必須入力');
  expect(await call('status')).toEqual(snapshot);
  expect(services.assist).not.toHaveBeenCalled();
  expect(services.review).not.toHaveBeenCalled();
});

it('limits each batch and retry to the selected ranges without shrinking the review', async () => {
  const script = 'audit.mjs', tests = 'audit.test.mjs';
  const { call, services, preview, directory, ready } = await fixture([script, tests]);
  const original = 'const first = 1;\nexport function run({\n  flag\n}) {\n  return flag;\n}\nconst last = 2;\n';
  writeFileSync(join(directory, script), original);
  writeFileSync(join(directory, tests), 'test candidate\n');
  const request = { ...await preview(), message: '修正', selection: [['edit', 'run'], ['read', '']] };
  const edit = { path: script, find: 'return flag;', text: 'return !!flag;' };
  for (const bad of [{ ...edit, find: 'const last' }, { ...edit, find: '' }, { ...edit, path: tests, find: 'test' }]) {
    services.assist.mockResolvedValueOnce({ summary: 'out', edits: [edit, bad] });
    await expect(call('assist-selected', request)).rejects.toThrow('外');
    expect(readFileSync(join(directory, script), 'utf8')).toBe(original);
  }
  services.assist.mockResolvedValueOnce({ summary: 'miss', edits: [{ ...edit, find: 'missing' }] })
    .mockResolvedValueOnce({ summary: 'ok', edits: [edit] });
  const assisted = await call('assist-selected', request);
  expect(services.assist.mock.calls.at(-1)![0].selection).toEqual(services.assist.mock.calls.at(-2)![0].selection);
  expect(readFileSync(join(directory, tests), 'utf8')).toBe('test candidate\n');
  expect(readFileSync(join(directory, script), 'utf8')).toContain('return !!flag;');
  await ready(assisted);
  const review = services.review.mock.calls[0]![0];
  expect(review.selection).toBeUndefined();
  expect(review.diff).toContain('test candidate');
  expect(review.diff).toContain('return !!flag;');
});

it('rebinds the purpose without changing the diff or reusing a reviewed candidate', async () => {
  const { call, preview, ready, services } = await fixture();
  const assisted = await call('assist', { ...await preview(), message: '変更' });
  const prior = await ready(assisted);
  const purpose = '検証漏れのみ修正';
  const data = { digest: prior.digest, purpose };
  await expect(call('repurpose', data, 'a'.repeat(64))).rejects.toThrow();
  const updated = await call('repurpose', data);
  expect(updated.session).toMatchObject({ purpose, status: 'EDITING' });
  expect(updated.diff).toBe(prior.diff);
  expect(updated.session?.candidate).toBeUndefined();
  expect(updated.session?.log.at(-1)).toContain(purpose);
  await expect(call('claim', prior)).rejects.toThrow();
  await ready(updated);
  expect(services.review.mock.calls.at(-1)?.[0].purpose).toBe(purpose);
});

it('binds explicit consent to added and replaced checks and reviews only passing evidence', async () => {
  const { call, directory, services, source } = await fixture();
  const config = JSON.parse(source);
  config.verifyCommands[0].command = 'node --version';
  config.verifyCommands.push({ name: 'extra', command: 'node missing.cjs', whenChanged: ['other/**'] });
  const save = () => writeFileSync(join(directory, file), JSON.stringify(config));
  save();
  const first = await call('preview');
  expect(first.additional?.steps.map(s => s.name)).toEqual(['test','extra']);
  const check = (digest?: string, additionalApproval?: string) => call('check', { digest, additionalApproval });
  await expect(check(first.digest)).rejects.toThrow('追加検証');
  await expect(check(first.digest, first.additional!.token)).rejects.toThrow('検証失敗 extra');
  expect(services.review).not.toHaveBeenCalled();
  config.verifyCommands[1].command = 'node -v';
  save();
  const second = await call('preview');
  await expect(check(second.digest, first.additional!.token)).rejects.toThrow('追加検証');
  await check(second.digest, second.additional!.token);
  expect(services.review.mock.calls[0]?.[0].evidence).toContain('検証合格 test / 追加検証合格 test, extra');
});
