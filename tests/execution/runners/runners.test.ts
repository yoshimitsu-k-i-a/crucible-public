import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess, spawn } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { buildAgyArgs, evaluateZeroContextPreToolUse, invokeAgyReadOnlyJson, invokeAgyRunner, parseAgyStreamJson, resolveAgyModelInvocation, ZERO_CONTEXT_EVAL_DENY_TOOLS } from '../../../src/execution/runners/agy-runner.js';
import {
  buildClaudeArgs,
  buildClaudeSurgeonArgs,
  CLAUDE_SURGEON_SETTINGS,
  invokeClaudeRunner,
  invokeClaudeSurgeon,
  parseClaudeJsonOutput,
  parseClaudeStreamJson,
  parseClaudeStreamProgressLine,
} from '../../../src/execution/runners/claude-runner.js';
import {
  buildCodexArgs,
  buildCodexReadOnlyJsonArgs,
  buildCodexSurgeonArgs,
  buildCodexSurgeonResumeArgs,
  CODEX_ISOLATION_ARGS,
  invokeCodexReadOnlyJson,
  invokeCodexRunner,
  parseCodexJsonl,
  parseCodexSurgeonJsonl,
  parseCodexSurgeonProgressLine,
} from '../../../src/execution/runners/codex-runner.js';
import { AUDIT_JSON_SCHEMA, BLACKBOX_JSON_SCHEMA, ProcessRunError, runChildProcess } from '../../../src/execution/runners/process-runner.js';
import type { SurgeonProgressEvent } from '../../../src/types.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFakeSpawn(handler: (cmd: string, args: string[], opts: Record<string, unknown>, stdinData: string) => { code: number; stdout: string; stderr?: string }): typeof spawn {
  return ((cmd: string, args: string[], opts: Record<string, unknown>) => {
    const child = new EventEmitter() as unknown as ChildProcess & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      exitCode: number | null;
      kill: () => boolean;
      unref: () => void;
    };
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.kill = () => true;
    child.unref = () => {};

    let stdinBuf = '';
    child.stdin.on('data', (chunk) => {
      stdinBuf += chunk.toString('utf8');
    });
    child.stdin.on('finish', () => {
      const res = handler(cmd, args, opts, stdinBuf);
      queueMicrotask(() => {
        if (res.stdout) child.stdout.write(res.stdout);
        if (res.stderr) child.stderr.write(res.stderr);
        child.stdout.end();
        child.stderr.end();
        child.exitCode = res.code;
        child.emit('close', res.code);
      });
    });
    return child;
  }) as unknown as typeof spawn;
}

function assertStrictSchema(schema: Record<string, unknown>, label = 'root'): void {
  if (schema['type'] === 'object') {
    expect(schema['additionalProperties'], `${label}.additionalProperties`).toBe(false);
    const props = schema['properties'] as Record<string, Record<string, unknown>>;
    const req = schema['required'] as string[];
    expect(Array.isArray(req), `${label}.required`).toBe(true);
    for (const key of Object.keys(props)) {
      expect(req, `${label} missing required key "${key}"`).toContain(key);
      assertStrictSchema(props[key]!, `${label}.${key}`);
    }
  } else if (schema['type'] === 'array' && schema['items']) {
    assertStrictSchema(schema['items'] as Record<string, unknown>, `${label}[]`);
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Strict JSON Schemas', () => {
  it('ensures every object node has additionalProperties:false and all properties in required for OpenAI/Codex', () => {
    assertStrictSchema(AUDIT_JSON_SCHEMA, 'AUDIT_JSON_SCHEMA');
    assertStrictSchema(BLACKBOX_JSON_SCHEMA, 'BLACKBOX_JSON_SCHEMA');
  });
});

describe('CLI Argument Builders & Parsers', () => {
  it('never passes --bare to claude and keeps isolation flags on codex and agy', () => {
    const claudeArgs = buildClaudeArgs({ model: 'opus', effort: 'high', jsonSchema: AUDIT_JSON_SCHEMA });
    expect(claudeArgs).not.toContain('--bare');
    expect(claudeArgs).toContain('--safe-mode');
    expect(claudeArgs).toContain('--strict-mcp-config');
    expect(claudeArgs).toContain('--tools');
    expect(claudeArgs[claudeArgs.indexOf('--tools') + 1]).toBe('');
    expect(claudeArgs).toContain('--effort');

    const codexArgs = buildCodexArgs({ model: 'gpt-6.1-sol', effort: 'ultra', schemaFilePath: '/tmp/s.json', emptyCwd: '/tmp/w' });
    expect(codexArgs).toContain('--sandbox');
    expect(codexArgs).toContain('read-only');
    expect(CODEX_ISOLATION_ARGS).toContain('--ignore-user-config');
    expect(CODEX_ISOLATION_ARGS).toContain('features.shell_tool=false');
    expect(CODEX_ISOLATION_ARGS).toContain('features.remote_plugin=false');
    expect(CODEX_ISOLATION_ARGS).toContain('plugins={}');

    const orchArgs = buildAgyArgs({ model: 'gemini-pro-orchestrator', effort: 'default', schemaFilePath: '/tmp/s.json' });
    expect(orchArgs).toContain('--disable-slash-commands');
    expect(orchArgs).toContain('--json-schema');
    expect(orchArgs).not.toContain('--effort');

    const neonOrchArgs = buildAgyArgs({ model: 'gemini-pro-orchestrator-neon-xhigh', effort: 'xhigh', schemaFilePath: '/tmp/s.json', settingsFilePath: '/tmp/settings.json' });
    expect(neonOrchArgs[neonOrchArgs.indexOf('--model') + 1]).toBe('gemini-pro-orchestrator-neon');
    expect(neonOrchArgs[neonOrchArgs.indexOf('--settings') + 1]).toBe('/tmp/settings.json');
    expect(neonOrchArgs).not.toContain('--effort');

    const carbonOrchArgs = buildAgyArgs({ model: 'gemini-pro-orchestrator-carbon-high', effort: 'high', schemaFilePath: '/tmp/s.json', settingsFilePath: '/tmp/settings.json' });
    expect(carbonOrchArgs[carbonOrchArgs.indexOf('--model') + 1]).toBe('gemini-pro-orchestrator');
    expect(carbonOrchArgs[carbonOrchArgs.indexOf('--settings') + 1]).toBe('/tmp/settings.json');
    expect(carbonOrchArgs).not.toContain('--effort');

    const carbonArgs = buildAgyArgs({ model: 'gemini-4-carbon-high', effort: 'high', schemaFilePath: '/tmp/s.json' });
    expect(carbonArgs).toContain('--effort');
    expect(carbonArgs[carbonArgs.indexOf('--effort') + 1]).toBe('high');
    expect(carbonArgs).not.toContain('--settings');
  });

  it('translates Crucible Orchestrator IDs and legacy Orchestrator slugs via resolveAgyModelInvocation', () => {
    const cases: Array<{ model: string; effort?: string; expected: { cliModel: string; omitEffort: boolean; orchestratorPlanner?: string } }> = [
      { model: 'gemini-pro-orchestrator-neon-low', expected: { cliModel: 'gemini-pro-orchestrator-neon', omitEffort: true, orchestratorPlanner: 'Gemini 4 Neon (Low)' } },
      { model: 'gemini-pro-orchestrator-neon-medium', expected: { cliModel: 'gemini-pro-orchestrator-neon', omitEffort: true, orchestratorPlanner: 'Gemini 4 Neon (Medium)' } },
      { model: 'gemini-pro-orchestrator-neon-high', expected: { cliModel: 'gemini-pro-orchestrator-neon', omitEffort: true, orchestratorPlanner: 'Gemini 4 Neon (High)' } },
      { model: 'GEMINI-PRO-ORCHESTRATOR-NEON-XHIGH', effort: 'default', expected: { cliModel: 'gemini-pro-orchestrator-neon', omitEffort: true, orchestratorPlanner: 'Gemini 4 Neon (XHigh)' } },
      { model: 'gemini-pro-orchestrator-carbon-low', expected: { cliModel: 'gemini-pro-orchestrator', omitEffort: true, orchestratorPlanner: 'Gemini 4 Carbon (Low)' } },
      { model: 'gemini-pro-orchestrator-carbon-medium', expected: { cliModel: 'gemini-pro-orchestrator', omitEffort: true, orchestratorPlanner: 'Gemini 4 Carbon (Medium)' } },
      { model: 'gemini-pro-orchestrator-carbon-high', effort: 'high', expected: { cliModel: 'gemini-pro-orchestrator', omitEffort: true, orchestratorPlanner: 'Gemini 4 Carbon (High)' } },
      { model: 'orchestrator-claude-opus-5-5-low', expected: { cliModel: 'gemini-pro-orchestrator', omitEffort: true, orchestratorPlanner: 'Claude Opus 5.5 (Low)' } },
      { model: 'orchestrator-claude-opus-5-5-medium', expected: { cliModel: 'gemini-pro-orchestrator', omitEffort: true, orchestratorPlanner: 'Claude Opus 5.5 (Medium)' } },
      { model: 'orchestrator-claude-opus-5-5-high', effort: 'high', expected: { cliModel: 'gemini-pro-orchestrator', omitEffort: true, orchestratorPlanner: 'Claude Opus 5.5 (High)' } },
      { model: 'gemini-pro-orchestrator-neon', effort: 'xhigh', expected: { cliModel: 'gemini-pro-orchestrator-neon', omitEffort: true, orchestratorPlanner: 'Gemini 4 Neon (XHigh)' } },
      { model: 'gemini-pro-orchestrator', effort: 'high', expected: { cliModel: 'gemini-pro-orchestrator', omitEffort: true, orchestratorPlanner: 'Gemini 4 Carbon (High)' } },
      { model: 'gemini-pro-orchestrator-neon', effort: 'default', expected: { cliModel: 'gemini-pro-orchestrator-neon', omitEffort: true } },
      { model: 'gemini-pro-orchestrator', expected: { cliModel: 'gemini-pro-orchestrator', omitEffort: true } },
      { model: 'gemini-pro-orchestrator-argon', effort: 'default', expected: { cliModel: 'gemini-pro-orchestrator-argon', omitEffort: true } },
      { model: 'gemini-4-carbon-high', effort: 'high', expected: { cliModel: 'gemini-4-carbon-high', omitEffort: false } },
      { model: 'claude-opus-5-5-high', effort: 'default', expected: { cliModel: 'claude-opus-5-5-high', omitEffort: true } },
      { model: 'gemini-4-neon-low', effort: 'low', expected: { cliModel: 'gemini-4-neon-low', omitEffort: false } },
      { model: 'gemini-4-neon-medium', effort: 'medium', expected: { cliModel: 'gemini-4-neon-medium', omitEffort: false } },
      { model: 'gemini-4-neon-high', expected: { cliModel: 'gemini-4-neon-high', omitEffort: true } },
      { model: 'gemini-4-neon-xhigh', effort: 'default', expected: { cliModel: 'gemini-4-neon-xhigh', omitEffort: true } },
      { model: 'gemini-4-neon-low', effort: 'xhigh', expected: { cliModel: 'gemini-4-neon-low', omitEffort: true } },
      { model: 'gemini-4-neon-high', effort: 'low', expected: { cliModel: 'gemini-4-neon-high', omitEffort: true } },
    ];
    for (const c of cases) {
      expect(resolveAgyModelInvocation(c.model, c.effort)).toEqual(c.expected);
    }
  });

  it('parses agy NDJSON, codex JSONL, and claude JSON outputs accurately', () => {
    const agyParsed = parseAgyStreamJson([
      JSON.stringify({ event: 'init', init: { model: 'gemini-4-carbon-high' } }),
      JSON.stringify({ event: 'result', result: { structured_output: { recommendation: 'APPROVE' } } }),
    ].join('\n'));
    expect(agyParsed.observedModel).toBe('gemini-4-carbon-high');
    expect(agyParsed.structuredOutput).toEqual({ recommendation: 'APPROVE' });

    const codexParsed = parseCodexJsonl([
      JSON.stringify({ type: 'thread.started', thread_id: 't1' }),
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '{"recommendation":"SIMPLIFY"}' } }),
      JSON.stringify({ type: 'turn.completed' }),
    ].join('\n'));
    expect(codexParsed.rawOutput).toBe('{"recommendation":"SIMPLIFY"}');

    expect(() =>
      parseCodexJsonl([
        JSON.stringify({ type: 'thread.started', thread_id: 't1' }),
        JSON.stringify({ type: 'turn.started' }),
        JSON.stringify({ type: 'item.started', item: { type: 'command_execution' } }),
      ].join('\n')),
    ).toThrow(/Disallowed tool execution/);

    const claudeParsed = parseClaudeJsonOutput(
      JSON.stringify({
        type: 'result',
        is_error: false,
        structured_output: { recommendation: 'APPROVE' },
        modelUsage: { 'claude-opus-5-5': {} },
      }),
      '',
      0,
    );
    expect(claudeParsed.observedModel).toBe('claude-opus-5-5');
    expect(claudeParsed.parsedJson).toEqual({ recommendation: 'APPROVE' });

    expect(() =>
      parseClaudeJsonOutput(
        JSON.stringify({ type: 'result', is_error: true, result: "You've hit your limit · resets 5pm" }),
        '',
        1,
      ),
    ).toThrow(/hit your limit/i);
  });
});

describe('Runner Sandbox & Auth Isolation', () => {
  it('copies Codex auth from ~/.sidp without mutating it and persists refreshes only under ~/.crucible', async () => {
    const fakeHome = makeTempDir('crucible-home-');
    const sidpAuthDir = path.join(fakeHome, '.sidp', 'codex-auth');
    fs.mkdirSync(sidpAuthDir, { recursive: true });
    const sidpAuthFile = path.join(sidpAuthDir, 'auth.json');
    fs.writeFileSync(sidpAuthFile, '{"token":"initial"}', 'utf8');

    const fakeSpawn = createFakeSpawn((_cmd, _args, opts) => {
      const env = opts['env'] as NodeJS.ProcessEnv;
      const codexHome = env['CODEX_HOME']!;
      expect(fs.readFileSync(path.join(codexHome, 'auth.json'), 'utf8')).toBe('{"token":"initial"}');
      fs.writeFileSync(path.join(codexHome, 'auth.json'), '{"token":"refreshed"}', 'utf8');
      return {
        code: 0,
        stdout: [
          JSON.stringify({ type: 'thread.started', thread_id: 't1' }),
          JSON.stringify({ type: 'turn.started' }),
          JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '{"ok":true}' } }),
          JSON.stringify({ type: 'turn.completed' }),
        ].join('\n'),
      };
    });

    const res = await invokeCodexRunner(
      { model: 'gpt-6.1-sol', effort: 'ultra', prompt: 'hi', jsonSchema: BLACKBOX_JSON_SCHEMA, timeoutMs: 5000, env: {} },
      { executablePath: 'fake-codex', homeDir: fakeHome, spawnImpl: fakeSpawn },
    );

    expect(res.parsedJson).toEqual({ ok: true });
    expect(fs.readFileSync(sidpAuthFile, 'utf8')).toBe('{"token":"initial"}');
    expect(fs.readFileSync(path.join(fakeHome, '.crucible', 'codex-auth', 'auth.json'), 'utf8')).toBe('{"token":"refreshed"}');
  });

  it('invokes agy and claude inside empty temporary cwds', async () => {
    let agyCwd = '';
    const agyRes = await invokeAgyRunner(
      { model: 'gemini-4-carbon-high', effort: 'high', prompt: 'audit', jsonSchema: AUDIT_JSON_SCHEMA, timeoutMs: 5000 },
      {
        executablePath: 'fake-agy',
        spawnImpl: createFakeSpawn((_cmd, _args, opts) => {
          agyCwd = String(opts['cwd']);
          expect(fs.readdirSync(agyCwd)).toEqual(['.agents']);
          return { code: 0, stdout: JSON.stringify({ event: 'result', result: { model: 'gemini-4-carbon-high', structured_output: { ok: 1 } } }) };
        }),
      },
    );
    expect(agyRes.parsedJson).toEqual({ ok: 1 });
    expect(fs.existsSync(agyCwd)).toBe(false);

    // Orchestrator planner settings file + observedModel preservation over generic stream slug
    let seenArgs: string[] = [];
    let seenSettings: unknown;
    const orchRes = await invokeAgyRunner(
      { model: 'orchestrator-claude-opus-5-5-high', effort: 'high', prompt: 'audit', jsonSchema: AUDIT_JSON_SCHEMA, timeoutMs: 5000, env: { CRUCIBLE_AGY_BRAIN_DIR: makeTempDir('crucible-empty-brain-') } },
      {
        executablePath: 'fake-agy',
        spawnImpl: createFakeSpawn((_cmd, args) => {
          seenArgs = args;
          const settingsPath = args[args.indexOf('--settings') + 1]!;
          seenSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
          return { code: 0, stdout: JSON.stringify({ event: 'result', result: { model: 'gemini-pro-orchestrator', structured_output: { ok: 3 } } }) };
        }),
      },
    );
    expect(seenArgs).toContain('--settings');
    expect(seenArgs).not.toContain('--effort');
    expect(seenArgs[seenArgs.indexOf('--model') + 1]).toBe('gemini-pro-orchestrator');
    expect(seenSettings).toEqual({
      orchestrator: { planner: 'Claude Opus 5.5 (High)' },
      permissions: { deny: [...ZERO_CONTEXT_EVAL_DENY_TOOLS, 'read_file'] },
    });
    expect(orchRes.observedModel).toBe('orchestrator-claude-opus-5-5-high');

    // When transcript records the actual planner model alongside generic stream slug, prefer the transcript planner model (excluding hydrogen/helium executors)
    const brainDir = makeTempDir('crucible-orch-brain-');
    for (const [idx, executorModel] of ['gemini-4-hydrogen-high', 'gemini-helium-high'].entries()) {
      const convId = `conv-orch-${idx + 1}`;
      const convLogDir = path.join(brainDir, convId, '.system_generated', 'logs');
      fs.mkdirSync(convLogDir, { recursive: true });
      fs.writeFileSync(path.join(convLogDir, 'transcript.jsonl'), [
        JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', model: executorModel, input_tokens: 100, cache_read_tokens: 0, output_tokens: 10 }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', model: 'claude-opus-5-5-high', input_tokens: 500, cache_read_tokens: 0, output_tokens: 50 }),
      ].join('\n'));
      const orchTranscriptRes = await invokeAgyRunner(
        { model: 'orchestrator-claude-opus-5-5-high', effort: 'high', prompt: 'audit', jsonSchema: AUDIT_JSON_SCHEMA, timeoutMs: 5000, env: { CRUCIBLE_AGY_BRAIN_DIR: brainDir } },
        {
          executablePath: 'fake-agy',
          spawnImpl: createFakeSpawn(() => ({
            code: 0,
            stdout: [
              JSON.stringify({ event: 'init', init: { conversation_id: convId, model: 'gemini-pro-orchestrator' } }),
              JSON.stringify({ event: 'result', result: { conversation_id: convId, structured_output: { ok: 4 } } }),
            ].join('\n'),
          })),
        },
      );
      expect(orchTranscriptRes.observedModel, executorModel).toBe('claude-opus-5-5-high');
    }

    let claudeCwd = '';
    const claudeRes = await invokeClaudeRunner(
      { model: 'opus', effort: 'high', prompt: 'audit', jsonSchema: AUDIT_JSON_SCHEMA, timeoutMs: 5000 },
      {
        executablePath: 'fake-claude',
        spawnImpl: createFakeSpawn((_cmd, _args, opts) => {
          claudeCwd = String(opts['cwd']);
          expect(fs.readdirSync(claudeCwd)).toEqual([]);
          return { code: 0, stdout: JSON.stringify({ type: 'result', is_error: false, structured_output: { ok: 2 } }) };
        }),
      },
    );
    expect(claudeRes.parsedJson).toEqual({ ok: 2 });
    expect(fs.existsSync(claudeCwd)).toBe(false);
  });

  it('forwards windowsVerbatimArguments to spawn only when specified', async () => {
    const dir = makeTempDir('crucible-spawn-opts-');
    const seenOpts: Array<Record<string, unknown>> = [];
    const fakeSpawn = createFakeSpawn((_cmd, _args, opts) => {
      seenOpts.push(opts);
      return { code: 0, stdout: 'ok' };
    });

    await runChildProcess({ command: 'echo', args: ['a'], cwd: dir, timeoutMs: 5000, spawnImpl: fakeSpawn });
    await runChildProcess({ command: 'cmd.exe', args: ['/d', '/s', '/c', '"echo a"'], cwd: dir, timeoutMs: 5000, windowsVerbatimArguments: true, spawnImpl: fakeSpawn });

    expect('windowsVerbatimArguments' in seenOpts[0]!).toBe(false);
    expect(seenOpts[1]!['windowsVerbatimArguments']).toBe(true);
  });
});

describe('Codex Read-Only JSON Image Runner', () => {
  it('enables view_image and attaches -i/-C/--output-schema when images are supplied without mutating CODEX_ISOLATION_ARGS', () => {
    const noImgArgs = buildCodexReadOnlyJsonArgs({ model: 'gpt-6.2-sol', effort: 'high', schemaFilePath: '/tmp/s.json', cwd: '/tmp/stage' });
    expect(noImgArgs).toContain('features.view_image=false');
    expect(noImgArgs).not.toContain('-i');

    const imgArgs = buildCodexReadOnlyJsonArgs({
      model: 'gpt-6.2-sol', effort: 'high', schemaFilePath: '/tmp/s.json', cwd: '/tmp/stage',
      images: ['/tmp/stage/evidence/a.png'],
    });
    expect(imgArgs).toContain('features.view_image=true');
    expect(imgArgs).not.toContain('features.view_image=false');
    expect(imgArgs).toContain('features.shell_tool=false');
    expect(imgArgs).toContain('mcp_servers={}');
    expect(imgArgs).toContain('web_search="disabled"');
    expect(imgArgs[imgArgs.indexOf('--sandbox') + 1]).toBe('read-only');
    expect(imgArgs[imgArgs.indexOf('--output-schema') + 1]).toBe('/tmp/s.json');
    expect(imgArgs[imgArgs.indexOf('-i') + 1]).toBe('/tmp/stage/evidence/a.png');
    expect(imgArgs.slice(-3)).toEqual(['-C', '/tmp/stage', '-']);
    expect(CODEX_ISOLATION_ARGS).toContain('features.view_image=false');
  });

  it('rejects escaping/missing image paths and succeeds with valid staged image + isolated CODEX_HOME', async () => {
    const fakeHome = makeTempDir('crucible-ro-home-');
    const stageDir = makeTempDir('crucible-ro-stage-');
    const outsideDir = makeTempDir('crucible-ro-out-');
    const insideImg = path.join(stageDir, 'evidence', 'shot.png');
    const outsideImg = path.join(outsideDir, 'secret.png');
    fs.mkdirSync(path.dirname(insideImg), { recursive: true });
    fs.writeFileSync(insideImg, 'PNG');
    fs.writeFileSync(outsideImg, 'SECRET');

    await expect(invokeCodexReadOnlyJson({
      cwd: path.join(stageDir, 'missing'), model: 'm', effort: 'high', prompt: 'p', jsonSchema: {}, timeoutMs: 5000,
    })).rejects.toThrow(/does not exist/);

    for (const badImg of ['../secret.png', outsideImg, path.join(stageDir, 'evidence'), 'evidence/missing.png']) {
      await expect(invokeCodexReadOnlyJson(
        { cwd: stageDir, model: 'm', effort: 'high', prompt: 'p', jsonSchema: {}, images: [badImg], timeoutMs: 5000 },
        { executablePath: 'fake-codex', homeDir: fakeHome },
      )).rejects.toThrow(/escapes cwd|non-symlink regular file|does not exist/);
    }

    const linkImg = path.join(stageDir, 'evidence', 'link.png');
    let symlinkCreated = false;
    try { fs.symlinkSync(outsideImg, linkImg); symlinkCreated = true; } catch { /* unprivileged Windows */ }
    if (symlinkCreated) {
      await expect(invokeCodexReadOnlyJson(
        { cwd: stageDir, model: 'm', effort: 'high', prompt: 'p', jsonSchema: {}, images: [linkImg], timeoutMs: 5000 },
        { executablePath: 'fake-codex', homeDir: fakeHome },
      )).rejects.toThrow(/non-symlink regular file|escapes cwd/);
    }

    let seenArgs: string[] = [];
    let seenCwd = '';
    const res = await invokeCodexReadOnlyJson(
      { cwd: stageDir, model: 'gpt-6.2-sol', effort: 'high', prompt: 'eval', jsonSchema: { type: 'object' }, images: [insideImg], timeoutMs: 5000, env: {} },
      {
        executablePath: 'fake-codex',
        homeDir: fakeHome,
        spawnImpl: createFakeSpawn((_cmd, args, opts) => {
          seenArgs = args;
          seenCwd = String(opts['cwd']);
          expect((opts['env'] as NodeJS.ProcessEnv)['CODEX_HOME']).toBeTruthy();
          return {
            code: 0,
            stdout: [
              JSON.stringify({ type: 'thread.started', thread_id: 't-ro' }),
              JSON.stringify({ type: 'turn.started' }),
              JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '{"verdict":"PASS"}' } }),
              JSON.stringify({ type: 'turn.completed' }),
            ].join('\n'),
          };
        }),
      },
    );
    expect(res.parsedJson).toEqual({ verdict: 'PASS' });
    expect(seenCwd).toBe(stageDir);
    expect(seenArgs).toContain('features.view_image=true');
    expect(seenArgs).toContain('-i');
    expect(seenArgs).toContain(insideImg);
  });
});

describe('Claude Worktree Surgeon & Read-Only Stream Helpers', () => {
  it('builds Claude surgeon & read-only session args without --bare or --no-session-persistence', () => {
    const surgeonArgs = buildClaudeSurgeonArgs({
      model: 'claude-fable-5-2',
      effort: 'high',
      settingsFilePath: '/tmp/settings.json',
      resumeSessionId: 'sess-1',
    });
    expect(surgeonArgs).toEqual(expect.arrayContaining([
      '-p', '--safe-mode', '--strict-mcp-config', '--disable-slash-commands',
      '--dangerously-skip-permissions', '--tools', 'default',
      '--settings', '/tmp/settings.json', '--model', 'claude-fable-5-2', '--effort', 'high',
      '--output-format', 'stream-json', '--verbose', '--json-schema', '--resume', 'sess-1',
    ]));
    expect(surgeonArgs).not.toContain('--bare');
    expect(surgeonArgs).not.toContain('--no-session-persistence');

    const defaultEffortArgs = buildClaudeSurgeonArgs({
      model: 'claude-fable-5-2',
      effort: 'default',
      settingsFilePath: '/tmp/settings.json',
    });
    expect(defaultEffortArgs).not.toContain('--effort');
    expect(defaultEffortArgs).not.toContain('--resume');

    expect(() => buildClaudeSurgeonArgs({ model: 'm', effort: 'high', settingsFilePath: 's.json', resumeSessionId: '--bad' })).toThrow(/Invalid Claude resume/);
  });

  it('parses stream-json progress lines and aggregates files, structured output, and deduplicated usage', () => {
    const wt = makeTempDir('crucible-claude-parse-');
    const srcFile = path.join(wt, 'src', 'a.ts');

    expect(parseClaudeStreamProgressLine('')).toBeNull();
    expect(parseClaudeStreamProgressLine('not json')).toBeNull();
    expect(parseClaudeStreamProgressLine(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1', model: 'claude-fable-5-2' }))).toEqual({
      kind: 'init', conversationId: 's1', model: 'claude-fable-5-2',
    });
    expect(parseClaudeStreamProgressLine(JSON.stringify({
      type: 'assistant',
      message: {
        content: [
          { type: 'tool_use', name: 'StructuredOutput', input: { summary: 'x' } },
          { type: 'tool_use', name: 'Edit', input: { file_path: srcFile } },
        ],
      },
    }), wt)).toEqual({ kind: 'tool', toolName: 'Edit', state: 'running', detail: 'src/a.ts' });
    expect(parseClaudeStreamProgressLine(JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', is_error: true, content: 'Permission denied' }] },
    }))).toEqual({ kind: 'tool', toolName: 'tool_result', state: 'error', detail: 'Permission denied' });
    expect(parseClaudeStreamProgressLine(JSON.stringify({ type: 'result', session_id: 's1', is_error: false }))).toEqual({
      kind: 'result', conversationId: 's1', isError: false,
    });

    // Partial stream without result deduplicates assistant usage by message.id and falls back to StructuredOutput
    const partialStream = [
      'stray non-json line',
      JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-part', model: 'm-init' }),
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'msg-1',
          model: 'm-assistant',
          usage: { input_tokens: 100, cache_read_input_tokens: 20, output_tokens: 10 },
          content: [{ type: 'tool_use', name: 'Edit', input: { file_path: srcFile } }],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'msg-1',
          model: 'm-assistant',
          usage: { input_tokens: 100, cache_read_input_tokens: 20, output_tokens: 25 },
          content: [{ type: 'tool_use', name: 'StructuredOutput', input: { summary: 'Partial', filesTouched: [] } }],
        },
      }),
    ].join('\n');
    const partial = parseClaudeStreamJson(partialStream, wt);
    expect(partial.sessionId).toBe('s-part');
    expect(partial.observedModel).toBe('m-assistant');
    expect(partial.observedFiles).toEqual(['src/a.ts']);
    expect(partial.structuredOutput).toEqual({ summary: 'Partial', filesTouched: [] });
    expect(partial.hasCompleteResult).toBe(false);
    expect(partial.usage).toEqual({ inputTokens: 100, cachedInputTokens: 20, outputTokens: 25 });

    // Authoritative result overrides assistant partial usage & model
    const fullStream = [
      partialStream,
      JSON.stringify({
        type: 'result',
        session_id: 's-full',
        is_error: false,
        model: 'm-result',
        modelUsage: { 'claude-fable-5-2': { input_tokens: 300, cache_read_input_tokens: 50, output_tokens: 40, costUSD: 0.12 } },
        structured_output: { summary: 'Done', filesTouched: ['src/a.ts'] },
      }),
    ].join('\n');
    const full = parseClaudeStreamJson(fullStream, wt);
    expect(full.hasCompleteResult).toBe(true);
    expect(full.observedModel).toBe('claude-fable-5-2');
    expect(full.usage?.inputTokens).toBe(300);
    expect(full.usage?.reportedCostUsd).toBe(0.12);

    const errParsed = parseClaudeStreamJson(JSON.stringify({ type: 'result', is_error: true, result: 'Fable weekly limit', errors: ['resets Monday'] }));
    expect(errParsed.isError).toBe(true);
    expect(errParsed.errorMessage).toBe('Fable weekly limit | resets Monday');
  });

  it('invokes Claude surgeon with temporary settings.json, --resume, live progress, fallback filesTouched, and error metadata', async () => {
    const parent = makeTempDir('crucible-claude-wt-');
    const wt = path.join(parent, 'wt');
    const linkWt = path.join(parent, 'wt-link');
    fs.mkdirSync(wt);
    fs.symlinkSync(wt, linkWt, process.platform === 'win32' ? 'junction' : 'dir');

    await expect(invokeClaudeSurgeon({ worktreePath: linkWt, model: 'claude-fable-5-2', effort: 'high', prompt: 'hi', timeoutMs: 5000 }, { executablePath: 'fake-claude' }))
      .rejects.toThrow(/non-symlink directory/);

    let seenSettingsPath = '';
    let seenSettingsJson: unknown;
    let seenArgs: string[] = [];
    const progress: SurgeonProgressEvent[] = [];
    const editedPath = path.join(wt, 'src', 'impl.ts');

    const res = await invokeClaudeSurgeon(
      {
        worktreePath: wt,
        model: 'claude-fable-5-2',
        effort: 'high',
        prompt: 'Implement feature',
        resumeConversationId: 'prev-sess',
        timeoutMs: 5000,
        onProgress: (evt) => progress.push(evt),
      },
      {
        executablePath: 'fake-claude',
        spawnImpl: createFakeSpawn((_cmd, args, opts) => {
          seenArgs = args;
          expect(opts['cwd']).toBe(wt);
          seenSettingsPath = args[args.indexOf('--settings') + 1]!;
          seenSettingsJson = JSON.parse(fs.readFileSync(seenSettingsPath, 'utf8'));
          return {
            code: 0,
            stdout: [
              JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-new', model: 'claude-fable-5-2' }),
              JSON.stringify({ type: 'assistant', message: { id: 'm1', model: 'claude-fable-5-2', content: [{ type: 'tool_use', name: 'Write', input: { file_path: editedPath } }] } }),
              JSON.stringify({
                type: 'result',
                session_id: 'sess-new',
                is_error: false,
                modelUsage: { 'claude-fable-5-2': { input_tokens: 200, cache_read_input_tokens: 0, output_tokens: 60 } },
                structured_output: { summary: 'Implemented feature', filesTouched: [] },
              }),
            ].join('\n'),
          };
        }),
      },
    );

    expect(seenSettingsJson).toEqual(CLAUDE_SURGEON_SETTINGS);
    expect(fs.existsSync(seenSettingsPath)).toBe(false);
    expect(seenArgs.slice(seenArgs.indexOf('--resume'), seenArgs.indexOf('--resume') + 2)).toEqual(['--resume', 'prev-sess']);
    expect(progress.map((e) => e.kind)).toEqual(['init', 'tool', 'result']);
    expect(res).toEqual({
      summary: 'Implemented feature',
      filesTouched: ['src/impl.ts'],
      conversationId: 'sess-new',
      observedModel: 'claude-fable-5-2',
      usage: {
        inputTokens: 200,
        cachedInputTokens: 0,
        outputTokens: 60,
        modelBreakdown: [{ model: 'claude-fable-5-2', inputTokens: 200, cachedInputTokens: 0, outputTokens: 60 }],
      },
    });

    // Attaches partial conversationId, observedModel, and usage on ProcessRunError
    let capturedErr: unknown;
    try {
      await invokeClaudeSurgeon(
        { worktreePath: wt, model: 'claude-fable-5-2', effort: 'high', prompt: 'Fail', timeoutMs: 5000 },
        {
          executablePath: 'fake-claude',
          spawnImpl: createFakeSpawn(() => ({
            code: 1,
            stdout: [
              JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-err', model: 'claude-fable-5-2' }),
              JSON.stringify({ type: 'assistant', message: { id: 'm-err', usage: { input_tokens: 40, cache_read_input_tokens: 5, output_tokens: 12 }, content: [] } }),
              JSON.stringify({ type: 'result', session_id: 'sess-err', is_error: true, result: 'Fable weekly limit reached' }),
            ].join('\n'),
          })),
        },
      );
    } catch (err) {
      capturedErr = err;
    }
    expect(capturedErr).toBeInstanceOf(ProcessRunError);
    const procErr = capturedErr as ProcessRunError;
    expect(procErr.message).toContain('Fable weekly limit reached');
    expect(procErr.conversationId).toBe('sess-err');
    expect(procErr.observedModel).toBe('claude-fable-5-2');
    expect(procErr.usage).toEqual({ inputTokens: 40, cachedInputTokens: 5, outputTokens: 12 });
  });

  it('locks down zero-context agy evaluators via permissions.deny + PreToolUse hook, parses toolCallCount, and forwards --mode', async () => {
    const modeArgs = buildAgyArgs({ model: 'gemini-pro-orchestrator-neon-medium', effort: 'medium', schemaFilePath: '/tmp/s.json', allowEdits: true, mode: 'accept-edits' });
    expect(modeArgs.slice(modeArgs.indexOf('--mode'), modeArgs.indexOf('--mode') + 2)).toEqual(['--mode', 'accept-edits']);

    const parsed = parseAgyStreamJson([
      JSON.stringify({ event: 'init', init: { conversation_id: 'c1', model: 'gemini-4-neon-xhigh' } }),
      JSON.stringify({ event: 'step_update', step_update: { step_index: 1, step_type: 'tool', tool_name: 'search_web', state: 'running' } }),
      JSON.stringify({ event: 'step_update', step_update: { step_index: 1, step_type: 'tool', tool_name: 'search_web', state: 'done' } }),
      JSON.stringify({ event: 'step_update', step_update: { step_index: 2, step_type: 'tool', tool_name: 'finish', state: 'done' } }),
      JSON.stringify({ event: 'result', result: { conversation_id: 'c1', structured_output: { ok: true } } }),
    ].join('\n'));
    expect(parsed.toolCallCount).toBe(2);

    const staging = makeTempDir('crucible-zc-stage-');
    const insidePath = path.join(staging, 'img.png');
    const outsidePath = path.join(os.tmpdir(), 'outside-secret.txt');
    expect(evaluateZeroContextPreToolUse(JSON.stringify({ toolCall: { name: 'finish' } })).decision).toBe('allow');
    expect(evaluateZeroContextPreToolUse(JSON.stringify({ toolCall: { name: 'search_web' } })).decision).toBe('deny');
    expect(evaluateZeroContextPreToolUse(JSON.stringify({ toolCall: { name: 'read_file', args: { Path: insidePath } } })).decision).toBe('deny');
    expect(evaluateZeroContextPreToolUse(JSON.stringify({ toolCall: { name: 'read_file', args: { Path: insidePath } } }), { allowReadFileDir: staging }).decision).toBe('allow');
    expect(evaluateZeroContextPreToolUse(JSON.stringify({ toolCall: { name: 'read_file', args: { Path: outsidePath } } }), { allowReadFileDir: staging }).decision).toBe('deny');

    let capturedSettings: Record<string, unknown> | null = null;
    let sawHooksJson = false;
    const res = await invokeAgyRunner(
      { model: 'gemini-pro-orchestrator-neon-medium', effort: 'medium', prompt: 'hi', jsonSchema: AUDIT_JSON_SCHEMA, timeoutMs: 5000 },
      {
        executablePath: 'fake-agy',
        spawnImpl: createFakeSpawn((_cmd, args, opts) => {
          const sIdx = args.indexOf('--settings');
          if (sIdx >= 0 && args[sIdx + 1]) {
            capturedSettings = JSON.parse(fs.readFileSync(args[sIdx + 1]!, 'utf8')) as Record<string, unknown>;
          }
          const cwd = String(opts['cwd'] ?? '');
          sawHooksJson = fs.existsSync(path.join(cwd, '.agents', 'hooks.json'));
          return {
            code: 0,
            stdout: [
              JSON.stringify({ event: 'step_update', step_update: { step_index: 1, step_type: 'tool', tool_name: 'finish', state: 'done' } }),
              JSON.stringify({ event: 'result', result: { conversation_id: 'cv-zc', structured_output: { ok: true } } }),
            ].join('\n'),
          };
        }),
      },
    );
    expect(res.toolCallCount).toBe(1);
    expect(sawHooksJson).toBe(true);
    const deny = ((capturedSettings?.['permissions'] as { deny?: string[] } | undefined)?.deny) ?? [];
    for (const tool of ZERO_CONTEXT_EVAL_DENY_TOOLS) expect(deny).toContain(tool);
    expect(deny).toContain('read_file');
  });

  it('configures read-only permissions (omitting --mode plan) in invokeAgyReadOnlyJson and preserves headless permission stderr diagnostics', async () => {
    const cwd = makeTempDir('crucible-ro-agy-');
    let capturedArgs: string[] = [];
    let capturedSettings: Record<string, unknown> | undefined;
    let capturedErr: unknown;
    const permStderr = [
      'warning: some unrelated line',
      'agy: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied. Add an allow-rule under permissions.allow in settings.json (e.g. command(<target>)). Alternatively, re-run with --dangerously-skip-permissions to auto-approve all tools.',
    ].join('\n');
    try {
      await invokeAgyReadOnlyJson(
        { cwd, model: 'gemini-4-neon-low', effort: 'low', prompt: 'inspect', jsonSchema: AUDIT_JSON_SCHEMA, timeoutMs: 5000 },
        {
          executablePath: 'fake-agy',
          spawnImpl: createFakeSpawn((_cmd, args) => {
            capturedArgs = [...args];
            const settingsIdx = args.indexOf('--settings');
            if (settingsIdx >= 0 && args[settingsIdx + 1]) {
              capturedSettings = JSON.parse(fs.readFileSync(args[settingsIdx + 1]!, 'utf8')) as Record<string, unknown>;
            }
            return {
              code: 0,
              stderr: permStderr,
              stdout: [
                JSON.stringify({ event: 'init', init: { conversation_id: 'cv-empty', model: 'gemini-4-neon-low' } }),
                JSON.stringify({ event: 'step_update', step_update: { step_index: 1, step_type: 'tool', tool_name: 'run_command', state: 'done' } }),
                JSON.stringify({
                  event: 'result',
                  result: {
                    conversation_id: 'cv-empty',
                    response: '',
                    usage: { input_tokens: 120, cache_read_tokens: 30, output_tokens: 45 },
                  },
                }),
              ].join('\n'),
            };
          }),
        },
      );
    } catch (err: unknown) {
      capturedErr = err;
    }

    expect(capturedArgs).not.toContain('--mode');
    expect(capturedArgs).not.toContain('--dangerously-skip-permissions');
    const perms = capturedSettings?.['permissions'] as { allow?: string[]; deny?: string[] } | undefined;
    expect(perms?.allow).toContain('command(*)');
    expect(perms?.deny).toEqual(expect.arrayContaining([
      'write_file',
      'write_file(*)',
      'edit_file',
      'edit_file(*)',
      'command(git commit *)',
      'command(rm *)',
    ]));
    expect(capturedErr).toBeInstanceOf(ProcessRunError);
    const procErr = capturedErr as ProcessRunError;
    expect(procErr.message).toContain('Headless permission denied:');
    expect(procErr.message).toContain('Model returned empty output instead of JSON.');
    expect(procErr.message).toContain('exitCode=0');
    expect(procErr.message).toContain('completeResult=true');
    expect(procErr.message).toContain('toolCalls=1');
    expect(procErr.message).toContain('conv=cv-empty');
    expect(procErr.message).toContain('agy: no output produced');
    expect(procErr.conversationId).toBe('cv-empty');
    expect(procErr.usage).toEqual({ inputTokens: 120, cachedInputTokens: 30, outputTokens: 45, conversationId: 'cv-empty' });

    // Staged mode (allowCommands: false) must omit permissions.allow and deny commands/writes
    let stagedSettings: Record<string, unknown> | undefined;
    let stagedArgs: string[] = [];
    const okRes = await invokeAgyReadOnlyJson(
      { cwd, model: 'gemini-4-neon-low', effort: 'low', prompt: 'inspect staged', jsonSchema: AUDIT_JSON_SCHEMA, allowCommands: false, timeoutMs: 5000 },
      {
        executablePath: 'fake-agy',
        spawnImpl: createFakeSpawn((_cmd, args) => {
          stagedArgs = [...args];
          const settingsIdx = args.indexOf('--settings');
          if (settingsIdx >= 0 && args[settingsIdx + 1]) {
            stagedSettings = JSON.parse(fs.readFileSync(args[settingsIdx + 1]!, 'utf8')) as Record<string, unknown>;
          }
          return {
            code: 0,
            stdout: JSON.stringify({ event: 'result', result: { conversation_id: 'cv-staged', structured_output: { ok: true } } }),
          };
        }),
      },
    );
    expect(okRes.parsedJson).toEqual({ ok: true });
    expect(stagedArgs).not.toContain('--mode');
    const stagedPerms = stagedSettings?.['permissions'] as { allow?: string[]; deny?: string[] } | undefined;
    expect(stagedPerms?.allow).toBeUndefined();
    expect(stagedPerms?.deny).toEqual(expect.arrayContaining(['command(*)', 'run_command', 'write_file(*)', 'edit_file(*)']));
  });

  it('builds codex surgeon/resume args, parses surgeon JSONL/progress lines, and wraps .js codex entry with node', async () => {
    const wt = path.join(os.tmpdir(), 'fake-wt');
    const args = buildCodexSurgeonArgs({
      model: 'gpt-6.3-astra',
      effort: 'high',
      schemaFilePath: 'schema.json',
      worktreePath: wt,
      images: ['shot.png'],
      platform: 'win32',
    });
    expect(args).toEqual(expect.arrayContaining(['exec', '--model', 'gpt-6.3-astra', '--output-schema', 'schema.json', '-i', 'shot.png', '-c', 'windows.sandbox="unelevated"']));

    const resumeArgs = buildCodexSurgeonResumeArgs({
      threadId: 'thr_123',
      model: 'gpt-6.3-astra',
      effort: 'medium',
      schemaFilePath: 'schema.json',
      platform: 'linux',
    });
    expect(resumeArgs).toEqual(expect.arrayContaining(['exec', 'resume', 'thr_123', '--model', 'gpt-6.3-astra', '--output-schema', 'schema.json']));

    const jsonl = [
      JSON.stringify({ type: 'thread.started', thread_id: 'thr_123' }),
      JSON.stringify({ type: 'item.completed', item: { type: 'file_change', changes: [{ path: path.join(wt, 'src', 'a.ts') }] } }),
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '{"summary":"done","filesTouched":["src/a.ts"]}' } }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 20, cached_input_tokens: 10 } }),
    ].join('\n');
    const parsed = parseCodexSurgeonJsonl(jsonl, wt);
    expect(parsed.threadId).toBe('thr_123');
    expect(parsed.observedFiles).toContain('src/a.ts');
    expect(parsed.rawOutput).toContain('"summary":"done"');

    const prog = parseCodexSurgeonProgressLine(
      JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'npm test' } }),
      wt,
    );
    expect(prog).not.toBeNull();
    expect(parseCodexSurgeonProgressLine('not-json', wt)).toBeNull();

    // invokeCodexRunner must wrap .js codex entry point with process.execPath.
    let spawnedCmd = '';
    let spawnedArgs: string[] = [];
    const jsEntry = path.join(os.tmpdir(), 'fake-codex-entry.mjs');
    const res = await invokeCodexRunner(
      { model: 'gpt-6.3-astra', effort: 'low', prompt: 'hi', jsonSchema: { type: 'object' }, timeoutMs: 5000 },
      {
        executablePath: jsEntry,
        spawnImpl: createFakeSpawn((cmd, argv) => {
          spawnedCmd = cmd;
          spawnedArgs = [...argv];
          return {
            code: 0,
            stdout: [
              JSON.stringify({ type: 'thread.started', thread_id: 't1' }),
              JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '{"ok":true}' } }),
              JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }),
            ].join('\n'),
          };
        }),
      },
    );
    expect(res.parsedJson).toEqual({ ok: true });
    expect(spawnedCmd).toBe(process.execPath);
    expect(spawnedArgs[0]).toBe(jsEntry);
  });

  it('forwards onProgress, onSoftTimeout, hardTimeoutMs, and signal in invokeAgyReadOnlyJson and invokeCodexReadOnlyJson', async () => {
    const cwd = makeTempDir('ro-forward-');
    const agyEvents: string[] = [];
    const agyRes = await invokeAgyReadOnlyJson(
      {
        cwd,
        model: 'gemini-4-neon-low',
        effort: 'low',
        prompt: 'inspect',
        jsonSchema: AUDIT_JSON_SCHEMA,
        timeoutMs: 5_000,
        hardTimeoutMs: 20_000,
        onSoftTimeout: () => ({ action: 'stop', reason: 'test-stop' }),
        onProgress: (e) => { agyEvents.push(`${e.kind}:${e.toolName ?? ''}:${e.state ?? ''}`); },
        signal: new AbortController().signal,
      },
      {
        executablePath: 'fake-agy',
        spawnImpl: createFakeSpawn(() => ({
          code: 0,
          stdout: [
            JSON.stringify({ event: 'init', init: { conversation_id: 'c1', model: 'gemini-4-neon-low' } }),
            JSON.stringify({ event: 'step_update', step_update: { step_index: 1, step_type: 'tool', tool_name: 'run_command', status: 'running' } }),
            JSON.stringify({ event: 'result', result: { conversation_id: 'c1', structured_output: { ok: true } } }),
          ].join('\n'),
        })),
      },
    );
    expect(agyRes.parsedJson).toEqual({ ok: true });
    expect(agyEvents.some((e) => e.startsWith('init:'))).toBe(true);
    expect(agyEvents.some((e) => e.startsWith('tool:run_command:'))).toBe(true);

    const codexEvents: string[] = [];
    const codexRes = await invokeCodexReadOnlyJson(
      {
        cwd,
        model: 'gpt-6.3-astra',
        effort: 'low',
        prompt: 'inspect',
        jsonSchema: AUDIT_JSON_SCHEMA,
        timeoutMs: 5_000,
        hardTimeoutMs: 20_000,
        onSoftTimeout: () => ({ action: 'stop', reason: 'test-stop' }),
        onProgress: (e) => { codexEvents.push(`${e.kind}:${e.toolName ?? ''}:${e.state ?? ''}`); },
        signal: new AbortController().signal,
      },
      {
        executablePath: 'fake-codex',
        homeDir: cwd,
        spawnImpl: createFakeSpawn(() => ({
          code: 0,
          stdout: [
            JSON.stringify({ type: 'thread.started', thread_id: 't-ro' }),
            JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', phase: 'commentary', text: 'Checking evidence' } }),
            JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '{"ok":true}' } }),
            JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }),
          ].join('\n'),
        })),
      },
    );
    expect(codexRes.parsedJson).toEqual({ ok: true });
    expect(codexEvents).toContain('init::');
    expect(codexEvents).toContain('tool:commentary:done');
    expect(codexEvents).toContain('result::');

    // Already-aborted signal rejects before spawn in both runners
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      invokeAgyReadOnlyJson(
        { cwd, model: 'gemini-4-neon-low', effort: 'low', prompt: 'x', jsonSchema: AUDIT_JSON_SCHEMA, timeoutMs: 5_000, signal: aborted.signal },
        { executablePath: 'fake-agy', spawnImpl: createFakeSpawn(() => ({ code: 0, stdout: '' })) },
      ),
    ).rejects.toThrow(/aborted/i);
    await expect(
      invokeCodexReadOnlyJson(
        { cwd, model: 'gpt-6.3-astra', effort: 'low', prompt: 'x', jsonSchema: AUDIT_JSON_SCHEMA, timeoutMs: 5_000, signal: aborted.signal },
        { executablePath: 'fake-codex', homeDir: cwd, spawnImpl: createFakeSpawn(() => ({ code: 0, stdout: '' })) },
      ),
    ).rejects.toThrow(/aborted/i);
  });
});
