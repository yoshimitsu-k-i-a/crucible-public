import { intervalReport } from '../../../src/observability/telemetry/interval-report.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { parseConfig, DEFAULT_CONFIG } from '../../../src/config.js';
import { parseEnvironment } from '../../../src/infrastructure/environment/environment-profile.js';
import { approveEnvironment, ensureEnvironment, environmentPlan } from '../../../src/infrastructure/environment/environment-manager.js';
import { withStateDb } from '../../../src/infrastructure/database/state-db.js';
import { verifyWorkspace } from '../../../src/verification/evidence/verifier.js';

const dirs: string[] = [];
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-environment-'));
  dirs.push(root);
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  const target = path.join(root, 'worktree');
  fs.mkdirSync(target);
  const config = parseEnvironment({ verifyProfile: 'dev', profiles: { dev: {
    requires: ['node'], unsetEnv: ['IDE_HOOK'], autoRepair: true, maxRetries: 1,
    prepare: [{ command: 'node', args: ['-e', "const fs=require('fs'); if(process.env.IDE_HOOK)process.exit(3); if(!fs.existsSync('retry')){fs.writeFileSync('retry','1');process.exit(1)} fs.writeFileSync('app.dll','ready')"] }],
    verify: [{ fileExists: 'app.dll' }, { fileExists: 'run.js', noBom: true }],
  } } });
  fs.writeFileSync(path.join(target, 'run.js'), '// test');
  return { root, target, config, grant: () => approveEnvironment(root, config, 'dev', environmentPlan(root, config, 'dev').digest) };
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

it('prepares only after approval, rechecks, isolates env, skips ready builds and invalidates changed grants', async () => {
  const { root, target, config, grant } = fixture();
  const base = { ...process.env, IDE_HOOK: 'bad' };
  const prepare = () => ensureEnvironment(root, target, config, 'dev', 'task', base);
  await expect(prepare()).rejects.toThrow('approval');
  expect(fs.existsSync(path.join(target, 'retry'))).toBe(false);
  grant();
  const [env] = await Promise.all([prepare(), prepare()]);
  expect(env.IDE_HOOK).toBeUndefined();
  expect(base.IDE_HOOK).toBe('bad');
  expect(fs.readFileSync(path.join(target, 'app.dll'), 'utf8')).toBe('ready');
  expect(fs.existsSync(path.join(root, 'app.dll'))).toBe(false);
  const spans = withStateDb(root, db => db.listExecutionSpans({ stage: 'environment' }));
  expect(spans.map(s => s.detailSummary)).toEqual(['dev attempts=0','dev attempts=2','dev attempts=0']);
  const report = intervalReport({ from: Date.now()-60000, until: Date.now()+1000 }, spans, [], [], 150);
  expect(report.environment).toEqual({ blocked: 1, ready: 1, repairs: 1, recovered: 1, retries: 1 });
  config.profiles.dev!.maxRetries = 0;
  await expect(prepare()).rejects.toThrow('approval');
});
it('blocks verification on a source BOM without rewriting it', async () => {
  const { root, target, config, grant } = fixture();
  grant();
  const file = path.join(target, 'run.js');
  fs.writeFileSync(file, '\ufeff#!/usr/bin/env node');
  const result = await verifyWorkspace(target, { ...DEFAULT_CONFIG, environment: config }, { environmentOwner: { root, slug: 'task' } });
  expect(result.steps.at(-1)).toMatchObject({ step: 'environment', passed: false, detail: expect.stringContaining('BOM') });
  expect(fs.readFileSync(file, 'utf8')).toMatch(/^\ufeff/);
});
it('fails if successful commands do not produce the required output', async () => {
  const { root, target, config, grant } = fixture();
  config.profiles.dev!.prepare[0]!.args = ['-e','process.exit(0)'];
  grant();
  await expect(ensureEnvironment(root, target, config, 'dev', 'task')).rejects.toThrow('Still missing');
});
it.each(['../secret','C:\\file','/etc/file','a/../file','a:stream'])('rejects unsafe check %s', fileExists => {
  expect(() => parseEnvironment({ profiles: { dev: { verify: [{ fileExists }] } } })).toThrow();
});
it('retains the capture profile when loading config', () => {
  const { config } = fixture();
  const result = parseConfig({ ...DEFAULT_CONFIG, environment: config, inspector: { capturePresets: [
    { id: 'shot', command: 'node shot.js', environmentProfile: 'dev' },
  ] } });
  expect(result.inspector?.capturePresets?.[0]?.environmentProfile).toBe('dev');
  expect(result.environment?.verifyProfile).toBe('dev');
});
