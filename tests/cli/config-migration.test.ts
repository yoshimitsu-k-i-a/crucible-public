import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli.js';
import { CONFIG_FILE_NAME, loadConfig } from '../../src/config.js';

describe('config migrate', () => {
  let root: string, file: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-config-'));
    file = path.join(root, CONFIG_FILE_NAME);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  async function migrate(...args: string[]) {
    let output = '';
    const code = await runCli(['config', 'migrate', '--repo', root, '--json', ...args], {
      writeOut: text => { output += text; },
    });
    return { code, ...JSON.parse(output) };
  }

  it('diagnoses the entire Sample legacy config in one pass and preserves unrelated fields', async () => {
    const worker = { provider: 'agy', model: 'gemini-pro-orchestrator', effort: 'default' };
    const extra = { custom: 'private value' };
    const original = JSON.stringify({ defaultBlindMode: 'audit', surgeon: worker, extra });
    fs.writeFileSync(file, original);
    expect(() => loadConfig(root, {})).toThrow(/defaultBlindMode[\s\S]*surgeon[\s\S]*config migrate/);
    const preview = await migrate();
    expect(preview).toEqual({ code: 0, applied: false, errors: [], renames: [
      { from: 'defaultBlindMode', to: 'defaultReviewMode' }, { from: 'surgeon', to: 'worker' },
    ] });
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
    expect((await migrate('--apply')).applied).toBe(true);
    expect(loadConfig(root, {})).toMatchObject({ defaultReviewMode: 'audit', worker });
    const changed = fs.readFileSync(file, 'utf8');
    expect(JSON.parse(changed)).toEqual({ defaultReviewMode: 'audit', worker, extra });
    expect(await migrate('--apply')).toEqual({ code: 0, applied: false, errors: [], renames: [] });
    expect(fs.readFileSync(file, 'utf8')).toBe(changed);
  });

  it('moves nested keys with their parent and validates the resulting configuration', async () => {
    const quick = { provider: 'codex', model: 'test', effort: 'low' };
    fs.writeFileSync(file, JSON.stringify({ surgeonAdaptiveTimeout: { enabled: true },
      surgeon: { model: 'local' }, models: { triage: quick }, e2e: { enabled: false, rubric: {} } }));
    expect(await migrate('--apply')).toMatchObject({ code: 0, applied: true });
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
      worker: { model: 'local', adaptiveTimeout: { enabled: true } }, models: { quick }, e2e: { enabled: false, criteria: {} },
    });
  });

  it.each([
    { surgeon: {}, worker: {} },
    { surgeon: { adaptiveTimeout: {} }, surgeonAdaptiveTimeout: {} },
    { worker: false, surgeonAdaptiveTimeout: {} },
    { models: { quick: {}, triage: {} } },
    { defaultBlindMode: 'invalid' },
  ])('rejects a collision or invalid result without writing any fields', async config => {
    const original = JSON.stringify({ contextPack: {}, ...config });
    fs.writeFileSync(file, original);
    expect(await migrate('--apply')).toMatchObject({ code: 1, applied: false });
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
  });

  it('fails closed on duplicate keys, extra flags and linked files', async () => {
    const original = '{"surgeon":{},"surgeon":{}}';
    fs.writeFileSync(file, original);
    await expect(migrate('--apply')).rejects.toThrow(/Duplicate/);
    await expect(migrate('--apply', '--dry-run')).rejects.toThrow(/Usage/);
    fs.linkSync(file, path.join(root, 'alias'));
    await expect(migrate('--apply')).rejects.toThrow(/unlinked/);
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
  });
});
